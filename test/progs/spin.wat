;; SPDX-License-Identifier: GPL-2.0-or-later
;; Sets itself an alarm (setitimer()) in half a second, or with an argument none but says something; and
;; computes for ever. As every program does in its loops it looks at the clock's word; if the clock did
;; not run, it would never hear of the alarm.
(module
  @prelude@
  (type $poll (func (result i32)))
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (if (i64.eq (i64.load (i32.wrap_i64 (local.get 0))) (i64.const 1)) ;; argc
      (then
        (i64.store (i32.const 0x2000) (i64.const 0))
        (i64.store (i32.const 0x2008) (i64.const 0))
        (i64.store (i32.const 0x2010) (i64.const 0))
        (i64.store (i32.const 0x2018) (i64.const 500000))
        (drop (call $syscall (i64.const 103) (i64.const 0) (i64.const 0x2000) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0))))
      (else (call $say (@text@ "it computes\n"))))
    (loop $spin
      (if (i32.load (i32.const 16)) (then (drop (call_indirect $polls (type $poll) (i32.const 0)))))
      (br $spin))
    (i64.const 0)))
