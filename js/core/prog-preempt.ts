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
//                  about one simple instruction
//   more globals   whether functions that V8 takes long to compile have run,
//                  and locals while a loop refills
//   table $refuel  one slot, exported as REFUEL_EXPORT, which the host fills
//                  with prog-fuel.wat's "refuel": it polls and returns new
//                  fuel, as much as it takes for the next poll to come in
//                  time by the clock
//   $entry         exported as ENTRY_EXPORT, what the host runs: the module's
//                  start function, then _start. As a start function the
//                  former would run within `new WebAssembly.Instance`, on top
//                  of JavaScript frames, where nothing can suspend.
//
// The rule: whatever path control takes, all that it runs is paid for, but
// for a bounded rest. scan() knows at each instruction the most that can have
// run since something was paid, over all the paths that lead there (`run`),
// and the most since something looked whether the fuel is used up (`since`),
// and has it paid
//   - where `since` gets to MOST, however the code branches;
//   - at a loop's start, for a turn: the most that a branch back owes. One
//     that owes more than TURN pays the rest itself, before it branches;
//   - before a call, but for at most REST: recursion leaves that much again
//     and again before it returns to anything that pays;
//   - before the function's end, but for LEAVE; a small function leaves all
//     to its caller. The caller counts either.
// A price of what comes before a loop's first branch would be wrong by any
// factor that a module likes: a body can be megabytes.
//
// All this pays from $fuel, but for loops in which nothing is called. The
// outermost of such a nest moves $fuel to a local (`inner`), from which the
// nest pays, and every way out of the nest moves it back. Nothing can throw
// there. What makes engines slow is not the counting but the call that
// refills: values that live across it are kept in memory, and the loop works
// there. Only V8 has a hint that the call is unlikely. So
//   - it is in a loop put around the loop, which the start branches to:
//     loop (if used up: refill) loop (if used up: branch out) ...;
//   - the locals that a turn takes over from the one before are saved in
//     globals before that call and loaded after it (#saved()), so that none
//     lives across it.
// The start looks before it takes, so that a turn follows any refill.
//
// A loop whose turns all call functions that pay needs none of that. Such a
// function pays GIFT more than it must, which is taken off what its caller
// owes; a branch back that owes no more than the loop's start has assumed
// (`head`) is then free, as something was paid in that turn.
//
// A call costs the caller CALL_WEIGHT and what the callee leaves unpaid
// (`rest`; LEAVE for one it does not know). Recursion needs no loop: a
// function pays when it is entered if direct calls lead back to it (one
// function of each cycle), if its address is taken and it, or what it calls,
// makes indirect calls, or if a chain of calls down from it could run for
// UNPAID units before anything pays. One that V8 takes long to compile polls
// the first time it is entered.
//
// An exception skips the rest of all functions it leaves, so a handler counts
// the most that can have been unpaid in them (`chain`).
//
// Instructions that take long whatever their operands pay for themselves
// (throw, memory.grow, table.*); memory.fill, .copy and .init become calls
// of helpers that work in pieces: V8 runs each as one uninterruptible call.
// Tables are kept small enough for one table instruction to be short.
//
// The branches to all that are marked unlikely (branch hinting, WebAssembly
// 3.0): V8 then keeps what the slow path needs out of the way. Node 24 reads
// the section only with --experimental-wasm-branch-hinting.
//
// It fails closed: an instruction, type or section it does not know, or one
// that a program must not have, is an error, never copied blindly. A wrong
// length for one opcode would corrupt all that follows. The tables follow
// V8's decoder (function-body-decoder-impl.h, OpcodeLength); test/wasm-preempt.ts
// holds them against the engine it runs on, opcode by opcode.
//
// The engine must have found the module valid *as it was* (compilePreemptible()):
// an index one past the module's own locals, globals, functions or tables
// is that of something added here, and only the original's validation tells.
//
// It also refuses what would stop the guest where no code of the program
// runs, or end the host: see the limits below.

export const ENTRY_EXPORT = "kw_prog:entry";
export const REFUEL_EXPORT = "kw_prog:refuel";

/** What a function that pays when it is entered pays for its caller, too; and what a loop that does not pay starts with unpaid, at least. */
const GIFT = 64;
/** Blocks.loop of a loop that does not pay at its start. */
const FREE = 0x7fffffff;
/** What the first scan says of a loop (Rewriter.calling): each of its turns pays by its calls, or there are none; something in it calls; something branches back to it. */
const TURNS_PAY = 1, CALLS = 2, TURNS = 4;
/**
 * nops in the function that refills. JavaScriptCore and SpiderMonkey put small functions in their
 * callers' place, and then a program's main loop has an indirect call in its middle: QuickJS took
 * 1.7 times as long in WebKit 27.2 as with this.
 */
const NOT_INLINED = 500;
/** A loop that takes over more locals keeps some in memory anyway; and how many loops up the nest the scan looks which locals they take over. */
const MAX_SAVED = 48, MAX_NEST = 8;
/**
 * Loops of a larger function pay from $fuel though nothing in them calls: such a function is mostly an
 * interpreter's main loop, and JavaScriptCore makes slower code of all of it for the locals saved in a few small loops.
 */
const HUGE = 32768;

/** The most that a loop's start pays for each turn; a branch back pays what is more. */
const TURN = 1024;
/** Rewriter.#branch(): pay all, and look. */
const PAY_ALL = 0x7fffffff;
/** The most that goes unpaid on any path, about. */
const MOST = 2048;
/** The most that is unpaid at a call, and what a function may do unpaid at most to leave all of it to its caller. */
const REST = 512;
/** What any function may leave unpaid to its caller, which counts that for a callee it does not know, too. */
const LEAVE = 64;
/** The most that all functions of a chain of calls leave unpaid, each before its call. */
const UNPAID = 2048;
/** memory.fill, .copy and .init of a constant length up to this stay as they are. */
const SMALL_BULK = 4096;
/** The most that one memory.fill, .copy or .init does between polls, log2. */
const PIECE_SHIFT = 18;
/** Bytes per unit of a bulk operation, log2. */
const BULK_SHIFT = 3;
/** Units per element of a table operation, log2. */
const ELEMENT_SHIFT = 5;
/** Memory accesses may miss every cache and the TLB; atomic ones also wait for the store buffer. */
const ACCESS_WEIGHT = 3, ATOMIC_WEIGHT = 32;
const CALL_WEIGHT = 16, DIV_WEIGHT = 8, NOTIFY_WEIGHT = 200, THROW_WEIGHT = 2000;
/** More than there ever is (prog-fuel.wat's $MAX): polls. A memory.grow takes V8 a millisecond. */
const ALL = 1 << 21;
/**
 * V8 compiles a function in this thread when it is first called, for about
 * COMPILE bytes' time besides its own. Those whose first call does not poll
 * must not be more than this together (about 20 ms), nor one of them larger
 * than LARGE.
 */
const MAX_UNPAID_CODE = 1500000, COMPILE = 400, LARGE = 2048;

// Limits. What is beyond them runs in a worker (wasi-exec.ts).
/** Bytes of one function: V8 compiles it when it is first called, in this thread. */
const MAX_FUNCTION = 1 << 19;
/** ... and its body as it becomes, which small loops make several times as large. */
const MAX_REWRITTEN = 3 << 18;
/** About what is added for a loop without calls, in bytes. */
const LOOP_CODE = 48;
/** The same: V8's baseline compiler copies its whole state (locals and operands) wherever paths part or meet. */
const MAX_STATE = 1 << 21;
/** Elements of all tables together, and of all segments: V8 copies or makes them in one go, some within its heap. */
const MAX_ELEMENTS = 1 << 18;
/** Bytes of each section but the code, the data and custom ones: instantiation evaluates them in this thread. */
const MAX_HEAD = 1 << 21;
const MAX_IMPORTS = 1000, MAX_EXPORTS = 10000, MAX_MEMORIES = 8, MAX_TABLES = 1000, MAX_SECTIONS = 1000;
/** Bytes of one constant expression. */
const MAX_EXPRESSION = 1 << 16;
/** Locals of a function, its parameters among them; engines take no more. */
const MAX_LOCALS = 50000;
/** Helpers for memory.fill, .copy and .init: one for each memory, pair of memories and segment there is in the code. Programs need two. */
const MAX_BULK = 1000;
/** Values of an exception, which is an object of V8's heap. */
const MAX_TAG_VALUES = 8;

/** The rewriter lets others run after so many bytes, and copies as many in one go. */
const STEP = 1 << 16, PART = 1 << 20;

