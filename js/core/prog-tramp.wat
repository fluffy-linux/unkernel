;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; What a program run by kwprog imports (prog.ts). The shim (prog-shim.wat)
;; needs the program's memory, which exists only once the program does, so
;; the program is given these, which call the shim through a table that
;; the shim fills when it is instantiated. Wasm all the way: a JavaScript
;; function in between would keep the kernel from suspending the stack.
;;
;; The exports are WASI preview 1 functions, but for "poll" (kw_prog.poll).
;; Table slots: the order here is the order of the shim's elem segment.
(module
  (type $v (func))
  (type $i1 (func (param i32) (result i32)))
  (type $i2 (func (param i32 i32) (result i32)))
  (type $i3 (func (param i32 i32 i32) (result i32)))
  (type $i4 (func (param i32 i32 i32 i32) (result i32)))
  (type $i5 (func (param i32 i32 i32 i32 i32) (result i32)))
  (type $seek (func (param i32 i64 i32 i32) (result i32)))
  (type $open (func (param i32 i32 i32 i32 i32 i64 i64 i32 i32) (result i32)))
  (type $clock (func (param i32 i64 i32) (result i32)))
  (type $exit (func (param i32)))
  (type $i0 (func (result i32)))
  (table $t (export "table") 18 18 funcref)
  (func (export "args_sizes_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 0)))
  (func (export "args_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 1)))
  (func (export "environ_sizes_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 2)))
  (func (export "environ_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 3)))
  (func (export "fd_prestat_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 4)))
  (func (export "fd_prestat_dir_name") (type $i3) (call_indirect $t (type $i3) (local.get 0) (local.get 1) (local.get 2) (i32.const 5)))
  (func (export "fd_close") (type $i1) (call_indirect $t (type $i1) (local.get 0) (i32.const 6)))
  (func (export "fd_read") (type $i4) (call_indirect $t (type $i4) (local.get 0) (local.get 1) (local.get 2) (local.get 3) (i32.const 7)))
  (func (export "fd_write") (type $i4) (call_indirect $t (type $i4) (local.get 0) (local.get 1) (local.get 2) (local.get 3) (i32.const 8)))
  (func (export "fd_seek") (type $seek) (call_indirect $t (type $seek) (local.get 0) (local.get 1) (local.get 2) (local.get 3) (i32.const 9)))
  (func (export "fd_fdstat_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 10)))
  (func (export "fd_filestat_get") (type $i2) (call_indirect $t (type $i2) (local.get 0) (local.get 1) (i32.const 11)))
  (func (export "path_filestat_get") (type $i5) (call_indirect $t (type $i5) (local.get 0) (local.get 1) (local.get 2) (local.get 3) (local.get 4) (i32.const 12)))
  (func (export "path_open") (type $open)
    (call_indirect $t (type $open) (local.get 0) (local.get 1) (local.get 2) (local.get 3) (local.get 4) (local.get 5) (local.get 6) (local.get 7) (local.get 8) (i32.const 13)))
  (func (export "clock_time_get") (type $clock) (call_indirect $t (type $clock) (local.get 0) (local.get 1) (local.get 2) (i32.const 14)))
  (func (export "proc_exit") (type $exit) (call_indirect $t (type $exit) (local.get 0) (i32.const 15)))
  (func (export "sched_yield") (type $i0) (call_indirect $t (type $i0) (i32.const 16)))
  (func (export "poll") (type $v) (call_indirect $t (type $v) (i32.const 17)))
)
