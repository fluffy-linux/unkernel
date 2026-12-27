// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Checks the rewriter that makes kwprog's programs preemptible
// (js/core/prog-preempt.ts) without a kernel:
//
//   node test/wasm-preempt.ts [FILE.wasm...]
//   FUZZ=N SEED=N   random modules to compare (default 300)
//
//  1. Every opcode and sub-opcode there can be, with several immediates: the
//     rewriter must find the same length as the engine, or refuse it. What
//     the engine does not know must be refused.
//  2. Modules that use one feature each (tail calls, exceptions old and new,
//     SIMD, atomics, multi-value, multi-memory, references, bulk memory) give
//     the same results rewritten, and poll.
//  3. Random modules of Binaryen's fuzzer give the same results rewritten.
//  4. Modules that wander through random control flow and say how much they
//     work: between two polls it is never more than a constant.
//  5. Modules that try not to poll (test/wasi/attacks.ts), each in a thread of
//     its own with the kernel's part played by JavaScript: the longest time
//     between two polls, at most WORST ms (default 40: other work on the
//     machine shows here), or that they are refused.
// With files: each must be rewritten to a valid module; prints how fast.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { compilePreemptible, ENTRY_EXPORT, makePreemptible, REFUEL_EXPORT, UnsupportedModule } from "../js/core/prog-preempt.ts";
import { progFuelWasm } from "../js/core/prog-shim.ts";
import { attacks, build, inits, join, num, QUIET, QUIET_LIMIT, times, uleb, wander } from "./wasi/attacks.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = (name: string) => path.join(root, "vendor/toolchain/binaryen/bin", name);

if (!isMainThread) {
	await attacked(workerData as number);
	process.exit(0);
}
const files = process.argv.slice(2);
if (files.length) {
	let bad = 0;
	for (const file of files) {
		const bytes = readFileSync(file);
		try {
			const t = performance.now();
			const out = makePreemptible(bytes, false);
			const ms = performance.now() - t, valid = WebAssembly.validate(out);
			if (!valid && WebAssembly.validate(bytes)) {
				bad++;
				await WebAssembly.compile(out).catch((e: Error) => console.log(e.message));
			}
			console.log(`${valid ? "ok  " : "FAIL"} ${file}: ${bytes.length} -> ${out.length} bytes in ${ms.toFixed(0)} ms (${(bytes.length / 1e3 / ms).toFixed(0)} MB/s)`);
		} catch (e) {
			console.log(`     ${file}: ${(e as Error).message}`);
			if (!(e instanceof UnsupportedModule)) bad++;
		}
	}
	process.exit(bad ? 1 : 0);
}

const section = (id: number, ...body: number[]): number[] => [id, (body.length & 127) | 128, body.length >> 7, ...body];
const str = (s: string): number[] => [s.length, ...[...s].map((c) => c.charCodeAt(0))];

/** A module with something of every kind, whose function 0 is `body`. */
function around(body: number[]): Uint8Array<ArrayBuffer> {
	const code = [1, 1, 0x7f, ...body]; // a local
	return Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0,
		...section(1, 2, 0x60, 0, 0, 0x60, 1, 0x7f, 1, 0x7f),
		...section(3, 1, 0), ...section(4, 2, 0x70, 0, 1, 0x70, 0, 1), ...section(5, 2, 0, 1, 0, 1), ...section(13, 1, 0, 0),
		...section(6, 1, 0x7f, 1, 0x41, 0, 0x0b), ...section(7, 1, ...str("_start"), 0, 0),
		...section(9, 1, 1, 0, 1, 0), ...section(12, 1),
		...section(10, 1, (code.length & 127) | 128, code.length >> 7, ...code), ...section(11, 1, 1, 1, 0)]);
}
/** Where the engine, and where the rewriter, meets the 0xff put after an instruction; else why not. */
function meets(module: Uint8Array<ArrayBuffer>): [number | string, number | string] {
	let engine: number | string = "accepted", own: number | string = "accepted";
	try {
		new WebAssembly.Module(module);
	} catch (e) {
		const m = String((e as Error).message);
		engine = /invalid opcode 0xff\b.*@\+(\d+)/i.test(m) ? Number(/@\+(\d+)/.exec(m)![1]) : m;
	}
	try {
		makePreemptible(module);
	} catch (e) {
		if (!(e instanceof UnsupportedModule)) throw e;
		own = /unknown instruction 0xff at offset (\d+)/.test(e.message) ? Number(/offset (\d+)/.exec(e.message)![1]) : e.message;
	}
	return [engine, own];
}

