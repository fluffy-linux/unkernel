// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa
//
// vec_h (ops_h.zig) compiled: LDMXCSR, STMXCSR, PCLMULQDQ, the SHA-1 forms,
// PHADD/PHSUB, PHMINPOSUW, 8-bit PCMPxSTRx (all four forms and aggregation
// modes), AESKEYGENASSIST, packed/scalar RCP/RSQRT (normal fast path), F16C,
// DPPS, DPPD, MPSADBW and (on a TLB hit within one page) VMASKMOV*,
// VPMASKMOV* and VGATHER* are inline in Wasm SIMD; other forms and rare edge
// cases call ops_h.jitVecH.
const std = @import("std");
const ops = @import("../ops.zig");
const oh = ops.vh;
const state = @import("../state.zig");
const kwemu = @import("../../emu/kwemu.zig");
const jc = @import("../../emu/jitcore.zig");
const jit = @import("emit.zig");
const cm = @import("common.zig");
const Op = ops.Op;
const Use = jit.Use;
const Emit = jit.Emit;
const At = jit.At;
const Cpu = kwemu.Cpu;
const W = jc.W;
const S = cm.S;

const mxcsr_off: u64 = @offsetOf(state.Regs, "mxcsr");
const aes_off: u64 = jc.priv_off + @offsetOf(@FieldType(Cpu, "priv"), "jit") + @offsetOf(jc.State, "aes");
const tab_s: u64 = @offsetOf(jc.AesTab, "s");
const mask_6flags: u64 = ~(state.CF | state.PF | state.AF | state.ZF | state.SF | state.OF);

// Wasm SIMD opcodes used by the inline vec_h forms (not in cm.S).
const V = struct {
    const f32x4_splat = 0x13;
    const i16x8_extract_lane_u = 0x19;
    const i8x16_ne = 0x24;
    const i8x16_le_s = 0x29;
    const i8x16_le_u = 0x2a;
    const i8x16_ge_s = 0x2b;
    const i8x16_ge_u = 0x2c;
    const i32x4_lt_u = 0x3a;
    const i32x4_ge_u = 0x40;
    const f32x4_eq = 0x41;
    const f32_const = 0x43;
    const f64x2_eq = 0x47;
    const i32_lt_u = 0x49;
    const v128_any_true = 0x53;
    const v128_load64_zero = 0x5d;
    const f64x2_promote_low_f32x4 = 0x5f;
    const i16x8_extadd_pairwise_i8x16_u = 0x7d;
    const i16x8_bitmask = 0x84;
    const f32_div = 0x95;
    const i16x8_min_u = 0x97;
    const i32x4_all_true = 0xa3;
    const i32x4_bitmask = 0xa4;
    const i32x4_extend_low_i16x8_u = 0xa9;
    const i32x4_extend_high_i16x8_u = 0xaa;
    const i32_reinterpret_f32 = 0xbc;
    const f32_reinterpret_i32 = 0xbe;
    const i64x2_bitmask = 0xc4;
    const i64x2_shr_s = 0xcc;
    const f32x4_sqrt = 0xe3;
    const f32x4_add = 0xe4;
    const f32x4_sub = 0xe5;
    const f32x4_mul = 0xe6;
    const f32x4_div = 0xe7;
    const f64x2_add = 0xf0;
    const f64x2_sub = 0xf1;
    const f64x2_mul = 0xf2;
    const f32x4_convert_i32x4_s = 0xfa;
};
const vec = @import("vec.zig");
const Src = vec.Src;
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

fn loadSrc128(e: *Emit, o: Op, at: At, f: oh.F, address: Op) u32 {
    if (!f.mem) return cm.vloLoc(f.rm);
    const align_mask: u64 = if ((o.aux & 0x40) != 0) 15 else 0;
    const off = jit.mem.vecOperand(e, address, at, 16, align_mask);
    e.vop(cm.S.v128_load);
    e.uleb(0);
    e.uleb(off);
    e.set(cm.l_q);
    return cm.l_q;
}

/// 32x32 -> 64 carry-less multiply of (xa ^ xb) and (ya ^ yb) (0xffff_ffff = none),
/// using 4-bit spaced integer multiplies (as a64/jit/vec.zig clmul32). Scratch: l_t + 0..7.
fn clmul32(e: *Emit, xa: u32, xb: u32, ya: u32, yb: u32) void {
    const m0: u64 = 0x1111_1111;
    for (0..2) |s| {
        for (0..4) |i| {
            e.get(if (s == 0) xa else ya);
            const b = if (s == 0) xb else yb;
            if (b != 0xffff_ffff) {
                e.get(b);
                e.op(W.i64_xor);
            }
            e.k64(m0 << @intCast(i));
            e.op(W.i64_and);
            e.set(cm.l_t + @as(u32, @intCast(4 * s + i)));
        }
    }
    const mk: u64 = 0x1111_1111_1111_1111;
    for (0..4) |k| {
        for (0..4) |i| {
            e.get(cm.l_t + @as(u32, @intCast(i)));
            e.get(cm.l_t + 4 + @as(u32, @intCast((k + 4 - i) % 4)));
            e.op(W.i64_mul);
            if (i > 0) e.op(W.i64_xor);
        }
        e.k64(mk << @intCast(k));
        e.op(W.i64_and);
        if (k > 0) e.op(W.i64_or);
    }
}

/// PCLMULQDQ / VPCLMULQDQ: Karatsuba 64x64 -> 128 carry-less multiply.
fn emitPclmul(e: *Emit, f: oh.F, b_loc: u32) void {
    const nf: u32 = 0xffff_ffff;
    const lu = cm.l_u;
    const a_loc = cm.vloLoc(if (f.vex) f.vvvv else f.d);
    const srcs = [2]struct { loc: u32, lane: u8 }{
        .{ .loc = a_loc, .lane = f.imm & 1 },
        .{ .loc = b_loc, .lane = (f.imm >> 4) & 1 },
    };
    for (srcs, 0..) |src, s| {
        e.get(src.loc);
        e.vlane(cm.S.i64x2_extract_lane, src.lane);
        e.set(lu + 4);
        e.get(lu + 4);
        e.k64(0xffff_ffff);
        e.op(W.i64_and);
        e.set(lu + 2 * @as(u32, @intCast(s)));
        e.get(lu + 4);
        e.k64(32);
        e.op(W.i64_shr_u);
        e.set(lu + 2 * @as(u32, @intCast(s)) + 1);
    }
    clmul32(e, lu, nf, lu + 2, nf);
    e.set(lu + 4); // L
    clmul32(e, lu + 1, nf, lu + 3, nf);
    e.set(lu + 5); // H
    clmul32(e, lu, lu + 1, lu + 2, lu + 3);
    e.get(lu + 4);
    e.op(W.i64_xor);
    e.get(lu + 5);
    e.op(W.i64_xor);
    e.set(lu + 6); // M = mid ^ L ^ H
    e.get(lu + 4);
    e.get(lu + 6);
    e.k64(32);
    e.op(W.i64_shl);
    e.op(W.i64_xor);
    e.vop(cm.S.i64x2_splat);
    e.get(lu + 5);
    e.get(lu + 6);
    e.k64(32);
    e.op(W.i64_shr_u);
    e.op(W.i64_xor);
    e.vlane(cm.S.i64x2_replace_lane, 1);
    e.set(cm.vloLoc(f.d));
    if (f.vex) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
}

