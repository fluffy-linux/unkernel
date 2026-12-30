# The A64 JIT (src/a64/jit)

Hot decoded blocks are compiled to wasm by the ISA-neutral JIT core,
`src/emu/jitcore.zig` (kwemu.md, JIT tier: slot pool, compile policy,
`install` and its emit retries, regions, compile window, host contract;
all of it holds for A64), whose hooks `jit/emit.zig` implements (`C =
jc.Jit(@This())`). `tier.run` enters the compiled code. Built with
`-Dkwemu-jit` (wasm64 only), which kernel/build.sh passes by default
(`KWEMU_JIT=0` leaves it out). The emitted code depends only on the
decoded ops, pc, cpu-relative offsets, the address of the CPU's
`kw_cpu` (kwemu.md, Per-CPU code) and the FP level (FP entry checks,
which its code checks on entry), uses MVP instructions plus
memory64 and, where the host compiles it (`kw_host_jit_caps` bit 5,
`jc.cap_simd`), fixed-width SIMD, and where its relaxed multiply-adds are
fused (bit 6, `jc.cap_fma`, `jc.fma_ok`) `relaxed_madd`/`relaxed_nmadd`.
With bit 10 (`jc.cap_wide_mul`), UMULH and SMULH take the high word of
`i64.mul_wide_u` and `i64.mul_wide_s`. Otherwise they use 32-bit partial
products. Every module starts with the `cpu == 0` early return of the
compile window.

What is translated:

| File | Translates |
| --- | --- |
| `alu.zig` | nop, movi, movk, mov, add/sub and logical in every form, the flag-setting forms, csel, ccmp, adc; owns the NZCV model |
| `bits.zig` | ubfm, sbfm, bfm, extr, variable shifts, madd, maddl, umulh, smulh, udiv, sdiv, rev1 |
| `mem.zig` | every load and store kind |
| `branch.zig` | side exits, terminators, b_f/bl_f, br/blr, goto; the region hooks `selfLoop`, `targets`, `memberTail`, `indirect` |
| `generic.zig` | frequent `generic` ops inline: FP/general moves, MOVI, DUP, UMOV, INS, vector logic, MRS of FPCR/FPSR/NZCV/DCZID, MSR NZCV, CFINV, RMIF, SETF8/SETF16, FCMP, scalar FP arithmetic and conversions with fast paths, loads into XZR, SVC |
| `atomic.zig` | exclusives, LDAR/STLR, LSE LD<op>/SWP/CAS, CLREX, barriers, DC ZVA |
| `vec.zig` | with SIMD: integer AdvSIMD (SDOT/UDOT included), AdvSIMD FP fast paths, permutes, LD1-4/ST1-4 (multiple structures and single lane), LD1R-LD4R, V-register pairs, AES, PMULL, SHA1, SHA256, SHA512, SHA3 |
| `crc.zig` | CRC32B/H/W/X, CRC32CB/CH/CW/CX |
| `emit.zig` | the core's hooks, family dispatch, `generic` calls |
| `common.zig` | locals, slot access, `Use` helpers |
| `kindtest.zig`, `tests.zig` | test helpers and the core's tests |

The other `generic` ops (the rest of AdvSIMD
(also all of it without SIMD), other system ops, exclusive pairs, CASP,
FP off its fast path) are calls of the reference interpreter through the
kernel's function table (Generic ops, below); a host without the table
hands them back and a block is compiled up to its first one. Words the
reference always traps on (BRK, HVC and the rest of exception generation
but SVC, UDF and unallocated space) are handed back without a call.

## How compiled code runs (`tier.run`)

- `jit.C.ready` counts each pass of a block towards the threshold (2^17
  retired instructions, 2^18 while the host reports slow compiles; 1 with
  an eager host) and compiles the block, with
  the region gathered around it, once hot. A block counting down runs at
  most its countdown's worth of self-loop passes inside `runOps` (`cap`),
  so its next pass compiles it.
- `jc.enter` calls the module with `jl` = the budget left; it returns
  `(jl_left << 8) | code`. Done (`code >= jc.code_done`): pc is in
  regs.pc; a side exit at op k (`code_side + k`) refunds the rest of
  `jc.lastBlock` (a region's own side exits refund themselves and return
  `code_done_side`); then the interrupt poll and epoch check of every
  block end, and `noteExit` (region growth). `jc.code_syscall` (an SVC,
  the last op of its block, retired; pc past it, nothing to refund):
  `run` returns KW_EV_SYSCALL as `trapEvent` would. With chaining (kwemu.md,
  Regions), the module that returns may have been reached by a tail call
  or by the v1 loop in `jc.enter`. `jc.lastBlock` and `jc.lastSlot` name
  the last block and module, and jl accounts for the whole chain.
- Hand-back (`code < 64`): op `code` of `lastBlock` and the rest of that
  pass run through `runOps` from op k of the same decode. `run` stores 0
  into slot 32 first (compiled code writes pc there at every exit, and
  ops read that slot as XZR). No further self-loop pass runs in `runOps`
  then (`cap = 0`): the next pass enters compiled code again.
- SP alignment (a64/tier.md, Blocks): compiled code runs only while SP is
  a multiple of 16, so it has no test at accesses or entries. `run` does
  not enter it otherwise; a `mov_sp` that would misalign SP is handed back,
  and so is the `goto` after any other instruction that did (`Op.a` = 1).
  Such a `goto` is never op 64, which would read as `jc.code_done`
  (`decode`).
- Compiled code polls (`emit.zig` `poll`) at every self-loop back edge and
  checked member entry: `*irqp` (`i32.atomic.load` on shared memory) and,
  where several CPUs exist (`tier.multi_cpu`: atomics builds and the unit
  tests), the code epoch: the constant address of tier.zig's `code_epoch`
  (`tier.epochAddr()`, or `*a64.epoch_ptr` in unit tests so tests can point
  at a fake epoch after compilation) against `a64.seen_epoch`.
  Either stops the code at the block's start (`code_done_stop`). So a
  compiled loop on one CPU sees another CPU's IC IVAU within one pass. A
  UP kernel's modules have no epoch poll.

## Register file and locals (`common.zig`)

