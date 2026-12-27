;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; The keeper of one program memory on one CPU (progs.ts): what the kernel does
;; to it, whatever process has it and wherever that runs. The kernel's address
;; is trusted, the program's is checked.
(module
  (import "program" "memory" (memory $p 1 65536 shared))
  (import "kernel" "memory" (memory $k 1 65536 shared))
  ;; Where the kernel keeps the process's size in bytes. The memory itself may be larger: another program had it before.
  (import "kernel" "end" (global $end i32))

  ;;@zero p@

  ;; How many of the $n bytes at $at the program has: none in the first 4096 (NULL), none beyond its end.
  (func $has (param $at i64) (param $n i64) (result i64)
    (local $end i64) (local $rest i64)
    (local.set $end (i64.load $k (global.get $end)))
    (if (i32.or (i64.lt_u (local.get $at) (i64.const 4096)) (i64.ge_u (local.get $at) (local.get $end)))
      (then (return (i64.const 0))))
    (local.set $rest (i64.sub (local.get $end) (local.get $at)))
    (select (local.get $n) (local.get $rest) (i64.lt_u (local.get $n) (local.get $rest))))

  ;; Each returns how many bytes at the end it did not do. Numbers, which are most of what the kernel
  ;; copies, take one load and one store: so they are never seen half done, and engines do a memory.copy in a function of their own.
  (func (export "copy_from") (param $to i64) (param $from i64) (param $n i64) (result i64)
    (local $m i64)
    (local.set $m (call $has (local.get $from) (local.get $n)))
    (if (i64.eq (local.get $m) (i64.const 8))
      (then (i64.store $k align=1 (i32.wrap_i64 (local.get $to)) (i64.load $p align=1 (i32.wrap_i64 (local.get $from)))))
      (else (if (i64.eq (local.get $m) (i64.const 4))
        (then (i32.store $k align=1 (i32.wrap_i64 (local.get $to)) (i32.load $p align=1 (i32.wrap_i64 (local.get $from)))))
        (else (if (i64.ne (local.get $m) (i64.const 0)) ;; of 0 bytes at a bad address it would trap
          (then (memory.copy $k $p (i32.wrap_i64 (local.get $to)) (i32.wrap_i64 (local.get $from)) (i32.wrap_i64 (local.get $m)))))))))
    (i64.sub (local.get $n) (local.get $m)))
  (func (export "copy_to") (param $to i64) (param $from i64) (param $n i64) (result i64)
    (local $m i64)
    (local.set $m (call $has (local.get $to) (local.get $n)))
    (if (i64.eq (local.get $m) (i64.const 8))
      (then (i64.store $p align=1 (i32.wrap_i64 (local.get $to)) (i64.load $k align=1 (i32.wrap_i64 (local.get $from)))))
      (else (if (i64.eq (local.get $m) (i64.const 4))
        (then (i32.store $p align=1 (i32.wrap_i64 (local.get $to)) (i32.load $k align=1 (i32.wrap_i64 (local.get $from)))))
        (else (if (i64.ne (local.get $m) (i64.const 0))
          (then (memory.copy $p $k (i32.wrap_i64 (local.get $to)) (i32.wrap_i64 (local.get $from)) (i32.wrap_i64 (local.get $m)))))))))
    (i64.sub (local.get $n) (local.get $m)))
  (func (export "clear") (param $to i64) (param $n i64) (result i64)
    (local $m i64)
    (local.set $m (call $has (local.get $to) (local.get $n)))
    (if (i64.ne (local.get $m) (i64.const 0))
      (then (memory.fill $p (i32.wrap_i64 (local.get $to)) (i32.const 0) (i32.wrap_i64 (local.get $m)))))
    (i64.sub (local.get $n) (local.get $m)))
  ;; The word at which the program looks has a bit for each CPU: that one is to call its kernel.
  (func (export "kick") (param $bits i32)
    (drop (i32.atomic.rmw.or $p (i32.const 16) (local.get $bits))))
  ;; A futex's word: what was there, or -1.
  (func (export "swap") (param $at i64) (param $old i32) (param $new i32) (result i64)
    (if (i64.ne (call $has (local.get $at) (i64.const 4)) (i64.const 4)) (then (return (i64.const -1))))
    (i64.extend_i32_u (i32.atomic.rmw.cmpxchg $p (i32.and (i32.wrap_i64 (local.get $at)) (i32.const -4)) (local.get $old) (local.get $new))))

  ;; What it has, in pages of 64 KiB, also by another CPU's doing. (JavaScript would have to ask by a grow(0), and V8 then
  ;; has every thread look through all memories.)
  (func (export "size") (result i32)
    (memory.size $p))

  ;; Zeros from $at to $end, both multiples of 4096, for the next process. By pages: one that is zero already
  ;; is only read, so what nobody touched, as most of the C stack, takes no real memory.
  (func (export "wipe") (param $at i32) (param $to i32)
    (block $done
      (loop $page
        (br_if $done (i32.ge_u (local.get $at) (local.get $to)))
        (if (i32.eqz (call $zero_p (local.get $at)))
          (then (memory.fill $p (local.get $at) (i32.const 0) (i32.const 4096))))
        (local.set $at (i32.add (local.get $at) (i32.const 4096)))
        (br $page))))
)
