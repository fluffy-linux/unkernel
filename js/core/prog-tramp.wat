;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; What a program run by kwprog imports (prog-worker.ts). The shim
;; (prog-shim.wat) needs the program's memory, which exists only once the
;; program does, so the program is given these, which call the shim through a
;; table that the shim fills when it is instantiated.
;;
;; The exports are WASI preview 1 functions, and preview 0's where it differs
;; (names that end in 0). prog-shim.build.mjs makes them, and the shim's elem
;; segment in the same order, from the signatures in prog-shim.wat.
(module
  (table $t (export "table") @SLOTS@ @SLOTS@ funcref)
  ;;@exports@
)
