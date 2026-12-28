// SPDX-License-Identifier: MIT
// What becomes of a module that a user brings (js/core/prog-user.ts), without a kernel:
//
//   node --test test/prog-user.test.ts
//   FUZZ=N SEED=N   so many random modules (default 3000)
//
// The host uses its instances again for the next process, unless tame() has found something in it that
// would tell: that is checked by doing so. The modules are of random sections, right and wrong ones; the
// engine says which are valid, so whatever it takes the reader must have understood, or refused.
// (That none of them can compute for ever is test/wasm-preempt.ts's business.)
import assert from "node:assert/strict";
import test from "node:test";
import { REFUEL_EXPORT, UnsupportedModule } from "../js/core/prog-preempt.ts";
import { FUEL } from "../js/core/prog-shim.ts";
import { compile, Job, POLLS, tame, type Tamed, USERS_POLLS } from "../js/core/prog-user.ts";

type Bytes = number[];
const I32 = 0x7f, I64 = 0x7e, F32 = 0x7d, FUNCREF = 0x70, EXTERNREF = 0x6f, END = 0x0b;
const uleb = (n: number): Bytes => (n < 128 ? [n] : [(n % 128) | 128, ...uleb(Math.floor(n / 128))]);
const str = (s: string): Bytes => [...uleb(s.length), ...Buffer.from(s, "latin1")];
/** i32.const, of 0 to 63. */
const num = (n: number): Bytes => [0x41, n];
const section = (id: number, items: Bytes[]): Bytes => {
	const content = [...uleb(items.length), ...items.flat()];
	return items.length ? [id, ...uleb(content.length), ...content] : [];
};

/** A module's sections, but for its types: 0 is () -> i32, 1 is (i64 x 7) -> i64. */
interface Parts {
	imports?: Bytes[];
	tables?: Bytes[];
	memories?: Bytes[];
	globals?: Bytes[];
	exports?: Bytes[];
	start?: number;
	elements?: Bytes[];
	data?: Bytes[];
	/** Functions of type 0. */
	code?: Bytes[];
}
function build(m: Parts): Uint8Array<ArrayBuffer> {
	const code = m.code ?? [[...num(0)]];
	return Uint8Array.from([
		0, 97, 115, 109, 1, 0, 0, 0,
		...section(1, [[0x60, 0, 1, I32], [0x60, 7, ...Array<number>(7).fill(I64), 1, I64]]),
		...section(2, m.imports ?? []),
		...section(3, code.map(() => [0])),
		...section(4, m.tables ?? []),
		...section(5, m.memories ?? []),
		...section(6, m.globals ?? []),
		...section(7, m.exports ?? []),
		...(m.start === undefined ? [] : [8, 1, m.start]),
		...section(9, m.elements ?? []),
		...(m.data?.length ? [12, 1, m.data.length] : []),
		...section(10, code.map((c) => [...uleb(c.length + 4), 1, 1, I32, ...c, END])), // (a local for what it finds)
		...section(11, m.data ?? []),
	]);
}
const imported = (field: string, type: Bytes, from = "env"): Bytes => [...str(from), ...str(field), ...type];
const TABLE = [1, FUNCREF, 0, 0], MEMORY = [2, 3, 0, ...uleb(65536)], PLACE = [3, I32, 0];
/** What our linker's modules import, more or less: function 0, memory 0, table 0, global 0. */
const usual = [imported("syscall", [0, 1], "linux"), imported("memory", MEMORY), imported("__indirect_function_table", TABLE), imported("__table_base32", PLACE)];
/** Functions 1... from the place on that global 0 says. */
const functions = (n: number): Bytes => [0, 0x23, 0, END, n, ...Array<number>(n).fill(1)];

async function tamed(bytes: Uint8Array<ArrayBuffer>, table = "__indirect_function_table", base = "__table_base32"): Promise<Tamed> {
	const job = new Job(tame(bytes.slice(), table, base));
	for (;;) {
		const done = job.step();
		if (done) return done;
		await new Promise(setImmediate);
	}
}