Parameters: 0..3 i64 (x, cpu, irqp, jl). Locals: 4..5 i32 (`l_x32`,
`l_e32`: wrapped `x` and data-TLB / transfer-cache offset on memory32),
then i64: 6..9 the core's (next pc, result code, data address, TLB entry),
10..13 region state, 14 NZCV, 15..22 `l_t` (scratch of one op, any family),
23..26 `l_alu`, 27..30 `l_hoist` (mem.zig's hoisted host addresses), 31..32
`l_br`, 33..38 `l_mem` (`l_host` and 5 cached host bases; each family's
own), 39..70 X0..X30 and SP (slot s: 39 + s), 71 TPIDR_EL0, 72 `l_vtmp`,
73..80 `l_u` (vec.zig scratch). Without SIMD the V halves follow as i64
(81..144, slot 36 + j: 81 + j); with SIMD a v128 group (81..112 V0..V31,
113..120 `l_q`, 121..123 `l_fpk`, 124..145 `l_seg`: FP check segments) and
an i32 group (146..161 `l_w`), then a second i64 group (162..170 `l_iv`: a
self-loop's page windows, Memory; 171..176 `l_segx`: FP check segments). A
module declares locals only up to the highest index
its code uses (each group's count is a padded LEB patched after the body;
a group needed after another makes that one full), which is why the rare
ones are last.

The prologue loads every slot the module's members read or write (a
hand-back writes every written slot back, also those the executed part
did not reach); the single epilogue stores the written ones. A slot (or
NZCV) that every member overwrites before reading it, in a prefix of
alu/bits ops that cannot leave, is not loaded (`emit.zig` prologue; not
in v2). A hand-back before that prefix ran (a hoisted TLB check's miss
in a self-loop preheader, a failed FP entry check) then stores stale values, which is harmless
only because `run` restarts the block at op 0 and the prefix rewrites
them; a page window's fill exit (`jc.code_retry`, which also leaves with
a stale NZCV under alu.zig's `head_dead`) is followed by an entry into the
same block or a hand-back at op 0, which rewrite them before anything
reads them. V registers
go by whole register. NZCV is `i64.load32_u`/`i64.store32` at regs offset
264 (FPCR, the high half, is never touched). `cm.get(e, slot)` pushes a
slot's value (XZR: `i64.const 0`; a V half with SIMD:
`i64x2.extract_lane`), `cm.set(e, slot)` pops into it (XZR: dropped; a V
half with SIMD: `i64x2.replace_lane` through `l_vtmp`), `cm.setScalar`
writes a V register's low half and zeroes the high one, `cm.getV`/`setV`/
`setVq` move whole v128s, `cm.local(slot)` is an i64 local.

## The family API

Each op kind belongs to exactly one family file (`alu`, `bits`, `mem`,
`branch`; a comptime check in emit.zig fails the build otherwise). A
family file implements:

- `kinds`: the op kinds it owns.
- `supported(o: Op) bool`: whether this op is translated. The core
  compiles a block's ops up to the first unsupported one and hands that
  one back. Decide on fields if only some variants are done.
- `usage(o: Op) Use`: what it reads and writes, from `cm.rd(slot)` and
  `cm.wr(slot)` combined with `.with(...)`, plus `.flags_read` /
  `.flags_write`. Exact usage matters: the prologue and epilogue follow it.
- `emit(e: *Emit, o: Op, at: At)`: the op's code; `at.k` is its index in
  the block, `at.pc` its pc, `at.b` the block, `at.self_loop` whether the
  block is emitted as its own wasm loop.
- `Ext` (its part of the emission state, `e.x.alu`, ...), `beginMember(e,
  ops)` (a block's or member's code starts: reset per-member knowledge,
  since a member can be entered from another member or from `run`), and
  `sync(e)` (the NZCV contract, below).

What `emit` may do, with the core's `Emit` (jitcore.zig):

- Wasm: `e.op`, `e.ops`, `e.k64`, `e.k32`, `e.get`/`set`/`tee`,
  `e.mem(opcode, align, offset)` with `e.addr()` before it (wraps an
  address for a memory32 kernel), `e.open(kind, type)`/`e.close()`,
  opcodes in `jc.W`.
- Hand back: `e.handBack(at.k, at.pc)` leaves before the op (the
  interpreter runs it), so emit it before the op has written anything. In
  an FP check segment (below) it puts the registers back and names the
  segment's first op; `State.miss_op` keeps `at.k`.
- Memory: address in `cm.l_va`, then `e.tlbCheck(at.k, at.pc,
  jc.tlb_r_off or jc.tlb_w_off, size)` leaves the host address on the
  stack or hands the op back on a miss (unmapped, straddling the page end,
  a page holding decoded code: `code_flag` in the write TLB), which keeps
  faults and SMC exact. One check covers a pair or Q access in one page.
  A load into V registers takes `e.tlbCheckSplit(at.k, at.pc, size)`
  instead: the same check, but after a miss in its page or across a page
  end it runs on (Memory, below).
- Leave: `e.exit(target, jc.code_done)` (a terminator; in a region it
  continues at a member through `memberTail`; a static terminator whose
  targets are members branches to them itself, as `if` + `toMember`),
  side exits
  `e.exit(target, jc.code_side + at.k)` + `e.brExit()` or, in a region
  (`e.rg`), `e.regionSide(rg, target, at.k, at.b)`; a self-loop's
  terminator `e.backEdge(at.b)` (poll, budget, charge, loop; in a region,
  where a self-loop is a guest, the same through `toMember` to the
  member's own `loop`).
- Locals: `l_t` (scratch within one op), its own family range, the slots
  through `cm`. More locals or a module-level helper function
  (`helperCount`, `emitHelpers`: none yet) go through the core.

Shared touch points: `Use` and `EmitExt` (emit.zig) gain fields only
through the core; `syncHead` (emit.zig) is the one place the core gives a
family a different sync; kindtest.zig's filler generators (`movi`, `nop`,
`dst`, `anyReg`, `base`, `sf`) are shared, a family keeps its own
generators; op field layouts and semantics change only with the tier.

### Worked example: `add_i`

`a = (b + imm) & (~0 >> d)` (ops.zig). In alu.zig `supported` has
`.add_i => true`, `usage` gives `cm.rd(o.b).with(cm.wr(o.a))`, and `emit`:

```zig
.add_i => {
    cm.get(e, o.b);
    e.k64(o.imm);
    e.op(W.i64_add);
    if (o.d != 0) {
        e.k64(~@as(u64, 0) >> @intCast(o.d));
        e.op(W.i64_and);
    }
    cm.set(e, o.a);
},
```

Its test, at the bottom of alu.zig:

```zig
fn genAddI(r: std.Random) u32 { // ADD/SUB (immediate), any Rn/Rd incl. SP
    return 0x1100_0000 | kt.sf(r) | (r.uintLessThan(u32, 2) << 30) | (r.uintLessThan(u32, 2) << 22) |
        (r.uintLessThan(u32, 4096) << 10) | (kt.anyReg(r) << 5) | kt.anyReg(r);
}
test "a64 jit alu: add_i" {
    try kt.kind(.add_i, kt.one(genAddI), .{});
}
```

`kt.kind` runs 200 programs of 24 such words (then SVC; `Opt` changes
counts, budget, seed, `warm_tlb`, `rwx_code`) from edge and random
register values on a kw_run machine and on the reference loop, and
compares event, icount, every register, the monitor fields and all
memory. In the wasm64 unit tests the kw_run machine compiles every block
on first entry, and the test fails unless some op of that kind was
compiled (it cannot pass vacuously); natively it checks the tier. A
generator may write several words (a setup sequence) and gets the pc of
the first.

## NZCV: the contract between alu.zig and its consumers