let failed = 0;
const check = (name: string, f: () => string | void) => {
	try {
		const more = f();
		console.log(`ok   ${name}${more ? `: ${more}` : ""}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${name}: ${(e as Error).stack ?? e}`);
	}
};

check("every opcode has the engine's length, or is refused", () => {
	const wide = (v: number) => [v | 128, 0]; // the same number, longer
	const immediates: number[][] = [];
	for (let a = 0; a < 8; a++) for (const b of [0, 1, 2]) {
		immediates.push([a, b, ...Array(20).fill(0)]);
		immediates.push([...wide(a), ...wide(b), ...wide(0), ...wide(0), ...Array(12).fill(0)]);
	}
	for (const t of [0x40, 0x7f, 0x7b, 0x70, 0x6e, 0x69, 0x63, 0x64]) {
		immediates.push([t, 0x70, 0, 0, 0, 0], [t, 1, 0, 0, 0, 0], [t, 0, 0, 0, 0, 0]);
		immediates.push([1, t, 0, 0, 0], [3, 0, t, t, 0], [3, ...wide(0), 0x6e, 0x6b, 0]);
	}
	for (let a = 0x40; a < 0x45; a++) immediates.push([a, 1, 0, 0, 0], [a, ...wide(1), ...wide(0), 0, 0]); // with a memory index
	immediates.push([3, 0, 0x6d, 0x6c], [3, ...wide(0), 0x6d, 0x6c]); // br_on_cast
	immediates.push([0x40, 2, 0, 0, 0, 0], [0x40, 4, 0, 0, 0, 1, 0, 0, 2, 0, 3, 0], [2, 0, 0, 0, 0], [1, 0x7f, 0], [2, ...wide(0), 0, 0]);

	// unreachable: any operands. Then in an if, a try, its catch_all, a block of an eqref.
	const contexts = [[0], [0, 0x04, 0x40, 0], [0, 0x06, 0x40, 0], [0, 0x06, 0x40, 0x19, 0], [0, 0x02, 0x6d, 0]];
	/** They need a struct or array type, and a module with one is refused. */
	const refusedByType = (op: number[]) => op[0] === 0xfb && op[1]! <= 0x13;
	const known: string[] = [], onlyEngine: string[] = [], onlyOwn: string[] = [], unsure: string[] = [];
	let types = 0;
	const one = (op: number[]) => {
		let sure = 0, same = 0, last: unknown, refusedBy: "engine" | "own" | undefined;
		const name = op.map((x) => x.toString(16)).join(" ");
		patterns: for (const before of contexts) if (!sure) for (const imm of immediates) for (let n = 0; n <= imm.length; n++) {
			if (!n) same = 0;
			const module = around([...before, ...op, ...imm.slice(0, n), 0xff, 0, 0, 0, 0x0b]);
			const [engine, own] = meets(module);
			if (typeof engine === "number") {
				if (own !== engine) {
					assert.match(String(own), /^(an? unknown|a memory.atomic.wait)/, `${name} ${imm.slice(0, n)}: engine ${engine}, rewriter ${own}`);
					refusedBy = "own";
				} else if (++sure === 12) break patterns;
				break;
			}
			// The same complaint again: about what comes before the end, whatever follows.
			if (engine === last && ++same === 3 && name !== "fd d") break; // but a shuffle of 16 lanes
			last = engine;
			// Unknown to the engine: whatever follows.
			if (/invalid( \w+)? opcode|not enabled|enable with/i.test(engine) && !/0xff/.test(engine)) {
				if (typeof own === "number" && !/enable/.test(engine)) onlyOwn.push(`${name}: ${engine}`);
				refusedBy ??= "engine";
				if (!/enable/.test(engine)) return;
			}
		}
		if (refusedByType(op)) {
			assert.match(String(meets(around([0, ...op, 0, 0, 0, 0xff, 0, 0, 0, 0x0b]))[1]), /^an unknown instruction 0xfb/, name);
			types++;
		} else if (sure) known.push(name);
		else if (refusedBy === "own") onlyEngine.push(name);
		else if (!refusedBy) unsure.push(`${name}: ${last}`);
	};
	for (let op = 0; op < 0xff; op++) if (op < 0xfb) one([op]);
	for (const prefix of [0xfb, 0xfc, 0xfd, 0xfe]) for (let sub = 0; sub < 0x200; sub++) one(sub < 128 ? [prefix, sub] : [prefix, (sub & 127) | 128, sub >> 7]);
	assert.deepEqual(unsure, [], "no immediates found that the engine takes");
	assert.deepEqual(onlyOwn, [], "taken by the rewriter, not by the engine");
	return `${known.length} known to both; ${types} about structs and arrays; only to the engine: ${onlyEngine.join(", ") || "none"}`;
});
check("memory arguments with bits that say something unknown are refused", () => {
	// i32.load, v128.load, i32.atomic.load, with the flags as one byte and as two.
	for (const op of [[0x28], [0xfd, 0], [0xfe, 0x10]]) for (let flags = 0; flags < 0x100; flags++) for (const as of flags < 0x80 ? [[flags], [flags | 0x80, 0]] : [[flags & 127 | 0x80, 1]]) {
		const known = (flags & 0x3f) <= 4 && flags < 0x80, [, own] = meets(around([...num(0), ...op, ...as, ...(flags & 0x40 ? [1] : []), 0, 0xff, 0, 0, 0x0b]));
		if (known) assert.equal(typeof own, "number", `${op} ${as}: ${own}`);
		else assert.match(String(own), /^unknown memory argument flags/, `${op} ${as}`);
	}
});
const tmp = mkdtempSync(path.join(tmpdir(), "kwprog-"));
const assemble = (wat: string): Uint8Array<ArrayBuffer> => {
	writeFileSync(path.join(tmp, "in.wat"), wat);
	execFileSync(bin("wasm-as"), ["-all", "--disable-custom-descriptors", path.join(tmp, "in.wat"), "-o", path.join(tmp, "out.wasm")]);
	return new Uint8Array(readFileSync(path.join(tmp, "out.wasm")));
};

