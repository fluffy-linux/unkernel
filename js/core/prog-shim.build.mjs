// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Assembles prog-tramp.wat, prog-enter.wat, prog-fuel.wat, prog-shim.wat and prog-hop-shim.wat
// with Binaryen's wasm-as and embeds them in prog-shim.ts, so that the SDK runs from source:
//
//   node js/core/prog-shim.build.mjs [--check] [WASM_AS]
//
// WASM_AS is by default vendor/toolchain/binaryen/bin/wasm-as. With --check
// nothing is written; exit 1 if prog-shim.ts is not what it would write.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { wasiErrno } from "./wasi-common.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const check = args[0] === "--check";
if (check) args.shift();
const wasmAs = args[0] ?? path.join(here, "../../vendor/toolchain/binaryen/bin/wasm-as");

// $room: ROOM_DEPTH frames of ROOM_LOCALS v128 each. All of them are live
// across a call in a branch never taken, so the engine reserves them, and
// checks that they fit, whenever the function is entered.
const ROOM_LOCALS = 512;
const ROOM_DEPTH = Number(process.env.KW_PROG_ROOM_DEPTH ?? 8);
const each = (f) => Array.from({ length: ROOM_LOCALS }, (_, i) => f(i)).join("\n");
const room = `(func $room (param $n i32) ${each((i) => `(local $v${i} v128)`)}
  (if (global.get $never) (then
    ${each((i) => `(local.set $v${i} (v128.load $own offset=${i * 16} (i32.const 0)))`)}
    (call $room (global.get $never))
    ${each((i) => `(v128.store $own offset=${i * 16} (i32.const 0) (local.get $v${i}))`)}))
  (if (local.get $n) (then (call $room (i32.sub (local.get $n) (i32.const 1))))))`;

// What a program can import: the shim's functions, one slot of the trampoline's table each.
const EXPORTS = `args_sizes_get args_get environ_sizes_get environ_get fd_prestat_get fd_prestat_dir_name
	fd_close fd_renumber fd_read fd_pread fd_write fd_pwrite fd_seek fd_seek0 fd_tell fd_advise fd_allocate
	fd_filestat_set_size fd_sync fd_datasync fd_filestat_get fd_filestat_get0 path_filestat_get path_filestat_get0
	fd_fdstat_get fd_fdstat_set_flags fd_fdstat_set_rights fd_filestat_set_times path_filestat_set_times path_open
	path_create_directory path_remove_directory path_unlink_file path_rename path_link path_symlink path_readlink
	fd_readdir clock_time_get clock_res_get poll_oneoff poll_oneoff0 random_get proc_exit proc_raise sched_yield
	sock_accept sock_recv sock_send sock_shutdown poll`.split(/\s+/);
const shimText = readFileSync(path.join(here, "prog-shim.wat"), "utf8");
/** Its type, whether it has a result, and its parameters as arguments. */
function signature(name) {
	const sig = new RegExp(`\\(func \\$${name}((?:\\s*\\((?:param|result) [^)]*\\))*)`).exec(shimText);
	if (!sig) throw new Error(`prog-shim.wat has no $${name}`);
	const types = (what) => [...sig[1].matchAll(/\((param|result) ([^)]*)\)/g)].filter((m) => m[1] === what).map((m) => m[2].split(" ").at(-1));
	const type = [...types("param").map((t) => `(param ${t})`), ...types("result").map((t) => `(result ${t})`)].join(" ");
	return { type, result: types("result").length > 0, args: types("param").map((_, i) => `(local.get ${i})`).join(" ") };
}
const exportsText = EXPORTS.map((name, slot) => {
	const { type, args } = signature(name);
	return `(func (export "${name}") ${type} (call_indirect $t ${type} ${args} (i32.const ${slot})))`;
}).join("\n");

