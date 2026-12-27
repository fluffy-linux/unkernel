;; SPDX-License-Identifier: GPL-2.0-or-later
;; A program whose second module (late.resume.wat) has the start function: that is asked for when the
;; program has left its stack, to copy itself, and wants to build it again.
(module
  @prelude@
  (elem (global.get $table) func $main)
  (export "sleep" (func $sleep))
  (func $main (type $one)
    (call $fork)
    (i64.const 0)))