// (func (result i32)): h.f's result, or a trap if that is negative, or if it throws (that the stack ends): nothing
// else may come from the kernel's side. (The table takes only Wasm functions.)
const lift = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, ...section(1, 1, 0x60, 0, 1, 0x7f), ...section(2, 1, 1, 0x68, 1, 0x66, 0, 0),
	...section(3, 1, 0), ...section(7, 1, 1, 0x66, 0, 1), ...section(10, 1, 29, 1, 1, 0x7f, 0x02, 0x40, 0x1f, 0x7f, 1, 0x02, 0,
		0x10, 0, 0x22, 0, 0x41, 0, 0x48, 0x04, 0x40, 0x00, 0x0b, 0x20, 0, 0x0f, 0x0b, 0x1a, 0x0b, 0x00, 0x0b)]));

// (func (param i32) (result i32)): h.f's result, or a trap if that is negative.
const guard = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, ...section(1, 1, 0x60, 1, 0x7f, 1, 0x7f), ...section(2, 1, 1, 0x68, 1, 0x66, 0, 0),
	...section(3, 1, 0), ...section(7, 1, 1, 0x66, 0, 1), ...section(10, 1, 17, 0, 0x20, 0, 0x10, 0, 0x22, 0, 0x41, 0, 0x48, 0x04, 0x40, 0x00, 0x0b, 0x20, 0, 0x0b)]));