- `cm.l_nzcv` holds NZCV in bits 31..28 on every path that leaves
  straight-line code: the core calls `sync(e)` (each family's) before
  every exit, member transfer and self-loop back edge, and the epilogue
  stores l_nzcv when any op has `flags_write`. Every exit and hand-back
  thus leaves regs.nzcv exact.
- A consumer asks `alu.cond(e, mask)` (pushes an i32: the condition holds)
  or `alu.nzcv(e)` (the whole word as i64), never l_nzcv itself. Both push
  an expression and change no state and no local but their own, so they
  may be called on any path, also while the caller holds values in `l_t`.
- `sync` emits code only for the path it is called on and must not change
  the emit-time state of the path that continues.
- `alu.beginMember` starts every block and member with nothing known but
  l_nzcv. In a v1 region, a member that writes NZCV before reading it
  (`head_dead`) and has exactly one incoming site, from an earlier
  member, is `single_dead`: that site leaves the flags lazy, and the
  member's checked entry restores the lazy state saved at that site and
  syncs it on its stop paths (`alu.beginRegion`, `Ext.alu_rg`).
- `CMP`/`CMN #0` and a constant B fold their overflow term; `.none`
  effects (ops that leave NZCV alone) keep lazy flags alive.
- Before a branch back to the start of the block or member being emitted
  the core calls `syncHead` instead (vec's sync, alu's `syncHead`, the
  others' `sync`). alu.zig skips NZCV there when the block writes it
  before anything reads it or can leave (`head_dead`).

**Lazy flags.** A flag-setting op leaves A in `l_alu + 0`, B in `l_alu +
1` (or as a constant in `e.x.alu.bk`) and the result R in `l_alu + 2` (W
forms shifted left by 32), and records what the flags are: NZCV of A - B
(SUBS, CMP), of A + B (ADDS, CMN), or N and Z of a logical R (ANDS, TST);
CCMP/CCMN add their condition in `l_alu + 3` and their default NZCV.
`cond` computes from that: CMP + B.cond or CSEL is one i64 compare (EQ
`a == b`, HS `ge_u`, GT `gt_s`, ...), MI/PL the sign of R, VS/VC and the
signed conditions after CMN from the overflow term, a CCMP chain a
`select`; ADC's carry is `cond(HS)`. NZCV is packed into l_nzcv (about 20
wasm ops) only by `sync` on the path that leaves, or once right after a
producer whose flags reach the end of its member (the "eager" site; not in
a self-loop block, whose back edge may skip it). A backward scan in
`beginMember` marks producers whose flags are overwritten before any read
and before anything that can leave (an op of another family counts as
both): they emit only their register result, or nothing. ADCS/SBCS pack
NZCV exactly. A `generic` call leaves NZCV exact (`alu.exactNow`).
CFINV keeps lazy flags lazy: it flips `e.x.alu.inv`, with which `cond`
asks for the mask with C inverted (CMP + CFINV + B.HS is one `lt_u`) and
`materialise` flips C at its end. MSR NZCV and RMIF of all four flags
count as producers, CFINV, SETF and the other RMIFs as CCMP does: dead,
they emit nothing (`generic.flagsOnly`). FEX writes the x86 carry this way
all the time (wine.md, Performance).

## Memory (`mem.zig`)

Each op computes its address into `l_va` (literal: the absolute address in
the op), then one `tlbCheck` over the whole access (a W pair 8 bytes, an X
pair or Q 16, LDP/STP Q 32), then plain wasm loads and stores at the host
address (further elements by offset immediates; with SIMD Q forms are
`v128.load`/`v128.store`). The host address is kept in `l_mem`, widened
back to i64 on a memory32 kernel, where `tlbCheck` leaves an i32. Shared
memory changes nothing: the tier's fast path uses plain accesses too.

On a memory32 kernel `tlbCheck` and `tlbCheckSplit` compute the TLB
entry's offset and the host address as i32, from the low halves of their
operands: the same addresses as the wrapped i64 sums, but V8 zero-extends
a wrapped i64 sum in an instruction of its own (`mov r32, r32` on x86-64)
before it uses it as an address. The i32 sums save two such instructions
per check, one of them between the load of the entry's `add` and the
access, where a chain of dependent loads waits for it (2026-12-19, V8
13.6 on x86-64, 5 boots each: 12.3 instead of 14.1 instructions per check
in the kbench modules; kbench `interp` -13%, `int` -7%, `matvec` -5%, no
row slower; `openssl speed` with `OPENSSL_armcap=0` +11% on aes-128-cbc and
+5 to +8% on the other AES rows over 10 boots; `mj_step` and compiles
within their spread, the work-bench sums -2 to -3% on 2 CPUs). The
page-window probes (`tlbProbe`) and the accesses through a window's addend
sum their addresses the same way. In a window that pays only where
V8 reads the branch hints (2026-12-22, 4 boots, i32 against i64: Node 25
`axpy` -11%, `matvec` -5%; Node 24, which ignores them, `matvec` +8 to
+9%, `cb-axpy` -3 to -4%).

The loads from a TLB entry take the TLB's address, `cpu + tlb_off`, as
their offset immediate (`tlbAt`), so a check adds no `cpu`: one
instruction less per check (2026-12-23, V8 13.6 on x86-64, performance
cores, 5 rounds: kbench `interp` -6%, `int` and `cb-int` -5%, `axpy`
-4%, `chol` -3%, `matvec` -2%, the two compiles -1%, no row slower).
From 2 GiB on the check adds the `cpu` instead: V8 moves such an offset
into a register of its own, which measured slower than the add (a 3 GiB
guest, where CPU 0's `kw_cpu` lies above 2 GiB: `cb-nbody` +6%, `chol`
+3%). On a memory32 kernel most accesses at a fixed offset in `kw_cpu`
do the same (`Emit.cpuAddr`: `i32.const 0` and the absolute address as
the offset immediate, or `cpu` and the offset from 2 GiB on).

- Handed back before anything is written: every data-TLB miss (unmapped,
  no permission, not in the TLB yet, a straddle, one that wraps past
  2^64), an STP Q whose 32 bytes cross a page end, and stores into a
  page holding decoded code (the interpreter stores and tracks them).
- Except loads into V registers (LDR B/H/S/D/Q in every addressing mode,
  LDP Q here; LDP S/D/Q, LD1-4 (also one lane) and LD1R-LD4R in vec.zig; a
  literal within its page and a load whose base the member computes from
  constants keep a plain `tlbCheck`: `vCheck`, `planMember`): on the
  miss `tlbCheckSplit` calls `Cpu.jitLoadSplit` (through env.table; 4 i64
  in, i64 out), which fills the TLB as the interpreter's load would and
  returns the host address, or, for an access that
  crosses a page end, reads both pages through the TLB, copies the bytes
  to `priv.split` (64 bytes per CPU) and returns its address; the access
  then loads from there and the code runs on. A fault returns 0, and the
  op is handed back as before. Unaligned vector loops (ggml's Q8_0 rows,
  34-byte blocks) cross a page every few dozen iterations, and each
  hand-back cost them about 1.3 us. Integer loads and stores stay as they were;
  filling the TLB and running on after any miss made perl and python
  10-30% slower when tried (2026-12-05). The call site adds about 25
  module bytes.
- Register writes keep the reference's order (writeback, Rt, Rt2). Past
  the check nothing can fail, so only coinciding registers matter: a
  writeback whose base is also a loaded register is left out, Rt2 is
  written after Rt (LDP with Rt == Rt2), store data is read before the
  writeback (`STR Xn, [Xn], #8` stores the old base).
- About 70 module bytes per single access (address 8, `tlbCheck` 55 with
  its hand-back, the access 5; 3 or 4 more for the i32 sums of a memory32
  kernel), about 12 more per further element.

**Fewer checks** (`planMember`, `beginRegion`, `loopPreheader`). A
forward pass tracks each register as a symbolic root plus a constant
(MOVZ/MOVK/MOV, ADD/SUB #imm, writebacks; anything else starts a new
root). Accesses off the same root within a span (512 bytes in a
straight segment, 256 across one side exit) form a cluster: its first
access does one `tlbCheck` over the whole span and keeps the host
address in one of 5 `l_mem` locals, and the rest use it at an offset.
Reads may join a write cluster (an EL0 write permission implies read;
`translate` rejects write-only PTEs); a generic call ends every
cluster. A single access at a constant address (ADRP + LDR) folds its
address. Loop-invariant bases (never written in the loop, no generic
call in it) are checked once outside the loop into `l_hoist`: before a
self-loop's `loop` (`loopPreheader`, 128-byte span) and, in a v1
region, on the first pass through a region loop (`beginRegion`, a bit
in `l_g` per slot). A cluster or hoisted span that crosses a page end
misses on every pass, also when each access alone would not, and the
interpreter runs the rest of the block. `tlbCheckSpan` flags such a miss
(`State.span_flag`); once the interpreter ran 2^14 instructions after
them in one module within 2^24 (`jc.spanHandBack`, `span_insns_limit`)
the block that made the last one is marked (`FpCap.narrow`, in the
`fp_cap` table) and the module compiled again at the start of the next
`run` with the same members (`fpRelevel`): a check in that block then
covers one access's bytes only (`Ext.narrow`; accesses inside another's
bytes still share it), and nothing in it is hoisted. That costs every
pass, so a block that crosses only now and then is left alone. (Against
no marks at all, on 1 CPU: Geekbench's Structure from Motion 7% and
Asset Compression 4% faster, Text Processing 2% slower, 2026-12-25.) A
mark takes no entry of its set (4 ways) that has another block's live
cap or a mark younger than 2^32 instructions (`fp_mark_hold`), and gives
way to another block's cap only when no other entry of the set can.

