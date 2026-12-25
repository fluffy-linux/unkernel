;; SPDX-License-Identifier: MIT
;; Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
;; One loop or recursion per WebAssembly feature, for test/wasm-preempt.ts and
;; test/wasm-programs.ts: each function returns a number that comes out the
;; same whether or not the module was rewritten (js/core/prog-preempt.ts).
;; _start stores them all from address 1024 on and writes them to stdout.
(module
  (type $f (func (param i32 i32) (result i32)))
  (type $pair (struct (field $a (mut i32)) (field $b (mut i64))))
  (type $list (array (mut i32)))
  (type $bytes (array (mut i8)))
  (import "wasi_snapshot_preview1" "fd_write" (func $fd_write (param i32 i32 i32 i32) (result i32)))
  (memory $m (export "memory") 40)
  (memory $n 40)
  (table $t 16 funcref)
  (tag $e (param i32))
  (global $started (mut i32) (i32.const 0))
  (data $d "0123456789abcdef")
  (data $gone "x")
  (elem $s func $even $odd $add)
  (elem declare func $down)
  (start $init)
  (func $init (global.set $started (i32.add (global.get $started) (i32.const 1))))
  (func $add (type $f) (i32.add (local.get 0) (local.get 1)))

  ;; Tail calls: a million deep, direct and indirect.
  (func $even (type $f) (if (result i32) (local.get 0) (then (return_call $odd (i32.sub (local.get 0) (i32.const 1)) (local.get 1))) (else (local.get 1))))
  (func $odd (type $f) (if (result i32) (local.get 0)
    (then (return_call_indirect $t (type $f) (i32.sub (local.get 0) (i32.const 1)) (i32.add (local.get 1) (i32.const 3)) (i32.const 0))) (else (i32.const -1))))
  (func $down (type $f) (if (result i32) (local.get 0)
    (then (return_call_ref $f (i32.sub (local.get 0) (i32.const 1)) (i32.xor (local.get 1) (local.get 0)) (ref.func $down))) (else (local.get 1))))
  (func $tail (export "tail") (result i32)
    (table.init $t $s (i32.const 0) (i32.const 0) (i32.const 3))
    (i32.add (call $even (i32.const 1000000) (i32.const 5)) (call_ref $f (i32.const 1000000) (i32.const 9) (ref.func $down))))

  ;; An exception thrown through frames, caught in a loop, with old and new instructions.
  (func $thrower (param $n i32) (if (i32.rem_u (local.get $n) (i32.const 3)) (then (throw $e (local.get $n)))))
  (func $legacy (export "legacy") (result i32) (local $i i32) (local $sum i32)
    (loop $l
      (try
        (do (call $thrower (local.get $i)) (local.set $sum (i32.add (local.get $sum) (i32.const 7))))
        (catch $e (local.set $sum (i32.add (local.get $sum)))
          (try (do (try (do (call $thrower (local.get $i))) (delegate 0))) (catch_all (local.set $sum (i32.mul (local.get $sum) (i32.const 3)))))))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 3000))))
    (local.get $sum))
  (func $exnref (export "exnref") (result i32) (local $i i32) (local $sum i32)
    (loop $l
      (block $done
        (local.set $sum (i32.add (local.get $sum)
          (block $caught (result i32)
            (try_table (catch $e $caught) (call $thrower (local.get $i)))
            (br $done)))))
      (drop (block $any (result exnref)
        (try_table (catch_all_ref $any) (call $thrower (local.get $i)))
        (ref.null exn)))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 3000))))
    (local.get $sum))

  (func $simd (export "simd") (result i32) (local $i i32) (local $v v128) (local $w v128)
    (local.set $w (v128.const i32x4 1 2 3 4))
    (loop $l
      (local.set $v (i32x4.add (i32x4.mul (local.get $v) (i32x4.splat (i32.const 31))) (local.get $w)))
      (local.set $w (i8x16.shuffle 4 5 6 7 0 1 2 3 28 29 30 31 24 25 26 27 (local.get $w) (local.get $v)))
      (v128.store offset=16 align=4 (i32.and (local.get $i) (i32.const 0xff0)) (local.get $v))
      (local.set $w (v128.load8_lane offset=17 15 (i32.and (local.get $i) (i32.const 0xff0)) (local.get $w)))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 100000))))
    (i32.xor (i32x4.extract_lane 0 (local.get $v)) (i32x4.extract_lane 3 (i32x4.relaxed_trunc_f32x4_s (f32x4.convert_i32x4_u (local.get $w))))))

  ;; On a memory that is not shared.
  (func $atomics (export "atomics") (result i32) (local $i i32)
    (i32.store (i32.const 8192) (i32.const 0))
    (loop $l
      (drop (i32.atomic.rmw.add (i32.const 8192) (i32.const 3)))
      (drop (i32.atomic.rmw8.cmpxchg_u (i32.const 8193) (i32.const 1) (i32.const 0)))
      (atomic.fence)
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 100000))))
    (i32.add (i32.atomic.load (i32.const 8192)) (memory.atomic.notify (i32.const 8192) (i32.const 1))))

  ;; A loop with parameters, and one never left but by br_table.
  (func $divmod (param i32 i32) (result i32 i32) (i32.div_u (local.get 0) (local.get 1)) (i32.rem_u (local.get 0) (local.get 1)))
  (func $values (export "values") (result i32) (local $q i32) (local $r i32) (local $n i32)
    (i32.const 1) (i32.const 1000000)
    (loop $l (param i32 i32) (result i32)
      (local.set $n)
      (call $divmod (i32.add (i32.const 77777) (local.get $n)) (i32.const 10))
      (local.set $r)
      (i32.xor)
      (i32.sub (local.get $n) (i32.const 1))
      (br_if $l (local.get $n))
      (drop))
    (local.set $q)
    (loop $sw
      (local.set $q (i32.add (local.get $q) (i32.const 1)))
      (block $out (block $b (block $a (br_table $a $b $sw $out (i32.and (local.get $q) (i32.const 3))))
        (local.set $r (i32.add (local.get $r) (i32.const 1))) (br $sw))
        (br_if $sw (i32.lt_u (local.get $r) (i32.const 100000))))
      (br_if $sw (i32.lt_u (local.get $r) (i32.const 100000))))
    (i32.add (local.get $q) (local.get $r)))

  (func $gc (export "gc") (result i32) (local $i i32) (local $sum i32) (local $p (ref null $pair)) (local $x eqref) (local $l (ref null $list))
    (local.set $l (array.new $list (i32.const 3) (i32.const 1000)))
    (loop $l
      (local.set $p (struct.new $pair (local.get $i) (i64.const 5)))
      (struct.set $pair $b (local.get $p) (i64.extend_i32_u (struct.get $pair $a (local.get $p))))
      (local.set $x (if (result eqref) (i32.and (local.get $i) (i32.const 1)) (then (local.get $p)) (else (ref.i31 (local.get $i)))))
      (local.set $sum (i32.add (local.get $sum)
        (block $int (result i32)
          (drop (block $is (result (ref $pair))
            (br $int (i31.get_u (ref.cast (ref i31) (br_on_cast $is eqref (ref $pair) (local.get $x)))))))
          (i32.wrap_i64 (struct.get $pair $b (local.get $p))))))
      (array.set $list (local.get $l) (i32.rem_u (local.get $i) (i32.const 1000)) (local.get $sum))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 100000))))
    (array.copy $list $list (local.get $l) (i32.const 1) (local.get $l) (i32.const 0) (i32.const 900))
    (array.fill $list (local.get $l) (i32.const 0) (i32.const 11) (i32.const 1))
    (i32.add (array.len (array.new_data $bytes $d (i32.const 0) (i32.const 16)))
      (i32.add (array.get $list (local.get $l) (i32.const 0)) (array.get $list (local.get $l) (i32.const 777)))))

  ;; Ranges larger than what is done in one go: overlapping both ways, to and from the other memory.
  (func $hash (result i32) (local $i i32) (local $h i32)
    (loop $l
      (local.set $h (i32.add (i32.mul (local.get $h) (i32.const 31)) (i32.load (local.get $i))))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 4))) (i32.const 2621440))))
    (local.get $h))
  (func $bulk (export "bulk") (result i32) (local $i i32) (local $h i32) (local $x i32)
    (memory.fill (i32.const 0) (i32.const 0x5a) (memory.size))
    (memory.fill (i32.const 70001) (i32.const 0x1a7) (i32.mul (memory.size) (i32.const 50000)))
    (local.set $x (i32.const 1))
    (loop $l
      (i32.store8 (local.get $i) (local.tee $x (i32.add (i32.mul (local.get $x) (i32.const 1103515245)) (i32.const 12345))))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 13))) (i32.const 2621440))))
    (memory.copy (i32.const 100) (i32.const 300) (i32.mul (memory.size) (i32.const 40000)))
    (local.set $h (call $hash))
    (memory.copy (i32.const 1000001) (i32.const 4) (i32.mul (memory.size) (i32.const 32777)))
    (local.set $h (i32.xor (i32.mul (local.get $h) (i32.const 7)) (call $hash)))
    (memory.copy $n $m (i32.const 9) (i32.const 77) (i32.mul (memory.size) (i32.const 60000)))
    (memory.copy $m $n (i32.const 555) (i32.const 0) (i32.mul (memory.size) (i32.const 64000)))
    (memory.copy (i32.const 2000000) (i32.const 1000000) (i32.mul (memory.size) (i32.const 6554))) ;; exactly one piece and a bit
    (memory.init $d (i32.const 3) (i32.const 2) (i32.const 9))
    (data.drop $gone)
    (i32.xor (i32.mul (local.get $h) (i32.const 7)) (call $hash)))

  (func $_start (export "_start") (local $i i32)
    ;; bulk last but first stored: it writes over everything.
    (local $a i32) (local $b i32) (local $c i32) (local $d i32) (local $e i32) (local $f i32) (local $g i32) (local $h i32)
    (local.set $a (call $tail)) (local.set $b (call $legacy)) (local.set $c (call $exnref)) (local.set $d (call $simd))
    (local.set $e (call $atomics)) (local.set $f (call $values)) (local.set $g (call $gc)) (local.set $h (call $bulk))
    (i32.store offset=1024 (i32.const 0) (local.get $a)) (i32.store offset=1028 (i32.const 0) (local.get $b))
    (i32.store offset=1032 (i32.const 0) (local.get $c)) (i32.store offset=1036 (i32.const 0) (local.get $d))
    (i32.store offset=1040 (i32.const 0) (local.get $e)) (i32.store offset=1044 (i32.const 0) (local.get $f))
    (i32.store offset=1048 (i32.const 0) (local.get $g)) (i32.store offset=1052 (i32.const 0) (local.get $h))
    (i32.store offset=1056 (i32.const 0) (global.get $started))
    ;; In hexadecimal, a line.
    (loop $l
      (i32.store8 offset=2048 (local.get $i)
        (i32.add (local.tee $a (i32.and (i32.shr_u (i32.load offset=1024 (i32.and (i32.shr_u (local.get $i) (i32.const 1)) (i32.const 0x3c)))
          (i32.shl (i32.sub (i32.const 7) (i32.and (local.get $i) (i32.const 7))) (i32.const 2))) (i32.const 15)))
          (select (i32.const 48) (i32.const 87) (i32.lt_u (local.get $a) (i32.const 10)))))
      (br_if $l (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 72))))
    (i32.store8 (i32.const 2120) (i32.const 10))
    (i32.store (i32.const 1100) (i32.const 2048))
    (i32.store (i32.const 1104) (i32.const 73))
    (drop (call $fd_write (i32.const 1) (i32.const 1100) (i32.const 1) (i32.const 1108))))
)