/** What every export returns, in order, what the imports were called with, and the memories at the end. Polls after every `fuel` units. */
function outcome(bytes: Uint8Array<ArrayBuffer>, fuel = 0): { log: string[]; polls: number; memories: Uint8Array[]; overflow: boolean } {
	const module = new WebAssembly.Module(bytes), log: string[] = [], imports: Record<string, Record<string, unknown>> = {};
	let polls = 0, overflow = false;
	const show = (v: unknown): string => typeof v === "function" ? "function" : typeof v === "object" && v ? Array.isArray(v) ? v.map(show).join() : "object" : String(v);
	for (const i of WebAssembly.Module.imports(module)) {
		const m = (imports[i.module] ??= {});
		if (i.kind === "function") m[i.name] = (...args: unknown[]) => {
			log.push(`${i.name}(${args.map(show).join()})`);
			return 0;
		};
		else if (i.kind === "memory") m[i.name] = new WebAssembly.Memory({ initial: 16, maximum: 32 });
		else if (i.kind === "table") m[i.name] = new WebAssembly.Table({ initial: 32, element: "anyfunc" });
		else if (i.kind === "global") m[i.name] = 42;
		else m[i.name] = new WebAssembly.Tag({ parameters: i.name === "wasmtag" ? ["i32"] : ["externref"] });
	}
	let exports: WebAssembly.Exports;
	try {
		exports = new WebAssembly.Instance(module, imports as WebAssembly.Imports).exports;
		if (fuel) {
			(exports[REFUEL_EXPORT] as WebAssembly.Table).set(0, new WebAssembly.Instance(lift, { h: { f: () => (polls++, fuel) } }).exports.f);
			(exports[ENTRY_EXPORT] as () => void)();
		}
	} catch (e) { // the start function, or a segment
		log.push(`instantiation: ${(e as Error).message}`);
		return { log, polls, memories: [], overflow: e instanceof RangeError };
	}
	const memories: WebAssembly.Memory[] = [];
	for (const [name, x] of Object.entries(exports)) {
		if (x instanceof WebAssembly.Memory) memories.push(x);
		if (typeof x !== "function" || name === ENTRY_EXPORT) continue;
		try {
			log.push(`${name}: ${show(x(...Array(x.length).fill(1)))}`);
		} catch (e) {
			// How deep the stack goes is not the same: nothing can be compared from there on.
			if ((overflow = e instanceof RangeError)) break;
			log.push(`${name}: ${e instanceof Error ? e.message : show(e)}`);
		}
	}
	return { log, polls, memories: memories.map((m) => new Uint8Array(m.buffer)), overflow };
}
function same(bytes: Uint8Array<ArrayBuffer>, fuel: number): { polls: number; log: string[]; overflow: boolean } {
	const a = outcome(bytes), b = outcome(makePreemptible(bytes, false), fuel);
	if (!a.overflow && !b.overflow) {
		assert.deepEqual(b.log, a.log);
		a.memories.forEach((m, i) => assert.ok(Buffer.compare(m, b.memories[i]!) === 0, `memory ${i} differs`));
	}
	return { polls: b.polls, log: b.log, overflow: a.overflow || b.overflow };
}

const features = assemble(readFileSync(path.join(root, "test/wasi/features.wat"), "utf8"));
for (const fuel of [1, 1000, 1000000]) check(`every feature gives the same results, ${fuel} units of fuel at a time`, () => {
	const { polls, log } = same(features, fuel);
	assert.equal(log.length, 8 + 2, log.join("\n")); // the exports, fd_write, _start
	assert.ok(polls > 20, `${polls} polls`);
	return `${polls} polls`;
});

check("a range past the end traps, 4 GiB of memory included", () => {
	const wat = (pages: number, body: string) => assemble(`(module (memory (export "memory") ${pages}) (func (export "_start") ${body}))`);
	for (const op of ["(memory.fill (i32.const 0xffff0000) (i32.const 1) (i32.const 0x20000))",
		"(memory.copy (i32.const 0) (i32.const 0xffff0000) (i32.const 0x100000))", "(memory.copy (i32.const 0xffff0000) (i32.const 0) (i32.const 0x100000))"])
		for (const pages of [40, 65536]) {
			const out = outcome(makePreemptible(wat(pages, op), false), 1000);
			assert.match(out.log[0]!, /memory access out of bounds/, `${pages} pages: ${op}`);
			assert.equal(out.memories[0]!.subarray(0, 65536).findIndex((x) => x !== 0), -1);
		}
});

check("memory.init of more than a piece", () => {
	for (const [from, n] of [[0, 600000], [12345, 300000], [1, 600000], [0xfffff000, 0x2000]] as const) {
		const plain = build({ pages: 20, data: 600000, funcs: [{ code: [...num(70001), ...num(from | 0), ...num(n), 0xfc, 0x08, 0, 0] }] });
		const { log } = same(plain, 1000);
		assert.match(log[0]!, from + n > 600000 ? /memory access out of bounds/ : /^_start: undefined/);
	}
});

