;; SPDX-License-Identifier: GPL-2.0-or-later
;; Waits for a word of its memory to change, with the one instruction that stops the engine's thread, and so
;; the kernel. (Programs have futex() for that.)
(module
  @prelude@
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (drop (memory.atomic.wait32 (i32.const 0x2000) (i32.const 0) (i64.const -1)))
    (call $exit (i64.const 0))
    (i64.const 0)))
