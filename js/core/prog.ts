// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The host's part of guest programs that are WebAssembly modules (the kernel's:
// arch/wasm/kernel/prog.c, whose top describes the whole, and binfmt_wasm.c).
//
// A process is a memory, a function table, two registers, and an instance of
// each of its files: the program, ld.so, libraries. The kernel asks for them
// one by one, and sends a file's module unless it is here from before. Between
// the process and the kernel stands the shim (prog-shim.wat), a small instance
// for each process: kernel and program call each other through it, and through
// prog-enter.wat. No function of this file is ever between them: JSPI cannot
// suspend a stack with a JavaScript frame on it.
//
// An instance has no state of its own. So a fork is a copy of the memory and
// the same instances once more, and all threads of a process use the same ones.
// And so the shell of a process that has ended, its memory, table and
// instances, serves the next one: to clear the memory takes a fifth of the time
// that new memory takes, and if the next one has the same files in the same
// places, as each start of a program has, its instances are there already.
// But not if a user's own code ran there that could have put anything into the
// tables: then the shell keeps only its memory (`spoilt`; prog-user.ts).
//
// A file has two modules. The second is its last section, "resume": code that
// builds a stack again from the frames that the program left in its memory
// (prog.c, "At rest"). The engine sees it only when a process needs it.
//
// A trap in the program unwinds the task's stack down to the kernel's entry
// (ret_from_fork, a promising export), whose promise then rejects:
// trapped() tells the program's end from a trap in the kernel.

import { Clock, collectNow } from "./prog-clock.ts";
import { REFUEL_EXPORT } from "./prog-preempt.ts";
import { progEnterWasm, progPagesWasm, progShimWasm } from "./prog-shim.ts";
import { compile, Job, leb, POLLS, sections, tame, type Tamed, USERS_POLLS, type Work } from "./prog-user.ts";

const ENOEXEC = -8, EAGAIN = -11, ENOMEM = -12, EBUSY = -16;
export const SIGILL = 4, SIGABRT = 6, SIGBUS = 7, SIGFPE = 8, SIGSEGV = 11;
const PAGE = 65536;
/** sizeof(struct kw_prog_file), binfmt_wasm.c. */
const FILE = 48;
/** The modules of so many files are kept; of those that users bring, who may make a new one every minute, no more than so many bytes. */
const FILES = 1024, USERS_BYTES = 2 ** 27;
/** What prog-enter.wat's table has for each process: these of its shim's functions. */
const ENTRIES = ["run", "call", "copy_from", "copy_to", "clear"];
/** So many shells wait for a new process, */
const SPARE = 32;
/** whose memories have so many bytes together, */
const SPARE_BYTES = 2 ** 30;
/** and none is larger than that. */
const LARGE = SPARE_BYTES / 4;
/** A memory grows by a quarter at least, and by so many pages: V8 tells every instance of the process each time. */
const STEP = 64;

/** The signal for a trap, by the engines' words for it: Linux's for the same mistake on other machines. Else SIGILL: `unreachable`. */
export const SIGNALS: [RegExp, number][] = [
	[/call stack|recursion/i, SIGSEGV],
	[/null function|indirect call|call_indirect/i, SIGSEGV], // a call through NULL
	[/zero|overflow|unrepresentable|conversion|trunc/i, SIGFPE],
	[/out of bounds/i, SIGSEGV],
	[/unaligned/i, SIGBUS],
];

/** A file's modules, compiled once for all processes. */
interface File {
	module: WebAssembly.Module;
	/** What the second module is made of, and that when it was needed first. */
	second: Uint8Array;
	resume?: Tamed;
	/** A user has brought it (prog-user.ts). Then of its module: Tamed.reach. */
	user: boolean;
	reach: number;
	/** The file's. */
	bytes: number;
	/** What makes the second module. */
	job?: Job<Tamed>;
}

/** One of a process's files. */
interface Part {
	file: File;
	/** Where its data are in the memory, and its functions in the table. */
	memory: bigint;
	table: number;
	functions: number;
	/** Its places in the table of the second modules, by which a frame says whose it is. */
	base: number;
	places: number;
	/** What its second module may import: what it had itself, and what it exports. */
	imports: Record<string, unknown>;
	exports: WebAssembly.Exports;
	/** The second module's instance is made. */
	ready?: boolean;
}