// As bytes: wasm-as writes them in another way.
check("labels of branches out of loops: values taken along, the function's own, handlers", () => {
	/** local 0 += 1; is it less than `n`? */
	const next = (n: number) => [0x20, 0, ...num(1), 0x6a, 0x22, 0, ...num(n), 0x48], value = [0x20, 0, ...num(7), 0x6c];
	const bodies: Record<string, number[]> = {
		"a br_if to the function's end": [0x03, 0x40, ...value, ...next(100), 0x45, 0x0d, 1, 0x1a, 0x0c, 0, 0x0b, 0x00],
		"a br_if to a loop with a parameter": [...num(3), 0x03, 1, 0x10, 0, 0x21, 1, 0x03, 0x40, ...value, ...next(5), 0x0d, 1, 0x1a, ...next(100), 0x0d, 0, 0x0b, 0x0b, 0x20, 1],
		"a try_table's catch to a block with a result": [0x02, 0x7f, 0x03, 0x40, 0x03, 0x40, 0x1f, 0x40, 1, 0, 0, 2, ...value, 0x21, 1, 0x0b, ...next(50), 0x0d, 0, 0x0b, ...next(100), 0x0d, 0, 0x0b, 0x20, 1, 0x0b],
		"a delegate": [0x06, 0x40, 0x03, 0x40, 0x06, 0x40, ...value, 0x21, 1, 0x18, 1, ...next(50), 0x0d, 0, 0x0b, 0x19, 0x0b, 0x20, 1],
	};
	for (const [name, code] of Object.entries(bodies)) {
		const plain = build({ tags: [1], imports: ["n"], funcs: [{ code: [] }, { type: 2, locals: [[2, 0x7f]], code }], exports: [[...str("f"), 0, 2]] });
		assert.ok(WebAssembly.validate(plain), name);
		const { log } = same(plain, 100);
		assert.match(log.find((l) => l.startsWith("f: ")) ?? "", /^f: \d+$/, name);
	}
});

check("random modules give the same results", () => {
	const n = Number(process.env.FUZZ ?? 300), counts = { compared: 0, refused: 0, overflows: 0, polls: 0, bytes: 0 };
	let seed = Number(process.env.SEED ?? 1);
	for (let i = 0; i < n; i++) {
		const input = new Uint8Array(200 + ((i * 7919) % 20000)).map(() => (seed = Math.imul(seed, 1103515245) + 12345) >>> 16);
		writeFileSync(path.join(tmp, "in"), input);
		// Without what V8 has no or only a flagged implementation of.
		execFileSync(bin("wasm-opt"), [path.join(tmp, "in"), "-ttf", "-all", "--disable-custom-descriptors", "--disable-gc", "--disable-shared-everything", "--disable-fp16", "--disable-strings",
			"--disable-stack-switching", "--disable-memory64", "--disable-custom-page-sizes", "--disable-relaxed-atomics", "--disable-acquire-release-atomics", "--disable-multibyte",
			"--disable-wide-arithmetic", "--disable-compact-imports",
			...(i % 3 ? ["--disable-exception-handling"] : []), // with them, most have a table or a global of exceptions, and are refused
			...(i % 4 ? ["--disable-threads"] : []), /* memory.atomic.wait is refused */ "-o", path.join(tmp, "fuzz.wasm")], { stdio: "pipe" });
		const bytes = new Uint8Array(readFileSync(path.join(tmp, "fuzz.wasm")));
		if (!WebAssembly.validate(bytes)) {
			counts.refused++;
			continue;
		}
		try {
			const r = same(bytes, 1 + ((i * 31) % 5000));
			counts.compared++;
			counts.polls += r.polls;
			counts.bytes += bytes.length;
			if (r.overflow) counts.overflows++;
		} catch (e) {
			if (e instanceof UnsupportedModule && /memory.atomic.wait|no functions|a table of exceptions|a global that holds an exception/.test(e.message)) {
				counts.refused++;
				continue;
			}
			const saved = path.join(tmpdir(), "kwprog-fuzz-failure.wasm");
			writeFileSync(saved, bytes);
			throw new Error(`module ${i} (${saved}): ${(e as Error).message}`);
		}
	}
	assert.ok(counts.compared > n / 2 && counts.polls > 0);
	return Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ");
});
rmSync(tmp, { recursive: true });