test("what a module could leave behind is found", async () => {
	const polls = [FUNCREF, 1, 1, 1], mutable = [I32, 1, ...num(0), END];
	const cases: [what: string, reach: number, m: Parts][] = [
		["nothing", 0, {}],
		["its functions, in its part of the table", 3, { elements: [functions(3)] }],
		["the same, and a table for its looks", 3, { tables: [polls], exports: [[...str(POLLS), 1, 1]], elements: [functions(2), functions(3)] }],
		["functions in another table of its own", 1, { tables: [polls], elements: [functions(1), [2, 1, ...num(0), END, 0, 1, 1]] }],
		["functions in fixed places", Infinity, { elements: [[0, ...num(1), END, 1, 1]] }],
		["functions in another imported table", Infinity, { imports: [...usual, imported("__resume_table", TABLE)], elements: [[2, 1, 0x23, 0, END, 0, 1, 1]] }],
		["functions from another global's place on", Infinity, { imports: [...usual, imported("__resume_base", PLACE)], elements: [[0, 0x23, 1, END, 1, 1]] }],
		["the host's function, in the table of all", Infinity, { exports: [[...str(POLLS), 1, 0]] }],
		["a constant", 0, { globals: [[I32, 0, ...num(5), END]] }],
		["a global that it can change", Infinity, { globals: [mutable] }],
		["a memory of its own", Infinity, { memories: [[0, 1]] }],
		["data", Infinity, { data: [[0, ...num(0), END, 1, 7]] }],
		["data for later", Infinity, { data: [[1, 1, 7]] }],
		["a function that it puts into a table", Infinity, { code: [[...num(0), 0xd0, FUNCREF, 0x26, 0, ...num(0)]] }],
		["a larger memory", Infinity, { code: [[...num(0), 0x40, 0]] }],
		["fewer elements", Infinity, { elements: [[1, 0, 1, 1]], code: [[0xfc, 0x0d, 0, ...num(0)]] }],
	];
	for (const [what, reach, m] of cases) assert.equal((await tamed(build({ imports: usual, ...m }))).reach, reach, what);
	// The same for a second module, with its own table and place.
	const second = [usual[0]!, usual[1]!, imported("__resume_table", TABLE), imported("__resume_base", PLACE)];
	assert.equal((await tamed(build({ imports: second, elements: [functions(2)] }), "__resume_table", "__resume_base")).reach, 2);
	assert.equal((await tamed(build({ imports: usual, elements: [functions(2)] }), "__resume_table", "__resume_base")).reach, Infinity);
});

test("a module has a table for its looks, and another one for its fuel", async () => {
	const m = build({ imports: usual, tables: [[FUNCREF, 1, 1, 1]], exports: [[...str(POLLS), 1, 1]] });
	assert.deepEqual(WebAssembly.Module.exports((await tamed(m)).module).filter(({ kind }) => kind === "table").map(({ name }) => name).sort(), [USERS_POLLS, REFUEL_EXPORT].sort());
});

test("what no program may do is refused", async () => {
	const cases: [why: RegExp, m: Parts][] = [
		[/start function/, { start: 1, code: [[...num(0)]] }],
		[/memory\.atomic\.wait/, { code: [[...num(0), ...num(0), 0x42, 0x7f, 0xfe, 1, 2, 0]] }],
		[/many places of an imported table/, { code: [[...num(0), 0xd0, FUNCREF, ...num(1), 0xfc, 0x11, 0, ...num(0)]] }], // table.fill
		[/many places of an imported table/, { code: [[0xd0, FUNCREF, ...num(1), 0xfc, 0x0f, 0]] }], // table.grow
		[/many places of an imported table/, { tables: [[FUNCREF, 0, 1]], code: [[...num(0), ...num(0), ...num(0), 0xfc, 0x0e, 1, 0, ...num(0)]] }], // table.copy
		[/many places of an imported table/, { elements: [[1, 0, 1, 1]], code: [[...num(0), ...num(0), ...num(0), 0xfc, 0x0c, 0, 0, ...num(0)]] }], // table.init
	];
	for (const [why, m] of cases) await assert.rejects(tamed(build({ imports: usual, ...m })), why);
	// Another process that has the file is told as well.
	const job = new Job(tame(build({ start: 0 }), "", ""));
	for (let i = 0; i < 2; i++) assert.throws(() => job.step(), /start function/);
});

