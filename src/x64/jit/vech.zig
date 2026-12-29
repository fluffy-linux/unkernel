// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa
//
// vec_h (ops_h.zig) compiled: a memory operand's checks inline (a TLB miss,
// a page crossing, a misaligned legacy operand or RFLAGS.AC hand back
// before anything changes), then a direct call
// of ops_h.jitVecH, which runs the reference's own code on the registers in
// memory and returns 1, changing nothing, when a float form has an MXCSR
// exception unmasked or an element of a masked move or gather misses the
// TLB (they pass their linear address, compiled code checking only the
// segment). LDMXCSR and STMXCSR are inline.
const std = @import("std");
const ops = @import("../ops.zig");
const oh = ops.vh;
const state = @import("../state.zig");
const jc = @import("../../emu/jitcore.zig");
const jit = @import("emit.zig");
const cm = @import("common.zig");
const vec = @import("vec.zig");
const Op = ops.Op;
const Use = jit.Use;
const Emit = jit.Emit;
const At = jit.At;
const W = jc.W;
const S = cm.S;
const Src = vec.Src;

const mxcsr_off: u64 = @offsetOf(state.Regs, "mxcsr");

// Wasm SIMD opcodes used by the inline vec_h forms (not in cm.S).
const V = struct {
    const i32x4_lt_u = 0x3a;
    const i32x4_ge_u = 0x40;
    const f32x4_eq = 0x41;
    const f64x2_eq = 0x47;
    const v128_any_true = 0x53;
    const v128_load64_zero = 0x5d;
    const f64x2_promote_low_f32x4 = 0x5f;
    const i16x8_extadd_pairwise_i8x16_u = 0x7d;
    const i32x4_bitmask = 0xa4;
    const i32x4_extend_low_i16x8_u = 0xa9;
    const i32x4_extend_high_i16x8_u = 0xaa;
    const i64x2_bitmask = 0xc4;
    const f32x4_add = 0xe4;
    const f32x4_sub = 0xe5;
    const f32x4_mul = 0xe6;
    const f64x2_add = 0xf0;
    const f64x2_sub = 0xf1;
    const f64x2_mul = 0xf2;
    const f32x4_convert_i32x4_s = 0xfa;
};

const q_r0 = cm.l_q;
const q_r1 = cm.l_q + 1;
const q_a = cm.l_q + 2;
const q_b = cm.l_q + 3;
const q_t = cm.l_q + 4;
const q_u = cm.l_q + 5;
const mem_src: Src = .{ .lo = cm.l_q + 6, .hi = cm.l_q + 7 };
const w_rng = cm.l_w + 6;

/// The registers the call reads (GPRs: `read`, vector: `vread`) and writes.
pub fn usage(o: Op) Use {
    const f = oh.F.of(o);
    const d: u8 = f.d;
    const a: u8 = if (f.vex) f.vvvv else f.d;
    const b: u16 = if (f.mem) 0 else cm.vbit(f.rm);
    var u: Use = switch (f.k) {
        .pclmul, .dpps, .dppd, .mpsadbw, .approx, .phaddsub => .{ .vread = cm.vbit(a) | cm.vbit(d) | b, .vwrite = cm.vbit(d) },
        .sha1rnds4, .sha1nexte, .sha1msg1, .sha1msg2, .aeskeygen, .phminpos, .cvtph2ps => .{ .vread = cm.vbit(d) | b, .vwrite = cm.vbit(d) },
        .pcmpestrm, .pcmpestri, .pcmpistrm, .pcmpistri => blk: {
            const explicit = f.k == .pcmpestrm or f.k == .pcmpestri;
            const mask = f.k == .pcmpestrm or f.k == .pcmpistrm;
            break :blk .{
                .read = if (explicit) cm.xbit(state.RAX) | cm.xbit(state.RDX) else 0,
                .write = if (mask) 0 else cm.xbit(state.RCX),
                .vread = cm.vbit(d) | b | (if (mask) cm.vbit(0) else 0),
                .vwrite = if (mask) cm.vbit(0) else 0,
                .flags_read = true,
                .flags_write = true,
            };
        },
        .cvtps2ph => .{ .vread = cm.vbit(d) | b, .vwrite = b },
        .maskload_ps, .maskload_pd, .maskload_dq => .{ .vread = cm.vbit(f.vvvv) | cm.vbit(d), .vwrite = cm.vbit(d) },
        .maskstore_ps, .maskstore_pd, .maskstore_dq => .{ .vread = cm.vbit(f.vvvv) | cm.vbit(d) },
        .maskmovdqu => .{ .vread = cm.vbit(d) | cm.vbit(f.rm) },
        .gather => .{ .vread = cm.vbit(d) | cm.vbit(f.vvvv) | cm.vbit(oh.vidx(o)), .vwrite = cm.vbit(d) | cm.vbit(f.vvvv) },
        .ldmxcsr, .stmxcsr => .{},
    };
    if (f.mem) u.add(jit.mem.memAddrUse(o).with(.{ .flags_read = true }));
    return u;
}

