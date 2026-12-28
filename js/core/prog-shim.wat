;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; The trusted module between one process of a WebAssembly program and the
;; kernel (prog.ts; kernel: arch/wasm/kernel/prog.c), the only one that has
;; both memories. Both ways lead through it: the kernel enters the program
;; ($run, $call), the program calls the kernel ($syscall, $poll), and the
;; kernel's user copies come here (asm/prog.h there), which trust the kernel's
;; address and check the program's.
;;
;; The program's functions are found in its table only. All functions there
;; have one type (wasm-opt --fpcast-emu): 16 numbers of 64 bits, and one back.
(module
  (type $one (func (param i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (type $place (func (param i32) (result i64)))
  (import "kernel" "memory" (memory $k 1))
  (import "program" "memory" (memory $p 1 65536 shared))
  (import "kernel" "kw_prog_syscall" (func $kw_prog_syscall (param i64 i64 i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (import "kernel" "kw_prog_poll" (func $kw_prog_poll (param i64 i64) (result i64)))
  (import "kernel" "kw_prog_yield" (func $kw_prog_yield))
  ;; The clock's own words (prog-clock.ts): that at 16 says that the slice is over.
  (import "clock" "memory" (memory $c 1 1 shared))
  ;; Where the kernel says which stack pointer and thread pointer the program goes on with: its tasks take turns with these globals.
  (import "kernel" "registers" (global $registers i32))
  ;; The process whose code runs, or 0 while the kernel's does: so the host knows whose a trap was.
  (import "kernel" "running" (global $running (mut i32)))
  (import "program" "self" (global $self i32))
  (import "program" "functions" (table $functions 1 funcref))
  (import "program" "resumes" (table $resumes 0 funcref))
  (import "program" "sp" (global $sp (mut i64)))
  (import "program" "tp" (global $tp (mut i64)))
  (import "program" "leaving" (global $leaving (mut i32)))
  (import "program" "frame" (global $frame (mut i32)))
  ;; Where the program's memory ends for the kernel. The memory itself may be larger: another program had it before.
  (global $end (export "end") (mut i64) (i64.const 0))
  ;; The exception that left a handler, on its way through the kernel's functions.
  (global $thrown (mut (ref null exn)) (ref.null exn))
  ;; An exception was thrown last. A loop that a compiler makes around a setjmp() has its poll outside of the try that
  ;; catches longjmp(): a signal taken just there, whose handler jumps out as well, would find nobody. So that poll,
  ;; the first after a throw, is none: the word stays as it is, and the next one sees it.
  (global $landing (mut i32) (i32.const 0))
  ;; The program is building its stack again: the next thing that it does is to ask the kernel what became of its call.
  (global $asks (mut i32) (i32.const 0))
  ;; Always 0, which the engine cannot know.
  (global $never (export "never") (mut i32) (i32.const 0))

  ;;@room@

  ;; Function $pc of the program with these arguments; or, if that is 0, the frames at $sp: the outermost one begins with
  ;; a number, whose upper half is a place in the table of the second modules. There is a function that wants to know
  ;; which of its functions it is: 64 numbers belong to each.
  (func $enter (param $pc i64) (param $at i64) (param $t i64) (param $a i64) (param $b i64) (param $c i64)
    (local $n i32)
    (global.set $sp (local.get $at))
    (global.set $tp (local.get $t))
    ;; (Whoever had this last may have trapped while it left its stack.)
    (global.set $leaving (i32.const 0))
    (i32.store $p (i32.const 16) (i32.const 0))
    (global.set $running (global.get $self))
    (if (i64.eqz (local.get $pc))
      (then
        (global.set $asks (i32.const 1))
        (global.set $frame (i32.wrap_i64 (local.get $at)))
        (local.set $n (i32.load $p (global.get $frame)))
        (drop (call_indirect $resumes (type $place)
          (i32.shr_u (i32.and (local.get $n) (i32.const 65535)) (i32.const 6))
          (i32.shr_u (local.get $n) (i32.const 16)))))
      (else
        (drop (call_indirect $functions (type $one) (local.get $a) (local.get $b) (local.get $c)
          (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)
          (i32.wrap_i64 (local.get $pc)))))))
  ;; It gave the stack back: because it left it, with its frames from there on, or because that function returned.
  (func $given (result i64)
    (global.set $running (i32.const 0))
    (if (global.get $leaving)
      (then
        (global.set $leaving (i32.const 0))
        (return (i64.or (i64.const 0x100000000) (i64.extend_i32_u (global.get $frame))))))
    (i64.extend_i32_u (i32.wrap_i64 (global.get $sp))))
  (func (export "run") (param $pc i64) (param $at i64) (param $t i64) (param $a i64) (param $b i64) (param $c i64) (result i64)
    (call $enter (local.get $pc) (local.get $at) (local.get $t) (local.get $a) (local.get $b) (local.get $c))
    (call $given))
  ;; On top of another part of the program. An exception must not go through the kernel's functions, which would lose
  ;; their stack: it waits in $thrown until they have returned.
  (func (export "call") (param $pc i64) (param $at i64) (param $t i64) (param $a i64) (param $b i64) (param $c i64) (result i64)
    (block $none
      (global.set $thrown
        (block $caught (result (ref null exn))
          (try_table (catch_all_ref $caught)
            (call $enter (local.get $pc) (local.get $at) (local.get $t) (local.get $a) (local.get $b) (local.get $c)))
          (br $none)))
      (global.set $running (i32.const 0))
      (return (i64.const 0x200000000)))
    (call $given))

  ;; Around each call into the kernel:
  ;;  - $room first: the kernel must not run out of the engine's stack, which it shares with the program. Its frames
  ;;    are as large as what the kernel may need, so a program too deep overflows there, outside the kernel.
  ;;  - catch_all: the host ends a stack by throwing from the import it is suspended in, which a program's own
  ;;    catch_all could stop; a trap cannot be caught.
  ;; The kernel's answer can be: leave your stack (the program knows that number itself), or -2^63 + 1: throw that.
  (func (export "syscall") (param $nr i64) (param $a i64) (param $b i64) (param $c i64) (param $d i64) (param $e i64) (param $f i64) (result i64)
    (local $r i64)
    (call $room (i32.const @DEPTH@))
    (global.set $asks (i32.const 0))
    (global.set $running (i32.const 0))
    (block $ok
      (block $dropped
        (try_table (catch_all $dropped)
          (local.set $r (call $kw_prog_syscall (local.get $nr) (local.get $a) (local.get $b) (local.get $c) (local.get $d) (local.get $e) (local.get $f) (global.get $sp) (global.get $tp))))
        (br $ok))
      (unreachable))
    (call $back (local.get $r))
    (local.get $r))
  ;; A function that calls nobody may use 128 bytes below the stack pointer, and at a poll it does: for the kernel the stack ends below them.
  (func (export "poll") (result i32)
    (local $r i64)
    (if (i32.gt_u (global.get $landing) (global.get $asks))
      (then
        (global.set $landing (i32.const 0))
        (return (i32.const 0))))
    (global.set $asks (i32.const 0))
    (call $room (i32.const @DEPTH@))
    (global.set $running (i32.const 0))
    (block $ok
      (block $dropped
        (try_table (catch_all $dropped)
          (local.set $r (call $kw_prog_poll (i64.sub (global.get $sp) (i64.const 128)) (global.get $tp))))
        (br $ok))
      (unreachable))
    (call $back (local.get $r))
    (global.set $sp (i64.add (global.get $sp) (i64.const 128)))
    (select (i32.const 0x80000000) (i32.const 0) (i64.eq (local.get $r) (i64.const 0x8000000000000000))))
  ;; A program that a user brought has used up its fuel (prog-preempt.ts), wherever it is in its code: it gets new one, and
  ;; if the slice is over, the kernel has its turn first. Another task of this process may run then, while this one is just
  ;; leaving its stack, or building it again: so all that they share stays as it was.
  (func (export "refuel") (result i32)
    (local $s i64) (local $t i64) (local $l i32) (local $f i32) (local $a i32) (local $n i32)
    (if (i32.eqz (i32.load $c (i32.const 16))) (then (return (i32.const @FUEL@))))
    (call $room (i32.const @DEPTH@))
    (i32.store $c (i32.const 16) (i32.const 0))
    (local.set $s (global.get $sp))
    (local.set $t (global.get $tp))
    (local.set $l (global.get $leaving))
    (local.set $f (global.get $frame))
    (local.set $a (global.get $asks))
    (local.set $n (global.get $landing))
    (global.set $running (i32.const 0))
    (block $ok
      (block $dropped
        (try_table (catch_all $dropped) (call $kw_prog_yield))
        (br $ok))
      (unreachable))
    (global.set $running (global.get $self))
    (global.set $sp (local.get $s))
    (global.set $tp (local.get $t))
    (global.set $leaving (local.get $l))
    (global.set $frame (local.get $f))
    (global.set $asks (local.get $a))
    (global.set $landing (local.get $n))
    (i32.const @FUEL@))
  (func $back (param $r i64)
    (global.set $sp (i64.load $k (global.get $registers)))
    (global.set $tp (i64.load $k offset=8 (global.get $registers)))
    ;; The clock's word: what it asked for has been done.
    (i32.store $p (i32.const 16) (i32.const 0))
    (global.set $running (global.get $self))
    (if (i64.eq (local.get $r) (i64.const 0x8000000000000001))
      (then
        (global.set $landing (i32.const 1))
        (throw_ref (global.get $thrown)))))

  ;; How many of the $n bytes at $at the program has: none in the first 4096 (NULL), none beyond its end.
  (func $has (param $at i64) (param $n i64) (result i64)
    (local $rest i64)
    (if (i32.or (i64.lt_u (local.get $at) (i64.const 4096)) (i64.ge_u (local.get $at) (global.get $end)))
      (then (return (i64.const 0))))
    (local.set $rest (i64.sub (global.get $end) (local.get $at)))
    (select (local.get $n) (local.get $rest) (i64.lt_u (local.get $n) (local.get $rest))))

  ;; Each returns how many bytes at the end it did not do. Numbers, which are most of what the kernel
  ;; copies, take one load and one store: engines do a memory.copy in a function of their own.
  (func (export "copy_from") (param $to i64) (param $from i64) (param $n i64) (result i64)
    (local $m i64)
    (local.set $m (call $has (local.get $from) (local.get $n)))
    (if (i64.eq (local.get $m) (i64.const 8))
      (then (i64.store $k align=1 (i32.wrap_i64 (local.get $to)) (i64.load $p align=1 (i32.wrap_i64 (local.get $from)))))
      (else (if (i64.eq (local.get $m) (i64.const 4))
        (then (i32.store $k align=1 (i32.wrap_i64 (local.get $to)) (i32.load $p align=1 (i32.wrap_i64 (local.get $from)))))
        (else (if (i64.ne (local.get $m) (i64.const 0)) ;; of 0 bytes at a bad address it would trap
          (then (memory.copy $k $p (i32.wrap_i64 (local.get $to)) (i32.wrap_i64 (local.get $from)) (i32.wrap_i64 (local.get $m)))))))))
    (i64.sub (local.get $n) (local.get $m)))
  (func (export "copy_to") (param $to i64) (param $from i64) (param $n i64) (result i64)
    (local $m i64)
    (local.set $m (call $has (local.get $to) (local.get $n)))
    (if (i64.eq (local.get $m) (i64.const 8))
      (then (i64.store $p align=1 (i32.wrap_i64 (local.get $to)) (i64.load $k align=1 (i32.wrap_i64 (local.get $from)))))
      (else (if (i64.eq (local.get $m) (i64.const 4))
        (then (i32.store $p align=1 (i32.wrap_i64 (local.get $to)) (i32.load $k align=1 (i32.wrap_i64 (local.get $from)))))
        (else (if (i64.ne (local.get $m) (i64.const 0))
          (then (memory.copy $p $k (i32.wrap_i64 (local.get $to)) (i32.wrap_i64 (local.get $from)) (i32.wrap_i64 (local.get $m)))))))))
    (i64.sub (local.get $n) (local.get $m)))
  (func (export "clear") (param $to i64) (param $n i64) (result i64)
    (local $m i64)
    (local.set $m (call $has (local.get $to) (local.get $n)))
    (if (i64.ne (local.get $m) (i64.const 0))
      (then (memory.fill $p (i32.wrap_i64 (local.get $to)) (i32.const 0) (i32.wrap_i64 (local.get $m)))))
    (i64.sub (local.get $n) (local.get $m)))
)
