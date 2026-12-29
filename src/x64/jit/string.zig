// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// MOVS, STOS, REP SCASB and REP CMPSB in compiled code. They stay generic
// ops in the decoded tier; compiled code recognises them from the packing
// (`form`), as x87.zig does x87 forms, and runs inline page-chunked loops
// matching the reference executor (ctrl.execString): DF clear, #AC off,
// flat segments, TLB-resident pages, and no forward overlap for MOVS.
// Anything else calls the reference after committing completed pages'
// progress, so a fault or TLB miss hands back at the exact element, and
// large operations hand off every ctrl.rep_chunk units to yield cleanly.
//
// Both charge the work beyond one instruction to the budget at once (jl),
// so a compiled loop of large copies ends its time slice as the other tiers
// do.
const std = @import("std");
const ops = @import("../ops.zig");
const state = @import("../state.zig");
const ctrl = @import("../ctrl.zig");
const opexec = @import("../opexec.zig");
const jc = @import("../../emu/jitcore.zig");
const kwemu = @import("../../emu/kwemu.zig");
const jit = @import("emit.zig");
const cm = @import("common.zig");
const Op = ops.Op;
const Use = jit.Use;
const Emit = jit.Emit;
const At = jit.At;
const W = jc.W;
const S = cm.S;

pub const Kind = enum { movs, stos, scas, cmps };

pub const Form = struct {
    kind: Kind,
    rep: bool,
    /// F3 (REPE/REP) when true, F2 (REPNE) when false.
    repz: bool,
    /// element bytes
    step: u8,
};

pub fn form(o: Op) ?Form {
    if (o.h != .generic) return null;
    const zero: [16]u8 = @splat(0);
    const insn = ops.unpackGeneric(o, &zero) orelse return null;
    if (insn.is_vex or insn.map != .one or insn.p_lock) return null;
    if (insn.addr_size != @as(u8, if (insn.is_compat) 32 else 64)) return null;
    const rep = insn.p_f3 or insn.p_f2;
    const kind: Kind = switch (insn.op) {
        0xa4, 0xa5 => .movs,
        0xaa, 0xab => .stos,
        0xae => if (rep) .scas else return null,
        0xa6 => if (rep) .cmps else return null,
        else => return null,
    };
    // a source segment other than DS that has an effect
    if ((kind == .movs or kind == .cmps) and (insn.seg >= 5 or (insn.is_compat and insn.seg != 0))) return null;
    return .{
        .kind = kind,
        .rep = rep,
        .repz = insn.p_f3,
        .step = if (insn.op & 1 == 0) 1 else insn.op_size >> 3,
    };
}

fn regs(f: Form) u16 {
    var r = cm.xbit(state.RDI);
    if (f.kind == .movs or f.kind == .cmps) r |= cm.xbit(state.RSI);
    if (f.rep) r |= cm.xbit(state.RCX);
    return r;
}

pub fn usage(o: Op) ?Use {
    const f = form(o) orelse return null;
    const reads_ax = f.kind == .stos or f.kind == .scas;
    const writes_flags = f.kind == .scas or f.kind == .cmps;
    return .{
        .read = regs(f) | (if (reads_ax) cm.xbit(state.RAX) else 0),
        .write = regs(f),
        .flags_read = true,
        .flags_write = writes_flags,
    };
}

// i64 temporaries (safe with and without host SIMD)
const l_count = cm.l_t;
const l_chunk = cm.l_t + 1;
const l_src = cm.l_t + 2;
const l_dst = cm.l_t + 3;
const l_val = cm.l_t + 4;
const l_ret = cm.l_t + 5;
const l_units = cm.l_t + 6;
const l_n = cm.l_t + 7;

// Extra i64 scratch in l_u (only used inside string fast path)
const l_ptr = cm.l_u;
const l_rem = cm.l_u + 1;
const l_last_a = cm.l_u + 2;
const l_last_b = cm.l_u + 3;
const l_done = cm.l_u + 4;

