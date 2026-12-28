# Kernel

How to change the kernel (`arch/wasm` and the drivers) and what must not
break. Longer topics are in `.agents/kernel/`:

| File | Covers |
| --- | --- |
| [kernel/smp.md](kernel/smp.md) | the SMP build: model, moving tasks, IPIs, MM, waiting for another CPU, devices, costs |
| [kernel/parking.md](kernel/parking.md) | parking every task, snapshots and restore, on UP and on SMP |
| [kernel/devices.md](kernel/devices.md) | console, kwblk, kwnet, kwfb, kwinput, kwsnd, kwcam, kwvsock, kwshm, kwvirtio and virtio-gpu, kwserial, kwbt, kwusb, 9p |
| [kernel/config.md](kernel/config.md) | `kw_defconfig` rules, what is on and off, measured options |
| [kernel/tests.md](kernel/tests.md) | kwtest and abitest coverage, other checks, debugging |
| [kernel/guest.md](kernel/guest.md) | the base initramfs and its shell, the kw layer, the Alpine and Debian images, guest tools and shims |

## Tree and patch workflow

`vendor/src/linux-wasm-kernel` is a git tree on branch `kw-arm64-user`:
base `87b69755cfd` (Linux v7.4 from kernel.org) plus one commit per
patch in `kernel/patches/linux/`, applied in the order of its `series`
file. On a fresh clone build.sh (`prepare_kernel_tree`) creates the
branch with `git am` on a shallow fetch (`git fetch --deepen=100` for
more history; `LINUX_REPO` names where the base comes from); it warns
when the checked-out HEAD of `KSRC` has another number of commits than
the series has patches.

`arch/wasm` grew from Joel Severin's linux-wasm series (`joelseverin/linux`,
branch `wasm-7.0`); nothing is fetched from that fork. The first two
patches (the arch panic hook, modpost on Wasm) are his as they were, and
the `arch/wasm:` patches, which keep about a quarter of their lines from
his port, name him in a `Co-developed-by` trailer where they have such
lines (keep it when rewording them). The BPF arena patch is Greg Bell's (from unLAB), the FUSE readdir patch
is minchenlee's, the sched/deadline fix for a CPU brought up after boot
is Hui Su's as posted to LKML (drop it once the base has it), a patch
from another contributor keeps its author too
(its `From:` line), and every other patch
is Pooya Parsa's (set `user.name` and `user.email` in the kernel tree,
so new commits are too).

```sh
cd vendor/src/linux-wasm-kernel
git commit -a          # a new patch, or `git commit --fixup X` and then
                       # GIT_SEQUENCE_EDITOR=: git -c rebase.updateRefs=false rebase -i --autosquash 87b69755cfd
cd ../../..
kernel/build.sh kernel
kernel/build.sh patches  # kernel/tools/export-patches.sh: the patches and series
```

- One patch per piece, in this order: generic changes (Joel's two, stock
  LLVM, kallsyms's `nm` for a vmlinux that is not ELF, the mm changes
  (`VMALLOC_FLAT`, FUSE readdir replies of one page with it, percpu-km with
  it, BPF arena maps left out with it, erofs's lz4 through a bounce buffer
  with it, packet rings without a vmalloc fallback with it, zram's table
  from `alloc_contig_pages()` with it, the `folio_ref_add()` skip,
  `drop_caches()` for callers in the kernel), `BPF_CGDEV_ONLY` (a bpf(2)
  for cgroup device filters only), 9p `metatimeout` and the clunks reclaim
  leaves to a work item, the kthread park
  points, the cgroup freezer's trap left for a park cycle, the random
  vmfork reseed, the sched, cpuset fork, kthread, workqueue and csd hooks
  for tasks that stay on their CPU, the `cond_resched()` poll, the fair
  server of a CPU brought up after boot, the switch for NET_DEVMEM, the
  configurable default conntrack hash size and number of dummy
  devices, the packed epoll events and the strict seccomp syscalls of
  x86-64 tasks, the switches for
  DRM_PANEL_BRIDGE, DRM_DDC and DRM_HDMI_INFOFRAMES, the virtio-gpu
  capset wait); the arch (everything in
  `arch/wasm` but its configs, with hvc_wasm), as the `arch/wasm:` patches
  in `arch-wasm/`, one per area (build, low-level headers, host interface,
  page tables, kwemu and TLB, uaccess, the arm64 user ABI in five, tasks,
  interrupts and time, SMP, parking and snapshots, pc sampling, the
  console), then the x86-64 user ABI beside it (`wasm: run x86-64 user
  space beside arm64`); each driver, with its SMP
  part (kwblk, kwnet, kwfb, kwinput, sysrq, kwsnd, kwcam, kwvsock, kwshm,
  kwvirtio, kwserial, kwbt, kwusb); kwprog; and last `kw_defconfig` with `kw_smp.config`.
- A fix or an extension of a piece is a `git commit --fixup` of its patch,
  autosquashed: an arch change is a fixup of the `arch/wasm:` patch
  that adds the file (each file is in exactly one of them:
  `git log --oneline --diff-filter=A -- FILE`; a change across areas is
  one fixup per patch), an x86-64 one, or one to the lines it added to
  those files, of `wasm: run x86-64 user space beside arm64`, a config
  change one of `wasm:
  add kw_defconfig`. A new piece (a driver, a generic change) is a new
  patch placed with its kind, with a kernel-style subject (`wasm: ...`);
  its config options go in the `kw_defconfig` patch. Each patch need not
  build on its own; the whole series must. Keep the commit messages
  describing what the patch does now, not how it got there.
- The export is deterministic so that a change shows only in the patch
  it changes: file names without numbers (the order is `series`; a subject that
  starts with `arch/wasm: ` puts the patch in `arch-wasm/`), a zero
  commit hash, no git version signature and no `index` lines, with the
  diff options fixed whatever the git config says. Rewording a subject
  renames its file. `export-patches.sh --check TREE BASE..HEAD DIR` exits
  1 when DIR is not the export.
- To check that the series applies to a clean base:
  `git -C vendor/src/linux-wasm-kernel worktree add /path/x 87b69755cfd && git -C /path/x am $(sed "s|^|$PWD/kernel/patches/linux/|" kernel/patches/linux/series)`,
  built with `KSRC=/path/x KOUT=vendor/build/kernel-x kernel/build.sh kernel`.
- Kbuild runs the toolchain through
  `kernel/tools/fake-llvm/llvm-wrapper.py` (`LLVM=` is the wrapper,
  `REAL_LLVM=` the real tools; toolchain.md).
- Config: config.md. The kernel builds without warnings; keep it that way.

## Where things are in the kernel tree

