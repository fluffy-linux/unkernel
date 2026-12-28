// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WASI modules of someone who means to stall the machine or its host: each
// runs for ever, takes all that it can, or is slow to compile. For
// test/wasm-programs-stress.ts (another process's latency, in the guest).

const I32 = 0x7f, FUNCREF = 0x70, VOID = 0x40;
const LOOP = 0x03, THROW = 0x08, BR = 0x0c, TRY = 0x06, CATCH_ALL = 0x19, END = 0x0b, IF = 0x04, BR_IF = 0x0d, BLOCK = 0x02;
const CALL = 0x10, CALL_INDIRECT = 0x11, DROP = 0x1a, GET = 0x20, SET = 0x21, TEE = 0x22, GROW = 0x40, CONST = 0x41;
const EQZ = 0x45, ADD = 0x6a, SUB = 0x6b, MUL = 0x6c;

type Bytes = number[] | Uint8Array;
const uleb = (v: number): number[] => {
	const r: number[] = [];
	for (; v > 127; v = Math.floor(v / 128)) r.push((v % 128) | 128);
	return [...r, v];
};
const sleb = (v: number): number[] => {
	const r: number[] = [];
	for (; v > 63 || v < -64; v >>= 7) r.push((v & 127) | 128);
	return [...r, v & 127];
};
export const num = (v: number): number[] => [CONST, ...sleb(v)];
const cat = (parts: Bytes[]): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let n = 0;
	for (const p of parts) {
		out.set(p, n);
		n += p.length;
	}
	return out;
};
const join = (...parts: Bytes[]): Uint8Array<ArrayBuffer> => cat(parts);
/** `code`, n times. */
const times = (n: number, code: Bytes): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(n * code.length);
	for (let i = 0; i < n; i++) out.set(code, i * code.length);
	return out;
};
const str = (s: string): number[] => [s.length, ...[...s].map((c) => c.charCodeAt(0))];

interface Func {
	/** 0: [] -> [], 1: [i32] -> [], then Module.types. */
	type?: number;
	locals?: [count: number, type: number][];
	/** Without its end. */
	code: Bytes;
}
interface Module {
	/** The first is _start; the others follow. */
	funcs: Func[];
	types?: number[][];
	/** The import section's count and entries; they shift the functions. */
	imports?: [number, Bytes];
	pages?: number;
	tables?: number[][];
	globals?: Bytes[];
	exports?: number[][];
	elems?: Bytes[];
	tags?: number[];
	start?: number;
}
const BASE_TYPES = [[0x60, 0, 0], [0x60, 1, I32, 0]];

function build(m: Module): Uint8Array<ArrayBuffer> {
	const parts: Bytes[] = [[0, 97, 115, 109, 1, 0, 0, 0]];
	const section = (id: number, count: number | undefined, ...body: Bytes[]) => {
		const b = join(count === undefined ? [] : uleb(count), ...body);
		parts.push([id, ...uleb(b.length)], b);
	};
	const types = [...BASE_TYPES, ...(m.types ?? [])];
	section(1, types.length, ...types);
	if (m.imports) section(2, ...m.imports);
	section(3, m.funcs.length, cat(m.funcs.map((f) => uleb(f.type ?? 0))));
	if (m.tables) section(4, m.tables.length, ...m.tables);
	section(5, 1, [0, ...uleb(m.pages ?? 1)]);
	if (m.tags) section(13, m.tags.length, ...m.tags.map((t) => [0, t]));
	if (m.globals) section(6, m.globals.length, ...m.globals);
	section(7, 2 + (m.exports?.length ?? 0), str("_start"), [0, 0], str("memory"), [2, 0], cat(m.exports ?? []));
	if (m.start !== undefined) section(8, undefined, uleb(m.start));
	if (m.elems) section(9, m.elems.length, ...m.elems);
	const bodies = m.funcs.flatMap((f): Bytes[] => {
		const locals = [f.locals?.length ?? 0, ...(f.locals ?? []).flatMap(([n, t]) => [...uleb(n), t])];
		return [uleb(locals.length + f.code.length + 1), locals, f.code, [END]];
	});
	section(10, m.funcs.length, cat(bodies));
	return join(...parts);
}
/** loop: `code`, for ever. */
const forever = (...code: Bytes[]): Uint8Array<ArrayBuffer> => join([LOOP, VOID], ...code, [BR, 0, END]);
/** `n` turns, counted in local `l`. */
const repeat = (l: number, n: number, ...code: Bytes[]): Uint8Array<ArrayBuffer> =>
	join(num(n), [SET, l, LOOP, VOID], ...code, [GET, l, ...num(1), SUB, TEE, l, BR_IF, 0, END]);
/** `code` for longer than the test runs it, but not for ever. */
const lasting = (n: number, code: Bytes): Uint8Array<ArrayBuffer> => repeat(1, n, code);
/** A table's contents: functions `from`... */
const active = (from: number, n: number): Bytes => join([0], num(0), [END], uleb(n), cat(Array.from({ length: n }, (_, i) => uleb(from + i))));
const funcTable = (n: number, max = n): number[] => [FUNCREF, 1, ...uleb(n), ...uleb(max)];

