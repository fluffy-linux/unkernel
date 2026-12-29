// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Jeremy Su
const jit_tests = @import("x64/jit/tests.zig");

export fn kwemu_test_compile_hook() void {
    jit_tests.compileHook();
}

test {
    _ = @import("tests_x64_interp.zig");
    _ = @import("x64/jit/emit.zig");
    _ = jit_tests;
    _ = @import("x64/jit/tests_vec.zig");
    _ = @import("x64/jit/tests_mmx.zig");
    _ = @import("x64/jit/tests_fp.zig");
    _ = @import("x64/jit/tests_x87.zig");
    _ = @import("x64/jit/tests_int.zig");
    _ = @import("x64/jit/tests_string.zig");
    _ = @import("x64/jit/tests_vecf.zig");
    _ = @import("x64/jit/tests_vech.zig");
    _ = @import("x64/jit/tests_xstate.zig");
    _ = @import("x64/jit/tests_fpmem.zig");
    _ = @import("emu/kwemu.zig");
}