fn emitSha1Rnds4(e: *Emit, f: oh.F, b_loc: u32) void {
    var st = [5]u32{ cm.l_w, cm.l_w + 1, cm.l_w + 2, cm.l_w + 3, cm.l_w + 4 };
    const d_loc = cm.vloLoc(f.d);
    for (0..4) |i| {
        e.get(d_loc);
        e.vlane(cm.S.i32x4_extract_lane, @intCast(3 - i));
        e.set(st[i]);
    }
    e.k32(0);
    e.set(st[4]);
    const func_id = f.imm & 3;
    const k_const: i32 = @bitCast(switch (func_id) {
        0 => @as(u32, 0x5a82_7999),
        1 => @as(u32, 0x6ed9_eba1),
        2 => @as(u32, 0x8f1b_bcdc),
        else => @as(u32, 0xca62_c1d6),
    });
    for (0..4) |i| {
        // next_a = f(b, c, d) + rotl(a, 5) + w[i] + k + ee
        switch (func_id) {
            0 => { // ((c ^ d) & b) ^ d
                e.get(st[2]);
                e.get(st[3]);
                e.op(W.i32_xor);
                e.get(st[1]);
                e.op(W.i32_and);
                e.get(st[3]);
                e.op(W.i32_xor);
            },
            1, 3 => { // b ^ c ^ d
                e.get(st[1]);
                e.get(st[2]);
                e.op(W.i32_xor);
                e.get(st[3]);
                e.op(W.i32_xor);
            },
            else => { // (b & c) | ((b | c) & d)
                e.get(st[1]);
                e.get(st[2]);
                e.op(W.i32_and);
                e.get(st[1]);
                e.get(st[2]);
                e.op(W.i32_or);
                e.get(st[3]);
                e.op(W.i32_and);
                e.op(W.i32_or);
            },
        }
        e.get(st[0]);
        e.k32(5);
        e.op(W.i32_rotl);
        e.op(0x6a); // i32.add
        e.get(b_loc);
        e.vlane(cm.S.i32x4_extract_lane, @intCast(3 - i));
        e.op(0x6a);
        e.k32(k_const);
        e.op(0x6a);
        e.get(st[4]);
        e.op(0x6a);
        e.set(st[4]);
        e.get(st[1]);
        e.k32(30);
        e.op(W.i32_rotl);
        e.set(st[1]);
        const next = [5]u32{ st[4], st[0], st[1], st[2], st[3] };
        st = next;
    }
    e.get(st[3]);
    e.vop(cm.S.i32x4_splat);
    e.get(st[2]);
    e.vlane(cm.S.i32x4_replace_lane, 1);
    e.get(st[1]);
    e.vlane(cm.S.i32x4_replace_lane, 2);
    e.get(st[0]);
    e.vlane(cm.S.i32x4_replace_lane, 3);
    e.set(d_loc);
}

fn emitSha1Nexte(e: *Emit, f: oh.F, b_loc: u32) void {
    const d_loc = cm.vloLoc(f.d);
    e.get(b_loc);
    e.get(b_loc);
    e.vlane(cm.S.i32x4_extract_lane, 3);
    e.get(d_loc);
    e.vlane(cm.S.i32x4_extract_lane, 3);
    e.k32(30);
    e.op(W.i32_rotl);
    e.op(0x6a); // i32.add
    e.vlane(cm.S.i32x4_replace_lane, 3);
    e.set(d_loc);
}

fn emitSha1Msg1(e: *Emit, f: oh.F, b_loc: u32) void {
    const d_loc = cm.vloLoc(f.d);
    e.get(d_loc);
    e.get(b_loc);
    e.get(d_loc);
    e.vop(cm.S.i8x16_shuffle);
    e.ops(&.{ 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23 });
    e.vop(cm.S.v128_xor);
    e.set(d_loc);
}

fn emitSha1Msg2(e: *Emit, f: oh.F, b_loc: u32) void {
    const d_loc = cm.vloLoc(f.d);
    // e3 = rotl(d3 ^ s2, 1), e2 = rotl(d2 ^ s1, 1), e1 = rotl(d1 ^ s0, 1), e0 = rotl(d0 ^ e3, 1)
    for ([_]struct { lane: u8, slane: u8, out: u32 }{
        .{ .lane = 3, .slane = 2, .out = cm.l_w + 3 },
        .{ .lane = 2, .slane = 1, .out = cm.l_w + 2 },
        .{ .lane = 1, .slane = 0, .out = cm.l_w + 1 },
    }) |step| {
        e.get(d_loc);
        e.vlane(cm.S.i32x4_extract_lane, step.lane);
        e.get(b_loc);
        e.vlane(cm.S.i32x4_extract_lane, step.slane);
        e.op(W.i32_xor);
        e.k32(1);
        e.op(W.i32_rotl);
        e.set(step.out);
    }
    e.get(d_loc);
    e.vlane(cm.S.i32x4_extract_lane, 0);
    e.get(cm.l_w + 3);
    e.op(W.i32_xor);
    e.k32(1);
    e.op(W.i32_rotl);
    e.vop(cm.S.i32x4_splat);
    e.get(cm.l_w + 1);
    e.vlane(cm.S.i32x4_replace_lane, 1);
    e.get(cm.l_w + 2);
    e.vlane(cm.S.i32x4_replace_lane, 2);
    e.get(cm.l_w + 3);
    e.vlane(cm.S.i32x4_replace_lane, 3);
    e.set(d_loc);
}