**Page windows** (`ivPlan`, `loopHead`, `fillExit`; with SIMD, not in
v2). In a self-loop, accesses before the first side exit whose address
moves by a constant stride per pass (each register an affine value of
the loop head's registers: move immediates, MOV, ADD and SUB immediate,
ADD register, shifted and 64-bit extended register, writebacks) and at
most 2048 bytes apart from pass to pass form up to 6 groups by address
and direction (load, store). Each pass starts with a counter: when the
window is used up, every group is probed at its address of this pass
(`tlbProbe`), its TLB entry's addend kept in `l_iv`, and the passes that
keep every group in its page are counted (a division for a stride that
is no power of two); within the window an access is `va` + addend, with
no check. A probe that misses leaves before anything of the pass ran:
the epilogue, after the registers are stored, fills the TLB entry as the
pass's own access would (`Cpu.jitWindowFill`, which refuses a store to a
page holding decoded code), and `run` enters the loop's module again at
once (`jc.code_retry`, no interrupt or epoch check). A failed fill (a
fault, a straddle, decoded code), or a miss of the same or an earlier
group before a pass's probes all hit (`State.fill_key`: two groups that
evict each other's entry), hands the pass back instead, and so does a
miss in a region's guest copy of the loop or in a module without
`env.table`. A loop counted at fewer than 8 passes per entry
(`jc.iv_trip_min`), as the interpreter counted its passes while it
counted down to the threshold (`jc.ivCount`, in `hits`; at least 2
entries; a block that is no self-loop is marked so at its first entry,
`jc.ivEnter`, and its later entries cost one compare), keeps its per-access checks; one without a count takes
windows. 16 hand-backs in one module that per-access checks would not
have (two groups evicting each other, a vector load's group across the
end of a readable page) compile it again without windows (a fault does
not count, nor a fill that evicts the entry of a hoisted or per-access
check: two pages in one TLB set alternate without windows too); 16
hand-backs at accesses that windows would take, in a loop left without
them as too short (`PoolEntry.iv_sites`), compile it again with them
(`jc.ivHandBack`, `State.iv_trips`: 1024 pcs per CPU). A failed FP
check (FP entry checks, below) counts toward neither, though an entry
check hands op 0 back, which may be a window site; the entry check comes
before the preheader and the loop, so a `code_retry` enters through it
again (FPCR and FPSR cannot have changed: nothing ran). Neither count
undoes the other's step (compiling again at another FP level keeps
`iv_trips`' flags, a window free keeps `jc.fpCap`), so a loop's module is compiled at most five times
for them (FP levels 2, 1, 0; windows forced on, then off), each step
after the hand-backs that count for it (16 for windows), unless another pc takes its entry in
either 1024-entry table, and after that only when its FP level is raised
(FP entry checks, below), ever more rarely if it fails again. A call that stays
in the loop (a per-access check with a fill call on its cold side) made
V8 spill the loop's values on the hot path and lost most of the gain
(2026-12-14). Fills done by `run` instead of the epilogue left axpy and
gemv 10% and 45% slower than main in Node 24, though not with TurboFan
from the first call (`--wasm-tier-mask-for-testing=1`; 2026-12-15).

## Generic ops in compiled code (emit.zig, `generic`)

Compiled code calls `opexec.jitGeneric(x, cpu, raw, pc)` with
`call_indirect` through the kernel's own function table, which the module
imports as `env.table` (funcref, table64 unless lowered). The host offers
it with caps bit 4 (`jc.cap_table`; `jc.table_ok` per CPU). jitGeneric
has the type of a compiled function (four i64, an i64 result), so no
other import or export is needed. Words of the scalar FP and AdvSIMD
arithmetic groups (`decode.route` .fp, .simd_arith) call `opexec.jitFp`
instead, as do the FP fast paths' slow paths (`fpSlow`, `vecFpSlow`): the
same results and return values, but it enters the group file (for the
vector three-same FP forms simd_fp.threeSame) directly rather than
through `execGeneric`'s inlined decode of every group. Per call, in a
wasm loop of 1M calls (2026-12-05, Node 24, loaded host): FADD .2d with
a NaN lane 59-66 ns through jitGeneric, 31-34 ns through jitFp; FADD D
with a NaN 31-33 and 23-25 ns; FMADD D with a NaN 27-30 and 21-28 ns.

- Around the call: lazy NZCV is materialised and every register slot the
  module writes is stored (`Emit.use`); after it the register locals are
  stale and are loaded again before the next op of a family or on any
  exit (`sync`), so a run of generic ops spills and reloads once
  (`EmitExt.stale`). About 6 bytes per slot plus 30 for the call.
