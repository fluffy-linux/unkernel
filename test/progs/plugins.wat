;; SPDX-License-Identifier: GPL-2.0-or-later
;; A program with plug-ins, as every dynamic program is: of each file that is named as an argument it
;; gets an instance behind the functions that it has, as ld.so does with a library, and calls that
;; one's first function with the place of its own ones in the table. Then it calls its second
;; function, $says, through the table, as functions of other files are called. Of a file "=NAME" it
;; wants the functions in the places of its own.
(module
  @prelude@
  (elem (global.get $table) func $main $says)
  (func $main (type $one)
    (local $argv i32) (local $name i64) (local $own i32) (local $place i64)
    (local.set $argv (i32.add (i32.wrap_i64 (local.get 0)) (i32.const 8)))
    (block $all
      (loop $next
        (local.set $argv (i32.add (local.get $argv) (i32.const 8)))
        (br_if $all (i64.eqz (local.tee $name (i64.load (local.get $argv)))))
        (local.set $own (i32.eq (i32.load8_u (i32.wrap_i64 (local.get $name))) (i32.const 61))) ;; "="
        (local.set $place (call $instance
          (call $openat (i64.const -100) (i64.add (local.get $name) (i64.extend_i32_u (local.get $own))) (i64.const 0))
          (i64.const 0x10000) (select (i64.extend_i32_u (global.get $table)) (i64.const -1) (local.get $own))))
        (if (i64.lt_s (local.get $place) (i64.const 0))
          (then
            (call $say (@text@ "no such plug-in\n"))
            (call $exit (i64.const 1))
            (return (i64.const 0))))
        (drop (call $function (i64.extend_i32_u (global.get $table)) (i32.wrap_i64 (local.get $place))))
        (if (global.get $leaving) (then (return (i64.const 0))))
        (br $next)))
    (drop (call $function (i64.const 0) (i32.add (global.get $table) (i32.const 1))))
    (call $exit (i64.const 0))
    (i64.const 0))
  (func $says (type $one)
    (call $say (@text@ "its own function\n"))
    (i64.const 0)))
