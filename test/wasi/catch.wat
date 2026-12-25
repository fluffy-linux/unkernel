;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;; A WASI test program for kwprog (test/wasm-programs.ts) that catches every
;; exception around its calls: waits for stdin, and says so if anything but a
;; result came back. The end of its process must get past it.
(module
  (import "wasi_snapshot_preview1" "fd_read" (func $read (param i32 i32 i32 i32) (result i32)))
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (memory (export "memory") 1)
  ;; iovecs: 64 bytes at 100, "caught\n" at 32
  (data (i32.const 0) "\64\00\00\00\40\00\00\00\20\00\00\00\07\00\00\00")
  (data (i32.const 32) "caught\n")
  (func (export "_start")
    (loop $again
      (try
        (do (drop (call $read (i32.const 0) (i32.const 0) (i32.const 1) (i32.const 24))))
        (catch_all
          (drop (call $write (i32.const 1) (i32.const 8) (i32.const 1) (i32.const 24)))
          (br $again)))
      ;; Until EOF.
      (br_if $again (i32.load (i32.const 24))))))
