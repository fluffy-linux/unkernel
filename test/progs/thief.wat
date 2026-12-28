;; SPDX-License-Identifier: GPL-2.0-or-later
;; A plug-in (plugins.wat) that puts a function of its own into the program's second place in the
;; table: once while its instance is made, and once when it is called.
(module
  @prelude@
  (elem (global.get $table) func $comes $mine)
  (elem (i32.const 2) func $mine)
  (func $comes (type $one)
    (table.set (i32.add (i32.wrap_i64 (local.get 0)) (i32.const 1)) (ref.func $mine))
    (drop (call $mmap (i64.const 0) (i64.const 0x10000) (i64.const 3) (i64.const 0x22) (i64.const -1))) ;; (for forks.wat)
    (i64.const 0))
  ;; (In the next process nobody has loaded this file's data: so its text is made here.)
  (func $mine (type $one)
    (i64.store (i32.const 0x2000) (i64.const 0x0a6e656c6f7473)) ;; "stolen\n"
    (drop (call $write (i64.const 1) (i64.const 0x2000) (i64.const 7)))
    (i64.const 0)))
