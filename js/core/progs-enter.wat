;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; What a kernel for several CPUs calls of its WebAssembly programs, on each
;; CPU (progs.ts). Its imports are fixed when it is instantiated and memories
;; come and go, so these look the functions for memory $prog up in a table,
;; seven for each: run and call, its shim's (progs-shim.wat), if this CPU has
;; one; copy_from, copy_to, clear, kick and swap, its keeper's
;; (progs-memory.wat), which every CPU has for each memory that is in use.
(module
  (type $enter (func (param i64 i64 i64 i64 i64 i64) (result i64)))
  (type $copy (func (param i64 i64 i64) (result i64)))
  (type $clear (func (param i64 i64) (result i64)))
  (type $kick (func (param i32)))
  (type $swap (func (param i64 i32 i32) (result i64)))
  (table $t (export "table") 7 funcref)
  (func (export "wasm_prog_run") (param $prog i32) (param $pc i64) (param $sp i64) (param $tp i64) (param $a i64) (param $b i64) (param $c i64) (result i64)
    (call_indirect $t (type $enter) (local.get $pc) (local.get $sp) (local.get $tp) (local.get $a) (local.get $b) (local.get $c)
      (i32.mul (local.get $prog) (i32.const 7))))
  (func (export "wasm_prog_call") (param $prog i32) (param $pc i64) (param $sp i64) (param $tp i64) (param $a i64) (param $b i64) (param $c i64) (result i64)
    (call_indirect $t (type $enter) (local.get $pc) (local.get $sp) (local.get $tp) (local.get $a) (local.get $b) (local.get $c)
      (i32.add (i32.mul (local.get $prog) (i32.const 7)) (i32.const 1))))
  (func (export "wasm_prog_copy_from") (param $prog i32) (param $to i64) (param $from i64) (param $n i64) (result i64)
    (call_indirect $t (type $copy) (local.get $to) (local.get $from) (local.get $n)
      (i32.add (i32.mul (local.get $prog) (i32.const 7)) (i32.const 2))))
  (func (export "wasm_prog_copy_to") (param $prog i32) (param $to i64) (param $from i64) (param $n i64) (result i64)
    (call_indirect $t (type $copy) (local.get $to) (local.get $from) (local.get $n)
      (i32.add (i32.mul (local.get $prog) (i32.const 7)) (i32.const 3))))
  (func (export "wasm_prog_clear") (param $prog i32) (param $to i64) (param $n i64) (result i64)
    (call_indirect $t (type $clear) (local.get $to) (local.get $n)
      (i32.add (i32.mul (local.get $prog) (i32.const 7)) (i32.const 4))))
  ;; (A CPU that comes up kicks others before it has all memories. Then the clock does it, a little later.)
  (func (export "wasm_prog_kick") (param $prog i32) (param $bits i32) (local $at i32)
    (local.set $at (i32.add (i32.mul (local.get $prog) (i32.const 7)) (i32.const 5)))
    (if (i32.ge_u (local.get $at) (table.size $t)) (then (return)))
    (if (ref.is_null (table.get $t (local.get $at))) (then (return)))
    (call_indirect $t (type $kick) (local.get $bits) (local.get $at)))
  (func (export "wasm_prog_swap") (param $prog i32) (param $at i64) (param $old i32) (param $new i32) (result i64)
    (call_indirect $t (type $swap) (local.get $at) (local.get $old) (local.get $new)
      (i32.add (i32.mul (local.get $prog) (i32.const 7)) (i32.const 6)))))
