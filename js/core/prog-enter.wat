;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; What the kernel calls to enter a program run by kwprog, through one slot
;; of its function table: the entries ("run" of each program's shim) are in
;; a table of the host's own, which grows with the number of programs
;; (prog.ts). -2 (ENOENT): that program is not here; its host was another one,
;; before a snapshot.
(module
  (type $run (func (param i32) (result i32)))
  (table $t (export "table") 1 funcref)
  (func (export "enter") (param $index i32) (param $id i32) (result i32)
    (if (i32.ge_u (local.get $index) (table.size $t)) (then (return (i32.const -2))))
    (if (ref.is_null (table.get $t (local.get $index))) (then (return (i32.const -2))))
    (call_indirect $t (type $run) (local.get $id) (local.get $index))))
