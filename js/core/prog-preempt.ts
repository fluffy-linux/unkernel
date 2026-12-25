// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Makes a program preemptible (kwprog, prog.ts): rewrites a WebAssembly
// module so that it calls the kernel's poll now and then, however it
// computes. Nothing else can interrupt a Wasm frame, and the kernel shares
// the program's thread.
//
// What is added, all of it at the end of its index space, so that no index
// in the module changes and code that is not instrumented is copied as is:
//
//   global $fuel   what may still be spent before the next poll, in units of
//                  about one instruction
//   table $refuel  one slot, exported as REFUEL_EXPORT, which the host fills
//                  with prog-fuel.wat's "refuel": it polls and returns new
//                  fuel, as much as it takes for the next poll to come in
//                  time by the clock
//   $entry         exported as ENTRY_EXPORT, what the host runs: the module's
//                  start function, then _start. As a start function the
//                  former would run within `new WebAssembly.Instance`, on top
//                  of JavaScript frames, where nothing can suspend.
//
// Every loop counts its iterations down in a local of its own, which takes one
// fused instruction, and pays for them together: SLICE units' worth, by the
// weight of its body. (A counter in memory costs a tight loop much more.)
// What a loop that ends before that owes is not paid; what is around it pays
// LOOP_WEIGHT for each time it is entered.
//
// Recursion has no loop, so some calls pay as well: every indirect one, before
// it, and those of the functions that direct calls could come back to, when
// they are entered. So does a function that could otherwise run for UNPAID
// units, with all it calls.
//
// The branches to all that are marked unlikely (branch hinting, WebAssembly
// 3.0): V8 then keeps what the slow path needs out of the loop. Node 24 reads
// the section only with --experimental-wasm-branch-hinting.
//
// memory.fill and memory.copy become calls of helpers that work in pieces
// and pay by length: V8 runs each as one uninterruptible call. The other
// instructions with a length pay for it beforehand; what they can take is
// bounded by the engine's limits for tables and arrays or by the module's
// size.
//
// It fails closed: an instruction, type or section it does not know, or one
// that a program must not have, is an error, never copied blindly. A wrong
// length for one opcode would corrupt all that follows. The tables follow
// V8's decoder (function-body-decoder-impl.h, OpcodeLength); test/wasm-preempt.ts
// holds them against the engine it runs on, opcode by opcode. What the
// module gets wrong otherwise is copied along, for the engine to refuse.

export const ENTRY_EXPORT = "kw_prog:entry";
export const REFUEL_EXPORT = "kw_prog:refuel";

/** What a loop pays for at a time. */
const SLICE = 4096;
/** What entering a loop costs whatever is around it. */
const LOOP_WEIGHT = 64;
/** A function that cannot run more than this before something pays does not pay itself. */
const UNPAID = 16384;
/** How deep calls are followed to find that out. */
const MAX_DEPTH = 1000;
/** memory.fill and memory.copy up to this length do not pay for it. */
const SMALL_BULK = 4096;
/** The most that one memory.fill or memory.copy does between polls, log2. */
const PIECE_SHIFT = 18;
/** Bytes per unit of a bulk operation, log2. */
const BULK_SHIFT = 3;
/**
 * What a turn of a loop or a call of a function pays at most, unless it has
 * that much before its first branch: of a long body with branches only a part
 * runs. An interpreter's main loop would poll all the time.
 */
const BRANCHY = 64;
const CALL_WEIGHT = 16, DIV_WEIGHT = 8, SLOW_WEIGHT = 1000;

const I32 = 0x7f, VOID = 0x40;

export class UnsupportedModule extends Error {}
const refuse = (what: string, at: number): never => {
	throw new UnsupportedModule(`${what} at offset ${at}`);
};

/** A growing output buffer. */
class Out {
	b: Uint8Array<ArrayBuffer>;
	n = 0;
	constructor(size: number) {
		this.b = new Uint8Array(size);
	}
	room(more: number): void {
		if (this.n + more <= this.b.length) return;
		const b = new Uint8Array(Math.max(this.b.length * 2, this.n + more));
		b.set(this.b.subarray(0, this.n));
		this.b = b;
	}
	copy(from: Uint8Array, at: number, end: number): void {
		const len = end - at;
		this.room(len);
		if (len < 100) {
			const b = this.b;
			let n = this.n;
			while (at < end) b[n++] = from[at++]!;
			this.n = n;
		} else {
			this.b.set(from.subarray(at, end), this.n);
			this.n += len;
		}
	}
	put(...bytes: number[]): void {
		this.room(bytes.length);
		for (const x of bytes) this.b[this.n++] = x;
	}
	u32(v: number): void {
		this.room(5);
		while (v > 127) {
			this.b[this.n++] = (v & 127) | 128;
			v >>>= 7;
		}
		this.b[this.n++] = v;
	}
	s32(v: number): void {
		this.room(5);
		for (; v > 63 || v < -64; v >>= 7) this.b[this.n++] = (v & 127) | 128;
		this.b[this.n++] = v & 127;
	}
	/** Five bytes at `at`, for a value not known when they were left out. */
	u32At(at: number, v: number): void {
		for (let i = 0; i < 4; i++) this.b[at + i] = ((v >>> (7 * i)) & 127) | 128;
		this.b[at + 4] = v >>> 28;
	}
	/** A size that end() fills. */
	begin(): number {
		this.room(5);
		return (this.n += 5);
	}
	end(start: number): void {
		this.u32At(start - 5, this.n - start);
	}
}