fn loadSrcVec(e: *Emit, o: Op, at: At, f: oh.F, address: Op, nbytes: u64) struct { lo: u32, hi: u32, off: u64 } {
    if (!f.mem) return .{ .lo = cm.vloLoc(f.rm), .hi = cm.vhiLoc(f.rm), .off = 0 };
    const align_mask: u64 = if ((o.aux & 0x40) != 0) 15 else 0;
    const off = jit.mem.vecOperand(e, address, at, nbytes, align_mask);
    if (e.mem32) e.op(W.i64_ext_u);
    e.tee(cm.l_t);
    e.addr();
    e.vop(S.v128_load);
    e.uleb(0);
    e.uleb(off);
    e.set(cm.l_q);
    if (nbytes == 32) {
        e.get(cm.l_t);
        e.addr();
        e.vop(S.v128_load);
        e.uleb(0);
        e.uleb(off + 16);
        e.set(cm.l_q + 1);
        return .{ .lo = cm.l_q, .hi = cm.l_q + 1, .off = off };
    }
    return .{ .lo = cm.l_q, .hi = cm.l_q, .off = off };
}

fn load128Src(e: *Emit, o: Op, f: oh.F, address: Op, at: At, dst_q: u32) u32 {
    if (!f.mem) return cm.vloLoc(f.rm);
    const align_mask: u64 = if ((o.aux & 0x40) != 0) 15 else 0;
    const off = jit.mem.vecOperand(e, address, at, 16, align_mask);
    e.vop(S.v128_load);
    e.uleb(0);
    e.uleb(off);
    e.set(dst_q);
    return dst_q;
}

/// PHADDW/D/SW, PHSUBW/D/SW (128-bit and 256-bit).
fn emitPhaddSub(e: *Emit, o: Op, at: At, f: oh.F, address: Op) void {
    const is_256 = f.l == 1;
    const src = loadSrcVec(e, o, at, f, address, if (is_256) 32 else 16);
    const a_reg: u8 = if (f.vex) f.vvvv else f.d;
    const dwords = f.imm == 0x02 or f.imm == 0x06;
    const even_perm = if (dwords)
        [16]u8{ 0, 1, 2, 3, 8, 9, 10, 11, 16, 17, 18, 19, 24, 25, 26, 27 }
    else
        [16]u8{ 0, 1, 4, 5, 8, 9, 12, 13, 16, 17, 20, 21, 24, 25, 28, 29 };
    const odd_perm = if (dwords)
        [16]u8{ 4, 5, 6, 7, 12, 13, 14, 15, 20, 21, 22, 23, 28, 29, 30, 31 }
    else
        [16]u8{ 2, 3, 6, 7, 10, 11, 14, 15, 18, 19, 22, 23, 26, 27, 30, 31 };
    const wop: u32 = switch (f.imm) {
        0x01 => S.i16x8_add,
        0x02 => S.i32x4_add,
        0x03 => S.i16x8_add_sat_s,
        0x05 => S.i16x8_sub,
        0x06 => S.i32x4_sub,
        else => S.i16x8_sub_sat_s,
    };
    const nlanes: usize = if (is_256) 2 else 1;
    for (0..nlanes) |li| {
        const a_loc = if (li == 0) cm.vloLoc(a_reg) else cm.vhiLoc(a_reg);
        const b_loc = if (li == 0) src.lo else src.hi;
        e.get(a_loc);
        e.get(b_loc);
        e.vop(S.i8x16_shuffle);
        e.ops(&even_perm);
        e.get(a_loc);
        e.get(b_loc);
        e.vop(S.i8x16_shuffle);
        e.ops(&odd_perm);
        e.vop(wop);
        e.set(if (li == 0) cm.vloLoc(f.d) else cm.vhiLoc(f.d));
    }
    if (f.vex and !is_256) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
}

/// PHMINPOSUW / VPHMINPOSUW: min unsigned u16 lane + smallest matching index.
fn emitPhminpos(e: *Emit, o: Op, at: At, f: oh.F, address: Op) void {
    const b_loc = loadSrcVec(e, o, at, f, address, 16).lo;
    // Tree reduction with i16x8.min_u so every lane of l_q+2 holds the min.
    e.get(b_loc);
    e.get(b_loc);
    e.get(b_loc);
    e.vop(S.i8x16_shuffle);
    e.ops(&.{ 8, 9, 10, 11, 12, 13, 14, 15, 0, 1, 2, 3, 4, 5, 6, 7 });
    e.vop(V.i16x8_min_u);
    e.tee(cm.l_q + 2);
    e.get(cm.l_q + 2);
    e.get(cm.l_q + 2);
    e.vop(S.i8x16_shuffle);
    e.ops(&.{ 4, 5, 6, 7, 0, 1, 2, 3, 12, 13, 14, 15, 8, 9, 10, 11 });
    e.vop(V.i16x8_min_u);
    e.tee(cm.l_q + 2);
    e.get(cm.l_q + 2);
    e.get(cm.l_q + 2);
    e.vop(S.i8x16_shuffle);
    e.ops(&.{ 2, 3, 0, 1, 6, 7, 4, 5, 10, 11, 8, 9, 14, 15, 12, 13 });
    e.vop(V.i16x8_min_u);
    e.tee(cm.l_q + 2);
    // Find smallest matching lane index via i16x8.eq + i16x8.bitmask + i32.ctz.
    e.get(b_loc);
    e.vop(S.i16x8_eq);
    e.vop(V.i16x8_bitmask);
    e.op(W.i32_ctz);
    e.k32(16);
    e.op(W.i32_shl);
    e.get(cm.l_q + 2);
    e.vlane(V.i16x8_extract_lane_u, 0);
    e.op(W.i32_or);
    e.op(W.i64_ext_u);
    e.vop(S.i64x2_splat);
    e.k64(0);
    e.vlane(S.i64x2_replace_lane, 1);
    e.set(cm.vloLoc(f.d));
    if (f.vex) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
}

/// Explicit length of GPR `r` (signed 64-bit if `w`, else signed 32-bit),
/// clamped to [0..16] as i32 on the stack.
fn explicitLen16(e: *Emit, r: u8, w: bool) void {
    e.get(cm.localGpr(r));
    if (!w) {
        e.op(W.i32_wrap);
        e.op(W.i64_ext_s);
    }
    e.tee(cm.l_t);
    e.k64(0);
    e.op(W.i64_lt_s);
    e.open(W.@"if", W.i64_t);
    e.k64(0);
    e.get(cm.l_t);
    e.op(W.i64_sub);
    e.op(W.@"else");
    e.get(cm.l_t);
    e.close();
    e.tee(cm.l_t);
    e.k64(16);
    e.get(cm.l_t);
    e.k64(16);
    e.op(W.i64_lt_u);
    e.op(W.select);
    e.op(W.i32_wrap);
}