interface Pages {
	wipe(from: number, to: number): void;
	copy(from: number, to: number): void;
}

/** What a process's code is made of, and can change. */
interface Code {
	table: WebAssembly.Table;
	/** The second modules'. */
	resumes: WebAssembly.Table;
	/** What all its files import. */
	common: Record<string, unknown>;
	shim: WebAssembly.Exports;
	parts: Part[];
}

interface Shell extends Code {
	memory: WebAssembly.Memory;
	/** What clears the memory, and copies it from that of the parent that it was made for (prog-pages.wat). */
	cleaner: Pages;
	parent?: WebAssembly.Memory;
	/** The first so many parts are the process's that has it now. The others are from the last one, for the case that this one wants the same. */
	used: number;
	/** What code that a user brought may have left in the tables is not for the next process. */
	spoilt: boolean;
	/** The memory's size as the kernel knows it. */
	pages: number;
	/**
	 * A program can write to all that the memory has, also behind that end. So
	 * what earlier ones could reach, `old` pages, is not zero for certain: from
	 * page `clean` on nobody has looked. That is done when a process gets it.
	 */
	clean: number;
	old: number;
}

export interface ProgHostOptions {
	memory: () => WebAssembly.Memory;
	/** KernelConfig.programsMiB and programMiB. */
	programsMiB?: number;
	programMiB?: number;
	log: (s: string) => void;
}