const uleb = (v: number): number[] => {
	const r: number[] = [];
	for (; v > 127; v >>>= 7) r.push((v & 127) | 128);
	return [...r, v];
};
const sleb = (v: number): number[] => {
	const r: number[] = [];
	for (; v > 63 || v < -64; v >>= 7) r.push((v & 127) | 128);
	return [...r, v & 127];
};
const constant = (v: number): number[] => [0x41, ...sleb(v)];

const Edit = {
	/** After a loop's header; the value is its price. */
	Loop: 0,
	/** Before a loop, always followed by its Edit.Loop; the value is its counter. */
	Enter: 3,
	/** Before an indirect call. */
	Indirect: 4,
	/** Before an instruction whose operand on top is a length. */
	Charge: 1,
	/** Instead of a memory.fill or memory.copy; the value is the helper's index. */
	Bulk: 2,
} as const;

/** How often a loop of this weight turns before it pays. */
const turns = (weight: number): number => Math.max(1, Math.floor(SLICE / weight));

/** What to pay for code of this weight whose first branch comes after `line`. */
const price = (weight: number, line: number): number => Math.min(weight, Math.max(BRANCHY, line));

/** What the scan of a body finds. The arrays are reused. */
class Scan {
	at = new Int32Array(256);
	end = new Int32Array(256);
	kind = new Uint8Array(256);
	value = new Int32Array(256);
	edits = 0;
	loops = 0;
	/** How deep the loops are nested. */
	levels = 0;
	/** Edits that are a branch. */
	branches = 0;
	weight = 0;
	/** The open blocks: a loop's edit, or -1; and the weight around a loop. */
	open = new Int32Array(256);
	outer = new Float64Array(256);
	outerLine = new Float64Array(256);
	/** What to pay for the function's own code. */
	price = 0;

	add(at: number, end: number, kind: number, value: number): number {
		if (this.edits === this.at.length) {
			const more = <T extends Int32Array | Uint8Array>(a: T): T => {
				const b = new (a.constructor as new (n: number) => T)(a.length * 2);
				b.set(a);
				return b;
			};
			this.at = more(this.at);
			this.end = more(this.end);
			this.kind = more(this.kind);
			this.value = more(this.value);
		}
		const i = this.edits++;
		this.at[i] = at;
		this.end[i] = end;
		this.kind[i] = kind;
		this.value[i] = value;
		return i;
	}
	deeper(): void {
		const open = new Int32Array(this.open.length * 2), outer = new Float64Array(this.open.length * 2), line = new Float64Array(this.open.length * 2);
		open.set(this.open);
		outer.set(this.outer);
		line.set(this.outerLine);
		this.open = open;
		this.outer = outer;
		this.outerLine = line;
	}
}

interface MemoryType {
	shared: boolean;
}

/** Immediates of the instructions with a prefix, by sub-opcode. */
const Imm = {
	Unknown: 0,
	None: 1,
	/** One, two LEB128 numbers. */
	Leb: 2,
	Leb2: 3,
	/** A memory argument; that and a lane; a lane; 16 bytes. */
	Mem: 4,
	MemLane: 5,
	Lane: 6,
	Bytes16: 7,
	HeapType: 8,
} as const;
const table = (...ranges: [from: number, to: number, imm: number][]): Uint8Array => {
	const t = new Uint8Array(Math.max(...ranges.map((r) => r[1])) + 1);
	for (const [from, to, imm] of ranges) t.fill(imm, from, to + 1);
	return t;
};
const SIMD = table([0x00, 0x0b, Imm.Mem], [0x0c, 0x0d, Imm.Bytes16], [0x0e, 0x14, Imm.None], [0x15, 0x22, Imm.Lane], [0x23, 0x53, Imm.None],
	[0x54, 0x5b, Imm.MemLane], [0x5c, 0x5d, Imm.Mem], [0x5e, 0x99, Imm.None], [0x9b, 0xa1, Imm.None], [0xa3, 0xa4, Imm.None], [0xa7, 0xae, Imm.None],
	[0xb1, 0xb1, Imm.None], [0xb5, 0xba, Imm.None], [0xbc, 0xc1, Imm.None], [0xc3, 0xc4, Imm.None], [0xc7, 0xce, Imm.None], [0xd1, 0xd1, Imm.None],
	[0xd5, 0xe1, Imm.None], [0xe3, 0xed, Imm.None], [0xef, 0xff, Imm.None],
	[0x100, 0x113, Imm.None]); // relaxed SIMD
const GC = table([0x00, 0x01, Imm.Leb], [0x02, 0x05, Imm.Leb2], [0x06, 0x07, Imm.Leb], [0x08, 0x0a, Imm.Leb2], [0x0b, 0x0e, Imm.Leb], [0x0f, 0x0f, Imm.None],
	[0x10, 0x10, Imm.Leb], [0x11, 0x13, Imm.Leb2],
	[0x14, 0x17, Imm.HeapType], [0x1a, 0x1e, Imm.None]); // 0x18, 0x19 (br_on_cast*): in scan()