const charge_off: u64 = jc.priv_off + @offsetOf(@FieldType(kwemu.Cpu, "priv"), "x64") + @offsetOf(state.Priv, "rep_charge");

fn brIf(e: *Emit, depth: u32) void {
    e.op(W.br_if);
    e.uleb(depth);
}

fn br(e: *Emit, depth: u32) void {
    e.op(W.br);
    e.uleb(depth);
}

/// Push host address of `cm.l_va` (as i64) after `tlbProbe` succeeded.
fn tlbHost64(e: *Emit, tlb_off: u64) void {
    if (e.mem32) {
        e.get(cm.l_e32);
        e.mem(W.i32_load, 2, e.tlbAt(tlb_off) + 8);
        e.get(cm.l_va);
        e.op(W.i32_wrap);
        e.op(W.i32_add);
        e.op(W.i64_ext_u);
    } else {
        e.get(cm.l_e);
        e.addr();
        e.mem(W.i64_load, 3, e.tlbAt(tlb_off) + 8);
        e.get(cm.l_va);
        e.op(W.i64_add);
    }
}

/// Probe `n_bytes` at GPR `r` (already known to fit inside one page); sets
/// `host` or branches to `slow_depth` on TLB miss / non-canonical VA.
fn probePage(e: *Emit, r: u8, tlb_off: u64, n_bytes_local: ?u32, fixed_size: u64, host: u32, slow_depth: u32) void {
    e.get(cm.localGpr(r));
    if (e.x.is_compat) {
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
    }
    e.set(cm.l_va);
    if (n_bytes_local) |nb| {
        // Since nb fits within the page of l_va, probing 1 byte at l_va checks
        // canonical + page TLB tag + permissions for the entire chunk.
        _ = nb;
        e.tlbProbe(tlb_off, 1);
    } else {
        e.tlbProbe(tlb_off, fixed_size);
    }
    brIf(e, slow_depth);
    tlbHost64(e, tlb_off);
    e.set(host);
}

/// Remaining whole elements in the current 4 KiB page of GPR `r`.
fn pageRoomElems(e: *Emit, r: u8, step: u8) void {
    e.k64(4096);
    e.get(cm.localGpr(r));
    e.k64(0xfff);
    e.op(W.i64_and);
    e.op(W.i64_sub);
    if (step > 1) {
        e.k64(std.math.log2_int(u8, step));
        e.op(W.i64_shr_u);
    }
}

/// RAX's element repeated in every element of l_val.
fn repeated(e: *Emit, step: u8) void {
    e.get(cm.localGpr(state.RAX));
    if (step < 8) {
        e.k64((@as(u64, 1) << @intCast(@as(u32, step) * 8)) - 1);
        e.op(W.i64_and);
        e.k64(switch (step) {
            1 => 0x0101_0101_0101_0101,
            2 => 0x0001_0001_0001_0001,
            else => 0x0000_0001_0000_0001,
        });
        e.op(W.i64_mul);
    }
    e.set(l_val);
}

fn advanceBy(e: *Emit, r: u8, bytes_local: ?u32, fixed: u64) void {
    e.get(cm.localGpr(r));
    if (bytes_local) |bl| e.get(bl) else e.k64(fixed);
    e.op(W.i64_add);
    if (e.x.is_compat) {
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
    }
    e.set(cm.localGpr(r));
}

/// Takes `u_loc` units from the budget; what jl does not cover stays in
/// Priv.rep_charge, which the run loop takes.
fn chargeUnitsLocal(e: *Emit, u_loc: u32) void {
    e.get(u_loc);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    e.get(u_loc);
    e.get(jc.l_jl);
    e.op(W.i64_gt_u);
    e.open(W.@"if", W.void_t);
    e.get(jc.l_cpu);
    e.addr();
    e.get(jc.l_cpu);
    e.addr();
    e.mem(W.i64_load32_u, 2, charge_off);
    e.get(u_loc);
    e.op(W.i64_add);
    e.get(jc.l_jl);
    e.op(W.i64_sub);
    e.mem(W.i64_store32, 2, charge_off);
    e.get(jc.l_jl);
    e.set(u_loc);
    e.close();
    e.get(jc.l_jl);
    e.get(u_loc);
    e.op(W.i64_sub);
    e.set(jc.l_jl);
    e.close();
}