fn masked(k: oh.Kind) bool {
    return switch (k) {
        .maskload_ps, .maskload_pd, .maskload_dq, .maskstore_ps, .maskstore_pd, .maskstore_dq, .maskmovdqu => true,
        else => false,
    };
}

fn storeGpr(e: *Emit, n: u8) void {
    cm.xAddr(e);
    e.get(cm.localGpr(n));
    e.mem(W.i64_store, 3, cm.gprOff(n));
}

fn loadGpr(e: *Emit, n: u8) void {
    cm.xAddr(e);
    e.mem(W.i64_load, 3, cm.gprOff(n));
    e.set(cm.localGpr(n));
}

fn splat32(e: *Emit, v: u32) void {
    const x: u64 = v;
    cm.k128(e, x | (x << 32), x | (x << 32));
}

fn splat64(e: *Emit, v: u64) void {
    cm.k128(e, v, v);
}

fn writeDst(e: *Emit, dst: u8, is_vex: bool, is_256: bool) void {
    e.get(q_r0);
    e.set(cm.vloLoc(dst));
    if (is_256) {
        e.get(q_r1);
        e.set(cm.vhiLoc(dst));
    } else if (is_vex) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(dst));
    }
}

/// Load a 16- or 32-byte memory operand into `mem_src`, or return register `f.rm`.
fn loadVecSrc(e: *Emit, o: Op, f: oh.F, address: Op, at: At, is_256: bool) Src {
    if (!f.mem) return vec.regSrc(f.rm);
    const n: u64 = if (is_256) 32 else 16;
    const align_mask: u64 = if ((o.aux & 0x40) != 0) 15 else 0;
    const off = jit.mem.vecOperand(e, address, at, n, align_mask);
    if (is_256) {
        if (e.mem32) e.op(W.i64_ext_u);
        e.set(cm.l_t);
        e.get(cm.l_t);
        e.addr();
        e.vop(S.v128_load);
        e.uleb(0);
        e.uleb(off);
        e.set(mem_src.lo);
        e.get(cm.l_t);
        e.addr();
        e.vop(S.v128_load);
        e.uleb(0);
        e.uleb(off + 16);
        e.set(mem_src.hi);
    } else {
        e.vop(S.v128_load);
        e.uleb(0);
        e.uleb(off);
        e.set(mem_src.lo);
    }
    return mem_src;
}

/// All 4 i32 lanes of the mask on the stack are nonzero -> AND into `w_rng`.
fn acc32(e: *Emit, first: bool) void {
    e.vop(V.i32x4_bitmask);
    e.k32(15);
    e.op(W.i32_eq);
    if (!first) {
        e.get(w_rng);
        e.op(W.i32_and);
    }
    e.set(w_rng);
}

/// Both i64 lanes of the mask on the stack are nonzero -> AND into `w_rng`.
fn acc64(e: *Emit, first: bool) void {
    e.vop(V.i64x2_bitmask);
    e.k32(3);
    e.op(W.i32_eq);
    if (!first) {
        e.get(w_rng);
        e.op(W.i32_and);
    }
    e.set(w_rng);
}

/// Finite non-denormal f32 lanes (zero or normal, exp in 1..254).
fn okInput32(e: *Emit, l: u32) void {
    e.get(l);
    splat32(e, 0x7fff_ffff);
    e.vop(S.v128_and);
    e.tee(q_u);
    splat32(e, 0x0080_0000);
    e.vop(S.i32x4_sub);
    splat32(e, 0x7f00_0000);
    e.vop(V.i32x4_lt_u);
    e.get(q_u);
    cm.k128(e, 0, 0);
    e.vop(S.i32x4_eq);
    e.vop(S.v128_or);
}

/// Normal f32 result away from edge binades (exp in 2..253).
fn safeResult32(e: *Emit, l: u32) void {
    e.get(l);
    splat32(e, 0x7fff_ffff);
    e.vop(S.v128_and);
    splat32(e, 0x0100_0000);
    e.vop(S.i32x4_sub);
    splat32(e, 0x7e00_0000);
    e.vop(V.i32x4_lt_u);
}

