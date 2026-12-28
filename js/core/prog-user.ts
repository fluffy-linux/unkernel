// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Toushun <toushun@hare.here>
// Files that a user brings (for prog.ts and progs.ts; the kernel knows which are the system's own:
// kw_prog_installed()). What our linker makes can run beside other programs: it looks at the clock in each
// loop and each circle of calls, where the kernel then has its turn, and it changes nothing but its
// process's memory. Of a user's file nobody knows that. So
//
// - it is made preemptible before it is compiled (prog-preempt.ts): whatever it does it pays for, from a
//   counter that its code cannot reach, and when that is used up, the kernel has its turn if the clock
//   says so (the shims' "refuel"). To check its looks would not do: the word that they look at lies in its
//   memory, where it can write as well. They stay: only there can it leave its stack, and only there does
//   a signal's handler run.
// - it is searched for whatever could outlive its process: a function that it puts into a table would be
//   there for the next process that gets its instances. If there is such a thing, they are not used
//   again; if not, they are as good as the system's.
//
// This takes about 40 ms for each MB, once for each file. It is done in small steps, and by the engine on
// other threads (it can need a second for each MB only to find a module valid that was made for that):
// meanwhile the kernel does other things, and asks again.

import { Rewriter } from "./prog-preempt.ts";

/** The table through which a program's looks call the kernel, as our linker exports it; and in a user's module, where prog-preempt.ts exports its own one under that name. */
export const POLLS = "kw_prog:refuel", USERS_POLLS = "Kw_prog:refuel";

/** ms. So long is one step, about. */
const STEP = 4;
/** Limits, for the sake of the time and the memory that it takes to look through a module, besides those of prog-preempt.ts: so many sections, functions, and bytes of each section before the code. (The kernel sends no file of more than 64 MB.) */
const SECTIONS = 1000, FUNCTIONS = 2 ** 18, HEAD = 2 ** 21;

/** What comes of a user's module. */
export interface Tamed {
	module: WebAssembly.Module;
	/** So many places it fills of the part of a table that the host gives it, when its instance is made. Infinity: or it can change something else that outlives its process. */
	reach: number;
}

/** Work that can be left at each `yield`; if that gives a module that the engine makes on other threads, it goes on when it is there, and gets it. */
export type Work<T> = Generator<Promise<WebAssembly.Module> | void, T, WebAssembly.Module>;

/** Such work, done a few ms at a time. */
export class Job<T> {
	#work: Work<T>;
	/** Undefined: it waits for that. */
	#next: (() => IteratorResult<Promise<WebAssembly.Module> | void, T>) | undefined = () => this.#work.next(undefined!);
	#done: { value: T } | undefined;
	#error: { e: unknown } | undefined;

	constructor(work: Work<T>) {
		this.#work = work;
	}