/// Fill `l_chunk` bytes at `l_dst` with the repeated 64-bit pattern in `l_val`
/// (each element is `step` bytes, `step` in {2, 4, 8}).
fn fillPattern(e: *Emit, step: u8) void {
    e.get(l_dst);
    e.set(l_ptr);
    e.get(l_chunk);
    e.set(l_rem);

    if (e.simd) {
        e.get(l_val);
        e.vop(S.i64x2_splat);
        e.set(cm.l_q);
        e.open(W.block, W.void_t);
        e.open(W.loop, W.void_t);
        e.get(l_rem);
        e.k64(16);
        e.op(W.i64_lt_u);
        brIf(e, 1);
        e.get(l_ptr);
        e.addr();
        e.get(cm.l_q);
        e.vop(S.v128_store);
        e.uleb(0);
        e.uleb(0);
        e.get(l_ptr);
        e.k64(16);
        e.op(W.i64_add);
        e.set(l_ptr);
        e.get(l_rem);
        e.k64(16);
        e.op(W.i64_sub);
        e.set(l_rem);
        br(e, 0);
        e.close();
        e.close();
    } else {
        e.open(W.block, W.void_t);
        e.open(W.loop, W.void_t);
        e.get(l_rem);
        e.k64(8);
        e.op(W.i64_lt_u);
        brIf(e, 1);
        e.get(l_ptr);
        e.addr();
        e.get(l_val);
        e.mem(W.i64_store, 0, 0);
        e.get(l_ptr);
        e.k64(8);
        e.op(W.i64_add);
        e.set(l_ptr);
        e.get(l_rem);
        e.k64(8);
        e.op(W.i64_sub);
        e.set(l_rem);
        br(e, 0);
        e.close();
        e.close();
    }

    if (e.simd) {
        // Optional 8-byte remainder after 16-byte loop
        e.get(l_rem);
        e.k64(8);
        e.op(W.i64_ge_u);
        e.open(W.@"if", W.void_t);
        e.get(l_ptr);
        e.addr();
        e.get(l_val);
        e.mem(W.i64_store, 0, 0);
        e.get(l_ptr);
        e.k64(8);
        e.op(W.i64_add);
        e.set(l_ptr);
        e.get(l_rem);
        e.k64(8);
        e.op(W.i64_sub);
        e.set(l_rem);
        e.close();
    }
    if (step <= 4) {
        e.get(l_rem);
        e.k64(4);
        e.op(W.i64_ge_u);
        e.open(W.@"if", W.void_t);
        e.get(l_ptr);
        e.addr();
        e.get(l_val);
        e.mem(W.i64_store32, 0, 0);
        e.get(l_ptr);
        e.k64(4);
        e.op(W.i64_add);
        e.set(l_ptr);
        e.get(l_rem);
        e.k64(4);
        e.op(W.i64_sub);
        e.set(l_rem);
        e.close();
    }
    if (step == 2) {
        e.get(l_rem);
        e.k64(2);
        e.op(W.i64_ge_u);
        e.open(W.@"if", W.void_t);
        e.get(l_ptr);
        e.addr();
        e.get(l_val);
        e.mem(W.i64_store16, 0, 0);
        e.close();
    }
}

