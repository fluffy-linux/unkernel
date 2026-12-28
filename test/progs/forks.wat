;; SPDX-License-Identifier: GPL-2.0-or-later
;; A plug-in (plugins.wat) that makes a copy of its process, which fails after the instances of the
;; files before it were made: its data have a place only where the host has made more memory than the
;; process has asked for, as it did when thief.wat's function wanted some.
(module
  @prelude@
  (elem (global.get $table) func $comes)
  (data (i32.const 0xa0000) "x")
  (func $comes (type $one)
    (call $fork)
    (i64.const 0)))