/// Implicit NUL-terminated length in [0..16] of 16-byte vector `q` as i32.
fn implicitLen16(e: *Emit, q: u32) void {
    e.get(q);
    cm.k128(e, 0, 0);
    e.vop(S.i8x16_eq);
    e.vop(S.i8x16_bitmask);
    e.k32(0x10000);
    e.op(W.i32_or);
    e.op(W.i32_ctz);
}

/// Inline 8-bit PCMPESTRI/PCMPESTRM/PCMPISTRI/PCMPISTRM for all four
/// aggregation modes (equal-any, ranges, equal-each, equal-ordered), all four
/// polarities, signed and unsigned. Returns false for 16-bit elements.
fn emitPcmpStr(e: *Emit, o: Op, f: oh.F, address: Op, at: At) bool {
    if ((f.imm & 1) != 0) return false; // 16-bit elements: leave to jitVecH
    const is_signed = (f.imm & 2) != 0;
    const agg: u2 = @truncate(f.imm >> 2);
    const pol: u2 = @truncate(f.imm >> 4);
    const out_sel = (f.imm & 64) != 0;
    const explicit = f.k == .pcmpestrm or f.k == .pcmpestri;
    const ret_mask = f.k == .pcmpestrm or f.k == .pcmpistrm;

    const q_sa = cm.vloLoc(f.d);
    const q_sb = load128Src(e, o, f, address, at, cm.l_q + 6);
    const q_acc = cm.l_q;
    const q_tmp = cm.l_q + 1;

    const w_la = cm.l_w;
    const w_lb = cm.l_w + 1;
    const w_va = cm.l_w + 2;
    const w_vb = cm.l_w + 3;
    const w_res = cm.l_w + 4;
    const w_tmp = cm.l_w + 5;

    if (explicit) {
        explicitLen16(e, state.RAX, f.w);
        e.set(w_la);
        explicitLen16(e, state.RDX, f.w);
        e.set(w_lb);
    } else {
        implicitLen16(e, q_sa);
        e.set(w_la);
        implicitLen16(e, q_sb);
        e.set(w_lb);
    }

    // valid_b_mask = (1 << len_b) - 1 (exact in i32 for len_b in 0..16)
    e.k32(1);
    e.get(w_lb);
    e.op(W.i32_shl);
    e.k32(1);
    e.op(W.i32_sub);
    e.set(w_vb);

    switch (agg) {
        2 => {
            // Equal-each: (eq & va & vb) | (~va & ~vb & 0xffff)
            e.k32(1);
            e.get(w_la);
            e.op(W.i32_shl);
            e.k32(1);
            e.op(W.i32_sub);
            e.tee(w_va);
            e.get(w_vb);
            e.op(W.i32_and);
            e.get(q_sa);
            e.get(q_sb);
            e.vop(S.i8x16_eq);
            e.vop(S.i8x16_bitmask);
            e.op(W.i32_and);
            e.get(w_va);
            e.get(w_vb);
            e.op(W.i32_or);
            e.k32(0xffff);
            e.op(W.i32_xor);
            e.op(W.i32_or);
            e.set(w_res);
        },
        0 => {
            // Equal-any: OR_i (b == splat(a[i])) for 0 <= i < len_a
            cm.k128(e, 0, 0);
            e.set(q_acc);
            e.open(W.block, W.void_t);
            for (0..16) |i| {
                e.get(w_la);
                e.k32(@intCast(i + 1));
                e.op(V.i32_lt_u);
                e.op(W.br_if);
                e.uleb(0);
                var perm: [16]u8 = @splat(@intCast(i));
                e.get(q_sb);
                e.get(q_sa);
                e.get(q_sa);
                e.vop(S.i8x16_shuffle);
                e.ops(&perm);
                e.vop(S.i8x16_eq);
                if (i > 0) {
                    e.get(q_acc);
                    e.vop(S.v128_or);
                }
                e.set(q_acc);
            }
            e.close();
            e.get(q_acc);
            e.vop(S.i8x16_bitmask);
            e.get(w_vb);
            e.op(W.i32_and);
            e.set(w_res);
        },
        1 => {
            // Ranges: OR_k (b >= a[2k] & b <= a[2k+1]) for 2k + 1 < len_a
            const ge_op: u32 = if (is_signed) V.i8x16_ge_s else V.i8x16_ge_u;
            const le_op: u32 = if (is_signed) V.i8x16_le_s else V.i8x16_le_u;
            cm.k128(e, 0, 0);
            e.set(q_acc);
            e.open(W.block, W.void_t);
            for (0..8) |k| {
                e.get(w_la);
                e.k32(@intCast(2 * k + 2));
                e.op(V.i32_lt_u);
                e.op(W.br_if);
                e.uleb(0);
                var p_lo: [16]u8 = @splat(@intCast(2 * k));
                var p_hi: [16]u8 = @splat(@intCast(2 * k + 1));
                e.get(q_sb);
                e.get(q_sa);
                e.get(q_sa);
                e.vop(S.i8x16_shuffle);
                e.ops(&p_lo);
                e.vop(ge_op);
                e.get(q_sb);
                e.get(q_sa);
                e.get(q_sa);
                e.vop(S.i8x16_shuffle);
                e.ops(&p_hi);
                e.vop(le_op);
                e.vop(S.v128_and);
                if (k > 0) {
                    e.get(q_acc);
                    e.vop(S.v128_or);
                }
                e.set(q_acc);
            }
            e.close();
            e.get(q_acc);
            e.vop(S.i8x16_bitmask);
            e.get(w_vb);
            e.op(W.i32_and);
            e.set(w_res);
        },
        3 => {
            // Equal-ordered: res = 0xffff; for i < len_a:
            //   res &= (((eq(b, a[i]) & vb) >> i) | (0xffff << (16 - i)))
            e.k32(0xffff);
            e.set(w_res);
            e.open(W.block, W.void_t);
            for (0..16) |i| {
                e.get(w_la);
                e.k32(@intCast(i + 1));
                e.op(V.i32_lt_u);
                e.op(W.br_if);
                e.uleb(0);
                var perm: [16]u8 = @splat(@intCast(i));
                e.get(q_sb);
                e.get(q_sa);
                e.get(q_sa);
                e.vop(S.i8x16_shuffle);
                e.ops(&perm);
                e.vop(S.i8x16_eq);
                e.vop(S.i8x16_bitmask);
                e.get(w_vb);
                e.op(W.i32_and);
                if (i > 0) {
                    e.k32(@intCast(i));
                    e.op(W.i32_shr_u);
                    const pad: i32 = @intCast((@as(u32, 0xffff) << @intCast(16 - i)) & 0xffff);
                    e.k32(pad);
                    e.op(W.i32_or);
                }
                e.get(w_res);
                e.op(W.i32_and);
                e.set(w_res);
            }
            e.close();
        },
    }

    // Polarity -> w_res holds int_res2 (low 16 bits)
    switch (pol) {
        0, 2 => {},
        1 => {
            e.get(w_res);
            e.k32(0xffff);
            e.op(W.i32_xor);
            e.set(w_res);
        },
        3 => {
            // ((~res1) & vb) | (res1 & ~vb) == res1 ^ vb
            e.get(w_res);
            e.get(w_vb);
            e.op(W.i32_xor);
            e.set(w_res);
        },
    }

    // Write output: XMM0 (mask) or RCX (index)
    if (ret_mask) {
        if (out_sel) {
            // Expand 16-bit mask in w_res to 16 bytes of 0x00 / 0xff.
            e.get(w_res);
            e.vop(S.i16x8_splat);
            e.tee(q_tmp);
            e.get(q_tmp);
            e.vop(S.i8x16_shuffle);
            e.ops(&.{ 0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 1 });
            cm.k128(e, 0x8040_2010_0804_0201, 0x8040_2010_0804_0201);
            e.vop(S.v128_and);
            cm.k128(e, 0, 0);
            e.vop(V.i8x16_ne);
            e.set(cm.vloLoc(0));
        } else {
            cm.k128(e, 0, 0);
            e.get(w_res);
            e.op(W.i64_ext_u);
            e.vlane(S.i64x2_replace_lane, 0);
            e.set(cm.vloLoc(0));
        }
        if (f.vex) {
            cm.k128(e, 0, 0);
            e.set(cm.vhiLoc(0));
        }
    } else {
        e.get(w_res);
        e.op(W.i32_eqz);
        e.open(W.@"if", W.i32_t);
        e.k32(16);
        e.op(W.@"else");
        if (out_sel) {
            e.k32(31);
            e.get(w_res);
            e.op(W.i32_clz);
            e.op(W.i32_sub);
        } else {
            e.get(w_res);
            e.op(W.i32_ctz);
        }
        e.close();
        e.op(W.i64_ext_u);
        e.set(cm.localGpr(state.RCX));
    }

    // Architectural RFLAGS: clear all 6 arithmetic flags, set CF/ZF/SF/OF.
    // CF = (res2 != 0), ZF = (len_b < 16), SF = (len_a < 16), OF = (res2 & 1)
    e.get(w_res);
    e.op(W.i32_eqz);
    e.op(W.i32_eqz); // CF (bit 0)
    e.get(w_lb);
    e.k32(16);
    e.op(V.i32_lt_u);
    e.k32(6);
    e.op(W.i32_shl); // ZF (bit 6)
    e.op(W.i32_or);
    e.get(w_la);
    e.k32(16);
    e.op(V.i32_lt_u);
    e.k32(7);
    e.op(W.i32_shl); // SF (bit 7)
    e.op(W.i32_or);
    e.get(w_res);
    e.k32(1);
    e.op(W.i32_and);
    e.k32(11);
    e.op(W.i32_shl); // OF (bit 11)
    e.op(W.i32_or);
    e.set(w_tmp);

    e.get(cm.l_rflags);
    e.k64(mask_6flags);
    e.op(W.i64_and);
    e.get(w_tmp);
    e.op(W.i64_ext_u);
    e.op(W.i64_or);
    e.set(cm.l_rflags);
    if (e.x.flags.enabled) jit.flags.clear(e);
    e.x.alu.lazy = .{ .kind = .exact };
    return true;
}