/// Fast path for MOVS and STOS (single or REP, multi-page up to rep_chunk).
/// Leaves for the innermost block (`slow`) if any precondition fails or a page
/// misses the TLB (after committing prior completed pages).
fn fastMove(e: *Emit, f: Form) void {
    const store_only = f.kind == .stos;
    // DF must be clear (and #AC off when step > 1)
    e.get(cm.l_rflags);
    e.k64(if (f.step > 1) (state.DF | 0x40000) else state.DF);
    e.op(W.i64_and);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    brIf(e, 0);
    if (e.x.is_compat) {
        jit.mem.flatTest(e, 0);
        e.op(W.i64_eqz);
        brIf(e, 0);
    }

    if (!f.rep) {
        if (!store_only) probePage(e, state.RSI, jc.tlb_r_off, null, f.step, l_src, 0);
        probePage(e, state.RDI, jc.tlb_w_off, null, f.step, l_dst, 0);
        e.get(l_dst);
        e.addr();
        if (store_only) e.get(cm.localGpr(state.RAX)) else {
            e.get(l_src);
            e.addr();
            e.mem(switch (f.step) {
                1 => W.i64_load8_u,
                2 => W.i64_load16_u,
                4 => W.i64_load32_u,
                else => W.i64_load,
            }, 0, 0);
        }
        e.mem(switch (f.step) {
            1 => W.i64_store8,
            2 => W.i64_store16,
            4 => W.i64_store32,
            else => W.i64_store,
        }, 0, 0);
        if (!store_only) advanceBy(e, state.RSI, null, f.step);
        advanceBy(e, state.RDI, null, f.step);
        return;
    }

    if (store_only) repeated(e, f.step);
    e.k64(0);
    e.set(l_units);

    // Page-chunked loop: depth 0 = loop, depth 1 = slow block, depth 2 = done block
    e.open(W.loop, W.void_t);
    // l_n = min(l_count, pageRoom(RDI), [pageRoom(RSI)])
    pageRoomElems(e, state.RDI, f.step);
    e.set(l_n);
    e.get(l_count);
    e.get(l_n);
    e.get(l_count);
    e.get(l_n);
    e.op(W.i64_lt_u);
    e.op(W.select);
    e.set(l_n);
    if (!store_only) {
        pageRoomElems(e, state.RSI, f.step);
        e.set(l_chunk);
        e.get(l_chunk);
        e.get(l_n);
        e.get(l_chunk);
        e.get(l_n);
        e.op(W.i64_lt_u);
        e.op(W.select);
        e.set(l_n);
    }
    // If an element straddles a page end (l_n == 0), hand off to slow.
    e.get(l_n);
    e.op(W.i64_eqz);
    brIf(e, 1); // slow

    // l_chunk = l_n * step (byte count for this page chunk)
    e.get(l_n);
    if (f.step > 1) {
        e.k64(std.math.log2_int(u8, f.step));
        e.op(W.i64_shl);
    }
    e.set(l_chunk);

    // Probe TLB for src (MOVS) and dst; on miss go slow (l_units charged there).
    if (!store_only) {
        e.get(cm.localGpr(state.RSI));
        if (e.x.is_compat) {
            e.k64(0xffff_ffff);
            e.op(W.i64_and);
        }
        e.set(cm.l_va);
        e.tlbProbe(jc.tlb_r_off, 1);
        brIf(e, 1); // slow
        tlbHost64(e, jc.tlb_r_off);
        e.set(l_src);
    }
    e.get(cm.localGpr(state.RDI));
    if (e.x.is_compat) {
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
    }
    e.set(cm.l_va);
    e.tlbProbe(jc.tlb_w_off, 1);
    brIf(e, 1); // slow
    tlbHost64(e, jc.tlb_w_off);
    e.set(l_dst);

    if (store_only) {
        if (f.step > 1) {
            e.get(l_val);
            e.get(l_val);
            e.k64(8);
            e.op(W.i64_rotl);
            e.op(W.i64_eq);
            e.open(W.@"if", W.void_t);
            e.get(l_dst);
            e.addr();
            e.get(l_val);
            e.op(W.i32_wrap);
            e.get(l_chunk);
            e.addr();
            e.ops(&.{ 0xfc, 0x0b, 0 }); // memory.fill
            e.op(W.@"else");
            fillPattern(e, f.step);
            e.close();
        } else {
            e.get(l_dst);
            e.addr();
            e.get(l_val);
            e.op(W.i32_wrap);
            e.get(l_chunk);
            e.addr();
            e.ops(&.{ 0xfc, 0x0b, 0 }); // memory.fill
        }
    } else {
        // Forward overlap (0 < dst - src < chunk) must copy element-by-element.
        e.get(l_dst);
        e.get(l_src);
        e.op(W.i64_sub);
        e.tee(l_ptr);
        e.get(l_chunk);
        e.op(W.i64_lt_u);
        e.get(l_ptr);
        e.op(W.i64_eqz);
        e.op(W.i32_eqz);
        e.op(W.i32_and);
        brIf(e, 1); // slow

        e.get(l_dst);
        e.addr();
        e.get(l_src);
        e.addr();
        e.get(l_chunk);
        e.addr();
        e.ops(&.{ 0xfc, 0x0a, 0, 0 }); // memory.copy
    }

    // Commit this page chunk to guest registers and unit counter.
    if (!store_only) advanceBy(e, state.RSI, l_chunk, 0);
    advanceBy(e, state.RDI, l_chunk, 0);
    e.get(l_count);
    e.get(l_n);
    e.op(W.i64_sub);
    e.tee(l_count);
    e.set(cm.localGpr(state.RCX));

    // units += (l_chunk + 63) / 64
    e.get(l_units);
    e.get(l_chunk);
    e.k64(63);
    e.op(W.i64_add);
    e.k64(6);
    e.op(W.i64_shr_u);
    e.op(W.i64_add);
    e.set(l_units);

    // Done if l_count == 0
    e.get(l_count);
    e.op(W.i64_eqz);
    e.open(W.@"if", W.void_t);
    // Subtract 1 for the instruction's own block charge
    e.get(l_units);
    e.k64(1);
    e.op(W.i64_sub);
    e.set(l_units);
    chargeUnitsLocal(e, l_units);
    br(e, 3); // done (depth 0=if, 1=loop, 2=slow, 3=done)
    e.close();

    // Yield via slow path once we reach rep_chunk units
    e.get(l_units);
    e.k64(ctrl.rep_chunk);
    e.op(W.i64_ge_u);
    brIf(e, 1); // slow

    br(e, 0); // next page chunk
    e.close(); // loop
}

