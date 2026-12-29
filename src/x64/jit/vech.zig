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
// segment). LDMXCSR, STMXCSR, VMASKMOV*/VPMASKMOV* and AVX2 VGATHER* are inline
// on the single-page / TLB-hit fast path, falling back to jitVecH on misses or
// splits.
const std = @import("std");
const ops = @import("../ops.zig");
const oh = ops.vh;
const state = @import("../state.zig");
const jc = @import("../../emu/jitcore.zig");
const jit = @import("emit.zig");
const cm = @import("common.zig");
const Op = ops.Op;
const Use = jit.Use;
const Emit = jit.Emit;
const At = jit.At;
const W = jc.W;
const S = cm.S;

const mxcsr_off: u64 = @offsetOf(state.Regs, "mxcsr");

const V = struct {
    const i32x4_bitmask = 0xa4;
    const i64x2_bitmask = 0xc4;
    const i64x2_shr_s = 0xcc;
};

const q_r0 = cm.l_q;
const q_r1 = cm.l_q + 1;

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
        .maskload_ps, .maskload_pd, .maskload_dq => return emitMaskLoad(e, o, f, address, at),
        .maskstore_ps, .maskstore_pd, .maskstore_dq => return emitMaskStore(e, o, f, address, at),
        .gather => return emitGather(e, o, f, address, at),
        else => {},
    }
    emitSlow(e, o, f, address, at);
}
