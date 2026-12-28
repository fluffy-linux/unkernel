;; SPDX-License-Identifier: GPL-2.0-or-later
;; Computes for ever, in the way that its argument's first letter says, and never lets the kernel have
;; its turn. If that is an upper-case one, it sets itself an alarm first (setitimer()), in half a second.
;;   loop     a loop without a look at the clock
;;   calls    a function that calls itself twice: 2^60 calls
;;   table    the same through the table, where no reader of the module sees the circle
;;   returns  a function that returns by a call of itself
;;   word     a loop with a look, exactly as the linker writes it; but it clears the word that it
;;            looks at itself, just before each look
;;   fill     one instruction that takes long, again and again
;;   stack    it leaves its stack, by an execve() that fails, and its second module (hogs.resume.wat)
;;            computes for ever instead of building it again
(module
  @prelude@
  (type $poll (func (result i32)))
  (elem (global.get $table) func $main $indirect)
  (func $calls (param $n i32)
    (if (local.get $n)
      (then
        (call $calls (i32.sub (local.get $n) (i32.const 1)))
        (call $calls (i32.sub (local.get $n) (i32.const 1))))))
  (func $indirect (type $one)
    (if (i32.wrap_i64 (local.get 0))
      (then
        (drop (call $function (i64.sub (local.get 0) (i64.const 1)) (i32.add (global.get $table) (i32.const 1))))
        (drop (call $function (i64.sub (local.get 0) (i64.const 1)) (i32.add (global.get $table) (i32.const 1))))))
    (i64.const 0))
  (func $returns (param $n i32)
    (return_call $returns (i32.add (local.get $n) (i32.const 1))))
  (func $word
    (loop $again
      (if (i32.load (i32.const 16)) (then (drop (call_indirect $polls (type $poll) (i32.const 0)))))
      (call $calls (i32.const 12))
      (i32.store (i32.const 16) (i32.const 0))
      (br $again)))
  (func $fill (local $at i32)
    (local.set $at (i32.wrap_i64 (call $mmap (i64.const 0) (i64.const 0x4000000) (i64.const 3) (i64.const 0x22) (i64.const -1))))
    (loop $again
      (memory.fill (local.get $at) (i32.const 1) (i32.const 0x4000000))
      (br $again)))
  (func $main (type $one) (local $way i32)
    (local.set $way (i32.load8_u (i32.wrap_i64 (i64.load offset=16 (i32.wrap_i64 (local.get 0))))))
    (if (i32.lt_u (local.get $way) (i32.const 97))
      (then
        (i64.store (i32.const 0x2000) (i64.const 0))
        (i64.store (i32.const 0x2008) (i64.const 0))
        (i64.store (i32.const 0x2010) (i64.const 0))
        (i64.store (i32.const 0x2018) (i64.const 500000))
        (drop (call $syscall (i64.const 103) (i64.const 0) (i64.const 0x2000) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))
        (local.set $way (i32.add (local.get $way) (i32.const 32)))))
    (if (i32.eq (local.get $way) (i32.const 108)) (then (loop $l (br $l)))) ;; "l"
    (if (i32.eq (local.get $way) (i32.const 99)) (then (call $calls (i32.const 60)))) ;; "c"
    (if (i32.eq (local.get $way) (i32.const 116)) (then (drop (call $function (i64.const 60) (i32.add (global.get $table) (i32.const 1)))))) ;; "t"
    (if (i32.eq (local.get $way) (i32.const 114)) (then (call $returns (i32.const 0)))) ;; "r"
    (if (i32.eq (local.get $way) (i32.const 119)) (then (call $word))) ;; "w"
    (if (i32.eq (local.get $way) (i32.const 102)) (then (call $fill))) ;; "f"
    (if (i32.eq (local.get $way) (i32.const 115)) ;; "s"
      (then
        (drop (call $syscall (i64.const 221) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))
        (call $leave)
        (return (i64.const 0))))
    (call $say (@text@ "it is done\n"))
    (call $exit (i64.const 0))
    (i64.const 0)))
