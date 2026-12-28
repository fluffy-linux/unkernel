;; SPDX-License-Identifier: GPL-2.0-or-later
;; Executes the program that its arguments name, with those arguments.
(module
  @prelude@
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (drop (call $syscall (i64.const 221) (i64.load (i32.add (i32.wrap_i64 (local.get 0)) (i32.const 16))) ;; argv[1]
      (i64.add (local.get 0) (i64.const 16)) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))
    (call $leave)
    (i64.const 0)))
