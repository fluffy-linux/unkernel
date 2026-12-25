// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The Linux module in a wasi-threads program: a thread blocked in wait4()
// holds up no other, and a signal is seen while threads run (it interrupts
// the program's own thread only). Built as threads.zig.
const std = @import("std");

pub const panic = std.debug.no_panic;

const Arg = extern struct { kind: u32 = 0, len: u32 = 0, value: u64 = 0 };
const Spawn = extern struct {
    path: [*:0]const u8,
    argv: [*:null]const ?[*:0]const u8,
    envp: u32 = 0,
    cwd: u32 = 0,
    actions: u32 = 0,
    n_actions: u32 = 0,
    flags: u32 = 0,
    pgroup: u32 = 0,
    sigmask: u64 = 0,
    sigdefault: u64 = 0,
};
const Pollfd = extern struct { fd: i32, events: i16 = 1, revents: i16 = 0 };
const linux = struct {
    extern "unkernel_linux_v0" fn syscall(nr: u32, n: u32, args: [*]const Arg) i64;
    extern "unkernel_linux_v0" fn spawn(sp: *const Spawn) i32;
    extern "unkernel_linux_v0" fn sigaction(sig: u32, how: u32) i32;
    extern "unkernel_linux_v0" fn sigtake(mask: u64) u64;
    extern "unkernel_linux_v0" fn sigfd() i32;
};

fn imm(v: i64) Arg {
    return .{ .value = @bitCast(v) };
}

fn write(s: []const u8) void {
    var n: usize = 0;
    const iov = [_]std.os.wasi.ciovec_t{.{ .base = s.ptr, .len = s.len }};
    _ = std.os.wasi.fd_write(1, &iov, 1, &n);
}

var reaped = std.atomic.Value(i32).init(0);
var pid: i32 = 0;

fn waiter() void {
    var status: i32 = -1;
    const args = [_]Arg{ imm(pid), .{ .kind = 2, .len = 4, .value = @intFromPtr(&status) }, imm(0), imm(0) };
    const r = linux.syscall(260, 4, &args);
    reaped.store(if (r == pid and status == 5 << 8) 1 else 2, .release);
}

var taken = std.atomic.Value(u32).init(0);
var sigfd: i32 = 0;

/// Waits for a signal in a thread, which none interrupts: by the descriptor.
fn watcher() void {
    var pfd: Pollfd = .{ .fd = sigfd };
    const args = [_]Arg{ .{ .kind = 3, .len = 8, .value = @intFromPtr(&pfd) }, imm(1), imm(0), imm(0), imm(8) };
    if (linux.syscall(73, 5, &args) == 1) taken.store(@truncate(linux.sigtake(1 << 9)), .release);
}

/// Page-aligned, as std.Thread needs (threads.zig).
var stacks: [256 << 10]u8 align(64 << 10) = undefined;

pub fn main() void {
    var fba = std.heap.FixedBufferAllocator.init(&stacks);
    const argv = [_:null]?[*:0]const u8{ "sh", "-c", "sleep 0.5; kill -USR1 $PPID; sleep 0.5; exit 5" };
    if (linux.sigaction(10, 2) != 0) return write("sigaction failed\n");
    pid = linux.spawn(&.{ .path = "sh", .argv = &argv, .flags = 1 });
    if (pid <= 0) return write("spawn failed\n");
    const t = std.Thread.spawn(.{ .allocator = fba.allocator(), .stack_size = 64 << 10 }, waiter, .{}) catch return write("no thread\n");
    // The main thread's calls go on beside it, and end with the signal.
    const zero: [0]Arg = .{};
    if (linux.syscall(173, 0, &zero) <= 0) return write("getppid failed\n");
    const poll = [_]Arg{ imm(0), imm(0), imm(0), imm(0), imm(8) };
    if (linux.syscall(73, 5, &poll) != -4) return write("ppoll was not interrupted\n");
    if (reaped.load(.acquire) != 0) return write("the thread did not wait\n");
    if (linux.sigtake(~@as(u64, 0)) != 1 << 9) return write("not SIGUSR1\n");
    t.join();
    sigfd = linux.sigfd();
    if (sigfd <= 3) return write("sigfd failed\n");
    const w = std.Thread.spawn(.{ .allocator = fba.allocator(), .stack_size = 64 << 10 }, watcher, .{}) catch return write("no second thread\n");
    const kill = [_]Arg{ imm(linux.syscall(172, 0, &zero)), imm(10) };
    if (linux.syscall(129, 2, &kill) != 0) return write("kill failed\n");
    w.join();
    if (taken.load(.acquire) != 1 << 9) return write("the thread did not see SIGUSR1\n");
    write(if (reaped.load(.acquire) == 1) "linux threads ok\n" else "wait4 failed\n");
}