/// Inline AESKEYGENASSIST / VAESKEYGENASSIST using Cpu's AES S-box table.
fn emitAesKeygen(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const src_q = load128Src(e, o, f, address, at, cm.l_q + 6);
    const sbox_byte = struct {
        fn emit(em: *Emit, q_in: u32, idx: u8) void {
            em.get(q_in);
            em.vlane(S.i8x16_extract_lane_u, idx);
            if (em.mem32) {
                em.get(jc.l_cpu);
                em.op(W.i32_wrap);
                em.op(W.i32_add);
            } else {
                em.op(W.i64_ext_u);
                em.get(jc.l_cpu);
                em.op(W.i64_add);
            }
            em.mem(0x2d, 0, aes_off + tab_s); // i32.load8_u
        }
    }.emit;

    // subWord(x1) -> w0 (bytes 4..7), subWord(x3) -> w2 (bytes 12..15)
    for ([_]u8{ 4, 12 }, 0..) |base_b, wi| {
        sbox_byte(e, src_q, base_b);
        for (1..4) |bi| {
            sbox_byte(e, src_q, base_b + @as(u8, @intCast(bi)));
            e.k32(@intCast(bi * 8));
            e.op(W.i32_shl);
            e.op(W.i32_or);
        }
        e.set(cm.l_w + @as(u32, @intCast(wi * 2)));
        e.get(cm.l_w + @as(u32, @intCast(wi * 2)));
        e.k32(8);
        e.op(W.i32_rotr);
        if (f.imm != 0) {
            e.k32(f.imm);
            e.op(W.i32_xor);
        }
        e.set(cm.l_w + @as(u32, @intCast(wi * 2 + 1)));
    }
    cm.k128(e, 0, 0);
    for (0..4) |lane| {
        e.get(cm.l_w + @as(u32, @intCast(lane)));
        e.vlane(S.i32x4_replace_lane, @intCast(lane));
    }
    e.set(cm.vloLoc(f.d));
    if (f.vex) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
}

/// Fallback to ops_h.jitVecH for RCP/RSQRT edge inputs using an already-checked
/// host address in `cm.l_t` (+ `mem_off`) when `f.mem` is set.
fn emitApproxFallback(e: *Emit, o: Op, at: At, f: oh.F, mem_off: u64) void {
    if (!e.table) {
        e.handBack(at.k, at.pc);
        return;
    }
    const u = usage(o);
    for (0..16) |n| {
        if ((u.vread | u.vwrite) & cm.vbit(@intCast(n)) != 0) cm.storeV(e, @intCast(n));
    }
    e.get(jc.l_x);
    e.get(jc.l_cpu);
    e.k64(f.meta());
    if (f.mem) {
        e.get(cm.l_t);
        if (mem_off != 0) {
            e.k64(mem_off);
            e.op(W.i64_add);
        }
    } else e.k64(0);
    e.callTable(@intFromPtr(&oh.jitVecH));
    e.op(W.drop);
    cm.loadV(e, f.d);
}