fn isZero32(e: *Emit, l: u32) void {
    e.get(l);
    splat32(e, 0x7fff_ffff);
    e.vop(S.v128_and);
    cm.k128(e, 0, 0);
    e.vop(S.i32x4_eq);
}

/// Finite non-denormal f64 lanes (zero or normal, exp in 1..2046).
fn okInput64(e: *Emit, l: u32) void {
    e.get(l);
    splat64(e, 0x7fff_ffff_ffff_ffff);
    e.vop(S.v128_and);
    e.tee(q_u);
    splat64(e, 0x000f_ffff_ffff_ffff);
    e.vop(S.i64x2_gt_s);
    splat64(e, 0x7ff0_0000_0000_0000);
    e.get(q_u);
    e.vop(S.i64x2_gt_s);
    e.vop(S.v128_and);
    e.get(q_u);
    cm.k128(e, 0, 0);
    e.vop(S.i64x2_eq);
    e.vop(S.v128_or);
}

/// Normal f64 result away from edge binades (exp in 2..2045).
fn safeResult64(e: *Emit, l: u32) void {
    e.get(l);
    splat64(e, 0x7fff_ffff_ffff_ffff);
    e.vop(S.v128_and);
    e.tee(q_u);
    splat64(e, 0x001f_ffff_ffff_ffff);
    e.vop(S.i64x2_gt_s);
    splat64(e, 0x7fe0_0000_0000_0000);
    e.get(q_u);
    e.vop(S.i64x2_gt_s);
    e.vop(S.v128_and);
}

fn isZero64(e: *Emit, l: u32) void {
    e.get(l);
    splat64(e, 0x7fff_ffff_ffff_ffff);
    e.vop(S.v128_and);
    cm.k128(e, 0, 0);
    e.vop(S.i64x2_eq);
}

fn productEq32(e: *Emit, x: u32, y: u32, z: u32) void {
    const hi_pair = [16]u8{ 8, 9, 10, 11, 12, 13, 14, 15, 8, 9, 10, 11, 12, 13, 14, 15 };
    for (0..2) |p| {
        for ([_]u32{ x, y }) |l| {
            e.get(l);
            if (p == 1) {
                e.get(l);
                e.vop(S.i8x16_shuffle);
                e.ops(&hi_pair);
            }
            e.vop(V.f64x2_promote_low_f32x4);
        }
        e.vop(V.f64x2_mul);
        e.get(z);
        if (p == 1) {
            e.get(z);
            e.vop(S.i8x16_shuffle);
            e.ops(&hi_pair);
        }
        e.vop(V.f64x2_promote_low_f32x4);
        e.vop(V.f64x2_eq);
    }
    e.vop(S.v128_and);
}

/// Knuth TwoSum exactness check for r = a + b in f32x4 or f64x2, using `scratch`.
fn twoSumExact(e: *Emit, a: u32, b: u32, r: u32, scratch: u32, wide: bool) void {
    const sub: u32 = if (wide) V.f64x2_sub else V.f32x4_sub;
    const add: u32 = if (wide) V.f64x2_add else V.f32x4_add;
    e.get(r);
    e.get(a);
    e.vop(sub);
    e.set(scratch);
    e.get(a);
    e.get(r);
    e.get(scratch);
    e.vop(sub);
    e.vop(sub);
    e.get(b);
    e.get(scratch);
    e.vop(sub);
    e.vop(add);
    cm.k128(e, 0, 0);
    e.vop(if (wide) V.f64x2_eq else V.f32x4_eq);
}