// prog-hop-shim.wat: those that do not use $k, and the others behind its gate. "poll" is not in it.
const UNGATED = "args_sizes_get environ_sizes_get fd_prestat_get fd_prestat_dir_name fd_advise fd_fdstat_set_rights proc_raise".split(" ");
const gated = (name) => name !== "poll" && !UNGATED.includes(name);
const gatedText = EXPORTS.filter(gated).map((name) => {
	const { type, result, args } = signature(name), call = `(call $${name} ${args})`;
	return `(func $gated_${name} ${type} ${result ? "(local $r i32)" : ""}
    (try (do (call $enter) ${result ? `(local.set $r ${call})` : call} (call $leave)) (catch_all (global.set $broken (i32.const 1)) (unreachable)))
    ${result ? "(local.get $r)" : ""})`;
}).join("\n");

// prog-hop-shim.wat's $wasi_errno: a Linux errno's WASI one, 8 of them in an i64.
const words = Array.from({ length: 32 }, (_, w) => Array.from({ length: 8 }, (_, i) => BigInt(w || i ? wasiErrno(w * 8 + i) : 0) << BigInt(8 * i)).reduce((a, b) => a | b));
while (words.at(-1) === words.at(-2)) words.pop(); // the last one is every other's
const errnos = `(func $wasi_errno (param $e i32) (result i32)
    (local $w i64)
    (local.set $w ${words.slice(0, -1).reduceRight((rest, w, i) => `(if (result i64) (i32.eq (i32.shr_u (local.get $e) (i32.const 3)) (i32.const ${i})) (then (i64.const ${w})) (else ${rest}))`, `(i64.const ${words.at(-1)})`)})
    (i32.wrap_i64 (i64.and (i64.shr_u (local.get $w) (i64.shl (i64.extend_i32_u (i32.and (local.get $e) (i32.const 7))) (i64.const 3))) (i64.const 255))))`;

const dir = mkdtempSync(path.join(tmpdir(), "prog-shim-"));
function assemble(name) {
	const wat = readFileSync(path.join(here, name), "utf8").replace(";;@room@", room).replaceAll("@DEPTH@", String(ROOM_DEPTH - 1))
		.replace(";;@exports@", exportsText).replaceAll("@SLOTS@", String(EXPORTS.length)).replace(";;@errnos@", errnos).replace(";;@gated@", gatedText)
		// The hop shim's program does not poll: that slot, the last, stays empty.
		.replace("@ELEM@", (name === "prog-hop-shim.wat" ? EXPORTS.filter((n) => n !== "poll").map((n) => (gated(n) ? "$gated_" : "$") + n) : EXPORTS.map((n) => "$" + n)).join(" "));
	writeFileSync(path.join(dir, "in.wat"), wat);
	execFileSync(wasmAs, [path.join(dir, "in.wat"), "--enable-simd", "--enable-mutable-globals", "--enable-bulk-memory",
		"--enable-multimemory", "--enable-exception-handling", "--enable-reference-types", "--enable-threads", "-o", path.join(dir, "out.wasm")]);
	const text = readFileSync(path.join(dir, "out.wasm")).toString("base64");
	return text.replace(/.{1,120}/g, '\n\t"$&" +').replace(/ \+$/, "");
}
const out = `// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Generated from prog-tramp.wat, prog-enter.wat, prog-fuel.wat, prog-shim.wat and prog-hop-shim.wat by prog-shim.build.mjs; do not edit.

/** @internal What a program imports (prog-tramp.wat), base64. */
export const progTrampWasm =${assemble("prog-tramp.wat")};

/** @internal What the kernel calls (prog-enter.wat), base64. */
export const progEnterWasm =${assemble("prog-enter.wat")};

/** @internal What a program calls when it ran long enough (prog-fuel.wat), base64. */
export const progFuelWasm =${assemble("prog-fuel.wat")};

/** @internal The module between a program and the kernel (prog-shim.wat), base64. */
export const progShimWasm =${assemble("prog-shim.wat")};

/** @internal The module between a program in a worker and its task (prog-hop-shim.wat), base64. */
export const progHopShimWasm =${assemble("prog-hop-shim.wat")};
`;
rmSync(dir, { recursive: true });
const file = path.join(here, "prog-shim.ts");
if (check) {
	if (readFileSync(file, "utf8") !== out) {
		console.error("js/core/prog-shim.ts is not up to date: run node js/core/prog-shim.build.mjs");
		process.exit(1);
	}
} else writeFileSync(file, out);
