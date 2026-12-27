;; SPDX-License-Identifier: GPL-2.0-or-later
;; A plug-in (plugins.wat) that makes a copy of its process, which fails after the instances of the
;; files before it were made: it needs the large table that only thief.wat's function makes.
(module
  @prelude@
  (elem (global.get $table) func $comes)
  (elem (i32.const 1000) func $comes)
  (func $comes (type $one)
    (call $fork)
    (i64.const 0)))