| What | Where |
| --- | --- |
| entry, task switch, `kw_resume`, `kw_secondary_entry`, `kw_secondary_resume` | `arch/wasm/kernel/entry.S`, `process.c` |
| user-mode loop (`kw_run` slices, IRQ and timer checks, yield) | `arch/wasm/kernel/traps.c` (`KW_SLICE` 200000, `KW_ENTRY_COST` 1000, `KW_YIELD_NS` 20 ms) |
| parking, `/proc/kwpark` | `arch/wasm/kernel/park.c`, `asm/park.h`, `include/linux/kw_park.h` |
| SMP: CPU bring-up, `kw_host_call()`; IPIs; waits | `arch/wasm/kernel/smp.c`, `irq.c`, `wait.c` |
| WASI wrappers, `wasi_ptr()` | `arch/wasm/kernel/wasi.c` |
| sync IRQ | `arch/wasm/kernel/sync.c` |
| kwemu glue, ABI check, `kw.cache=`, `kw_cpu_alloc()` | `arch/wasm/mm/tlb.c` |
| software uaccess and the fault path | `arch/wasm/mm/fault.c` |
| flat vmalloc | `mm/vmalloc-flat.c` (`CONFIG_VMALLOC_FLAT`) |
| arm64 syscall table | `arch/wasm/kernel/Makefile.syscalls`, `syscall_table.c` |
| arm64 `mmap`, `personality` | `arch/wasm/kernel/sys.c` |
| arm64 signal frames, `[sigpage]` | `arch/wasm/kernel/signal.c`, `arch/wasm/mm/sigpage.c` |
| arm64 uapi | `arch/wasm/include/uapi/asm/`, `include/asm/elf.h` |
| x86-64 tasks (`CONFIG_WASM_X86`): their loop and syscall entry; table; the calls that differ, process setup, `MAP_32BIT`; signal frames; regsets; features, `kw.x86isa=`, cpuinfo; vDSO; x86 ABI types | `traps.c`; `kernel/syscalls/syscall_x86_64.tbl`, `x86_syscall_table.c`; `x86_sys.c`; `x86_signal.c`, `x86_fpu.c`; `x86_ptrace.c`; `x86_cpu.c`; `mm/sigpage.c`; `asm/x86.h` |
| features: the table, `kw.isa=`, AT_HWCAP, cpuinfo | `arch/wasm/kernel/cpu.c`, `kw_isa_init()` from `tlb.c` |
| IRQ numbers, IPI bits | `arch/wasm/include/asm/irq.h` |
| wasm programs in workers of the host (`/dev/kwprog`; js.md, Programs through /dev/kwprog) | `arch/wasm/kernel/kwprog.c`, `asm/kwprog.h`, `include/uapi/linux/kwprog.h` |
| guest pc sampling (`kw_prof`, its rings and file names) | `arch/wasm/kernel/prof.c`, `asm/kwprof.h` |
| devices | `drivers/tty/hvc/hvc_wasm.c`, `drivers/block/kwblk.c`, `drivers/net/kwnet.c`, `drivers/video/fbdev/kwfb.c`, `drivers/input/kwinput.c`, `sound/drivers/kwsnd.c`, `drivers/media/platform/kwcam.c`, `net/vmw_vsock/kwvsock.c`, `drivers/misc/kwshm.c`, `drivers/virtio/kwvirtio.c`, `drivers/tty/serial/kwserial.c`, `drivers/usb/host/kwusb.c`, `drivers/bluetooth/kwbt.c` |

## The kwemu contract (`include/kw_emu.h`)

`include/kw_emu.h` is the source of truth; the kernel's copy is
`arch/wasm/include/asm/kw_emu.h`. build.sh copies the header over it and
warns if they differed, so a header change also needs a kernel commit and
a patch re-export.

- `KW_ABI_VERSION` is 9. `tlb.c` compares it with `kw_abi_version()` at
  boot and panics on a mismatch. Bump it in both copies on any change to
  the layout or the semantics; the header describes the current contract
  only. A new `KW_ISA_*` bit is an ABI change; implementing an extension
  that already has a bit is not. Host imports are not part of it. Nothing
  persistent keys on the number (snapshots check the banner), so a bump
  needs no migration. The riscv64 guest's releases carry 8, so a number
  names a contract only together with the guest; the page build refuses a
  release whose number is not this one (web.md, The page's kernel).
- ISA extensions: `kw_cpu_init` enables every one kwemu implements; `tlb.c`
  then calls `kw_isa_init()` (cpu.c), which calls `kw_set_isa()` once with
  what `kw.isa=` leaves on (by default every feature but FP16, arm64 user
  ABI) and advertises exactly the set it returns.
  `kw_set_isa()` drops all decoded code, so it is for boot only. The x86
  front end's are `kw_x64_set_isa()` from `kw_x86_isa_init()` (x86_cpu.c,
  `kw.x86isa=`), the same way.
- Two guest ISAs on one `struct kw_cpu`: `kw_run()` runs a task's A64 code
  on `struct kw_regs`, `kw_x64_run()` x86-64 code on `struct kw_x64_regs`
  (x86-64 user ABI, below). Their blocks sit in different sets of the
  block cache, so switching tasks between them needs nothing beyond
  `kw_set_pgd()`.