- Results: 0 retired; 1 not executed (a fault or trap, CNTVCT): handed
  back, the interpreter runs it again; 2 retired and the block must end (a
  store into decoded code, IC IVAU): a side exit to pc + 4 (in a region
  `regionSide`, through the next member's checked entry).
- The emission state is reached through a pointer in `Emit`: state larger
  than about 64 bytes initialised by value became a `memcpy` call, which
  the kernel does not link (`a64-test.mjs` checks `kwemu-jit.o`'s imports).

**Inline forms** (`generic.zig`; still `generic` in the tier, no table
needed), chosen from a stats kernel's counts: FMOV between general and FP
registers (W/S, X/D, X/V.D[1]), UMOV, INS (general) of a 64-bit lane, DUP
(general), MOVI/MVNI (and FMOV vector immediate), AND/BIC/ORR/ORN/EOR
(vector), MRS of FPCR, FPSR, NZCV and DCZID_EL0, MSR NZCV, CFINV, RMIF,
SETF8/SETF16, FCMP/FCMPE and
FCCMP/FCCMPE (an executed comparison hands back on a subnormal operand
with FPCR.FZ set; NaN operands are handled inline). musl's soft long double in printf and its
memset are the main users. SVC (any immediate) leaves with pc past it and
`jc.code_syscall` (How compiled code runs), no call and no hand-back.

**Scalar FP fast paths** (`fpFast`, `fpToInt`, `frint`): FADD, FSUB, FMUL,
FNMUL, FDIV, FSQRT, FMAX, FMIN, FMAXNM, FMINNM, FMADD, FMSUB, FNMADD, FNMSUB
(S, D), SCVTF, UCVTF (W/X, also fixed point, or S/D as the scalar AdvSIMD
form, to S/D), FCVTZS, FCVTZU (S/D to W/X, also fixed point, or to S/D),
FCVTNS/NU, FCVTPS/PU, FCVTMS/MU, FCVTAS/AU (S/D to W/X), FRINTN, FRINTP,
FRINTM, FRINTZ, FRINTA, FRINTX, FRINTI (S, D), FCVT (S to D, D to S, H to
S and D) inline,
bit-exact with fparith.zig, with the interpreter call on the rest; FMOV,
FABS, FNEG (register), FMOV (immediate) and FCSEL need no slow path. The
arithmetic fast path needs FPCR.RMode = nearest. FCVT
from half takes a zero or normal half (exact under any FPCR, no flags) with
integer ops and calls on subnormals and exponent 31. Contiguous scalar FCVT
and min/max operations can stay in binary32 when their inputs are signed
zeros or in-range normals exactly representable in that precision. The
emitter restores the final S or D width of each destination. With FZ set, it also
checks operands for subnormals. FADD, FSUB, FMUL, FDIV and FSQRT check
that a normal result is away from both
ends of the range is no NaN, infinity or tiny value, and with FZ = 0 a
denormal operand raises nothing, so IXC is the only flag that can arise
and wasm's result is Arm's. The hot path is one test and branch: such a
result with FPSR.IXC already set (FPCR and FPSR in one load) is written,
and FPSR is not. Behind it, ±0.0 results take the fast path when exact (a
zero sum always; FMUL, FDIV and FSQRT only from a zero first operand,
either for FMUL), and with FPSR.IXC clear IXC is computed exactly: TwoSum
for FADD/FSUB, the exact product in double for single FMUL/FDIV/FSQRT,
significant bits for SCVTF/UCVTF, the round trip for FCVT to single;
double FMUL/FDIV/FSQRT call the interpreter then. Scalar
FMAX/FMIN/FMAXNM/FMINNM run inline via wasm min/max for non-NaN results
with no subnormal operands when FZ is set. Scalar FMADD/FMSUB/FNMADD/FNMSUB run inline while
FPCR allows fast path and FPSR.IXC is already set, with operands in range
or ±0.0 (one test of FPCR and the operands, IXC checked with the result: a
branch on IXC alone first made the IXC-set path about 12% slower,
2026-11-24): single promotes to f64 and rejects
exact ties (`0x1000_0000`); double uses Dekker TwoProd + Knuth TwoSum over
bounded exponents (`580..1460`) and rejects exact powers of two or errors
near 0.5 ULP. An exact zero result takes the path with any FPSR (single: a
zero sum in f64; double: non-zero operands with the result and both errors
zero, so +0). Where the host's multiply-adds are fused (`jc.fma_ok`), the
four forms are instead lane 0 of `f64x2`/`f32x4.relaxed_madd` or
`relaxed_nmadd` over the operand vectors directly (`fmaFused`):
FPCR, FPSR.IXC and a result in range (which rules out NaN and infinite
operands), or an exact zero (zero addend and a zero factor, or factors
whose biased exponents add up to at least 151 or 1076, so that a zero result
is an exact cancellation). With FZ set, the result in range also needs
operands that are not subnormal, and an exact zero calls the interpreter:
checking its operands as well cost about 70 module bytes per op, enough
that a region of glibc `sin` no longer grew within the 32 KiB emit
buffer (np.sin on float64 5-7% slower, 2026-12-05). Other cases use the
interpreter; with IXC clear it is a call as before (2026-12-01, i7-10700K,
a loop of 32 FMADDs: double 103 to 529 MIPS, single 226 to 442 with IXC
set; IXC clear 27.1 against 27.5 and 30.9 against 31.0; kbench `fp` 309 to
562). FCVTZS/FCVTZU and the other FCVT*[SU] do all of toFixed inline (NaN
to 0, saturation, IOC) under any RMode, rounding in binary64 first; they
call the interpreter for subnormal inputs with FZ set. FRINT* round in
binary64 (FRINTA: the truncation, one more away from zero when the cut
fraction is at least a half; FRINTX and FRINTI pick by FPCR.RMode, FRINTX
ORs in IXC when the value changed) and call the interpreter only for a NaN
or, with FZ set, a denormal operand. FNMUL is FMUL's path with the written
sign flipped; the fixed-point forms scale by 2^fbits, which is exact. The slow path stores only the operands the interpreter reads
and loads only what it writes.

**FP entry checks.** A module takes an FP level from the state when it is
compiled (`fpBegin`, `fpStateLevel`): 1 while FPCR has RMode nearest and FZ clear and
FPSR holds IXC, 2 if FPSR also holds IOC, DZC, OFC and UFC, else 0; 0
also without SIMD, in v2 modules and with a member that runs MSR FPCR or
MSR FPSR. So a module with a level has no MSR of them, and inside one
call of it nothing changes FPCR or clears an FPSR flag: interpreter calls
only OR flags in, and the kernel runs only after the module returns. A member with FADD,
FSUB, FMUL, FNMUL, FDIV, FSQRT, fused FMADD/FMSUB/FNMADD/FNMSUB (where
`jc.fma_ok`), FADD, FSUB, FMUL, FMULX, FDIV .4s or .2d or fused FMLA/FMLS
(FMUL, FMULX, FMLA and FMLS vector and by element, Q = 1) checks the
level's FPCR and FPSR bits once where it starts (`fpEntry`: one load and
branch; a failure hands op 0 back), and those
ops then test only their result: at level 1 that no flag but IXC can have
been raised (a sum or root: it is finite; the others: in range, or exact
because a factor or the dividend is zero, scalar fused FMADD also an exact
cancellation as in `fmaFused`), at
level 2 that it is no NaN (Arm's payload); scalar FADD to FSQRT keep
`fpDomain`'s V-register form and fused FMADD `fmaFused`'s, without their
FPCR/FPSR test and cold paths. Anything else hands the op back, or, in a
block whose results failed often (Calls, below), calls the interpreter. The
vector forms test all of it in one mask without a branch on zero lanes
(`noFlagMask`): Geekbench's Object Remover squares pixel differences that
are zero at random, and with such a branch its loop ran 1.3 times slower at
level 1 than at level 0. Its constants are locals (`cm.l_fpk`, `fpConsts`), since
a `v128.const` takes 18 bytes and larger code leaves loops of several
blocks split over modules; the branch tests the mask's `bitmask`
(`notAllLanes`), fewer instructions than `all_true` on x86-64. A run of grouped .4s ops
(`emitFpRun`) in such a member skips its FPCR and FPSR.IXC test. FPSR is
exact at every exit: a check segment (next) leaves its flags to its end, and
no exit from inside one keeps what it did.

**FP check segments** (vec.zig `Seg`, `segBefore`, `segAfter`). In a checked
member, three or more .4s FADD, FSUB, FMUL, FMLA or FMLS (Q = 1, by element
too), with nothing between them but loads into V registers and ALU ops
without NZCV, test their results once, after the last one. Until then only V
and X registers change. Those that the segment reads and then overwrites
(any X it writes) are copied to locals first (up to 20 V and 6 X, else it
ends earlier); a failed test, a fault or a TLB miss puts them back and hands
the segment's first op back, so the interpreter runs all of it, with exact
FPSR, NaNs and fault state. The budget, polls, side exits, stores, flags and
interpreter calls are never inside one. The test rejects some results that
each op's own passes (tiny factors) and passes others (an exact zero of a
sum), both exactly:

- Level 1: each factor lane is zero or at least 2^-51 in magnitude, so that
  products and their sums are multiples of 2^-149 and a tiny result is exact
  (no UFC); and each result is finite. An infinity or a NaN goes on into the
  result of an op that takes it as a whole operand, so only results that no
  later op of the segment takes so are tested.
- Level 2: no such result is a NaN.

A failure counts as an op's result does (Calls, below), and a block marked
for it has no segments, only the per-op checks. A load into V registers that
misses the TLB runs on and shares no check (Memory), so only a fault or the
miss of a constant address leaves from inside: it counts for its own access
(`jc.missedOp`, `ivHandBack`), while `run` resumes at the segment's first
op, and a shared check across a page end (`spanHandBack`) is never inside
one. Without segments the checks took 55% of the time of Geekbench's
Background Blur and 31% of Structure from Motion's, about 14 x86
instructions per op (2026-12-24).

A module's level follows what the guest does:

- Each failure counts against the module (`fpFail`, `jc.fpHandBack`). At
  256 within 2^24 instructions that the CPU retired (`fp_miss_limit`,
  `fp_window_shift`) the module is compiled again at the start of the next
  `run`, in one of two ways by what failed last.
- **Calls.** An op's result: the block is marked (`FpCap.calls`) and the
  module keeps its level (or takes a higher one that the FP state allows by
  then). The marked block's ops call the interpreter for a result that fails
  its check (`Ext.fp_calls`, `checkFailed`) and run on, each op with its own. A lower level would
  not help: level 1 rejects every result that level 2 does (a NaN), and
  level 0 calls the interpreter for them too. A block is marked once, so
  this costs one compile per block (Ray Tracer's ray and box tests make a
  NaN of infinity times zero). If other blocks' marks and caps hold its
  set, or the host has no table, the module goes down instead.
- **Down.** The FP state at a member's entry: the module is compiled one
  level lower, down to level 0, where every
  op keeps its own guard and inline cold path. Rarer failures and short
  bursts (a new thread, whose FPSR is clear) lower nothing: compiling
  again costs more, as the engine runs a new module in its slow tier at
  first. The module keeps its members (`fpRelevel`): freed blocks would
  gather into other regions once each is hot again.
- **Caps.** Lowering caps the level of the module's blocks (`jc.fpCap`,
  `State.fp_cap`: 1024 pcs per CPU, 4 ways) for 2^28 instructions.
  A block that fails again soon after its cap ran out is capped four times
  as long, up to 2^40 (`fpLower`), so entry checks that always fail cost a
  number of compiles that grows with the logarithm of the running time.
  A module keeps the end of its blocks' caps (`PoolEntry.fp_hold`), so an
  evicted cap does not let it be raised early.
