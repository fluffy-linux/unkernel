;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; What a preemptible program (prog-preempt.ts) calls when its fuel is used
;; up: let the kernel have its turn, and return how much fuel lasts for the
;; next $PERIOD ms at the rate the last lot was used. A lot that a wait in a
;; system call or another task's slice made look long shrinks the next at most
;; to an eighth, and it doubles from there; even the least costs little.
;; $MAX bounds how late a poll is when a program turns from code that is fast
;; for its instructions to code that is slow.
(module
  (import "tramp" "poll" (func $poll))
  ;; Milliseconds. A leaf: nothing suspends while it runs.
  (import "host" "now" (func $now (result f64)))
  (global $fuel (mut f64) (f64.const 32768))
  (global $since (mut f64) (f64.const 0))
  (global $PERIOD f64 (f64.const 0.15))
  (global $MIN f64 (f64.const 16384))
  (global $MAX f64 (f64.const 1048576))
  (func (export "refuel") (result i32) (local $t f64)
    (call $poll)
    (local.set $t (call $now))
    ;; A coarse clock may say that no time passed: the division gives infinity.
    (global.set $fuel (f64.min (global.get $MAX) (f64.max (global.get $MIN)
      (f64.mul (global.get $fuel) (f64.min (f64.const 2) (f64.max (f64.const 0.125)
        (f64.div (global.get $PERIOD) (f64.max (f64.const 0) (f64.sub (local.get $t) (global.get $since))))))))))
    (global.set $since (local.get $t))
    (i32.trunc_f64_s (global.get $fuel))))
