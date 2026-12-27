// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WASI modules that try to hold the CPU against the rewriter that makes
// kwprog's programs preemptible (js/core/prog-preempt.ts), as someone would
// who knows it: each runs for ever, and does as much as it can between two
// polls. For test/wasm-preempt.ts (the polls' distance, in Node) and
// test/wasm-programs-stress.ts (another process's latency, in the guest).

const I32 = 0x7f, V128 = 0x7b, FUNCREF = 0x70, EXNREF = 0x69, ANYREF = 0x6e, I31REF = 0x6c, VOID = 0x40;
const BLOCK = 0x02, LOOP = 0x03, IF = 0x04, ELSE = 0x05, TRY = 0x06, CATCH_ALL = 0x19, THROW = 0x08, RETHROW = 0x09, END = 0x0b, BR = 0x0c, BR_IF = 0x0d, BR_TABLE = 0x0e, BR_ON_NULL = 0xd5, BR_ON_NON_NULL = 0xd6;
const CALL = 0x10, CALL_INDIRECT = 0x11, RETURN_CALL = 0x12, RETURN_CALL_INDIRECT = 0x13, CALL_REF = 0x14, RETURN_CALL_REF = 0x15, DROP = 0x1a;
const GET = 0x20, SET = 0x21, TEE = 0x22, GSET = 0x24, LOAD = 0x28, STORE8 = 0x3a, GROW = 0x40, CONST = 0x41;
const EQZ = 0x45, ADD = 0x6a, SUB = 0x6b, MUL = 0x6c, DIV = 0x6e, AND = 0x71, SHL = 0x74, NULL = 0xd0;