export interface Attack {
	name: string;
	/** Not a module that the engine or this host takes. */
	refused?: boolean;
	module: () => Uint8Array<ArrayBuffer>;
}
const attack = (name: string, module: () => Uint8Array<ArrayBuffer>, refused = false): Attack => ({ name, module, refused });
const simple = (name: string, code: () => Bytes, more: Partial<Module> = {}): Attack =>
	attack(name, () => build({ funcs: [{ locals: [[2, I32]], code: code() }], ...more }));

const exported = (n: number): number[][] => Array.from({ length: n }, (_, i) => [...str(`f${i}`), 0, 0]);

export const attacks: Attack[] = [
	// For ever.
	simple("an empty loop", () => forever([])),
	attack("a start function that does not end", () => build({ start: 1, funcs: [{ code: [] }, { code: forever([]) }] })),
	attack("exceptions through deep recursion", () => build({ tags: [0], funcs: [{ code: forever([TRY, VOID, ...num(5000), CALL, 1, CATCH_ALL, END]) },
		{ type: 1, code: [GET, 0, EQZ, IF, VOID, THROW, 0, END, GET, 0, ...num(1), SUB, CALL, 1] }] })),
	attack("a wait that nobody ends", () => build({ funcs: [{ code: forever([...num(0), ...num(0), 0x42, 0x7f, 0xfe, 1, 2, 0, DROP]) }] })),
	// One instruction that takes long, or the host's memory. Those in lasting() are not without end: V8 13.6's
	// optimized code for such a loop, whose only calls are the engine's own, does not look whether its worker was
	// terminated, so that thread would outlive the test, which could not exit.
	simple("memory.fill of 1 GiB", () => lasting(200, [...num(0), ...num(1), ...num(1 << 30), 0xfc, 0x0b, 0]), { pages: 16384 }),
	simple("memory.copy, overlapping", () => lasting(200, [...num(1), ...num(0), ...num((1 << 30) - 1), 0xfc, 0x0a, 0, 0]), { pages: 16384 }),
	simple("memory.grow, page by page", () => lasting(3000000, [...num(1), GROW, 0, DROP])),
	simple("table.grow, all at once", () => forever([0xd0, FUNCREF, ...num(9000000), 0xfc, 0x0f, 0, DROP]), { tables: [[FUNCREF, 0, 0]] }),
	attack("100 tables of 200000", () => build({ tables: Array.from({ length: 100 }, () => funcTable(200000)), funcs: [{ code: forever([]) }] })),
	attack("structs without end (the engine's heap)", () => build({ types: [[0x5f, 1, 0x6e, 1]], funcs: [{ locals: [[1, 0x6e]], code: forever([GET, 0, 0xfb, 0, 2, SET, 0]) }] })),
	attack("array.new of 100 MB", () => build({ types: [[0x5e, 0x78, 1]], funcs: [{ locals: [[2, I32]], code: lasting(1000, [...num(100000000), 0xfb, 7, 2, DROP]) }] })),
	// Slow to take or to compile.
	attack("calls of 60000 functions never compiled before", () => build({ tables: [funcTable(60000)], elems: [active(1, 60000)],
		funcs: [{ locals: [[2, I32]], code: join(repeat(0, 60000, [GET, 0, ...num(1), SUB, CALL_INDIRECT, 0, 0]), forever([])) }, ...Array.from({ length: 60000 }, (): Func => ({ code: times(30, [0x01]) }))] })),
	attack("a function that V8 takes 2 s to compile", () => build({ funcs: [{ locals: [[49000, I32]], code: join(times(10000, [BLOCK, VOID, ...num(0), BR_IF, 0, END]), forever([])) }] })),
	attack("a function of 7 MB", () => build({ funcs: [{ locals: [[1, I32]], code: forever(times(1000000, [GET, 0, ...num(3), MUL, SET, 0])) }] })),
	attack("a constant expression of 20 MB", () => build({ globals: [join([I32, 0], num(0), times(6000000, [...num(1), ADD]), [END])], funcs: [{ code: forever([]) }] })),
	attack("a million custom sections", () => join(build({ funcs: [{ code: forever([]) }] }), times(1000000, [0, 1, 0]))),
	attack("20000 exports", () => build({ funcs: [{ code: forever([]) }], exports: exported(19998) })),
	// Listing them would take this thread's time (tooMany() in js/core/wasi-exec.ts).
	attack("999000 exports", () => build({ funcs: [{ code: forever([]) }], exports: exported(998998) }), true),
	attack("500000 imports", () => build({ funcs: [{ code: forever([]) }], imports: [500000, times(500000, [...str("wasi_snapshot_preview1"), ...str("sched_yield"), 0, 0])] }), true),
	attack("a function with 4 billion locals", () => build({ funcs: [{ locals: [[0xffffff00, I32]], code: forever([]) }] }), true),
];
