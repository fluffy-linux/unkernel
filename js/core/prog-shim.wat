;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; The trusted module between a program that runs in a worker of the host and
;; its task in the guest, which does its system calls (prog-worker.ts, prog.ts;
;; kernel: arch/wasm/kernel/kwprog.c). It is the only one that has the
;; program's memory and the other one, $k, with the channel and the window: it
;; implements WASI preview 1 (and what differs in preview 0, the functions whose
;; names end in 0) with
;; arm64 system calls, whose buffers it copies through the window (at $pa here,
;; at $va in the process). What the calls do is kwwasi's behaviour
;; (guest/src/kwwasi.c, wasi-program.ts).
;;
;; It must never touch $k outside [$pa, $pa + $len), the arguments and the
;; channel, whatever the program passes:
;;  - an address in $k is $pa plus a constant below 64 KiB (the window has at
;;    least that, KWPROG_SCRATCH_MIN) plus a length checked against a bound
;;    or cut to $len; nothing the program gives is ever an address there.
;;  - paths are cut at 4095 bytes, a NUL in one is EINVAL, and their NUL is
;;    written here.
;;  - what the kernel returns as a length is not believed beyond what was asked.
;; A pointer outside the program's memory is EFAULT ($ok, in 64 bits, so that
;; nothing wraps); one that gets past those checks would only trap here,
;; which ends the program. Addresses in $k never reach a system call: those
;; take $va's.
;;
;; With one CPU $k is a copy of the kernel's window: a call names what of it
;; the kernel is to read ($in0, $in1) and what it writes ($out0, $out1), just
;; before $sys, which forgets them. A range too few is a call that sees old
;; bytes. $at names its path's.
;;
;; On SMP $k is the kernel's own memory, whose window and channel may be
;; something else's once the program is to end, before its thread is gone. So
;; what uses $k does it inside a gate: whatever the program imports that does
;; calls $enter first and $leave at last (prog-shim.build.mjs), and $hop is
;; outside while it waits, and for good after the last call.
;;
;; Every call goes through $sys. $hop does not return before the answer is
;; there. An exception in here (the engine's stack ended, or the gate is
;; closed) becomes a trap, which the program cannot catch: a call may be half
;; posted, and the gate open.
;;
;; A request may be more than one call: $first puts one before the next $sys,
;; which is done only if that one went as told. The probes that tell what a path
;; means ($resolve) go with the call itself so, by a guess at what they say
;; ($guess); when that was wrong the call was not done, and it is made again.
;;
;; The clocks need no call ($clock_now): the kernel's struct kw_prog_clock is at
;; $clock in $k, on SMP its only one, which stays, so no gate is needed there.
;;
;; The window's layout, as offsets from $pa and $va:
;;      0  a path: "/", the program's bytes and a NUL, so that at 0 it is taken
;;         from the root and at 1 as it was given; or a call's data, up to $len
;;         (the path's first component may follow it, the same way: $guess)
;;   8192  a second path, the same way
;;  14336  a struct stat that nobody reads ($exists, $guess)
;;  16384  a struct stat, or another small result ($ST)
;;  20480  a message, or readlink's result ($TX; the longest is under 17 KiB)
(module
  (import "hop" "memory" (memory $k 1 65536 shared))
  (import "prog" "memory" (memory $p 0))
  ;; Post the call in the channel and wait for its answer; or (1) do not wait: it is the last one.
  (import "hop" "hop" (func $hop (param i32)))
  (import "hop" "enter" (func $enter))
  (import "hop" "leave" (func $leave))
  ;; The program's CPU time (ns), given its task's.
  (import "hop" "cpu" (func $cpu (param f64) (result f64)))
  ;; The kernel's clocksource (ns), and where its offsets for the clocks are, 0: nowhere.
  (import "hop" "cycles" (func $cycles (result f64)))
  (import "hop" "clock" (global $clock i32))
  (import "tramp" "table" (table $t @SLOTS@ funcref))
  ;; The channel (prog-worker.ts): at 144 the ranges, u32 offset in the window and u32 length each,
  ;; in[2] and out[2]; at 176 u32 count, fail, done; from 192 on the calls, s64 nr, s64 args[6], s64 ret.
  (import "hop" "channel" (global $chan i32))
  (import "window" "pa" (global $pa i32))
  (import "window" "va" (global $va i64))
  (import "window" "len" (global $len i32))
  (import "args" "pa" (global $args i32))
  (import "args" "argc" (global $argc i32))
  (import "args" "argv_len" (global $argv_len i32))
  (import "args" "envc" (global $envc i32))
  (import "args" "env_len" (global $env_len i32))
  ;; How paths on the preopened directory are resolved ($resolve): KWPROG_CWD_* of
  ;; the arguments: 0 as they are, 1 auto with a warning, 2 auto, 3 root, 4 cwd.
  (import "args" "cwd" (global $cwd0 i32))
  ;; $resolve's warning, in pieces.
  (data $warning "kwwasi: warning: \22")
  (data $may "\22 may mean ./")
  (data $or " or /")
  (data $used " (a WASI program cannot say which); used ")
  (data $silence ". KWWASI_CWD=auto, root, cwd or off chooses and silences this\0a")
  ;; $cwd0; 2 once $warn warned.
  (global $cwd (mut i32) (global.get $cwd0))
  ;; The preopened directory's descriptor ("/"), -1 once it is closed.
  (global $preopen (mut i32) (i32.const 3))
  ;; What fd_fdstat_get says of it, the first 16 bytes, 0: not known. A C library asks before each path_open.
  ;; Only the program changes its flags: the carrier opened it for the program alone.
  (global $prestat (mut i64) (i64.const 0))
  (global $prerights (mut i64) (i64.const 0))
  ;; What descriptors 0 to 31 and 32 to 63 are, 2 bits each: 0 not known, 1 a regular file, 2 a socket, 3 no socket.
  (global $kinds (mut i64) (i64.const 0))
  (global $kinds32 (mut i64) (i64.const 0))
  ;; Those of 0 to 63 that are no regular file, a bit each.
  (global $others (mut i64) (i64.const 0))
  ;; The calls that $first put before the next one, and a bit for each that has to fail.
  (global $firsts (mut i32) (i32.const 0))
  (global $fails (mut i32) (i32.const 0))
  ;; 1: the request ended with one of $first's, so $sys returned that one's result.
  (global $missed (mut i32) (i32.const 0))
  ;; $guess's: 1 bit for each value of a hash of a path's first component. Set: such paths were the cwd's,
  ;; else the root's; and: both have it, so do not guess.
  (global $cwds (mut i64) (i64.const 0))
  (global $boths (mut i64) (i64.const 0))
  ;; This call's paths, for $again: how often it was tried, the first one's and the last one's hash, and how
  ;; many calls the first one's guess took.
  (global $tries (mut i32) (i32.const 0))
  (global $hash0 (mut i32) (i32.const 0))
  (global $hash (mut i32) (i32.const 0))
  (global $probes (mut i32) (i32.const 0))
  ;; 1: an exception came out of here.
  (global $broken (export "broken") (mut i32) (i32.const 0))
  ;; $at's second result: the directory and the path for the system call.
  (global $dir (mut i64) (i64.const 0))
  (global $dirpath (mut i64) (i64.const 0))
  ;; ... and how much of the window from the path on they read.
  (global $named (mut i32) (i32.const 0))
  ;; $iovs' second result: the bytes the iovecs hold.
  (global $total (mut i64) (i64.const 0))

  ;; ---- system calls

  ;; What the next call reads at $off in the window, and what it writes.
  (func $in0 (param $off i32) (param $n i32)
    (i32.store $k offset=144 (global.get $chan) (local.get $off))
    (i32.store $k offset=148 (global.get $chan) (local.get $n)))
  (func $in1 (param $off i32) (param $n i32)
    (i32.store $k offset=152 (global.get $chan) (local.get $off))
    (i32.store $k offset=156 (global.get $chan) (local.get $n)))
  (func $out0 (param $off i32) (param $n i32)
    (i32.store $k offset=160 (global.get $chan) (local.get $off))
    (i32.store $k offset=164 (global.get $chan) (local.get $n)))
  (func $out1 (param $off i32) (param $n i32)
    (i32.store $k offset=168 (global.get $chan) (local.get $off))
    (i32.store $k offset=172 (global.get $chan) (local.get $n)))
  ;; A length for $out0 and $out1: as many bytes as the call returns, at most $n.
  (func $upto (param $n i32) (result i32) (i32.or (local.get $n) (i32.const 0x80000000)))

  ;; Write a call to the channel after those before it: its address there.
  (func $post (param $nr i64) (param $a0 i64) (param $a1 i64) (param $a2 i64) (param $a3 i64) (param $a4 i64) (result i32)
    (local $at i32)
    (local.set $at (i32.add (global.get $chan) (i32.shl (global.get $firsts) (i32.const 6))))
    (i64.store $k offset=192 (local.get $at) (local.get $nr))
    (i64.store $k offset=200 (local.get $at) (local.get $a0))
    (i64.store $k offset=208 (local.get $at) (local.get $a1))
    (i64.store $k offset=216 (local.get $at) (local.get $a2))
    (i64.store $k offset=224 (local.get $at) (local.get $a3))
    (i64.store $k offset=232 (local.get $at) (local.get $a4))
    (local.get $at))
  ;; Before the next $sys, four at most: a call that has to fail ($fail 1) or not (0), else that one is not done.
  (func $first (param $fail i32) (param $nr i64) (param $a0 i64) (param $a1 i64) (param $a2 i64) (param $a3 i64)
    (drop (call $post (local.get $nr) (local.get $a0) (local.get $a1) (local.get $a2) (local.get $a3) (i64.const 0)))
    (global.set $fails (i32.or (global.get $fails) (i32.shl (local.get $fail) (global.get $firsts))))
    (global.set $firsts (i32.add (global.get $firsts) (i32.const 1))))
  ;; None, after all.
  (func $drop
    (global.set $firsts (i32.const 0))
    (global.set $fails (i32.const 0)))
  ;; The result of the request's first call.
  (func $result0 (result i64) (i64.load $k offset=248 (global.get $chan)))
  (func $sys5 (param $nr i64) (param $a0 i64) (param $a1 i64) (param $a2 i64) (param $a3 i64) (param $a4 i64) (result i64)
    (local $at i32) (local $done i32)
    (local.set $at (call $post (local.get $nr) (local.get $a0) (local.get $a1) (local.get $a2) (local.get $a3) (local.get $a4)))
    (i32.store $k offset=176 (global.get $chan) (i32.add (global.get $firsts) (i32.const 1)))
    (i32.store $k offset=180 (global.get $chan) (global.get $fails))
    (call $hop (i64.eq (local.get $nr) (i64.const 94)))
    ;; After the last call $k is not to be touched.
    (if (i64.eq (local.get $nr) (i64.const 94)) (then (unreachable)))
    (call $in0 (i32.const 0) (i32.const 0))
    (call $in1 (i32.const 0) (i32.const 0))
    (call $out0 (i32.const 0) (i32.const 0))
    (call $out1 (i32.const 0) (i32.const 0))
    (global.set $missed (i32.const 0))
    (if (global.get $firsts)
      (then
        (local.set $done (i32.load $k offset=184 (global.get $chan)))
        (if (i32.lt_u (local.get $done) (global.get $firsts))
          (then
            (global.set $missed (i32.const 1))
            (local.set $at (i32.add (global.get $chan) (i32.shl (local.get $done) (i32.const 6))))))
        (call $drop)))
    (i64.load $k offset=248 (local.get $at)))
  (func $sys (param $nr i64) (param $a0 i64) (param $a1 i64) (param $a2 i64) (param $a3 i64) (result i64)
    (call $sys5 (local.get $nr) (local.get $a0) (local.get $a1) (local.get $a2) (local.get $a3) (i64.const 0)))
  ;; One whose result is only an errno.
  (func $do (param $nr i64) (param $a0 i64) (param $a1 i64) (param $a2 i64) (param $a3 i64) (result i32)
    (call $errno (call $sys5 (local.get $nr) (local.get $a0) (local.get $a1) (local.get $a2) (local.get $a3) (i64.const 0))))

  ;; A system call's result as a WASI errno: EIO for one beyond the table, such as the kernel's own from 512 on.
  (func $errno (param $r i64) (result i32)
    (if (i64.ge_s (local.get $r) (i64.const 0)) (then (return (i32.const 0))))
    (if (i64.lt_s (local.get $r) (i64.const -255)) (then (return (i32.const 29))))
    (call $wasi_errno (i32.wrap_i64 (i64.sub (i64.const 0) (local.get $r)))))
  ;; $wasi_errno, from wasi-program.ts's table (prog-shim.build.mjs).
  ;;@errnos@
  (func $fd64 (param $fd i32) (result i64) (i64.extend_i32_s (local.get $fd)))
  ;; An address in the window for a system call.
  (func $at_va (param $off i32) (result i64) (i64.add (global.get $va) (i64.extend_i32_u (local.get $off))))

  ;; Are $n bytes at $ptr in the program's memory? That only grows, so it stays so.
  (func $ok (param $ptr i32) (param $n i64) (result i32)
    (i64.le_u (i64.add (i64.extend_i32_u (local.get $ptr)) (local.get $n)) (i64.shl (i64.extend_i32_u (memory.size $p)) (i64.const 16))))
  (func $bad (param $ptr i32) (param $n i64) (result i32)
    (i32.eqz (call $ok (local.get $ptr) (local.get $n))))

  ;; ---- paths

  ;; The program's path to the window at $base ("/" before it, a NUL after it). 0 or an errno.
  (func $path (param $base i32) (param $ptr i32) (param $n i32) (result i32)
    (local $i i32) (local $to i32)
    (if (i32.ge_u (local.get $n) (i32.const 4096)) (then (return (i32.const 37))))
    (if (call $bad (local.get $ptr) (i64.extend_i32_u (local.get $n))) (then (return (i32.const 21))))
    (local.set $to (i32.add (global.get $pa) (local.get $base)))
    (i32.store8 $k (local.get $to) (i32.const 47))
    (memory.copy $k $p (i32.add (local.get $to) (i32.const 1)) (local.get $ptr) (local.get $n))
    (i32.store8 $k offset=1 (i32.add (local.get $to) (local.get $n)) (i32.const 0))
    (block $done
      (loop $next
        (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
        (if (i32.eqz (i32.load8_u $p (i32.add (local.get $ptr) (local.get $i)))) (then (return (i32.const 28))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $next)))
    (i32.const 0))
  ;; The byte $i of the path at $base.
  (func $byte (param $base i32) (param $i i32) (result i32)
    (i32.load8_u $k offset=1 (i32.add (i32.add (global.get $pa) (local.get $base)) (local.get $i))))

  ;; A probe: is something at the path at $path in the process? lstat(), to where nobody reads it. The path is $in0's.
  (func $probe (param $path i64) (result i64)
    (call $sys (i64.const 79) (i64.const -100) (local.get $path) (call $at_va (i32.const 14336)) (i64.const 0x100)))
  ;; newfstatat() to $ST. The path is $in0's.
  (func $stat (param $dir i64) (param $path i64) (param $flags i64) (result i32)
    (call $out0 (i32.const 16384) (i32.const 128))
    (call $do (i64.const 79) (local.get $dir) (local.get $path) (call $at_va (i32.const 16384)) (local.get $flags)))
  ;; Do the first $n bytes of the path at $base name something, from the root or from the cwd (AT_FDCWD)?
  (func $exists (param $base i32) (param $n i32) (param $root i32) (result i32)
    (local $end i32) (local $c i32) (local $r i32)
    (local.set $end (i32.add (i32.add (global.get $pa) (local.get $base)) (local.get $n)))
    (local.set $c (i32.load8_u $k offset=1 (local.get $end)))
    (i32.store8 $k offset=1 (local.get $end) (i32.const 0))
    (call $in0 (local.get $base) (i32.add (local.get $n) (i32.const 2)))
    (local.set $r (i64.ge_s (call $probe (call $at_va (i32.add (local.get $base) (i32.eqz (local.get $root))))) (i64.const 0)))
    (i32.store8 $k offset=1 (local.get $end) (local.get $c))
    (local.get $r))

  ;; Where the message at $TX, which has $at bytes, goes on.
  (func $tx (param $at i32) (result i32) (i32.add (i32.add (global.get $pa) (i32.const 20480)) (local.get $at)))
  ;; Append the path to it; its new length.
  (func $say_path (param $at i32) (param $base i32) (param $n i32) (result i32)
    (memory.copy $k $k (call $tx (local.get $at))
      (i32.add (i32.add (global.get $pa) (local.get $base)) (i32.const 1)) (local.get $n))
    (i32.add (local.get $at) (local.get $n)))
  ;; Once: that a path may have meant two files, and which it was ($root).
  (func $warn (param $base i32) (param $n i32) (param $root i32)
    (local $at i32)
    (if (i32.ne (global.get $cwd) (i32.const 1)) (then (return)))
    (global.set $cwd (i32.const 2))
    (memory.init $k $warning (call $tx (local.get $at)) (i32.const 0) (i32.const 18))
    (local.set $at (i32.add (local.get $at) (i32.const 18)))
    (local.set $at (call $say_path (local.get $at) (local.get $base) (local.get $n)))
    (memory.init $k $may (call $tx (local.get $at)) (i32.const 0) (i32.const 13))
    (local.set $at (i32.add (local.get $at) (i32.const 13)))
    (local.set $at (call $say_path (local.get $at) (local.get $base) (local.get $n)))
    (memory.init $k $or (call $tx (local.get $at)) (i32.const 0) (i32.const 5))
    (local.set $at (i32.add (local.get $at) (i32.const 5)))
    (local.set $at (call $say_path (local.get $at) (local.get $base) (local.get $n)))
    (memory.init $k $used (call $tx (local.get $at)) (i32.const 0) (i32.const 41))
    (local.set $at (i32.add (local.get $at) (i32.const 41)))
    ;; "/", or the "./" before it.
    (if (local.get $root)
      (then
        (memory.init $k $or (call $tx (local.get $at)) (i32.const 4) (i32.const 1))
        (local.set $at (i32.add (local.get $at) (i32.const 1))))
      (else
        (memory.init $k $may (call $tx (local.get $at)) (i32.const 11) (i32.const 2))
        (local.set $at (i32.add (local.get $at) (i32.const 2)))))
    (local.set $at (call $say_path (local.get $at) (local.get $base) (local.get $n)))
    (memory.init $k $silence (call $tx (local.get $at)) (i32.const 0) (i32.const 62))
    (local.set $at (i32.add (local.get $at) (i32.const 62)))
    (call $in0 (i32.const 20480) (local.get $at))
    (drop (call $sys (i64.const 64) (i64.const 2) (call $at_va (i32.const 20480)) (i64.extend_i32_u (local.get $at)) (i64.const 0))))

  ;; $n without the slashes that the first $n bytes of the path at $base end in, but at least $min.
  (func $trim (param $base i32) (param $n i32) (param $min i32) (result i32)
    (loop $next
      (if (i32.and (i32.gt_u (local.get $n) (local.get $min)) (i32.eq (call $byte (local.get $base) (i32.sub (local.get $n) (i32.const 1))) (i32.const 47)))
        (then (local.set $n (i32.sub (local.get $n) (i32.const 1))) (br $next))))
    (local.get $n))

  ;; What $resolve's probes will say of the path of $n bytes at $base, whose first component has $x bytes and
  ;; the hash $h, as it was the last time: 1 or 0 as $resolve, with the probes put before the next call
  ;; ($first), so that this is only done if it is so. -1: ask first.
  (func $guess (param $base i32) (param $n i32) (param $creating i32) (param $x i32) (param $h i32) (result i32)
    (local $bit i64) (local $name i64) (local $at i32)
    (local.set $bit (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $h))))
    ;; Two guesses were wrong, or none was right before; no name is that long; or $warn has something to say.
    (if (i32.or (i32.or (i32.ge_u (global.get $tries) (i32.const 2)) (i64.ne (i64.and (global.get $boths) (local.get $bit)) (i64.const 0)))
        (i32.gt_u (local.get $x) (i32.const 255)))
      (then (return (i32.const -1))))
    (if (i32.and (i32.and (local.get $creating) (i32.eq (global.get $cwd) (i32.const 1)))
        (i32.eq (call $trim (local.get $base) (local.get $n) (local.get $x)) (local.get $x)))
      (then (if (i64.eqz (i64.and (global.get $cwds) (local.get $bit))) (then (return (i32.const -1))))))
    (local.set $name (call $at_va (local.get $base)))
    (if (i32.lt_u (local.get $x) (local.get $n))
      (then
        ;; "/", the component and a NUL, behind the path's.
        (local.set $at (i32.add (i32.add (local.get $base) (local.get $n)) (i32.const 2)))
        (local.set $name (call $at_va (local.get $at)))
        (local.set $at (i32.add (global.get $pa) (local.get $at)))
        (memory.copy $k $k (local.get $at) (i32.add (global.get $pa) (local.get $base)) (i32.add (local.get $x) (i32.const 1)))
        (i32.store8 $k offset=1 (i32.add (local.get $at) (local.get $x)) (i32.const 0))
        (global.set $named (i32.add (global.get $named) (i32.add (local.get $x) (i32.const 2))))))
    ;; The cwd's: "/" has none, whether the cwd has or not. The root's: only that has it.
    (if (i64.ne (i64.and (global.get $cwds) (local.get $bit)) (i64.const 0))
      (then
        (call $first (i32.const 1) (i64.const 79) (i64.const -100) (local.get $name) (call $at_va (i32.const 14336)) (i64.const 0x100))
        (return (i32.const 0))))
    (call $first (i32.const 1) (i64.const 79) (i64.const -100) (i64.add (local.get $name) (i64.const 1)) (call $at_va (i32.const 14336)) (i64.const 0x100))
    (call $first (i32.const 0) (i64.const 79) (i64.const -100) (local.get $name) (call $at_va (i32.const 14336)) (i64.const 0x100))
    (i32.const 1))
  (func $set_bit (param $bits i64) (param $h i32) (param $on i32) (result i64)
    (i64.or (i64.and (local.get $bits) (i64.rotl (i64.const -2) (i64.extend_i32_u (local.get $h))))
      (i64.shl (i64.extend_i32_u (local.get $on)) (i64.extend_i32_u (local.get $h)))))
  ;; Before a call with paths, and after it: is it to be made again? Then a guess was wrong: the other one,
  ;; and if that is wrong too, none.
  (func $begin (global.set $tries (i32.const 0)))
  (func $again (result i32)
    (local $h i32)
    (if (i32.eqz (global.get $missed)) (then (return (i32.const 0))))
    (local.set $h (select (global.get $hash0) (global.get $hash) (i32.lt_u (i32.load $k offset=184 (global.get $chan)) (global.get $probes))))
    (global.set $cwds (i64.xor (global.get $cwds) (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $h)))))
    (global.set $tries (i32.add (global.get $tries) (i32.const 1)))
    (i32.const 1))

  ;; kwwasi.c's resolve(), for a path of $n bytes at $base on the preopened
  ;; directory: is it the root's (1) or the cwd's (0)? $creating: it names a new entry.
  (func $resolve (param $base i32) (param $n i32) (param $creating i32) (result i32)
    (local $x i32) (local $d i32) (local $c i32) (local $r i32) (local $root i32) (local $full i32) (local $b i32) (local $h i32)
    (local.set $full (local.get $n))
    (if (i32.eq (call $byte (local.get $base) (i32.const 0)) (i32.const 47)) (then (return (i32.const 1))))
    (if (i32.or (i32.eqz (local.get $n)) (i32.eq (global.get $cwd) (i32.const 4))) (then (return (i32.const 0))))
    ;; ".", "..", "./x", "../x"
    (if (i32.eq (call $byte (local.get $base) (i32.const 0)) (i32.const 46))
      (then
        (local.set $b (call $byte (local.get $base) (i32.const 1)))
        (if (i32.eq (local.get $b) (i32.const 46)) (then (local.set $b (call $byte (local.get $base) (i32.const 2)))))
        (if (i32.or (i32.eqz (local.get $b)) (i32.eq (local.get $b) (i32.const 47))) (then (return (i32.const 0))))))
    ;; $x: the first component's end.
    (block $found
      (loop $next
        (br_if $found (i32.ge_u (local.get $x) (local.get $n)))
        (br_if $found (i32.eq (local.tee $b (call $byte (local.get $base) (local.get $x))) (i32.const 47)))
        (local.set $h (i32.add (i32.mul (local.get $h) (i32.const 31)) (local.get $b)))
        (local.set $x (i32.add (local.get $x) (i32.const 1)))
        (br $next)))
    (global.set $hash (local.tee $h (i32.and (local.get $h) (i32.const 63))))
    (if (i32.ge_s (local.tee $c (call $guess (local.get $base) (local.get $n) (local.get $creating) (local.get $x) (local.get $h))) (i32.const 0))
      (then (return (local.get $c))))
    ;; The other path's guess is not to be mixed with these: neither.
    (if (global.get $firsts)
      (then
        (global.set $tries (i32.const 2))
        (call $drop)
        (global.set $missed (i32.const 1))
        (return (i32.const 0))))
    (local.set $c (call $exists (local.get $base) (local.get $x) (i32.const 0)))
    (local.set $r (call $exists (local.get $base) (local.get $x) (i32.const 1)))
    (global.set $boths (call $set_bit (global.get $boths) (local.get $h) (i32.and (local.get $c) (local.get $r))))
    (global.set $cwds (call $set_bit (global.get $cwds) (local.get $h) (i32.eqz (local.get $r))))
    (if (i32.eqz (i32.or (local.get $c) (local.get $r))) (then (return (i32.const 0))))
    (local.set $n (call $trim (local.get $base) (local.get $n) (local.get $x)))
    (if (i32.ne (local.get $c) (local.get $r))
      (then
        (local.set $root (local.get $r))
        ;; Only a new entry named like one in "/" ("mkdir lib") may have meant the cwd.
        (if (i32.or (i32.or (i32.eqz (local.get $creating)) (local.get $c)) (i32.gt_u (local.get $n) (local.get $x)))
          (then (return (local.get $root)))))
      (else
        ;; Both have it: where the whole path, else its parent, exists in only one.
        (local.set $c (call $exists (local.get $base) (local.get $n) (i32.const 0)))
        (local.set $r (call $exists (local.get $base) (local.get $n) (i32.const 1)))
        (if (i32.eqz (i32.or (local.get $c) (local.get $r)))
          (then
            (local.set $d (local.get $n))
            (block $name
              (loop $next
                (br_if $name (i32.le_u (local.get $d) (local.get $x)))
                (br_if $name (i32.eq (call $byte (local.get $base) (i32.sub (local.get $d) (i32.const 1))) (i32.const 47)))
                (local.set $d (i32.sub (local.get $d) (i32.const 1)))
                (br $next)))
            (local.set $d (call $trim (local.get $base) (local.get $d) (local.get $x)))
            (local.set $c (call $exists (local.get $base) (local.get $d) (i32.const 0)))
            (local.set $r (call $exists (local.get $base) (local.get $d) (i32.const 1)))))
        (local.set $root (if (result i32) (i32.ne (local.get $c) (local.get $r))
          (then (local.get $r))
          (else (i32.eq (global.get $cwd) (i32.const 3)))))))
    (call $warn (local.get $base) (local.get $full) (local.get $root))
    (local.get $root))

  ;; The program's path relative to $fd, at $base in the window: $dir and $dirpath are what a system
  ;; call takes for it. 0 or an errno. The path is what the next call reads: the first one ($base 0)
  ;; as $in0, whatever was named before is forgotten; the second one as $in1. $again after the call.
  (func $at (param $base i32) (param $fd i32) (param $ptr i32) (param $n i32) (param $creating i32) (result i32)
    (local $e i32) (local $root i32)
    ;; Linux's AT_FDCWD is no descriptor of the program's.
    (if (i32.lt_s (local.get $fd) (i32.const 0)) (then (return (i32.const 8))))
    (if (local.tee $e (call $path (local.get $base) (local.get $ptr) (local.get $n))) (then (return (local.get $e))))
    (global.set $dir (call $fd64 (local.get $fd)))
    (global.set $named (i32.add (local.get $n) (i32.const 2)))
    (if (i32.eqz (local.get $base)) (then (call $drop)))
    (global.set $missed (i32.const 0))
    (if (i32.and (i32.eq (local.get $fd) (global.get $preopen)) (i32.ne (global.get $cwd) (i32.const 0)))
      (then
        (global.set $dir (i64.const -100))
        (local.set $root (call $resolve (local.get $base) (local.get $n) (local.get $creating)))))
    (global.set $dirpath (call $at_va (i32.add (local.get $base) (i32.eqz (local.get $root)))))
    (if (local.get $base)
      (then (call $in1 (local.get $base) (global.get $named)))
      (else
        (global.set $hash0 (global.get $hash))
        (global.set $probes (global.get $firsts))
        (call $in0 (local.get $base) (global.get $named))))
    (i32.const 0))

  ;; ---- arguments and environment

  ;; Copy $slen bytes of strings to $buf and the address of each of $n to $ptrs.
  (func $strings (param $ptrs i32) (param $buf i32) (param $src i32) (param $n i32) (param $slen i32) (result i32)
    (local $end i32)
    (if (i32.or (call $bad (local.get $ptrs) (i64.shl (i64.extend_i32_u (local.get $n)) (i64.const 2)))
        (call $bad (local.get $buf) (i64.extend_i32_u (local.get $slen))))
      (then (return (i32.const 21))))
    (memory.copy $p $k (local.get $buf) (local.get $src) (local.get $slen))
    (local.set $end (i32.add (local.get $buf) (local.get $slen)))
    (block $done
      (loop $next
        (br_if $done (i32.eqz (local.get $n)))
        (br_if $done (i32.ge_u (local.get $buf) (local.get $end)))
        (i32.store $p (local.get $ptrs) (local.get $buf))
        (local.set $ptrs (i32.add (local.get $ptrs) (i32.const 4)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (loop $skip
          (br_if $done (i32.ge_u (local.get $buf) (local.get $end)))
          (local.set $buf (i32.add (local.get $buf) (i32.const 1)))
          (br_if $skip (i32.load8_u $p (i32.sub (local.get $buf) (i32.const 1)))))
        (br $next)))
    (i32.const 0))
  ;; Two u32 results.
  (func $two (param $a i32) (param $b i32) (param $va i32) (param $vb i32) (result i32)
    (if (i32.or (call $bad (local.get $a) (i64.const 4)) (call $bad (local.get $b) (i64.const 4))) (then (return (i32.const 21))))
    (i32.store $p align=1 (local.get $a) (local.get $va))
    (i32.store $p align=1 (local.get $b) (local.get $vb))
    (i32.const 0))

  (func $args_sizes_get (param $n i32) (param $size i32) (result i32)
    (call $two (local.get $n) (local.get $size) (global.get $argc) (global.get $argv_len)))
  (func $args_get (param $ptrs i32) (param $buf i32) (result i32)
    (call $strings (local.get $ptrs) (local.get $buf) (global.get $args) (global.get $argc) (global.get $argv_len)))
  (func $environ_sizes_get (param $n i32) (param $size i32) (result i32)
    (call $two (local.get $n) (local.get $size) (global.get $envc) (global.get $env_len)))
  (func $environ_get (param $ptrs i32) (param $buf i32) (result i32)
    (call $strings (local.get $ptrs) (local.get $buf) (i32.add (global.get $args) (global.get $argv_len)) (global.get $envc) (global.get $env_len)))

  ;; ---- descriptors

  ;; One preopened directory, "/" (the carrier opens it at 3).
  (func $preopened (param $fd i32) (result i32)
    (i32.and (i32.eq (local.get $fd) (global.get $preopen)) (i32.ge_s (local.get $fd) (i32.const 0))))
  (func $fd_prestat_get (param $fd i32) (param $out i32) (result i32)
    (if (i32.eqz (call $preopened (local.get $fd))) (then (return (i32.const 8))))
    (if (call $bad (local.get $out) (i64.const 8)) (then (return (i32.const 21))))
    (i64.store $p align=1 (local.get $out) (i64.const 0x100000000))
    (i32.const 0))
  (func $fd_prestat_dir_name (param $fd i32) (param $ptr i32) (param $n i32) (result i32)
    (if (i32.eqz (call $preopened (local.get $fd))) (then (return (i32.const 8))))
    (if (i32.eqz (local.get $n)) (then (return (i32.const 0))))
    (if (call $bad (local.get $ptr) (i64.const 1)) (then (return (i32.const 21))))
    (i32.store8 $p (local.get $ptr) (i32.const 47))
    (i32.const 0))

  (func $forget (param $fd i32)
    (local $keep i64)
    (local.set $keep (i64.rotl (i64.const -4) (i64.shl (i64.extend_i32_u (local.get $fd)) (i64.const 1))))
    (if (i32.lt_u (local.get $fd) (i32.const 64)) (then (global.set $others (call $set_bit (global.get $others) (local.get $fd) (i32.const 0)))))
    (if (i32.lt_u (local.get $fd) (i32.const 32))
      (then (global.set $kinds (i64.and (global.get $kinds) (local.get $keep))))
      (else (if (i32.lt_u (local.get $fd) (i32.const 64))
        (then (global.set $kinds32 (i64.and (global.get $kinds32) (local.get $keep))))))))
  (func $learn (param $fd i32) (param $kind i32)
    (local $v i64)
    (call $forget (local.get $fd))
    (local.set $v (i64.shl (i64.extend_i32_u (local.get $kind)) (i64.shl (i64.extend_i32_u (local.get $fd)) (i64.const 1))))
    (if (i32.lt_u (local.get $fd) (i32.const 32))
      (then (global.set $kinds (i64.or (global.get $kinds) (local.get $v))))
      (else (if (i32.lt_u (local.get $fd) (i32.const 64))
        (then (global.set $kinds32 (i64.or (global.get $kinds32) (local.get $v))))))))
  ;; What $fd is as far as it is known ($kinds; its file never changes, so that is so until the descriptor
  ;; is another). Shifts count modulo 64.
  (func $known (param $fd i32) (result i32)
    (if (i32.ge_u (local.get $fd) (i32.const 64)) (then (return (i32.const 0))))
    (i32.and (i32.const 3) (i32.wrap_i64 (i64.shr_u
      (select (global.get $kinds) (global.get $kinds32) (i32.lt_u (local.get $fd) (i32.const 32)))
      (i64.shl (i64.extend_i32_u (local.get $fd)) (i64.const 1))))))
  (func $ask (param $fd i32) (result i32)
    (local $v i32) (local $fmt i32)
    (if (call $fstat (local.get $fd)) (then (return (i32.const 3))))
    (local.set $fmt (call $filetype))
    (local.set $v (select (i32.const 1) (select (i32.const 2) (i32.const 3) (i32.eq (local.get $fmt) (i32.const 6))) (i32.eq (local.get $fmt) (i32.const 4))))
    (call $learn (local.get $fd) (local.get $v))
    (if (i32.and (i32.lt_u (local.get $fd) (i32.const 64)) (i32.ne (local.get $v) (i32.const 1)))
      (then (global.set $others (call $set_bit (global.get $others) (local.get $fd) (i32.const 1)))))
    (local.get $v))
  (func $is_socket (param $fd i32) (result i32)
    (local $v i32)
    (if (i32.eqz (local.tee $v (call $known (local.get $fd)))) (then (local.set $v (call $ask (local.get $fd)))))
    (i32.eq (local.get $v) (i32.const 2)))
  (func $is_regular (param $fd i32) (result i32)
    (if (i32.eq (call $known (local.get $fd)) (i32.const 1)) (then (return (i32.const 1))))
    (if (i32.lt_u (local.get $fd) (i32.const 64))
      (then (if (i32.and (i32.wrap_i64 (i64.shr_u (global.get $others) (i64.extend_i32_u (local.get $fd)))) (i32.const 1)) (then (return (i32.const 0))))))
    (i32.eq (call $ask (local.get $fd)) (i32.const 1)))
  ;; A new descriptor, which is a socket (2) or none (3), or an errno.
  (func $new_fd (param $r i64) (param $out i32) (param $kind i32) (result i32)
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (call $learn (i32.wrap_i64 (local.get $r)) (local.get $kind))
    (i32.store $p align=1 (local.get $out) (i32.wrap_i64 (local.get $r)))
    (i32.const 0))

  (func $fd_close (param $fd i32) (result i32)
    (local $e i32)
    (local.set $e (call $do (i64.const 57) (call $fd64 (local.get $fd)) (i64.const 0) (i64.const 0) (i64.const 0)))
    (call $forget (local.get $fd))
    (if (i32.and (i32.eqz (local.get $e)) (i32.eq (local.get $fd) (global.get $preopen))) (then (global.set $preopen (i32.const -1)) (global.set $prestat (i64.const 0))))
    (local.get $e))
  ;; dup3() and close(); the preopened directory moves with its descriptor.
  (func $fd_renumber (param $from i32) (param $to i32) (result i32)
    (local $r i64)
    (if (i32.eq (local.get $from) (local.get $to))
      (then (return (call $do (i64.const 25) (call $fd64 (local.get $from)) (i64.const 3) (i64.const 0) (i64.const 0)))))
    (call $first (i32.const 0) (i64.const 24) (call $fd64 (local.get $from)) (call $fd64 (local.get $to)) (i64.const 0) (i64.const 0))
    (local.set $r (call $sys (i64.const 57) (call $fd64 (local.get $from)) (i64.const 0) (i64.const 0) (i64.const 0)))
    (if (global.get $missed) (then (return (call $errno (local.get $r)))))
    (call $forget (local.get $from))
    (call $forget (local.get $to))
    (if (i32.eq (local.get $from) (global.get $preopen))
      (then (global.set $preopen (local.get $to)))
      (else (if (i32.eq (local.get $to) (global.get $preopen)) (then (global.set $preopen (i32.const -1)) (global.set $prestat (i64.const 0))))))
    (i32.const 0))

  ;; ---- reads and writes

  ;; Check $n iovecs at $iov, and add up what they hold ($total, at most what Linux reads or writes at once).
  (func $iovs (param $iov i32) (param $n i32) (result i32)
    (local $sum i64) (local $l i64)
    (if (i32.gt_u (local.get $n) (i32.const 1024)) (then (return (i32.const 28))))
    (if (call $bad (local.get $iov) (i64.shl (i64.extend_i32_u (local.get $n)) (i64.const 3))) (then (return (i32.const 21))))
    (block $done
      (loop $next
        (br_if $done (i32.eqz (local.get $n)))
        (local.set $l (i64.load32_u $p offset=4 align=1 (local.get $iov)))
        (if (call $bad (i32.load $p align=1 (local.get $iov)) (local.get $l)) (then (return (i32.const 21))))
        (local.set $sum (i64.add (local.get $sum) (local.get $l)))
        (local.set $iov (i32.add (local.get $iov) (i32.const 8)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (br $next)))
    (global.set $total (select (local.get $sum) (i64.const 0x7ffff000) (i64.lt_u (local.get $sum) (i64.const 0x7ffff000))))
    (i32.const 0))

  ;; Copy $left bytes between the window at $win and the iovecs at $iov, from byte $skip of what they
  ;; hold: out of the window ($in 0) or into it. A program whose data overlaps its iovecs only confuses
  ;; itself: every length is cut to what is left of the window's.
  (func $spread (param $iov i32) (param $n i32) (param $skip i64) (param $win i32) (param $left i32) (param $in i32)
    (local $l i32) (local $buf i32)
    (block $done
      (loop $next
        (br_if $done (i32.or (i32.eqz (local.get $left)) (i32.eqz (local.get $n))))
        (local.set $buf (i32.load $p align=1 (local.get $iov)))
        (local.set $l (i32.load $p offset=4 align=1 (local.get $iov)))
        (local.set $iov (i32.add (local.get $iov) (i32.const 8)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (if (i64.ge_u (local.get $skip) (i64.extend_i32_u (local.get $l)))
          (then
            (local.set $skip (i64.sub (local.get $skip) (i64.extend_i32_u (local.get $l))))
            (br $next)))
        (local.set $buf (i32.add (local.get $buf) (i32.wrap_i64 (local.get $skip))))
        (local.set $l (i32.sub (local.get $l) (i32.wrap_i64 (local.get $skip))))
        (local.set $skip (i64.const 0))
        (if (i32.gt_u (local.get $l) (local.get $left)) (then (local.set $l (local.get $left))))
        (if (local.get $in)
          (then (memory.copy $k $p (i32.add (global.get $pa) (local.get $win)) (local.get $buf) (local.get $l)))
          (else (memory.copy $p $k (local.get $buf) (i32.add (global.get $pa) (local.get $win)) (local.get $l))))
        (local.set $win (i32.add (local.get $win) (local.get $l)))
        (local.set $left (i32.sub (local.get $left) (local.get $l)))
        (br $next))))

  ;; What is left of $total after $done, at most the window without its first $head bytes.
  (func $part (param $all i64) (param $done i64) (param $head i32) (result i32)
    (local $left i64) (local $room i64)
    (local.set $left (i64.sub (local.get $all) (local.get $done)))
    (local.set $room (i64.extend_i32_u (i32.sub (global.get $len) (local.get $head))))
    (i32.wrap_i64 (select (local.get $left) (local.get $room) (i64.lt_u (local.get $left) (local.get $room)))))

  ;; read() ($nr 63) or pread64() (67). More than the window holds takes more than one call, for a
  ;; regular file only: another read of anything else could wait for data after some has come.
  (func $rd (param $nr i64) (param $fd i32) (param $iov i32) (param $n i32) (param $off i64) (param $out i32) (result i32)
    (local $e i32) (local $all i64) (local $done i64) (local $take i32) (local $r i64)
    (if (call $bad (local.get $out) (i64.const 4)) (then (return (i32.const 21))))
    (if (local.tee $e (call $iovs (local.get $iov) (local.get $n))) (then (return (local.get $e))))
    (local.set $all (global.get $total))
    (block $end
      (loop $more
        (local.set $take (call $part (local.get $all) (local.get $done) (i32.const 0)))
        (call $out0 (i32.const 0) (call $upto (local.get $take)))
        (local.set $r (call $sys (local.get $nr) (call $fd64 (local.get $fd)) (global.get $va) (i64.extend_i32_u (local.get $take)) (i64.add (local.get $off) (local.get $done))))
        (if (i64.lt_s (local.get $r) (i64.const 0))
          (then
            ;; After a part of it, the part counts, as for read(2).
            (br_if $end (i64.ne (local.get $done) (i64.const 0)))
            (return (call $errno (local.get $r)))))
        (if (i64.gt_u (local.get $r) (i64.extend_i32_u (local.get $take))) (then (unreachable)))
        (call $spread (local.get $iov) (local.get $n) (local.get $done) (i32.const 0) (i32.wrap_i64 (local.get $r)) (i32.const 0))
        (local.set $done (i64.add (local.get $done) (local.get $r)))
        (br_if $end (i32.or (i64.lt_u (local.get $r) (i64.extend_i32_u (local.get $take))) (i64.ge_u (local.get $done) (local.get $all))))
        (br_if $more (call $is_regular (local.get $fd)))))
    (i32.store $p align=1 (local.get $out) (i32.wrap_i64 (local.get $done)))
    (i32.const 0))
  (func $fd_read (param $fd i32) (param $iov i32) (param $n i32) (param $out i32) (result i32)
    (call $rd (i64.const 63) (local.get $fd) (local.get $iov) (local.get $n) (i64.const 0) (local.get $out)))
  (func $fd_pread (param $fd i32) (param $iov i32) (param $n i32) (param $off i64) (param $out i32) (result i32)
    (call $rd (i64.const 67) (local.get $fd) (local.get $iov) (local.get $n) (local.get $off) (local.get $out)))

  ;; SO_TYPE, 0 when it is not a socket.
  (func $sotype (param $fd i32) (result i32)
    (i32.store $k offset=16384 (global.get $pa) (i32.const 0))
    (i32.store $k offset=16388 (global.get $pa) (i32.const 4))
    (call $in0 (i32.const 16384) (i32.const 8))
    (call $out0 (i32.const 16384) (i32.const 8))
    (if (i64.ne (call $sys5 (i64.const 209) (call $fd64 (local.get $fd)) (i64.const 1) (i64.const 3) (call $at_va (i32.const 16384)) (call $at_va (i32.const 16388))) (i64.const 0))
      (then (return (i32.const 0))))
    (i32.load $k offset=16384 (global.get $pa)))

  ;; write() ($nr 64), pwrite64() (68) or sendto() with MSG_NOSIGNAL (206), one per windowful.
  (func $wr (param $nr i64) (param $fd i32) (param $iov i32) (param $n i32) (param $off i64) (param $out i32) (result i32)
    (local $e i32) (local $all i64) (local $done i64) (local $take i32) (local $r i64)
    (if (call $bad (local.get $out) (i64.const 4)) (then (return (i32.const 21))))
    (if (local.tee $e (call $iovs (local.get $iov) (local.get $n))) (then (return (local.get $e))))
    (local.set $all (global.get $total))
    (if (i64.eq (local.get $nr) (i64.const 206))
      (then
        (local.set $off (i64.const 0x4000)) ;; MSG_NOSIGNAL
        ;; A datagram is sent whole or not at all.
        (if (i64.gt_u (local.get $all) (i64.extend_i32_u (global.get $len)))
          (then (if (i32.gt_u (call $sotype (local.get $fd)) (i32.const 1)) (then (return (i32.const 35))))))))
    (block $end
      (loop $more
        (local.set $take (call $part (local.get $all) (local.get $done) (i32.const 0)))
        (call $spread (local.get $iov) (local.get $n) (local.get $done) (i32.const 0) (local.get $take) (i32.const 1))
        (call $in0 (i32.const 0) (local.get $take))
        (local.set $r (call $sys (local.get $nr) (call $fd64 (local.get $fd)) (global.get $va) (i64.extend_i32_u (local.get $take))
          (select (i64.add (local.get $off) (local.get $done)) (local.get $off) (i64.eq (local.get $nr) (i64.const 68)))))
        (if (i64.lt_s (local.get $r) (i64.const 0))
          (then
            (br_if $end (i64.ne (local.get $done) (i64.const 0)))
            (return (call $errno (local.get $r)))))
        (if (i64.gt_u (local.get $r) (i64.extend_i32_u (local.get $take))) (then (unreachable)))
        (local.set $done (i64.add (local.get $done) (local.get $r)))
        (br_if $end (i64.ne (local.get $r) (i64.extend_i32_u (local.get $take))))
        (br_if $more (i64.lt_u (local.get $done) (local.get $all)))))
    (i32.store $p align=1 (local.get $out) (i32.wrap_i64 (local.get $done)))
    (i32.const 0))
  ;; To a socket whose peer has gone: EPIPE, not SIGPIPE, which a WASI program cannot ignore. To a pipe, SIGPIPE.
  (func $fd_write (param $fd i32) (param $iov i32) (param $n i32) (param $out i32) (result i32)
    (call $wr (select (i64.const 206) (i64.const 64) (call $is_socket (local.get $fd)))
      (local.get $fd) (local.get $iov) (local.get $n) (i64.const 0) (local.get $out)))
  (func $fd_pwrite (param $fd i32) (param $iov i32) (param $n i32) (param $off i64) (param $out i32) (result i32)
    (call $wr (i64.const 68) (local.get $fd) (local.get $iov) (local.get $n) (local.get $off) (local.get $out)))

  (func $fd_seek (param $fd i32) (param $off i64) (param $whence i32) (param $out i32) (result i32)
    (local $r i64)
    (if (i32.gt_u (local.get $whence) (i32.const 2)) (then (return (i32.const 28))))
    (if (call $bad (local.get $out) (i64.const 8)) (then (return (i32.const 21))))
    (local.set $r (call $sys (i64.const 62) (call $fd64 (local.get $fd)) (local.get $off) (i64.extend_i32_u (local.get $whence)) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (i64.store $p align=1 (local.get $out) (local.get $r))
    (i32.const 0))
  ;; Preview 0's whence: CUR 0, END 1, SET 2.
  (func $fd_seek0 (param $fd i32) (param $off i64) (param $whence i32) (param $out i32) (result i32)
    (call $fd_seek (local.get $fd) (local.get $off)
      (select (i32.const 3) (i32.rem_u (i32.add (local.get $whence) (i32.const 1)) (i32.const 3)) (i32.gt_u (local.get $whence) (i32.const 2)))
      (local.get $out)))
  (func $fd_tell (param $fd i32) (param $out i32) (result i32)
    (call $fd_seek (local.get $fd) (i64.const 0) (i32.const 1) (local.get $out)))

  (func $fd_advise (param $fd i32) (param $off i64) (param $n i64) (param $advice i32) (result i32) (i32.const 0))
  (func $fd_allocate (param $fd i32) (param $off i64) (param $n i64) (result i32)
    (call $do (i64.const 47) (call $fd64 (local.get $fd)) (i64.const 0) (local.get $off) (local.get $n)))
  (func $fd_filestat_set_size (param $fd i32) (param $size i64) (result i32)
    (call $do (i64.const 46) (call $fd64 (local.get $fd)) (local.get $size) (i64.const 0) (i64.const 0)))
  (func $fd_sync (param $fd i32) (result i32)
    (call $do (i64.const 82) (call $fd64 (local.get $fd)) (i64.const 0) (i64.const 0) (i64.const 0)))
  (func $fd_datasync (param $fd i32) (result i32)
    (call $do (i64.const 83) (call $fd64 (local.get $fd)) (i64.const 0) (i64.const 0) (i64.const 0)))

  ;; ---- stat

  ;; The WASI file type of a Linux d_type (a mode's type is one, 12 bits up): 2 a character device,
  ;; 4 a directory, 6 a block device, 8 a regular file, 10 a symbolic link, 12 a socket.
  ;; A hexadecimal digit each, 0's the last one.
  (func $type_of (param $dt i32) (result i32)
    (i32.and (i32.const 15) (i32.wrap_i64 (i64.shr_u (i64.const 0x0006070401030200)
      (i64.shl (i64.extend_i32_u (i32.and (local.get $dt) (i32.const 15))) (i64.const 2))))))
  ;; Of the struct stat at $ST.
  (func $filetype (result i32)
    (call $type_of (i32.shr_u (i32.load $k offset=16400 (global.get $pa)) (i32.const 12))))

  (func $ns (param $at i32) (result i64)
    (i64.add (i64.mul (i64.load $k (local.get $at)) (i64.const 1000000000)) (i64.load $k offset=8 (local.get $at))))

  ;; The arm64 struct stat at $ST as a WASI filestat: 64 bytes, or preview 0's 56 (a u32 nlink at 20, the rest 8 bytes earlier).
  (func $filestat (param $out i32) (param $p0 i32) (result i32)
    (local $st i32) (local $nlink i32)
    (local.set $st (i32.add (global.get $pa) (i32.const 16384)))
    (local.set $nlink (i32.load $k offset=20 (local.get $st)))
    (i64.store $p align=1 (local.get $out) (i64.load $k (local.get $st)))
    (i64.store $p offset=8 align=1 (local.get $out) (i64.load $k offset=8 (local.get $st)))
    (i64.store $p offset=16 align=1 (local.get $out) (i64.extend_i32_u (call $filetype)))
    (if (local.get $p0)
      (then (i32.store $p offset=20 align=1 (local.get $out) (local.get $nlink)))
      (else
        (i64.store $p offset=24 align=1 (local.get $out) (i64.extend_i32_u (local.get $nlink)))
        ;; Never down from $out: an address with its offset does not wrap.
        (local.set $out (i32.add (local.get $out) (i32.const 8)))))
    (i64.store $p offset=24 align=1 (local.get $out) (i64.load $k offset=48 (local.get $st)))
    (i64.store $p offset=32 align=1 (local.get $out) (call $ns (i32.add (local.get $st) (i32.const 72))))
    (i64.store $p offset=40 align=1 (local.get $out) (call $ns (i32.add (local.get $st) (i32.const 88))))
    (i64.store $p offset=48 align=1 (local.get $out) (call $ns (i32.add (local.get $st) (i32.const 104))))
    (i32.const 0))

  ;; fstat() to $ST (AT_EMPTY_PATH, for which AT_FDCWD would be the cwd).
  (func $fstat (param $fd i32) (result i32)
    (if (i32.lt_s (local.get $fd) (i32.const 0))
      (then (call $drop) (return (i32.const 8))))
    (i32.store8 $k offset=20480 (global.get $pa) (i32.const 0))
    (call $in0 (i32.const 20480) (i32.const 1))
    (call $stat (call $fd64 (local.get $fd)) (call $at_va (i32.const 20480)) (i64.const 0x1000)))

  (func $fd_stat (param $fd i32) (param $out i32) (param $p0 i32) (result i32)
    (local $e i32)
    (if (call $bad (local.get $out) (select (i64.const 56) (i64.const 64) (local.get $p0))) (then (return (i32.const 21))))
    (if (local.tee $e (call $fstat (local.get $fd))) (then (return (local.get $e))))
    (call $filestat (local.get $out) (local.get $p0)))
  (func $fd_filestat_get (param $fd i32) (param $out i32) (result i32) (call $fd_stat (local.get $fd) (local.get $out) (i32.const 0)))
  (func $fd_filestat_get0 (param $fd i32) (param $out i32) (result i32) (call $fd_stat (local.get $fd) (local.get $out) (i32.const 1)))

  ;; AT_SYMLINK_NOFOLLOW unless lookupflags has symlink_follow.
  (func $nofollow (param $lookup i32) (result i64)
    (select (i64.const 0) (i64.const 0x100) (i32.and (local.get $lookup) (i32.const 1))))
  (func $path_stat (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $out i32) (param $p0 i32) (result i32)
    (local $e i32)
    (if (call $bad (local.get $out) (select (i64.const 56) (i64.const 64) (local.get $p0))) (then (return (i32.const 21))))
    (call $begin)
    (loop $more
      (if (local.tee $e (call $at (i32.const 0) (local.get $fd) (local.get $ptr) (local.get $n) (i32.const 0))) (then (return (local.get $e))))
      (local.set $e (call $stat (global.get $dir) (global.get $dirpath) (call $nofollow (local.get $lookup))))
      (br_if $more (call $again)))
    (if (local.get $e) (then (return (local.get $e))))
    (call $filestat (local.get $out) (local.get $p0)))
  (func $path_filestat_get (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $out i32) (result i32)
    (call $path_stat (local.get $fd) (local.get $lookup) (local.get $ptr) (local.get $n) (local.get $out) (i32.const 0)))
  (func $path_filestat_get0 (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $out i32) (result i32)
    (call $path_stat (local.get $fd) (local.get $lookup) (local.get $ptr) (local.get $n) (local.get $out) (i32.const 1)))

  (func $fd_fdstat_get (param $fd i32) (param $out i32) (result i32)
    (local $e i32) (local $r i64) (local $fl i32) (local $type i32) (local $rights i64) (local $flags i32)
    (if (call $bad (local.get $out) (i64.const 24)) (then (return (i32.const 21))))
    (local.set $rights (i64.const 0x3fffffff))
    (if (i32.and (i32.eq (local.get $fd) (global.get $preopen)) (i64.ne (global.get $prestat) (i64.const 0)))
      (then
        (i64.store $p align=1 (local.get $out) (global.get $prestat))
        (i64.store $p offset=8 align=1 (local.get $out) (global.get $prerights))
        (i64.store $p offset=16 align=1 (local.get $out) (local.get $rights))
        (return (i32.const 0))))
    ;; F_GETFL
    (call $first (i32.const 0) (i64.const 25) (call $fd64 (local.get $fd)) (i64.const 3) (i64.const 0) (i64.const 0))
    (if (local.tee $e (call $fstat (local.get $fd))) (then (return (local.get $e))))
    (local.set $r (call $result0))
    (local.set $type (call $filetype))
    (i64.store $p offset=16 align=1 (local.get $out) (local.get $rights))
    (if (i32.eq (local.get $type) (i32.const 6))
      (then
        ;; fd_read, fd_fdstat_set_flags, fd_write, fd_filestat_get, poll_fd_readwrite, sock_shutdown, sock_accept
        (local.set $rights (i64.const 0x3820004a))
        (i64.store $p offset=16 align=1 (local.get $out) (local.get $rights))
        (if (i32.eq (call $sotype (local.get $fd)) (i32.const 2)) (then (local.set $type (i32.const 5))))))
    ;; A terminal has no seek and tell, by which wasi-libc knows it: TCGETS, whose result nobody reads.
    (if (i32.eq (local.get $type) (i32.const 2))
      (then (if (i64.eqz (call $sys (i64.const 29) (call $fd64 (local.get $fd)) (i64.const 0x5401) (call $at_va (i32.const 16384)) (i64.const 0)))
        (then (local.set $rights (i64.const 0x3fffffdb))))))
    (i64.store $p offset=8 align=1 (local.get $out) (local.get $rights))
    ;; O_APPEND, O_DSYNC, O_NONBLOCK, O_SYNC
    (local.set $fl (i32.wrap_i64 (local.get $r)))
    (local.set $flags (i32.and (i32.shr_u (local.get $fl) (i32.const 10)) (i32.const 1)))
    (local.set $flags (i32.or (local.get $flags) (i32.and (i32.shr_u (local.get $fl) (i32.const 11)) (i32.const 2))))
    (local.set $flags (i32.or (local.get $flags) (i32.and (i32.shr_u (local.get $fl) (i32.const 9)) (i32.const 4))))
    (if (i32.eq (i32.and (local.get $fl) (i32.const 0x101000)) (i32.const 0x101000))
      (then (local.set $flags (i32.or (local.get $flags) (i32.const 16)))))
    (local.set $r (i64.or (i64.extend_i32_u (local.get $type)) (i64.shl (i64.extend_i32_u (local.get $flags)) (i64.const 16))))
    (i64.store $p align=1 (local.get $out) (local.get $r))
    (if (i32.eq (local.get $fd) (global.get $preopen))
      (then
        (global.set $prestat (local.get $r))
        (global.set $prerights (local.get $rights))))
    (i32.const 0))
  ;; O_APPEND, O_DSYNC, O_NONBLOCK, O_SYNC for fdflags.
  (func $oflags (param $fdflags i32) (result i32)
    (i32.or
      (i32.or
        (select (i32.const 0x400) (i32.const 0) (i32.and (local.get $fdflags) (i32.const 1)))
        (select (i32.const 0x1000) (i32.const 0) (i32.and (local.get $fdflags) (i32.const 2))))
      (i32.or
        (select (i32.const 0x800) (i32.const 0) (i32.and (local.get $fdflags) (i32.const 4)))
        (select (i32.const 0x101000) (i32.const 0) (i32.and (local.get $fdflags) (i32.const 24))))))
  ;; F_SETFL. Linux cannot change the sync flags after open: another state than the descriptor's is ENOTSUP.
  (func $fd_fdstat_set_flags (param $fd i32) (param $fdflags i32) (result i32)
    (local $r i64) (local $fl i32) (local $cur i32)
    (if (i32.gt_u (local.get $fdflags) (i32.const 31)) (then (return (i32.const 28))))
    ;; F_GETFL
    (local.set $r (call $sys (i64.const 25) (call $fd64 (local.get $fd)) (i64.const 3) (i64.const 0) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (local.set $cur (i32.wrap_i64 (local.get $r)))
    (local.set $fl (call $oflags (local.get $fdflags)))
    (if (i32.and (i32.xor (local.get $fl) (local.get $cur)) (i32.const 0x101000)) (then (return (i32.const 58))))
    (if (i32.eq (local.get $fd) (global.get $preopen)) (then (global.set $prestat (i64.const 0))))
    (call $do (i64.const 25) (call $fd64 (local.get $fd)) (i64.const 4)
      (i64.extend_i32_u (i32.or (i32.and (local.get $cur) (i32.const -3073)) (i32.and (local.get $fl) (i32.const 0xc00)))) (i64.const 0)))
  (func $fd_fdstat_set_rights (param $fd i32) (param $base i64) (param $inheriting i64) (result i32) (i32.const 0))

  ;; Two timespecs at $ST ($in1) for fstflags (1 atim, 2 atim now, 4 mtim, 8 mtim now): UTIME_NOW, UTIME_OMIT.
  (func $times1 (param $to i32) (param $t i64) (param $flags i32)
    (local.set $to (i32.add (global.get $pa) (local.get $to)))
    (i64.store $k (local.get $to) (i64.div_u (local.get $t) (i64.const 1000000000)))
    (i64.store $k offset=8 (local.get $to) (i64.rem_u (local.get $t) (i64.const 1000000000)))
    (if (i32.eqz (i32.and (local.get $flags) (i32.const 1))) (then (i64.store $k offset=8 (local.get $to) (i64.const 0x3ffffffe))))
    (if (i32.and (local.get $flags) (i32.const 2)) (then (i64.store $k offset=8 (local.get $to) (i64.const 0x3fffffff)))))
  (func $times (param $atim i64) (param $mtim i64) (param $flags i32)
    (call $times1 (i32.const 16384) (local.get $atim) (local.get $flags))
    (call $times1 (i32.const 16400) (local.get $mtim) (i32.shr_u (local.get $flags) (i32.const 2)))
    (call $in1 (i32.const 16384) (i32.const 32)))
  (func $fd_filestat_set_times (param $fd i32) (param $atim i64) (param $mtim i64) (param $flags i32) (result i32)
    (if (i32.lt_s (local.get $fd) (i32.const 0)) (then (return (i32.const 8))))
    (call $times (local.get $atim) (local.get $mtim) (local.get $flags))
    (call $do (i64.const 88) (call $fd64 (local.get $fd)) (i64.const 0) (call $at_va (i32.const 16384)) (i64.const 0)))
  (func $path_filestat_set_times (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $atim i64) (param $mtim i64) (param $flags i32) (result i32)
    (local $e i32)
    (call $begin)
    (loop $more
      (if (local.tee $e (call $at (i32.const 0) (local.get $fd) (local.get $ptr) (local.get $n) (i32.const 0))) (then (return (local.get $e))))
      (call $times (local.get $atim) (local.get $mtim) (local.get $flags))
      (local.set $e (call $do (i64.const 88) (global.get $dir) (global.get $dirpath) (call $at_va (i32.const 16384)) (call $nofollow (local.get $lookup))))
      (br_if $more (call $again)))
    (local.get $e))

  ;; ---- directories and names

  (func $path_open (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $oflags i32)
      (param $rights i64) (param $inheriting i64) (param $fdflags i32) (param $out i32) (result i32)
    (local $fl i32) (local $e i32) (local $r i64)
    (if (call $bad (local.get $out) (i64.const 4)) (then (return (i32.const 21))))
    (if (i32.and (local.get $oflags) (i32.const 2))
      (then (local.set $fl (i32.const 0x4000))) ;; O_DIRECTORY, arm64's
      (else (if (i64.ne (i64.and (local.get $rights) (i64.const 64)) (i64.const 0))
        ;; O_RDWR : O_WRONLY
        (then (local.set $fl (select (i32.const 2) (i32.const 1) (i64.ne (i64.and (local.get $rights) (i64.const 2)) (i64.const 0))))))))
    ;; O_CREAT, O_EXCL, O_TRUNC
    (if (i32.and (local.get $oflags) (i32.const 1)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x40)))))
    (if (i32.and (local.get $oflags) (i32.const 4)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x80)))))
    (if (i32.and (local.get $oflags) (i32.const 8)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x200)))))
    (local.set $fl (i32.or (local.get $fl) (call $oflags (local.get $fdflags))))
    ;; O_NOFOLLOW, arm64's
    (if (i32.eqz (i32.and (local.get $lookup) (i32.const 1))) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x8000)))))
    (call $begin)
    (loop $more
      (if (local.tee $e (call $at (i32.const 0) (local.get $fd) (local.get $ptr) (local.get $n) (i32.and (local.get $oflags) (i32.const 1)))) (then (return (local.get $e))))
      ;; openat(), mode 0666
      (local.set $r (call $sys (i64.const 56) (global.get $dir) (global.get $dirpath) (i64.extend_i32_u (local.get $fl)) (i64.const 0x1b6)))
      (br_if $more (call $again)))
    ;; Linux opens no socket by a name.
    (call $new_fd (local.get $r) (local.get $out) (i32.const 3)))

  ;; mkdirat() with 0777 ($nr 34), unlinkat() with AT_REMOVEDIR or 0 (35).
  (func $name (param $nr i64) (param $fd i32) (param $ptr i32) (param $n i32) (param $arg i64) (param $creating i32) (result i32)
    (local $e i32)
    (call $begin)
    (loop $more
      (if (local.tee $e (call $at (i32.const 0) (local.get $fd) (local.get $ptr) (local.get $n) (local.get $creating))) (then (return (local.get $e))))
      (local.set $e (call $do (local.get $nr) (global.get $dir) (global.get $dirpath) (local.get $arg) (i64.const 0)))
      (br_if $more (call $again)))
    (local.get $e))
  (func $path_create_directory (param $fd i32) (param $ptr i32) (param $n i32) (result i32)
    (call $name (i64.const 34) (local.get $fd) (local.get $ptr) (local.get $n) (i64.const 0x1ff) (i32.const 1)))
  (func $path_remove_directory (param $fd i32) (param $ptr i32) (param $n i32) (result i32)
    (call $name (i64.const 35) (local.get $fd) (local.get $ptr) (local.get $n) (i64.const 0x200) (i32.const 0)))
  (func $path_unlink_file (param $fd i32) (param $ptr i32) (param $n i32) (result i32)
    (call $name (i64.const 35) (local.get $fd) (local.get $ptr) (local.get $n) (i64.const 0) (i32.const 0)))

  ;; renameat() ($nr 38), linkat() (37).
  (func $names (param $nr i64) (param $fd i32) (param $ptr i32) (param $n i32) (param $fd2 i32) (param $ptr2 i32) (param $n2 i32) (param $flags i64) (result i32)
    (local $e i32) (local $dir i64) (local $path i64) (local $named i32)
    (call $begin)
    (loop $more
      (if (local.tee $e (call $at (i32.const 0) (local.get $fd) (local.get $ptr) (local.get $n) (i32.const 0))) (then (return (local.get $e))))
      (local.set $dir (global.get $dir))
      (local.set $path (global.get $dirpath))
      (local.set $named (global.get $named))
      (if (local.tee $e (call $at (i32.const 8192) (local.get $fd2) (local.get $ptr2) (local.get $n2) (i32.const 1)))
        (then (call $drop) (return (local.get $e))))
      ;; Only one could be guessed: $resolve set $tries.
      (br_if $more (global.get $missed))
      ;; $resolve made calls since the first one was named.
      (call $in0 (i32.const 0) (local.get $named))
      (local.set $e (call $errno (call $sys5 (local.get $nr) (local.get $dir) (local.get $path) (global.get $dir) (global.get $dirpath) (local.get $flags))))
      (br_if $more (call $again)))
    (local.get $e))
  (func $path_rename (param $fd i32) (param $ptr i32) (param $n i32) (param $fd2 i32) (param $ptr2 i32) (param $n2 i32) (result i32)
    (call $names (i64.const 38) (local.get $fd) (local.get $ptr) (local.get $n) (local.get $fd2) (local.get $ptr2) (local.get $n2) (i64.const 0)))
  (func $path_link (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $fd2 i32) (param $ptr2 i32) (param $n2 i32) (result i32)
    (call $names (i64.const 37) (local.get $fd) (local.get $ptr) (local.get $n) (local.get $fd2) (local.get $ptr2) (local.get $n2)
      ;; AT_SYMLINK_FOLLOW
      (select (i64.const 0x400) (i64.const 0) (i32.and (local.get $lookup) (i32.const 1)))))
  ;; The target is only text.
  (func $path_symlink (param $ptr i32) (param $n i32) (param $fd i32) (param $ptr2 i32) (param $n2 i32) (result i32)
    (local $e i32)
    (if (local.tee $e (call $path (i32.const 0) (local.get $ptr) (local.get $n))) (then (return (local.get $e))))
    (call $begin)
    (global.set $probes (i32.const 0))
    (loop $more
      (if (local.tee $e (call $at (i32.const 8192) (local.get $fd) (local.get $ptr2) (local.get $n2) (i32.const 1))) (then (return (local.get $e))))
      (call $in0 (i32.const 0) (i32.add (local.get $n) (i32.const 2)))
      (local.set $e (call $do (i64.const 36) (call $at_va (i32.const 1)) (global.get $dir) (global.get $dirpath) (i64.const 0)))
      (br_if $more (call $again)))
    (local.get $e))
  (func $path_readlink (param $fd i32) (param $ptr i32) (param $n i32) (param $buf i32) (param $size i32) (param $used i32) (result i32)
    (local $e i32) (local $r i64)
    (if (i32.or (call $bad (local.get $buf) (i64.extend_i32_u (local.get $size))) (call $bad (local.get $used) (i64.const 4))) (then (return (i32.const 21))))
    (call $begin)
    (loop $more
      (if (local.tee $e (call $at (i32.const 0) (local.get $fd) (local.get $ptr) (local.get $n) (i32.const 0))) (then (return (local.get $e))))
      (call $out0 (i32.const 20480) (call $upto (i32.const 4096)))
      (local.set $r (call $sys (i64.const 78) (global.get $dir) (global.get $dirpath) (call $at_va (i32.const 20480)) (i64.const 4096)))
      (br_if $more (call $again)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (if (i64.gt_u (local.get $r) (i64.const 4096)) (then (unreachable)))
    (if (i64.lt_u (i64.extend_i32_u (local.get $size)) (local.get $r)) (then (local.set $r (i64.extend_i32_u (local.get $size)))))
    (memory.copy $p $k (local.get $buf) (i32.add (global.get $pa) (i32.const 20480)) (i32.wrap_i64 (local.get $r)))
    (i32.store $p align=1 (local.get $used) (i32.wrap_i64 (local.get $r)))
    (i32.const 0))

  ;; getdents64() from $cookie on, as WASI dirents (u64 next, u64 ino, u32 name length, u8 type, 3 bytes
  ;; of padding, the name), the last one cut where the buffer ends.
  (func $fd_readdir (param $fd i32) (param $buf i32) (param $size i32) (param $cookie i64) (param $used i32) (result i32)
    (local $r i64) (local $want i32) (local $at i32) (local $end i32) (local $to i32) (local $left i32) (local $reclen i32) (local $n i32) (local $take i32)
    (if (i32.or (call $bad (local.get $buf) (i64.extend_i32_u (local.get $size))) (call $bad (local.get $used) (i64.const 4))) (then (return (i32.const 21))))
    ;; lseek(), with the first getdents64() if there is one.
    (if (local.get $size)
      (then (call $first (i32.const 0) (i64.const 62) (call $fd64 (local.get $fd)) (local.get $cookie) (i64.const 0) (i64.const 0)))
      (else
        (local.set $r (call $sys (i64.const 62) (call $fd64 (local.get $fd)) (local.get $cookie) (i64.const 0) (i64.const 0)))
        (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))))
    (local.set $to (local.get $buf))
    (local.set $left (local.get $size))
    ;; About as much as fits; at least two of the longest entries, at most 32 KiB.
    (local.set $want (select (local.get $size) (i32.const 32768) (i32.lt_u (local.get $size) (i32.const 32768))))
    (if (i32.lt_u (local.get $want) (i32.const 1024)) (then (local.set $want (i32.const 1024))))
    (block $full
      (loop $more
        (br_if $full (i32.eqz (local.get $left)))
        (call $out0 (i32.const 0) (call $upto (local.get $want)))
        (local.set $r (call $sys (i64.const 61) (call $fd64 (local.get $fd)) (global.get $va) (i64.extend_i32_u (local.get $want)) (i64.const 0)))
        (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
        (br_if $full (i64.eqz (local.get $r)))
        (if (i64.gt_u (local.get $r) (i64.extend_i32_u (local.get $want))) (then (unreachable)))
        (local.set $at (global.get $pa))
        (local.set $end (i32.add (global.get $pa) (i32.wrap_i64 (local.get $r))))
        ;; struct linux_dirent64: u64 ino, s64 off, u16 reclen, u8 type, the name with its NUL.
        (loop $entry
          (local.set $reclen (i32.load16_u $k offset=16 (local.get $at)))
          (if (i32.or (i32.lt_u (local.get $reclen) (i32.const 24)) (i32.gt_u (local.get $reclen) (i32.sub (local.get $end) (local.get $at)))) (then (unreachable)))
          (local.set $n (i32.const 0))
          (block $nul
            (loop $next
              (br_if $nul (i32.ge_u (local.get $n) (i32.sub (local.get $reclen) (i32.const 19))))
              (br_if $nul (i32.eqz (i32.load8_u $k offset=19 (i32.add (local.get $at) (local.get $n)))))
              (local.set $n (i32.add (local.get $n) (i32.const 1)))
              (br $next)))
          ;; The entry's head, made behind what getdents64() was given.
          (i64.store $k offset=36864 (global.get $pa) (i64.load $k offset=8 (local.get $at)))
          (i64.store $k offset=36872 (global.get $pa) (i64.load $k (local.get $at)))
          (i64.store $k offset=36880 (global.get $pa) (i64.or (i64.extend_i32_u (local.get $n))
            (i64.shl (i64.extend_i32_u (call $type_of (i32.load8_u $k offset=18 (local.get $at)))) (i64.const 32))))
          (local.set $take (select (local.get $left) (i32.const 24) (i32.lt_u (local.get $left) (i32.const 24))))
          (memory.copy $p $k (local.get $to) (i32.add (global.get $pa) (i32.const 36864)) (local.get $take))
          (local.set $to (i32.add (local.get $to) (local.get $take)))
          (local.set $left (i32.sub (local.get $left) (local.get $take)))
          (local.set $take (select (local.get $left) (local.get $n) (i32.lt_u (local.get $left) (local.get $n))))
          (memory.copy $p $k (local.get $to) (i32.add (local.get $at) (i32.const 19)) (local.get $take))
          (local.set $to (i32.add (local.get $to) (local.get $take)))
          (local.set $left (i32.sub (local.get $left) (local.get $take)))
          (br_if $full (i32.eqz (local.get $left)))
          (local.set $at (i32.add (local.get $at) (local.get $reclen)))
          (br_if $entry (i32.lt_u (local.get $at) (local.get $end))))
        (br $more)))
    (i32.store $p align=1 (local.get $used) (i32.sub (local.get $size) (local.get $left)))
    (i32.const 0))

  ;; ---- clocks, waiting, random

  ;; WASI's clock ids 0 to 3 are Linux's; 2 and 3 are CPU time, which the program uses here and, for its
  ;; system calls, in its task. The others are the clocksource and an offset, unless somebody adjusts them,
  ;; or changes them right now: -1, as for 2 and 3. struct kw_prog_clock: u32 seq, valid, s64 mono, real.
  (func $clock_now (param $id i32) (result i64)
    (local $seq i32) (local $t i64)
    (if (i32.or (i32.eqz (global.get $clock)) (i32.ge_u (local.get $id) (i32.const 2))) (then (return (i64.const -1))))
    (local.set $seq (i32.atomic.load $k (global.get $clock)))
    (if (i32.or (i32.and (local.get $seq) (i32.const 1)) (i32.eqz (i32.atomic.load $k offset=4 (global.get $clock)))) (then (return (i64.const -1))))
    (local.set $t (i64.add (i64.trunc_f64_s (call $cycles))
      (i64.atomic.load $k offset=8 (i32.add (global.get $clock) (i32.shl (i32.eqz (local.get $id)) (i32.const 3))))))
    (select (local.get $t) (i64.const -1) (i32.eq (i32.atomic.load $k (global.get $clock)) (local.get $seq))))
  ;; $now: clock_gettime() (113) to 0 in the window, or without it. 0 or an errno.
  (global $now (mut i64) (i64.const 0))
  (func $gettime (param $id i32) (result i32)
    (local $e i32)
    (global.set $now (call $clock_now (local.get $id)))
    (if (i64.ne (global.get $now) (i64.const -1)) (then (return (i32.const 0))))
    (call $out0 (i32.const 0) (i32.const 16))
    (if (local.tee $e (call $do (i64.const 113) (i64.extend_i32_u (local.get $id)) (global.get $va) (i64.const 0) (i64.const 0))) (then (return (local.get $e))))
    (global.set $now (call $ns (global.get $pa)))
    (if (i32.ge_u (local.get $id) (i32.const 2)) (then (global.set $now (i64.trunc_f64_u (call $cpu (f64.convert_i64_u (global.get $now)))))))
    (i32.const 0))
  ;; Outside the gate but for the call.
  (func $clock_time_get (param $id i32) (param $precision i64) (param $out i32) (result i32)
    (local $t i64) (local $e i32)
    (if (i32.gt_u (local.get $id) (i32.const 3)) (then (return (i32.const 28))))
    (if (call $bad (local.get $out) (i64.const 8)) (then (return (i32.const 21))))
    (local.set $t (call $clock_now (local.get $id)))
    (if (i64.eq (local.get $t) (i64.const -1))
      (then
        (if (local.tee $e (call $gated_gettime (local.get $id))) (then (return (local.get $e))))
        (local.set $t (global.get $now))))
    (i64.store $p align=1 (local.get $out) (local.get $t))
    (i32.const 0))
  ;; clock_getres()
  (func $clock_res_get (param $id i32) (param $out i32) (result i32)
    (local $e i32)
    (if (i32.gt_u (local.get $id) (i32.const 3)) (then (return (i32.const 28))))
    (if (call $bad (local.get $out) (i64.const 8)) (then (return (i32.const 21))))
    (call $out0 (i32.const 0) (i32.const 16))
    (if (local.tee $e (call $do (i64.const 114) (i64.extend_i32_u (local.get $id)) (global.get $va) (i64.const 0) (i64.const 0))) (then (return (local.get $e))))
    (i64.store $p align=1 (local.get $out) (call $ns (global.get $pa)))
    (i32.const 0))

  (func $event (param $out i32) (param $sub i32) (param $error i32) (param $type i32) (param $flags i32)
    (local $userdata i64)
    (local.set $userdata (i64.load $p align=1 (local.get $sub)))
    (i64.store $p align=1 (local.get $out) (local.get $userdata))
    (i64.store $p offset=8 align=1 (local.get $out) (i64.or (i64.extend_i32_u (local.get $error)) (i64.shl (i64.extend_i32_u (local.get $type)) (i64.const 16))))
    (i64.store $p offset=16 align=1 (local.get $out) (i64.const 0))
    (i64.store $p offset=24 align=1 (local.get $out) (i64.extend_i32_u (local.get $flags))))
  ;; A clock subscription's timeout from now (ns), or -1 for a clock WASI does not define. $c: its clock id's address.
  (func $timeout (param $c i32) (result i64)
    (local $t i64) (local $now i64) (local $id i32)
    (local.set $id (i32.load $p align=1 (local.get $c)))
    (if (i32.gt_u (local.get $id) (i32.const 3)) (then (return (i64.const -1))))
    (local.set $t (i64.load $p offset=8 align=1 (local.get $c)))
    ;; An absolute time.
    (if (i32.and (i32.load16_u $p offset=24 align=1 (local.get $c)) (i32.const 1))
      (then
        (if (call $gettime (local.get $id)) (then (return (i64.const -1))))
        (local.set $now (global.get $now))
        (local.set $t (select (i64.sub (local.get $t) (local.get $now)) (i64.const 0) (i64.gt_u (local.get $t) (local.get $now))))))
    ;; Beyond 200 years is for ever; -1 is taken.
    (select (local.get $t) (i64.const 0x5fffffffffffffff) (i64.lt_u (local.get $t) (i64.const 0x5fffffffffffffff))))
  ;; Subscriptions of $size bytes, the clock's fields at $c: preview 0 has a u64 identifier before them.
  ;; ppoll(), whose timespec is at 0 in the window and its pollfds from 16 on; the clocks' timeouts, 8
  ;; bytes each too, are from 32784 (16 + 4096 x 8) down.
  (func $wait (param $in i32) (param $out i32) (param $n i32) (param $nevents i32) (param $size i32) (param $c i32) (result i32)
    (local $i i32) (local $sub i32) (local $tag i32) (local $t i64) (local $min i64) (local $nfds i32) (local $ev i32) (local $r i64) (local $re i32) (local $fd i32) (local $error i32) (local $clocks i32)
    (if (i32.or (i32.eqz (local.get $n)) (i32.gt_u (local.get $n) (i32.const 4096))) (then (return (i32.const 28))))
    (if (i32.or (i32.or (call $bad (local.get $in) (i64.extend_i32_u (i32.mul (local.get $n) (local.get $size))))
        (call $bad (local.get $out) (i64.extend_i32_u (i32.mul (local.get $n) (i32.const 32)))))
        (call $bad (local.get $nevents) (i64.const 4)))
      (then (return (i32.const 21))))
    (local.set $min (i64.const -1))
    (local.set $clocks (i32.add (global.get $pa) (i32.const 32784)))
    (loop $next
      (local.set $sub (i32.add (local.get $in) (i32.mul (local.get $i) (local.get $size))))
      (local.set $tag (i32.load8_u $p offset=8 (local.get $sub)))
      (if (i32.eqz (local.get $tag))
        (then
          (local.set $t (call $timeout (i32.add (local.get $sub) (local.get $c))))
          (if (i64.eq (local.get $t) (i64.const -1))
            ;; An unknown clock: its event now, nothing waited for.
            (then
              (call $event (i32.add (local.get $out) (i32.shl (local.get $ev) (i32.const 5))) (local.get $sub) (i32.const 28) (i32.const 0) (i32.const 0))
              (local.set $ev (i32.add (local.get $ev) (i32.const 1)))))
          (local.set $clocks (i32.sub (local.get $clocks) (i32.const 8)))
          (i64.store $k (local.get $clocks) (local.get $t))
          (if (i64.lt_u (local.get $t) (local.get $min)) (then (local.set $min (local.get $t)))))
        (else
          ;; POLLIN, POLLOUT
          (i64.store $k offset=16 (i32.add (global.get $pa) (i32.shl (local.get $nfds) (i32.const 3)))
            (i64.or (i64.load32_u $p offset=16 align=1 (local.get $sub))
              (select (i64.const 0x100000000) (i64.const 0x400000000) (i32.eq (local.get $tag) (i32.const 1)))))
          (local.set $nfds (i32.add (local.get $nfds) (i32.const 1)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $next (i32.lt_u (local.get $i) (local.get $n))))
    (if (local.get $ev) (then (i32.store $p align=1 (local.get $nevents) (local.get $ev)) (return (i32.const 0))))
    (i64.store $k (global.get $pa) (i64.div_u (local.get $min) (i64.const 1000000000)))
    (i64.store $k offset=8 (global.get $pa) (i64.rem_u (local.get $min) (i64.const 1000000000)))
    (call $in0 (i32.const 0) (i32.add (i32.const 16) (i32.shl (local.get $nfds) (i32.const 3))))
    (call $out0 (i32.const 16) (i32.shl (local.get $nfds) (i32.const 3)))
    (local.set $r (call $sys (i64.const 73) (call $at_va (i32.const 16)) (i64.extend_i32_u (local.get $nfds))
      (select (i64.const 0) (global.get $va) (i64.eq (local.get $min) (i64.const -1))) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    ;; The descriptors' events, else the clocks' that ended first.
    (local.set $i (i32.const 0))
    (if (i64.ne (local.get $r) (i64.const 0))
      (then
        (loop $next
          (local.set $sub (i32.add (local.get $in) (i32.mul (local.get $i) (local.get $size))))
          (local.set $tag (i32.load8_u $p offset=8 (local.get $sub)))
          (if (local.get $tag)
            (then
              (local.set $re (i32.load16_u $k offset=22 (i32.add (global.get $pa) (i32.shl (local.get $fd) (i32.const 3)))))
              (local.set $fd (i32.add (local.get $fd) (i32.const 1)))
              (if (local.get $re)
                (then
                  ;; POLLERR: EIO, POLLNVAL: EBADF, POLLHUP: hangup
                  (local.set $error (select (i32.const 29) (select (i32.const 8) (i32.const 0) (i32.and (local.get $re) (i32.const 0x20))) (i32.and (local.get $re) (i32.const 8))))
                  (call $event (i32.add (local.get $out) (i32.shl (local.get $ev) (i32.const 5))) (local.get $sub) (local.get $error) (local.get $tag)
                    (select (i32.const 0) (i32.and (i32.shr_u (local.get $re) (i32.const 4)) (i32.const 1)) (local.get $error)))
                  (local.set $ev (i32.add (local.get $ev) (i32.const 1)))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $next (i32.lt_u (local.get $i) (local.get $n)))))
      (else
        (local.set $clocks (i32.add (global.get $pa) (i32.const 32784)))
        (loop $next
          (local.set $sub (i32.add (local.get $in) (i32.mul (local.get $i) (local.get $size))))
          (if (i32.eqz (i32.load8_u $p offset=8 (local.get $sub)))
            (then
              (local.set $clocks (i32.sub (local.get $clocks) (i32.const 8)))
              (if (i64.le_u (i64.load $k (local.get $clocks)) (local.get $min))
                (then
                  (call $event (i32.add (local.get $out) (i32.shl (local.get $ev) (i32.const 5))) (local.get $sub) (i32.const 0) (i32.const 0) (i32.const 0))
                  (local.set $ev (i32.add (local.get $ev) (i32.const 1)))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br_if $next (i32.lt_u (local.get $i) (local.get $n))))))
    (i32.store $p align=1 (local.get $nevents) (local.get $ev))
    (i32.const 0))
  (func $poll_oneoff (param $in i32) (param $out i32) (param $n i32) (param $nevents i32) (result i32)
    (call $wait (local.get $in) (local.get $out) (local.get $n) (local.get $nevents) (i32.const 48) (i32.const 16)))
  (func $poll_oneoff0 (param $in i32) (param $out i32) (param $n i32) (param $nevents i32) (result i32)
    (call $wait (local.get $in) (local.get $out) (local.get $n) (local.get $nevents) (i32.const 56) (i32.const 24)))

  (func $random_get (param $buf i32) (param $n i32) (result i32)
    (local $r i64) (local $take i32)
    (if (call $bad (local.get $buf) (i64.extend_i32_u (local.get $n))) (then (return (i32.const 21))))
    (block $done
      (loop $more
        (br_if $done (i32.eqz (local.get $n)))
        (local.set $take (select (local.get $n) (global.get $len) (i32.lt_u (local.get $n) (global.get $len))))
        (call $out0 (i32.const 0) (call $upto (local.get $take)))
        (local.set $r (call $sys (i64.const 278) (global.get $va) (i64.extend_i32_u (local.get $take)) (i64.const 0) (i64.const 0)))
        (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
        (if (i64.gt_u (local.get $r) (i64.extend_i32_u (local.get $take))) (then (unreachable)))
        (memory.copy $p $k (local.get $buf) (global.get $pa) (i32.wrap_i64 (local.get $r)))
        (local.set $buf (i32.add (local.get $buf) (i32.wrap_i64 (local.get $r))))
        (local.set $n (i32.sub (local.get $n) (i32.wrap_i64 (local.get $r))))
        (br $more)))
    (i32.const 0))

  ;; exit_group(): $hop posts it and comes back at once, and the trap unwinds the program.
  (func $proc_exit (param $code i32)
    (drop (call $sys (i64.const 94) (i64.extend_i32_u (local.get $code)) (i64.const 0) (i64.const 0) (i64.const 0)))
    (unreachable))
  (func $proc_raise (param $signal i32) (result i32) (i32.const 52))
  (func $sched_yield (result i32)
    (call $do (i64.const 124) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))

  ;; ---- sockets

  ;; accept4(); fdflags has only nonblock.
  (func $sock_accept (param $fd i32) (param $fdflags i32) (param $out i32) (result i32)
    (if (i32.and (local.get $fdflags) (i32.const -5)) (then (return (i32.const 28))))
    (if (call $bad (local.get $out) (i64.const 4)) (then (return (i32.const 21))))
    (call $new_fd (call $sys (i64.const 242) (call $fd64 (local.get $fd)) (i64.const 0) (i64.const 0) (i64.extend_i32_u (call $oflags (local.get $fdflags)))) (local.get $out) (i32.const 2)))
  ;; recvmsg(), whose msghdr (56 bytes) and iovec are at 0 and 64 in the window and the data from 4096
  ;; on. riflags 1 peek, 2 waitall (MSG_PEEK 2, MSG_WAITALL 0x100); roflags 1 truncated (MSG_TRUNC 0x20).
  ;; Only a waitall takes more than one call.
  (func $sock_recv (param $fd i32) (param $iov i32) (param $n i32) (param $riflags i32) (param $out i32) (param $roflags i32) (result i32)
    (local $e i32) (local $all i64) (local $done i64) (local $take i32) (local $r i64) (local $ro i32)
    (if (i32.gt_u (local.get $riflags) (i32.const 3)) (then (return (i32.const 28))))
    (if (i32.or (call $bad (local.get $out) (i64.const 4)) (call $bad (local.get $roflags) (i64.const 2))) (then (return (i32.const 21))))
    (if (local.tee $e (call $iovs (local.get $iov) (local.get $n))) (then (return (local.get $e))))
    (local.set $all (global.get $total))
    (block $end
      (loop $more
        (local.set $take (call $part (local.get $all) (local.get $done) (i32.const 4096)))
        (memory.fill $k (global.get $pa) (i32.const 0) (i32.const 80))
        (i64.store $k offset=16 (global.get $pa) (call $at_va (i32.const 64)))
        (i64.store $k offset=24 (global.get $pa) (i64.const 1))
        (i64.store $k offset=64 (global.get $pa) (call $at_va (i32.const 4096)))
        (i64.store $k offset=72 (global.get $pa) (i64.extend_i32_u (local.get $take)))
        (call $in0 (i32.const 0) (i32.const 80))
        (call $out0 (i32.const 0) (i32.const 56))
        (call $out1 (i32.const 4096) (call $upto (local.get $take)))
        (local.set $r (call $sys (i64.const 212) (call $fd64 (local.get $fd)) (global.get $va)
          (i64.extend_i32_u (i32.or (i32.shl (i32.and (local.get $riflags) (i32.const 1)) (i32.const 1)) (i32.shl (i32.and (local.get $riflags) (i32.const 2)) (i32.const 7))))
          (i64.const 0)))
        (if (i64.lt_s (local.get $r) (i64.const 0))
          (then
            (br_if $end (i64.ne (local.get $done) (i64.const 0)))
            (return (call $errno (local.get $r)))))
        (if (i64.gt_u (local.get $r) (i64.extend_i32_u (local.get $take))) (then (unreachable)))
        (if (i32.and (i32.load $k offset=48 (global.get $pa)) (i32.const 0x20)) (then (local.set $ro (i32.const 1))))
        (call $spread (local.get $iov) (local.get $n) (local.get $done) (i32.const 4096) (i32.wrap_i64 (local.get $r)) (i32.const 0))
        (local.set $done (i64.add (local.get $done) (local.get $r)))
        (br_if $end (i32.or (i64.eqz (local.get $r)) (i64.ge_u (local.get $done) (local.get $all))))
        (br_if $more (i32.eq (local.get $riflags) (i32.const 2)))))
    (i32.store $p align=1 (local.get $out) (i32.wrap_i64 (local.get $done)))
    (i32.store16 $p align=1 (local.get $roflags) (local.get $ro))
    (i32.const 0))
  (func $sock_send (param $fd i32) (param $iov i32) (param $n i32) (param $siflags i32) (param $out i32) (result i32)
    (call $wr (i64.const 206) (local.get $fd) (local.get $iov) (local.get $n) (i64.const 0) (local.get $out)))
  ;; sdflags 1 rd, 2 wr, 3 both: SHUT_RD 0, SHUT_WR 1, SHUT_RDWR 2.
  (func $sock_shutdown (param $fd i32) (param $how i32) (result i32)
    (if (i32.gt_u (i32.sub (local.get $how) (i32.const 1)) (i32.const 2)) (then (return (i32.const 28))))
    (call $do (i64.const 210) (call $fd64 (local.get $fd)) (i64.extend_i32_u (i32.sub (local.get $how) (i32.const 1))) (i64.const 0) (i64.const 0)))

  ;; What the program calls: the functions above, those that use $k inside the gate.
  ;;@gated@

  ;; In the order of the trampoline's table (prog-shim.build.mjs).
  (elem (table $t) (i32.const 0) func @ELEM@)
)