type Bytes = number[] | Uint8Array;
export const uleb = (v: number): number[] => {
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
export const join = (...parts: Bytes[]): Uint8Array<ArrayBuffer> => cat(parts);
/** `code`, n times. */
export const times = (n: number, code: Bytes): Uint8Array<ArrayBuffer> => {
	const out = new Uint8Array(n * code.length);
	for (let i = 0; i < n; i++) out.set(code, i * code.length);
	return out;
};
const str = (s: string): number[] => [s.length, ...[...s].map((c) => c.charCodeAt(0))];

interface Func {
	/** 0: [] -> [], 1: [i32] -> [], 2: [] -> [i32], 3: [i32] -> [i32], then Module.types. */
	type?: number;
	locals?: [count: number, type: number][];
	/** Without its end. */
	code: Bytes;
}
interface Module {
	/** The first is _start; the others follow. */
	funcs: Func[];
	/** Functions of type 3 from module "h", whose indexes come first. */
	imports?: string[];
	types?: number[][];
	pages?: number;
	tables?: number[][];
	globals?: Bytes[];
	exports?: number[][];
	elems?: Bytes[];
	/** One passive segment's length. */
	data?: number;
	/** How many more there are, all empty. */
	empty?: number;
	tags?: number[];
	start?: number;
}
const BASE_TYPES = [[0x60, 0, 0], [0x60, 1, I32, 0], [0x60, 0, 1, I32], [0x60, 1, I32, 1, I32]];

export function build(m: Module): Uint8Array<ArrayBuffer> {
	const parts: Bytes[] = [[0, 97, 115, 109, 1, 0, 0, 0]];
	const section = (id: number, count: number | undefined, ...body: Bytes[]) => {
		const b = join(count === undefined ? [] : uleb(count), ...body);
		parts.push([id, ...uleb(b.length)], b);
	};
	const types = [...BASE_TYPES, ...(m.types ?? [])];
	section(1, types.length, ...types);
	const imports = m.imports ?? [];
	if (m.imports) section(2, imports.length, ...imports.map((name) => [...str("h"), ...str(name), 0, 3]));
	section(3, m.funcs.length, cat(m.funcs.map((f) => uleb(f.type ?? 0))));
	if (m.tables) section(4, m.tables.length, ...m.tables);
	section(5, 1, [0, ...uleb(m.pages ?? 1)]);
	if (m.tags) section(13, m.tags.length, ...m.tags.map((t) => [0, t]));
	if (m.globals) section(6, m.globals.length, ...m.globals);
	section(7, 2 + (m.exports?.length ?? 0), str("_start"), [0, imports.length], str("memory"), [2, 0], ...(m.exports ?? []));
	if (m.start !== undefined) section(8, undefined, uleb(m.start));
	if (m.elems) section(9, m.elems.length, ...m.elems);
	const empty = m.empty ?? 0, segments = empty + (m.data === undefined ? 0 : 1);
	if (segments) section(12, segments);
	const bodies = m.funcs.flatMap((f): Bytes[] => {
		const locals = [f.locals?.length ?? 0, ...(f.locals ?? []).flatMap(([n, t]) => [...uleb(n), t])];
		return [uleb(locals.length + f.code.length + 1), locals, f.code, [END]];
	});
	section(10, m.funcs.length, cat(bodies));
	if (segments) section(11, segments, ...(m.data === undefined ? [] : [[1], uleb(m.data), new Uint8Array(m.data).map((_, i) => i * 7 + (i >> 8))]), times(empty, [1, 0]));
	return join(...parts);
}
/** loop: `code`, for ever. */
const forever = (...code: Bytes[]): Uint8Array<ArrayBuffer> => join([LOOP, VOID], ...code, [BR, 0, END]);
/** `n` turns, counted in local `l`. */
const repeat = (l: number, n: number, ...code: Bytes[]): Uint8Array<ArrayBuffer> =>
	join(num(n), [SET, l, LOOP, VOID], ...code, [GET, l, ...num(1), SUB, TEE, l, BR_IF, 0, END]);
/** Declares functions `from`... for ref.func, or a table's contents. */
const active = (from: number, n: number): Bytes => join([0], num(0), [END], uleb(n), cat(Array.from({ length: n }, (_, i) => uleb(from + i))));
const funcTable = (n: number, max = n): number[] => [FUNCREF, 1, ...uleb(n), ...uleb(max)];

/**
 * Chained loads, each of which misses the TLB and the caches: written before, one line in each 4 KiB
 * of 1 GiB, in the order of i = i * 7989 + 12345 (mod 2^18), which goes through all of them. It starts at 0.
 */
const PAGES = 16384, LINES = 262144;
const line = (i: number[]): number[] => [...i, ...num(12), SHL, ...i, ...num(63), AND, ...num(6), SHL, ADD];
const chaseSetup = repeat(1, LINES, line([GET, 1, ...num(LINES - 1), AND]), line([GET, 1, ...num(7989), MUL, ...num(12345), ADD, ...num(LINES - 1), AND]), [0x36, 2, 0]);
/** p = local 0. 9 bytes and 6 instructions each. */
const miss = [GET, 0, LOAD, 2, 0, TEE, 0, DROP];
/** The densest: a load of a load of a load. */
const misses = (n: number): Bytes => join([GET, 0], times(n, [LOAD, 2, 0]), [SET, 0]);

/** Fuel is given by the clock: after this a lot of it lasts longest. */
const fast = repeat(1, 3000000, []);

/** Where a module of wander() counts what it works in loops without calls; and the number beyond which it traps, which the host moves on at each poll. */
export const QUIET = 8, QUIET_LIMIT = 16;

/**
 * A module that wanders at random through every way control can take. Each
 * piece of work, of n instructions, comes after a call of h.work(n), whose
 * result decides the next branches; it ends when that traps. In some loops
 * nothing is called: there work adds n to the number at QUIET.
 */
export function wander(random: () => number): Uint8Array<ArrayBuffer> {
	const pick = (n: number): number => Math.floor(random() * n), functions = 1 + pick(6), X = 0;
	const exceptions = pick(2) === 1, budget = { left: 60 };
	const work = (quiet: boolean): Bytes => {
		const n = pick(5) ? pick(40) : pick(3000);
		return join(quiet ? [...num(QUIET), ...num(QUIET), LOAD, 2, 0, ...num(n + 26), ADD, 0x36, 2, 0, ...num(QUIET), LOAD, 2, 0, ...num(QUIET_LIMIT), LOAD, 2, 0, 0x4a, IF, VOID, 0x00, END,
			GET, X, ...num(1103515245), MUL, ...num(12345), ADD, TEE, X, ...num(16), 0x76, SET, X] : [...num(n), CALL, 0, SET, X], times(n, [0x01]));
	};
	/** A bit of what work() returned. */
	const bit = (): number[] => [GET, X, ...num(1 << pick(8)), AND];
	/** `labels`: of each open block, outermost first, whether a branch to it takes a number along. */
	const code = (labels: boolean[], quiet = false): Bytes => {
		const parts: Bytes[] = [], depth = labels.length - 1, takes = (label: number): boolean => labels[depth - label]!;
		const some = (value: boolean): number[] => labels.flatMap((v, i) => v === value ? [depth - i] : []);
		for (let n = 1 + pick(4); n > 0 && budget.left-- > 0; n--) {
			const inner = (...more: boolean[]): Bytes => depth < 8 ? code([...labels, ...more], quiet) : work(quiet);
			const what = pick(quiet ? 10 : exceptions ? 18 : 15);
			switch (what) {
				case 0: parts.push([BLOCK, VOID], inner(false), [END]); break;
				case 1: case 2: parts.push([LOOP, VOID], quiet ? work(true) : [], inner(false), bit(), [BR_IF, 0, END]); break;
				case 3: parts.push(bit(), [IF, VOID], inner(false), [ELSE], inner(false), [END]); break;
				case 4: parts.push(bit(), [IF, VOID], inner(false), [END]); break;
				case 5: {
					const label = pick(depth + 1);
					if (!takes(label)) parts.push(bit(), [BR_IF, label]);
					else if (pick(2)) parts.push(num(1), bit(), [BR_IF, label, DROP]);
					else parts.push(num(1), bit(), [IF, I31REF, NULL, I31REF, ELSE, ...num(1), 0xfb, 0x1c, END, BR_ON_NULL, label, DROP, DROP]);
					break;
				}
				case 6: {
					const to = some(pick(2) === 1), labels = to.length ? to : some(false); // the function's own takes none
					parts.push(to.length && takes(to[0]!) ? num(1) : [], [GET, X, BR_TABLE, 3, ...Array.from({ length: 4 }, () => labels[pick(labels.length)]!)]);
					n = 0;
					break;
				}
				case 7: parts.push([BLOCK, I32], inner(true), num(1), [END, DROP]); break;
				case 8: parts.push(num(1), [LOOP, 1, DROP], quiet ? work(true) : [], inner(true), num(1), bit(), [BR_IF, 0, DROP, END]); break;
				case 9: parts.push(work(quiet)); break;
				case 10: parts.push([CALL, 1 + pick(functions)]); break;
				case 11: parts.push([GET, X, ...num(1), AND, IF, VOID, RETURN_CALL, 1 + pick(functions), END]); break;
				case 12: parts.push([...num(pick(functions)), CALL_INDIRECT, 0, 0]); break;
				case 13: case 14: // a nest of loops without calls, in a block that takes a number
					parts.push([BLOCK, I32, LOOP, VOID], work(true), code([...labels, true, false], true), bit(), [BR_IF, 0, END], num(1), [END, DROP]);
					break;
				case 15: parts.push([TRY, VOID], inner(false), pick(2) ? [CATCH_ALL] : [0x07, 0], inner(false), [END]); break;
				case 16: {
					const to = [0, ...some(false).map((label) => label + 1)];
					parts.push([BLOCK, VOID, 0x1f, VOID, 1, 0x02, to[pick(to.length)]!], inner(false, false), [END, END]);
					break;
				}
				case 17: parts.push(bit(), [IF, VOID, THROW, 0, END]); break;
			}
			if (pick(2)) parts.push(work(quiet));
		}
		return join(...parts);
	};
	const funcs = Array.from({ length: functions }, (_, i): Func => {
		budget.left = 60;
		return { locals: [[1, I32]], code: i ? code([false]) : forever(exceptions ? [TRY, VOID] : [BLOCK, VOID], code([false, false, false]), exceptions ? [CATCH_ALL, END] : [END]) };
	});
	return build({ imports: ["work"], funcs, tables: [funcTable(functions)], elems: [active(1, functions)], tags: [0] });
}

export interface Attack {
	name: string;
	/** Not to be rewritten, or not by the engine: it runs in a worker or not at all. */
	refused?: boolean;
	module: () => Uint8Array<ArrayBuffer>;
}
const attack = (name: string, module: () => Uint8Array<ArrayBuffer>, refused = false): Attack => ({ name, module, refused });
const simple = (name: string, code: () => Bytes, more: Partial<Module> = {}, locals: [number, number][] = [[4, I32]]): Attack =>
	attack(name, () => build({ funcs: [{ locals, code: code() }], ...more }));
/** Of the added index `i`, which the module as written does not have. */
const invalid = (name: string, code: Bytes, more: Partial<Module> = {}): Attack => attack(name, () => build({ funcs: [{ locals: [[4, I32]], code }], ...more }), true);

/** memory.init of nothing from each of `n` segments, of a length that is not constant. */
export const inits = (n: number): Bytes => join(...Array.from({ length: n }, (_, i) => [...num(0), ...num(0), ...num(0), 0x01, 0xfc, 0x08, ...uleb(i), 0]));

const nest = (depth: number, turns: number, inner: Bytes): Bytes => {
	let code = inner;
	for (let i = 0; i < depth; i++) code = repeat(i, turns, code);
	return code;
};

export const attacks: Attack[] = [
	// Loops.
	simple("an empty loop", () => forever([])),
	simple("nested loops that each end early", () => forever(nest(12, 40, [])), {}, [[12, I32]]),
	simple("loops one after another that each end early", () => forever(...Array.from({ length: 200 }, () => repeat(0, 100, [])))),
	simple("br_table into loops at every depth", () => join(times(20, [LOOP, VOID]),
		[GET, 0, ...num(1), ADD, TEE, 0, ...num(31), AND, BR_TABLE, 20, ...Array.from({ length: 20 }, (_, i) => i), 0], times(20, [END]), [0x00])),
	simple("a loop whose turns differ: br_table over blocks, one of them long", () => forever([BLOCK, VOID, BLOCK, VOID, ...num(0), BR_TABLE, 1, 0, 1, END], times(20000, miss), [END])),
	simple("a long body behind its first branch", () => forever([BLOCK, VOID, ...num(0), BR_IF, 0, END], times(60000, [GET, 0, ...num(3), MUL, SET, 0]))),
	simple("a long body in blocks, with a branch over every check that comes at a fixed distance",
		() => forever(times(600, join([BLOCK, VOID, GET, 1, EQZ, BR_IF, 0], times(40, miss), [END], times(40, miss))))),
	simple("... of the largest function there can be", () => forever([BLOCK, VOID, ...num(0), BR_IF, 0, END], times(60000, miss))),
	simple("loads that miss every cache, chained", () => join(chaseSetup, forever(misses(3000))), { pages: PAGES }),
	simple("... after a phase of fast code", () => join(chaseSetup, forever(repeat(1, 3000000, []), misses(150000))), { pages: PAGES }),
	simple("the first write to each page", () => forever(...[
		[...num(4096), GROW, 0, DROP], num(0), [SET, 0], repeat(1, 60000, [GET, 0, ...num(1), STORE8, 0, 0, GET, 0, ...num(4096), ADD, SET, 0])]), { pages: 4000 }),
	attack("a long body with branches back that are never taken, then a return", () => build({ funcs: [{ code: forever([CALL, 1]) }, { locals: [[4, I32]], code: join([LOOP, VOID], times(2000, join(times(20, miss), [...num(0), BR_IF, 0])), [END]) }] })),
	attack("... then an exception", () => build({ tags: [0], funcs: [{ code: forever([TRY, VOID, CALL, 1, CATCH_ALL, END]) },
		{ locals: [[4, I32]], code: join([LOOP, VOID], times(2000, join(times(20, miss), [...num(0), BR_IF, 0])), [END, THROW, 0]) }] })),
	simple("division", () => forever(times(2000, [0x42, 0x7f, GET, 0, 0xad, 0x42, 1, 0x84, 0x7f, DROP]))),
	// Exceptions.
	simple("a loop entered again by its handler", () => forever([TRY, VOID, THROW, 0, CATCH_ALL, END]), { tags: [0] }),
	simple("the same with try_table", () => [LOOP, VOID, 0x1f, VOID, 1, 0x02, 0, THROW, 0, END, END], { tags: [0] }),
	attack("exceptions through deep recursion", () => build({ tags: [0], funcs: [{ code: forever([TRY, VOID, ...num(5000), CALL, 1, CATCH_ALL, END]) },
		{ type: 1, code: [GET, 0, EQZ, IF, VOID, THROW, 0, END, GET, 0, ...num(1), SUB, CALL, 1] }] })),
	attack("... thrown again in every frame", () => build({ tags: [0], funcs: [{ code: forever([TRY, VOID, ...num(3000), CALL, 1, CATCH_ALL, END]) },
		{ type: 1, code: [GET, 0, EQZ, IF, VOID, THROW, 0, END, TRY, VOID, GET, 0, ...num(1), SUB, CALL, 1, CATCH_ALL, RETHROW, 0, END] }] })),
	attack("a chain of long functions that never return, but throw", () => build({ tags: [0], funcs: [{ code: forever([TRY, VOID, CALL, 1, CATCH_ALL, END]) },
		...Array.from({ length: 2000 }, (_, i): Func => ({ locals: [[1, I32]], code: join(times(300, [GET, 0, ...num(3), MUL, SET, 0]), i < 1999 ? [CALL, ...uleb(i + 2)] : [THROW, 0]) }))] })),
	// Calls.
	attack("recursion", () => build({ funcs: [{ code: forever([...num(24), CALL, 1]) }, { type: 1, code: [GET, 0, IF, VOID, ...times(2, [GET, 0, ...num(1), SUB, CALL, 1]), END] }] })),
	attack("deep recursion that leaves loops with fuel of their own, then uses it", () => build({ pages: PAGES, funcs: [{ locals: [[2, I32]], code: join(chaseSetup, forever([...num(6000), CALL, 1])) },
		{ type: 1, locals: [[1, I32]], code: join(repeat(1, 100, []), [GET, 0, IF, VOID, GET, 0, ...num(1), SUB, CALL, 1, END], [CALL, 2]) }, { locals: [[1, I32]], code: misses(400) }] })),
	attack("loops that a call pays for in some turns only", () => build({ pages: PAGES, funcs: [{ locals: [[2, I32]], code: join(chaseSetup, forever([GET, 1, ...num(1), ADD, TEE, 1, ...num(0xfffff), AND, EQZ, IF, VOID, ...num(1), CALL, 1, BR, 1, END], misses(4))) },
		{ type: 1, code: [GET, 0, IF, VOID, GET, 0, ...num(1), SUB, CALL, 1, END] }] })),
	attack("... within one another, each turn a call and as much more as that pays for", () => build({ funcs: [{ locals: [[4, I32]], code: forever(nest(4, 100, [...num(0), CALL, 1, GET, 0, GET, 1, DIV, GET, 2, DIV, DROP])) },
		{ type: 1, code: [GET, 0, IF, VOID, GET, 0, ...num(1), SUB, CALL, 1, END] }] })),
	attack("a tail call to itself", () => build({ funcs: [{ code: [RETURN_CALL, 0] }] })),
	attack("a cycle of 3000 tail calls", () => build({ funcs: Array.from({ length: 3000 }, (_, i): Func => ({ code: join(times(100, [0x01]), [RETURN_CALL], uleb((i + 1) % 3000)) })) })),
	attack("return_call_indirect to itself", () => build({ tables: [funcTable(1)], elems: [active(0, 1)], funcs: [{ code: [...num(0), RETURN_CALL_INDIRECT, 0, 0] }] })),
	attack("call_indirect recursion, two calls deep each", () => build({ tables: [funcTable(2)], elems: [active(0, 2)], funcs: [{ code: forever([...num(22), ...num(1), CALL_INDIRECT, 1, 0]) },
		{ type: 1, code: [GET, 0, IF, VOID, ...times(2, [GET, 0, ...num(1), SUB, ...num(1), CALL_INDIRECT, 1, 0]), END] }] })),
	attack("call_ref recursion", () => build({ elems: [[3, 0, 1, 1]], funcs: [{ code: forever([...num(22), CALL, 1]) },
		{ type: 1, code: [GET, 0, IF, VOID, ...times(2, [GET, 0, ...num(1), SUB, 0xd2, 1, CALL_REF, 1]), END] }] })),
	attack("return_call_ref to itself", () => build({ elems: [[3, 0, 1, 0]], funcs: [{ code: [0xd2, 0, RETURN_CALL_REF, 0] }] })),
	attack("a chain of functions that call each other ten times", () => build({ funcs: Array.from({ length: 12 }, (_, i): Func => ({ code: i < 11 ? times(10, [CALL, i + 1]) : [0x01] })).map((f, i) => i ? f : { code: forever(f.code) }) })),
	attack("a function with 50000 locals", () => build({ funcs: [{ code: forever(times(100, [CALL, 1])) }, { locals: [[49000, V128]], code: [0x01] }] })),
	attack("... called indirectly", () => build({ tables: [funcTable(1)], elems: [active(1, 1)], funcs: [{ code: forever(times(100, [...num(0), CALL_INDIRECT, 0, 0])) }, { locals: [[49000, V128]], code: [0x01] }] })),
	attack("calls of 60000 functions never compiled before", () => build({ tables: [funcTable(60000)], elems: [active(1, 60000)],
		funcs: [{ locals: [[2, I32]], code: join(fast, repeat(0, 60000, [GET, 0, ...num(1), SUB, CALL_INDIRECT, 0, 0]), forever([])) }, ...Array.from({ length: 60000 }, (): Func => ({ code: times(30, [0x01]) }))] })),
	attack("... directly, and small ones", () => build({ funcs: [{ code: join(fast, ...Array.from({ length: 60 }, (_, i) => [CALL, i + 1]), forever([])), locals: [[2, I32]] },
		...Array.from({ length: 60 }, (_, i): Func => ({ code: join(...Array.from({ length: 1000 }, (_, j) => [CALL, ...uleb(61 + i * 1000 + j)])) })), ...Array.from({ length: 60000 }, (): Func => ({ code: times(30, [0x01]) }))] })),
	attack("... with nothing in between that is large", () => build({ funcs: [{ code: join(fast, ...Array.from({ length: 100 }, (_, i) => [CALL, ...uleb(i + 1)]), forever([])), locals: [[2, I32]] },
		...Array.from({ length: 100 }, (_, i): Func => ({ code: join(...Array.from({ length: 480 }, (_, j) => [CALL, ...uleb(101 + i * 480 + j)])) })), ...Array.from({ length: 48000 }, (): Func => ({ code: [0x01] }))] })),
	attack("functions as slow to compile as may be: branches among many locals", () => build({ funcs: [{ locals: [[2, I32]], code: join(fast, ...Array.from({ length: 1000 }, (_, i) => [CALL, ...uleb(i + 1)]), forever([])) },
		...Array.from({ length: 1000 }, (): Func => ({ locals: [[2000, I32]], code: times(500, [BLOCK, VOID, ...num(0), BR_IF, 0, END]) }))] })),
	attack("40 large functions never compiled before", () => build({ funcs: [{ locals: [[2, I32]], code: join(fast, ...Array.from({ length: 40 }, (_, i) => [CALL, i + 1]), forever([])) },
		...Array.from({ length: 40 }, (): Func => ({ locals: [[1, I32]], code: join([GET, 0, IF, VOID], times(70000, [GET, 0, ...num(3), MUL, SET, 0]), [END]) }))] })),
	attack("a start function that does not end", () => build({ start: 1, funcs: [{ code: [] }, { code: forever([]) }] })),
	// Loops without calls have a counter of their own, a loop around each and code that saves locals.
	simple("16000 loops one after another", () => forever(times(16000, [LOOP, VOID, ...num(0), BR_IF, 0, END]))),
	attack("40000 loops one after another, too large as rewritten", () => build({ funcs: [{ code: forever(times(40000, [LOOP, VOID, ...num(0), BR_IF, 0, END])) }] }), true),
	attack("3000 functions of 60 loops never compiled before", () => build({ funcs: [{ locals: [[2, I32]], code: join(fast, ...Array.from({ length: 3000 }, (_, i) => [CALL, ...uleb(i + 1)]), forever([])) },
		...Array.from({ length: 3000 }, (): Func => ({ code: times(60, [LOOP, VOID, ...num(0), BR_IF, 0, END]) }))] })),
	simple("4000 loops that take over 40 locals each", () => forever(times(4000, join([LOOP, VOID], ...Array.from({ length: 40 }, (_, i) => [GET, i, DROP]), [...num(0), BR_IF, 0, END]))), {}, [[40, V128]]),
	simple("500 loops within one another that read locals", () => forever(times(500, [LOOP, VOID]), ...Array.from({ length: 60 }, (_, i) => times(1000, [GET, i, DROP])), times(500, [...num(0), BR_IF, 0, END])), {}, [[60, I32]]),
	attack("a loop left at once, in one that could call", () => build({ pages: PAGES, funcs: [{ locals: [[2, I32]], code: join(chaseSetup, forever([BLOCK, VOID, LOOP, VOID], misses(20), [...num(1), BR_IF, 1, ...num(0), BR_IF, 0, END, END, ...num(0), IF, VOID, CALL, 1, END])) }, { code: [] }] })),
	attack("... by a br_table and by a return, in a function called again and again", () => build({ pages: PAGES, funcs: [{ locals: [[2, I32]], code: join(chaseSetup, forever([GET, 0, CALL, 1, SET, 0])) },
		{ type: 3, code: join([BLOCK, VOID, LOOP, VOID, LOOP, VOID], misses(20), [GET, 0, ...num(1), BR_TABLE, 2, 0, 1, 2, END, END, END, GET, 0]) }] })),
	// Branches out of such a loop that take values along, and are never taken: what ran before them must be paid all the same.
	...([["br_if", I32, [...num(7), ...num(0), BR_IF, 1]], ["br_on_null", I32, [...num(7), ...num(1), 0xfb, 0x1c, BR_ON_NULL, 1, DROP]], ["br_on_non_null", I31REF, [NULL, I31REF, BR_ON_NON_NULL, 1, NULL, I31REF]],
		["br_on_cast", I31REF, [NULL, ANYREF, 0xfb, 0x18, 1, 1, ANYREF, I31REF]], ["br_on_cast_fail", ANYREF, [...num(1), 0xfb, 0x1c, 0xfb, 0x19, 1, 1, ANYREF, I31REF]]] as [string, number, number[]][]).map(([name, type, branch]) =>
		simple(`a loop with a ${name} out of it that takes a value along`, () => join(chaseSetup, fast, [BLOCK, type, LOOP, VOID], misses(490), branch, [DROP, BR, 0, END, 0x00, END, DROP]), { pages: PAGES })),
	attack("... by a br_if that would return it", () => build({ pages: PAGES, funcs: [{ locals: [[2, I32]], code: join(chaseSetup, fast, [CALL, 1, DROP]) },
		{ type: 2, locals: [[1, I32]], code: join([LOOP, VOID], misses(490), [...num(7), ...num(0), BR_IF, 1, DROP, BR, 0, END, 0x00]) }] })),
	// One instruction that takes long.
	simple("memory.fill of 1 GiB", () => forever([...num(0), ...num(1), ...num(1 << 30), 0xfc, 0x0b, 0]), { pages: 16384 }),
	simple("memory.copy of 512 MiB", () => forever([...num(1 << 29), ...num(0), ...num(1 << 29), 0xfc, 0x0a, 0, 0]), { pages: 16384 }),
	simple("memory.copy, overlapping", () => forever([...num(1), ...num(0), ...num((1 << 30) - 1), 0xfc, 0x0a, 0, 0]), { pages: 16384 }),
	simple("memory.init of 50 MB", () => forever([...num(0), ...num(0), ...num(50000000), 0xfc, 0x08, 0, 0]), { pages: 1024, data: 50000000 }),
	simple("memory.grow, page by page", () => forever([...num(1), GROW, 0, DROP])),
	simple("memory.grow by nothing", () => forever([...num(0), GROW, 0, DROP]), { pages: 1000 }),
	simple("table.fill", () => forever([...num(0), 0xd0, FUNCREF, 0xfc, 0x10, 0, 0xfc, 0x11, 0]), { tables: [funcTable(262144)] }),
	simple("table.copy, overlapping", () => forever([...num(1), ...num(0), ...num(262143), 0xfc, 0x0e, 0, 0]), { tables: [funcTable(262144)] }),
	simple("table.copy between tables", () => forever([...num(0), ...num(0), ...num(131072), 0xfc, 0x0e, 0, 1]), { tables: [funcTable(131072), funcTable(131072)] }),
	attack("table.init", () => build({ tables: [funcTable(100000)], elems: [join([1, 0], uleb(100000), times(100000, [0]))], funcs: [{ code: forever([...num(0), ...num(0), ...num(100000), 0xfc, 0x0c, 0, 0]) }] })),
	simple("table.grow, one by one", () => forever([0xd0, FUNCREF, ...num(1), 0xfc, 0x0f, 0, DROP]), { tables: [[FUNCREF, 0, 0]] }),
	simple("table.grow, all at once", () => forever([0xd0, FUNCREF, ...num(9000000), 0xfc, 0x0f, 0, DROP]), { tables: [[FUNCREF, 0, 0]] }),
	simple("memory.atomic.notify", () => forever([...num(0), ...num(1), 0xfe, 0, 2, 0, DROP])),
	simple("atomic read-modify-write", () => forever(times(200, [...num(0), ...num(1), 0xfe, 0x1e, 2, 0, DROP]))),
	// Beyond what is taken.
	attack("a table of 10 million", () => build({ tables: [funcTable(10000000)], funcs: [{ code: forever([]) }] }), true),
	attack("100 tables of 200000", () => build({ tables: Array.from({ length: 100 }, () => funcTable(200000)), funcs: [{ code: forever([]) }] }), true),
	attack("a table of exceptions", () => build({ tables: [[EXNREF, 0, 1]], funcs: [{ code: forever([]) }] }), true),
	attack("structs without end (the engine's heap)", () => build({ types: [[0x5f, 1, 0x6e, 1]], funcs: [{ locals: [[1, 0x6e]], code: forever([GET, 0, 0xfb, 0, 4, SET, 0]) }] }), true),
	attack("array.new of 100 MB", () => build({ types: [[0x5e, 0x78, 1]], funcs: [{ code: forever([...num(100000000), 0xfb, 7, 4, DROP]) }] }), true),
	attack("9 memories", () => join(build({ funcs: [{ code: forever([]) }] }).subarray(0, 8), [1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 19, 9, ...Array.from({ length: 9 }, () => [0, 1]).flat(), 7, 19, 2, ...str("_start"), 0, 0, ...str("memory"), 2, 0, 10, 9, 1, 7, 0, 3, 64, 12, 0, 11, 11]), true),
	attack("20000 exports", () => build({ funcs: [{ code: forever([]) }], exports: Array.from({ length: 20000 }, (_, i) => [...str(`f${i}`), 0, 0]) }), true),
	attack("1001 tables", () => build({ tables: Array.from({ length: 1001 }, () => funcTable(0)), funcs: [{ code: forever([]) }] }), true),
	attack("a million custom sections", () => join(build({ funcs: [{ code: forever([]) }] }), times(1000000, [0, 1, 0])), true),
	attack("memory.init of 1001 segments, each with a helper of its own", () => build({ empty: 1001, funcs: [{ code: inits(1001) }] }), true),
	attack("a function with 4 billion locals", () => build({ funcs: [{ locals: [[0xffffff00, I32]], code: forever([...num(0), SET, ...uleb(0xfffffe00)]) }] }), true),
	attack("a constant expression of 1 MB", () => build({ globals: [join([I32, 0], num(0), times(300000, [...num(1), ADD]), [END])], funcs: [{ code: forever([]) }] }), true),
	attack("a function that V8 takes 2 s to compile", () => build({ funcs: [{ locals: [[49000, I32]], code: join(times(10000, [BLOCK, VOID, ...num(0), BR_IF, 0, END]), forever([])) }] }), true),
	attack("... with operands instead of locals", () => build({ funcs: [{ code: join(times(49000, num(0)), times(10000, [BLOCK, VOID, ...num(0), BR_IF, 0, END]), forever([])) }] }), true),
	attack("a constant expression of 20 MB", () => build({ globals: [join([I32, 0], num(0), times(6000000, [...num(1), ADD]), [END])], funcs: [{ code: forever([]) }] }), true),
	attack("a function of 7 MB", () => build({ funcs: [{ locals: [[1, I32]], code: forever(times(1000000, [GET, 0, ...num(3), MUL, SET, 0])) }] }), true),
	attack("memory.atomic.wait", () => build({ funcs: [{ code: forever([...num(0), ...num(0), 0x42, 0x7f, 0xfe, 1, 2, 0, DROP]) }] })),
	// Not valid as written, but perhaps once something was added: what is added must be out of reach.
	...[4, 5, 6].map((l) => invalid(`it sets local ${l}, which it does not have`, forever([...num(0x7fffffff), SET, l]))),
	invalid("it sets a global that it does not have", forever([...num(0x7fffffff), GSET, 0])),
	invalid("it exports that global", forever([]), { exports: [[...str("g"), 3, 0]] }),
	...[1, 2, 3, 4].map((f) => invalid(`it calls function ${f}, which it does not have`, forever([...num(-0x7fffffff), CALL, f]))),
	...[1, 2, 3, 4].map((f) => invalid(`it has function ${f} in a table`, forever([...num(-0x7fffffff), ...num(0), CALL_INDIRECT, 1, 0]), { tables: [funcTable(1)], elems: [active(f, 1)] })),
	invalid("it sets a table that it does not have", [...num(0), 0xd0, FUNCREF, 0x26, 0, LOOP, VOID, BR, 0, END]),
	...[1, 2, 3].map((l) => invalid(`it branches ${l} blocks further out than there are`, [LOOP, VOID, LOOP, VOID, ...num(1), BR_IF, 2 + l, BR, 0, END, END])),
	invalid("it uses a type that it does not have", [BLOCK, 5, END, DROP, LOOP, VOID, BR, 0, END]),
	invalid("it exports what the host looks for", forever([]), { exports: [[...str("kw_prog:refuel"), 0, 0]] }),
	invalid("... the entry", forever([]), { exports: [[...str("kw_prog:entry"), 0, 0]] }),
];