/// Push i32 (1 if all 4 f32 lanes in `v_loc` are normal finite non-flushing inputs for approx).
fn approxLaneOk(e: *Emit, v_loc: u32, rcp: bool) void {
    e.get(v_loc);
    if (rcp) {
        cm.k128(e, 0x7fff_ffff_7fff_ffff, 0x7fff_ffff_7fff_ffff);
        e.vop(S.v128_and);
    }
    cm.k128(e, 0x0080_0000_0080_0000, 0x0080_0000_0080_0000);
    e.vop(S.i32x4_sub);
    if (rcp)
        cm.k128(e, 0x7e00_0000_7e00_0000, 0x7e00_0000_7e00_0000)
    else
        cm.k128(e, 0x7f00_0000_7f00_0000, 0x7f00_0000_7f00_0000);
    e.vop(V.i32x4_lt_u);
    e.vop(V.i32x4_all_true);
}

fn emitApproxLane(e: *Emit, v_loc: u32, rcp: bool) void {
    e.op(V.f32_const);
    e.ops(&std.mem.toBytes(@as(f32, 1.0)));
    e.vop(V.f32x4_splat);
    e.get(v_loc);
    if (!rcp) e.vop(V.f32x4_sqrt);
    e.vop(V.f32x4_div);
}

/// Fast path for packed RCPPS / RSQRTPS (128- and 256-bit).
fn emitApproxPacked(e: *Emit, o: Op, at: At, f: oh.F, address: Op) void {
    const rcp = (f.imm & 1) != 0;
    const is_256 = f.l == 1;
    const src = loadSrcVec(e, o, at, f, address, if (is_256) 32 else 16);
    approxLaneOk(e, src.lo, rcp);
    if (is_256) {
        approxLaneOk(e, src.hi, rcp);
        e.op(W.i32_and);
    }
    e.open(W.@"if", W.void_t);
    emitApproxLane(e, src.lo, rcp);
    e.set(cm.vloLoc(f.d));
    if (is_256) {
        emitApproxLane(e, src.hi, rcp);
        e.set(cm.vhiLoc(f.d));
    } else if (f.vex) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
    e.op(W.@"else");
    emitApproxFallback(e, o, at, f, src.off);
    e.close();
}

/// Inline scalar RCPSS / VRCPSS / RSQRTSS / VRSQRTSS (normal values inline;
/// denormal / zero / Inf / NaN / negative-rsqrt fall back to jitVecH).
fn emitApproxScalar(e: *Emit, o: Op, at: At, f: oh.F, address: Op) void {
    const rcp = (f.imm & 1) != 0;
    const a_reg: u8 = if (f.vex) f.vvvv else f.d;
    var mem_off: u64 = 0;
    if (f.mem) {
        mem_off = jit.mem.vecOperand(e, address, at, 4, 0);
        if (e.mem32) e.op(W.i64_ext_u);
        e.tee(cm.l_t);
        e.addr();
        e.mem(W.i32_load, 0, mem_off);
    } else {
        e.get(cm.vloLoc(f.rm));
        e.vlane(S.i32x4_extract_lane, 0);
    }
    e.tee(cm.l_w); // raw u32 bits
    e.k32(@bitCast(@as(u32, 0x7fff_ffff)));
    e.op(W.i32_and);
    e.k32(0x0080_0000);
    e.op(W.i32_sub);
    e.k32(0x7f00_0000);
    e.op(V.i32_lt_u); // normal finite
    if (!rcp) {
        e.get(cm.l_w);
        e.k32(@bitCast(@as(u32, 0x8000_0000)));
        e.op(W.i32_and);
        e.op(W.i32_eqz); // positive
        e.op(W.i32_and);
    }
    e.open(W.@"if", W.void_t);
    // 1.0f / v (or 1.0f / sqrt(v))
    e.op(V.f32_const);
    e.ops(&.{ 0x00, 0x00, 0x80, 0x3f }); // 1.0f
    e.get(cm.l_w);
    e.op(V.f32_reinterpret_i32);
    if (!rcp) e.op(W.f32_sqrt);
    e.op(V.f32_div);
    e.op(V.i32_reinterpret_f32);
    e.tee(cm.l_w + 1);
    // Flush subnormal result to signed zero (matches simd_ops.approx)
    e.k32(@bitCast(@as(u32, 0x7fff_ffff)));
    e.op(W.i32_and);
    e.k32(0x0080_0000);
    e.op(V.i32_lt_u);
    e.open(W.@"if", W.void_t);
    e.get(cm.l_w);
    e.k32(@bitCast(@as(u32, 0x8000_0000)));
    e.op(W.i32_and);
    e.set(cm.l_w + 1);
    e.close();
    e.get(cm.vloLoc(a_reg));
    e.get(cm.l_w + 1);
    e.vlane(S.i32x4_replace_lane, 0);
    e.set(cm.vloLoc(f.d));
    if (f.vex) {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
    e.op(W.@"else");
    emitApproxFallback(e, o, at, f, mem_off);
    e.close();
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
    if (oh.isFp(f.k)) jit.vec.invalidateMxcsr(e);
}

fn brIf(e: *Emit, depth: u32) void {
    e.op(W.br_if);
    e.uleb(depth);
}

/// After `e.tlbProbe(tlb_off, ...)` matched: push host address of `cm.l_va`
/// as a Wasm memory operand (`i32` on mem32, `i64` on mem64).
fn pushTlbHost(e: *Emit, tlb_off: u64) void {
    if (e.mem32) {
        e.get(cm.l_e32);
        e.mem(W.i32_load, 2, e.tlbAt(tlb_off) + 8);
        e.get(cm.l_va);
        e.op(W.i32_wrap);
        e.op(W.i32_add);
    } else {
        e.get(cm.l_e);
        e.addr();
        e.mem(W.i64_load, 3, e.tlbAt(tlb_off) + 8);
        e.get(cm.l_va);
        e.op(W.i64_add);
    }
}

/// Inline VMASKMOVPS/PD and VPMASKMOVD/Q loads (128/256-bit):
/// - all-zero mask: zero destination without touching memory or TLB;
/// - single-page TLB hit: 1-2 `v128.load` + sign-extended mask AND;
/// - page crossing or TLB miss: fall back to `emitSlow` (`jitMasked`).
fn emitMaskLoad(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const q = f.k == .maskload_pd or (f.k == .maskload_dq and f.w);
    const is_256 = f.l == 1;
    const total: u64 = if (is_256) 32 else 16;
    const bm_op: u32 = if (q) V.i64x2_bitmask else V.i32x4_bitmask;
    const shr_op: u32 = if (q) V.i64x2_shr_s else S.i32x4_shr_s;
    const shift: i32 = if (q) 63 else 31;

    e.open(W.block, W.void_t); // done
    e.open(W.block, W.void_t); // slow
    // Check if any lane is active first: all-zero mask must never fault.
    e.get(cm.vloLoc(f.vvvv));
    e.vop(bm_op);
    if (is_256) {
        e.get(cm.vhiLoc(f.vvvv));
        e.vop(bm_op);
        e.op(W.i32_or);
    }
    e.op(W.i32_eqz);
    e.open(W.@"if", W.void_t);
    cm.k128(e, 0, 0);
    e.set(cm.vloLoc(f.d));
    cm.k128(e, 0, 0);
    e.set(cm.vhiLoc(f.d));
    e.op(W.br);
    e.uleb(2); // done
    e.close();

    jit.mem.emitVaRaw(e, address, cm.l_va);
    jit.mem.segmentCheck(e, at, ops.memSegment(address), total, false);
    e.tlbProbe(jc.tlb_r_off, total);
    brIf(e, 0); // slow
    pushTlbHost(e, jc.tlb_r_off);
    if (is_256) {
        if (e.mem32) e.op(W.i64_ext_u);
        e.set(cm.l_t);
        e.get(cm.l_t);
        e.addr();
    }
    e.vop(S.v128_load);
    e.uleb(0);
    e.uleb(0);
    e.get(cm.vloLoc(f.vvvv));
    e.k32(shift);
    e.vop(shr_op);
    e.vop(S.v128_and);
    e.set(cm.vloLoc(f.d));
    if (is_256) {
        e.get(cm.l_t);
        e.addr();
        e.vop(S.v128_load);
        e.uleb(0);
        e.uleb(16);
        e.get(cm.vhiLoc(f.vvvv));
        e.k32(shift);
        e.vop(shr_op);
        e.vop(S.v128_and);
        e.set(cm.vhiLoc(f.d));
    } else {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(f.d));
    }
    e.op(W.br);
    e.uleb(1); // done
    e.close(); // slow
    emitSlow(e, o, f, address, at);
    e.close(); // done
}