check("random control flow never works for long without a poll", () => {
	/** Units of fuel at a time; what is allowed: that, and what may be unpaid. */
	const LOT = 16384, MOST = LOT + 8192;
	const n = Number(process.env.FUZZ ?? 300) * 2;
	let seed = Number(process.env.SEED ?? 1), most = 0, total = 0, polls = 0;
	const random = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 8) / 2 ** 24;
	for (let i = 0; i < n; i++) {
		const bytes = wander(random);
		new WebAssembly.Module(bytes); // it is valid
		let since = 0, left = 1000000, seen = 0, memory = new Int32Array(0);
		/** Counts what it worked without a call, too. */
		const quietly = (): number => {
			const units = memory[QUIET >> 2]! - seen;
			seen += units;
			total += units;
			return (since += units);
		};
		const work = (units: number): number => {
			total += units;
			quietly();
			since += units;
			most = Math.max(most, since);
			return (left -= units + 10) < 0 || since >= MOST ? -1 : Math.floor(random() * 256);
		};
		const { exports } = new WebAssembly.Instance(new WebAssembly.Module(makePreemptible(bytes)), { h: { work: new WebAssembly.Instance(guard, { h: { f: work } }).exports.f! } });
		memory = new Int32Array((exports.memory as WebAssembly.Memory).buffer);
		memory[QUIET_LIMIT >> 2] = 2 * MOST;
		(exports[REFUEL_EXPORT] as WebAssembly.Table).set(0, new WebAssembly.Instance(lift, { h: { f: () => {
			most = Math.max(most, quietly());
			polls++;
			left -= 100 + since / 10;
			since = 0;
			memory[QUIET_LIMIT >> 2] = seen + 2 * MOST;
			return left < 0 ? -1 : LOT;
		} } }).exports.f);
		try {
			(exports[ENTRY_EXPORT] as () => void)();
		} catch (e) { // enough, too much recursion, or its own exception
			if (!(e instanceof WebAssembly.RuntimeError || e instanceof RangeError || e instanceof (WebAssembly as unknown as { Exception: new () => Error }).Exception)) throw e;
		}
		assert.ok(quietly() < MOST, `module ${i}: ${since} instructions without a poll`);
	}
	return `${n} modules, ${(total / 1e6).toFixed(0)} million instructions, ${polls} polls, at most ${most} instructions between two`;
});

const worst = Number(process.env.WORST ?? 40);

/** Rewrites it as the host does: the ms of the longest step, and how many there were (or those until it was refused). */
async function steps(bytes: Uint8Array<ArrayBuffer>): Promise<{ longest: number; steps: number; error?: unknown }> {
	let longest = 0, steps = 1, error: unknown, last = performance.now();
	const step = () => (longest = Math.max(longest, performance.now() - last));
	try {
		await compilePreemptible(bytes, async () => {
			step();
			steps++;
			await new Promise((resolve) => setImmediate(resolve));
			last = performance.now();
		}, async () => (step(), last = Infinity, lift));
	} catch (e) { error = e; }
	return { longest, steps, error };
}
{
	const large = (id: number, ...body: (number[] | Uint8Array)[]) => join([id], uleb(join(...body).length), ...body);
	const parts = { 1: large(1, [1, 0x60, 0, 0]), 3: section(3, 1, 0), 7: section(7, 1, ...str("_start"), 0, 0), 10: section(10, 1, 2, 0, 0x0b) };
	const module = (own: Record<number, number[] | Uint8Array>) => join([0, 97, 115, 109, 1, 0, 0, 0], ...Object.values({ ...parts, ...own }));
	const type = [0x60, 0, 0], many = 600000;
	const modules: Record<string, Uint8Array<ArrayBuffer>> = {
		types: module({ 1: large(1, uleb(many), times(many, type)) }), "types in a group": module({ 1: large(1, [2, ...type, 0x4e], uleb(many), times(many, type)) }),
		globals: module({ 6: large(6, uleb(400000), times(400000, [0x7f, 0, 0x41, 0, 0x0b])) }), "element expressions": module({ 9: large(9, [1, 5, 0x70], uleb(1 << 18), times(1 << 18, [0xd2, 0, 0x0b])) }),
		"functions that poll at first": module({ 3: large(3, uleb(500000), new Uint8Array(500000)), 10: large(10, uleb(500000), times(500000, [22, 0, ...Array(20).fill(1), 0x0b])) }),
	};
	const took: string[] = [], late: string[] = [];
	for (const [name, bytes] of Object.entries(modules)) {
		const r = await steps(bytes);
		took.push(`${name} ${r.longest.toFixed(0)}`);
		if (r.error || r.longest > worst) late.push(`${name}: ${r.error ?? `${r.longest.toFixed(0)} ms`}`);
	}
	check("a module that declares much is read in short steps", () => {
		assert.deepEqual(late, []);
		return `ms of the longest: ${took.join(", ")}`;
	});
	// The second function is not valid; much comes after it.
	const functions = 100, body = join(uleb(400002), [0], new Uint8Array(400000).fill(1), [0x0b]);
	const endless = (second: number[]) => module({ 3: large(3, [functions], new Uint8Array(functions)), 10: large(10, [functions, 2, 0, 0x0b], second, ...Array<Uint8Array>(functions - 2).fill(body)) });
	const valid = await steps(endless([3, 0, 1, 0x0b])), not = await steps(endless([3, 0, 0x1a, 0x0b]));
	check("nothing more is done for a module once the engine has refused it", () => {
		assert.equal(valid.error, undefined);
		assert.ok(not.error instanceof WebAssembly.CompileError, `${not.error}`);
		assert.ok(not.steps < valid.steps / 2, `${not.steps} steps, ${valid.steps} for a valid one`);
	});
}
check("memory.init of as many segments as there may be", () => {
	assert.equal(same(build({ empty: 1000, funcs: [{ code: inits(1000) }] }), 1000).log[0], "_start: undefined");
});

