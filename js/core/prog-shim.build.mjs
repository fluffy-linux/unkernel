// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Assembles prog-enter.wat, prog-pages.wat and prog-shim.wat with Binaryen's
// wasm-as and embeds them in prog-shim.ts, and progs-*.wat in progs-shim.ts,
// so that the SDK runs from source:
//
//   node js/core/prog-shim.build.mjs [--check] [WASM_AS]
//
// WASM_AS is by default vendor/toolchain/binaryen/bin/wasm-as. With --check
// nothing is written; exit 1 if one of them is not what it would write.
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
// What a user's program (prog-preempt.ts) gets at a time: so many simple instructions, 20 us and more.
const FUEL = 1 << 16;
const each = (f) => Array.from({ length: ROOM_LOCALS }, (_, i) => f(i)).join("\n");
const room = `(func $room (param $n i32) ${each((i) => `(local $v${i} v128)`)}
  (if (global.get $never) (then
    ${each((i) => `(local.set $v${i} (v128.load $p offset=${i * 16} (i32.const 0)))`)}
    (call $room (global.get $never))
    ${each((i) => `(v128.store $p offset=${i * 16} (i32.const 0) (local.get $v${i}))`)}))
  (if (local.get $n) (then (call $room (i32.sub (local.get $n) (i32.const 1))))))`;

// $zero_NAME: is the page of 4096 bytes at $at in memory $NAME all zero? 256 bytes at a time.
const any = (name, i, n) => (n === 1 ? `(v128.load $${name} offset=${i * 16} (local.get $at))` : `(v128.or ${any(name, i, n / 2)} ${any(name, i + n / 2, n / 2)})`);
const zero = (name) => `(func $zero_${name} (param $at i32) (result i32) (local $end i32)
  (local.set $end (i32.add (local.get $at) (i32.const 4096)))
  (loop $look
    (if (v128.any_true ${any(name, 0, 16)}) (then (return (i32.const 0))))
    (br_if $look (i32.ne (local.tee $at (i32.add (local.get $at) (i32.const 256))) (local.get $end))))
  (i32.const 1))`;

const dir = mkdtempSync(path.join(tmpdir(), "prog-shim-"));
function assemble(name) {
	const wat = readFileSync(path.join(here, name), "utf8").replace(";;@room@", room).replace(/;;@zero (\w+)@/g, (_, name) => zero(name)).replaceAll("@DEPTH@", String(ROOM_DEPTH - 1)).replaceAll("@FUEL@", String(FUEL));
	writeFileSync(path.join(dir, "in.wat"), wat);
	execFileSync(wasmAs, [path.join(dir, "in.wat"), "--enable-simd", "--enable-mutable-globals", "--enable-bulk-memory",
		"--enable-multimemory", "--enable-exception-handling", "--enable-reference-types", "--enable-threads", "-o", path.join(dir, "out.wasm")]);
	const text = readFileSync(path.join(dir, "out.wasm")).toString("base64");
	return text.replace(/.{1,120}/g, '\n\t"$&" +').replace(/ \+$/, "");
}
const head = (from) => `// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Generated from ${from} by prog-shim.build.mjs; do not edit.
`;
const files = {
	"prog-shim.ts": `${head("prog-enter.wat, prog-pages.wat and prog-shim.wat")}
/** @internal What the kernel calls (prog-enter.wat), base64. */
export const progEnterWasm =${assemble("prog-enter.wat")};

/** @internal What clears and copies a process's memory (prog-pages.wat), base64. */
export const progPagesWasm =${assemble("prog-pages.wat")};

/** @internal The module between a process and the kernel (prog-shim.wat), base64. */
export const progShimWasm =${assemble("prog-shim.wat")};

/** @internal What a user's program gets at a time (prog-preempt.ts). */
export const FUEL = ${FUEL};
`,
	"progs-shim.ts": `${head("progs-enter.wat, progs-memory.wat and progs-shim.wat")}
/** @internal What the kernel calls (progs-enter.wat), base64. */
export const progsEnterWasm =${assemble("progs-enter.wat")};

/** @internal What the kernel does to a process's memory (progs-memory.wat), base64. */
export const progsMemoryWasm =${assemble("progs-memory.wat")};

/** @internal The module between a process and the kernel on one CPU (progs-shim.wat), base64. */
export const progsShimWasm =${assemble("progs-shim.wat")};
`,
};
rmSync(dir, { recursive: true });
for (const [name, out] of Object.entries(files)) {
	const file = path.join(here, name);
	if (!check) writeFileSync(file, out);
	else if (readFileSync(file, "utf8") !== out) {
		console.error(`js/core/${name} is not up to date: run node js/core/prog-shim.build.mjs`);
		process.exit(1);
	}
}