/// Set exact SUB8 architectural RFLAGS from `l_last_a` and `l_last_b` (both u8).
fn commitScanFlags(e: *Emit) void {
    // Every flag, whatever of them is live after the op: this runs in a
    // conditional arm, whose others leave exact flags in l_rflags.
    const cf_only = e.x.alu.cf_only;
    e.x.alu.cf_only = false;
    defer e.x.alu.cf_only = cf_only;
    jit.alu.emitAluValue(e, 7, 8, l_last_a, null, l_last_b);
    jit.alu.exactNow(e);
}

/// Fast path for REPNE/REPE SCASB (0xae) and REPE/REPNE CMPSB (0xa6) using
/// 16-byte Wasm SIMD page-chunked scanning.
fn fastScan(e: *Emit, f: Form) void {
    if (!e.simd) {
        br(e, 0); // slow
        return;
    }
    const is_cmps = f.kind == .cmps;
    // DF must be clear
    e.get(cm.l_rflags);
    e.k64(state.DF);
    e.op(W.i64_and);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    brIf(e, 0);
    if (e.x.is_compat) {
        jit.mem.flatTest(e, 0);
        e.op(W.i64_eqz);
        brIf(e, 0);
    }

    if (!is_cmps) {
        e.get(cm.localGpr(state.RAX));
        e.k64(0xff);
        e.op(W.i64_and);
        e.tee(l_last_a);
        e.op(W.i32_wrap);
        e.vop(S.i8x16_splat);
        e.set(cm.l_q); // splat(AL)
    }
    e.k64(0);
    e.set(l_units);

    // Match ctrl.repScanBatch: single-byte initial count goes to per-element path.
    e.get(l_count);
    e.k64(1);
    e.op(W.i64_le_u);
    brIf(e, 0);

    // Page-chunked loop: depth 0 = loop, depth 1 = slow, depth 2 = done
    e.open(W.loop, W.void_t);
    // l_n = min(l_count, pageRoom(RDI), [pageRoom(RSI)])
    pageRoomElems(e, state.RDI, 1);
    e.set(l_n);
    e.get(l_count);
    e.get(l_n);
    e.get(l_count);
    e.get(l_n);
    e.op(W.i64_lt_u);
    e.op(W.select);
    e.set(l_n);
    if (is_cmps) {
        pageRoomElems(e, state.RSI, 1);
        e.set(l_chunk);
        e.get(l_chunk);
        e.get(l_n);
        e.get(l_chunk);
        e.get(l_n);
        e.op(W.i64_lt_u);
        e.op(W.select);
        e.set(l_n);
    }

    // Probe read TLB for src (CMPS) and dst
    if (is_cmps) {
        e.get(cm.localGpr(state.RSI));
        if (e.x.is_compat) {
            e.k64(0xffff_ffff);
            e.op(W.i64_and);
        }
        e.set(cm.l_va);
        e.tlbProbe(jc.tlb_r_off, 1);
        brIf(e, 1); // slow
        tlbHost64(e, jc.tlb_r_off);
        e.set(l_src);
    }
    e.get(cm.localGpr(state.RDI));
    if (e.x.is_compat) {
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
    }
    e.set(cm.l_va);
    e.tlbProbe(jc.tlb_r_off, 1);
    brIf(e, 1); // slow
    tlbHost64(e, jc.tlb_r_off);
    e.set(l_dst);

    e.get(l_n);
    e.set(l_rem);
    e.k64(0);
    e.set(l_done);

    // Block `hit`: jumped to when a stop byte is found within this page.
    // Inside `hit` block: depth 0 = hit, depth 1 = page loop, depth 2 = slow, depth 3 = done
    e.open(W.block, W.void_t); // hit
    // 16-byte SIMD scan loop
    e.open(W.block, W.void_t); // simd_done
    e.open(W.loop, W.void_t);
    e.get(l_rem);
    e.k64(16);
    e.op(W.i64_lt_u);
    brIf(e, 1); // simd_done

    if (is_cmps) {
        e.get(l_src);
        e.addr();
        e.vop(S.v128_load);
        e.uleb(0);
        e.uleb(0);
    } else {
        e.get(cm.l_q);
    }
    e.get(l_dst);
    e.addr();
    e.vop(S.v128_load);
    e.uleb(0);
    e.uleb(0);
    e.vop(S.i8x16_eq);
    e.vop(S.i8x16_bitmask);
    if (f.repz) {
        e.k32(0xffff);
        e.op(W.i32_xor);
    }
    e.tee(cm.l_w);
    e.open(W.@"if", W.void_t);
    // Found at offset ctz(l_w) in [0..15]
    e.get(cm.l_w);
    e.op(W.i32_ctz);
    e.op(W.i64_ext_u);
    e.tee(l_ptr);
    // Load last_b = dst[idx], and last_a = src[idx] if CMPS
    e.get(l_dst);
    e.op(W.i64_add);
    e.addr();
    e.mem(W.i64_load8_u, 0, 0);
    e.set(l_last_b);
    if (is_cmps) {
        e.get(l_src);
        e.get(l_ptr);
        e.op(W.i64_add);
        e.addr();
        e.mem(W.i64_load8_u, 0, 0);
        e.set(l_last_a);
    }
    // l_done += idx + 1
    e.get(l_done);
    e.get(l_ptr);
    e.op(W.i64_add);
    e.k64(1);
    e.op(W.i64_add);
    e.set(l_done);
    br(e, 3); // hit (0=if, 1=loop, 2=simd_done, 3=hit)
    e.close();

    e.get(l_dst);
    e.k64(16);
    e.op(W.i64_add);
    e.set(l_dst);
    if (is_cmps) {
        e.get(l_src);
        e.k64(16);
        e.op(W.i64_add);
        e.set(l_src);
    }
    e.get(l_done);
    e.k64(16);
    e.op(W.i64_add);
    e.set(l_done);
    e.get(l_rem);
    e.k64(16);
    e.op(W.i64_sub);
    e.set(l_rem);
    br(e, 0);
    e.close(); // simd loop
    e.close(); // simd_done

    // Scalar tail (< 16 bytes)
    e.open(W.block, W.void_t); // tail_done
    e.open(W.loop, W.void_t);
    e.get(l_rem);
    e.op(W.i64_eqz);
    brIf(e, 1); // tail_done
    if (is_cmps) {
        e.get(l_src);
        e.addr();
        e.mem(W.i64_load8_u, 0, 0);
        e.set(l_last_a);
    }
    e.get(l_dst);
    e.addr();
    e.mem(W.i64_load8_u, 0, 0);
    e.set(l_last_b);

    e.get(l_done);
    e.k64(1);
    e.op(W.i64_add);
    e.set(l_done);
    e.get(l_dst);
    e.k64(1);
    e.op(W.i64_add);
    e.set(l_dst);
    if (is_cmps) {
        e.get(l_src);
        e.k64(1);
        e.op(W.i64_add);
        e.set(l_src);
    }
    e.get(l_rem);
    e.k64(1);
    e.op(W.i64_sub);
    e.set(l_rem);

    e.get(l_last_a);
    e.get(l_last_b);
    e.op(if (f.repz) W.i64_ne else W.i64_eq);
    brIf(e, 2); // hit (0=tail_loop, 1=tail_done, 2=hit)
    br(e, 0);
    e.close(); // tail_loop
    e.close(); // tail_done

    // Whole page scanned with no stop condition: commit page progress.
    if (is_cmps) advanceBy(e, state.RSI, l_done, 0);
    advanceBy(e, state.RDI, l_done, 0);
    e.get(l_count);
    e.get(l_done);
    e.op(W.i64_sub);
    e.tee(l_count);
    e.set(cm.localGpr(state.RCX));

    e.get(l_units);
    e.get(l_done);
    e.k64(15);
    e.op(W.i64_add);
    e.k64(4);
    e.op(W.i64_shr_u);
    e.op(W.i64_add);
    e.set(l_units);

    e.get(l_count);
    e.op(W.i64_eqz);
    e.open(W.@"if", W.void_t);
    // Count reached 0: load final compared byte(s) at l_dst - 1 (/ l_src - 1) for RFLAGS.
    e.get(l_dst);
    e.k64(1);
    e.op(W.i64_sub);
    e.addr();
    e.mem(W.i64_load8_u, 0, 0);
    e.set(l_last_b);
    if (is_cmps) {
        e.get(l_src);
        e.k64(1);
        e.op(W.i64_sub);
        e.addr();
        e.mem(W.i64_load8_u, 0, 0);
        e.set(l_last_a);
    }
    commitScanFlags(e);
    e.get(l_units);
    e.k64(1);
    e.op(W.i64_sub);
    e.set(l_units);
    chargeUnitsLocal(e, l_units);
    br(e, 4); // done (0=if, 1=hit, 2=page_loop, 3=slow, 4=done)
    e.close();

    e.get(l_units);
    e.k64(ctrl.rep_chunk);
    e.op(W.i64_ge_u);
    brIf(e, 2); // slow (0=hit, 1=page_loop, 2=slow)

    br(e, 1); // next page chunk (0=hit, 1=page_loop)
    e.close(); // hit

    // Stop condition met within this page: commit l_done, flags, units and finish.
    if (is_cmps) advanceBy(e, state.RSI, l_done, 0);
    advanceBy(e, state.RDI, l_done, 0);
    e.get(l_count);
    e.get(l_done);
    e.op(W.i64_sub);
    e.set(cm.localGpr(state.RCX));
    commitScanFlags(e);
    e.get(l_units);
    e.get(l_done);
    e.k64(15);
    e.op(W.i64_add);
    e.k64(4);
    e.op(W.i64_shr_u);
    e.op(W.i64_add);
    e.k64(1);
    e.op(W.i64_sub);
    e.set(l_units);
    chargeUnitsLocal(e, l_units);
    br(e, 2); // done (0=page_loop, 1=slow, 2=done)
    e.close(); // page_loop
}

