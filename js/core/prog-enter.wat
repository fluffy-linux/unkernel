;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; What the kernel calls of its WebAssembly programs (prog.ts). Its imports are
;; fixed when it is instantiated and processes come and go, so these look
;; process $prog's functions up in a table, five for each, all its shim's
;; (prog-shim.wat): run, call, copy_from, copy_to and clear. In Wasm, as no
;; JavaScript frame may lie between the kernel and a program.
(module
  (type $enter (func (param i64 i64 i64 i64 i64 i64) (result i64)))
  (type $copy (func (param i64 i64 i64) (result i64)))
  (type $clear (func (param i64 i64) (result i64)))
  (table $t (export "table") 5 funcref)
  (func (export "wasm_prog_run") (param $prog i32) (param $pc i64) (param $sp i64) (param $tp i64) (param $a i64) (param $b i64) (param $c i64) (result i64)
    (call_indirect $t (type $enter) (local.get $pc) (local.get $sp) (local.get $tp) (local.get $a) (local.get $b) (local.get $c)
      (i32.mul (local.get $prog) (i32.const 5))))
  (func (export "wasm_prog_call") (param $prog i32) (param $pc i64) (param $sp i64) (param $tp i64) (param $a i64) (param $b i64) (param $c i64) (result i64)
    (call_indirect $t (type $enter) (local.get $pc) (local.get $sp) (local.get $tp) (local.get $a) (local.get $b) (local.get $c)
      (i32.add (i32.mul (local.get $prog) (i32.const 5)) (i32.const 1))))
  (func (export "wasm_prog_copy_from") (param $prog i32) (param $to i64) (param $from i64) (param $n i64) (result i64)
    (call_indirect $t (type $copy) (local.get $to) (local.get $from) (local.get $n)
      (i32.add (i32.mul (local.get $prog) (i32.const 5)) (i32.const 2))))
  (func (export "wasm_prog_copy_to") (param $prog i32) (param $to i64) (param $from i64) (param $n i64) (result i64)
    (call_indirect $t (type $copy) (local.get $to) (local.get $from) (local.get $n)
      (i32.add (i32.mul (local.get $prog) (i32.const 5)) (i32.const 3))))
  (func (export "wasm_prog_clear") (param $prog i32) (param $to i64) (param $n i64) (result i64)
    (call_indirect $t (type $clear) (local.get $to) (local.get $n)
      (i32.add (i32.mul (local.get $prog) (i32.const 5)) (i32.const 4)))))