- **Up.** When the budget or an interrupt stops `run`, the module that ran
  last is a sample of the hot code (the kernel's slices are 200,000
  instructions). One found 8 times (`fp_sample_limit`) below the level
  that the FP state and its caps allow, because it was compiled before
  the guest's first inexact result or its cap ran out, is compiled again
  with the same members at the start of the next `run` (`fpSample`,
  `fpRelevel`). Compiled code has no part in it. Modules without an op that
  relies on the check, or with an MSR of FPCR or FPSR, are left alone, and
  so is one whose raise did not work (the host refused the module); it is
  still lowered when its checks fail.

**CRC32** (`crc.zig`; while the compiling CPU has CRC32 enabled, else a
call that raises ILLEGAL): slicing-by-8 over `jc.CrcTab` (cpu-relative,
filled by `jitcore.init`, 8 KiB per polynomial): one `i64.load32_u` per
data byte of Wn ^ data, all independent, XORed (CRC32B 44 module bytes,
CRC32X 167). Carry-less multiply with Barrett reduction (core.bitmanip's
multiply-and-mask products) ran a dependent CRC32X loop at 52M steps/s
against the tables' 127M (2026-12-05, Node 24, i7-10700K). A guest
checksum loop (four CRC32X per 32 bytes, CRC-32 and CRC-32C) ran at 41
MIPS with interpreter calls and 245 MIPS inline.

**Loads into XZR.** The tier leaves an integer load whose Rt (or Rt2) is
XZR `generic` (slot 32 is XZR for the ops). Compiled code runs it as its
load kind (`ops.xzrLoad`; mem.zig drops the write to XZR). V8 pops its
padding register so (`ldp xzr, x30, [sp], #16`).

## Atomics in compiled code (`atomic.zig`)

Inline: LDAR, LDAPR (as LDAR), STLR, LDAPUR and STLUR (as LDAR and STLR
at Xn|SP + imm9, the LDAPURS* forms sign-extending the loaded value),
LDXR, LDAXR, STXR, STLXR (B, H, W, X), LD<op> and SWP (every size and operation), CAS (every size), CLREX,
DMB and DSB (SMP: `c.barrier`'s seq_cst RMW of Hart.fence_word; on one
CPU the tier makes them `nop`), ISB (nothing: the block ends after it
and `run` checks the epoch) and DC ZVA. Pairs (LDXP, STXP, LDAXP, STLXP) and CASP stay calls
(no measured workload runs them). LSE forms are translated only while the
compiling CPU has LSE enabled, LDAPUR and STLUR only while it has LRCPC.

- **Semantics** are excl.zig's and lse.zig's field for field: LDXR opens
  the monitor in `struct kw_cpu` (Hart.resv, Hart.resv_val,
  Priv.excl_size, Priv.excl_val2 = 0), STXR stores only when resv == va
  and excl_size == bytes, closes the monitor either way and writes Ws
  last. The kernel's clears write the same fields, which compiled code
  reads from memory each time.
- **Faults**: a misaligned address and every data-TLB miss hand back
  before anything is written. Everything that may store takes the write
  TLB (so stores into decoded code go to the interpreter): STLR, STXR (also
  when its monitor does not hold), LD<op> into XZR and a failing CAS
  (RMWs need write permission), DC ZVA over its aligned 64 bytes.
- **One CPU**: plain wasm loads and stores (a module never stops inside an
  op).