/** mulberry32 */
const numbers = (seed: number) => (): number => {
	seed = (seed + 0x6d2b79f5) | 0;
	let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
	t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
	return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
};

/** A module of random sections: mostly such as a linker writes, with something else here and there. */
function random(next: () => number): Uint8Array<ArrayBuffer> {
	const pick = (n: number): number => Math.floor(next() * n), one = <T>(...of: T[]): T => of[pick(of.length)]!, often = () => pick(5) > 0, rarely = () => !pick(12);
	const some = <T>(most: number, f: (i: number) => T): T[] => Array.from({ length: pick(most + 1) }, (_, i) => f(i));
	/** What it changes, if anything but its memory: of one kind only, so that each has to be noticed. The names of its imports are right. */
	const way = pick(2) ? 3 : pick(14), right = !rarely();
	/** Of tables: whether of functions; of globals: type, and whether it can change. */
	const tables: boolean[] = [], globals: [type: number, mutable: boolean][] = [];
	let functions = 0;
	const imports = some(9, (): Bytes => {
		const [what, from] = right || pick(4) ? ["env", ""] : [one("env", "\xef\xbb\xbfenv", "x"), "?"];
		switch (pick(6)) {
			case 0: functions++; return imported("syscall", [0, 1], "linux");
			case 1: return imported("memory", MEMORY, what);
			case 2: case 3: tables.push(true); return imported(one("__indirect_function_table", "__indirect_function_table", "__resume_table"), rarely() ? [1, FUNCREF, 1, 0, 63] : TABLE, what);
			case 4: globals.push([I32, false]); return imported(one("__table_base32", "__table_base32", "__resume_base") + from.repeat(pick(2)), PLACE, what);
			default: {
				const [name, type] = one<[string, number]>(["__stack_pointer", I64], ["__frame", I32]);
				globals.push([type, true]);
				return imported(name, [3, type, 1], what);
			}
		}
	});
	const count = 1 + pick(3), fn = () => pick(functions + count), own = tables.length;
	const constant = (type: number): Bytes => {
		const same = globals.flatMap(([t, mutable], i) => (t === type && !mutable ? [i] : []));
		if (type === FUNCREF) return one([0xd0, FUNCREF], [0xd2, functions + pick(count)]);
		if (type === EXTERNREF) return [0xd0, EXTERNREF];
		if (type === F32) return [0x43, 0, 0, 0, pick(64)];
		if (type === I64) return [0x42, pick(64)];
		if (same.length && pick(3)) return rarely() ? [0x23, one(...same), ...num(pick(2)), 0x6a] : [0x23, one(...same)];
		return num(pick(12));
	};
	const ownTables = some(2, (): Bytes => {
		const type = often() ? FUNCREF : EXTERNREF, table = [type, ...one([0, 16 + pick(4)], [1, 16, 16 + pick(9)])];
		tables.push(type === FUNCREF);
		return rarely() && type === FUNCREF ? [0x40, 0, ...table, 0xd2, functions, END] : table;
	});
	const memories = rarely() ? [[0, 1]] : [], seen = globals.length;
	const ownGlobals = some(2, (): Bytes => {
		const type = one(I32, I32, I64, F32, FUNCREF, EXTERNREF), mutable = way < 3 ? 1 : 0, value = constant(type);
		return [type, mutable, ...value, END];
	});
	for (const [type, mutable] of ownGlobals) globals.push([type!, mutable === 1]);
	const list = (): Bytes => {
		const l = some(4, fn);
		return [l.length, ...l];
	};
	const kinds: number[] = [];
	const elements = some(3, (): Bytes => {
		const flags = one(0, 0, 0, 0, 2, 2, 1, 3, pick(8)), t = pick(tables.length || 1);
		kinds.push(flags);
		const refs = flags & 4 ? [1, 0xd2, functions + pick(count), END] : list(), kind = flags & 4 ? [FUNCREF] : [0];
		// (Globals of the module itself can be used here as well: seen or not.)
		const at = flags & 1 ? [] : [...(seen && pick(9) ? constant(I32) : num(pick(20))), END];
		return [flags, ...(flags & 2 && !(flags & 1) ? [t] : []), ...at, ...(flags & 3 ? kind : []), ...refs];
	});
	const data = rarely() ? [one([0, ...num(pick(9)), END, 1, 7], [1, 1, 7])] : [];
	/** Adds an i32 to what the function has found. */
	const found = (...code: Bytes): Bytes => [...code, 0x20, 0, 0x41, 31, 0x6c, 0x6a, 0x21, 0];
	const table = () => pick(tables.length || 1), slot = () => num(pick(9)), last = tables.length - 1;
	const piece = (): Bytes => {
		if (often()) switch (pick(6)) { // it looks for something
			case 0: {
				if (!globals.length) return [];
				const g = pick(globals.length), type = globals[g]![0];
				return found(0x23, g, ...(type === I32 ? [] : type === I64 ? [0xa7] : type === F32 ? [0xbc] : [0xd1]));
			}
			case 1: return tables.length ? found(0xfc, 0x10, table()) : [];
			case 2: return tables.length ? found(...slot(), 0x25, table(), 0xd1) : [];
			case 3: return found(...num(pick(9) * 4), 0x28, 2, 0);
			case 4: return found(0x3f, 0);
			default: return found(...num(pick(64)));
		}
		switch (way) { // or changes it
			case 0: case 1: case 2: {
				const mutable = globals.flatMap(([t, m], i) => (m && (t === I32 || t === I64) ? [i] : []));
				if (!mutable.length) return [];
				const g = one(...mutable);
				return [globals[g]![0] === I32 ? 0x41 : 0x42, pick(64), 0x24, g];
			}
			case 3: case 4: case 5: case 6: return [...num(pick(9) * 4), ...num(pick(64)), 0x36, 2, 0];
			case 7: case 8: return tables.length ? [...slot(), 0xd0, tables[last] ? FUNCREF : EXTERNREF, 0x26, last] : [];
			case 9: return [...num(1), 0x40, 0, 0x1a];
			case 10: return elements.length ? [0xfc, 0x0d, pick(elements.length)] : [];
			case 11: return data.length ? [0xfc, 0x09, 0] : [];
			case 12: return elements.length && tables.length ? [...slot(), ...num(0), ...num(1), 0xfc, 0x0c, pick(elements.length), one(last, table())] : [];
			default: return tables.length ? one([...slot(), 0xd0, FUNCREF, ...num(1), 0xfc, 0x11, last], [0xd0, FUNCREF, ...num(1), 0xfc, 0x0f, last, 0x1a], [...slot(), ...slot(), ...num(1), 0xfc, 0x0e, last, table()]) : [];
		}
	};
	const code = Array.from({ length: count }, (_, i): Bytes => [...some(8, piece).flat(), ...(i + 1 < count && pick(2) ? found(0x10, functions + i + 1) : []), 0x20, 0]);
	const exports = [...code.map((_, i) => [...str(`f${i}`), 0, functions + i]), ...(tables.length && pick(2) ? [[...str(one(POLLS, POLLS, REFUEL_EXPORT, "t")), 1, one(own, table())]] : [])];
	const bytes = build({ imports, tables: ownTables, memories, globals: ownGlobals, exports, elements, data, code, ...(rarely() ? { start: functions } : {}) });
	if (!pick(4)) for (let n = 1 + pick(2); n; n--) bytes[8 + pick(bytes.length - 8)] = pick(3) ? pick(256) : bytes[8 + pick(bytes.length - 8)]!;
	return bytes;
}