- `kw_host_reset()` is for a restored snapshot (`__kw_resume`, and each
  other CPU's `kw_secondary_restart()` on SMP): the memory
  belongs to a new module instance, so kwemu forgets its JIT slots without
  `kw_host_jit_free`, asks `kw_host_jit_caps` again and drops all decoded
  code.
- A `struct kw_cpu` is what `kw.cache=MiB` on the command line says, from
  `KW_CPU_SIZE` (9 MiB) to `KW_CPU_SIZE_MAX` (24 MiB; `tlb.c`,
  `kw_cpu_size`; another value is ignored with a `kw.cache:` message; the
  SDK's `codeCacheMiB`, the CLI's `--code-cache`). Without one it is
  `KW_CPU_SIZE_MAX`, or `KW_CPU_SIZE` where the reserves of all CPUs (15
  MiB each) are more than an eighth of the memory that is free at boot
  (`kw_cache_default()`: 1 CPU below about 140 MiB, 4 below 500, 8 below
  980). `setup_arch()` takes every CPU's from memblock, and
  `kw_cpu_init()` gets the size: kwemu's caches of decoded and compiled
  code start with what `KW_CPU_SIZE` holds and take what is beyond it
  when the guest needs it (kwemu.md, Interpreter machinery, Cache size).
  `/proc/cpuinfo` has each CPU's current size (`kw cache`, from
  `cpu->cache_size`).
  **Lending the reserve** (`tlb.c`, `kw_cache_lend()`; `select CMA`):
  while a CPU's caches can still grow, the whole pageblocks between
  `KW_CPU_SIZE` and the last 64 KiB of its struct (kwemu's tags) are a
  CMA area (`kwcacheN`; `CMA_AREAS` is `NR_CPUS` in `kw_smp.config`), so
  the page allocator uses them for movable pages (page cache, anonymous
  memory; not slab or page tables, hence the eighth above) and MemTotal
  counts them: a CPU that never grows costs 256 KiB, not 15 MiB
  (MemTotal at 512 MiB: 504,852 kB on 1 CPU and 474,616 on 4, against
  505,132 and 475,656 before; 2026-12-20). The CPU has `cache_hold` set,
  so kwemu sets `cache_ask` instead of growing; `user_mode_loop()` sees
  it after `kw_run()` (`kw_cache_ask()`), and a work item takes the area
  with `cma_alloc()`, which drops the clean page cache in it and
  migrates the rest, and clears `cache_hold`: the next compile that is
  due grows. Nothing is taken while the area is more than an eighth of
  `MemAvailable` (118 MiB: the caches only save time, and a guest that
  short of memory needs the 15 MiB more), and a take fails when a page
  of the area cannot move right then (a folio under I/O); the caches
  then stay as they are, and a request a second or more later tries
  again. kwemu keeps `Grow.due` across `kw_host_reset()`, so a snapshot
  taken between the take and the growth loses neither.
  Pageblocks are 256 KiB on UP too for this (`kw_defconfig`; config.md).
  Measured 2026-12-20 at 512 MiB with memory full of page cache and 127
  MiB of anonymous memory (`MemFree` 4 to 8 MiB, `CmaFree` 0), sqlite3.c
  on 1 CPU and a Lua build on 4, where every CPU grew: the work item ran
  0.03 to 0.25 ms after the request and took the 14.75 MiB in 2 to 27
  ms (15 takes, 10 of them timed, none failed), the object files were
  the same as without, and nothing was killed. With 81 MiB available a
  CPU asked and stayed at 9 MiB, and the build finished.
  About 9 KiB of `KW_CPU_SIZE` is spare with the JIT, whose
  emission state (8 KiB, jitcore.zig `EmitArea`) lives there rather than
  on the 16 KiB kernel stack (kwemu.md, Numbers, Sizes). Zig checks its layouts against the header at compile
  time through translate-c.
- kwemu has no allocator and no globals: all state is in `struct kw_cpu`
  and `struct kw_regs`, which the kernel owns. The atomics build (SMP
  kernels) has two static words in kwemu's data section, shared by every
  CPU as they must be: `pair_lock` (128-bit STXP and CASP) and
  `code_epoch` (IC IVAU on any CPU; a64/tier.md, Coherence). A snapshot
  is taken with every CPU out of `kw_run()`, so `pair_lock` is free in it,
  and `code_epoch` only counts up (kernel/parking.md, SMP).
- User page tables are read at `phys_base + pa` (Memory model), and kwemu
  never writes a PTE: if A is 0, or D is 0 on a store, it raises
  `KW_EV_FAULT`, and the kernel sets the bits directly (a fast path, like
  Svadu) or goes through `handle_mm_fault`.
- Flushes: `flush_tlb_*` and `update_mmu_cache` call
  `kw_flush_tlb_range`/`kw_flush_tlb_all`, `switch_mm` calls `kw_set_pgd`.
  Code the kernel or the host writes (COW copies, page reuse, file data,
  kwshm) becomes visible to A64 code only after one of these or a guest
  IC IVAU. A CPU's own guest stores into decoded code are tracked exactly
  and need no flush (kw_emu.h, Decoded-code cache). x86 code has no IC
  IVAU: while an mm that ran x86 code exists (`kw_x86_mms`, counted at
  exec and fork, x86_cpu.c), the kernel's writes into user memory call
  `kw_x64_code_written()`: `copy_to_user`, `clear_user` and `put_user`
  (fault.c, asm/uaccess.h), and writes through the kernel's mapping that
  call `flush_dcache_page`/`flush_dcache_folio` after them (file writes,
  `process_vm_writev`, a generic patch). On SMP the arm64 user loop calls
  `kw_x64_sync()` after `kw_run()` then (memory shared between an arm64
  and an x86 task; kwemu.md, x86 code and several CPUs). Not covered:
  futex ops and the host's writes (kwshm, device DMA) into x86 code.
- `kw_clear_reservation` runs before every `kw_run()` in
  `user_mode_loop()` (traps.c), as ERET clears the exclusive monitor on
  arm64, so an STXR after a syscall, a fault, an interrupt, a signal or a
  task switch fails. That is the only call of `kw_run()` and nothing runs
  between the two (UP `local_irq_enable()` only sets a flag, SMP sets it
  without delivering, and there is no preemption). A stop that was only an
  instruction sample of the profiler (prof.c) enters `kw_run()` again
  without it, as if user code had not stopped.
- kwemu polls `*irq_pending` (`&wasm_host_irqs`, or the CPU's word on SMP)
  on entry and at every block end, so at least every 64 instructions, and
  returns `KW_EV_INTERRUPT`.
- `CNTVCT_EL0` counts this CPU's retired instructions (`CNTFRQ_EL0` says 1
  GHz), not wall time; hence no vDSO, and `clock_gettime` is a real
  syscall (musl and glibc fall back to it without `AT_SYSINFO_EHDR`).
- kwemu answers every MRS that arm64 Linux allows or emulates at EL0
  (MIDR_EL1 0x000f0000, MPIDR, REVIDR, the ID_AA64* space with Linux's EL0
  view, ID_AA64ISAR0_EL1 from the enabled features), so the kernel
  emulates no instruction: every `KW_EV_ILLEGAL` is SIGILL. WFI and WFE
  are NOPs.
- The JIT imports (`unkernel.kw_host_jit_caps`/`compile`/`free`) are not
  part of the ABI version (a host takes a missing `flags` argument of
  `compile` as 0), and the kernel never calls them. Only a kwemu built with
  `-Dkwemu-jit=true` (build.sh's default; `KWEMU_JIT=0` leaves it out)
  imports them, and it then owns 4096 stub functions in the kernel's
  exported `__indirect_function_table` (kwemu.md; a64/jit.md). A host
  that returns 0 from `kw_host_jit_caps` gets the interpreter only.

## Memory model

- The kernel runs only in the direct map: virtual = physical = linear
  address, and `phys_base` is 0. Guest RAM is below 4 GiB.
- User page tables use the RISC-V Sv48 layout and PTE bits whatever the
  guest ISA (`_PAGE_PROT_NONE` = G, arch/riscv's swap format), in 4 levels
  with the P4D folded; kwemu walks them like hardware.
- vmalloc returns direct-mapped memory (`mm/vmalloc-flat.c`), so `vmap()`
  of scattered pages returns NULL (FUSE readdir and erofs's lz4 avoid it
  with VMALLOC_FLAT; nothing else in this config hits it). It is a
  kmalloc: at most 4 MiB, in one free block (zram takes its table, 16
  bytes a page, from `alloc_contig_pages()` instead), and its pages have
  no refcount, so `vm_insert_page()` refuses them (packet rings do not
  fall back to it).
  There is no `VMAP_STACK` and no guard on task stacks; per-cpu memory is
  `percpu-km`. Every task has a 16 KiB shadow stack. kwemu's x86 front
  end, whose frames go deeper, runs on a stack of its CPU instead
  (`kw_x64_run_on()` in entry.S switches `__stack_pointer`; x86_cpu.c):
  64 KiB above an 8 KiB guard whose top word is checked after every
  `kw_x64_run()` and all of it at every slice end (a run that reached the
  guard kills its task, one past it panics). One stack per CPU is enough
  because nothing else runs on the CPU inside `kw_x64_run()`: kwemu calls
  no kernel function and no suspending import there (only the JIT host's
  `kw_host_jit_*`). A per-CPU flag (`kw_x64_stack_busy`) checks it: a
  second entry, or a task switch (`__switch_to()`) while it is set,
  panics.
- uaccess (`copy_{to,from}_user`, `clear_user`, futex ops; fault.c) walks
  the user page tables in software and faults pages in;
  `get_user`/`put_user` (asm/uaccess.h) do a single load or store through
  `kw_user_addr()` for aligned 1, 2, 4 and 8 bytes, single-copy atomic on
  a shared memory as `memcpy`'s `memory.copy` is not, and an unaligned
  one through `raw_copy_{from,to}_user()`; `strn*_user` are the generic
  ones on top.
  - As a hardware MMU retries the access, `kw_user_addr()` walks again for
    as long as the fault succeeds (another thread may take the page away in
    between: a zap, a fork's COW write-protect). A real fault error, a
    fatal signal or `pagefault_disable()` ends it; after 10000 rounds it
    gives up with a one-time warning (a fault handler that never maps the
    page; on UP nothing else would end the loop). Under host load other
    threads took the page away up to 17 times in a row (2026-11-17).
  - A kernel access is ended by a fatal signal only, so its faults wait
    killable, not interruptible (no `FAULT_FLAG_INTERRUPTIBLE`, as GUP): an
    interruptible wait that a pending signal ends at once would spin, and
    the kernel does not poll the tick in such a loop.
  - The futex ops on user words are wasm atomics (plain accesses without
    the atomics feature).
- Kernel memory is not shared (no SharedArrayBuffer) in the UP kernel. The
  arch Makefile's `KW_ATOMICS=1` (wasm atomics, so the `__atomic_*`
  builtins become atomic instructions) and `KW_SHARED_MEMORY=1` (also
  `--shared-memory`: passive data segments, initialised by the start
  function `__wasm_init_memory`) build a UP kernel on a shared memory;
  kwemu must then be built with `-Dkwemu-atomics=true`, and the host
  detects the shared import. The SMP kernel always links that way.

## Tasks: JSPI

- Every kernel task runs on its own wasm stack. `__switch_to` calls the
  suspending import `wasm_switch_to`, which parks the current stack on a
  promise and resumes the next one, or starts a fresh stack through the
  promising export `ret_from_fork`. `__stack_pointer` and `current` are
  wasm globals, saved in locals across the switch (entry.S).
- The UP kernel has one CPU and `ARCH_NO_PREEMPT`; the SMP kernel has one
  such thread per CPU (smp.md).
- **Suspending imports**: `unkernel.wasm_switch_to`,
  `unkernel.wasm_snapshot_point` (only for `snapshot({ commit })`, which
  holds the kernel at its consistent point; parking.md) and the WASI
  `poll_oneoff`, `sched_yield` and `proc_exit`, and only when the host
  returns a promise. Every other import must return synchronously; in
  particular `wasm_driver_block_submit` is called by blk-mq in atomic
  context, and the console's zero-timeout `poll_oneoff` must not suspend.
- `Kernel.stop()` and every exit unwind the kernel's stacks: each parked
  task's suspended import, and the next suspending import the running one
  reaches, throws `STACK_DROPPED` (js/core/wasi.ts), which runs no kernel
  code. A stack parked on a never-settling promise instead is a
  garbage-collection root in V8, which kept the stopped kernel and its
  memory alive.
- Keep task switching behind `wasm_switch_to`/`ret_from_fork`, so that wasm
  stack switching can replace JSPI later (status.md).

## Parking

A task suspended in JSPI cannot be saved, so parking brings every task to a
point where its state is all in memory, and resumes each on a fresh stack;
snapshots are built on it. **Every kernel thread needs a
`kw_park_point()` in its loop**, or every cycle fails with EBUSY naming it.
Parking and snapshots work on both kernels. Details:
[kernel/parking.md](kernel/parking.md).

## Host interface

The runtime is `js/core/kernel.ts` (`Kernel`) with `js/core/wasi.ts`, shared
by Node and browsers (js.md). A host must provide every import, or
instantiation fails; a standalone WASI runtime cannot run the kernel. The
SDK stubs the imports it lacks (a kernel newer than it), with a warning: a
device's probe (`unkernel.wasm_driver_*_init`) answers -ENODEV, so the
kernel registers nothing for it; any other throws when called (a trap).

**`wasi_snapshot_preview1`** (kernel `wasi.c`):

- `clock_time_get` (monotonic for clocksource, sched_clock and timer;
  realtime for the boot wall clock) and `random_get`.
- `fd_write` (1 = console, 2 = panic text), `fd_read` (0 = console input),
  `poll_oneoff` (idle, and zero-timeout stdin checks; uvwasi answers those
  with the clock event alone, so the kernel also reads once whenever an
  earlier poll reported stdin readable), `sched_yield`, and `proc_exit` (0
  = power off, 1 = halt, 2 = restart, 253 = panic).
- `args_*`: the command line is argv[1..] joined with spaces (the runtime
  passes `["vmlinux", cmdline]`).
- `fd_prestat_*`, `path_open`, `fd_filestat_get`, `fd_read`, `fd_close`:
  the initrd is the file `initrd` in the first preopened directory that
  has one, read into memory memblock allocates below 4 GiB. The runtime
  preopens `/` with the bundled or given initramfs.
- Preview 1 is a wasm32 ABI, in both builds. Declare pointer and size
  parameters `u32` and pass them through `wasi_ptr()`, which panics above 4
  GiB. Anything that may live in high RAM goes through a static buffer in
  the kernel image or the bounce buffer.

**`unkernel`**: `wasm_switch_to`, `wasm_snapshot_point` (parking.md),
`wasm_sync_begin` and `wasm_sync_end` (the sync IRQ's work item; devices.md),
`wasm_init_flag`, `wasm_cpu_count`, `wasm_cpu_start` (also from a
restored snapshot's `__kw_resume()`, which the host answers with
`kw_secondary_resume`) and `wasm_stack_drop` (SMP kernels only),
`wasm_driver_console_size`, `wasm_dump_stacktrace`, the device imports (`wasm_driver_block_*`, `_net_*`, `_fb_*`, `_input_*`,
`_sound_*`, `_camera_*`, `_vsock_*`, `_shm_*`, `_virtio_*`, `_serial_*`, `_bt_*`, `_usb_*`; devices.md), kwprog's `wasm_driver_prog_init` and
`wasm_prog_lookup`/`compile`/`status`/`free` (`js/core/prog.ts`), `wasm_prog_end`
with `start`/`ready`/`take`/`answer` on UP kernels and `start_shared` on SMP
ones (`js/core/prog-serve.ts`; all of them CPU 0's host) and kwemu's
`kw_host_jit_caps`/`compile`/`free` (host `js/core/jit.ts`). **`env`**
holds only `memory`, fixed size, chosen by the host.

The host writes kernel memory only for `wasm_host_irqs` (and with a
profile the other CPUs' words, and `kw_prof`'s flags, period and ring
tails), kwblk and kwnet data, kwinput events, kwsnd's captured PCM,
kwcam's frames (and a compressed stream's chunks and `struct kwcam_chunk`), kwvsock packets, kwshm requests, kwserial's received bytes, kwbt's received packets, kwusb's IN data, isochronous packet results and completion records (during `wasm_driver_usb_reap`), the calls of kwprog's programs and what those write to their windows (UP: during `wasm_prog_take`; SMP: from their workers, with the CPUs' words, until `wasm_prog_end` returned 0), the pages of shmem files exported to it, and WASI results (and all of it for a restored
snapshot, before `kw_resume`). It does not write `boot_command_line` or the
initrd bounds. `node test/wasi-node.ts` checks the WASI side against
Node's `node:wasi`.

## IRQs and time

- IRQs are bits in `wasm_host_irqs`, written by the host and polled
  (`asm/irq.h`): console = 1 (input or a window resize), net = 2, block = 3
  (completions; on SMP also another CPU's requests for CPU 0), sync = 4
  (`ksys_sync()` from a work item; host `Kernel.requestSync()`), input = 5,
  vsock = 6 (packets queued, or room again after a refused send), shm = 7
  (requests queued), snapshot = 8 (a park cycle that ends in
  `wasm_snapshot_point`; host `Kernel.snapshot()`), profile = 9 (a time
  sample, prof.c; the host's sampler sets it in every CPU's word, without
  a notify: kwemu.md, Measuring), virtio = 10 (kwvirtio: used buffers or a
  config change; on SMP also another CPU's queue notifications for CPU 0),
  drop caches = 11 (set with snapshot: sync and drop the file caches
  before it; parking.md), serial = 12 (kwserial: a port's events; on SMP
  also another CPU's output for CPU 0), usb = 13 (kwusb: completions or a
  port change; on SMP also another CPU's submits, cancels and resets for
  CPU 0), bt = 14 (kwbt: packets received,
  room to send, a controller attached or detached; on SMP also another
  CPU's sends for CPU 0), prog = 15 (kwprog: a module was compiled),
  prog call = 16 (kwprog: a program has a system call).
  A bit taken before its driver has a handler is cleared and marked
  pending in its `irq_desc`; `request_irq()` (or `enable_irq()`) raises
  it again on CPU 0 (`wasm_irq_retrigger()`, irq.c), so a snapshot asked
  for while the kernel boots waits for kwparkd instead of being lost.
  SMP adds a word per CPU and IPI bits 24-27
  (smp.md).
- The timer is a one-shot deadline, checked against the host monotonic
  clock.
- Everything is checked when a slice ends, in `arch_cpu_idle`
  (`wasm_idle(timeout)`: a `poll_oneoff` on stdin and the deadline) and
  every 128 calls of `cond_resched()` (irq.c), so that a kernel loop that
  waits for another task lets it run (direct reclaim, until the OOM victim
  has exited). A
  slice is 200k user instructions of the CPU, not of one `kw_run` call:
  `cpu->budget` is refilled only after `KW_EV_BUDGET`/`KW_EV_INTERRUPT`,
  and each syscall and page fault costs `KW_ENTRY_COST` (1000) of it.
  Otherwise a loop of cheap syscalls never sees a timer tick and is never
  preempted (apt busy-polls dpkg's status pipe with `pselect()` after EOF,
  and dpkg would never run again).
  The slice is also cut to end about when the CPU's timer expires (traps.c,
  `kw_slice_cut()`).
- While user code is busy, or while a task loops in the kernel
  (`kw_cond_resched_poll()`, on UP and on CPU 0 of SMP), the kernel yields
  to the host at most every 20 ms.
  After idle and after a yield it sets the console bit itself when stdin is
  readable, for hosts that never write `wasm_host_irqs`.
- Every slice end reads the monotonic clock (`clock_time_get`) before
  `wasm_poll_irqs`. Worker mode's shared transport (js.md) drains its input
  rings in that import and sets the IRQ bits there, so the kernel takes
  them in the same slice end (in a guest busy loop the clock ran every 0.6
  ms p90 with the JIT, 1.3 ms without; 2026-11-14). Keep a clock read at
  the slice end if `do_user_interrupt` changes.
- irq_work runs from the timer tick: `arch_irq_work_has_interrupt()` is
  false, since nothing could raise the interrupt (otherwise irq_work never
  runs and every Tiny SRCU `synchronize_srcu()` hangs: inotify `close()`,
  systemd).
- A single long stay in the kernel (one big syscall) delays these checks
  until it returns or calls `cond_resched()` (status.md; what SMP polls
  besides: smp.md).

## SMP

A second build of the same tree (`kw_smp.config`, `kernel/build.sh smp`):
one module instance per CPU in its own host thread on one shared memory.
**A task moves to another CPU only where its JSPI stack can be dropped**:
a user task on its way to user mode, a kthread at a restart point. Device
imports answer on CPU 0 only, except kwblk's reads of a disk the host
marks `KWBLK_F_ANY_CPU`. Details: [kernel/smp.md](kernel/smp.md).

## arm64 user ABI

The kernel mirrors arch/arm64 without compat (AArch32), a vDSO, SVE, SME,
MTE, PAC, BTI, GCS or POE.

- Syscalls: number in x8, arguments in x0..x5, result in x0 (traps.c,
  asm/syscall.h); numbers from `scripts/syscall.tbl` (arm64's
  `syscall_64.tbl`) with arm64's ABIs `renameat rlimit memfd_secret`,
  through pt_regs wrappers so every syscall has one wasm type. sys.c has
  arm64's `mmap` (offset must be page aligned) and `personality`
  (PER_LINUX32 is EINVAL). Restart backs pc up by 4 (the SVC).
- Generic code takes ABI choices from arch `Kconfig` selects. arm64's clone
  argument order is `CLONE_BACKWARDS` (otherwise `tls` and `child_tid`
  swap and every pthread program breaks); arm64's other ABI selects are
  for compat or BTI. Compare with `arch/arm64/Kconfig` before adding a
  syscall-ABI select. clone: the child's x0 is 0, CLONE_SETTLS sets
  TPIDR_EL0 (otherwise the parent's is kept); exec zeroes every register,
  TPIDR_EL0, FPCR and FPSR.
- uapi: arm64's headers (fcntl: O_DIRECTORY, O_NOFOLLOW, O_DIRECT and
  O_LARGEFILE differ from generic; signal: SA_RESTORER, MINSIGSTKSZ 5120;
  mman, param, posix_types, statfs, auxvec, ptrace, sigcontext,
  sve_context, ucontext, hwcap). `uname -m` is aarch64.
- ELF: `EM_AARCH64`, AT_PLATFORM `aarch64`, AT_HWCAP below, AT_HWCAP2 and
  AT_HWCAP3 0, AT_MINSIGSTKSZ 4720 (arm64 without SVE), no
  AT_SYSINFO_EHDR.
- Signals (signal.c): arm64's rt_sigframe (siginfo, ucontext with x0..x30,
  sp, pc, pstate = NZCV and EL0t, and fault_address as arm64's
  `thread.fault_address`: the address of the last page fault or data
  alignment fault that raised a signal, set to 0 by an undefined
  instruction or a misaligned pc or SP, and left as it is by handled page
  faults, BRK, single-step and signals that no fault raised)
  with an fpsimd_context record (FPSR, FPCR, V0..V31) and the null
  terminator in `__reserved`, and a frame record {x29, x30} above it that
  x29 points to; no ESR record. x30 is `sa_restorer` when SA_RESTORER is
  set (musl always sets it), else the `[sigpage]` page (`mov x8, #139;
  svc #0`), which is where glibc's handlers return: its `sigaction()`
  sets no restorer of its own. A debugger's breakpoint in `[sigpage]` goes
  to the process's own copy. sigreturn checks the records as arm64 does (one FPSIMD
  record of the right size, ESR ignored, anything else invalid), keeps
  NZCV of pstate, refuses a non-EL0t mode, and masks FPCR and FPSR to the
  bits kwemu keeps.
- Features (cpu.c): AT_HWCAP is FP | ASIMD | CPUID (kwemu answers the ID
  registers; `KW_HWCAP_CPUID`) | the KW_ISA_* features `kw_set_isa()`
  enabled: AES, PMULL, SHA1, SHA2, CRC32 (HWCAP bits 3 to 7), LSE
  (HWCAP_ATOMICS, bit 8, listed as `atomics`), FP16 (HWCAP_FPHP and
  HWCAP_ASIMDHP, bits 9 and 10, listed as `fphp` and `asimdhp`, one kwemu
  feature: `fp16` also names it in `kw.isa=`, and either name turns both
  on or off), JSCVT (bit 13), LRCPC
  (HWCAP_LRCPC, bit 15, and HWCAP_ILRCPC, bit 26, listed as `lrcpc` and
  `ilrcpc`: one KW_ISA_* bit for LDAPUR/STLUR, ID_AA64ISAR1_EL1.LRCPC = 2),
  SHA3 (bit 17), DOTPROD (HWCAP_ASIMDDP, bit 20, listed as `asimddp`;
  `dotprod` also names it in `kw.isa=`), SHA512 (bit 21). The `/proc/cpuinfo` `Features` line lists
  the same names in HWCAP order, with arm64's other fields for kwemu's
  MIDR_EL1 (implementer 0x00, architecture 8, variant 0x0, part 0x000,
  revision 0) and BogoMIPS from `loops_per_jiffy` (2000.00). User space
  picks code paths from these (OpenSSL reads AT_HWCAP), so nothing beyond
  what kwemu runs is listed: no SVE, SM3/SM4, RNG, PAC or BTI.
- `kw.isa=` masks features for A/B measurements and bisecting: a comma
  list applied left to right; `armv8` turns every optional feature off,
  `-aes` one off, `+aes` (or `aes`) one back on; the names are the
  Features line's (`lse` also names `atomics`, `dotprod` names `asimddp`,
  `fp16` names `fphp`).
  kwemu keeps SHA512 only with SHA2, so `-sha2` turns both off; `lrcpc`
  and `ilrcpc` are one feature, so either turns both off. A masked
  feature raises SIGILL like an unimplemented instruction. Every feature
  kwemu implements starts on except FP16, which stays off until it is
  measured (kwemu runs half precision as interpreter calls, and glibc,
  BLAS, ML runtimes or JS engines may take FP16 paths from HWCAP_FPHP or
  HWCAP_ASIMDHP that would then run slower): `kw.isa=+fp16` turns it on
  (`--append "kw.isa=+fp16"` with js/cli.ts). Off, `fphp` and `asimdhp`
  are not listed, ID_AA64PFR0_EL1 reads 0x11, FPCR.FZ16 is RES0 and every
  FP16 instruction raises SIGILL.
- Address space: user page tables keep the Sv48 format, and TASK_SIZE is
  1 << 48 (256 TiB), arm64's 48-bit VA: all four levels' index bits, with
  no sign-extended upper half (kwemu faults any address at or above
  1 << 48), so large reservations such as .NET's 256 GiB GC regions range
  and Ladybird's 4 TiB GC cage fit. kwemu ignores the top byte of branch targets and of the pc `kw_run` enters with, as TBI0 would, so only tagged data pointers fault (SIGSEGV),
  and there is no tagged address ABI (`PR_SET_TAGGED_ADDR_CTRL`).
  Randomisation is Linux's default (`randomize_va_space` 2); the base's
  `/init` turns it off unless `kw.aslr=1` (kernel/guest.md). Without it
  `arch_setup_new_exec()` (process.c) lowers the top-down `mmap_base`
  until it is an odd multiple of 32 MiB below the stack top (160 MiB for
  a stack limit under 127 MiB, against Linux's 128 MiB), half the span
  of kwemu's direct-mapped data TLB (kwemu.md, Memory fast path), so the
  top 32 MiB of the stack and of the mmap area never share an entry; its
  `KW_DTLB_SPAN` must follow kwemu's `dtlb_n`. With randomisation, and in
  the bottom-up layout (an unlimited stack limit), Linux's choice stands.
- New code: user space makes it visible with DC CVAU and IC IVAU (CTR_EL0
  has IDC = DIC = 0); there is no cache-flush syscall. IC IVAU on one CPU
  is seen by every CPU (smp.md, MM).
- The exclusive monitor belongs to the CPU, not the task, and every entry
  to user mode clears it (The kwemu contract), as ERET does on arm64 and
  qemu-user does.
- ptrace (ptrace.c): arm64's regsets NT_PRSTATUS (pstate is NZCV and
  EL0t), NT_PRFPREG, NT_ARM_TLS and NT_ARM_SYSTEM_CALL (the syscall
  number apart from x8, as arm64's `syscallno`), which also make the core
  dump notes; single-step in software (traps.c: `kw_run()` with a budget
  of 1, a stepped SVC reported at its exit); no hardware breakpoints or
  watchpoints. The kernel's writes into user code (POKETEXT,
  `/proc/PID/mem`) flush the page (`flush_icache_user_page`, tlb.c). No
  modules or kallsyms, and swap only on zram (config.md).
  A wasm trap in the kernel ends the session.

## x86 user ABIs (`CONFIG_WASM_X86`)

The same kernel runs x86-64 and i386 programs as their own tasks, on kwemu's x86
front end (src/x64, `kw_x64_run`; x64.md). The kernel's user ABI headers
stay arm64's; what x86-64 lays out or numbers differently is in
`asm/x86.h` and handled at the syscall boundary.

- Per task: exec picks the ISA from `e_machine` (`elf_check_arch` takes
  `EM_X86_64` too, `SET_PERSONALITY` sets `TIF_X86`), `start_thread()`
  tags pt_regs `PT_ISA_X86` and fills `*regs->x86`, and `user_mode_loop()`
  runs the loop of the task's ISA, switching when an execve() changes it.
  The x86 register file is not in pt_regs: the task owns one
  (`thread.x86_regs`, x86_sys.c) from the exec that sets `TIF_X86` (or a
  fork of such a task, which copies it) until the task is freed, so arm64
  tasks and kernel-mode frames carry arm64's only. `TASK_SIZE` is
  per task: `1 << 47` less a page for x86-64 tasks, `0xffffe000` for
  i386 tasks (`TIF_IA32`); the
  page tables still `TASK_SIZE_MAX` (1 << 48).
- Syscalls: `syscall` with the number in rax, arguments in rdi, rsi, rdx,
  r10, r8, r9 and the result in rax (asm/syscall.h reads them per task),
  through x86-64's table (`kernel/syscalls/syscall_x86_64.tbl`, x86's
  without x32, generated at `archheaders`). After the entry work the
  arguments move to the slots the pt_regs wrappers read (orig_x0,
  x[1..5]), so x86's entries are the generic ones except where the ABI
  differs (x86_sys.c): open, openat, openat2, open_by_handle_at and
  fcntl's F_GETFL/F_SETFL remap O_DIRECT, O_LARGEFILE, O_DIRECTORY and
  O_NOFOLLOW (pipe2, fanotify_init, io_uring and fdinfo through
  `oflags_from_user()`/`oflags_to_user()`, a generic patch);
  x86's struct stat and semid64_ds; clone's argument order; epoll_ctl's packed event
  (epoll_wait's are packed by `epoll_put_uevent()`, a generic patch);
  uname's `x86_64` (`i686` under PER_LINUX32, i386 tasks too, as on x86);
  arch_prctl; MAP_32BIT (`arch_get_unmapped_area*`);
  SECCOMP_MODE_STRICT's numbers (a generic hook). The legacy calls the
  table has are built (`__ARCH_WANT_SYS_ALARM`, `FORK`, `TIME`, ...).
  modify_ldt returns ENOSYS; IA32 iopl/ioperm return EPERM and IA32
  arch_prctl EINVAL; restart backs rip up by 2. The entry picks the ABI,
  not the code segment, as on x86: SYSCALL is x86-64's, int 0x80 and
  SYSENTER i386's (`regs->syscall_compat`).
- IA32: `CONFIG_COMPAT`, ELF32 `EM_386`, `COMPAT_SET_PERSONALITY` and
  `compat_start_thread` select 32-bit registers, stack pointers and auxv.
  `syscall_32.tbl` routes int 0x80 to compat wrappers where layouts differ;
  `sys_ia32.c` handles split 64-bit arguments and stat64. TLS descriptors
  use GDT slots 12–14, matching the front end; clone installs a validated
  descriptor and propagates errors. Exec clears the previous syscall ABI.
  Old and RT signal frames have 32-bit pointers and xstate, executable
  restorers and a 2048-byte sigaltstack minimum. Its
  ELF32 vDSO publishes AT_SYSINFO/AT_SYSINFO_EHDR, versioned clock helpers
  and signal restorers. The syscall entry uses int 0x80. x32 is not supported.
- Signals (x86_signal.c): x86-64's rt_sigframe with the xsave area (x87,
  SSE, the upper YMM halves), rt_sigreturn, and a handler set without
  SA_RESTORER returns through the vDSO's trampoline. The frame is that of
  the handler's ABI (one set by an i386 sigaction gets the ia32 frame, as
  `SA_IA32_ABI` on x86); sigreturn takes CS and SS from the frame. The
  sigaltstack minimum is x86's 2048.
- vDSO (mm/sigpage.c): an ELF page whose `clock_gettime`,
  `gettimeofday`, `time`, `getcpu` and `clock_getres`, each also under
  its `__vdso_` name, make the syscall; laid out as Linux's: every
  symbol at version LINUX_2.6 (DT_VERDEF, DT_VERSYM; Go's runtime
  requires them), DT_HASH and DT_GNU_HASH, soname `linux-vdso.so.1`
  (AT_SYSINFO_EHDR; RDTSCP's
  TSC_AUX, `cpu | node << 12` set per CPU at boot, agrees with getcpu,
  x86_cpu.c); a call into
  the vsyscall page (0xffffffffff600000) is emulated (traps.c), through
  seccomp as on x86.
- ELF: AT_PLATFORM `x86_64`, AT_HWCAP CPUID.1:EDX, AT_MINSIGSTKSZ of
  x86's frame; `/proc/cpuinfo` in x86's format for an x86 reader
  (x86_cpu.c); AUDIT_ARCH_X86_64 or AUDIT_ARCH_I386 by the entry (the
  seccomp action cache checks the arch, a generic patch). An ELF
  interpreter of another machine fails exec (ELIBBAD).
- ptrace (x86_ptrace.c): x86-64's NT_PRSTATUS, NT_PRFPREG and
  NT_X86_XSTATE regsets, also the core dump notes; single-step as for
  arm64 (and TF). IA32 exposes 68-byte NT_PRSTATUS, 108-byte x87,
  512-byte FXSAVE32, 832-byte XSAVE and TLS regsets, all writable. Legacy
  GET/SETREGS, FPREGS, FPXREGS and THREAD_AREA use the tracer ABI.
- `kw.x86isa=` masks x86 features as `kw.isa=` arm64's: a comma list of
  /proc/cpuinfo flag names with + or -, or `x86_64` for the baseline.

## Two builds: wasm64 and lowered

`vmlinux` uses memory64 and table64. `kernel/build.sh lower` runs it
through Binaryen (`wasm-opt -g --strip-dwarf --memory64-lowering --table64-lowering
-O2`, about 3 s) to make `vmlinux32.wasm`. Pointers stay i64 in the code
and at the JS boundary, so imports, exports and JSPI are unchanged; only memory
and table accesses are wrapped to i32, which is exact because RAM is below
4 GiB. The runtime picks the memory type with `moduleIsMemory64()` and a
shared memory with `moduleIsSharedMemory()`, which read the module's
`target_features` section.

Lowering retains function names for traps and profiles, but strips DWARF.
The statistics library's line programs include `DW_LNE_define_file`, which
Binaryen 133 cannot parse when retaining DWARF. The original `vmlinux`
keeps that information; the lowered module keeps its name section.

The lowering alone runs at the same speed in V8, is about 20% faster in
JavaScriptCore, and needs no memory64; `-O2` makes the module about 4%
smaller and Debian shell commands (perl, awk, sort, gzip, xz, tar) about
3.5% faster in Node (2026-11-24, medians of 4 interleaved boots; `-O3`
was no faster). The bundle, the page, the CLI's
default and `createKernel()` use it; `vmlinux` stays the build input and
the reference (`--kernel vendor/build/kernel/vmlinux`). `lower` is
required: `wasm-opt` is `$WASM_OPT`, then `vendor/toolchain/binaryen`
(build.sh fetches Binaryen 134.a there), then `PATH`, and must be version
134+ (earlier versions drop `atomic.fence` under `-O2`) with
`--table64-lowering`.

## Two kernels: UP and SMP

One tree, two configs, two output directories: `kernel/build.sh kernel`
builds the UP kernel into `vendor/build/kernel` (`KOUT`), `smp` the SMP
kernel into `vendor/build/kernel-smp` (`KOUT_SMP`) with kwemu built with
atomics in `vendor/build/kwemu-smp` (`KWEMU_SMP=` takes a prebuilt one);
each is lowered, and `all` builds both (`KW_SMP=0`: UP only). `kernel` is
the quick loop and never builds SMP.

- **The bundle** (`kernel/tools/bundle.mjs`, `kernel/build.sh base`:
  `vendor/build/bundle/unkernel.wasm`): `vmlinux32.wasm` with
  `base.cpio` (uncompressed: `--no-gzip` in `bundle_base`), its command
  line and the data disk template in custom sections (`unkernel.initrd`,
  `unkernel.cmdline`, `unkernel.datadisk`), and `unkernel.kernel.smp.kwpatch`, a patch from the
  UP kernel to the SMP one (`tools/kwdiff.mjs`, 2.0 MiB) that the runtime
  applies when asked for more than one CPU (js.md, CPU threads). There is
  no wasm64 bundle. bundle.mjs refuses two kernels that are not the UP and
  SMP builds of one tree: their banners must differ only in `SMP`, kwemu's
  `kw_abi_version()` must return the same constant, only the SMP one may
  import `wasm_cpu_start`, and both must have the same memory index type.
  Every step that refreshes the bundle (`kernel`, `smp`, `lower`,
  `datadisk`, `base`) adds the patch when the SMP kernel exists
  and matches, and otherwise warns and leaves it out, so after a tree
  change `kernel` gives a bundle without the patch until `smp` runs.
  `KW_SMP=1` (and `all`) makes a missing or mismatched SMP kernel an error;
  `KW_SMP=0` leaves it out. The patch takes about 15 s to make, so it is
  cached in `vendor/build/kernel-smp/up.kwpatch` while both kernels stay
  the same. The bundle is copied to `web/kernel/` for `pnpm dev`.
- **Build stamps.** Kernels are reproducible: the same tree, kwemu sources
  and toolchain give the same bytes, and so the same patch (checked
  2026-11-17). `kernel_stamps` exports `KBUILD_BUILD_USER` and `_HOST`
  (`unkernel`), `_VERSION` (the build id: 12 hex digits of a hash of the
  kernel tree's HEAD tree, its uncommitted and untracked changes, the
  repository's `src`, `include`, `build.zig*`, `kernel/patches/llvm` and
  `kernel/tools/fake-llvm`, the zig version and the JIT and stats options)
  and `_TIMESTAMP` (the newest author date on the tree, which a fresh `git
  am` reproduces), unless the environment sets them. The banner reads
  `Linux version 7.4.0+ (unkernel@unkernel) (clang ..., LLD ...) #<id>
  [SMP] <date>`. A snapshot is matched to its kernel by `linux_banner`, so
  every build whose module may differ needs another banner; a different
  clang or wasm-ld changes it through the compiler line. Libraries given as
  `KWEMU=` or `KWEMU_SMP=` count as built from the checkout's sources.
- **Overrides**: `KSRC` (the tree), `KOUT`, `KOUT_SMP`, and `KW_BUILD` (the
  output root, default `vendor/build`: kernels, kwemu-smp and kwemu-stats,
  initramfs, the data disk template, bundle, distro images; the toolchain's
  `vendor/build/lld22` stays; `KW_BASE_OUT` and `KW_DISTRO_OUT` move the base and the distro images, guest/README.md).
  The CLI, `pnpm build` and the tests read `vendor/build`, so pass them
  paths (`--kernel`, `--distro`, `UNKERNEL_TEST_KERNEL`,
  `UNKERNEL_TEST_DISTRO_DIR`). `KWEMU=path` takes a prebuilt
  kwemu as is, `KWEMU=none` links a stub. The header of `build.sh` lists
  the rest.

## Kernel tests

kwtest (`rdinit=/usr/bin/kwtest`), abitest (`rdinit=/usr/bin/abitest`),
kwbench and `node test/wasi-node.ts`, and how to debug a userland that
fails: [kernel/tests.md](kernel/tests.md).
