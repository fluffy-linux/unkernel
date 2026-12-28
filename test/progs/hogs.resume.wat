;; SPDX-License-Identifier: GPL-2.0-or-later
;; hogs.wat's second module, when it has left its stack: for a system call, and for a look.
(module
  (import "env" "__resume_table" (table $resumes 0 funcref))
  (import "env" "__resume_base" (global $base i32))
  (elem (table $resumes) (global.get $base) func $again $again)
  (func $again (param i32) (result i64)
    (loop $again (br $again))
    (i64.const 0)))
