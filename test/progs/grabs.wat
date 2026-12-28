;; SPDX-License-Identifier: GPL-2.0-or-later
;; Asks its host for JavaScript: an object of that has more than what was put into it, "constructor" above
;; all, and of a constructor that is the function which makes functions of a text. Whoever has it can do in
;; the host whatever the host can. (Here it makes one that says 42.)
(module
  (import "constructor" "constructor" (func $makes (param f32) (result externref)))
  @prelude@
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (if (ref.is_null (call $makes (f32.const 42)))
      (then (call $say (@text@ "it got nothing\n")))
      (else (call $say (@text@ "it has made a function of the host's\n"))))
    (call $exit (i64.const 0))
    (i64.const 0)))
