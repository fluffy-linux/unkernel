// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Assembles prog-tramp.wat, prog-shim.wat and prog-keep.wat with Binaryen's wasm-as and
// embeds them in prog-shim.ts, so that the SDK runs from source:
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

// What a program can import: the shim's functions, one slot of the trampoline's table each.
const EXPORTS = `args_sizes_get args_get environ_sizes_get environ_get fd_prestat_get fd_prestat_dir_name
	fd_close fd_renumber fd_read fd_pread fd_write fd_pwrite fd_seek fd_seek0 fd_tell fd_advise fd_allocate
	fd_filestat_set_size fd_sync fd_datasync fd_filestat_get fd_filestat_get0 path_filestat_get path_filestat_get0
	fd_fdstat_get fd_fdstat_set_flags fd_fdstat_set_rights fd_filestat_set_times path_filestat_set_times path_open
	path_create_directory path_remove_directory path_unlink_file path_rename path_link path_symlink path_readlink
	fd_readdir clock_time_get clock_res_get poll_oneoff poll_oneoff0 random_get proc_exit proc_raise sched_yield
	sock_accept sock_recv sock_send sock_shutdown`.split(/\s+/);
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

// Those that do not use $k (clock_time_get: only what is there for good), and the others behind its gate.
const UNGATED = "args_sizes_get environ_sizes_get fd_prestat_get fd_prestat_dir_name fd_advise fd_fdstat_set_rights proc_raise clock_time_get".split(" ");
// What one of them calls, only when it has to.
const INNER = ["gettime"];
const gated = (name) => !UNGATED.includes(name);
const gatedText = [...EXPORTS.filter(gated), ...INNER].map((name) => {
	const { type, result, args } = signature(name), call = `(call $${name} ${args})`;
	return `(func $gated_${name} ${type} ${result ? "(local $r i32)" : ""}
    (try (do (call $enter) ${result ? `(local.set $r ${call})` : call} (call $leave)) (catch_all (global.set $broken (i32.const 1)) (unreachable)))
    ${result ? "(local.get $r)" : ""})`;
}).join("\n");

// $wasi_errno: a Linux errno's WASI one, 8 of them in an i64.
const words = Array.from({ length: 32 }, (_, w) => Array.from({ length: 8 }, (_, i) => BigInt(w || i ? wasiErrno(w * 8 + i) : 0) << BigInt(8 * i)).reduce((a, b) => a | b));
while (words.at(-1) === words.at(-2)) words.pop(); // the last one is every other's
const errnos = `(func $wasi_errno (param $e i32) (result i32)
    (local $w i64)
    (local.set $w ${words.slice(0, -1).reduceRight((rest, w, i) => `(if (result i64) (i32.eq (i32.shr_u (local.get $e) (i32.const 3)) (i32.const ${i})) (then (i64.const ${w})) (else ${rest}))`, `(i64.const ${words.at(-1)})`)})
    (i32.wrap_i64 (i64.and (i64.shr_u (local.get $w) (i64.shl (i64.extend_i32_u (i32.and (local.get $e) (i32.const 7))) (i64.const 3))) (i64.const 255))))`;

// The JavaScript functions that the shim imports, for prog-keep.wat.
const hops = [...shimText.matchAll(/\(import "hop" "(\w+)" \(func (\$\w+)((?: \((?:param|result) [^)]*\))*)\)\)/g)].map(([text, , name, type]) => {
	const args = (/\(param ([^)]*)\)/.exec(type)?.[1].split(" ") ?? []).map((t) => ` (${t}.const 0)`).join(""), call = `(call ${name}${args})`;
	return { text, call: type.includes("(result") ? `(drop ${call})` : call };
});

const dir = mkdtempSync(path.join(tmpdir(), "prog-shim-"));
function assemble(name) {
	const wat = readFileSync(path.join(here, name), "utf8").replace(";;@exports@", exportsText).replaceAll("@SLOTS@", String(EXPORTS.length)).replace(";;@errnos@", errnos).replace(";;@gated@", gatedText)
		.replace(";;@hops@", hops.map((h) => h.text).join("\n")).replace(";;@calls@", hops.map((h) => h.call).join("\n"))
		.replace("@ELEM@", EXPORTS.map((n) => (gated(n) ? "$gated_" : "$") + n).join(" "));
	writeFileSync(path.join(dir, "in.wat"), wat);
	execFileSync(wasmAs, [path.join(dir, "in.wat"), "--enable-simd", "--enable-mutable-globals", "--enable-bulk-memory",
		"--enable-multimemory", "--enable-exception-handling", "--enable-reference-types", "--enable-threads", "-o", path.join(dir, "out.wasm")]);
	const text = readFileSync(path.join(dir, "out.wasm")).toString("base64");
	return text.replace(/.{1,120}/g, '\n\t"$&" +').replace(/ \+$/, "");
}
const out = `// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Generated from prog-tramp.wat, prog-shim.wat and prog-keep.wat by prog-shim.build.mjs; do not edit.

/** @internal What a program imports (prog-tramp.wat), base64. */
export const progTrampWasm =${assemble("prog-tramp.wat")};

/** @internal The module between a program and its task (prog-shim.wat), base64. */
export const progShimWasm =${assemble("prog-shim.wat")};

/** @internal What keeps V8's wrappers of the shim's imports (prog-keep.wat), base64. */
export const progKeepWasm =${assemble("prog-keep.wat")};
`;
rmSync(dir, { recursive: true });
const file = path.join(here, "prog-shim.ts");
if (check) {
	if (readFileSync(file, "utf8") !== out) {
		console.error("js/core/prog-shim.ts is not up to date: run node js/core/prog-shim.build.mjs");
		process.exit(1);
	}
} else writeFileSync(file, out);