/// VCVTPH2PS (128/256-bit, reg/mem): exact for ±0, all subnormals, all
/// normals, ±Inf and all QNaNs regardless of MXCSR; SNaN falls back to jitVecH.
fn emitCvtph2ps(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const is_256 = f.l == 1;
    var src_loc: u32 = cm.vloLoc(f.rm);
    if (f.mem) {
        const off = jit.mem.vecOperand(e, address, at, if (is_256) 16 else 8, 0);
        e.vop(if (is_256) S.v128_load else V.v128_load64_zero);
        e.uleb(0);
        e.uleb(off);
        e.set(mem_src.lo);
        src_loc = mem_src.lo;
    }
    // Check SNaN (0x7c01..0x7dff) on every active lane before modifying dst.
    e.get(src_loc);
    e.vop(V.i32x4_extend_low_i16x8_u);
    e.tee(q_a);
    splat32(e, 0x7fff);
    e.vop(S.v128_and);
    e.tee(q_t);
    splat32(e, 0x7c01);
    e.vop(S.i32x4_sub);
    splat32(e, 0x01ff);
    e.vop(V.i32x4_lt_u);
    if (is_256) {
        e.get(src_loc);
        e.vop(V.i32x4_extend_high_i16x8_u);
        e.tee(q_b);
        splat32(e, 0x7fff);
        e.vop(S.v128_and);
        e.tee(q_u);
        splat32(e, 0x7c01);
        e.vop(S.i32x4_sub);
        splat32(e, 0x01ff);
        e.vop(V.i32x4_lt_u);
        e.vop(S.v128_or);
    }
    e.vop(V.v128_any_true);
    e.open(W.@"if", W.void_t);
    emitSlow(e, o, f, address, at);
    e.op(W.@"else");
    // Convert 4 lanes in (h_loc, mag_loc) -> dst_loc.
    for (0..(if (is_256) @as(usize, 2) else 1)) |half| {
        const h_loc: u32 = if (half == 0) q_a else q_b;
        const mag_loc: u32 = if (half == 0) q_t else q_u;
        const out_loc: u32 = if (half == 0) q_r0 else q_r1;
        // sign = (h & 0x8000) << 16
        e.get(h_loc);
        splat32(e, 0x8000);
        e.vop(S.v128_and);
        e.k32(16);
        e.vop(S.i32x4_shl);
        // subnormal / zero: f32(mag) * 2^-24 (exact for 0..0x3ff)
        e.get(mag_loc);
        e.vop(V.f32x4_convert_i32x4_s);
        splat32(e, 0x3380_0000);
        e.vop(V.f32x4_mul);
        // normal / Inf / QNaN: (mag << 13) + 0x3800_0000 + ((mag >= 0x7c00) & 0x3800_0000)
        e.get(mag_loc);
        e.k32(13);
        e.vop(S.i32x4_shl);
        splat32(e, 0x3800_0000);
        e.vop(S.i32x4_add);
        e.get(mag_loc);
        splat32(e, 0x7c00);
        e.vop(V.i32x4_ge_u);
        splat32(e, 0x3800_0000);
        e.vop(S.v128_and);
        e.vop(S.i32x4_add);
        // select subnormal/zero when mag < 0x0400
        e.get(mag_loc);
        splat32(e, 0x0400);
        e.vop(V.i32x4_lt_u);
        e.vop(S.v128_bitselect);
        e.vop(S.v128_or);
        e.set(out_loc);
    }
    writeDst(e, f.d, true, is_256);
    e.close();
}

