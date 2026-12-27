// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The process module in a wasi-threads program: a thread blocked in wait()
// holds up no other, a signal is seen while threads run (it interrupts
// the program's own thread only), and a thread's exec replaces them all. Built as threads.zig.
const std = @import("std");

pub const panic = std.debug.no_panic;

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
    uid: u32 = 0,
    gid: u32 = 0,
    groups: u32 = 0,
    n_groups: u32 = 0,
};
const Status = extern struct { pid: i32 = -1, state: u32 = 0, value: u32 = 0 };
const posix = struct {
    extern "posix_proc_v0" fn start_info(info: *[6]u32, size: u32, known: *u32) i32;
    extern "posix_proc_v0" fn spawn(sp: *const Spawn, pid: *i32) i32;
    extern "posix_proc_v0" fn exec(path: [*:0]const u8, argv: [*:null]const ?[*:0]const u8, envp: u32, cwd: u32, flags: u32) i32;
    extern "posix_proc_v0" fn wait(pid: i32, flags: u32, status: *Status) i32;
    extern "posix_proc_v0" fn kill(pid: i32, sig: u32) i32;
    extern "posix_proc_v0" fn sigaction(sig: u32, how: u32) i32;
    extern "posix_proc_v0" fn sigtake(mask: u64, taken: *u64) i32;
    extern "posix_proc_v0" fn sigfd(fd: *i32) i32;
};
const wasi = std.os.wasi;
const usr1 = 10;

fn take(mask: u64) u64 {
    var got: u64 = 0;
    return if (posix.sigtake(mask, &got) == 0) got else 0;
}

/// poll_oneoff with one subscription.
fn poll(sub: wasi.subscription_t) wasi.errno_t {
    var ev: wasi.event_t = undefined;
    var n: usize = 0;
    return wasi.poll_oneoff(&sub, &ev, 1, &n);
}

fn write(s: []const u8) void {
    var n: usize = 0;
    const iov = [_]wasi.ciovec_t{.{ .base = s.ptr, .len = s.len }};
    _ = wasi.fd_write(1, &iov, 1, &n);
}

var reaped = std.atomic.Value(i32).init(0);
var pid: i32 = 0;

fn waiter() void {
    var st: Status = .{};
    const ok = posix.wait(pid, 0, &st) == 0 and st.pid == pid and st.state == 1 and st.value == 5;
    reaped.store(if (ok) 1 else 2, .release);
}

var taken = std.atomic.Value(u32).init(0);
var sigfd: i32 = 0;

/// Waits for a signal in a thread, which none interrupts: by the descriptor.
fn watcher() void {
    const sub: wasi.subscription_t = .{ .userdata = 0, .u = .{ .tag = .FD_READ, .u = .{ .fd_read = .{ .fd = sigfd } } } };
    if (poll(sub) == .SUCCESS) taken.store(@truncate(take(1 << (usr1 - 1))), .release);
}

var pid_text: [16]u8 = undefined;

/// Another program from a thread, while the main one waits: in the process's place, with its pid.
fn execer() void {
    const argv = [_:null]?[*:0]const u8{ "sh", "-c", "[ $$ = $0 ] && echo posix threads ok; exit 3", @ptrCast(&pid_text) };
    if (posix.exec("/nope", &argv, 0, 0, 0) != 44) return write("exec of no program\n");
    _ = posix.exec("sh", &argv, 0, 0, 1);
    write("exec failed\n");
}

/// Page-aligned, as std.Thread needs (threads.zig).
var stacks: [256 << 10]u8 align(64 << 10) = undefined;

pub fn main() void {
    var fba = std.heap.FixedBufferAllocator.init(&stacks);
    const argv = [_:null]?[*:0]const u8{ "sh", "-c", "sleep 0.5; kill -USR1 $PPID; sleep 0.5; exit 5" };
    var info: [6]u32 = undefined;
    var known: u32 = 0;
    if (posix.start_info(&info, 24, &known) != 0 or known < 24) return write("start_info failed\n");
    if (posix.sigaction(usr1, 2) != 0) return write("sigaction failed\n");
    if (posix.spawn(&.{ .path = "sh", .argv = &argv, .flags = 1 }, &pid) != 0) return write("spawn failed\n");
    const t = std.Thread.spawn(.{ .allocator = fba.allocator(), .stack_size = 64 << 10 }, waiter, .{}) catch return write("no thread\n");
    // The main thread's calls go on beside it, and end with the signal.
    if (posix.kill(pid, 0) != 0) return write("kill 0 failed\n");
    const clock: wasi.subscription_clock_t = .{ .id = .MONOTONIC, .timeout = 30 * std.time.ns_per_s, .precision = 0, .flags = 0 };
    if (poll(.{ .userdata = 0, .u = .{ .tag = .CLOCK, .u = .{ .clock = clock } } }) != .INTR) return write("the sleep was not interrupted\n");
    if (reaped.load(.acquire) != 0) return write("the thread did not wait\n");
    if (take(~@as(u64, 0)) != 1 << (usr1 - 1)) return write("not SIGUSR1\n");
    t.join();
    if (posix.sigfd(&sigfd) != 0 or sigfd <= 3) return write("sigfd failed\n");
    const w = std.Thread.spawn(.{ .allocator = fba.allocator(), .stack_size = 64 << 10 }, watcher, .{}) catch return write("no second thread\n");
    if (posix.kill(@intCast(info[0]), usr1) != 0) return write("kill failed\n");
    w.join();
    if (taken.load(.acquire) != 1 << (usr1 - 1)) return write("the thread did not see SIGUSR1\n");
    if (reaped.load(.acquire) != 1) return write("wait failed\n");
    // The pid in decimal, with a NUL after it.
    var rest = info[0];
    var digits: usize = 1;
    while (rest >= 10) : (rest /= 10) digits += 1;
    rest = info[0];
    pid_text[digits] = 0;
    while (digits > 0) : (rest /= 10) {
        digits -= 1;
        pid_text[digits] = @intCast('0' + rest % 10);
    }
    const x = std.Thread.spawn(.{ .allocator = fba.allocator(), .stack_size = 64 << 10 }, execer, .{}) catch return write("no third thread\n");
    x.join();
}
