;; SPDX-License-Identifier: GPL-2.0-or-later
;; Memory past the end that the kernel knows of: a program can reach what the host has made ahead,
;; and can make its memory grow itself.
;;   past fill    writes to all of it up to the engine's end
;;   past grow    the same, after a memory.grow
;;   past look    asks the kernel for 160 pages, one by one, and looks whether each is zero
(module
  @prelude@
  (elem (global.get $table) func $main)
  (func $page (result i64)
    (call $mmap (i64.const 0) (i64.const 0x10000) (i64.const 3) (i64.const 0x22) (i64.const -1)))
  (func $main (type $one)
    (local $what i32) (local $at i64) (local $n i32) (local $i i32)
    (local.set $what (i32.load8_u (i32.wrap_i64 (i64.load offset=16 (i32.wrap_i64 (local.get 0)))))) ;; argv[1][0]
    (if (i32.eq (local.get $what) (i32.const 108)) ;; "l"
      (then
        (loop $next
          (local.set $at (call $page))
          (if (i64.lt_s (local.get $at) (i64.const 0))
            (then
              (call $say (@text@ "no memory\n"))
              (call $exit (i64.const 2))
              (return (i64.const 0))))
          (local.set $i (i32.const 0))
          (loop $word
            (if (i64.ne (i64.load (i32.add (i32.wrap_i64 (local.get $at)) (local.get $i))) (i64.const 0))
              (then
                (call $say (@text@ "somebody else's bytes\n"))
                (call $exit (i64.const 1))
                (return (i64.const 0))))
            (br_if $word (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 8))) (i32.const 0x10000))))
          (br_if $next (i32.lt_u (local.tee $n (i32.add (local.get $n) (i32.const 1))) (i32.const 160))))
        (call $say (@text@ "zeros\n"))
        (call $exit (i64.const 0))
        (return (i64.const 0))))
    (if (i32.eq (local.get $what) (i32.const 103)) ;; "g"
      (then (drop (memory.grow (i32.const 64)))))
    (local.set $at (i64.add (call $page) (i64.const 0x10000)))
    (memory.fill (i32.wrap_i64 (local.get $at)) (i32.const 0xa5)
      (i32.sub (i32.mul (memory.size) (i32.const 0x10000)) (i32.wrap_i64 (local.get $at))))
    (call $say (@text@ "filled\n"))
    (call $exit (i64.const 0))
    (i64.const 0)))