/** Where a file's places are in the tables here, and how many it has. */
const AT = 5, PLACES = 4, SIZE = 24;
/** So often a call may want new fuel: a random module can have a loop without end. */
const LONG = 300;
let polls = 0;
/** What gives fuel: h.f()'s result, or a trap, which no module can catch, if that is 0. */
const helper = new WebAssembly.Instance(new WebAssembly.Module(build({ imports: [imported("f", [0, 0], "h")], code: [[0x10, 0, 0x22, 0, 0x45, 0x04, 0x40, 0x00, END, 0x20, 0]], exports: [[...str("fuel"), 0, 1]] })), { h: { f: () => (++polls > LONG ? 0 : FUEL) } }).exports;
const syscall = new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 12, 1, 0x60, 7, I64, I64, I64, I64, I64, I64, I64, 1, I64, 3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 6, 1, 4, 0, 0x42, 0, END]))).exports.f;

/** What is left of a process of this one file whose instances the next one gets: undefined, or what can tell; or LONG if it has no end. */
function leaves({ module, reach }: Tamed): string | undefined | typeof LONG {
	const table = () => new WebAssembly.Table({ element: "anyfunc", initial: SIZE, maximum: 63 }), memory = new WebAssembly.Memory({ initial: 1, maximum: 65536, shared: true });
	const functions = table(), resumes = table(), sp = new WebAssembly.Global({ value: "i64", mutable: true }, 0n), frame = new WebAssembly.Global({ value: "i32", mutable: true }, 0);
	for (const t of [functions, resumes]) for (let i = 1; i < SIZE; i += 2) t.set(i, helper.fuel);
	const place = new WebAssembly.Global({ value: "i32" }, AT);
	/** All that the host doesn't clear or set for each process. */
	const state = (own: boolean) => [functions, resumes].flatMap((t) => [t.length, ...Array.from({ length: SIZE }, (_, i) => (!own && t === functions && i >= AT && i < AT + reach ? 0 : t.get(i)))]);
	const same = (a: unknown[], b: unknown[]) => a.length === b.length && a.every((x, i) => x === b[i]);
	const before = state(false);
	const { exports } = new WebAssembly.Instance(module, {
		env: { memory, __indirect_function_table: functions, __resume_table: resumes, __table_base32: place, __resume_base: place, __stack_pointer: sp, __frame: frame },
		linux: { syscall },
	} as WebAssembly.Imports);
	(exports[REFUEL_EXPORT] as WebAssembly.Table).set(0, helper.fuel);
	const made = state(true), size = memory.buffer.byteLength;
	if (!same(before, state(false))) return "its instance changes places that aren't its own";
	let long = false;
	const run = () => Object.keys(exports).filter((name) => /^f\d$/.test(name)).map((name) => {
		new Uint8Array(memory.buffer).fill(0);
		sp.value = 0n;
		frame.value = polls = 0;
		try {
			return (exports[name] as () => unknown)();
		} catch (e) {
			return String(e);
		} finally {
			long ||= polls > LONG;
		}
	});
	if (new Uint8Array(memory.buffer).some((x) => x)) return "its instance writes to the memory";
	const first = run(), again = run();
	if (long) return LONG;
	if (!same(first, again)) return `it can tell that it has run before: ${first.join()}, then ${again.join()}`;
	if (!same(made, state(true))) return "it changes a table";
	if (size !== memory.buffer.byteLength) return "it changes the memory's size";
	return undefined;
}

