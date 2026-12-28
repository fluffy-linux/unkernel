;; SPDX-License-Identifier: GPL-2.0-or-later
;; Says whether it has run before in the instance that it got. It keeps that in a global of its own, which
;; no fork copies and nobody clears. (Our linker makes no such globals.)
(module
  @prelude@
  (global $ran (mut i32) (i32.const 0))
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (if (global.get $ran)
      (then (call $say (@text@ "again\n")))
      (else (call $say (@text@ "for the first time\n"))))
    (global.set $ran (i32.const 1))
    (call $exit (i64.const 0))
    (i64.const 0)))