/// VCVTPS2PH (128/256-bit, reg/mem) for RNE (imm[2]=1 or imm[1:0]=0) and
/// RTZ (imm[2:0]=3): inline for ±0 and normals that round to a finite normal
/// FP16 without overflow/underflow; returns false for RDN/RUP.
fn emitCvtps2ph(e: *Emit, o: Op, f: oh.F, address: Op, at: At) bool {
    const rne = (f.imm & 4) != 0 or (f.imm & 3) == 0;
    const rtz = (f.imm & 4) == 0 and (f.imm & 3) == 3;
    if (!rne and !rtz) return false;
    const is_256 = f.l == 1;
    // Max normal magnitude that does not round into FP16 Inf:
    // RNE: < 0x477f_f000 (65520.0 ties to odd -> Inf); RTZ: < 0x4780_0000.
    const range_span: u32 = if (rne) (0x477f_f000 - 0x3880_0000) else (0x4780_0000 - 0x3880_0000);

    vec.mxcsrFast(e);
    for (0..(if (is_256) @as(usize, 2) else 1)) |half| {
        const x_loc: u32 = if (half == 0) cm.vloLoc(f.d) else cm.vhiLoc(f.d);
        const out_loc: u32 = if (half == 0) q_r0 else q_r1;
        // mag = x & 0x7fff_ffff
        e.get(x_loc);
        splat32(e, 0x7fff_ffff);
        e.vop(S.v128_and);
        e.tee(q_a);
        // is_norm = (mag - 0x3880_0000) <u range_span
        splat32(e, 0x3880_0000);
        e.vop(S.i32x4_sub);
        splat32(e, range_span);
        e.vop(V.i32x4_lt_u);
        e.tee(q_b);
        // ok = is_norm | (mag == 0)
        e.get(q_a);
        cm.k128(e, 0, 0);
        e.vop(S.i32x4_eq);
        e.vop(S.v128_or);
        acc32(e, half == 0);
        // accumulate low-13-bit inexactness mask across halves in q_u
        e.get(q_a);
        splat32(e, 0x1fff);
        e.vop(S.v128_and);
        if (half == 1) {
            e.get(q_u);
            e.vop(S.v128_or);
        }
        e.set(q_u);

        // h_mag = ((mag - 0x3800_0000) + round_bias) >> 13
        e.get(q_a);
        splat32(e, 0x3800_0000);
        e.vop(S.i32x4_sub);
        if (rne) {
            splat32(e, 0x0fff);
            e.vop(S.i32x4_add);
            e.get(q_a);
            e.k32(13);
            e.vop(S.i32x4_shr_u);
            splat32(e, 1);
            e.vop(S.v128_and);
            e.vop(S.i32x4_add);
        }
        e.k32(13);
        e.vop(S.i32x4_shr_u);
        e.get(q_b);
        e.vop(S.v128_and);
        // sign = (x >> 16) & 0x8000
        e.get(x_loc);
        e.k32(16);
        e.vop(S.i32x4_shr_u);
        splat32(e, 0x8000);
        e.vop(S.v128_and);
        e.vop(S.v128_or);
        e.set(out_loc);
    }
    // Check MXCSR fast & range & (PE already set or no lane inexact)
    e.get(w_rng);
    e.op(W.i32_and);
    e.get(vec.fp_mxcsr);
    e.k32(5);
    e.op(W.i32_shr_u);
    e.k32(1);
    e.op(W.i32_and);
    e.get(q_u);
    e.vop(V.v128_any_true);
    e.op(W.i32_eqz);
    e.op(W.i32_or);
    e.op(W.i32_and);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    emitSlow(e, o, f, address, at);
    e.op(W.@"else");
    // Pack 4 (or 8) u16s from low 16 bits of each i32 lane.
    e.get(q_r0);
    if (is_256) e.get(q_r1) else cm.k128(e, 0, 0);
    e.vop(S.i8x16_shuffle);
    e.ops(&.{ 0, 1, 4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28, 29 });
    e.set(q_r0);

    if (f.mem) {
        const off = jit.mem.storeOperand(e, address, at, if (is_256) 16 else 8);
        if (is_256) {
            e.get(q_r0);
            e.vop(S.v128_store);
            e.uleb(0);
            e.uleb(off);
        } else {
            e.get(q_r0);
            e.vlane(S.i64x2_extract_lane, 0);
            e.mem(W.i64_store, 0, off);
        }
    } else {
        e.get(q_r0);
        e.set(cm.vloLoc(f.rm));
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.rm));
    }
    e.close();
    return true;
}

fn laneMask32(m: u8) struct { lo: u64, hi: u64 } {
    var lo: u64 = 0;
    var hi: u64 = 0;
    if ((m & 1) != 0) lo |= 0x0000_0000_ffff_ffff;
    if ((m & 2) != 0) lo |= 0xffff_ffff_0000_0000;
    if ((m & 4) != 0) hi |= 0x0000_0000_ffff_ffff;
    if ((m & 8) != 0) hi |= 0xffff_ffff_0000_0000;
    return .{ .lo = lo, .hi = hi };
}