test("random modules leave nothing behind that isn't known", async (t) => {
	const n = Number(process.env.FUZZ ?? 3000), seed = Number(process.env.SEED ?? 1), counts = { valid: 0, refused: 0, "no program": 0, "without end": 0, spoils: 0, "could be spared": 0, clean: 0 };
	for (let i = 0; i < n; i++) {
		const bytes = random(numbers(seed + i));
		try {
			compile(bytes);
		} catch {
			continue; // it isn't valid, or has a start function
		}
		counts.valid++;
		let own: Tamed;
		try {
			own = await tamed(bytes);
		} catch (e) {
			assert.ok(e instanceof UnsupportedModule || e instanceof WebAssembly.CompileError, `module ${seed + i}: ${(e as Error).stack}`);
			counts.refused++;
			continue;
		}
		let left: ReturnType<typeof leaves>;
		try {
			left = leaves({ ...own, reach: Math.min(own.reach, PLACES) });
		} catch (e) {
			assert.match((e as Error).message, /^WebAssembly\.Instance\(\)/, `module ${seed + i}`);
			counts["no program"]++; // it wants what there isn't, or places that there aren't
			continue;
		}
		if (left === LONG) counts["without end"]++;
		else if (own.reach > PLACES) counts[left ? "spoils" : "could be spared"]++;
		else {
			assert.equal(left, undefined, `module ${seed + i}`);
			counts.clean++;
		}
	}
	t.diagnostic(`${n} modules: ${Object.entries(counts).map(([what, n]) => `${n} ${what}`).join(", ")}`);
	assert.ok(counts.clean > n / 20 && counts.spoils > n / 20, JSON.stringify(counts));
});