class Rewriter {
	b: Uint8Array;
	out: Out;
	s = new Scan();
	/** Parameters of each type; -1: not a function's. */
	params: number[] = [];
	memories: MemoryType[] = [];
	tables = 0;
	globals = 0;
	/** Imported functions, and each defined one's type. */
	imported = 0;
	types: number[] = [];
	entry = -1;
	start = -1;
	/** Bodies of the helpers, in order; indexes from `helpers` on. */
	helpers = -1;
	bodies: { type: number; body: number[] }[] = [];
	bulk = new Map<string, number>();
	typeBase = 0;

	/** A program, or any module: the entry is its start function alone. */
	command: boolean;

	constructor(bytes: Uint8Array, command: boolean) {
		this.b = bytes;
		this.command = command;
		this.out = new Out(bytes.length + (bytes.length >> 2) + 4096);
	}

	/** The end of a LEB128 number. */
	skip(p: number): number {
		while (this.b[p++]! & 128);
		return p;
	}

	#p = 0;
	#u8(): number {
		const v = this.b[this.#p++];
		return v ?? refuse("the module ends", this.#p);
	}
	#u32(): number {
		let v = 0;
		for (let i = 0; i < 5; i++) {
			const x = this.#u8();
			v += (x & 127) * 2 ** (7 * i);
			if (x < 128) return v <= 0xffffffff ? v : refuse("a number too large", this.#p);
		}
		return refuse("a number too long", this.#p);
	}
	#valueType(): void {
		const t = this.#u8();
		if (t === 0x63 || t === 0x64) this.#p = this.#heapType(this.#p);
		else if (!valueType(t)) refuse(`an unknown value type 0x${t.toString(16)}`, this.#p - 1);
	}
	/** The end of the heap type at `p`: an index, or one of the abstract ones. */
	#heapType(p: number): number {
		const t = this.b[p]!;
		if ((t & 0xc0) === 0x40 && !(t >= 0x69 && t <= 0x74)) refuse(`an unknown heap type 0x${t.toString(16)}`, p);
		return this.skip(p);
	}
	/** Of a memory or a table. */
	#limits(what: string): number {
		const flags = this.#u8();
		if (flags & 4) refuse(`a 64-bit ${what}`, this.#p - 1);
		if (flags > 3) refuse(`unknown ${what} flags ${flags}`, this.#p - 1);
		this.#u32();
		if (flags & 1) this.#u32();
		return flags;
	}
	#table(): void {
		this.#valueType();
		if (this.#limits("table") > 1) refuse("a shared table", this.#p);
		this.tables++;
	}
	#memory(): void {
		this.memories.push({ shared: !!(this.#limits("memory") & 2) });
	}

	#types(): void {
		const subtype = (): void => {
			let form = this.#u8();
			if (form === 0x50 || form === 0x4f) {
				for (let n = this.#u32(); n; n--) this.#u32();
				form = this.#u8();
			}
			const field = (): void => {
				if (this.b[this.#p] === 0x78 || this.b[this.#p] === 0x77) this.#p++; // i8, i16
				else this.#valueType();
				this.#u8();
			};
			if (form === 0x60) {
				const n = this.#u32();
				for (let i = 0; i < n; i++) this.#valueType();
				for (let r = this.#u32(); r; r--) this.#valueType();
				this.params.push(n);
				return;
			}
			if (form === 0x5f) for (let n = this.#u32(); n; n--) field();
			else if (form === 0x5e) field();
			else refuse(`an unknown type 0x${form.toString(16)}`, this.#p - 1);
			this.params.push(-1);
		};
		for (let n = this.#u32(); n; n--) {
			if (this.b[this.#p] === 0x4e) {
				this.#p++;
				for (let m = this.#u32(); m; m--) subtype();
			} else subtype();
		}
	}

	#imports(): void {
		for (let n = this.#u32(); n; n--) {
			for (let i = 0; i < 2; i++) {
				const len = this.#u32();
				this.#p += len;
			}
			const kind = this.#u8();
			if (kind === 0) {
				this.#u32();
				this.imported++;
			} else if (kind === 1) this.#table();
			else if (kind === 2) this.#memory();
			else if (kind === 3) {
				this.#valueType();
				this.#u8();
				this.globals++;
			} else if (kind === 4) {
				this.#u8();
				this.#u32();
			} else refuse(`an unknown import kind ${kind}`, this.#p - 1);
		}
	}

	#exports(): void {
		for (let n = this.#u32(); n; n--) {
			const len = this.#u32(), at = this.#p;
			this.#p += len;
			const kind = this.#u8(), index = this.#u32();
			if (kind === 0 && len === 6 && String.fromCharCode(...this.b.subarray(at, at + 6)) === "_start") this.entry = index;
		}
	}

	/**
	 * An expression from `p` to where its last `end` ends, which is returned;
	 * what must be edited is in `s`.
	 */
	scan(p: number, limit: number): number {
		const b = this.b, s = this.s;
		let open = s.open, outer = s.outer, outerLine = s.outerLine;
		let depth = 1, level = 0, weight = 0, prev = 0, prevAt = 0;
		// The weight up to the first branch; -1: none yet.
		let line = -1;
		open[0] = -1;
		s.edits = s.loops = s.levels = s.branches = 0;
		while (p < limit) {
			const at = p, op = b[p++]!;
			if (line < 0 && op > 0x02 && op < 0x10) line = weight;
			weight++;
			switch (op) {
				case 0x02: case 0x03: case 0x04: case 0x06: case 0x1f: { // block, loop, if, try, try_table
					const t = b[p]!;
					if (t === 0x63 || t === 0x64) p = this.#heapType(p + 1);
					// A single byte that is negative is a type, else it is the first of an index.
					else if ((t & 0xc0) === 0x40 && t !== VOID && !valueType(t)) refuse(`an unknown block type 0x${t.toString(16)}`, p);
					else while (b[p++]! & 128);
					if (depth === open.length) {
						s.deeper();
						open = s.open;
						outer = s.outer;
						outerLine = s.outerLine;
					}
					open[depth] = -1;
					if (op === 0x03) {
						s.loops++;
						s.branches++;
						s.add(at, at, Edit.Enter, level);
						if (++level > s.levels) s.levels = level;
						open[depth] = s.add(p, p, Edit.Loop, 0);
						outer[depth] = weight;
						outerLine[depth] = line;
						weight = 0;
						line = -1;
					} else if (op === 0x1f) {
						let n = 0;
						for (let shift = 0, x = 128; x & 128 && p < limit; shift += 7) n += ((x = b[p++]!) & 127) * 2 ** shift;
						while (n-- > 0 && p < limit) {
							const kind = b[p++]!;
							if (kind > 3) refuse(`an unknown catch kind ${kind}`, p - 1);
							if (kind < 2) p = this.skip(p);
							p = this.skip(p);
						}
					}
					depth++;
					break;
				}
				case 0x0b: case 0x18: { // end, delegate
					if (op === 0x18) while (b[p++]! & 128);
					const loop = open[--depth]!;
					if (loop >= 0) {
						s.value[loop] = price(weight, line);
						weight = outer[depth]! + LOOP_WEIGHT;
						line = outerLine[depth]!;
						level--;
					}
					if (!depth) {
						s.weight = weight;
						s.price = price(weight, line);
						return p;
					}
					break;
				}
				// unreachable, nop, else, throw_ref, return, catch_all, drop, select
				case 0x00: case 0x01: case 0x05: case 0x0a: case 0x0f: case 0x19: case 0x1a: case 0x1b:
				case 0xd1: case 0xd3: case 0xd4: // ref.is_null, ref.eq, ref.as_non_null
					break;
				// catch, throw, rethrow, br, br_if, br_on_null, br_on_non_null
				case 0x07: case 0x08: case 0x09: case 0x0c: case 0x0d: case 0xd5: case 0xd6:
				case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: // local, global, table: get, set
				case 0x3f: // memory.size
				case 0x41: case 0x42: // i32.const, i64.const
				case 0xd2: // ref.func
					while (b[p++]! & 128);
					break;
				case 0xd0: // ref.null
					p = this.#heapType(p);
					break;
				case 0x40: // memory.grow
					while (b[p++]! & 128);
					weight += SLOW_WEIGHT;
					break;
				case 0x0e: { // br_table
					let n = 0;
					for (let shift = 0, x = 128; x & 128 && p < limit; shift += 7) n += ((x = b[p++]!) & 127) * 2 ** shift;
					for (; n >= 0 && p < limit; n--) while (b[p++]! & 128);
					break;
				}
				case 0x10: case 0x12: { // call, return_call
					let f = b[p++]!;
					if (f & 128) {
						f &= 127;
						for (let shift = 7, x = 128; x & 128 && p < limit; shift += 7) f += ((x = b[p++]!) & 127) * 2 ** shift;
					}
					weight += CALL_WEIGHT;
					if (this.costs) weight += this.costs[f - this.imported] ?? 0;
					else if (f >= this.imported) this.#callee(f - this.imported);
					break;
				}
				case 0x14: case 0x15: // call_ref, return_call_ref
					while (b[p++]! & 128);
					s.add(at, at, Edit.Indirect, 0);
					s.branches++;
					weight += CALL_WEIGHT;
					break;
				case 0x11: case 0x13: // call_indirect, return_call_indirect
					while (b[p++]! & 128);
					while (b[p++]! & 128);
					s.add(at, at, Edit.Indirect, 0);
					s.branches++;
					weight += CALL_WEIGHT;
					break;
				case 0x1c: { // select with types
					const outerP = this.#p;
					this.#p = p;
					for (let n = this.#u32(); n; n--) this.#valueType();
					p = this.#p;
					this.#p = outerP;
					break;
				}
				case 0x43: // f32.const
					p += 4;
					break;
				case 0x44: // f64.const
					p += 8;
					break;
				case 0xfb: case 0xfc: case 0xfd: case 0xfe: {
					let sub = b[p++]!;
					if (sub & 128) {
						sub &= 127;
						for (let shift = 7, x = 128; x & 128 && p < limit; shift += 7) sub += ((x = b[p++]!) & 127) * 2 ** shift;
					}
					const constLength = prev === 0x41 ? this.#smallConst(prevAt + 1) : -1;
					p = this.#prefixed(at, p, op, sub, constLength);
					if (op !== 0xfd) weight += CALL_WEIGHT;
					break;
				}
				default:
					if (op >= 0x28 && op <= 0x3e) { // loads and stores
						if (b[p]! >= 0x40) p = this.#memarg(p);
						else {
							p++;
							while (b[p++]! & 128);
						}
					} else if (op >= 0x45 && op <= 0xc4) { // arithmetic
						// i32 and i64 div and rem, f32 and f64 div and sqrt
						if ((op >= 0x6d && op <= 0x70) || (op >= 0x7f && op <= 0x82) || op === 0x91 || op === 0x95 || op === 0x9f || op === 0xa3) weight += DIV_WEIGHT;
					} else refuse(`an unknown instruction 0x${op.toString(16)}`, at);
			}
			prev = op;
			prevAt = at;
		}
		return refuse("a function without an end", p);
	}

	/** Functions called directly, those of each function after the other's; known before `costs` is. */
	callees = new Int32Array(1024);
	calleeCount = 0;
	#callee(f: number): void {
		if (this.calleeCount === this.callees.length) {
			const more = new Int32Array(this.callees.length * 2);
			more.set(this.callees);
			this.callees = more;
		}
		this.callees[this.calleeCount++] = f;
	}
	/** What a call of each function costs its caller besides CALL_WEIGHT. */
	costs: Int32Array | undefined;
	pays = new Uint8Array(0);

	/** Which functions pay, and what the others cost, from a first scan of all. */
	*#weigh(code: { body: number; end: number; count: number }): Generator<void, void> {
		const n = code.count, first = new Int32Array(n + 1), weight = new Float64Array(n), costs = new Int32Array(n), pays = new Uint8Array(n);
		let p = code.body, pause = p;
		for (let i = 0; i < n; i++) {
			const [at, limit] = this.#locals(p, i);
			if (this.scan(at, limit) !== limit) refuse("instructions after a function's end", limit);
			p = limit;
			weight[i] = this.s.weight;
			costs[i] = this.s.price;
			first[i + 1] = this.calleeCount;
			if (p - pause > 65536) {
				pause = p;
				yield;
			}
		}
		if (p !== code.end) refuse("the code section is malformed", p);
		const state = new Uint8Array(n); // 1: being looked at, 2: known
		/** The most a call of `f` can run before something pays: `weight`, from its own to all together. */
		const most = (f: number, depth: number): number => {
			if (f >= n || state[f] === 2) return weight[f] ?? 0; // no such function: the engine's to refuse
			if (state[f] === 1 || depth === MAX_DEPTH) {
				pays[f] = 1; // it calls itself, perhaps through others
				return 0;
			}
			state[f] = 1;
			let sum = weight[f]!;
			for (let i = first[f]!; i < first[f + 1]!; i++) sum += most(this.callees[i]!, depth + 1);
			if (sum > UNPAID) pays[f] = 1;
			state[f] = 2;
			return (weight[f] = pays[f] ? 0 : sum);
		};
		for (let i = 0; i < n; i++) most(i, 0);
		this.costs = costs;
		this.pays = pays;
	}

	/** The i32.const operand at `p` if it is 0 to SMALL_BULK, else -1. */
	#smallConst(p: number): number {
		const a = this.b[p]!, c = this.b[p + 1]!;
		const v = a < 128 ? (a < 64 ? a : -1) : c < 64 ? (a & 127) | (c << 7) : -1;
		return v <= SMALL_BULK ? v : -1;
	}

	/** Alignment, perhaps a memory's index, offset. */
	#memarg(p: number): number {
		const flags = this.#number(p);
		p = this.skip(p);
		// Alignments are at most 4 (v128): more is the memory index's bit, or not known.
		if (flags & 0x40 && flags < 0x80) p = this.skip(p);
		else if (flags >= 0x40) refuse(`unknown memory argument flags 0x${flags.toString(16)}`, p);
		return this.skip(p);
	}

	/** The end of an instruction with a prefix, whose immediates start at `p`. */
	#prefixed(at: number, p: number, prefix: number, sub: number, constLength: number): number {
		const s = this.s, unknown = (): never => refuse(`an unknown instruction 0x${prefix.toString(16)} 0x${sub.toString(16)}`, at);
		if (prefix === 0xfd || prefix === 0xfb) {
			if (prefix === 0xfb && (sub === 0x18 || sub === 0x19)) // br_on_cast, br_on_cast_fail: flags, label, two heap types
				return this.#heapType(this.#heapType(this.skip(p + 1)));
			// array.new, array.new_default, array.new_data, array.new_elem, array.fill, array.copy, array.init_*
			if (prefix === 0xfb && constLength < 0 && (sub === 0x06 || sub === 0x07 || sub === 0x09 || sub === 0x0a || (sub >= 0x10 && sub <= 0x13)))
				s.add(at, at, Edit.Charge, 0);
			switch ((prefix === 0xfd ? SIMD : GC)[sub] ?? Imm.Unknown) {
				case Imm.None: return p;
				case Imm.Leb: return this.skip(p);
				case Imm.HeapType: return this.#heapType(p);
				case Imm.Leb2: return this.skip(this.skip(p));
				case Imm.Mem: return this.#memarg(p);
				case Imm.MemLane: return this.#memarg(p) + 1;
				case Imm.Lane: return p + 1;
				case Imm.Bytes16: return p + 16;
				default: return unknown();
			}
		}
		if (prefix === 0xfe) {
			if (sub === 0x03) return p + 1; // atomic.fence
			if (sub > 0x4e || (sub > 0x03 && sub < 0x10)) unknown();
			const end = this.#memarg(p);
			// memory.atomic.wait*. In a memory of its own nothing could ever wake it; it would stop the kernel's thread.
			if ((sub === 1 || sub === 2) && this.memories.some((m) => m.shared)) refuse("a memory.atomic.wait in a module with a shared memory", at);
			return end;
		}
		if (sub <= 0x07) return p; // saturating conversions
		if (sub > 0x11) unknown();
		const first = this.skip(p);
		// data.drop, elem.drop, table.size
		if (sub === 0x09 || sub === 0x0d || sub === 0x10) return first;
		const end = sub === 0x0b || sub === 0x0f || sub === 0x11 ? first : this.skip(first);
		if (constLength >= 0) return end;
		if (sub === 0x0a || sub === 0x0b) s.branches++;
		if (sub === 0x0a) s.add(at, end, Edit.Bulk, this.#bulk(this.#number(p), this.#number(first)));
		else if (sub === 0x0b) s.add(at, end, Edit.Bulk, this.#bulk(this.#number(p), -1));
		else s.add(at, at, Edit.Charge, 0); // memory.init, table.init, table.copy, table.grow, table.fill
		return end;
	}

	#number(p: number): number {
		const was = this.#p;
		this.#p = p;
		const v = this.#u32();
		this.#p = was;
		return v;
	}

	#helper(type: number, body: number[]): number {
		return this.helpers + this.bodies.push({ type, body }) - 1;
	}

	/** The helper that does memory.copy from memory `from` to `to`, or memory.fill of `to` (from: -1). */
	#bulk(to: number, from: number): number {
		const key = `${to},${from}`;
		let i = this.bulk.get(key);
		if (i !== undefined) return i;
		if (this.helpers < 0) refuse("a memory instruction in a constant expression", this.#p);
		// (d, s, n), s the byte for a fill; n becomes what is left.
		const D = 0, S = 1, N = 2, call = from < 0 ? [0xfc, 0x0b, ...uleb(to)] : [0xfc, 0x0a, ...uleb(to), ...uleb(from)];
		const get = (l: number): number[] => [0x20, l], piece = 1 << PIECE_SHIFT;
		const op = (off: number[]): number[] => [
			...get(D), ...off, 0x6a, ...get(S), ...(from < 0 ? [] : [...off, 0x6a]), ...constant(piece), ...call,
		];
		const next = [...get(N), ...constant(piece), 0x6b, 0x21, N];
		const pay = [...constant(piece), 0x10, ...uleb(this.charge), 0x1a];
		const loop = (body: number[]): number[] => [
			0x03, VOID, ...get(N), ...constant(piece), 0x4b, 0x04, VOID, // while n > piece (unsigned)
			...pay, ...body, 0x0c, 1, 0x0b, 0x0b];
		// From the end when the ranges may overlap that way, else from the start.
		const down = loop([...next, ...op(get(N))]);
		const up = loop([
			...op(constant(0)), ...next, ...get(D), ...constant(piece), 0x6a, 0x21, D,
			...(from < 0 ? [] : [...get(S), ...constant(piece), 0x6a, 0x21, S])]);
		// A range that ends after the memory: the engine's to trap on, before anything is written.
		const past = (at: number, memory: number): number[] => [
			...get(at), 0xad, ...get(N), 0xad, 0x7c, 0x3f, ...uleb(memory), 0xad, 0x42, 16, 0x86, 0x56];
		i = this.#helper(this.typeBase + 3, [0,
			...past(D, to), ...(from < 0 ? [] : [...past(S, from), 0x72]), 0x45, 0x04, VOID,
			...(to === from ? [...get(D), ...get(S), 0x4b, 0x04, VOID, ...down, 0x05, ...up, 0x0b] : up), 0x0b,
			...get(D), ...get(S), ...get(N), 0x10, ...uleb(this.charge), ...call, 0x0b]);
		this.bulk.set(key, i);
		return i;
	}

	tick = 0;
	pay = 0;
	charge = 0;
	fuel = 0;

	/** The types, functions, global and table that are added. */
	#prepare(): void {
		this.typeBase = this.params.length;
		this.helpers = this.imported + this.types.length;
		this.fuel = this.globals;
		const t = this.typeBase, g = uleb(this.fuel);
		// $fuel ran out.
		this.tick = this.#helper(t, [0, ...constant(0), 0x11, ...uleb(t + 1), ...uleb(this.tables), 0x24, ...g, 0x0b]);
		const spend = (amount: number[]): number[] => [
			0x23, ...g, ...amount, 0x6b, 0x24, ...g, 0x23, ...g, ...constant(0), 0x48, 0x04, VOID, 0x10, ...uleb(this.tick), 0x0b];
		// What a loop owes.
		this.pay = this.#helper(t + 4, [0, ...spend([0x20, 0]), 0x0b]);
		// A length: returns it.
		this.charge = this.#helper(t + 2, [0, ...spend([0x20, 0, ...constant(BULK_SHIFT), 0x76]), 0x20, 0, 0x0b]);
		if (this.command && this.entry < 0) throw new UnsupportedModule("it exports no _start (not a WASI command)");
		this.#helper(t, [0, ...(this.start < 0 ? [] : [0x10, ...uleb(this.start)]), ...(this.command ? [0x10, ...uleb(this.entry)] : []), 0x0b]);
	}

	/** Branch hints (metadata.code.branch_hint), and of how many functions. */
	hints = new Out(4096);
	hinted = 0;
	/** The `if` at this offset of the function is hardly ever taken. */
	#unlikely(offset: number): void {
		this.hints.u32(offset);
		this.hints.put(1, 0);
	}

	/** Of the body at `p`, its size included: where its code starts, and its end. Sets `locals`. */
	#locals(p: number, index: number): [code: number, end: number] {
		this.#p = p;
		const size = this.#u32(), end = this.#p + size;
		if (end > this.b.length) refuse("a function that ends after the module", p);
		this.groupsAt = this.#p;
		this.groups = this.#u32();
		this.declsAt = this.#p;
		this.locals = this.params[this.types[index] ?? -1] ?? -1;
		if (this.locals < 0) refuse("a function without a function's type", p);
		for (let i = 0; i < this.groups; i++) {
			this.locals += this.#u32();
			this.#valueType();
		}
		return [this.#p, end];
	}
	groupsAt = 0;
	groups = 0;
	declsAt = 0;
	locals = 0;

	/** Pay from $fuel, in the body that starts at `at` in the output. */
	#payNow(at: number, price: number): void {
		const f = uleb(this.locals), g = uleb(this.fuel);
		this.out.put(0x23, ...g, ...constant(price), 0x6b, 0x22, ...f, 0x24, ...g, 0x20, ...f, ...constant(0), 0x48);
		this.#unlikely(this.out.n - at);
		this.out.put(0x04, VOID, 0x10, ...uleb(this.tick), 0x0b);
	}

	/** One body, its size included, from `p`; returns its end. */
	#body(p: number, index: number): number {
		const { b, out, s, hints } = this;
		const [code, limit] = this.#locals(p, index), { locals } = this;
		this.scan(code, limit);
		// The first of the added locals is for the moment, the others are the loops' counters.
		const pays = this.pays[index], counters = locals + 1;
		if (!pays && !s.edits) {
			out.copy(b, p, limit);
			return limit;
		}
		const at = out.begin(), branches = s.branches + (pays ? 1 : 0), added = branches ? 1 + s.levels : 0;
		out.room(limit - p + s.edits * 16 + 64);
		if (added) {
			out.u32(this.groups + 1);
			out.copy(b, this.declsAt, code);
			out.u32(added);
			out.put(I32);
		} else out.copy(b, this.groupsAt, code);
		if (branches) {
			hints.u32(this.imported + index);
			hints.u32(branches);
			this.hinted++;
		}
		if (pays) this.#payNow(at, s.price);
		let from = code;
		for (let i = 0; i < s.edits; i++) {
			const v = s.value[i]!, kind = s.kind[i]!;
			out.copy(b, from, s.at[i]!);
			from = s.end[i]!;
			out.room(48);
			const o = out.b;
			if (kind === Edit.Enter) {
				o[out.n++] = 0x41;
				out.s32(turns(s.value[i + 1]!));
				o[out.n++] = 0x21;
				out.u32(counters + v);
			} else if (kind === Edit.Indirect) this.#payNow(at, CALL_WEIGHT);
			else if (kind === Edit.Loop) {
				const counter = counters + s.value[i - 1]!;
				const n = turns(v);
				o[out.n++] = 0x20;
				out.u32(counter);
				o[out.n++] = 0x41;
				o[out.n++] = 0x7f; // -1
				o[out.n++] = 0x6a;
				o[out.n++] = 0x22;
				out.u32(counter);
				o[out.n++] = 0x45; // i32.eqz
				this.#unlikely(out.n - at);
				o[out.n++] = 0x04;
				o[out.n++] = VOID;
				o[out.n++] = 0x41;
				out.s32(n * v);
				o[out.n++] = 0x10;
				out.u32(this.pay);
				o[out.n++] = 0x41;
				out.s32(n);
				o[out.n++] = 0x21;
				out.u32(counter);
				o[out.n++] = 0x0b;
			} else if (kind === Edit.Bulk) {
				const t = uleb(locals);
				out.put(0x22, ...t, 0x20, ...t, ...constant(SMALL_BULK), 0x4b); // i32.gt_u
				this.#unlikely(out.n - at);
				out.put(0x04, ...sleb(this.typeBase + 3), 0x10, ...uleb(v), 0x05);
				out.copy(b, s.at[i]!, from);
				out.put(0x0b);
			} else {
				o[out.n++] = 0x10;
				out.u32(this.charge);
			}
		}
		out.copy(b, from, limit);
		out.end(at);
		return limit;
	}