/// Inline VMASKMOVPS/PD and VPMASKMOVD/Q stores (128/256-bit):
/// - all-zero mask: no-op without touching memory or TLB;
/// - single-page write-TLB hit: `v128.store` when a half's mask is all-ones,
///   else SMP-safe per-lane conditional `i32.store`/`i64.store`;
/// - page crossing, code page, or TLB miss: fall back to `emitSlow`.
fn emitMaskStore(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const q = f.k == .maskstore_pd or (f.k == .maskstore_dq and f.w);
    const is_256 = f.l == 1;
    const total: u64 = if (is_256) 32 else 16;
    const bm_op: u32 = if (q) V.i64x2_bitmask else V.i32x4_bitmask;
    const full_bm: i32 = if (q) 3 else 15;
    const lanes: usize = if (q) 2 else 4;
    const esz: u64 = if (q) 8 else 4;

    e.open(W.block, W.void_t); // done
    e.open(W.block, W.void_t); // slow
    e.get(cm.vloLoc(f.vvvv));
    e.vop(bm_op);
    e.tee(cm.l_w);
    if (is_256) {
        e.get(cm.vhiLoc(f.vvvv));
        e.vop(bm_op);
        e.tee(cm.l_w + 1);
        e.op(W.i32_or);
    }
    e.op(W.i32_eqz);
    brIf(e, 1); // done (no active lanes)

    jit.mem.emitVaRaw(e, address, cm.l_va);
    jit.mem.segmentCheck(e, at, ops.memSegment(address), total, true);
    e.tlbProbe(jc.tlb_w_off, total);
    brIf(e, 0); // slow
    pushTlbHost(e, jc.tlb_w_off);
    if (e.mem32) e.op(W.i64_ext_u);
    e.set(cm.l_t);

    for (0..(if (is_256) @as(usize, 2) else 1)) |half| {
        const bm_loc: u32 = cm.l_w + @as(u32, @intCast(half));
        const data_loc: u32 = if (half == 0) cm.vloLoc(f.d) else cm.vhiLoc(f.d);
        const base_off: u64 = @as(u64, half) * 16;

        e.get(bm_loc);
        e.k32(full_bm);
        e.op(W.i32_eq);
        e.open(W.@"if", W.void_t);
        e.get(cm.l_t);
        e.addr();
        e.get(data_loc);
        e.vop(S.v128_store);
        e.uleb(0);
        e.uleb(base_off);
        e.op(W.@"else");
        e.get(bm_loc);
        e.open(W.@"if", W.void_t);
        for (0..lanes) |i| {
            const li: u8 = @intCast(i);
            e.get(bm_loc);
            e.k32(@as(i32, 1) << @intCast(i));
            e.op(W.i32_and);
            e.open(W.@"if", W.void_t);
            e.get(cm.l_t);
            e.addr();
            e.get(data_loc);
            e.vlane(if (q) S.i64x2_extract_lane else S.i32x4_extract_lane, li);
            e.mem(if (q) W.i64_store else W.i32_store, 0, base_off + @as(u64, i) * esz);
            e.close();
        }
        e.close();
        e.close();
    }
    e.op(W.br);
    e.uleb(1); // done
    e.close(); // slow
    emitSlow(e, o, f, address, at);
    e.close(); // done
}