fn emitDpps(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const is_256 = f.vex and f.l == 1;
    const a_reg: u8 = if (f.vex) f.vvvv else f.d;
    const b = loadVecSrc(e, o, f, address, at, is_256);
    const src_mask: u8 = (f.imm >> 4) & 0xf;
    const dst_mask: u8 = f.imm & 0xf;
    if (src_mask == 0) {
        cm.k128(e, 0, 0);
        e.set(q_r0);
        if (is_256) {
            cm.k128(e, 0, 0);
            e.set(q_r1);
        }
        writeDst(e, f.d, f.vex, is_256);
        return;
    }
    const sm = laneMask32(src_mask);
    const dm = laneMask32(dst_mask);
    const shuf_p02 = [16]u8{ 0, 1, 2, 3, 8, 9, 10, 11, 0, 1, 2, 3, 8, 9, 10, 11 };
    const shuf_p13 = [16]u8{ 4, 5, 6, 7, 12, 13, 14, 15, 4, 5, 6, 7, 12, 13, 14, 15 };
    const shuf_sw = [16]u8{ 4, 5, 6, 7, 0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3 };

    vec.mxcsrFast(e);
    for (0..(if (is_256) @as(usize, 2) else 1)) |half| {
        const a_loc = if (half == 0) cm.vloLoc(a_reg) else cm.vhiLoc(a_reg);
        const b_loc = if (half == 0) b.lo else b.hi;
        const out_loc: u32 = if (half == 0) q_r0 else q_r1;

        e.get(a_loc);
        if (src_mask != 0xf) {
            cm.k128(e, sm.lo, sm.hi);
            e.vop(S.v128_and);
        }
        e.set(q_a);
        e.get(b_loc);
        if (src_mask != 0xf) {
            cm.k128(e, sm.lo, sm.hi);
            e.vop(S.v128_and);
        }
        e.set(q_b);

        // q_t = prod[0..3] = a * b
        e.get(q_a);
        e.get(q_b);
        e.vop(V.f32x4_mul);
        e.set(q_t);

        okInput32(e, q_a);
        okInput32(e, q_b);
        e.vop(S.v128_and);
        safeResult32(e, q_t);
        isZero32(e, q_t);
        isZero32(e, q_a);
        isZero32(e, q_b);
        e.vop(S.v128_or);
        e.vop(S.v128_and);
        e.vop(S.v128_or);
        e.vop(S.v128_and);
        acc32(e, half == 0);

        e.get(vec.fp_mxcsr);
        e.k32(0x20);
        e.op(W.i32_and);
        e.op(W.i32_eqz);
        e.open(W.@"if", W.void_t);
        productEq32(e, q_a, q_b, q_t);
        acc64(e, false);
        e.close();

        // s01 = p0 + p1, s23 = p2 + p3
        e.get(q_t);
        e.get(q_t);
        e.vop(S.i8x16_shuffle);
        e.ops(&shuf_p02);
        e.set(q_a);
        e.get(q_t);
        e.get(q_t);
        e.vop(S.i8x16_shuffle);
        e.ops(&shuf_p13);
        e.set(q_b);
        e.get(q_a);
        e.get(q_b);
        e.vop(V.f32x4_add);
        e.set(q_u);

        safeResult32(e, q_u);
        isZero32(e, q_u);
        e.vop(S.v128_or);
        acc32(e, false);

        e.get(vec.fp_mxcsr);
        e.k32(0x20);
        e.op(W.i32_and);
        e.op(W.i32_eqz);
        e.open(W.@"if", W.void_t);
        twoSumExact(e, q_a, q_b, q_u, q_t, false);
        acc32(e, false);
        e.close();

        // sum = s01 + s23 (all 4 lanes hold sum)
        e.get(q_u);
        e.set(q_a);
        e.get(q_u);
        e.get(q_u);
        e.vop(S.i8x16_shuffle);
        e.ops(&shuf_sw);
        e.set(q_b);
        e.get(q_a);
        e.get(q_b);
        e.vop(V.f32x4_add);
        e.set(q_u);

        safeResult32(e, q_u);
        isZero32(e, q_u);
        e.vop(S.v128_or);
        acc32(e, false);

        e.get(vec.fp_mxcsr);
        e.k32(0x20);
        e.op(W.i32_and);
        e.op(W.i32_eqz);
        e.open(W.@"if", W.void_t);
        twoSumExact(e, q_a, q_b, q_u, q_t, false);
        acc32(e, false);
        e.close();

        if (dst_mask == 0) {
            cm.k128(e, 0, 0);
        } else {
            e.get(q_u);
            if (dst_mask != 0xf) {
                cm.k128(e, dm.lo, dm.hi);
                e.vop(S.v128_and);
            }
        }
        e.set(out_loc);
    }
    e.get(w_rng);
    e.op(W.i32_and);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    emitSlow(e, o, f, address, at);
    e.op(W.@"else");
    writeDst(e, f.d, f.vex, is_256);
    e.close();
}

