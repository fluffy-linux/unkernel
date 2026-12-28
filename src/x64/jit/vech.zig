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
const Op = ops.Op;
const Use = jit.Use;
const Emit = jit.Emit;
const At = jit.At;
const W = jc.W;

const mxcsr_off: u64 = @offsetOf(state.Regs, "mxcsr");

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
        else => {},
    }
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