/// Inline AVX2 VGATHER* (vpgatherdd/dq/qd/qq, vgatherdps/dpd/qps/qpd):
/// probes each active element's TLB entry inline before modifying dst or mask;
/// any TLB miss, page crossing or non-canonical VA falls back to `emitSlow`.
fn emitGather(e: *Emit, o: Op, f: oh.F, address: Op, at: At) void {
    const seg = ops.memSegment(o);
    // In compat mode only flat DS/SS (0, 3, 4) skip segment limit checks; in
    // 64-bit mode GS is rare and left to jitGather.
    if (e.x.is_compat and seg != 0 and seg != 3 and seg != 4) return emitSlow(e, o, f, address, at);
    if (!e.x.is_compat and seg == ops.mem_gs) return emitSlow(e, o, f, address, at);

    const dst: u8 = f.d;
    const mreg: u8 = f.vvvv;
    const xreg: u8 = oh.vidx(o);
    const is_256 = f.l == 1;
    const elem_64 = f.w;
    const idx_64 = (f.imm & 1) != 0;
    const base_code: u8 = o.e & 0x1f;
    const addr32 = (o.e >> 7) != 0;
    const scale: u6 = @truncate((o.e >> 5) & 3);
    const disp: u64 = @bitCast(@as(i64, @as(i32, @bitCast(@as(u32, @truncate(o.imm))))));
    const count: usize = if (!idx_64 and !elem_64) (if (is_256) 8 else 4) else (if (is_256) 4 else 2);
    const size: u64 = if (elem_64) 8 else 4;
    const out_l: bool = is_256 and !(idx_64 and !elem_64);
    const mask_op: u32 = if (elem_64) V.i64x2_bitmask else V.i32x4_bitmask;
    const mask32 = addr32 or e.x.is_compat;

    e.open(W.block, W.void_t); // done
    e.open(W.block, W.void_t); // slow

    // Precompute base_va + disp into cm.l_t.
    if (base_code < 16) {
        e.get(cm.localGpr(base_code));
        if (mask32) {
            e.k64(0xffff_ffff);
            e.op(W.i64_and);
        }
        if (disp != 0) {
            e.k64(disp);
            e.op(W.i64_add);
        }
    } else {
        e.k64(disp);
    }
    e.set(cm.l_t);

    // Stage destination in q_r0 / q_r1 so dst is untouched on slow fallback.
    e.get(cm.vloLoc(dst));
    e.set(q_r0);
    if (out_l) {
        e.get(cm.vhiLoc(dst));
        e.set(q_r1);
    }

    // Extract mask sign bits (low half, and high half when active lanes > 1 half).
    e.get(cm.vloLoc(mreg));
    e.vop(mask_op);
    e.set(cm.l_w);
    const need_hi_mask = (elem_64 and is_256) or (!elem_64 and !idx_64 and is_256);
    if (need_hi_mask) {
        e.get(cm.vhiLoc(mreg));
        e.vop(mask_op);
        e.set(cm.l_w + 1);
    }

    for (0..count) |i| {
        const lanes_per_half: usize = if (elem_64) 2 else 4;
        const m_half: usize = i / lanes_per_half;
        const m_bit: u5 = @intCast(i % lanes_per_half);
        const d_loc: u32 = if (m_half == 0) q_r0 else q_r1;
        const d_lane: u8 = @intCast(i % lanes_per_half);

        e.get(cm.l_w + @as(u32, @intCast(m_half)));
        e.k32(@as(i32, 1) << m_bit);
        e.op(W.i32_and);
        e.open(W.@"if", W.void_t);

        // Extract signed index -> i64
        const idx_per_half: usize = if (idx_64) 2 else 4;
        const x_loc: u32 = if (i < idx_per_half) cm.vloLoc(xreg) else cm.vhiLoc(xreg);
        const x_lane: u8 = @intCast(i % idx_per_half);
        e.get(x_loc);
        if (idx_64) {
            e.vlane(S.i64x2_extract_lane, x_lane);
        } else {
            e.vlane(S.i32x4_extract_lane, x_lane);
            e.op(W.i64_ext_s);
        }
        if (scale != 0) {
            e.k64(scale);
            e.op(W.i64_shl);
        }
        e.get(cm.l_t);
        e.op(W.i64_add);
        if (mask32) {
            e.k64(0xffff_ffff);
            e.op(W.i64_and);
        }
        if (!e.x.is_compat and seg == ops.mem_fs) {
            e.get(cm.l_fsbase);
            e.op(W.i64_add);
        }
        e.set(cm.l_va);

        e.tlbProbe(jc.tlb_r_off, size);
        brIf(e, 1); // slow (depth 0 = this if, depth 1 = slow block)

        e.get(d_loc);
        pushTlbHost(e, jc.tlb_r_off);
        e.mem(if (elem_64) W.i64_load else W.i32_load, 0, 0);
        e.vlane(if (elem_64) S.i64x2_replace_lane else S.i32x4_replace_lane, d_lane);
        e.set(d_loc);
        e.close();
    }

    if (idx_64 and !elem_64 and !is_256) {
        e.get(q_r0);
        e.k64(0);
        e.vlane(S.i64x2_replace_lane, 1);
        e.set(q_r0);
    }
    e.get(q_r0);
    e.set(cm.vloLoc(dst));
    if (out_l) {
        e.get(q_r1);
        e.set(cm.vhiLoc(dst));
    } else {
        cm.k128(e, 0, 0);
        e.set(cm.vhiLoc(dst));
    }
    cm.k128(e, 0, 0);
    e.set(cm.vloLoc(mreg));
    cm.k128(e, 0, 0);
    e.set(cm.vhiLoc(mreg));
    e.op(W.br);
    e.uleb(1); // done
    e.close(); // slow
    emitSlow(e, o, f, address, at);
    e.close(); // done
}

pub fn emit(e: *Emit, o: Op, at: At) void {
    const f = oh.F.of(o);
    var next = jit.branch.stripKey(at.pc) +% o.len;
    if (e.x.is_compat) next &= 0xffff_ffff;
    const address = ops.immediateMemAddress(o, next, e.x.is_compat);
    switch (f.k) {
        .pclmul => {
            const b_loc = loadSrc128(e, o, at, f, address);
            return emitPclmul(e, f, b_loc);
        },
        .sha1rnds4 => {
            const b_loc = loadSrc128(e, o, at, f, address);
            return emitSha1Rnds4(e, f, b_loc);
        },
        .sha1nexte => {
            const b_loc = loadSrc128(e, o, at, f, address);
            return emitSha1Nexte(e, f, b_loc);
        },
        .sha1msg1 => {
            const b_loc = loadSrc128(e, o, at, f, address);
            return emitSha1Msg1(e, f, b_loc);
        },
        .sha1msg2 => {
            const b_loc = loadSrc128(e, o, at, f, address);
            return emitSha1Msg2(e, f, b_loc);
        },
        .phaddsub => return emitPhaddSub(e, o, at, f, address),
        .phminpos => return emitPhminpos(e, o, at, f, address),
        .pcmpestrm, .pcmpestri, .pcmpistrm, .pcmpistri => if (emitPcmpStr(e, o, f, address, at)) return,
        .aeskeygen => return emitAesKeygen(e, o, f, address, at),
        .approx => {
            if ((f.imm & 2) != 0) return emitApproxScalar(e, o, at, f, address);
            return emitApproxPacked(e, o, at, f, address);
        },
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
            jit.vec.invalidateMxcsr(e);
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
        .maskload_ps, .maskload_pd, .maskload_dq => return emitMaskLoad(e, o, f, address, at),
        .maskstore_ps, .maskstore_pd, .maskstore_dq => return emitMaskStore(e, o, f, address, at),
        .gather => return emitGather(e, o, f, address, at),
        else => {},
    }
    emitSlow(e, o, f, address, at);
}