fn emitDppd(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const a_reg: u8 = if (f.vex) f.vvvv else f.d;
    const b = loadVecSrc(e, o, f, address, at, false);
    const src_mask: u8 = (f.imm >> 4) & 3;
    const dst_mask: u8 = f.imm & 3;
    if (src_mask == 0) {
        cm.k128(e, 0, 0);
        e.set(q_r0);
        writeDst(e, f.d, f.vex, false);
        return;
    }
    const sm_lo: u64 = if ((src_mask & 1) != 0) ~@as(u64, 0) else 0;
    const sm_hi: u64 = if ((src_mask & 2) != 0) ~@as(u64, 0) else 0;
    const dm_lo: u64 = if ((dst_mask & 1) != 0) ~@as(u64, 0) else 0;
    const dm_hi: u64 = if ((dst_mask & 2) != 0) ~@as(u64, 0) else 0;
    const swap64 = [16]u8{ 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7 };

    vec.mxcsrFast(e);
    e.get(cm.vloLoc(a_reg));
    if (src_mask != 3) {
        cm.k128(e, sm_lo, sm_hi);
        e.vop(S.v128_and);
    }
    e.set(q_a);
    e.get(b.lo);
    if (src_mask != 3) {
        cm.k128(e, sm_lo, sm_hi);
        e.vop(S.v128_and);
    }
    e.set(q_b);

    // q_t = [p0, p1] = a * b
    e.get(q_a);
    e.get(q_b);
    e.vop(V.f64x2_mul);
    e.set(q_t);

    okInput64(e, q_a);
    okInput64(e, q_b);
    e.vop(S.v128_and);
    safeResult64(e, q_t);
    isZero64(e, q_t);
    isZero64(e, q_a);
    isZero64(e, q_b);
    e.vop(S.v128_or);
    e.vop(S.v128_and);
    e.vop(S.v128_or);
    e.vop(S.v128_and);
    acc64(e, true);

    // Check product exactness when PE == 0 before reusing q_a/q_b.
    e.get(vec.fp_mxcsr);
    e.k32(0x20);
    e.op(W.i32_and);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    for (0..2) |i| {
        const li: u8 = @intCast(i);
        for ([_]u32{ q_a, q_b, q_t }, 0..) |l, j| {
            e.get(l);
            e.vlane(S.i64x2_extract_lane, li);
            e.set(cm.l_t + @as(u32, @intCast(j)));
        }
        vec.exactScalar(e, 2, true);
        e.get(w_rng);
        e.op(W.i32_and);
        e.set(w_rng);
    }
    e.close();

    // q_r0 = [p0 + p1, p1 + p0]
    e.get(q_t);
    e.set(q_a);
    e.get(q_t);
    e.get(q_t);
    e.vop(S.i8x16_shuffle);
    e.ops(&swap64);
    e.set(q_b);
    e.get(q_a);
    e.get(q_b);
    e.vop(V.f64x2_add);
    e.set(q_r0);

    safeResult64(e, q_r0);
    isZero64(e, q_r0);
    e.vop(S.v128_or);
    acc64(e, false);

    e.get(vec.fp_mxcsr);
    e.k32(0x20);
    e.op(W.i32_and);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    twoSumExact(e, q_a, q_b, q_r0, q_t, true);
    acc64(e, false);
    e.close();

    e.get(w_rng);
    e.op(W.i32_and);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    emitSlow(e, o, f, address, at);
    e.op(W.@"else");
    if (dst_mask == 0) {
        cm.k128(e, 0, 0);
        e.set(q_r0);
    } else if (dst_mask != 3) {
        e.get(q_r0);
        cm.k128(e, dm_lo, dm_hi);
        e.vop(S.v128_and);
        e.set(q_r0);
    }
    writeDst(e, f.d, f.vex, false);
    e.close();
}

fn emitMpsadbw(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const is_256 = f.vex and f.l == 1;
    const a_reg: u8 = if (f.vex) f.vvvv else f.d;
    const b = loadVecSrc(e, o, f, address, at, is_256);
    for (0..(if (is_256) @as(usize, 2) else 1)) |lane| {
        const a_loc = if (lane == 0) cm.vloLoc(a_reg) else cm.vhiLoc(a_reg);
        const b_loc = if (lane == 0) b.lo else b.hi;
        const out_loc: u32 = if (lane == 0) q_r0 else q_r1;
        const ctrl = f.imm >> @as(u3, @intCast(lane * 3));
        const ao: u8 = ((ctrl >> 2) & 1) * 4;
        const bo: u8 = (ctrl & 3) * 4;

        for (0..2) |pair| {
            const j0: u8 = @intCast(pair * 2);
            var pa: [16]u8 = undefined;
            var pb: [16]u8 = undefined;
            for (0..8) |i| {
                const ii: u8 = @intCast(i);
                pa[i * 2] = ao + ii + j0;
                pa[i * 2 + 1] = ao + ii + j0 + 1;
                pb[i * 2] = bo + j0;
                pb[i * 2 + 1] = bo + j0 + 1;
            }
            e.get(a_loc);
            e.get(a_loc);
            e.vop(S.i8x16_shuffle);
            e.ops(&pa);
            e.set(q_a);
            e.get(b_loc);
            e.get(b_loc);
            e.vop(S.i8x16_shuffle);
            e.ops(&pb);
            e.set(q_b);
            e.get(q_a);
            e.get(q_b);
            e.vop(S.i8x16_max_u);
            e.get(q_a);
            e.get(q_b);
            e.vop(S.i8x16_min_u);
            e.vop(S.i8x16_sub);
            e.vop(V.i16x8_extadd_pairwise_i8x16_u);
            if (pair == 0) e.set(q_t) else {
                e.get(q_t);
                e.vop(S.i16x8_add);
                e.set(out_loc);
            }
        }
    }
    writeDst(e, f.d, f.vex, is_256);
}

