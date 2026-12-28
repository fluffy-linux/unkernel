;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; Calls the functions that prog-shim.wat imports, often enough for V8 to
;; compile their import wrappers (prog-serve.ts, keep()). prog-shim.build.mjs
;; writes the imports and the calls, from prog-shim.wat's imports.
(module
  ;;@hops@
  (func (export "run") (param $n i32)
    (loop $more
      ;;@calls@
      (br_if $more (local.tee $n (i32.sub (local.get $n) (i32.const 1)))))))
