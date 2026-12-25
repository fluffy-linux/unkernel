;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; The trusted module between a program run by kwprog and the kernel
;; (prog.ts; kernel: arch/wasm/kernel/kwprog.c). It is the only one that has
;; both memories: it implements the WASI preview 1 functions below with
;; arm64 system calls, whose buffers it copies through the window, pages that
;; are contiguous in the kernel's memory (at $pa) and mapped in the process
;; (at $va). It must never touch kernel memory outside [$pa, $pa + $len) and
;; the arguments, whatever the program passes: every length that comes from
;; the program is cut to the window first. A pointer outside the program's
;; own memory traps, which ends the program (WASI would answer EFAULT).
;;
;; Every call into the kernel goes through $sys or $poll:
;;  - $room first: the kernel must not run out of the engine's stack, which it
;;    shares with the program. Its frames are as large as what the kernel may
;;    need, so a program too deep overflows there, outside the kernel.
;;  - $in_kernel tells the host whether a trap was the program's or the kernel's.
;;  - catch_all: the host ends a stack by throwing from the import it is
;;    suspended in, which a program's own catch_all could stop; a trap cannot
;;    be caught.
(module
  (import "kernel" "memory" (memory $k 1))
  (import "prog" "memory" (memory $p 0))
  (import "kernel" "kw_prog_syscall" (func $kw_prog_syscall (param i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (import "kernel" "kw_prog_poll" (func $kw_prog_poll))
  (import "prog" "_start" (func $start))
  (import "tramp" "table" (table $t 18 funcref))
  (import "window" "pa" (global $pa i32))
  (import "window" "va" (global $va i64))
  (import "window" "len" (global $len i32))
  (import "args" "pa" (global $args i32))
  (import "args" "argc" (global $argc i32))
  (import "args" "argv_len" (global $argv_len i32))
  (import "args" "envc" (global $envc i32))
  (import "args" "env_len" (global $env_len i32))
  ;; [0, 256): a Linux errno's WASI one (prog.ts fills it).
  (memory $own (export "own") 1 1)
  (global $in_kernel (export "in_kernel") (mut i32) (i32.const 0))
  ;; Always 0, which the engine cannot know.
  (global $never (export "never") (mut i32) (i32.const 0))

  ;;@room@

  (func $sys (param $nr i64) (param $a0 i64) (param $a1 i64) (param $a2 i64) (param $a3 i64) (result i64)
    (local $r i64)
    (call $room (i32.const @DEPTH@))
    (global.set $in_kernel (i32.const 1))
    (try
      (do (local.set $r (call $kw_prog_syscall (local.get $nr) (local.get $a0) (local.get $a1) (local.get $a2) (local.get $a3) (i64.const 0) (i64.const 0))))
      (catch_all (unreachable)))
    (global.set $in_kernel (i32.const 0))
    (local.get $r))

  (func $poll
    (call $room (i32.const @DEPTH@))
    (global.set $in_kernel (i32.const 1))
    (try (do (call $kw_prog_poll)) (catch_all (unreachable)))
    (global.set $in_kernel (i32.const 0)))

  ;; A system call's result as a WASI errno.
  (func $errno (param $r i64) (result i32)
    (if (result i32) (i64.ge_s (local.get $r) (i64.const 0))
      (then (i32.const 0))
      (else (i32.load8_u $own (i32.and (i32.wrap_i64 (i64.sub (i64.const 0) (local.get $r))) (i32.const 255))))))

  ;; The path to the start of the window, with its NUL. 0, or ENAMETOOLONG.
  (func $path (param $ptr i32) (param $n i32) (result i32)
    (if (i32.ge_u (local.get $n) (i32.const 4096)) (then (return (i32.const 37))))
    (memory.copy $k $p (global.get $pa) (local.get $ptr) (local.get $n))
    (i32.store8 $k (i32.add (global.get $pa) (local.get $n)) (i32.const 0))
    (i32.const 0))

  ;; Copy $len bytes of strings to $buf and the address of each of $n to $ptrs.
  (func $strings (param $ptrs i32) (param $buf i32) (param $src i32) (param $n i32) (param $slen i32)
    (local $end i32)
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
        (br $next))))

  (func $args_sizes_get (param $n i32) (param $size i32) (result i32)
    (i32.store $p (local.get $n) (global.get $argc))
    (i32.store $p (local.get $size) (global.get $argv_len))
    (i32.const 0))
  (func $args_get (param $ptrs i32) (param $buf i32) (result i32)
    (call $strings (local.get $ptrs) (local.get $buf) (global.get $args) (global.get $argc) (global.get $argv_len))
    (i32.const 0))
  (func $environ_sizes_get (param $n i32) (param $size i32) (result i32)
    (i32.store $p (local.get $n) (global.get $envc))
    (i32.store $p (local.get $size) (global.get $env_len))
    (i32.const 0))
  (func $environ_get (param $ptrs i32) (param $buf i32) (result i32)
    (call $strings (local.get $ptrs) (local.get $buf) (i32.add (global.get $args) (global.get $argv_len)) (global.get $envc) (global.get $env_len))
    (i32.const 0))

  ;; One preopened directory, descriptor 3: "/" (the carrier opens it).
  (func $fd_prestat_get (param $fd i32) (param $out i32) (result i32)
    (if (i32.ne (local.get $fd) (i32.const 3)) (then (return (i32.const 8))))
    (i64.store $p align=4 (local.get $out) (i64.const 0x100000000))
    (i32.const 0))
  (func $fd_prestat_dir_name (param $fd i32) (param $ptr i32) (param $n i32) (result i32)
    (if (i32.ne (local.get $fd) (i32.const 3)) (then (return (i32.const 8))))
    (if (i32.eqz (local.get $n)) (then (return (i32.const 37))))
    (i32.store8 $p (local.get $ptr) (i32.const 47))
    (i32.const 0))

  (func $fd_close (param $fd i32) (result i32)
    (call $errno (call $sys (i64.const 57) (i64.extend_i32_s (local.get $fd)) (i64.const 0) (i64.const 0) (i64.const 0))))

  ;; One read() of what the iovecs hold together, at most the window.
  (func $fd_read (param $fd i32) (param $iov i32) (param $n i32) (param $out i32) (result i32)
    (local $want i64) (local $i i32) (local $at i32) (local $take i32) (local $r i64) (local $left i32) (local $from i32)
    (local.set $i (local.get $n))
    (local.set $at (local.get $iov))
    (block $sum
      (loop $next
        (br_if $sum (i32.eqz (local.get $i)))
        (local.set $want (i64.add (local.get $want) (i64.load32_u $p offset=4 (local.get $at))))
        (local.set $at (i32.add (local.get $at) (i32.const 8)))
        (local.set $i (i32.sub (local.get $i) (i32.const 1)))
        (br_if $next (i64.lt_u (local.get $want) (i64.extend_i32_u (global.get $len))))))
    (if (i64.gt_u (local.get $want) (i64.extend_i32_u (global.get $len)))
      (then (local.set $want (i64.extend_i32_u (global.get $len)))))
    (local.set $r (call $sys (i64.const 63) (i64.extend_i32_s (local.get $fd)) (global.get $va) (local.get $want) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    ;; The kernel never returns more than asked; do not depend on it.
    (if (i64.gt_u (local.get $r) (local.get $want)) (then (unreachable)))
    (local.set $left (i32.wrap_i64 (local.get $r)))
    (local.set $from (global.get $pa))
    (block $copied
      (loop $next
        (br_if $copied (i32.eqz (local.get $left)))
        (local.set $take (i32.load $p offset=4 (local.get $iov)))
        (if (i32.gt_u (local.get $take) (local.get $left)) (then (local.set $take (local.get $left))))
        (memory.copy $p $k (i32.load $p (local.get $iov)) (local.get $from) (local.get $take))
        (local.set $from (i32.add (local.get $from) (local.get $take)))
        (local.set $left (i32.sub (local.get $left) (local.get $take)))
        (local.set $iov (i32.add (local.get $iov) (i32.const 8)))
        (local.set $n (i32.sub (local.get $n) (i32.const 1)))
        (br_if $next (local.get $n))))
    (i32.store $p (local.get $out) (i32.wrap_i64 (local.get $r)))
    (i32.const 0))

  ;; The iovecs gathered in the window, a write() per windowful.
  (func $fd_write (param $fd i32) (param $iov i32) (param $n i32) (param $out i32) (result i32)
    (local $fill i32) (local $off i32) (local $take i32) (local $room i32) (local $total i32) (local $r i64)
    (loop $more
      (local.set $fill (i32.const 0))
      (block $full
        (loop $next
          (br_if $full (i32.eqz (local.get $n)))
          (local.set $room (i32.sub (global.get $len) (local.get $fill)))
          (br_if $full (i32.eqz (local.get $room)))
          (local.set $take (i32.sub (i32.load $p offset=4 (local.get $iov)) (local.get $off)))
          (if (i32.gt_u (local.get $take) (local.get $room)) (then (local.set $take (local.get $room))))
          (memory.copy $k $p (i32.add (global.get $pa) (local.get $fill)) (i32.add (i32.load $p (local.get $iov)) (local.get $off)) (local.get $take))
          (local.set $fill (i32.add (local.get $fill) (local.get $take)))
          (local.set $off (i32.add (local.get $off) (local.get $take)))
          (if (i32.eq (local.get $off) (i32.load $p offset=4 (local.get $iov)))
            (then
              (local.set $off (i32.const 0))
              (local.set $iov (i32.add (local.get $iov) (i32.const 8)))
              (local.set $n (i32.sub (local.get $n) (i32.const 1)))))
          (br $next)))
      (local.set $r (call $sys (i64.const 64) (i64.extend_i32_s (local.get $fd)) (global.get $va) (i64.extend_i32_u (local.get $fill)) (i64.const 0)))
      (if (i64.lt_s (local.get $r) (i64.const 0))
        (then
          ;; After a part of it, the part counts, as for write(2).
          (if (i32.eqz (local.get $total)) (then (return (call $errno (local.get $r)))))
          (local.set $r (i64.const 0))))
      (local.set $total (i32.add (local.get $total) (i32.wrap_i64 (local.get $r))))
      (br_if $more (i32.and (i32.ne (local.get $n) (i32.const 0)) (i64.eq (local.get $r) (i64.extend_i32_u (local.get $fill))))))
    (i32.store $p (local.get $out) (local.get $total))
    (i32.const 0))

  (func $fd_seek (param $fd i32) (param $off i64) (param $whence i32) (param $out i32) (result i32)
    (local $r i64)
    (local.set $r (call $sys (i64.const 62) (i64.extend_i32_s (local.get $fd)) (local.get $off) (i64.extend_i32_u (local.get $whence)) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (i64.store $p align=1 (local.get $out) (local.get $r))
    (i32.const 0))

  ;; WASI's file type of a struct stat at $pa + 4096.
  (func $filetype (result i32)
    (local $fmt i32)
    (local.set $fmt (i32.and (i32.load $k offset=4112 (global.get $pa)) (i32.const 0xf000)))
    (if (i32.eq (local.get $fmt) (i32.const 0x8000)) (then (return (i32.const 4))))
    (if (i32.eq (local.get $fmt) (i32.const 0x4000)) (then (return (i32.const 3))))
    (if (i32.eq (local.get $fmt) (i32.const 0x2000)) (then (return (i32.const 2))))
    (if (i32.eq (local.get $fmt) (i32.const 0x6000)) (then (return (i32.const 1))))
    (if (i32.eq (local.get $fmt) (i32.const 0xa000)) (then (return (i32.const 7))))
    (if (i32.eq (local.get $fmt) (i32.const 0xc000)) (then (return (i32.const 6))))
    (i32.const 0))

  ;; newfstatat() of the path at the start of the window, to $pa + 4096.
  (func $stat (param $fd i32) (param $flags i64) (result i32)
    (call $errno (call $sys (i64.const 79) (i64.extend_i32_s (local.get $fd)) (global.get $va) (i64.add (global.get $va) (i64.const 4096)) (local.get $flags))))

  (func $ns (param $at i32) (result i64)
    (i64.add (i64.mul (i64.load $k (local.get $at)) (i64.const 1000000000)) (i64.load $k offset=8 (local.get $at))))

  ;; The arm64 struct stat at $pa + 4096 as a WASI filestat.
  (func $filestat (param $out i32)
    (local $st i32)
    (local.set $st (i32.add (global.get $pa) (i32.const 4096)))
    (i64.store $p align=1 (local.get $out) (i64.load $k (local.get $st)))
    (i64.store $p offset=8 align=1 (local.get $out) (i64.load $k offset=8 (local.get $st)))
    (i64.store $p offset=16 align=1 (local.get $out) (i64.extend_i32_u (call $filetype)))
    (i64.store $p offset=24 align=1 (local.get $out) (i64.load32_u $k offset=20 (local.get $st)))
    (i64.store $p offset=32 align=1 (local.get $out) (i64.load $k offset=48 (local.get $st)))
    (i64.store $p offset=40 align=1 (local.get $out) (call $ns (i32.add (local.get $st) (i32.const 72))))
    (i64.store $p offset=48 align=1 (local.get $out) (call $ns (i32.add (local.get $st) (i32.const 88))))
    (i64.store $p offset=56 align=1 (local.get $out) (call $ns (i32.add (local.get $st) (i32.const 104)))))

  ;; AT_EMPTY_PATH: fstat().
  (func $fstat (param $fd i32) (result i32)
    (i32.store8 $k (global.get $pa) (i32.const 0))
    (call $stat (local.get $fd) (i64.const 0x1000)))

  (func $fd_filestat_get (param $fd i32) (param $out i32) (result i32)
    (local $e i32)
    (if (local.tee $e (call $fstat (local.get $fd))) (then (return (local.get $e))))
    (call $filestat (local.get $out))
    (i32.const 0))

  ;; AT_SYMLINK_NOFOLLOW unless lookupflags has symlink_follow.
  (func $path_filestat_get (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $out i32) (result i32)
    (local $e i32)
    (if (local.tee $e (call $path (local.get $ptr) (local.get $n))) (then (return (local.get $e))))
    (if (local.tee $e (call $stat (local.get $fd)
        (select (i64.const 0) (i64.const 0x100) (i32.and (local.get $lookup) (i32.const 1)))))
      (then (return (local.get $e))))
    (call $filestat (local.get $out))
    (i32.const 0))

  (func $fd_fdstat_get (param $fd i32) (param $out i32) (result i32)
    (local $e i32) (local $r i64) (local $fl i32)
    ;; F_GETFL
    (local.set $r (call $sys (i64.const 25) (i64.extend_i32_s (local.get $fd)) (i64.const 3) (i64.const 0) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (if (local.tee $e (call $fstat (local.get $fd))) (then (return (local.get $e))))
    (local.set $fl (i32.wrap_i64 (local.get $r)))
    (i64.store $p align=1 (local.get $out) (i64.const 0))
    (i32.store8 $p (local.get $out) (call $filetype))
    ;; O_APPEND, O_NONBLOCK
    (i32.store16 $p offset=2 align=1 (local.get $out)
      (i32.or (i32.and (i32.shr_u (local.get $fl) (i32.const 10)) (i32.const 1))
        (i32.and (i32.shr_u (local.get $fl) (i32.const 9)) (i32.const 4))))
    ;; Every right, but no seek and tell for what is not a file, by which wasi-libc knows a terminal.
    (local.set $r (select (i64.const 0x3fffffff) (i64.const 0x3fffffdb) (i32.eq (call $filetype) (i32.const 4))))
    (i64.store $p offset=8 align=1 (local.get $out) (local.get $r))
    (i64.store $p offset=16 align=1 (local.get $out) (i64.const 0x3fffffff))
    (i32.const 0))

  (func $path_open (param $fd i32) (param $lookup i32) (param $ptr i32) (param $n i32) (param $oflags i32)
      (param $rights i64) (param $inheriting i64) (param $fdflags i32) (param $out i32) (result i32)
    (local $fl i32) (local $r i64) (local $e i32)
    (if (local.tee $e (call $path (local.get $ptr) (local.get $n))) (then (return (local.get $e))))
    (if (i32.and (local.get $oflags) (i32.const 2))
      (then (local.set $fl (i32.const 0x4000))) ;; O_DIRECTORY, arm64's
      (else (if (i64.ne (i64.and (local.get $rights) (i64.const 64)) (i64.const 0))
        ;; O_RDWR : O_WRONLY
        (then (local.set $fl (select (i32.const 2) (i32.const 1) (i64.ne (i64.and (local.get $rights) (i64.const 2)) (i64.const 0))))))))
    ;; O_CREAT, O_EXCL, O_TRUNC
    (if (i32.and (local.get $oflags) (i32.const 1)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x40)))))
    (if (i32.and (local.get $oflags) (i32.const 4)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x80)))))
    (if (i32.and (local.get $oflags) (i32.const 8)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x200)))))
    ;; O_APPEND, O_DSYNC, O_NONBLOCK, O_SYNC
    (if (i32.and (local.get $fdflags) (i32.const 1)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x400)))))
    (if (i32.and (local.get $fdflags) (i32.const 2)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x1000)))))
    (if (i32.and (local.get $fdflags) (i32.const 4)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x800)))))
    (if (i32.and (local.get $fdflags) (i32.const 24)) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x101000)))))
    ;; O_NOFOLLOW, arm64's
    (if (i32.eqz (i32.and (local.get $lookup) (i32.const 1))) (then (local.set $fl (i32.or (local.get $fl) (i32.const 0x8000)))))
    ;; openat(), mode 0666
    (local.set $r (call $sys (i64.const 56) (i64.extend_i32_s (local.get $fd)) (global.get $va) (i64.extend_i32_u (local.get $fl)) (i64.const 0x1b6)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (i32.store $p align=1 (local.get $out) (i32.wrap_i64 (local.get $r)))
    (i32.const 0))

  ;; WASI's clock ids 0 to 3 are Linux's.
  (func $clock_time_get (param $id i32) (param $precision i64) (param $out i32) (result i32)
    (local $r i64)
    (if (i32.gt_u (local.get $id) (i32.const 3)) (then (return (i32.const 28))))
    (local.set $r (call $sys (i64.const 113) (i64.extend_i32_u (local.get $id)) (global.get $va) (i64.const 0) (i64.const 0)))
    (if (i64.lt_s (local.get $r) (i64.const 0)) (then (return (call $errno (local.get $r)))))
    (i64.store $p align=1 (local.get $out) (call $ns (global.get $pa)))
    (i32.const 0))

  ;; exit_group(): the stack goes with it.
  (func $proc_exit (param $code i32)
    (drop (call $sys (i64.const 94) (i64.extend_i32_u (local.get $code)) (i64.const 0) (i64.const 0) (i64.const 0)))
    (unreachable))

  (func $sched_yield (result i32) (call $poll) (i32.const 0))

  ;; In the order of prog-tramp.wat's table.
  (elem (table $t) (i32.const 0) func $args_sizes_get $args_get $environ_sizes_get $environ_get $fd_prestat_get
    $fd_prestat_dir_name $fd_close $fd_read $fd_write $fd_seek $fd_fdstat_get $fd_filestat_get $path_filestat_get
    $path_open $clock_time_get $proc_exit $sched_yield $poll)

  ;; What the kernel calls, through its function table. When the program
  ;; returns, what runs is the kernel again.
  (func (export "run")
    (call $start)
    (global.set $in_kernel (i32.const 1)))
)
