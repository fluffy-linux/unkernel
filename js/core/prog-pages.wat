;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; A process's memory between two processes (prog.ts): cleared for the next
;; program, or made a copy of a parent's. By pages of 4096 bytes: one that is
;; zero already is only read, so what nobody touched, as most of the C stack,
;; takes no real memory. (The engine finds the first memory faster than others,
;; and copies better than JavaScript does between shared ones.)
(module
  (import "to" "memory" (memory $to 1 65536 shared))
  (import "from" "memory" (memory $from 1 65536 shared))

  ;;@zero to@
  ;;@zero from@

  ;; Zeros from $at to $end, both multiples of 4096.
  (func $wipe (export "wipe") (param $at i32) (param $end i32)
    (block $done
      (loop $page
        (br_if $done (i32.ge_u (local.get $at) (local.get $end)))
        (if (i32.eqz (call $zero_to (local.get $at)))
          (then (memory.fill $to (local.get $at) (i32.const 0) (i32.const 4096))))
        (local.set $at (i32.add (local.get $at) (i32.const 4096)))
        (br $page))))

  ;; What the other memory has there.
  (func (export "copy") (param $at i32) (param $end i32)
    (block $done
      (loop $page
        (br_if $done (i32.ge_u (local.get $at) (local.get $end)))
        (if (call $zero_from (local.get $at))
          (then (call $wipe (local.get $at) (i32.add (local.get $at) (i32.const 4096))))
          (else (memory.copy $to $from (local.get $at) (local.get $at) (i32.const 4096))))
        (local.set $at (i32.add (local.get $at) (i32.const 4096)))
        (br $page))))
)