for (const [i, { name, refused }] of attacks.entries()) {
	const worker = new Worker(fileURLToPath(import.meta.url), { workerData: i });
	const got = await new Promise<number | string>((resolve) => {
		const timer = setTimeout(() => resolve("it does not poll"), 20000);
		worker.once("message", resolve).once("error", (e) => resolve(`${e}`)).once("exit", () => clearTimeout(timer));
	});
	await worker.terminate();
	check(`attack: ${name}`, () => {
		if (typeof got === "string") {
			assert.ok(refused && got.startsWith("refused"), got);
			return got;
		}
		assert.ok(!refused, "not refused");
		assert.ok(got <= worst, `${got.toFixed(1)} ms without a poll`);
		return `at most ${got.toFixed(2)} ms without a poll`;
	});
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);

/** In a thread: runs attack `i` for a second; answers with the most ms between two polls, or why it does not run. */
async function attacked(i: number): Promise<void> {
	let module: WebAssembly.Module;
	try {
		module = await compilePreemptible(attacks[i]!.module(), () => Promise.resolve());
	} catch (e) {
		if (!(e instanceof UnsupportedModule || e instanceof WebAssembly.CompileError)) throw e;
		return parentPort!.postMessage(`refused: ${e.message.slice(0, 120)}`);
	}
	let most = 0, last = 0, end = 0;
	const poll = () => {
		const now = performance.now();
		most = Math.max(most, now - last);
		last = performance.now();
		return now > end ? 1 : 0;
	};
	// As the kernel's end of a program: a trap, which it cannot catch. (if (h.f()) unreachable)
	const trap = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 8, 2, 0x60, 0, 1, 0x7f, 0x60, 0, 0,
		2, 7, 1, 1, 104, 1, 102, 0, 0, 3, 2, 1, 1, 7, 5, 1, 1, 102, 0, 1, 10, 10, 1, 8, 0, 0x10, 0, 0x04, 0x40, 0x00, 0x0b, 0x0b])), { h: { f: poll } }).exports;
	const { exports } = new WebAssembly.Instance(module);
	const fuel = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(progFuelWasm, "base64")), { tramp: { poll: trap.f! }, host: { now: () => performance.now() } } as WebAssembly.Imports).exports;
	(exports[REFUEL_EXPORT] as WebAssembly.Table).set(0, fuel.refuel);
	last = performance.now();
	end = last + 1000;
	try {
		(exports[ENTRY_EXPORT] as () => void)();
	} catch (e) {
		if (!(e instanceof WebAssembly.RuntimeError)) throw e;
	}
	parentPort!.postMessage(Math.max(most, performance.now() - last));
}