pub fn emit(e: *Emit, o: Op, at: At, f: Form, raw_off: u16) void {
    const writes_flags = f.kind == .scas or f.kind == .cmps;
    if (writes_flags) jit.alu.exactNow(e);
    if (f.rep) {
        e.k64(0);
        e.set(l_units);
        e.get(cm.localGpr(state.RCX));
        if (e.x.is_compat) {
            e.k64(0xffff_ffff);
            e.op(W.i64_and);
        }
        e.tee(l_count);
        e.op(W.i64_eqz);
        e.op(W.i32_eqz);
        e.open(W.@"if", W.void_t);
    }
    e.open(W.block, W.void_t); // done
    e.open(W.block, W.void_t); // slow
    if (writes_flags) fastScan(e, f) else fastMove(e, f);
    br(e, 1);
    e.close();
    slow(e, o, at, f, raw_off);
    e.close();
    if (f.rep) e.close();
    if (at.k + 1 == at.b.n) e.exit(jit.nextPc(o, at.pc), jc.code_done);
}

/// The reference executor's call, with the registers it uses in memory and
/// read back at once, so that both paths leave the same emission state.
fn slow(e: *Emit, o: Op, at: At, f: Form, raw_off: u16) void {
    const u = e.use.?.*;
    const reads_ax = f.kind == .stos or f.kind == .scas;
    const writes_flags = f.kind == .scas or f.kind == .cmps;
    const all = regs(f) | (if (reads_ax) cm.xbit(state.RAX) else 0);
    for (0..16) |r| {
        if (all & u.write & cm.xbit(@intCast(r)) == 0) continue;
        cm.xAddr(e);
        e.get(cm.localGpr(@intCast(r)));
        e.mem(W.i64_store, 3, cm.gprOff(@intCast(r)));
    }
    if (u.flags_write) {
        // (DF and AC, plus exact flags for SCAS/CMPS)
        cm.xAddr(e);
        e.get(cm.l_rflags);
        e.mem(W.i64_store, 3, cm.rflags_off);
    }
    jit.callGeneric(e, o, at, raw_off);
    e.set(l_ret);
    for (0..16) |r| {
        if (regs(f) & cm.xbit(@intCast(r)) == 0) continue;
        cm.xAddr(e);
        e.mem(W.i64_load, 3, cm.gprOff(@intCast(r)));
        e.set(cm.localGpr(@intCast(r)));
    }
    if (writes_flags) {
        cm.xAddr(e);
        e.mem(W.i64_load, 3, cm.rflags_off);
        e.set(cm.l_rflags);
    }
    e.get(jc.l_cpu);
    e.addr();
    e.mem(W.i64_load32_u, 2, charge_off);
    e.tee(l_val);
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    e.get(jc.l_cpu);
    e.addr();
    e.k64(0);
    e.mem(W.i64_store32, 2, charge_off);
    e.close();
    if (f.rep) {
        // Combine units already completed in the inline page loop (`l_units`)
        // with `l_val` (rep_charge from callGeneric). If callGeneric completed
        // at least one element (RCX changed), it already subtracted 1 for the
        // instruction itself, so total extra charge is l_units + l_val; if it
        // faulted at 0 elements (RCX unchanged), subtract 1 from l_units.
        e.get(l_units);
        e.op(W.i64_eqz);
        e.op(W.i32_eqz);
        e.open(W.@"if", W.void_t);
        e.get(cm.localGpr(state.RCX));
        if (e.x.is_compat) {
            e.k64(0xffff_ffff);
            e.op(W.i64_and);
        }
        e.get(l_count);
        e.op(W.i64_eq);
        e.open(W.@"if", W.void_t);
        e.get(l_units);
        e.k64(1);
        e.op(W.i64_sub);
        e.set(l_val);
        e.op(W.@"else");
        e.get(l_units);
        e.get(l_val);
        e.op(W.i64_add);
        e.set(l_val);
        e.close();
        e.close();
    }
    chargeUnitsLocal(e, l_val);
    jit.genericResult(e, o, at, l_ret);
}
