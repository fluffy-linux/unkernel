;; SPDX-License-Identifier: GPL-2.0-or-later
;; Asks the kernel for memory, 16 MiB at a time, until it says no, and has it write a time at the end of
;; each piece: that has to be there. Exits with the number of pieces.
(module
  @prelude@
  (elem (global.get $table) func $main)
  (func $main (type $one)
    (local $at i64) (local $n i64)
    (block $no
      (loop $next
        (local.set $at (call $mmap (i64.const 0) (i64.const 0x1000000) (i64.const 3) (i64.const 0x22) (i64.const -1)))
        (br_if $no (i64.lt_s (local.get $at) (i64.const 0)))
        (if (i64.ne (call $clock_gettime (i64.const 0) (i64.add (local.get $at) (i64.const 0xfffff0))) (i64.const 0))
          (then
            (call $say (@text@ "the kernel cannot write there\n"))
            (call $exit (i64.const 100))
            (return (i64.const 0))))
        (local.set $n (i64.add (local.get $n) (i64.const 1)))
        (br_if $next (i64.lt_u (local.get $n) (i64.const 64)))))
    (if (i64.eq (local.get $at) (i64.const -12))
      (then (call $say (@text@ "ENOMEM\n")))
      (else (call $say (@text@ "another answer\n"))))
    (call $exit (local.get $n))
    (i64.const 0)))
