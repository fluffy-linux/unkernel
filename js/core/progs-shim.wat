;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;;
;; The trusted module between a process of a WebAssembly program and the
;; kernel, on one of several CPUs (progs.ts; kernel: arch/wasm/kernel/prog.c
;; and progs.c). Both ways lead through it: the kernel enters the program
;; ($run, $call), and the program calls the kernel ($syscall, $poll).
;; (prog-shim.wat is the same for a kernel for one CPU.)
;;
;; The program's functions are found in its table only. All functions there
;; have one type (wasm-opt --fpcast-emu): 16 numbers of 64 bits, and one back.
(module
  (type $one (func (param i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (type $place (func (param i32) (result i64)))
  (import "program" "memory" (memory $p 1 65536 shared))
  (import "kernel" "memory" (memory $k 1 65536 shared))
  (import "kernel" "kw_prog_syscall" (func $kw_prog_syscall (param i64 i64 i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (import "kernel" "kw_prog_poll" (func $kw_prog_poll (param i64 i64) (result i64)))
  (import "kernel" "kw_prog_yield" (func $kw_prog_yield))
  ;; struct kw_prog_cpu of all CPUs, 128 bytes each, and of this one: the stack pointer and the thread pointer that the program goes on with
  ;; (its tasks take turns with these globals), at 16 the program that the CPU runs, at 20 whether it is in its user mode, at 40 whether the
  ;; clock says that the slice is over.
  (import "kernel" "cpus" (global $cpus i32))
  (import "kernel" "cpu" (global $cpu i32))
  ;; This CPU's word of pending interrupts, and its bit in the word that programs look at.
  (import "kernel" "irqs" (global $irqs i32))
  (import "kernel" "me" (global $me i32))
  ;; The process whose code runs, or 0 while the kernel's does: so the host knows whose a trap was.
  (import "kernel" "running" (global $running (mut i32)))
  (import "program" "self" (global $self i32))
  (import "program" "functions" (table $functions 1 funcref))
  (import "program" "resumes" (table $resumes 0 funcref))
  (import "program" "sp" (global $sp (mut i64)))
  (import "program" "tp" (global $tp (mut i64)))
  (import "program" "leaving" (global $leaving (mut i32)))
  (import "program" "frame" (global $frame (mut i32)))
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

  ;; To the program. The word that it looks at has a bit for each CPU. The clock sets this one's, and other CPUs when they
  ;; interrupt this one: that has been seen to. For what has come since the kernel looked last it is set again: whoever
  ;; interrupts sets the pending word first, then the bit, and here it is the other way round.
  (func $to_program
    (i32.store $k offset=20 (global.get $cpu) (i32.const 1))
    (if (i32.and (i32.load $p (i32.const 16)) (global.get $me))
      (then (drop (i32.atomic.rmw.and $p (i32.const 16) (i32.xor (global.get $me) (i32.const -1))))))
    (if (i32.atomic.load $k (global.get $irqs))
      (then (drop (i32.atomic.rmw.or $p (i32.const 16) (global.get $me)))))
    (global.set $running (global.get $self)))
  (func $to_kernel
    (global.set $running (i32.const 0))
    (i32.store $k offset=20 (global.get $cpu) (i32.const 0)))

  ;; Function $pc of the program with these arguments; or, if that is 0, the frames at $sp: the outermost one begins with
  ;; a number, whose upper half is a place in the table of the second modules. There is a function that wants to know
  ;; which of its functions it is: 64 numbers belong to each.
  (func $enter (param $pc i64) (param $at i64) (param $t i64) (param $a i64) (param $b i64) (param $c i64)
    (local $n i32)
    (global.set $sp (local.get $at))
    (global.set $tp (local.get $t))
    ;; (Whoever had this last may have trapped while it left its stack.)
    (global.set $leaving (i32.const 0))
    (call $to_program)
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
    (call $to_kernel)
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
      (call $to_kernel)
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
    (call $to_kernel)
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
    (local $r i64) (local $w i32)
    (if (i32.gt_u (global.get $landing) (global.get $asks))
      (then
        (global.set $landing (i32.const 0))
        (return (i32.const 0))))
    (local.set $w (i32.atomic.rmw.and $p (i32.const 16) (i32.xor (global.get $me) (i32.const -1))))
    (if (i32.eqz (i32.or (global.get $asks) (i32.and (local.get $w) (global.get $me))))
      (then
        (call $others (local.get $w))
        (return (i32.const 0))))
    (call $room (i32.const @DEPTH@))
    (global.set $asks (i32.const 0))
    (call $to_kernel)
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
  ;; if the slice is over, or somebody wants to interrupt this CPU, the kernel has its turn first. Another task of this
  ;; process may run then, while this one is just leaving its stack, or building it again: so all that they share here stays
  ;; as it was. What the kernel has to leave to a look, a signal's handler above all, the next one sees to.
  (func (export "refuel") (result i32)
    (local $s i64) (local $t i64) (local $l i32) (local $f i32) (local $a i32) (local $n i32)
    (if (i32.eqz (i32.or (i32.load $k offset=40 (global.get $cpu)) (i32.atomic.load $k (global.get $irqs))))
      (then (return (i32.const @FUEL@))))
    (call $room (i32.const @DEPTH@))
    (i32.store $k offset=40 (global.get $cpu) (i32.const 0))
    (local.set $s (global.get $sp))
    (local.set $t (global.get $tp))
    (local.set $l (global.get $leaving))
    (local.set $f (global.get $frame))
    (local.set $a (global.get $asks))
    (local.set $n (global.get $landing))
    (call $to_kernel)
    (block $ok
      (block $dropped
        (try_table (catch_all $dropped) (call $kw_prog_yield))
        (br $ok))
      (unreachable))
    (call $to_program)
    (drop (i32.atomic.rmw.or $p (i32.const 16) (global.get $me)))
    (global.set $sp (local.get $s))
    (global.set $tp (local.get $t))
    (global.set $leaving (local.get $l))
    (global.set $frame (local.get $f))
    (global.set $asks (local.get $a))
    (global.set $landing (local.get $n))
    (i32.const @FUEL@))
  ;; Does CPU $cpu run this program?
  (func $runs (param $cpu i32) (result i32)
    (i32.eq (i32.atomic.load $k offset=16 (i32.add (global.get $cpus) (i32.shl (local.get $cpu) (i32.const 7)))) (global.get $self)))
  ;; Other CPUs' bits in the word: until those look at it too, this one is here again and again. Of a CPU that does not
  ;; run this program any more nobody would take the bit away. (If it has begun to meanwhile, the bit may have been meant.)
  (func $others (param $w i32)
    (local $cpu i32) (local $bit i32)
    (loop $next
      (if (local.get $w)
        (then
          (local.set $cpu (i32.ctz (local.get $w)))
          (local.set $bit (i32.shl (i32.const 1) (local.get $cpu)))
          (if (i32.eqz (call $runs (local.get $cpu)))
            (then
              (drop (i32.atomic.rmw.and $p (i32.const 16) (i32.xor (local.get $bit) (i32.const -1))))
              (if (call $runs (local.get $cpu)) (then (drop (i32.atomic.rmw.or $p (i32.const 16) (local.get $bit)))))))
          (local.set $w (i32.and (local.get $w) (i32.sub (local.get $w) (i32.const 1))))
          (br $next)))))
  (func $back (param $r i64)
    (global.set $sp (i64.load $k (global.get $cpu)))
    (global.set $tp (i64.load $k offset=8 (global.get $cpu)))
    (call $to_program)
    (if (i64.eq (local.get $r) (i64.const 0x8000000000000001))
      (then
        (global.set $landing (i32.const 1))
        (throw_ref (global.get $thrown)))))
)
