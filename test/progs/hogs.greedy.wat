;; SPDX-License-Identifier: GPL-2.0-or-later
;; Another second module for hogs.wat. It would like a function of its own where the host has put that
;; which gives the program new fuel (js/core/prog-preempt.ts).
(module
  (import "env" "__resume_table" (table $resumes 0 funcref))
  (import "env" "__resume_base" (global $base i32))
  (import "program" "kw_prog:refuel" (table $fuel 1 funcref))
  (elem (table $resumes) (global.get $base) func $again $again)
  (elem (table $fuel) (i32.const 0) func $plenty)
  (func $plenty (result i32)
    (i32.const 0x7fffffff))
  (func $again (param i32) (result i64)
    (loop $again (br $again))
    (i64.const 0)))
