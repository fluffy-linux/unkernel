;; SPDX-License-Identifier: GPL-2.0-or-later
;; Fills the process's table, whose size it does not know, in one instruction.
(module
  @prelude@
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (table.fill $functions (i32.const 1) (ref.func $main) (i32.sub (table.size $functions) (i32.const 1)))
    (call $exit (i64.const 0))
    (i64.const 0)))