const I32 = 0x7f, VOID = 0x40;
/** The constant 0 of each number type. */
const ZERO: Record<number, number[]> = { 0x7f: [0x41, 0], 0x7e: [0x42, 0], 0x7d: [0x43, 0, 0, 0, 0], 0x7c: [0x44, 0, 0, 0, 0, 0, 0, 0, 0], 0x7b: [0xfd, 0x0c, ...Array<number>(16).fill(0)] };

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
	/** An instruction with one number. */
	op(code: number, v: number): void {
		this.room(6);
		this.b[this.n++] = code;
		this.u32(v);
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

/** Much output, in buffers of about PART: a single one would be copied in one go each time it grows. */
class Parts {
	out = new Out(4096);
	full: Out[] = [];
	/** The buffer for what comes next, all of which goes there. */
	next(): Out {
		if (this.out.n >= PART) {
			this.full.push(this.out);
			this.out = new Out(PART + (PART >> 2));
		}
		return this.out;
	}
	all(): Out[] {
		return [...this.full, this.out];
	}
	size(): number {
		return this.all().reduce((n, o) => n + o.n, 0);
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
	/** Pay the value from $fuel, and look at what is left; also after a loop's header, for a turn. */
	Pay: 0,
	/** The same without a look. */
	Take: 1,
	/** The same two from the counter. */
	PayInner: 2,
	TakeInner: 3,
	/** Before a nest of loops without calls: the counter is what is in $fuel. */
	Enter: 4,
	/** Instead of the header of a loop in it: that, twice (the top of this file); the value is what a turn pays. */
	Inner: 5,
	/** The end of the loop that was put around it. */
	EndInner: 6,
	/** Control leaves the nest, or goes on to a loop in it that takes the value again: $fuel is what is left in the counter, less the value. */
	Leave: 7,
	/** Instead of a br_if out of the nest that takes no values along (it is in an `if` of its own then): Leave if it is taken. The next edit has the new label. */
	LeaveIf: 8,
	/** Instead of a label: the value, as loops were put between. */
	Label: 9,
	/** Before an instruction that takes long: pay the value from $fuel, by a call. */
	Spend: 10,
	/** Before a table instruction whose operand on top is a length. */
	Elements: 11,
	/** Instead of a memory.fill, .copy or .init; the value is the helper's index. */
	Bulk: 12,
	/** Leave before a branch that may not be taken: the counter is less the value, too, as nothing else pays it then. */
	MayLeave: 13,
} as const;

/** What the scan of a body finds. The arrays are reused. */
class Scan {
	at = new Int32Array(256);
	end = new Int32Array(256);
	kind = new Uint8Array(256);
	value = new Int32Array(256);
	edits = 0;
	/** Of each loop that has the counter: the locals that a turn takes over from the one before (at most MAX_SAVED); and the block of Blocks it is, while it is open. */
	uses: (Set<number> | undefined)[] = [];
	blocks: number[] = [];
	/** The one of these that each is in, or -1. */
	outer: number[] = [];
	/** Edits that are a branch. */
	branches = 0;
	/** All instructions' weight, without what callees leave. */
	weight = 0;

	add(at: number, end: number, kind: number, value: number): number {
		if (this.edits === this.at.length) {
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
}
const more = <T extends Int32Array | Uint8Array>(a: T): T => {
	const b = new (a.constructor as new (n: number) => T)(a.length * 2);
	b.set(a);
	return b;
};

/** The open blocks of a scan. */
class Blocks {
	/** A loop's edit, or -1. */
	loop = new Int32Array(64);
	/** `run` of the branches to its end; of an if, of its else. */
	label = new Int32Array(64);
	other = new Int32Array(64);
	/** `run` where something in it may throw; -1: nothing does. */
	thrown = new Int32Array(64);
	/** Whether each turn of a loop pays by its calls, whether there are any, and the loop's place in `calling`. */
	pays = new Uint8Array(64);
	turns = new Uint8Array(64);
	order = new Int32Array(64);
	/** What is unpaid at a loop's start, at most, if it does not pay there. */
	head = new Int32Array(64);
	/** The same of what ran since something looked at the fuel. */
	labelSince = new Int32Array(64);
	otherSince = new Int32Array(64);
	/** Something in it calls. */
	calls = new Uint8Array(64);
	/** How many loops were put around it and the blocks that it is in. */
	added = new Int32Array(64);
	/** Rewriter.written's length where it starts; and the least on the ways to its end, and since those. */
	written = new Int32Array(64);
	writtenAtEnd = new Int32Array(64);
	/** Operands below it, and how many it leaves. */
	height = new Int32Array(64);
	results = new Int32Array(64);
	/** How many a branch to it takes along: a loop's parameters, the results of others. */
	takes = new Int32Array(64);
	/** A try_table's handlers: indexes of blocks. */
	handlers: (number[] | undefined)[] = [];
	grow(): void {
		this.loop = more(this.loop);
		this.label = more(this.label);
		this.other = more(this.other);
		this.thrown = more(this.thrown);
		this.labelSince = more(this.labelSince);
		this.otherSince = more(this.otherSince);
		this.calls = more(this.calls);
		this.added = more(this.added);
		this.written = more(this.written);
		this.writtenAtEnd = more(this.writtenAtEnd);
		this.pays = more(this.pays);
		this.turns = more(this.turns);
		this.head = more(this.head);
		this.order = more(this.order);
		this.height = more(this.height);
		this.results = more(this.results);
		this.takes = more(this.takes);
	}
}

interface MemoryType {
	shared: boolean;
}
interface TableType {
	/** Where its limits and what follows them are; what is before is its type. */
	at: number;
	limits: number;
	rest: number;
	end: number;
	initial: number;
	maximum: number;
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
/** What needs a struct or array type is not here: those types are refused, as nothing bounds the engine's heap or how long it collects. */
const GC = table([0x14, 0x17, Imm.HeapType], [0x1a, 0x1e, Imm.None]); // 0x18, 0x19 (br_on_cast*): in scan()

/** How many operands an instruction leaves less than it takes, by opcode; one more is -1. For #state, which must not be too low. */
const POPS = new Int8Array(256);
const pops = (n: number, ...ranges: [from: number, to: number][]): void => ranges.forEach(([from, to]) => POPS.fill(n, from, to + 1));
pops(-1, [0x20, 0x20], [0x23, 0x23], [0x3f, 0x3f], [0x41, 0x44], [0xd0, 0xd0], [0xd2, 0xd2]);
pops(1, [0x1a, 0x1a], [0x21, 0x21], [0x24, 0x24], [0x0d, 0x0e], [0x04, 0x04], [0x46, 0x4f], [0x51, 0x66], [0x6a, 0x78], [0x7c, 0x8a], [0x92, 0x98], [0xa0, 0xa6], [0xd3, 0xd3]);
pops(2, [0x1b, 0x1c], [0x36, 0x3e], [0x26, 0x26]);
const SIMD_POPS = new Int8Array(0x200);
SIMD_POPS[0x0b] = SIMD_POPS[0x52] = 2;
SIMD_POPS[0x0c] = -1;
for (const [from, to] of [[0x0d, 0x0e], [0x17, 0x17], [0x1a, 0x1a], [0x1c, 0x1c], [0x1e, 0x1e], [0x20, 0x20], [0x22, 0x4c], [0x4e, 0x51], [0x54, 0x57], [0x65, 0x66], [0x6b, 0x73], [0x76, 0x79],
	[0x7b, 0x7b], [0x82, 0x82], [0x85, 0x86], [0x8b, 0x93], [0x95, 0x99], [0x9b, 0x9f], [0xab, 0xae], [0xb1, 0xb1], [0xb5, 0xba], [0xbc, 0xbf], [0xcb, 0xce], [0xd1, 0xd1], [0xd5, 0xdf],
	[0xe4, 0xeb], [0xf0, 0xf7]] as const) SIMD_POPS.fill(1, from, to + 1);
SIMD_POPS.fill(2, 0x58, 0x5c);

class Rewriter {
	b: Uint8Array;
	/** The code as it becomes, and where the function goes that is rewritten; in the end where all goes. */
	code = new Parts();
	out = this.code.out;
	s = new Scan();
	/** How many parameters each type has, and results. */
	params: number[] = [];
	/** Where those of a type are. */
	paramsAt: number[] = [];
	results: number[] = [];
	memories: MemoryType[] = [];
	tables = 0;
	/** The module's own, imported ones not among them. */
	ownTables: TableType[] = [];
	/** Elements of the segments so far. */
	elements = 0;
	globals = 0;
	/** Imported functions, and each function's type. */
	imported = 0;
	types: number[] = [];
	/** Functions whose address is taken: 1. */
	taken = new Uint8Array(0);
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
	#table(): TableType {
		const at = this.#p;
		let type = this.#u8();
		if (type === 0x63 || type === 0x64) type = this.b[this.#p]!;
		this.#p = at;
		this.#valueType();
		if (type === 0x69 || type === 0x74) refuse("a table of exceptions", at); // they would fill the engine's heap
		const limits = this.#p, flags = this.b[limits]!;
		this.#limits("table");
		if (flags > 1) refuse("a shared table", limits);
		const rest = this.#p;
		if (++this.tables > MAX_TABLES) refuse("too many tables", at);
		const initial = this.#number(limits + 1);
		return { at, limits, rest, end: rest, initial, maximum: flags ? this.#number(this.skip(limits + 1)) : 0xffffffff };
	}
	#memory(): void {
		this.memories.push({ shared: !!(this.#limits("memory") & 2) });
		if (this.memories.length > MAX_MEMORIES) refuse("too many memories", this.#p);
	}

	/** Where run() yielded last. */
	#paused = 0;
	/** Is it time to yield, at `p`? */
	#due(p: number): boolean {
		if (p >= this.#paused && p - this.#paused < STEP) return false;
		this.#paused = p;
		return true;
	}
	/** So many entries as the number says that comes first: `one` reads each, and returns how many more there are than that. */
	*#entries(one: () => number | void): Generator<void, void> {
		for (let n = this.#u32(); n > 0; n--) {
			n += one() ?? 0;
			if (this.#due(this.#p)) yield;
		}
	}
	/** A constant expression. */
	#expression(limit: number): void {
		this.#p = this.scan(this.#p, Math.min(limit, this.#p + MAX_EXPRESSION));
	}

	#type(): number | void {
		let form = this.#u8();
		if (form === 0x4e) return this.#u32(); // a group of so many
		if (form === 0x50 || form === 0x4f) {
			for (let n = this.#u32(); n; n--) this.#u32();
			form = this.#u8();
		}
		if (form !== 0x60) refuse(form === 0x5f || form === 0x5e ? "a struct or array type" : `an unknown type 0x${form.toString(16)}`, this.#p - 1);
		for (const counts of [this.params, this.results]) {
			const n = this.#u32();
			if (counts === this.params) this.paramsAt.push(this.#p);
			for (let i = 0; i < n; i++) this.#valueType();
			counts.push(n);
		}
	}

	#import(): void {
		for (let i = 0; i < 2; i++) {
			const len = this.#u32();
			this.#p += len;
		}
		const kind = this.#u8();
		if (kind === 0) {
			this.types.push(this.#u32());
			this.imported++;
		} else if (kind === 1) this.#table();
		else if (kind === 2) this.#memory();
		else if (kind === 3) {
			this.#valueType();
			this.#u8();
			this.globals++;
		} else if (kind === 4) this.#tag();
		else refuse(`an unknown import kind ${kind}`, this.#p - 1);
	}

	/** A table of the module's own, perhaps with what its elements are at first. */
	#ownTable(limit: number): void {
		const init = this.b[this.#p] === 0x40, from = this.#p;
		if (init) this.#p += 2;
		const t = this.#table();
		if (init) {
			this.#expression(limit);
			t.end = this.#p;
		}
		t.at = from;
		this.ownTables.push(t);
	}

	#tag(): void {
		this.#u8();
		if ((this.params[this.#u32()] ?? 0) > MAX_TAG_VALUES) refuse("an exception of many values", this.#p);
	}

	/** Element segments: the functions in them, and how many elements. */
	*#segments(limit: number): Generator<void, void> {
		for (let n = this.#u32(); n; n--) {
			const flags = this.#u32();
			if (flags > 7) refuse(`unknown element flags ${flags}`, this.#p);
			if (!(flags & 1)) {
				if (flags & 2) this.#u32();
				this.#expression(limit);
			}
			if (flags & 3) {
				if (flags & 4) this.#valueType();
				else this.#u8();
			}
			if ((this.elements += this.#number(this.#p)) > MAX_ELEMENTS) refuse("too many table elements", this.#p);
			yield* this.#entries(flags & 4 ? () => this.#expression(limit) : () => { this.taken[this.#u32()] = 1; });
			if (this.#due(this.#p)) yield;
		}
	}

	#global(limit: number): void {
		const at = this.#p, type = this.b[at] === 0x63 || this.b[at] === 0x64 ? this.b[at + 1] : this.b[at];
		if (type === 0x69 || type === 0x74) refuse("a global that holds an exception", at);
		this.#valueType();
		this.#u8();
		this.globals++;
		this.#expression(limit);
	}

	#export(): void {
		const len = this.#u32(), at = this.#p;
		this.#p += len;
		const kind = this.#u8(), index = this.#u32();
		if (kind === 0 && len === 6 && String.fromCharCode(...this.b.subarray(at, at + 6)) === "_start") this.entry = index;
	}

	/** Of each loop of the code, in order: its calls pay for each turn if they can (1; the first scan's guess); and how many the current scan has met. */
	calling = new Uint8Array(1024);
	met = 0;
	/** Functions that poll the first time they are entered. */
	fresh = new Uint8Array(0);
	/** What the function scanned may leave unpaid when it ends. */
	leaves = REST;
	/** The loop of the nest that the scan is in, of Scan.uses; -1: none. */
	nest = -1;
	/** The locals surely written so far in this turn of the nest, in order, and where in that each was last. */
	written: number[] = [];
	writtenAt = new Int32Array(MAX_LOCALS);

	#write(x: number): void {
		this.writtenAt[x] = this.written.push(x) - 1;
	}
	/** Which loops of the nest take local `x`, which is read, over from the turn before? A few more or less only cost time. */
	#read(x: number): void {
		const { k, s, written } = this, at = this.writtenAt[x] ?? 0, since = written[at] === x ? at : -1;
		for (let i = this.nest, n = 0; i >= 0 && n < MAX_NEST; i = s.outer[i]!, n++) {
			const uses = s.uses[i] ??= new Set();
			if (since >= k.written[s.blocks[i]!]! || uses.size === MAX_SAVED || uses.has(x)) return;
			uses.add(x);
		}
	}

	/** The label at `p` of a branch over `n` blocks counts the loops added between them, too. */
	#label(p: number, n: number, depth: number): void {
		const moved = this.#crossed(n, depth);
		if (moved) this.s.add(p, this.skip(p), Edit.Label, n + moved);
	}
	#crossed(n: number, depth: number): number {
		const { added } = this.k, d = depth - 1;
		return n > d ? 0 : added[d]! - added[d - n]!;
	}

	/** The blocks of the current scan. */
	k = new Blocks();
	/** The most operands and locals times where V8 keeps its state, of the current scan. */
	#state = 0;

	/**
	 * Of a branch over `n` blocks that owes `run`: what it must pay before,
	 * or PAY_ALL: everything, and look.
	 */
	#branch(n: number, depth: number, run: number, since: number): number {
		const d = depth - 1 - n, k = this.k;
		if (d <= 0) return run > this.leaves ? PAY_ALL : 0; // < 0: the engine's to refuse
		const loop = k.loop[d]!;
		if (loop < 0) {
			if (run > k.label[d]!) k.label[d] = run;
			if (since > k.labelSince[d]!) k.labelSince[d] = since;
			if (this.written.length < k.writtenAtEnd[d]!) k.writtenAtEnd[d] = this.written.length;
			return 0;
		}
		k.turns[d] = 1;
		if (!this.rest && run > k.head[d]!) k.pays[d] = 0;
		if (loop === FREE) return run > k.head[d]! ? PAY_ALL : 0;
		if (Math.min(run, TURN) > this.s.value[loop]!) this.s.value[loop] = Math.min(run, TURN);
		return Math.max(run - TURN, 0);
	}

	/**
	 * An expression from `p` to where its last `end` ends, which is returned;
	 * what must be edited is in `s`. `run` is what is unpaid at its start.
	 */
	scan(p: number, limit: number, run = 0): number {
		const b = this.b, s = this.s, k = this.k, locals = this.locals, known = this.rest;
		let depth = 1, prev = 0, prevAt = 0, total = run, height = 0;
		/** The most that has run since something looked at the fuel. */
		let since = run;
		/** The block that is the outermost loop of the nest that has the counter; 0: none. */
		let inner = 0;
		this.nest = -1;
		k.loop[0] = k.label[0] = k.thrown[0] = -1;
		k.height[0] = k.calls[0] = k.added[0] = 0;
		k.takes[0] = this.returns;
		s.edits = s.branches = 0;
		s.uses = [];
		s.outer = [];
		s.blocks = [];
		this.indirect = false;
		this.#state = 0;
		/** Has `run` paid, and a look taken, before the instruction at `at`. */
		const pay = (at: number): void => {
			s.branches++;
			s.add(at, at, inner ? Edit.PayInner : Edit.Pay, run);
			run = since = 0;
		};
		/** Before a branch in the nest, or where there is none: what #branch() said. */
		const before = (at: number, most: number): void => {
			if (!most) return;
			if (most === PAY_ALL) return pay(at);
			s.add(at, at, inner ? Edit.TakeInner : Edit.Take, most);
			run -= most;
		};
		const leave = (at: number): void => {
			if (inner) {
				s.add(at, at, Edit.Leave, run);
				run = 0;
			} else if (run > this.leaves) pay(at);
		};
		/** The branch at `at`, of any kind but br_table, over `label` blocks, as `immediate` says. */
		const branch = (at: number, immediate: number, label: number): void => {
			const d = depth - 1 - label, op = b[at];
			if (!inner || d >= inner) before(at, this.#branch(label, depth, run, since));
			else {
				this.#branch(label, depth, 0, since);
				if (op === 0x0d && !k.takes[d]) {
					// Only the way out saves the counter.
					s.add(at, this.skip(immediate), Edit.LeaveIf, run);
					s.add(at, at, Edit.Label, label + 1 + this.#crossed(label, depth));
					return;
				}
				s.add(at, at, op === 0x0c ? Edit.Leave : Edit.MayLeave, run);
				run = 0;
			}
			this.#label(immediate, label, depth);
		};
		const from = p;
		while (p < limit) {
			const at = p, op = b[p++]!;
			if (since > MOST) pay(at);
			let weight = 1;
			height -= POPS[op]!;
			if (height < k.height[depth - 1]!) height = k.height[depth - 1]!;
			switch (op) {
				case 0x02: case 0x03: case 0x04: case 0x06: case 0x1f: { // block, loop, if, try, try_table
					const t = b[p]!;
					let results = 1, params = 0;
					if (t === 0x63 || t === 0x64) p = this.#heapType(p + 1);
					// A single byte that is negative is a type, else it is the first of an index.
					else if ((t & 0xc0) === 0x40) {
						if (t === VOID) results = 0;
						else if (!valueType(t)) refuse(`an unknown block type 0x${t.toString(16)}`, p);
						p++;
					} else {
						const type = this.#number(p);
						results = this.results[type] ?? 0;
						params = this.params[type] ?? 0;
						p = this.skip(p);
					}
					if (depth === k.loop.length) k.grow();
					k.loop[depth] = k.label[depth] = k.thrown[depth] = -1;
					k.labelSince[depth] = k.calls[depth] = 0;
					k.added[depth] = k.added[depth - 1]!;
					k.written[depth] = this.written.length;
					k.writtenAtEnd[depth] = op === 0x04 ? this.written.length : 0x7fffffff;
					k.pays[depth] = 1;
					k.turns[depth] = 0;
					k.height[depth] = height;
					k.results[depth] = results;
					k.takes[depth] = op === 0x03 ? params : results;
					if (op === 0x03) {
						this.#state += locals + height;
						run++;
						total++;
						weight = 0;
						if (this.met === this.calling.length) this.calling = more(this.calling);
						k.order[depth] = this.met++;
						const kind = known ? this.calling[k.order[depth]!]! : 0;
						// Without a call the counter is cheaper, and what it shares with the loops around it.
						if (!(kind & TURNS) || kind === (TURNS | CALLS | TURNS_PAY)) {
							k.loop[depth] = FREE;
							k.head[depth] = run = Math.max(run, GIFT);
						} else {
							if (run > TURN) pay(at);
							s.branches++;
							if (!(kind & CALLS) && limit - from <= HUGE) {
								s.branches++;
								if (!inner) {
									inner = depth;
									this.written.length = k.written[depth] = 0;
									s.add(at, at, Edit.Enter, 0);
								}
								s.outer.push(this.nest);
								s.blocks.push(depth);
								this.nest = s.uses.push(undefined) - 1;
								k.added[depth]!++;
								k.loop[depth] = s.add(at, p, Edit.Inner, Math.max(run, 1));
							} else k.loop[depth] = s.add(p, p, Edit.Pay, Math.max(run, 1));
							run = since = 0;
						}
					} else if (op === 0x04) {
						this.#state += locals + height;
						k.other[depth] = run + 1;
						k.otherSince[depth] = since + 1;
					} else if (op === 0x1f) {
						let n = this.#number(p);
						p = this.skip(p);
						const handlers: number[] = [];
						for (; n > 0 && p < limit; n--) {
							const kind = b[p++]!;
							if (kind > 3) refuse(`an unknown catch kind ${kind}`, p - 1);
							if (kind < 2) p = this.skip(p);
							const label = this.#number(p);
							handlers.push(depth - 1 - label);
							this.#label(p, label, depth);
							p = this.skip(p);
						}
						k.handlers[depth] = handlers;
					}
					if (op === 0x06 || op === 0x1f) this.throws = true;
					depth++;
					break;
				}
				case 0x05: { // else
					const d = depth - 1;
					if (run > k.label[d]!) k.label[d] = run;
					if (since > k.labelSince[d]!) k.labelSince[d] = since;
					if (inner) this.written.length = k.written[d]!;
					run = k.other[d]!;
					since = k.otherSince[d]!;
					k.other[d] = k.otherSince[d] = 0;
					height = k.height[d]!;
					break;
				}
				case 0x07: case 0x19: { // catch, catch_all
					const d = depth - 1;
					if (run > k.label[d]!) k.label[d] = run;
					if (since > k.labelSince[d]!) k.labelSince[d] = since;
					run = Math.max(k.thrown[d]!, 0);
					since += run;
					// The exception's values.
					height = k.height[d]! + (op === 0x07 ? MAX_TAG_VALUES : 0);
					if (op === 0x07) p = this.skip(p);
					break;
				}
				case 0x0b: case 0x18: { // end, delegate
					if (op === 0x18) {
						this.#label(p, this.#number(p), depth - 1); // counted from around the try
						p = this.skip(p);
					}
					if (depth === 1) {
						leave(at);
						s.weight = total + weight;
						if (this.#state > MAX_STATE) refuse("a function with too many locals or operands for its branches", at);
						return p;
					}
					if (inner) {
						// An if's branches each have their own.
						const least = Math.min(k.writtenAtEnd[depth - 1]!, this.written.length);
						this.written.length = least;
						if (depth > 1 && least < k.writtenAtEnd[depth - 2]!) k.writtenAtEnd[depth - 2] = least;
					}
					const d = --depth, thrown = k.thrown[d]!, handlers = k.handlers[d];
					if (k.loop[d]! >= 0) {
						if (!known) this.calling[k.order[d]!] = (k.pays[d] ? TURNS_PAY : 0) | (k.calls[d] ? CALLS : 0) | (k.turns[d] ? TURNS : 0);
						else if (inner === d) {
							leave(at);
							inner = 0;
						}
						if (k.added[d]! > k.added[d - 1]!) {
							s.add(p, p, Edit.EndInner, 0);
							this.nest = s.outer[this.nest]!;
						}
					} else { // an if without an else, too; the others left 0 there
						run = Math.max(run, k.label[d]!, k.other[d]!);
						since = Math.max(since, k.labelSince[d]!, k.otherSince[d]!);
					}
					if (k.calls[d]) k.calls[d - 1] = 1;
					k.other[d] = k.otherSince[d] = 0;
					if (thrown > k.thrown[d - 1]!) k.thrown[d - 1] = thrown;
					if (handlers) {
						k.handlers[d] = undefined;
						for (const h of handlers) {
							if (h < 0 || thrown < 0) continue;
							const loop = k.loop[h]!;
							// No code runs before this branch back: the loop's start pays for it.
							k.turns[h] = 1;
							if (loop === FREE) k.pays[h] = 0;
							else if (loop >= 0) s.value[loop] = Math.max(s.value[loop]!, thrown);
							else {
								if (thrown > k.label[h]!) k.label[h] = thrown;
								if (thrown > k.labelSince[h]!) k.labelSince[h] = thrown;
							}
						}
					}
					height = k.height[d]! + k.results[d]!;
					break;
				}
				case 0x00: // unreachable
					run = since = 0;
					height = k.height[depth - 1]!;
					break;
				case 0x0f: // return
					leave(at);
					run = since = 0;
					height = k.height[depth - 1]!;
					break;
				// nop, drop, select
				case 0x01: case 0x1a: case 0x1b:
				case 0xd1: case 0xd3: case 0xd4: // ref.is_null, ref.eq, ref.as_non_null
					break;
				case 0x08: case 0x09: case 0x0a: // throw, rethrow, throw_ref
					if (op !== 0x0a) p = this.skip(p);
					this.throws = true;
					k.calls[depth - 1] = 1;
					s.add(at, at, Edit.Spend, run + THROW_WEIGHT);
					run = since = 0;
					if (k.thrown[depth - 1]! < 0) k.thrown[depth - 1] = 0;
					height = k.height[depth - 1]!;
					break;
				case 0x0c: case 0x0d: case 0xd5: case 0xd6: { // br, br_if, br_on_null, br_on_non_null
					const label = this.#number(p), immediate = p;
					p = this.skip(p);
					this.#state += locals + height;
					run++;
					since++;
					total++;
					weight = 0;
					branch(at, immediate, label);
					if (op === 0x0c) {
						run = since = 0;
						height = k.height[depth - 1]!;
					}
					break;
				}
				case 0x0e: { // br_table
					let n = this.#number(p), most = 0;
					p = this.skip(p);
					this.#state += (locals + height) * Math.min(n + 1, depth);
					run++;
					since++;
					total++;
					const first = p, labels = n;
					let leaves = false;
					for (; n >= 0 && p < limit; n--) {
						const label = b[p]! < 128 ? b[p]! : this.#number(p), end = this.skip(p);
						if (inner && depth - 1 - label < inner) {
							this.#branch(label, depth, 0, since);
							leaves = true;
						} else most = Math.max(most, this.#branch(label, depth, run, since));
						p = end;
					}
					if (leaves) s.add(at, at, Edit.Leave, run);
					before(at, most);
					if (inner) for (let i = labels, q = first; i >= 0 && q < limit; i--, q = this.skip(q)) this.#label(q, this.#number(q), depth);
					run = since = weight = 0;
					height = k.height[depth - 1]!;
					break;
				}
				case 0x20: case 0x21: case 0x22: // local.get, .set, .tee
					if (inner) {
						const x = this.#number(p);
						if (op === 0x20) this.#read(x);
						else this.#write(x);
					}
					p = this.skip(p);
					break;
				case 0x23: case 0x24: // global.get, .set
				case 0x3f: // memory.size
				case 0x41: case 0x42: // i32.const, i64.const
					while (b[p++]! & 128);
					break;
				case 0x25: case 0x26: // table.get, table.set
					p = this.skip(p);
					weight = 1 + ACCESS_WEIGHT;
					break;
				case 0xd2: // ref.func
					this.taken[this.#number(p)] = 1;
					p = this.skip(p);
					weight = CALL_WEIGHT;
					break;
				case 0xd0: // ref.null
					p = this.#heapType(p);
					break;
				case 0x40: // memory.grow
					p = this.skip(p);
					k.calls[depth - 1] = 1;
					s.add(at, at, Edit.Spend, ALL);
					break;
				case 0x10: case 0x12: // call, return_call
				case 0x11: case 0x13: // call_indirect, return_call_indirect
				case 0x14: case 0x15: { // call_ref, return_call_ref
					const x = this.#number(p), direct = op === 0x10 || op === 0x12, f = direct ? x - this.imported : -1;
					const type = direct ? this.types[x] ?? -1 : x;
					p = this.skip(p);
					if (op === 0x11 || op === 0x13) p = this.skip(p);
					if (!direct) this.indirect = true;
					const params = this.params[type] ?? 0, results = this.results[type] ?? 0;
					height += results - params;
					weight = CALL_WEIGHT + ((params + results) >> 1);
					k.calls[depth - 1] = 1;
					if (op !== 0x12 && op !== 0x13 && op !== 0x15 && run > REST) pay(at);
					let chain = run + weight;
					if (f >= 0) {
						if (known) {
							chain += this.chain[f] ?? 0;
							run += known[f] ?? 0;
							// It has paid that much for this function, too.
							since = this.pays[f] ? 0 : since + (known[f] ?? 0);
							if (this.pays[f] && !this.throws) run = Math.max(run - GIFT, -weight);
						} else {
							this.#callee(f);
							run = Math.max(run - GIFT, -weight); // if it is such a one
						}
					} else if (!direct) {
						run += LEAVE;
						since += LEAVE;
					}
					if (chain > k.thrown[depth - 1]!) k.thrown[depth - 1] = chain;
					if (op === 0x12 || op === 0x13 || op === 0x15) {
						// This function's end: what the callee leaves is paid before.
						run += weight;
						leave(at);
						total += weight;
						run = since = weight = 0;
						height = k.height[depth - 1]!;
					}
					break;
				}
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
					const sub = this.#number(p);
					p = this.skip(p);
					if (op === 0xfb && (sub === 0x18 || sub === 0x19)) { // br_on_cast, br_on_cast_fail: flags, label, two heap types
						const label = this.#number(++p);
						if (b[p - 1]! > 3) refuse(`unknown cast flags ${b[p - 1]}`, p - 1);
						this.#state += locals + height;
						run += CALL_WEIGHT;
						since += CALL_WEIGHT;
						total += CALL_WEIGHT;
						weight = 0;
						branch(at, p, label);
						p = this.#heapType(this.#heapType(this.skip(p)));
						break;
					}
					p = this.#prefixed(at, p, op, sub, prev === 0x41 ? this.#smallConst(prevAt + 1) : -1);
					weight += this.extra;
					height -= this.popped;
					if (this.long) k.calls[depth - 1] = 1;
					break;
				}
				default:
					if (op >= 0x28 && op <= 0x3e) { // loads and stores
						weight += ACCESS_WEIGHT;
						if (b[p]! > 4) p = this.#memarg(p);
						else {
							p++;
							while (b[p++]! & 128);
						}
					} else if (op >= 0x45 && op <= 0xc4) { // arithmetic
						// i32 and i64 div and rem, f32 and f64 div and sqrt
						if ((op >= 0x6d && op <= 0x70) || (op >= 0x7f && op <= 0x82) || op === 0x91 || op === 0x95 || op === 0x9f || op === 0xa3) weight += DIV_WEIGHT;
					} else refuse(`an unknown instruction 0x${op.toString(16)}`, at);
			}
			run += weight;
			since += weight;
			total += weight;
			prev = op;
			prevAt = at;
		}
		return refuse("code without an end", p);
	}

	/** Functions called directly, those of each function after the other's; known before `rest` is. */
	callees = new Int32Array(1024);
	calleeCount = 0;
	#callee(f: number): void {
		if (this.calleeCount === this.callees.length) this.callees = more(this.callees);
		this.callees[this.calleeCount++] = f;
	}
	/** What a call of each function leaves unpaid when it returns, and at most while it, or what it calls, runs. */
	rest: Int32Array | undefined;
	chain = new Int32Array(0);
	/** What each function pays when it is entered. */
	pays = new Int32Array(0);
	/** How many functions are `fresh`, and how many of them were met. */
	payers = 0;
	paid = 0;
	/** Exceptions are thrown or caught. */
	throws = false;
	/** The current scan has met an indirect call. */
	indirect = false;

	/** Which functions pay, and what the others leave, from a first scan of all. */
	*#weigh(code: { body: number; end: number; count: number }): Generator<void, void> {
		this.met = 0;
		const n = code.count, first = new Int32Array(n + 1), weight = new Float64Array(n), loops = new Uint8Array(n);
		const rest = new Int32Array(n), price = new Int32Array(n), chain = new Int32Array(n), pays = new Int32Array(n), cut = new Uint8Array(n), indirect = new Uint8Array(n), taken = this.taken.subarray(this.imported);
		const size = new Uint32Array(n), sizes = new Uint32Array(LARGE + 1), fresh = new Uint8Array(n);
		let p = code.body;
		for (let i = 0; i < n; i++) {
			const [at, limit] = this.#locals(p, i), met = this.met;
			if (this.scan(at, limit, this.prelude) !== limit) refuse("instructions after a function's end", limit);
			p = limit;
			weight[i] = this.s.weight;
			loops[i] = this.met > met ? 1 : 0;
			indirect[i] = this.indirect ? 1 : 0;
			size[i] = limit - at + (this.met - met) * LOOP_CODE;
			if (size[i]! <= LARGE) sizes[size[i]!]!++;
			first[i + 1] = this.calleeCount;
			if (this.#due(p)) yield;
		}
		if (p !== code.end) refuse("the code section is malformed", p);
		// The smallest go without paying for their compilation: they are what is called most.
		let most = 0;
		for (let unpaid = 0; most <= LARGE && (unpaid += sizes[most]! * (most + COMPILE)) <= MAX_UNPAID_CODE;) most++;
		for (let i = 0; i < n; i++) if (size[i]! >= most) fresh[i] = 1;
		// Depth first, callees before callers. 1: being looked at, 2: known.
		const state = new Uint8Array(n), stack = new Int32Array(n), next = new Int32Array(n);
		let steps = 0;
		for (let root = 0; root < n; root++) {
			if (state[root]) continue;
			let top = 0;
			stack[0] = root;
			state[root] = 1;
			next[root] = first[root]!;
			while (top >= 0) {
				if (!(++steps & 0xffff)) yield;
				const f = stack[top]!;
				if (next[f]! < first[f + 1]!) {
					const g = this.callees[next[f]!++]!;
					if (g >= n) continue; // the engine's to refuse
					if (state[g] === 1) cut[g] = 1; // it calls itself, perhaps through others
					else if (!state[g]) {
						state[g] = 1;
						next[g] = first[g]!;
						stack[++top] = g;
					}
					continue;
				}
				top--;
				state[f] = 2;
				let sum = weight[f]!, deepest = 0;
				for (let i = first[f]!; i < first[f + 1]!; i++) {
					const g = this.callees[i]!;
					if (indirect[g]) indirect[f] = 1;
					if (g >= n || cut[g]) continue;
					sum += rest[g]!;
					if (chain[g]! > deepest) deepest = chain[g]!;
				}
				// Others than small functions pay before they end, but for LEAVE; so do those whose callers do not know them.
				rest[f] = sum > REST || loops[f] || taken[f] ? Math.min(sum, LEAVE) : sum;
				price[f] = Math.min(sum, REST);
				chain[f] = Math.min(sum, REST) + deepest;
				if (chain[f]! > UNPAID || (taken[f] && indirect[f])) cut[f] = 1;
			}

		}
		for (let f = 0; f < n; f++) if (fresh[f]) this.payers++;
		for (let f = 0; f < n; f++) if (cut[f]) {
			pays[f] = this.throws ? chain[f]! : Math.max(price[f]!, chain[f]! >> 2, CALL_WEIGHT) + 2 * GIFT;
			rest[f] = chain[f] = 0;
		}
		this.rest = rest;
		this.chain = chain;
		this.pays = pays;
		this.fresh = fresh;
		this.met = 0;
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
		// Alignments are at most 4 (v128); 0x40 says that a memory's index follows. Another bit could announce more.
		if (flags >= 0x40 && flags <= 0x44) p = this.skip(p);
		else if (flags > 4) refuse(`unknown memory argument flags 0x${flags.toString(16)}`, p);
		return this.skip(p);
	}

	/** What the last instruction with a prefix weighs, and how many operands it leaves less. */
	extra = 0;
	popped = 0;
	/** An edit calls something for it. */
	long = false;

	/** The end of an instruction with a prefix, whose immediates start at `p`. */
	#prefixed(at: number, p: number, prefix: number, sub: number, constLength: number): number {
		const s = this.s, unknown = (): never => refuse(`an unknown instruction 0x${prefix.toString(16)} 0x${sub.toString(16)}`, at);
		this.extra = this.popped = 0;
		this.long = prefix === 0xfc && sub > 0x07;
		if (prefix === 0xfd || prefix === 0xfb) {
			if (prefix === 0xfd) this.popped = SIMD_POPS[sub]!;
			else this.extra = CALL_WEIGHT;
			switch ((prefix === 0xfd ? SIMD : GC)[sub] ?? Imm.Unknown) {
				case Imm.None: return p;
				case Imm.HeapType: return this.#heapType(p);
				case Imm.Mem: this.extra = ACCESS_WEIGHT; return this.#memarg(p);
				case Imm.MemLane: this.extra = ACCESS_WEIGHT; return this.#memarg(p) + 1;
				case Imm.Lane: return p + 1;
				case Imm.Bytes16: return p + 16;
				default: return unknown();
			}
		}
		if (prefix === 0xfe) {
			this.extra = ATOMIC_WEIGHT;
			if (sub === 0x03) return p + 1; // atomic.fence
			if (sub > 0x4e || (sub > 0x03 && sub < 0x10)) unknown();
			const end = this.#memarg(p);
			// memory.atomic.wait*. In a memory of its own nothing could ever wake it; it would stop the kernel's thread.
			if ((sub === 1 || sub === 2) && this.memories.some((m) => m.shared)) refuse("a memory.atomic.wait in a module with a shared memory", at);
			if (!sub) this.extra = NOTIFY_WEIGHT; // memory.atomic.notify
			return end;
		}
		if (sub <= 0x07) return p; // saturating conversions
		if (sub > 0x11) unknown();
		this.extra = CALL_WEIGHT;
		const first = this.skip(p);
		if (sub === 0x10) { // table.size
			this.popped = -1;
			return first;
		}
		if (sub === 0x09 || sub === 0x0d) return first; // data.drop, elem.drop
		const end = sub === 0x0b || sub === 0x0f || sub === 0x11 ? first : this.skip(first);
		this.popped = sub === 0x0f ? 1 : 3;
		if (sub === 0x0f) s.add(at, at, Edit.Spend, ALL); // table.grow: copies all of it
		else if (sub > 0x0b) s.add(at, at, Edit.Elements, 0); // table.init, .copy, .fill
		else if (constLength >= 0) this.extra += constLength >> BULK_SHIFT;
		else {
			s.branches++;
			const operand = this.#number(p);
			const helper = sub === 0x0a ? this.#bulk(operand, this.#number(first), -1) : sub === 0x0b ? this.#bulk(operand, -1, -1) : this.#bulk(this.#number(first), -1, operand);
			s.add(at, end, Edit.Bulk, helper);
		}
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

	/** The helper that does memory.copy from memory `from` to `to`, or memory.init from segment `data`, or memory.fill of `to` (both: -1). */
	#bulk(to: number, from: number, data: number): number {
		const key = `${to},${from},${data}`;
		let i = this.bulk.get(key);
		if (i !== undefined) return i;
		if (this.helpers < 0) refuse("a memory instruction in a constant expression", this.#p);
		if (this.bulk.size === MAX_BULK) refuse("memory instructions for too many segments or memories", this.#p);
		// (d, s, n), s the byte for a fill; n becomes what is left.
		const D = 0, S = 1, N = 2, fill = from < 0 && data < 0;
		const call = fill ? [0xfc, 0x0b, ...uleb(to)] : data < 0 ? [0xfc, 0x0a, ...uleb(to), ...uleb(from)] : [0xfc, 0x08, ...uleb(data), ...uleb(to)];
		const get = (l: number): number[] => [0x20, l], piece = 1 << PIECE_SHIFT;
		const op = (off: number[]): number[] => [
			...get(D), ...off, 0x6a, ...get(S), ...(fill ? [] : [...off, 0x6a]), ...constant(piece), ...call,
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
			...(fill ? [] : [...get(S), ...constant(piece), 0x6a, 0x21, S])]);
		// A range that ends after the memory: the engine's to trap on, before anything is written.
		// (Of a segment only what is beyond 32 bits: its first piece, from the end, traps for the rest.)
		const past = (at: number, memory: number): number[] => [
			...get(at), 0xad, ...get(N), 0xad, 0x7c, ...(memory < 0 ? [0x42, 0x80, 0x80, 0x80, 0x80, 0x10] : [0x3f, ...uleb(memory), 0xad, 0x42, 16, 0x86]), 0x56];
		i = this.#helper(this.typeBase + 3, [0,
			...past(D, to), ...(fill ? [] : [...past(S, from), 0x72]), 0x45, 0x04, VOID,
			...(data >= 0 ? down : to === from ? [...get(D), ...get(S), 0x4b, 0x04, VOID, ...down, 0x05, ...up, 0x0b] : up), 0x0b,
			...get(D), ...get(S), ...get(N), 0x10, ...uleb(this.charge), ...call, 0x0b]);
		this.bulk.set(key, i);
		return i;
	}

	tick = 0;
	refill = 0;
	charge = 0;
	elementCharge = 0;
	spend = 0;
	main = 0;
	fuel = 0;

	/** The types, functions, global and table that are added. */
	#prepare(): void {
		this.typeBase = this.params.length;
		this.helpers = this.types.length;
		this.fuel = this.globals;
		const t = this.typeBase, g = uleb(this.fuel);
		// $fuel ran out: more of it; and the same returned.
		this.tick = this.#helper(t, [0, ...Array<number>(NOT_INLINED).fill(0x01), ...constant(0), 0x11, ...uleb(t + 1), ...uleb(this.tables), 0x24, ...g, 0x0b]);
		this.refill = this.#helper(t + 1, [0, 0x10, ...uleb(this.tick), 0x23, ...g, 0x0b]);
		const spend = (amount: number[]): number[] => [
			0x23, ...g, ...amount, 0x6b, 0x24, ...g, 0x23, ...g, ...constant(0), 0x48, 0x04, VOID, 0x10, ...uleb(this.tick), 0x0b];
		// A length: returns it.
		this.charge = this.#helper(t + 2, [0, ...spend([0x20, 0, ...constant(BULK_SHIFT), 0x76]), 0x20, 0, 0x0b]);
		// The same of elements; more than there can be traps, and may cost anything.
		this.elementCharge = this.#helper(t + 2, [0, ...spend([0x20, 0, ...constant(2 * MAX_ELEMENTS - 1), 0x71, ...constant(ELEMENT_SHIFT), 0x74]), 0x20, 0, 0x0b]);
		this.spend = this.#helper(t + 4, [0, ...spend([0x20, 0]), 0x0b]);
		if (this.command && this.entry < 0) throw new UnsupportedModule("it exports no _start (not a WASI command)");
		this.main = this.#helper(t, [0, ...(this.start < 0 ? [] : [0x10, ...uleb(this.start)]), ...(this.command ? [0x10, ...uleb(this.entry)] : []), 0x0b]);
	}

	/** Branch hints (metadata.code.branch_hint), and of how many functions. */
	hints = new Parts();
	hinted = 0;
	/** The `if` at this offset of the function is hardly ever taken. */
	#unlikely(offset: number): void {
		this.hints.out.u32(offset);
		this.hints.out.put(1, 0);
	}

	/** Of the body at `p`, its size included: where its code starts, and its end. Sets `locals`. */
	#locals(p: number, index: number): [code: number, end: number] {
		this.#p = p;
		const size = this.#u32(), end = this.#p + size;
		if (end > this.b.length) refuse("a function that ends after the module", p);
		this.groupsAt = this.#p;
		this.groups = this.#u32();
		this.declsAt = this.#p;
		const type = this.types[this.imported + index] ?? -1;
		this.type = type;
		this.typed = false;
		this.returns = this.results[type] ?? 0;
		this.locals = this.params[type] ?? -1;
		if (this.locals < 0) refuse("a function without a function's type", p);
		if (size > MAX_FUNCTION) refuse("a function that is too large", p);
		let slots = 0;
		for (let i = 0; i < this.groups; i++) {
			const n = this.#u32();
			if ((this.locals += n) > MAX_LOCALS) refuse("too many locals", this.#p);
			slots += this.b[this.#p] === 0x7b ? 2 * n : n;
			this.#valueType();
		}
		this.prelude = slots >> 2;
		return [this.#p, end];
	}
	groupsAt = 0;
	groups = 0;
	declsAt = 0;
	locals = 0;
	/** How many results it has. */
	returns = 0;
	type = 0;
	/** What it costs to clear the locals. */
	prelude = 0;

	/**
	 * What a function that pays does first, in the body that starts at `at`
	 * in the output. One that is `fresh` polls the first time, which a global
	 * of its own tells: V8 has just compiled it, in this thread, and a program
	 * could call thousands of them for next to no fuel (MAX_UNPAID_CODE).
	 */
	#payEntry(at: number, price: number, fresh: boolean): void {
		const { out } = this, l = uleb(this.locals), g = uleb(this.fuel);
		if (fresh) {
			const own = uleb(this.fuel + 1 + this.paid++);
			out.put(0x23, ...own);
			this.#unlikely(out.n - at);
			out.put(0x04, VOID, ...constant(0), 0x24, ...own, 0x10, ...uleb(this.tick), 0x0b);
		}
		if (!price) return;
		out.put(0x23, ...g, ...constant(price), 0x6b, 0x22, ...l, 0x24, ...g, 0x20, ...l, ...constant(0), 0x48);
		this.#unlikely(out.n - at);
		out.put(0x04, VOID, 0x10, ...uleb(this.tick), 0x0b);
	}

	/** Pay in the body that starts at `at` in the output, and look at what is left; from the counter, or from $fuel. */
	#payNow(at: number, price: number, counter: boolean): void {
		const l = uleb(this.locals), g = uleb(this.fuel);
		this.out.put(...(counter ? [0x20, ...l] : [0x23, ...g]), ...constant(price), 0x6b, 0x22, ...l, ...(counter ? [] : [0x24, ...g, 0x20, ...l]), ...constant(0), 0x48);
		this.#unlikely(this.out.n - at);
		this.out.put(0x04, VOID, ...(counter ? [0x10, ...uleb(this.refill), 0x21, ...l] : [0x10, ...uleb(this.tick)]), 0x0b);
	}

	/** Code that saves these locals in globals, and that loads them again. None once that has made the function twice as long. */
	#saved(uses: Set<number>): [save: number[], load: number[]] {
		const save: number[] = [], load: number[] = [], counts = new Map<number, number>();
		if (this.savable < 0) return [save, load];
		if (!this.typed) this.#typeLocals();
		for (const x of uses) {
			const type = this.localTypes[x]!, n = counts.get(type) ?? 0;
			if (!ZERO[type]) continue; // a reference
			counts.set(type, n + 1);
			let pool = this.spare.get(type);
			if (!pool) this.spare.set(type, pool = []);
			const g = pool[n] ??= this.fuel + 1 + this.payers + this.spares.push(type) - 1;
			save.push(0x20, ...uleb(x), 0x24, ...uleb(g));
			load.push(0x23, ...uleb(g), 0x21, ...uleb(x));
		}
		this.savable -= save.length + load.length;
		return [save, load];
	}
	savable = 0;
	/** Globals for #saved(): their types in order, and their indexes by type. */
	spares: number[] = [];
	spare = new Map<number, number[]>();

	/** The types of the locals of the function whose #locals() were read last, once #typeLocals() found them (`typed`). */
	localTypes = new Uint8Array(MAX_LOCALS);
	typed = false;
	#typeLocals(): void {
		const was = this.#p, params = this.params[this.type]!;
		this.#p = this.paramsAt[this.type]!;
		for (let i = 0; i < params; i++) {
			this.localTypes[i] = this.b[this.#p]!;
			this.#valueType();
		}
		this.#p = this.declsAt;
		for (let i = 0, n = params; i < this.groups; i++) {
			const from = n;
			n += this.#u32();
			this.localTypes.fill(this.b[this.#p]!, from, n);
			this.#valueType();
		}
		this.#p = was;
		this.typed = true;
	}

	/** One body, its size included, from `p`; returns its end. */
	#body(p: number, index: number): number {
		const { b, s } = this, out = this.out = this.code.next(), hints = this.hints.next();
		const [code, limit] = this.#locals(p, index), { locals } = this;
		this.leaves = this.pays[index] ? REST : this.rest![index]!;
		this.scan(code, limit, this.prelude);
		// The added locals: the counter of loops without calls, elsewhere a number for the moment; and a length.
		const pays = this.pays[index]!, length = uleb(locals + 1), l = uleb(locals), g = uleb(this.fuel);
		const first = (pays ? 1 : 0) + this.fresh[index]!;
		if (!first && !s.edits) {
			out.copy(b, p, limit);
			return limit;
		}
		const at = out.begin(), branches = s.branches + first;
		out.room(limit - p + s.edits * 16 + 64);
		out.u32(this.groups + 1);
		out.copy(b, this.declsAt, code);
		out.put(2, I32);
		if (branches) {
			hints.u32(this.imported + index);
			hints.u32(branches);
			this.hinted++;
		}
		if (first) this.#payEntry(at, pays, this.fresh[index] !== 0);
		let from = code, loop = 0;
		this.savable = limit - code;
		for (let i = 0; i < s.edits; i++) {
			const v = s.value[i]!, kind = s.kind[i]!;
			out.copy(b, from, s.at[i]!);
			from = s.end[i]!;
			out.room(48);
			if (kind === Edit.Pay || kind === Edit.PayInner) this.#payNow(at, v, kind === Edit.PayInner);
			else if (kind === Edit.Take) out.put(0x23, ...g, ...constant(v), 0x6b, 0x24, ...g);
			else if (kind === Edit.TakeInner) out.put(0x20, ...l, ...constant(v), 0x6b, 0x21, ...l);
			else if (kind === Edit.Leave || kind === Edit.MayLeave || kind === Edit.LeaveIf) {
				if (kind === Edit.LeaveIf) out.put(0x04, VOID);
				out.op(0x20, locals);
				out.put(0x41);
				out.s32(v);
				out.put(0x6b);
				if (kind === Edit.MayLeave) out.op(0x22, locals);
				out.op(0x24, this.fuel);
				if (kind === Edit.LeaveIf) {
					out.op(0x0c, s.value[++i]!);
					out.put(0x0b);
				}
			} else if (kind === Edit.Label) out.u32(v);
			else if (kind === Edit.Enter) out.put(0x23, ...g, 0x21, ...l);
			else if (kind === Edit.EndInner) out.put(0x0b);
			else if (kind === Edit.Inner) {
				const header = s.at[i]!;
				// What the loop around it needs, too, which has what the next one needs.
				const outer = s.uses[s.outer[loop]!];
				if (outer) for (const x of outer) if ((s.uses[loop] ??= new Set()).size < MAX_SAVED) s.uses[loop]!.add(x);
				const uses = s.uses[loop++], saved = uses && this.#saved(uses);
				out.copy(b, header, from);
				out.op(0x20, locals);
				out.put(0x41, 0, 0x48);
				this.#unlikely(out.n - at);
				out.put(0x04, VOID);
				if (saved) out.put(...saved[0]);
				out.op(0x10, this.refill);
				out.op(0x21, locals);
				if (saved) out.put(...saved[1]);
				out.put(0x0b);
				if (out.n - at > MAX_REWRITTEN) break; // before more of them take long
				out.copy(b, header, from);
				out.op(0x20, locals);
				out.put(0x41, 0, 0x48);
				this.#unlikely(out.n - at);
				out.put(0x0d, 1);
				out.op(0x20, locals);
				out.put(0x41);
				out.s32(v);
				out.put(0x6b);
				out.op(0x21, locals);
			} else if (kind === Edit.Bulk) {
				out.put(0x22, ...length, 0x20, ...length, ...constant(SMALL_BULK), 0x4b); // i32.gt_u
				this.#unlikely(out.n - at);
				out.put(0x04, ...sleb(this.typeBase + 3), 0x10, ...uleb(v), 0x05);
				out.copy(b, s.at[i]!, from);
				out.put(0x0b);
			} else if (kind === Edit.Elements) out.put(0x10, ...uleb(this.elementCharge));
			else out.put(...constant(v), 0x10, ...uleb(this.spend));
		}
		out.copy(b, from, limit);
		if (out.n - at > MAX_REWRITTEN) refuse("a function that becomes too large", p);
		out.end(at);
		return limit;
	}

	/** Yields now and then. */
	*run(): Generator<void, Uint8Array<ArrayBuffer>> {
		const { b } = this;
		const magic = [0, 97, 115, 109, 1, 0, 0, 0];
		if (b.length < 8 || magic.some((x, i) => b[i] !== x)) refuse("no WebAssembly 1 header", 0);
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
				if (id !== 10 && id !== 11 && size > MAX_HEAD) refuse(`section ${id} is too large`, p);
				s.count = this.#u32(); // the start section's function, too
				s.body = this.#p;
				this.#p = at;
				if ((id === 2 && s.count > MAX_IMPORTS) || (id === 7 && s.count > MAX_EXPORTS)) refuse("too many imports or exports", p);
				if (id === 1) yield* this.#entries(() => this.#type());
				else if (id === 2) yield* this.#entries(() => this.#import());
				else if (id === 3) yield* this.#entries(() => { this.types.push(this.#u32()); });
				else if (id === 4) yield* this.#entries(() => this.#ownTable(end));
				else if (id === 5) yield* this.#entries(() => this.#memory());
				else if (id === 6) yield* this.#entries(() => this.#global(end));
				else if (id === 7) yield* this.#entries(() => this.#export());
				else if (id === 8) this.start = s.count;
				else if (id === 9) yield* this.#segments(end);
				else if (id === 13) yield* this.#entries(() => this.#tag());
				else this.#p = end;
				if (id !== 8 && this.#p !== end) refuse(`section ${id} is malformed`, at);
				if (id === 2 || id === 3) this.taken = new Uint8Array(this.types.length);
			}
			if (sections.push(s) > MAX_SECTIONS) refuse("too many sections", p);
			p = end;
		}
		this.#prepare();

		// The helpers for bulk operations are not known before the code: the code first, on its own.
		const code = sections.find((s) => s.id === 10);
		if (!code) return refuse("no functions", b.length);
		if (code.count !== this.types.length - this.imported) refuse("not as many functions as bodies", code.at);
		yield* this.#weigh(code);
		let p = code.body;
		for (let i = 0; i < code.count; i++) {
			p = this.#body(p, i);
			if (this.#due(p)) yield;
		}
		const helpers = this.code.next();
		for (const h of this.bodies) {
			helpers.u32(h.body.length);
			helpers.put(...h.body);
		}

		const name = (s: string): number[] => [s.length, ...[...s].map((c) => c.charCodeAt(0))];
		/** What is added to a section: entries, and how many. */
		const added = new Map<number, [number, number[]]>([
			[1, [5, [0x60, 0, 0, 0x60, 0, 1, I32, 0x60, 1, I32, 1, I32, 0x60, 3, I32, I32, I32, 0, 0x60, 1, I32, 0]]],
			[3, [this.bodies.length, this.bodies.flatMap((h) => uleb(h.type))]],
			[4, [1, [0x70, 1, 1, 1]]],
			[6, [1 + this.payers + this.spares.length, [I32, 1, ...constant(0), 0x0b]]], // and #flags()
			[7, [2, [...name(ENTRY_EXPORT), 0, ...uleb(this.main), ...name(REFUEL_EXPORT), 1, ...uleb(this.tables)]]],
		]);
		const out = this.out = new Out(b.length + this.code.size() + this.hints.size() + this.payers * 5 + STEP);
		out.copy(b, 0, 8);
		for (const s of sections) {
			for (const [id, [n, entries]] of added) {
				if (!s.id || RANK[id]! > RANK[s.id]!) continue;
				const from = s.id === id ? s : undefined;
				added.delete(id);
				out.put(id);
				const at = out.begin();
				out.u32((from?.count ?? 0) + n);
				if (from && id === 4) this.#limited();
				else if (from) yield* this.#copied(b, from.body, from.end);
				out.put(...entries);
				if (id === 6) yield* this.#flags();
				out.end(at);
			}
			if (s.id === 10) {
				out.put(0);
				let at = out.begin();
				out.put(...name("metadata.code.branch_hint"));
				out.u32(this.hinted);
				for (const o of this.hints.all()) yield* this.#copied(o.b, 0, o.n);
				out.end(at);
				out.put(10);
				at = out.begin();
				out.u32(s.count + this.bodies.length);
				for (const o of this.code.all()) yield* this.#copied(o.b, 0, o.n);
				out.end(at);
			} else if (![1, 3, 4, 6, 7, 8].includes(s.id) && /* those are there now, and the start function is called by the entry */ !(s.id === 0 && this.#moved(s))) {
				out.put(s.id);
				out.u32(s.end - s.at);
				yield* this.#copied(b, s.at, s.end);
			}
		}
		return out.b.subarray(0, out.n);
	}

	*#copied(from: Uint8Array, at: number, end: number): Generator<void, void> {
		for (; at < end; at += PART) {
			this.out.copy(from, at, Math.min(at + PART, end));
			yield;
		}
	}
	/** The globals after $fuel. */
	*#flags(): Generator<void, void> {
		for (let i = 0; i < this.payers; i++) {
			this.out.put(I32, 1, 0x41, 1, 0x0b);
			if (!(i & 0xffff)) yield;
		}
		for (const type of this.spares) this.out.put(type, 1, ...ZERO[type]!, 0x0b);
	}

	/** The module's tables, none of which can grow so that all together have more than MAX_ELEMENTS. */
	#limited(): void {
		const { b, out, ownTables } = this, left = MAX_ELEMENTS - ownTables.reduce((n, t) => n + t.initial, 0);
		if (left < 0) refuse("tables that are too large", ownTables[0]!.at);
		for (const t of ownTables) {
			out.copy(b, t.at, t.limits);
			out.put(1, ...uleb(t.initial), ...uleb(Math.min(t.maximum, t.initial + Math.floor(left / ownTables.length))));
			out.copy(b, t.rest, t.end);
		}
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
 * The preemptible form of a valid module (compilePreemptible() has the
 * engine say whether it is). Throws UnsupportedModule. Without
 * `command` it need not be a program: ENTRY_EXPORT is its start function alone.
 */
export function makePreemptible(bytes: Uint8Array, command = true): Uint8Array<ArrayBuffer> {
	const run = new Rewriter(bytes, command).run();
	for (;;) {
		const r = run.next();
		if (r.done) return r.value;
	}
}

/**
 * Does compiling find an invalid function? JavaScriptCore (WebKit 27.2) looks
 * at a function's body only when it is first called. Here: one that sets a
 * local that it does not have.
 */
let validates: boolean | undefined;
function compilingValidates(): boolean {
	if (validates === undefined) {
		const invalid = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 65, 0, 33, 4, 11);
		try {
			new WebAssembly.Module(invalid);
			validates = false;
		} catch { validates = true; }
	}
	return validates;
}

/**
 * Compile a program, made preemptible. The guest runs in this thread: the
 * work here is done in steps of a few ms, with `pause` awaited in between.
 */
export async function compilePreemptible(bytes: Uint8Array<ArrayBuffer>, pause: () => Promise<void>, compile = (own: Uint8Array<ArrayBuffer>) => WebAssembly.compile(own)): Promise<WebAssembly.Module> {
	const valid = WebAssembly.compile(bytes); // off this thread, and hardly more than its validation: functions are compiled when they run
	let invalid = false;
	valid.catch(() => (invalid = true));
	const run = new Rewriter(bytes, true).run();
	for (let t = performance.now();;) {
		const r = run.next();
		if (r.done) {
			await valid;
			if (!compilingValidates() && !WebAssembly.validate(bytes)) throw new UnsupportedModule("not valid"); // in one go, in this thread
			return compile(r.value);
		}
		if (performance.now() - t > 4) {
			await pause();
			if (invalid) await valid; // throws: nothing more is done for it
			t = performance.now();
		}
	}
}