	/** Goes on with it: undefined if there is more to do, else what came of it; or the error that ended it is thrown, also to whoever asks later. */
	step(): T | undefined {
		if (this.#error) throw this.#error.e;
		try {
			for (const end = performance.now() + STEP; this.#next && !this.#done && performance.now() < end; ) {
				const r = this.#next();
				this.#next = () => this.#work.next(undefined!);
				if (r.done) this.#done = { value: r.value };
				else if (r.value) {
					this.#next = undefined;
					r.value.then((module) => { this.#next = () => this.#work.next(module); }, (e) => { this.#next = () => this.#work.throw(e); });
				}
			}
		} catch (e) {
			this.#error = { e };
			throw e;
		}
		return this.#done?.value;
	}
}

/** A number as WebAssembly writes it, and where it ends. */
export function leb(bytes: Uint8Array, at: number): [n: number, at: number] {
	let n = 0;
	for (let shift = 0, b = 128; b & 128; shift += 7) {
		b = bytes[at++]!;
		n += (b & 127) * 2 ** shift;
	}
	return [n, at];
}

/** A module's sections: which one it is, where it begins, where its content does, and where it ends. */
export function* sections(bytes: Uint8Array): Generator<[id: number, from: number, at: number, end: number]> {
	for (let from = 8, end; from < bytes.length; from = end) {
		const [size, at] = leb(bytes, from + 1);
		yield [bytes[from]!, from, at, (end = at + size)];
	}
}

/**
 * One with a start function (section 8) is no program: the engine calls that
 * while it makes an instance, which is in the middle of a call of the kernel's
 * to this host, and no program can sleep there.
 */
function starts(bytes: Uint8Array): void {
	let n = 0;
	for (const [id] of sections(bytes)) {
		if (id === 8) throw new Error("it has a start function");
		if (++n > SECTIONS) throw new Error("it has too many sections");
	}
}

/** A program's module. */
export function compile(bytes: Uint8Array): WebAssembly.Module {
	starts(bytes);
	return new WebAssembly.Module(bytes as BufferSource);
}

const TYPES = 1, IMPORTS = 2, FUNCS = 3, MEMORIES = 5, GLOBALS = 6, EXPORTS = 7, ELEMENTS = 9, DATA = 11;
const FUNCREF = 0x70, I32_CONST = 0x41, I64_CONST = 0x42, GLOBAL_GET = 0x23, END = 0x0b;

/**
 * Tamed.reach of a module, by all but its code; and where the name of its table for looks begins, if it
 * has one. `table` and `base` are the names of the table and of the place in it that the host gives it, as
 * imports from "env". The engine has found the module valid. This knows what our linker writes, and says
 * Infinity of anything else: it need not understand that.
 */
export function outlives(bytes: Uint8Array, table: string, base: string): { reach: number; polls: number } {
	/** How many tables and globals are imported so far; which of them those two are. */
	let tables = 0, globals = 0, ours = -1, from = -1, reach = 0, polls = 0;
	for (const [id, , start, end] of sections(bytes)) {
		if (id < TYPES || id > DATA) continue;
		if (id < 10 && end - start > HEAD) throw new Error(`its section ${id} is too large`);
		let p = start, odd = false;
		const other = () => {
			reach = Infinity;
			odd = true;
		};
		const byte = (): number => bytes[p++] ?? -1;
		const number = (): number => {
			let n: number;
			[n, p] = leb(bytes, p);
			return n;
		};
		/** Which one of these the name here is, or -1. */
		const name = (...of: string[]): number => {
			const length = number(), at = p;
			p += length;
			return of.findIndex((s) => s.length === length && [...s].every((c, i) => bytes[at + i] === c.charCodeAt(0)));
		};
		const limits = () => {
			const flags = byte();
			if (flags > 3) other();
			number();
			if (flags & 1) number();
		};
		/** An initial value: a constant (-1) or a global (its number). */
		const value = (): number => {
			const op = byte(), n = number();
			if ((op !== I32_CONST && op !== I64_CONST && op !== GLOBAL_GET) || byte() !== END) other();
			return op === GLOBAL_GET ? n : -1;
		};
		/** For each of the section's entries, until one is odd: where the next one begins is not known then. */
		const each = (f: () => void) => {
			for (let n = number(); n > 0 && p < end && !odd; n--) f();
		};
		if (id === IMPORTS) each(() => {
			const env = name("env") === 0, field = name(table, base), kind = byte();
			if (kind === 0) number();
			else if (kind === 1) {
				if (byte() !== FUNCREF) return other();
				limits();
				if (env && field === 0) ours = tables;
				tables++;
			} else if (kind === 2) limits();
			else if (kind === 3) {
				const type = byte();
				if (type < 0x7b) return other(); // (not a number: its type may be longer than a byte)
				byte();
				if (env && field === 1) from = globals;
				globals++;
			} else if (kind === 4) {
				byte();
				number();
			} else other();
		});
		// A memory of its own, a global that it can change, data that are copied when the instance is made: all that would be there, or not be there again, for the next process.
		else if (id === MEMORIES || id === DATA) each(other);
		else if (id === GLOBALS) each(() => {
			if (byte() < 0x7b || byte() !== 0) return other();
			value();
		});
		else if (id === EXPORTS) each(() => {
			const looks = name(POLLS) === 0, after = p, kind = byte(), index = number();
			if (kind !== 1 || !looks) return;
			polls = after - POLLS.length;
			if (index < tables) reach = Infinity; // the host writes to it
		});
		else if (id === FUNCS && number() > FUNCTIONS) throw new Error("it has too many functions");
		else if (id === ELEMENTS) each(() => {
			const flags = number();
			if (flags > 3) return other();
			if (!(flags & 1)) {
				const t = flags ? number() : 0, at = value();
				if (t >= tables) { /* one of its own */ }
				else if (t !== ours || at !== from || from < 0) return other();
				else reach = Math.max(reach, leb(bytes, flags ? p + 1 : p)[0]);
			}
			if (flags) byte();
			for (let n = number(); n > 0 && p < end; n--) number();
		});
	}
	return { reach, polls };
}

/** A user's module, as it can run here. `table` and `base`: see outlives(). */
export function* tame(bytes: Uint8Array, table: string, base: string): Work<Tamed> {
	starts(bytes);
	// As it is, first: prog-preempt.ts adds to what a module has, and only the engine can tell that it does not use that already.
	yield WebAssembly.compile(bytes as BufferSource);
	const { reach, polls } = outlives(bytes, table, base);
	if (polls) bytes[polls] = USERS_POLLS.charCodeAt(0);
	const rewriter = new Rewriter(bytes, false);
	const module = yield WebAssembly.compile(yield* rewriter.run());
	return { module, reach: rewriter.changes ? Infinity : reach };
}