export const own = (base64: string): WebAssembly.Module => new WebAssembly.Module(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
export const words = (e: unknown): string => String((e as Error)?.message ?? e);
export const constant = (value: "i32" | "i64", v: number | bigint) => new WebAssembly.Global({ value }, v as never);
export const variable = (value: "i32" | "i64") => new WebAssembly.Global({ value, mutable: true }, (value === "i64" ? 0n : 0) as never);
/** More frames than the engine's stack can have. */
export const FRAMES = 65536;

/** How many places a file has in the second modules' table, which begin at `base` there: a frame names each by 16 bits. */
export function places(exports: WebAssembly.Exports, base: number): number {
	const n = (exports["resume.places"] as WebAssembly.Global).value as number;
	if (!(n >= 0 && base + n <= 65536)) throw new Error("it has too many functions that can leave their stack");
	return n;
}

/** `table` has `n` places or more from now on, of 2^21 at most. (Each time that it grows V8 copies it for every instance: so it doubles.) */
export function room(table: WebAssembly.Table, n: number): void {
	const has = table.length, most = 2 ** 21;
	if (n > most) throw new Error("its files have too many functions");
	if (n > has) table.grow(Math.min(Math.max(n, 2 * has), most) - has);
}

/** Which of a process's files has this place in the second modules' table. (They are in the order of their places there. A program can have thousands of files, and write frames as it likes: so nobody looks at all of them for each.) */
export function owner<P extends { base: number; places: number }>(parts: P[], place: number): P | undefined {
	let from = 0;
	for (let to = parts.length; to - from > 1; ) {
		const at = (from + to) >> 1;
		if (parts[at]!.base <= place) from = at;
		else to = at;
	}
	const p = parts[from]!;
	return place >= p.base && place < p.base + p.places ? p : undefined;
}

/**
 * What a program can import: these, and nothing else of JavaScript's. From an
 * object with a prototype it could import "constructor", and from that again:
 * that is the function that makes a function of a text, in this host.
 */
export const only = (imports: Record<string, unknown>): WebAssembly.Imports => Object.assign(Object.create(null), imports);

/** The most pages that one program's memory can have. (Not all 65536: so every size in bytes is a number of 32 bits.) */
export const most = (programMiB = 4096): number => Math.min(programMiB * 16, 65535);

/** The two modules in `pieces`. */
function* load(pieces: Uint8Array[], user: boolean): Work<File> {
	const bytes = new Uint8Array(pieces.reduce((n, piece) => n + piece.length, 0));
	let at = 0;
	for (const piece of pieces) {
		bytes.set(piece, at);
		at += piece.length;
	}
	pieces.length = 0; // (what follows may take long, and needs as much again)
	for (const [id, from, at, end] of sections(bytes)) {
		if (id !== 0 || end !== bytes.length) continue;
		const [length, name] = leb(bytes, at), second = name + length;
		if (new TextDecoder().decode(bytes.subarray(name, second)) !== "resume") continue;
		const first = bytes.subarray(0, from);
		return { ...(user ? yield* tame(first, "__indirect_function_table", "__table_base32") : { module: compile(first), reach: 0 }), user, second: bytes.slice(second), bytes: bytes.length };
	}
	throw new Error("it has no section \"resume\" at its end: it cannot leave its stack");
}

/** What the looks and the fuel of a new instance call: the shim's functions. Returns what its second module may have of it: not the fuel's table, where it could put a function of its own. */
export function wire(exports: WebAssembly.Exports, user: boolean, shim: WebAssembly.Exports): WebAssembly.Exports {
	const polls = exports[user ? USERS_POLLS : POLLS];
	// (A user's program may have no looks.)
	if (!user || polls instanceof WebAssembly.Table) (polls as WebAssembly.Table).set(0, shim.poll);
	if (!user) return exports;
	const { [REFUEL_EXPORT]: fuel, ...others } = exports;
	(fuel as WebAssembly.Table).set(0, shim.refuel);
	return only(others) as unknown as WebAssembly.Exports;
}

export class ProgHost {
	#opts: ProgHostOptions;
	#kernel: Record<string, unknown> = {};
	#fault: (() => Promise<unknown>) | undefined;
	/** By the kernel's number for each. */
	#shells = new Map<number, Shell>();
	/** Those that wait for a process, the last used at the end. */
	#spare = new Set<number>();
	/** Files that the kernel has in hand: what tells each, if anything does, whether a user has brought it, and its module or what there is of it. */
	#files = new Map<number, { key: string; user: boolean; file?: File; pieces: Uint8Array[]; job?: Job<File> }>();
	/** By what tells the file, the last used at the end. The engine keeps the machine code that it made of a module as long as that. */
	#modules = new Map<string, File>();
	/** So many bytes of them are users'. */
	#users = 0;
	/**
	 * What was given up since the last collect(), in bytes: the engine has it
	 * still, for all we know. A browser's tab may have so much memory, touched or
	 * not (Chrome: RLIMIT_DATA, 8 GiB on a PC with 16), and when the engine itself
	 * gets none any more, for code or a stack, that is the tab's end. So this
	 * counts, too, besides what the shells have (programsMiB). But collect() has
	 * to stay rare: it stops everything for 100 ms and more, and V8 then also
	 * throws away the code of its first compiler, so that every function is
	 * compiled once more.
	 */
	#garbage = 0;
	/** So many shells were given up. */
	#dropped = 0;
	/** So often it is worth to ask again for memory: some was given up, and other threads have not let go of it yet. */
	#hope = 0;
	/** The last trap, or why a file cannot run: in words, and the signal that says so. */
	#why = "";
	/** Where the C stack ended then. */
	#sp = 0n;
	#signal = SIGILL;
	#most: number;
	/** What programs need, made for the first one (#begin). */
	#clock: Clock | undefined;
	#shim!: WebAssembly.Module;
	#pages!: WebAssembly.Module;
	#enter = new WebAssembly.Instance(own(progEnterWasm)).exports;
	/** Whose code runs (prog-shim.wat). */
	#running = variable("i32");
	/** An exception crosses files only if they have the same tag for it; it never leaves its process. */
	#tags = {
		__cpp_exception: new WebAssembly.Tag({ parameters: ["i64"] }),
		__c_longjmp: new WebAssembly.Tag({ parameters: ["i64"] }),
	};

	constructor(opts: ProgHostOptions) {
		this.#opts = opts;
		this.#most = most(opts.programMiB);
	}

	/** Bind to the kernel's instance, before it starts. */
	attach(exports: WebAssembly.Exports): void {
		if (!exports.kw_prog_fault) return; // it knows no such programs
		const { kw_prog_syscall, kw_prog_poll, kw_prog_yield, kw_prog_registers } = exports;
		this.#kernel = { kw_prog_syscall, kw_prog_poll, kw_prog_yield, registers: constant("i32", Number((kw_prog_registers as WebAssembly.Global).value)), running: this.#running };
		this.#fault = WebAssembly.promising(exports.kw_prog_fault as () => unknown) as () => Promise<unknown>;
	}

	/** The kernel has nothing to do, or has again: for the clock. */
	idle(): void {
		this.#clock?.idle();
	}
	awake(): void {
		this.#clock?.awake();
	}
	/** The kernel has ended; `leave`: and this thread is next, with the clock's (KernelConfig.endsThread). */
	stop(leave?: boolean): void {
		if (!leave) this.#clock?.stop();
	}

	imports(): Record<string, unknown> {
		const { table, ...enter } = this.#enter;
		/** `f`'s answer to the kernel, or the error's number. */
		const answer = <T extends number | bigint>(f: () => T, number: (n: number) => T): T => {
			try {
				return f();
			} catch (e) {
				this.#why = words(e);
				return number(e instanceof Refused ? e.errno : e instanceof RangeError ? ENOMEM : ENOEXEC); // a RangeError: no memory to be had
			}
		};
		return {
			...enter,
			wasm_prog_file: (at: bigint, user: number): number => {
				// (`user` is in the key: made of the same bytes, that is another module.)
				const key = at ? [user, ...this.#bytes(at, FILE)].join() : "", file = this.#modules.get(key), n = free(this.#files);
				if (file) this.#keep(key, file);
				this.#files.set(n, { key, user: user !== 0, file, pieces: [] });
				return file ? n : -n;
			},
			wasm_prog_send: (n: number, at: bigint, len: bigint): void => {
				this.#files.get(n)!.pieces.push(this.#bytes(at, Number(len)).slice());
			},
			wasm_prog_sent: (n: number): number => answer(() => this.#sent(n), Number),
			wasm_prog_close: (n: number): void => {
				this.#files.delete(n);
			},
			wasm_prog_new: (pages: bigint, n: number): number => answer(() => this.#new(Number(pages), this.#files.get(n)!.file!), Number),
			wasm_prog_instance: (id: number, n: number, memory: bigint, table: bigint, functions: bigint): bigint =>
				answer(() => BigInt(this.#instance(this.#shells.get(id)!, this.#files.get(n)!.file!, memory, Number(table), Number(functions))), BigInt),
			wasm_prog_fork: (id: number, from: bigint): number => answer(() => this.#fork(this.#shells.get(id)!, Number(from)), Number),
			wasm_prog_grow: (id: number, pages: bigint): number => answer(() => this.#grow(this.#shells.get(id)!, Number(pages)), Number),
			wasm_prog_resume: (id: number, sp: bigint): number => answer(() => this.#resume(this.#shells.get(id)!, Number(sp)), () => 0),
			wasm_prog_free: (id: number): void => this.#free(id),
			wasm_prog_why: (at: bigint, size: number): number => {
				const room = this.#bytes(at, size);
				room[new TextEncoder().encodeInto(this.#why, room.subarray(0, size - 1)).written] = 0;
				return this.#signal;
			},
			wasm_prog_sp: (): bigint => this.#sp,
			wasm_prog_most: (): bigint => BigInt(this.#most),
		};
	}

	#bytes(at: bigint, len: number): Uint8Array {
		return new Uint8Array(this.#opts.memory().buffer, Number(at), len);
	}

	#entry(id: number, i: number, value: unknown): void {
		const table = this.#enter.table as WebAssembly.Table, at = id * ENTRIES.length + i;
		if (at >= table.length) table.grow(at + 1 - table.length);
		table.set(at, value);
	}

	/** `file` was used last. */
	#keep(key: string, file: File): void {
		if (!this.#modules.delete(key) && file.user) this.#users += file.bytes;
		this.#modules.set(key, file);
		// (The oldest go first.)
		if (this.#modules.size > FILES || this.#users > USERS_BYTES) for (const [key, { user, bytes }] of this.#modules) {
			if (this.#modules.size <= FILES && this.#users <= USERS_BYTES) break;
			if (this.#modules.size <= FILES && !user) continue;
			this.#modules.delete(key);
			if (user) this.#users -= bytes;
		}
	}

	/** File `n`, which the kernel has in hand, was sent: it is compiled. */
	#sent(n: number): number {
		const f = this.#files.get(n)!;
		f.job ??= new Job(load(f.pieces, f.user));
		f.pieces = [];
		f.file = f.job.step();
		if (!f.file) throw new Refused("it is being read", EBUSY);
		f.job = undefined;
		if (f.key) this.#keep(f.key, f.file);
		return 0;
	}

	/** So large are these shells' memories, in pages. (A program can make its one grow itself.) */
	#size(...ids: number[]): number {
		return ids.reduce((n, id) => n + this.#shells.get(id)!.memory.buffer.byteLength / PAGE, 0);
	}

	/**
	 * The number of a shell for a new process: of the spare ones the last that
	 * `fits`, whose instances the process can have; or the smallest whose
	 * memory is large enough, but not much too large; or a new one. `begin`
	 * puts the process into it; if that fails, it is a spare one again.
	 */
	#shell(pages: number, fits: (s: Shell) => boolean, begin: (s: Shell) => void): number {
		const spare = [...this.#spare].reverse(), large = (id: number) => this.#size(id) >= pages && this.#size(id) <= 4 * pages;
		const id = spare.find((id) => fits(this.#shells.get(id)!)) ?? spare.filter(large).sort((a, b) => this.#size(a) - this.#size(b))[0] ?? this.#make(pages), s = this.#shells.get(id)!;
		this.#spare.delete(id);
		s.used = 0;
		try {
			begin(s);
		} catch (e) {
			s.spoilt = true; // (nobody knows how far it came)
			this.#free(id);
			throw e;
		}
		return id;
	}

	/** Nobody has shell `id` any more. */
	#free(id: number): void {
		const s = this.#shells.get(id)!;
		s.clean = s.pages;
		s.old = this.#size(id);
		if (s.old * PAGE > LARGE) return this.#drop(id);
		if (s.spoilt) Object.assign(s, this.#code(id, s.memory), { spoilt: false });
		this.#spare.add(id);
		while (this.#spare.size > SPARE || this.#size(...this.#spare) * PAGE > SPARE_BYTES) this.#drop(this.#spare.values().next().value!);
	}

	/** `get` takes so many bytes more; or an error. Before anybody has to do without, what was given up is collected, and then spare shells go; that takes a moment. */
	#take<T>(bytes: number, get: () => T): T {
		const limit = (this.#opts.programsMiB ?? 4096) * 2 ** 20;
		const once = () => {
			if (this.#size(...this.#shells.keys()) * PAGE + this.#garbage + bytes > limit) throw new RangeError("the programs' memory is used up");
			const got = get();
			this.#hope = 0;
			return got;
		};
		try {
			return once();
		} catch (e) {
			// (The oldest first, until there is enough.)
			if (!this.#garbage) for (const id of this.#spare) if (this.#garbage < bytes) this.#drop(id);
			if (this.#garbage) {
				this.#collect();
				this.#hope = 10;
			} else if (!this.#hope--) {
				this.#hope = 0;
				throw e;
			}
			throw new Refused("some memory is being freed", EBUSY);
		}
	}

	#make(pages: number): number {
		const memory = this.#take(pages * PAGE, () => {
			try {
				return new WebAssembly.Memory({ initial: pages, maximum: this.#most, shared: true });
			} catch (e) {
				// The engine has no addresses for another memory, however small: in Chrome there can be some 120. Nobody has to die for that.
				throw new Refused(words(e), EAGAIN);
			}
		});
		const id = free(this.#shells);
		this.#shells.set(id, { memory, ...this.#code(id, memory), cleaner: this.#cleaner(memory, memory), used: 0, spoilt: false, pages: 0, clean: 0, old: 0 });
		this.#clock!.set(id, memory);
		return id;
	}

	/** Without instances yet. */
	#code(id: number, memory: WebAssembly.Memory): Code {
		const table = new WebAssembly.Table({ element: "anyfunc", initial: 1 }), resumes = new WebAssembly.Table({ element: "anyfunc", initial: 0 });
		const sp = variable("i64"), tp = variable("i64"), leaving = variable("i32"), frame = variable("i32");
		const shim = new WebAssembly.Instance(this.#shim, {
			kernel: { memory: this.#opts.memory(), ...this.#kernel },
			program: { memory, functions: table, resumes, sp, tp, leaving, frame, self: constant("i32", id) },
			clock: { memory: this.#clock!.memory },
		} as WebAssembly.Imports).exports;
		const common = { memory, __indirect_function_table: table, __stack_pointer: sp, __thread_pointer: tp, __leaving: leaving, __frame: frame, __resume_table: resumes, ...this.#tags };
		ENTRIES.forEach((name, i) => this.#entry(id, i, shim[name]));
		return { table, resumes, common, shim, parts: [] };
	}

	#cleaner(to: WebAssembly.Memory, from: WebAssembly.Memory): Pages {
		return new WebAssembly.Instance(this.#pages, { to: { memory: to }, from: { memory: from } }).exports as unknown as Pages;
	}

	#drop(id: number): void {
		const { memory } = this.#shells.get(id)!;
		this.#garbage += memory.buffer.byteLength;
		for (const s of this.#shells.values()) {
			if (s.parent !== memory) continue;
			s.parent = undefined;
			s.cleaner = this.#cleaner(s.memory, s.memory);
		}
		ENTRIES.forEach((_, i) => this.#entry(id, i, null));
		this.#clock!.set(id);
		this.#spare.delete(id);
		this.#shells.delete(id);
		if (++this.#dropped % 16 === 0) this.#clock!.forget(); // (that costs this thread nothing)
	}

	#collect(): void {
		this.#garbage = 0;
		collectNow();
		this.#clock!.forget();
	}

	/**
	 * For the first program. Most machines never have one; and a page that isn't
	 * isolated from others has no memory that threads share, which all this
	 * needs. Until the clock runs, the kernel is told to ask again in a moment.
	 */
	#begin(): void {
		if (!this.#clock) {
			if (typeof SharedArrayBuffer === "undefined") throw new Error("this page is not isolated from others, so it has no memory that threads share");
			this.#clock = new Clock(this.#opts.log);
			this.#shim = own(progShimWasm);
			this.#pages = own(progPagesWasm);
		}
		const { runs } = this.#clock;
		if (runs instanceof Error) throw runs;
		if (!runs) throw new Refused("the clock starts", EBUSY);
	}

	/** A new process with a memory of zeros, whose first file will be `file`; returns its number. */
	#new(pages: number, file: File): number {
		this.#begin();
		return this.#shell(pages, (s) => s.parts[0]?.file === file, (s) => {
			s.cleaner.wipe(0, s.pages * PAGE);
			this.#grow(s, pages);
		});
	}

	#grow(s: Shell, pages: number): number {
		const has = s.memory.buffer.byteLength / PAGE, needs = pages - has;
		if (needs > 0) {
			const more = Math.min(Math.max(needs, has >> 2, STEP), this.#most - has), grow = (n: number) => this.#take(n * PAGE, () => s.memory.grow(n));
			try {
				grow(more);
			} catch (e) {
				if (more === needs) throw e;
				grow(needs);
			}
		}
		if (pages > s.clean) {
			if (s.clean < s.old) s.cleaner.wipe(s.clean * PAGE, Math.min(pages, s.old) * PAGE);
			s.clean = pages;
		}
		s.pages = pages;
		(s.shim.end as WebAssembly.Global).value = BigInt(pages) * BigInt(PAGE);
		return 0;
	}

	/** An instance of `file` for the process in `s`. All that this changes is its part of the table; returns where that begins. */
	#instance(s: Shell, file: File, memory: bigint, table: number, functions: number): number {
		const last = s.parts[s.used - 1], old = s.parts[s.used];
		if (table < 0) table = last ? last.table + last.functions : 1;
		if (old?.file === file && old.memory === memory && old.table === table && old.functions === functions) {
			s.used++;
			return table;
		}
		if (old) {
			// What the last process had from here on goes.
			const { table: at, functions: n } = s.parts.at(-1)!;
			s.parts.length = s.used;
			for (let i = table; i < at + n; i++) s.table.set(i, null);
		}
		const base = last ? last.base + last.places : 0;
		room(s.table, table + functions);
		const imports = only({ ...s.common, __memory_base: constant("i64", memory), __table_base: constant("i64", BigInt(table)), __table_base32: constant("i32", table), __resume_base: constant("i32", base) });
		const was = s.spoilt;
		s.spoilt = true; // (until it is known how far this comes)
		const exports = new WebAssembly.Instance(file.module, only({ env: imports, linux: only({ syscall: s.shim.syscall }) })).exports;
		s.used = s.parts.push({ file, memory, table, functions, base, places: places(exports, base), imports, exports: wire(exports, file.user, s.shim) });
		s.spoilt = was || file.reach > functions;
		return table;
	}

	/** A new process: a copy of the memory of the one in `s` from the address `from` on, and the same instances in the same places. */
	#fork(s: Shell, from: number): number {
		const parts = s.parts.slice(0, s.used), end = s.pages * PAGE;
		const same = (a: Part, b: Part) => a.file === b.file && a.memory === b.memory && a.table === b.table;
		return this.#shell(s.pages, (c) => c.parts.length === parts.length && parts.every((p, i) => same(p, c.parts[i]!)), (c) => {
			const had = c.pages * PAGE;
			from -= from % 4096;
			c.cleaner.wipe(0, Math.min(from, had));
			if (had > end) c.cleaner.wipe(end, had);
			this.#grow(c, s.pages);
			if (c.parent !== s.memory) {
				c.parent = s.memory;
				c.cleaner = this.#cleaner(c.memory, s.memory);
			}
			c.cleaner.copy(from, end);
			for (const { file, memory, table, functions } of parts) this.#instance(c, file, memory, table, functions);
		});
	}

	/**
	 * Makes ready what the frames at `sp` need: the second module's instance
	 * for each file that has one there. A frame begins with a number, whose
	 * upper half is a place in the second modules' table, and its size. The
	 * innermost is the last one: it has the first number of its file's first
	 * place (it is in a system call) or of the second (in a poll). What is no
	 * frame at all traps later, in the program. Returns -1 if one of these
	 * modules is not there yet: the kernel asks again.
	 */
	#resume(s: Shell, sp: number): number {
		const { base, places } = s.parts[s.used - 1]!;
		if (s.resumes.length < base + places) s.resumes.grow(base + places - s.resumes.length);
		const view = new DataView(s.memory.buffer);
		for (let at = sp, n = 0; at + 8 <= view.byteLength && n < FRAMES; n++) {
			const number = view.getUint32(at, true), size = view.getUint32(at + 4, true), place = number >>> 16;
			const part = owner(s.parts, place);
			if (!part) break;
			if (!part.ready) {
				const { file } = part;
				if (!file.resume) {
					if (file.user) file.resume = (file.job ??= new Job(tame(file.second.slice(), "__resume_table", "__resume_base"))).step();
					else file.resume = { module: compile(file.second), reach: 0 };
					if (!file.resume) return -1;
					file.job = undefined;
				}
				if (file.resume.reach > part.places) s.spoilt = true;
				const { exports } = new WebAssembly.Instance(file.resume.module, only({ env: part.imports, program: part.exports }));
				if (file.user) (exports[REFUEL_EXPORT] as WebAssembly.Table).set(0, s.shim.refuel);
				part.ready = true;
			}
			if ((number & 65535) === 0 && place < part.base + 2) break;
			if (size < 8) break;
			at += size;
		}
		return 1;
	}

	/**
	 * A task's stack ended with `e`. True if a program did that: the task
	 * goes on in the kernel on a fresh stack, where it logs why and exits.
	 * False: a trap in the kernel.
	 */
	trapped(e: unknown, onEnd: (e: unknown) => void): boolean {
		if (!this.#running.value) return false;
		const shell = this.#shells.get(this.#running.value as number);
		if (shell) this.#sp = BigInt((shell.common.__stack_pointer as WebAssembly.Global).value);
		this.#running.value = 0;
		this.#why = words(e);
		this.#signal = e instanceof WebAssembly.Exception ? SIGABRT : (SIGNALS.find(([about]) => about.test(this.#why))?.[1] ?? SIGILL);
		const where = /at (\S+) \(wasm:/.exec(String((e as Error)?.stack)); // the first function that has a name
		if (where) this.#why += ` in ${where[1]}`;
		this.#fault!().then(() => onEnd(new Error("kw_prog_fault returned")), onEnd);
		return true;
	}
}

/** An answer to the kernel. */
class Refused extends Error {
	errno: number;
	constructor(why: string, errno: number) {
		super(why);
		this.errno = errno;
	}
}

/** The first number from 1 on that `map` doesn't have. */
function free(map: Map<number, unknown>): number {
	let n = 1;
	while (map.has(n)) n++;
	return n;
}
