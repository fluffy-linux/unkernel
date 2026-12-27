;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; Calls JavaScript functions of the types that prog-shim.wat imports, often
;; enough for V8 to compile their import wrappers (prog-serve.ts, keep()).
(module
  (import "hop" "hop" (func $hop (param i32)))
  (import "hop" "enter" (func $enter))
  (import "hop" "leave" (func $leave))
  (import "hop" "cpu" (func $cpu (param f64) (result f64)))
  (import "hop" "cycles" (func $cycles (result f64)))
  (func (export "run") (param $n i32)
    (loop $more
      (call $hop (i32.const 0))
      (call $enter)
      (call $leave)
      (drop (call $cpu (f64.const 0)))
      (drop (call $cycles))
      (br_if $more (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))))