	/** Yields after every so many bytes of code. */
	*run(): Generator<void, Uint8Array<ArrayBuffer>> {
		const { b, out } = this;
		const magic = [0, 97, 115, 109, 1, 0, 0, 0];
		if (b.length < 8 || magic.some((x, i) => b[i] !== x)) refuse("no WebAssembly 1 header", 0);
		out.copy(b, 0, 8);
		// First everything that comes before the code: indexes must be known.
		const sections: { id: number; at: number; end: number; count: number; body: number }[] = [];
		let last = 0;
		for (let p = 8; p < b.length;) {
			this.#p = p;
			const id = this.#u8(), size = this.#u32(), at = this.#p, end = at + size;
			if (end > b.length) refuse("a section that ends after the module", p);
			const s = { id, at, end, count: 0, body: at };
			if (id) {
				const rank = RANK[id] ?? refuse(`an unknown section ${id}`, p);
				if (rank <= last) refuse(`section ${id} out of order`, p);
				last = rank;
				s.count = this.#u32(); // the start section's function, too
				s.body = this.#p;
				this.#p = at;
				if (id === 1) this.#types();
				else if (id === 2) this.#imports();
				else if (id === 3) for (let n = this.#u32(); n; n--) this.types.push(this.#u32());
				else if (id === 4) for (let n = this.#u32(); n; n--) {
					const init = this.b[this.#p] === 0x40;
					if (init) this.#p += 2;
					this.#table();
					if (init) this.#p = this.scan(this.#p, end);
				} else if (id === 5) for (let n = this.#u32(); n; n--) this.#memory();
				else if (id === 6) this.globals += s.count;
				else if (id === 7) this.#exports();
				else if (id === 8) this.start = s.count;
				else this.#p = end;
				if (id !== 6 && id !== 8 && this.#p !== end) refuse(`section ${id} is malformed`, at);
			}
			sections.push(s);
			p = end;
		}
		this.#prepare();

		const name = (s: string): number[] => [s.length, ...[...s].map((c) => c.charCodeAt(0))];
		// The helpers for bulk operations are not known before the code: the code first, on its own.
		const head = this.out, code = sections.find((s) => s.id === 10);
		if (!code) return refuse("no functions", b.length);
		if (code.count !== this.types.length) refuse("not as many functions as bodies", code.at);
		this.out = new Out((code.end - code.at) * 1.3 + 4096);
		yield* this.#weigh(code);
		let p = code.body;
		for (let i = 0, pause = p; i < code.count; i++) {
			p = this.#body(p, i);
			if (p - pause > 65536) {
				pause = p;
				yield;
			}
		}
		for (const h of this.bodies) {
			this.out.u32(h.body.length);
			this.out.put(...h.body);
		}
		const bodies = this.out;
		this.out = head;

		/** What is added to a section: entries, and how many. */
		const added = new Map<number, [number, number[]]>([
			[1, [5, [0x60, 0, 0, 0x60, 0, 1, I32, 0x60, 1, I32, 1, I32, 0x60, 3, I32, I32, I32, 0, 0x60, 1, I32, 0]]],
			[3, [this.bodies.length, this.bodies.flatMap((h) => uleb(h.type))]],
			[4, [1, [0x70, 1, 1, 1]]],
			[6, [1, [I32, 1, ...constant(0), 0x0b]]],
			[7, [2, [...name(ENTRY_EXPORT), 0, ...uleb(this.helpers + 3), ...name(REFUEL_EXPORT), 1, ...uleb(this.tables)]]],
		]);
		const emit = (id: number, from?: { at: number; end: number; count: number; body: number }): void => {
			const [n, entries] = added.get(id)!;
			added.delete(id);
			head.put(id);
			const at = head.begin();
			head.u32((from?.count ?? 0) + n);
			if (from) head.copy(b, from.body, from.end);
			head.put(...entries);
			head.end(at);
		};
		for (const s of sections) {
			if (s.id) for (const id of [...added.keys()]) if (RANK[id]! < RANK[s.id]!) emit(id);
			if (added.has(s.id)) emit(s.id, s);
			else if (s.id === 10) {
				head.put(0);
				let at = head.begin();
				head.put(...name("metadata.code.branch_hint"));
				head.u32(this.hinted);
				head.copy(this.hints.b, 0, this.hints.n);
				head.end(at);
				head.put(10);
				at = head.begin();
				head.u32(s.count + this.bodies.length);
				head.copy(bodies.b, 0, bodies.n);
				head.end(at);
			} else if (s.id !== 8 && !(s.id === 0 && this.#moved(s))) {
				head.put(s.id);
				head.u32(s.end - s.at);
				head.copy(b, s.at, s.end);
			}
		}
		return head.b.subarray(0, head.n);
	}

	/** A custom section about offsets in functions, which are others now: hints, so the engine does without. */
	#moved(s: { at: number; end: number }): boolean {
		return String.fromCharCode(...this.b.subarray(s.at + 1, Math.min(s.at + 15, s.end))) === "metadata.code.";
	}
}

/** Of one byte. i32, i64, f32, f64, v128, and the abstract reference types. */
function valueType(t: number): boolean {
	return (t >= 0x7b && t <= 0x7f) || (t >= 0x69 && t <= 0x74);
}

/** The order of sections: tag (13) is after memory, data count (12) before code. */
const RANK: Record<number, number> = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 13: 6, 6: 7, 7: 8, 8: 9, 9: 10, 12: 11, 10: 12, 11: 13 };

/**
 * The preemptible form of a module. Throws UnsupportedModule. Without
 * `command` it need not be a program: ENTRY_EXPORT is its start function alone.
 */
export function makePreemptible(bytes: Uint8Array, command = true): Uint8Array<ArrayBuffer> {
	const run = new Rewriter(bytes, command).run();
	for (;;) {
		const r = run.next();
		if (r.done) return r.value;
	}
}

/** The same in steps of a few ms, with `pause` awaited in between: the guest runs in this thread. */
export async function makePreemptibleInSteps(bytes: Uint8Array, pause: () => Promise<void>): Promise<Uint8Array<ArrayBuffer>> {
	const run = new Rewriter(bytes, true).run();
	for (let t = performance.now();;) {
		const r = run.next();
		if (r.done) return r.value;
		if (performance.now() - t > 4) {
			await pause();
			t = performance.now();
		}
	}
}