- **SMP** (`c.smp`: the build decides, not whether the memory is shared):
  every access is a wasm atomic as the interpreter's builtins compile:
  LDAR/LDXR `i64.atomic.load*`, STLR `i64.atomic.store*`, STXR an
  `i64.atomic.rmw*.cmpxchg` against resv_val, CAS one cmpxchg,
  LDADD/LDCLR (AND with ~Rs)/LDEOR/LDSET/SWP one `i64.atomic.rmw*`, min
  and max a CAS loop. All seq_cst, so every acquire/release variant is
  covered and interpreter and compiled code on different CPUs mix safely.
  V8 accepts atomics on a non-shared memory (the wasm64 unit tests of an
  atomics build); host addresses are naturally aligned. DC ZVA stays eight
  plain stores.

## AdvSIMD and crypto (`vec.zig`)

With SIMD (`jc.simd_ok`; js/core/jit.ts sets caps bit 5 after
`WebAssembly.validate` of a small v128 module, which V8 on an x86-64
without SSE4.1 refuses) the V registers are v128 locals and vec.zig
translates the AdvSIMD and crypto ops OpenSSL, musl, V8 and zlib run.
Without SIMD, or while an op's feature is off for the compiling CPU
(`vec.enabled` reads `a64.isa` of `Emit.cpu()`), they are calls. The
decode routes by `decode.route` and then takes each group file's own masks
and legality rules, so it accepts only words the reference runs with
exactly that meaning.

