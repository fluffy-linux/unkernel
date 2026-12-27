;; SPDX-License-Identifier: GPL-2.0-or-later
;; A module with a start function, which the engine calls while it makes the instance, and which sleeps.
(module
  @prelude@
  (elem (global.get $table) func $main)
  (start $sleep)
  (func $main (type $one)
    (call $say (@text@ "it runs\n"))
    (call $exit (i64.const 0))
    (i64.const 0)))