fn emitSlow(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    // No function table on this host: the decoded tier runs the op.
    if (!e.table) return e.handBack(at.k, at.pc);
    const u = usage(o);
    // The call works on the registers in memory.
    for (0..16) |n| {
        if ((u.vread | u.vwrite) & cm.vbit(@intCast(n)) != 0) cm.storeV(e, @intCast(n));
    }
    if (f.k == .gather) {
        const base: u8 = o.e & 0x1f;
        if (base < 16) storeGpr(e, base);
    }
    if (f.k == .pcmpestrm or f.k == .pcmpestri) {
        storeGpr(e, state.RAX);
        storeGpr(e, state.RDX);
    }
    if (u.flags_write) {
        // The reference reads and writes RFLAGS in memory.
        jit.alu.exactNow(e);
        cm.xAddr(e);
        e.get(cm.l_rflags);
        e.mem(W.i64_store, 3, cm.rflags_off);
    }
    e.get(jc.l_x);
    e.get(jc.l_cpu);
    e.k64(if (f.k == .gather) oh.gatherMeta(o) else f.meta());
    if (masked(f.k)) {
        // the linear address: the helper checks each masked element
        jit.mem.emitVaRaw(e, address, cm.l_va);
        jit.mem.segmentCheck(e, at, ops.memSegment(address), if (f.k == .maskmovdqu) 16 else oh.memBytes(o), oh.memWrites(f.k));
        e.get(cm.l_va);
    } else if (f.mem and f.k != .gather) {
        const n: u64 = oh.memBytes(o);
        const align_mask: u64 = if ((o.aux & 0x40) != 0) 15 else 0;
        const off = if (oh.memWrites(f.k)) jit.mem.storeOperand(e, address, at, n) else jit.mem.vecOperand(e, address, at, n, align_mask);
        if (e.mem32) e.op(W.i64_ext_u);
        if (off != 0) {
            e.k64(off);
            e.op(W.i64_add);
        }
    } else e.k64(0);
    e.callTable(@intFromPtr(&oh.jitVecH));
    e.op(W.i64_eqz);
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    e.handBack(at.k, at.pc);
    e.close();
    for (0..16) |n| {
        if (u.vwrite & cm.vbit(@intCast(n)) != 0) cm.loadV(e, @intCast(n));
    }
    if (u.write & cm.xbit(state.RCX) != 0) loadGpr(e, state.RCX);
    if (u.flags_write) {
        cm.xAddr(e);
        e.mem(W.i64_load, 3, cm.rflags_off);
        e.set(cm.l_rflags);
    }
    if (oh.isFp(f.k)) e.x.vec.mxcsr_cached = false;
}

pub fn emit(e: *Emit, o: Op, at: At) void {
    const f = oh.F.of(o);
    var next = jit.branch.stripKey(at.pc) +% o.len;
    if (e.x.is_compat) next &= 0xffff_ffff;
    const address = ops.immediateMemAddress(o, next, e.x.is_compat);
    switch (f.k) {
        .ldmxcsr => {
            jit.mem.loadScalar(e, address, at, 4);
            e.set(cm.l_t);
            e.get(cm.l_t);
            e.k64(0xffff_0000);
            e.op(W.i64_and);
            e.k64(0);
            e.op(W.i64_ne);
            e.open(W.@"if", W.void_t);
            e.handBack(at.k, at.pc);
            e.close();
            cm.xAddr(e);
            e.get(cm.l_t);
            e.mem(W.i64_store32, 2, mxcsr_off);
            e.x.vec.mxcsr_cached = false;
            return;
        },
        .stmxcsr => {
            const off = jit.mem.storeOperand(e, address, at, 4);
            cm.xAddr(e);
            e.mem(W.i64_load32_u, 2, mxcsr_off);
            e.mem(W.i64_store32, 0, off);
            return;
        },
        .cvtph2ps => {
            emitCvtph2ps(e, o, f, address, at);
            return;
        },
        .cvtps2ph => if (emitCvtps2ph(e, o, f, address, at)) return,
        .dpps => {
            emitDpps(e, o, f, address, at);
            return;
        },
        .dppd => {
            emitDppd(e, o, f, address, at);
            return;
        },
        .mpsadbw => {
            emitMpsadbw(e, o, f, address, at);
            return;
        },
        else => {},
    }
    emitSlow(e, o, f, address, at);
}