- **Lane ops.** Three same (ADD, SUB, CMEQ, CMTST, CMGT, CMGE, CMHI, CMHS
  (64-bit unsigned compares with the sign bits flipped: wasm has no
  unsigned i64x2 compare), [SU]MAX, [SU]MIN, MUL, MLA, MLS (B lanes: the
  low bytes of extmul of both halves), URHADD (S lanes: (a | b) - ((a ^
  b) >> 1)), USHL/SSHL and URSHL/SRSHL (S and D lanes lane by lane in
  i64; B and H lanes a multiply by 2^count from a swizzle table, the
  product's low half for left shifts, its high half for right ones);
  scalar D forms; [SU]HADD, SRHADD, [SU]HSUB without a wider
  intermediate ((a & b) + ((a ^ b) >> 1) and its relatives), [SU]ABD,
  [SU]ABA as max - min, PMUL by eight masked shifts), pairwise
  ADDP/[SU]MAXP/[SU]MINP, ADDP (scalar), across lanes (ADDV, [SU]MAXV,
  [SU]MINV by halving shuffles; [SU]ADDLV by extadd_pairwise into i32
  lanes, S lanes extended to i64), two-reg misc (CNT, NOT, ABS, NEG,
  compares with zero, also their scalar D forms; SHLL(2); [SU]ADDLP and
  [SU]ADALP (extadd_pairwise; S lanes in i64), CLZ and CLS (nibble table
  swizzles, widened by halves), RBIT), shift by immediate ([SU]SHR,
  [SU]SRA, [SU]RSHR, [SU]RSRA (adding bit k - 1 of the operand), SHL,
  SLI, SRI, [SU]SHLL(2), SHRN(2), RSHRN(2); a right shift by the element
  size, which wasm takes modulo, is folded at decode), three different
  ([SU]MULL, [SU]MLAL, [SU]MLSL by extmul; [SU]ADDL/SUBL/ADDW/SUBW;
  [SU]ABDL, [SU]ABAL; [R]ADDHN(2), [R]SUBHN(2) by a shuffle of the high
  halves), by element (MUL, MLA, MLS, [SU]MULL, [SU]MLAL, [SU]MLSL, FMUL,
  FMLA, FMLS), BSL/BIT/BIF, ORR/BIC (immediate), SMOV, INS (general) of
  B/H/S lanes. SDOT/UDOT (vector and by element, DOTPROD on): the bytes
  of each operand regrouped by two shuffles into even and odd pairs,
  widened to 16 bits and summed by two `i32x4.dot_i16x8_s`, then added to
  Vd.
- **Saturating forms** (vector and scalar): [SU]QADD, [SU]QSUB (B, H lanes
  wasm's `add_sat`/`sub_sat`, S, D lanes carry and overflow bits),
  SQDMULH, SQRDMULH (also by element; H SQRDMULH is `q15mulr_sat_s`),
  SQABS, SQNEG, SQXTN, UQXTN, SQXTUN (2), SQSHL, UQSHL, SQSHLU (immediate),
  SQ[R]SHRN, UQ[R]SHRN, SQ[R]SHRUN (2) (the wide lanes clamped, then
  packed), SQDMULL, SQDMLAL, SQDMLSL (also by element). FPSR.QC is exact:
  a v128 nonzero in exactly the saturated lanes (a mask, or the result
  xor the wrapped one), inactive lanes cleared, ORs QC in behind one
  `any_true` branch. SUQADD, USQADD and the shifts by register stay calls.
- **AdvSIMD FP fast paths.** Vector FADD, FADDP, FSUB, FMUL, FDIV, FMAX, FMIN,
  FMAXNM, FMINNM, FSQRT, FCMEQ, FCMGE, FCMGT, compares with zero (2S, 4S,
  2D), FABS, FNEG (all bits, no fast-path guard), FMLA/FMLS (vector and
  by-element: 2S/4S promoted to f64x2, 2D uses the scalar TwoProd and
  TwoSum method lane by lane. Where the host multiply-adds are fused,
  all three use `relaxed_madd`/`relaxed_nmadd`), and
  2S/4S SCVTF/UCVTF (when IXC is clear, all active integer magnitudes
  must be at most 2^24) and FCVTZS/FCVTZU
  (per-lane range checks); the arithmetic checks each lane for a normal
  exponent or an exact zero, and checks active operand lanes for
  subnormals with FPCR.FZ set. FADDP shuffles adjacent pairs into
  the same add path. Q = 0 keeps inactive source lanes out of the checks.
  Fused FMLA/FMLS also admits exact power-of-two scaling with a zero addend
  with IXC clear. Runs of 3–16 full-width single-precision adds, pairwise
  adds, subtracts and fused multiply-adds share one input range check when
  IXC is sticky. Each multiply takes its factors from outside the run.
  Individual FADDPs also accept all-zero results with IXC clear, and
  FMLA/FMLS accepts zero multiplicands with zero addends after checking
  the result and FZ inputs.
  Other input ranges and FP modes execute the individual checked operations.
  The same paths run FABD (FSUB's guard), FMULX (FMUL's guard, which
  keeps 0 times infinity, 2.0 on Arm, on the call), FACGE/FACGT (FCMGE/FCMGT of
  absolute values), FMAXP, FMINP, FMAXNMP, FMINNMP (FMAX's guard over the
  pairs), and the scalar forms FCMEQ, FCMGE, FCMGT (register and #0),
  FCMLE/FCMLT #0, FACGE, FACGT, FABD, FMULX, FMUL/FMULX/FMLA/FMLS by element, FADDP,
  FMAXP, FMINP, FMAXNMP, FMINNMP (S, D) with lane 0 broadcast to every lane
  and only lane 0 kept. FMAXV, FMINV, FMAXNMV, FMINNMV reduce by halving
  when no lane is a NaN (FZ: a denormal). FRINTN/M/P/Z (wasm
  nearest/floor/ceil/trunc), FRINTA (trunc, then away from zero where the
  cut fraction is at least 1/2), FRINTX and FRINTI (by FPCR.RMode; FRINTX
  ORs in IXC) for lanes that are not NaNs (FZ: denormals). FCVT{N,M,P,A}{S,U}
  (and FCVTZ* on D lanes, lane by lane) round the same way, take the path
  when every rounded lane is in the integer range, and OR in IXC where a
  lane was not integral. SCVTF/UCVTF on D lanes convert lane by lane: exact
  for integers of at most 53 significant bits, else with RMode nearest and
  IXC ORed in. FCVTL(2) (S to D) needs no NaN (FZ: denormal) lane, FCVTL(2)
  (H to S) every lane a zero or normal half (as scalar FCVT from half); FCVTN(2)
  (D to S) needs RMode nearest and every result a normal single with
  biased exponent 2..253 or a zero from a zero, and ORs in IXC unless the
  round trip is exact. FCVTN to half, FCVTXN, the
  estimates and the fixed-point conversions are calls. FRECPS and FRSQRTS
  use fused negative multiply-add when available and otherwise call out.
  Off the fast path, `vecFpSlow`
  stores only the V registers read and calls `opexec.jitFp` without
  spilling unrelated locals.
- **Permutations.** UZP, ZIP, TRN, EXT, REV16/32/64, DUP (element), INS
  (element), XTN(2) and SHRN(2)'s packing are one `i8x16.shuffle` each;
  UZP/ZIP/TRN and EXT indices come from `simd_move.permuteOp`/`ext` run at
  decode on numbered bytes, so they are the reference's by construction.
  TBL/TBX: `i8x16.swizzle` per table register on the index minus 16 j
  (swizzle gives 0 from 16 on, TBL's rule), TBX a bitselect.
- **Loads and stores.** LD1-4/ST1-4 (multiple structures, 1-4 registers),
  LD1-4/ST1-4 (one lane), LD1R-LD4R, LDP/STP/LDNP/STNP of S, D and Q: one TLB check
  over the whole access (else handed back; a load runs on after a miss
  unless it faults, Memory), then v128 loads and stores
  (with byte shuffles for LD2-4/ST2-4; one lane or splat access per
  register for the single-structure forms), writeback last.
- **AES.** Table lookups in `jc.AesTab` (cpu-relative, filled from core.aes
  by `jitcore.init`). AESE/AESD do AddRoundKey and leave the state pending
  in a v128 scratch (`vec.Ext`); if the next op is AESMC (AESIMC) of that
  register into itself, the pair is one T-table round (per column four
  i32 loads of `te`/`td` rotated by row and XORed); any other op first
  writes the pending register (S-box bytes), and so does every path out
  (`vec.sync`, first in emit.zig's `sync` and `syncHead`). Nothing can
  leave between the two ops of a pair, so the fusion is exact. Not
  constant-time on the host (a64/isa.md, Crypto).
- **PMULL/PMULL2 .1Q**: Karatsuba over the 32-bit halves, each 32x32
  carry-less product core.bitmanip's multiply-and-mask sequence.
- **SHA**: SHA1C/P/M and SHA256H/H2 run their four rounds on i32 locals
  (`l_w`), renaming state words instead of moving them; SHA512H/H2 on i64
  locals; SHA1H and the schedule updates are lane operations. EOR3, BCAX,
  RAX1, XAR are v128 logic and rotates (while the CPU has SHA3).

## Tests

- `jit/tests.zig` (native and wasm64): a hand-back resumes at op k with
  XZR = 0; a compiled self-loop retires exactly its budget and polls
  `*irq_pending` (raised from the compile hook) and the code epoch at its
  back edge; two blocks on two pages that branch to each other grow into
  one region; a flush asked for during a compile. The compile hook
  (`Hook`, called by the JIT host after every compile, inside the compile
  window) stands in for another CPU; `Hook.call` runs a family test's own
  action there.
- **Kind tests** (kindtest.zig, one line per kind in each family file).
  ALU generators (`Rel`) put a `relate` word before a third of the ops (the
  second source a relative of the first); flag producers mix in `soup`
  (CSEL, CCMP, ADC, MRS/MSR NZCV, an FP op, B.cond, a faulting load); lazy
  flags have their own tests (consumed after an unrelated op, overwritten
  unread, live across a hand-back, exit or side exit, a fault between
  producer and consumer, self-loops with `head_dead`). Memory kinds run
  from cold and warm TLBs (`warm_tlb`) and with writable code pages
  (`rwx_code`), with addresses at page ends, straddling, unmapped,
  read-only, wrapping past 2^64, and one group in eight closing a loop so
  later passes hit the TLB. vec.zig draws every class with random fields
  (so reserved and untranslated neighbours too) between MOVI edge vectors,
  AES pairs as OpenSSL writes them plus every broken pairing, and the
  translated AdvSIMD FP forms over FP edge lanes (also rounding ties,
  integer limits, single precision's ends) with random
  Q and sz, every rounding mode, FPSR read back, and the saturating forms
  and SHA3 over lane and narrow-range
  end values (some saturating only in inactive lanes), with FPSR cleared
  before and read after most of them.
  generic.zig's forms and the FP fast paths run over FP edge values with
  random FPCR, reading FPSR after half the ops (the end state alone hid a
  missing IXC). atomic.zig mixes monitor sequences, CAS made to pass, and
  aliased registers.
- branch.zig's own tests: every B.cond against every NZCV value, CBZ/CBNZ
  and TBZ/TBNZ on edge values and every bit, each as side exit, self-loop
  terminator, terminator as a block's last instruction (`max_block`) and
  inside a region; every budget from 1 to 99 over a self-loop, a two-page
  call loop, a BR loop and a self-loop run as a region's guest (also with
  every poll stopping on a changed code epoch); an interrupt during a compile stops loops at
  the exact count; a second `kw_cpu` storing SVC over a compiled loop and
  executing IC IVAU makes the loop leave at its next back edge or checked
  entry.
- **The JIT fuzz**: the block fuzz (a64/tier.md) in the wasm64 unit tests,
  with a random threshold (eager or 1..200), region size and growth
  threshold, and a flush during every other compile. 2026-11-18: 3000
  programs with every branch and memory kind compiled and 10000 with
  every ALU kind (before those streams merged), no difference.
- The guests in JIT mode (a64.md, Tests), with and without SIMD and
  lowered to memory32.
- A second `kw_cpu` of the test machine (`newCpu`) never compiles: the
  slot pool belongs to the wasm instance, which both share here.

Mutation checks (2026-11-17/18): dozens of single-point mutations in every
family (wrong condition codes, flags, shift counts, register order,
widths, writeback order, missing guards, monitor fields, sync and poll
points, SIMD lane and shuffle indices) are each caught by `zig build
test`. Known gaps: a back-edge or checked-entry budget test off by one
(`jl < ninsn - 1`) lets jl wrap, so it shows as a hanging test, not a
failed assertion; CAS or STXR made plain on SMP is caught only by kwtest
on 4 CPUs; equivalent mutants: a narrow cmpxchg's expected value left
unmasked (wasm wraps it), a dropped sign extension of an XZR load value.
