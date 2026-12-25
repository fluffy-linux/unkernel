// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Assembles prog-tramp.wat and prog-shim.wat with Binaryen's wasm-as and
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

const dir = mkdtempSync(path.join(tmpdir(), "prog-shim-"));
function assemble(name) {
	const wat = readFileSync(path.join(here, name), "utf8").replace(";;@room@", room).replaceAll("@DEPTH@", String(ROOM_DEPTH - 1));
	writeFileSync(path.join(dir, "in.wat"), wat);
	execFileSync(wasmAs, [path.join(dir, "in.wat"), "--enable-simd", "--enable-mutable-globals", "--enable-bulk-memory",
		"--enable-multimemory", "--enable-exception-handling", "--enable-reference-types", "-o", path.join(dir, "out.wasm")]);
	const text = readFileSync(path.join(dir, "out.wasm")).toString("base64");
	return text.replace(/.{1,120}/g, '\n\t"$&" +').replace(/ \+$/, "");
}
const out = `// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Generated from prog-tramp.wat and prog-shim.wat by prog-shim.build.mjs; do not edit.

/** @internal What a program imports (prog-tramp.wat), base64. */
export const progTrampWasm =${assemble("prog-tramp.wat")};

/** @internal The module between a program and the kernel (prog-shim.wat), base64. */
export const progShimWasm =${assemble("prog-shim.wat")};
`;
rmSync(dir, { recursive: true });
const file = path.join(here, "prog-shim.ts");
if (check) {
	if (readFileSync(file, "utf8") !== out) {
		console.error("js/core/prog-shim.ts is not up to date: run node js/core/prog-shim.build.mjs");
		process.exit(1);
	}
} else writeFileSync(file, out);
