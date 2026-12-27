// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Experimental: WALI (the WebAssembly Linux Interface,
// https://github.com/Wasm-Thin-Kernel-Interfaces/WALI) for the guest's wasm
// programs. A module that imports `wali` is a Linux program compiled to
// wasm32: SYS_<name> imports take Linux's arguments (pointers, int and
// size_t are i32, long and off_t i64) and return an i64, -errno for an error.
// The stand-in process (guest/src/kwwasi.c, its top: WALI) makes the
// calls; this side has what cannot be there: the layouts (WALI's structs
// are x86-64's with 32-bit pointers, the guest's kernel is arm64), the
// program's memory (mmap), futexes, clocks, signal handlers, setjmp.
//
// Two sides. The owner (wasi-exec.ts) calls prepareWali() on a module's
// bytes before it compiles them. The program's worker (wasi-program.ts)
// calls runWali(), which has the imports (class Wali).
//
// The module, prepared. WALI's modules define and export a shared memory and
// do not export their function table. prepareWali() edits sections, never
// code (but for signals, below): the memory becomes the import env.memory, so that threads and forked
// programs can be given one (without a shared channel it is made an
// unshared one: such a page may have no SharedArrayBuffer, and atomics work
// there too), and the table and the mutable globals are exported, for signal
// handlers, fork and longjmp.
//
// Memory. mmap() is an arena of 4 KiB pages above the module's initial
// memory, one state byte per page (Arena), in a buffer that the program's
// threads share. There is no page protection: PROT_* counts only where this
// side reads or writes for the program (EFAULT). A mapping of a file is a
// copy: a private one is right (but it sees no later change of the file). A
// shared one, also an anonymous one, is a copy of a real mapping that the
// stand-in process has (R_MMAP), which a forked child's inherits. The two are
// brought together (#sync()) by copying: the bytes that the program changed
// since the last time (a second copy, `shadow`, tells which) go there, then
// those that others changed come here. That happens at msync and around the
// calls by which processes and descriptors take turns (SYNCS), while the
// shared mappings together are small (SYNC_PAGES); the program's own changes
// also go at munmap, fork, execve and exit. So those who take turns by locks, pipes, signals
// or wait4 see each other's writes, but not two who spin on the memory, and an
// atomic operation is one between the program's threads only: a mutex or
// semaphore that two processes contend for does not hold. What a killed
// program had not brought there is lost.
//
// Signals. kwwasi catches them and tells the owner (EV_SIGNAL), here a flag
// (WaliHost.signalled()). Handlers run on the program's stack inside the import that finds the
// flag, before it returns, as on a kernel's way back to user space. For a
// program that computes meanwhile, loopChecks() puts a look at a word of its
// memory at the head of every loop, as WALI's own engine has it: the owner
// sets the word (CH_FLAG), and #check() runs the handler there. Not on the
// message path, whose owner cannot reach the memory: a loop without a system
// call sees no handler there. (A default action that kills works any time: it
// kills kwwasi.)
//
// fork, setjmp and longjmp need the wasm stack, which no JavaScript host can
// copy. They work in a module instrumented by Binaryen's Asyncify pass
// (asyncify_* exports; WasiExecOptions.wali.asyncify can do that when a module
// is first run): the stack is unwound into memory, copied, and rewound,
// twice for a fork: here with the pid, and in another worker, on a copy of
// the memory, with 0 (its stand-in process is a real fork of this one). In
// another module fork is ENOSYS, setjmp returns 0 and longjmp ends the
// program, as in WALI's own engine.
//
// One body of code for both ways of asking kwwasi (wasi-program.ts's top):
// a function here returns a value or a promise (Maybe); the longer ones
// are generators that yield what they wait for, run by drive().
// Universal: no node: imports, no DOM.

import {
	Enc, EXECED, type Maybe, R_EXEC, R_FORK, R_FSYNC, R_FTRUNCATE, R_MMAP, R_MREAD, R_MREMAP, R_MSYNC, R_MUNMAP, R_MWRITE, R_PREAD, R_PWRITE, R_READ, R_SEEK, R_SIGACTION, R_SIGINFO, R_SIGMASK, R_SIGWAIT, R_SYSCALL, R_WRITE, type Reply, then,
} from "./wasi-program.ts";

/** @internal The import module. */
export const WALI_MODULE = "wali";

// ---- The module ----

const TABLE = "__wali_table", GLOBAL = "__wali_global_", STACK = "__wali_sp";
const utf8 = new TextEncoder(), utf8d = new TextDecoder();

/** What Asyncify has to know: the imports that unwind the stack. */
const UNWINDS = ["SYS_fork", "SYS_vfork", "setjmp", "_setjmp", "sigsetjmp"];

function reader(b: Uint8Array) {
	const r = {
		at: 8,
		byte(): number {
			if (r.at >= b.length) throw new RangeError("truncated module");
			return b[r.at++]!;
		},
		leb(): number {
			let v = 0;
			for (let shift = 0; ; shift += 7) {
				const c = r.byte();
				v += (c & 0x7f) * 2 ** shift;
				if (!(c & 0x80)) return v;
			}
		},
		name(): string {
			const n = r.leb();
			r.at += n;
			return utf8d.decode(b.subarray(r.at - n, r.at));
		},
		valtype(): number {
			const t = r.byte();
			if (t === 0x63 || t === 0x64) r.leb();
			return t;
		},
		limits(): void {
			const flags = r.byte();
			r.leb();
			if (flags & 1) r.leb();
		},
	};
	return r;
}
const leb = (n: number): number[] => {
	const out: number[] = [];
	do {
		const c = n % 128;
		n = Math.floor(n / 128);
		out.push(n ? c | 128 : c);
	} while (n);
	return out;
};
const lebName = (s: string) => [...leb(s.length), ...utf8.encode(s)];

/** The functions a module imports from `wali`, undefined if none. */
function waliImports(b: Uint8Array): Set<string> | undefined {
	const r = reader(b);
	while (r.at < b.length) {
		const id = r.byte(), size = r.leb(), end = r.at + size;
		if (id === 2) {
			const names = new Set<string>();
			for (let n = r.leb(); n > 0; n--) {
				const mod = r.name(), field = r.name(), kind = r.byte();
				if (kind === 0) r.leb();
				else if (kind === 1) (r.valtype(), r.limits());
				else if (kind === 2) r.limits();
				else if (kind === 3) (r.valtype(), r.byte());
				else return undefined;
				if (mod === WALI_MODULE && kind === 0) names.add(field);
			}
			return names.size ? names : undefined;
		}
		if (id > 2) return undefined;
		r.at = end;
	}
	return undefined;
}

/** The sections of `b` with its memory as the import env.memory, and its table and mutable globals exported. */
function editSections(b: Uint8Array, shared: boolean): Uint8Array {
	const r = reader(b);
	const secs: Array<{ id: number; start: number; end: number }> = [];
	while (r.at < b.length) {
		const id = r.byte(), n = r.leb();
		secs.push({ id, start: r.at, end: r.at + n });
		r.at += n;
	}
	const sec = (id: number) => secs.find((s) => s.id === id);
	let globals = 0, memory: number[] | undefined;
	const exports: number[] = [];
	let count = 0;
	const imp = sec(2)!;
	r.at = imp.start;
	for (let n = r.leb(); n > 0; n--) {
		r.name();
		r.name();
		const kind = r.byte();
		if (kind === 0) r.leb();
		else if (kind === 1) (r.valtype(), r.limits());
		else if (kind === 2) r.limits();
		else (r.valtype(), r.byte(), globals++);
	}
	const mem = sec(5);
	if (mem) {
		r.at = mem.start;
		if (r.leb() !== 1) throw new Error("not one memory");
		memory = [...b.subarray(r.at, mem.end)];
		if (!shared) memory[0]! &= ~2;
	}
	if (sec(4)) (exports.push(...lebName(TABLE), 1, 0), count++);
	const glob = sec(6);
	if (glob) {
		r.at = glob.start;
		let first = true;
		for (let n = r.leb(); n > 0; n--, globals++) {
			const type = r.valtype(), mutable = r.byte();
			if (mutable) {
				exports.push(...lebName(GLOBAL + globals), 3, ...leb(globals));
				count++;
				// wasm-ld's first global is __stack_pointer.
				if (first && type === 0x7f) {
					exports.push(...lebName(STACK), 3, ...leb(globals));
					count++;
					first = false;
				}
			}
			for (let op; (op = r.byte()) !== 0x0b;) {
				if (op === 0x41 || op === 0x42 || op === 0x23 || op === 0xd0 || op === 0xd2) r.leb();
				else if (op === 0x43) r.at += 4;
				else if (op === 0x44) r.at += 8;
				else if (!(op >= 0x6a && op <= 0x6c) && !(op >= 0x7c && op <= 0x7e)) throw new Error(`global initializer 0x${op.toString(16)}`);
			}
		}
	}
	const parts: Uint8Array[] = [b.subarray(0, 8)];
	const put = (id: number, body: Uint8Array[]) => parts.push(Uint8Array.from([id, ...leb(body.reduce((n, x) => n + x.length, 0))]), ...body);
	const grown = (s: { start: number; end: number }, n: number, extra: number[]) => {
		r.at = s.start;
		const had = r.leb();
		return [Uint8Array.from(leb(had + n)), b.subarray(r.at, s.end), Uint8Array.from(extra)];
	};
	for (const s of secs) {
		if (s.id === 5) continue;
		if (s.id === 2 && memory) put(2, grown(s, 1, [...lebName("env"), ...lebName("memory"), 2, ...memory]));
		else if (s.id === 7) put(7, grown(s, count, exports));
		else put(s.id, [b.subarray(s.start, s.end)]);
	}
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return out;
}

const FLAG = "__wali_flag", CHECK = "__wali_check";

/**
 * `b` with a look for signals at the head of every loop: when the word at
 * the address in the global FLAG is not 0, call entry 0 of the table CHECK.
 * The type, table and global are added after the module's own, so that no
 * index in the code changes. Undefined: the module has something unknown here.
 */
function loopChecks(b: Uint8Array): Uint8Array | undefined {
	const r = reader(b);
	const secs: Array<{ id: number; start: number; end: number }> = [];
	while (r.at < b.length) {
		const id = r.byte(), n = r.leb();
		secs.push({ id, start: r.at, end: r.at + n });
		r.at += n;
	}
	const sec = (id: number) => secs.find((s) => s.id === id);
	const code = sec(10), types = sec(1), exps = sec(7);
	if (!code || !types || !exps || !sec(6)) return undefined;
	const count = (s?: { start: number }) => s ? ((r.at = s.start), r.leb()) : 0;
	const type = count(types);
	for (let i = 0; i < type; i++) {
		if (r.byte() !== 0x60) return undefined; // a type of the GC proposal
		for (let k = 0; k < 2; k++) for (let n = r.leb(); n > 0; n--) r.valtype();
	}
	let table = count(sec(4)), global = count(sec(6));
	const imp = sec(2);
	if (imp) {
		for (let n = count(imp); n > 0; n--) {
			r.name();
			r.name();
			const kind = r.byte();
			if (kind === 0) r.leb();
			else if (kind === 1) (r.valtype(), r.limits(), table++);
			else if (kind === 2) r.limits();
			else if (kind === 3) (r.valtype(), r.byte(), global++);
			else (r.byte(), r.leb()); // a tag
		}
	}
	const look = Uint8Array.from([0x23, ...leb(global), 0x28, 2, 0, 0x04, 0x40, 0x41, 0, 0x11, ...leb(type), ...leb(table), 0x0b]);

	const skip = (n = 1) => {
		while (n-- > 0) while (r.byte() & 0x80);
	};
	const memarg = () => skip(r.leb() & 64 ? 2 : 1);
	const blocktype = () => {
		const t = b[r.at]!;
		if (t === 0x63 || t === 0x64) (r.at++, skip());
		else skip();
	};
	/** The immediates of `op`, read past; false: unknown. */
	const immediates = (op: number): boolean => {
		if (op >= 0x45 && op <= 0xc4) return true;
		if (op >= 0x28 && op <= 0x3e) return (memarg(), true);
		if (op >= 0x20 && op <= 0x26) return (skip(), true);
		switch (op) {
			case 0x00: case 0x01: case 0x05: case 0x0a: case 0x0b: case 0x0f: case 0x19: case 0x1a: case 0x1b: case 0xd1: return true;
			case 0x02: case 0x03: case 0x04: case 0x06: return (blocktype(), true);
			case 0x07: case 0x08: case 0x09: case 0x0c: case 0x0d: case 0x10: case 0x12: case 0x14: case 0x15: case 0x18:
			case 0x3f: case 0x40: case 0x41: case 0x42: case 0xd0: case 0xd2: case 0xd4: case 0xd5: case 0xd6: return (skip(), true);
			case 0x11: case 0x13: return (skip(2), true);
			case 0x0e: return (skip(r.leb() + 1), true);
			case 0x1c:
				for (let n = r.leb(); n > 0; n--) r.valtype();
				return true;
			case 0x1f:
				blocktype();
				for (let n = r.leb(); n > 0; n--) skip(r.byte() < 2 ? 2 : 1);
				return true;
			case 0x43: return ((r.at += 4), true);
			case 0x44: return ((r.at += 8), true);
			case 0xfc: {
				const n = [0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1][r.leb()];
				return n !== undefined && (skip(n), true);
			}
			case 0xfd: {
				const o = r.leb();
				if (o <= 11 || o === 92 || o === 93) memarg();
				else if (o === 12 || o === 13) r.at += 16;
				else if (o >= 21 && o <= 34) r.at++;
				else if (o >= 84 && o <= 91) (memarg(), r.at++);
				return true;
			}
			case 0xfe:
				if (r.leb() === 3) r.at++;
				else memarg();
				return true;
		}
		return false;
	};
	const bodies: Uint8Array[] = [];
	const functions = count(code);
	for (let i = 0; i < functions; i++) {
		const size = r.leb(), start = r.at, end = start + size, loops: number[] = [];
		for (let n = r.leb(); n > 0; n--) (r.leb(), r.valtype());
		while (r.at < end) {
			const op = r.byte();
			if (!immediates(op)) return undefined;
			if (op === 0x03) loops.push(r.at);
		}
		if (r.at !== end) return undefined;
		bodies.push(Uint8Array.from(leb(size + loops.length * look.length)));
		let from = start;
		for (const at of loops) {
			bodies.push(b.subarray(from, at), look);
			from = at;
		}
		bodies.push(b.subarray(from, end));
	}
	const parts: Uint8Array[] = [b.subarray(0, 8)];
	const put = (id: number, body: Uint8Array[]) => parts.push(Uint8Array.from([id, ...leb(body.reduce((n, x) => n + x.length, 0))]), ...body);
	const grown = (s: { start: number; end: number }, n: number, extra: number[]) => {
		const had = count(s);
		return [Uint8Array.from(leb(had + n)), b.subarray(r.at, s.end), Uint8Array.from(extra)];
	};
	const one = [0x70, 0, 1]; // a table of one funcref
	let tabled = false;
	for (const s of secs) {
		if (!tabled && !sec(4) && (s.id > 4 || s.id === 0) && s.start > (sec(3)?.start ?? 0)) (put(4, [Uint8Array.from([1, ...one])]), (tabled = true));
		if (s.id === 1) put(1, grown(s, 1, [0x60, 0, 0]));
		else if (s.id === 4) put(4, grown(s, 1, one));
		else if (s.id === 6) put(6, grown(s, 1, [0x7f, 1, 0x41, 0, 0x0b]));
		else if (s.id === 7) put(7, grown(s, 2, [...lebName(FLAG), 3, ...leb(global), ...lebName(CHECK), 1, ...leb(table)]));
		else if (s.id === 10) put(10, [Uint8Array.from(leb(functions)), ...bodies]);
		else put(s.id, [b.subarray(s.start, s.end)]);
	}
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) {
		out.set(p, at);
		at += p.length;
	}
	return WebAssembly.validate(out) ? out : undefined;
}
/** A module that exports the function it imports: a table takes no other JavaScript function. */
const wasmFunction = (f: () => void) => new WebAssembly.Instance(new WebAssembly.Module(Uint8Array.from([
	0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 2, 7, 1, 1, 0x61, 1, 0x66, 0, 0, 7, 5, 1, 1, 0x66, 0, 0,
])), { a: { f } }).exports.f;

/** WasiExecOptions.wali. */
export interface WaliOptions {
	/**
	 * Instrument a module with Binaryen's Asyncify, so that fork, setjmp and
	 * longjmp work in it: `wasm-opt --asyncify --pass-arg=asyncify-imports@IMPORTS`
	 * with the module's features enabled, `imports` being the list it takes.
	 * Called once per module that imports one of those and has not been
	 * instrumented (it exports no `asyncify_start_unwind`), before it is compiled.
	 */
	asyncify?: (module: Uint8Array, imports: string[]) => Uint8Array | Promise<Uint8Array>;
	/**
	 * Let signal handlers interrupt a computation, by a look for signals at the
	 * head of every loop of a module that sets handlers. Default true; false
	 * saves that look, and handlers run at system calls only.
	 */
	loopSignals?: boolean;
	/** Log each system call that is not implemented (once per program), and other gaps a program meets. */
	debug?: boolean;
}

/** @internal The owner: the bytes to compile for a module that imports `wali`, undefined for another. */
export async function prepareWali(bytes: Uint8Array, shared: boolean, opts: WaliOptions, log: (msg: string) => void): Promise<Uint8Array | undefined> {
	let names: Set<string> | undefined;
	try {
		names = waliImports(bytes);
	} catch {
		return undefined; // not a valid module: the compiler says why
	}
	if (!names) return undefined;
	const unwinds = UNWINDS.filter((n) => names.has(n)).map((n) => `${WALI_MODULE}.${n}`);
	// Edited first: an optimizer that sees a table nobody else can call takes signal handlers for dead code.
	bytes = editSections(bytes, shared);
	if (opts.asyncify && unwinds.length && !hasExport(bytes, "asyncify_start_unwind")) {
		try {
			bytes = await opts.asyncify(bytes, unwinds);
		} catch (e) {
			log(`[wasi] wali: asyncify failed, no fork, setjmp or longjmp: ${(e as Error)?.message ?? e}`);
		}
	}
	// Last: Asyncify would take the call for one that can unwind.
	if (shared && opts.loopSignals !== false && names.has("SYS_rt_sigaction")) {
		let checked: Uint8Array | undefined;
		try {
			checked = loopChecks(bytes);
		} catch {
			// not a module this can read
		}
		if (checked) return checked;
		log("[wasi] wali: no signals in loops: the module has instructions that are not known here");
	}
	return bytes;
}

function hasExport(b: Uint8Array, want: string): boolean {
	const r = reader(b);
	while (r.at < b.length) {
		const id = r.byte(), size = r.leb(), end = r.at + size;
		if (id === 7) {
			for (let n = r.leb(); n > 0; n--) {
				if (r.name() === want) return true;
				r.byte();
				r.leb();
			}
			return false;
		}
		r.at = end;
	}
	return false;
}

// ---- What the owner and the workers pass on ----

/** @internal A program's state that its threads share (Arena, the signal actions): its size. */
export const WALI_STATE_BYTES = 0x108000;

/** One setjmp() that longjmp() can return to: the unwound stack, the globals and (sigsetjmp) the signal mask. */
interface Jump {
	id: number;
	root: number;
	addr: number;
	sp: number;
	stack: Uint8Array;
	globals: Array<[string, number | bigint]>;
	mask?: bigint;
}
/** @internal A forked program, as its parent's worker leaves it. */
export interface WaliFork {
	/** The memory's contents, where memories cannot be shared (the message path; else "start" brings the memory). */
	image?: Uint8Array;
	globals: Array<[string, number | bigint]>;
	/** Asyncify's buffer with the unwound stack. */
	unwound: number;
	jumps: Jump[];
	mask: bigint | undefined;
	altStack: [number, number, number];
	/** The function the forking thread had started with, if it was not the program's own thread. */
	thread?: { tid: number; arg: number; fn: number };
}
/** @internal "start"'s `wali`. */
export interface WaliStart {
	state: SharedArrayBuffer | ArrayBuffer;
	/** The memory's maximum (64 KiB pages). */
	max: number;
	debug: boolean;
	fork?: WaliFork;
}

/** @internal What a program's worker gives runWali() (wasi-program.ts). */
export interface WaliHost {
	/** Requests block (the shared path), rather than give a promise. */
	readonly sync: boolean;
	readonly memory: WebAssembly.Memory;
	readonly args: Uint8Array[];
	readonly env: Uint8Array[];
	/** START's pid, ppid, uid, euid, gid, egid. */
	readonly ids: number[];
	readonly thread?: { tid: number; arg: number; fn: number };
	call(op: number, req: Enc, tail?: Uint8Array[]): Maybe<Reply>;
	sleep(ms: number): Maybe<void>;
	/** WASI's clocks: 0 realtime, 1 monotonic, 2 the process's CPU time, 3 this thread's (ns). */
	now(id: number): bigint;
	random(buf: number, len: number): void;
	/** Has an EV_SIGNAL come since the last call? */
	signalled(): boolean;
	/** The word of the memory to set then, too (the shared path). */
	flagAt(ptr: number): void;
	/** Ends the program: throws. */
	exit(code: number): never;
	/** Start a thread that calls table entry `fn` with (tid, arg); its tid or -errno. */
	spawn(fn: number, arg: number): number;
	/** The program forked: `pid`'s connection is to run `fork`. */
	forked(pid: number, state: SharedArrayBuffer | ArrayBuffer, fork: WaliFork | undefined, memory?: WebAssembly.Memory): void;
	log(msg: string): void;
}

// ---- Linux, as WALI's programs and the guest have it ----

const EPERM = 1, EINTR = 4, EBADF = 9, EAGAIN = 11, ENOMEM = 12, EACCES = 13, EFAULT = 14, EINVAL = 22, ENOTTY = 25, ENAMETOOLONG = 36, ENOSYS = 38,
	EMSGSIZE = 90, ENOPROTOOPT = 92, EOPNOTSUPP = 95, ETIMEDOUT = 110, E2BIG = 7;
const AT_FDCWD = -100;

/** The arm64 numbers of the calls that go to kwwasi (R_SYSCALL). */
const NR = {
	setxattr: 5, fsetxattr: 7, getxattr: 8, fgetxattr: 10, listxattr: 11, flistxattr: 13,
	getcwd: 17, eventfd2: 19, epoll_create1: 20, epoll_ctl: 21, epoll_pwait: 22, dup: 23, dup3: 24, fcntl: 25, inotify_init1: 26, inotify_add_watch: 27, inotify_rm_watch: 28,
	ioctl: 29, flock: 32, mknodat: 33, mkdirat: 34, unlinkat: 35, symlinkat: 36, linkat: 37, statfs: 43, fstatfs: 44, truncate: 45, fallocate: 47, faccessat: 48, chdir: 49, fchdir: 50, chroot: 51,
	fchmod: 52, fchmodat: 53, fchownat: 54, fchown: 55, openat: 56, close: 57, pipe2: 59, getdents64: 61, sendfile: 71, ppoll: 73, signalfd4: 74, readlinkat: 78, newfstatat: 79, fstat: 80, sync: 81,
	timerfd_create: 85, timerfd_settime: 86, timerfd_gettime: 87, utimensat: 88, getitimer: 102, setitimer: 103, sched_getaffinity: 123, kill: 129, tkill: 130, tgkill: 131, setpriority: 140, getpriority: 141,
	setregid: 143, setgid: 144, setreuid: 145, setuid: 146, setresuid: 147, setresgid: 149, times: 153, setpgid: 154, getpgid: 155, getsid: 156, setsid: 157, getgroups: 158, setgroups: 159, uname: 160,
	getrusage: 165, umask: 166, prctl: 167, getppid: 173, getuid: 174, geteuid: 175, getgid: 176, getegid: 177, sysinfo: 179, socket: 198, socketpair: 199, bind: 200, listen: 201, connect: 203,
	getsockname: 204, getpeername: 205, sendto: 206, recvfrom: 207, setsockopt: 208, getsockopt: 209, shutdown: 210, sendmsg: 211, recvmsg: 212, fadvise64: 223, accept4: 242, waitid: 95, wait4: 260, prlimit64: 261,
	renameat2: 276, memfd_create: 279, statx: 291, faccessat2: 439,
} as const;

/**
 * The calls that only need their arguments sent: the arm64 number, then a
 * word for each of the kernel's arguments, which take the program's in
 * order: `i` a number (`l` an i64 one), `s` a path or name, `<N` a struct
 * of N bytes the kernel reads, `>N` one it writes, `=N` both; `<[K]N` and
 * `>[K]N` as many elements of N bytes as the program's argument K says (`:M`: at most M of them); `>&K` a
 * socket's buffer whose size is behind the pointer that is argument K,
 * and `&` that pointer; `!`: EFAULT for a NULL one; `o` is open flags. Not from the program: `@` AT_FDCWD, `#N` the number N. A
 * struct pointer may be NULL.
 */
const FORWARD: Record<string, string> = {
	// Files.
	open: "openat @ s o i", openat: "openat i s o i", creat: "openat @ s #577 i", close: "close i", dup: "dup i", dup3: "dup3 i i o",
	pipe: "pipe2 >8 #0", pipe2: "pipe2 >8 o", flock: "flock i i",
	access: "faccessat @ s i", faccessat: "faccessat2 i s i i", faccessat2: "faccessat2 i s i i",
	chmod: "fchmodat @ s i", fchmod: "fchmod i i", chown: "fchownat @ s i i #0", lchown: "fchownat @ s i i #256", fchown: "fchown i i i", fchownat: "fchownat i s i i i",
	mkdir: "mkdirat @ s i", mkdirat: "mkdirat i s i", rmdir: "unlinkat @ s #512", unlink: "unlinkat @ s #0", unlinkat: "unlinkat i s i",
	rename: "renameat2 @ s @ s #0", renameat: "renameat2 i s i s #0", renameat2: "renameat2 i s i s i", link: "linkat @ s @ s #0", linkat: "linkat i s i s i",
	symlink: "symlinkat s @ s", symlinkat: "symlinkat s i s", readlink: "readlinkat @ s >[2]1:4096 i", readlinkat: "readlinkat i s >[3]1:4096 i",
	mknod: "mknodat @ s i i", mknodat: "mknodat i s i i", truncate: "truncate s l", fallocate: "fallocate i i l l", fadvise: "fadvise64 i l l i", sync: "sync",
	statfs: "statfs s >120", fstatfs: "fstatfs i >120", statx: "statx i s i i >256", getdents64: "getdents64 i >[2]1:524288 i", utimensat: "utimensat i s <32 i",
	getxattr: "getxattr s s >[3]1:65536 i", fgetxattr: "fgetxattr i s >[3]1:65536 i", setxattr: "setxattr s s <[3]1 i i", fsetxattr: "fsetxattr i s <[3]1 i i",
	listxattr: "listxattr s >[2]1:65536 i", flistxattr: "flistxattr i >[2]1:65536 i",
	getcwd: "getcwd >[1]1:65536 i", chdir: "chdir s", fchdir: "fchdir i", chroot: "chroot s", umask: "umask i", sendfile: "sendfile i i =8 i", memfd_create: "memfd_create s i",
	// The process and others.
	getppid: "getppid", getuid: "getuid", geteuid: "geteuid", getgid: "getgid", getegid: "getegid", setsid: "setsid", setpgid: "setpgid i i", getpgid: "getpgid i", getsid: "getsid i",
	setuid: "setuid i", setgid: "setgid i", setreuid: "setreuid i i", setregid: "setregid i i", setresuid: "setresuid i i i", setresgid: "setresgid i i i",
	getgroups: "getgroups i >[0]4", setgroups: "setgroups i <[0]4", kill: "kill i i", getpriority: "getpriority i i", setpriority: "setpriority i i i",
	uname: "uname >390", sysinfo: "sysinfo >112", getrusage: "getrusage i >144", times: "times >32", sched_getaffinity: "sched_getaffinity i i >[1]1:65536",
	getrlimit: "prlimit64 #0 i <0 >!16", setrlimit: "prlimit64 #0 i <!16 >0", prlimit64: "prlimit64 i i <16 >16",
	waitid: "waitid i i >128 i >144",
	getitimer: "getitimer i >32", setitimer: "setitimer i <32 >32",
	// Descriptors that wait.
	eventfd: "eventfd2 i #0", eventfd2: "eventfd2 i i", epoll_create1: "epoll_create1 i", timerfd_create: "timerfd_create i i", timerfd_settime: "timerfd_settime i i <32 >32",
	timerfd_gettime: "timerfd_gettime i >32", signalfd: "signalfd4 i <8 i #0", signalfd4: "signalfd4 i <8 i i",
	inotify_init: "inotify_init1 #0", inotify_init1: "inotify_init1 i", inotify_add_watch: "inotify_add_watch i s i", inotify_rm_watch: "inotify_rm_watch i i",
	// Sockets.
	socket: "socket i i i", socketpair: "socketpair i i i >8", bind: "bind i <[2]1 i", connect: "connect i <[2]1 i", listen: "listen i i",
	accept: "accept4 i >&2 & #0", accept4: "accept4 i >&2 & i", getsockname: "getsockname i >&2 &", getpeername: "getpeername i >&2 &", shutdown: "shutdown i i",
	getsockopt: "getsockopt i i i >&4 &",
};
/** ioctl requests with an argument that is not a number (those are not listed: kwwasi knows them), as in FORWARD. */
const IOCTL: Record<number, string> = {
	0x5401: ">36", 0x5402: "<36", 0x5403: "<36", 0x5404: "<36", 0x540f: ">4", 0x5410: "<4", 0x5411: ">4", 0x5412: "<1", 0x5413: ">8", 0x5414: "<8", 0x541b: ">4", 0x5420: "<4", 0x5421: "<4", 0x5429: ">4", 0x5452: "<4",
	0x80045430: ">4", 0x40045431: "<4",
	0x8910: "=40", 0x8913: "=40", 0x8915: "=40", 0x8919: "=40", 0x891b: "=40", 0x8921: "=40", 0x8927: "=40", 0x8933: "=40",
};
const IOCTL_NUMBER = new Set([0x5409, 0x540a, 0x540b, 0x540c, 0x540d, 0x540e, 0x5422, 0x5450, 0x5451]);
/** fcntl commands whose argument is a pointer. */
const FCNTL: Record<number, string> = { 5: "=32", 6: "<32", 7: "<32", 15: "<8", 16: ">8", 36: "=32", 37: "<32", 38: "<32" };
const F_GETFL = 3, F_SETFL = 4;
/** The calls that a handler with SA_RESTART lets go on (signal(7)); others that wait end with EINTR. */
const RESTARTS = new Set(["read", "readv", "write", "writev", "open", "openat", "ioctl", "wait4", "waitid", "flock", "fcntl", "futex", "connect", "accept", "accept4", "sendto", "sendmsg", "sendfile", "recvfrom", "recvmsg"]);
/** The calls around which shared mappings are synchronized (#sync()): those that wait for another process, wake one, or change a file. */
const SYNCS = new Set(["wait4", "waitid", "flock", "fcntl", "futex", "kill", "read", "readv", "write", "writev", "pwrite64", "pwritev", "ftruncate", "sendto", "sendmsg", "recvfrom", "recvmsg",
	"poll", "ppoll", "select", "pselect6", "epoll_wait", "epoll_pwait", "pause", "rt_sigsuspend", "rt_sigtimedwait", "nanosleep", "clock_nanosleep", "sched_yield"]);
/** Is it one of those, by its second argument: of fcntl's commands the locks', and no futex that is private to the program. */
const takesTurns = (name: string, op: number) => name === "fcntl" ? (op >= 5 && op <= 7) || (op >= 36 && op <= 38) : name !== "futex" || !(op & 128);

/** Open flags between x86-64's (WALI's) and arm64's: O_DIRECT with O_DIRECTORY, O_LARGEFILE with O_NOFOLLOW (their own inverse). */
const swapFlags = (f: number) => (f & ~0x3c000) | ((f & 0xc000) << 2) | ((f & 0x30000) >> 2);
const O_LARGEFILE = 0x8000;

const PAGE = 4096;
/** The most pages of shared mappings that are synchronized around SYNCS (all are at msync, fork, execve and exit). */
const SYNC_PAGES = 256;
/** The largest shared anonymous mapping (pages) that a forked child shares: it costs its size twice more. */
const SHARED_PAGES = 16384;
const SIG_IGN = 0xfffffffe;
const SA_NOCLDSTOP = 1n, SA_NOCLDWAIT = 2n, SA_NODEFER = 0x40000000n, SA_RESETHAND = 0x80000000n, SA_RESTART = 0x10000000n;
const SIGKILL = 9, SIGCHLD = 17, SIGSTOP = 19;
const sigBit = (sig: number) => 1n << BigInt(sig - 1);
/** The most one request reads or writes; a longer one goes on while all of it was done. */
const CHUNK = 4 << 20;
/** The most bytes one R_SYSCALL carries (kwwasi.c LINUX_MAX), with room for the other arguments. */
const MESSAGE = (1 << 20) - 8192;

type Num = number | bigint;
type Task<T> = Generator<unknown, T, any>;
/** Run a task: what it yields is waited for if it is a promise. Without one it runs to its end now. */
function drive<T>(g: Task<T>): Maybe<T> {
	const step = (r: IteratorResult<unknown, T>): Maybe<T> => {
		for (;;) {
			if (r.done) return r.value;
			if (r.value instanceof Promise) return r.value.then((v) => step(g.next(v)), (e) => step(g.throw(e)));
			r = g.next(r.value);
		}
	};
	return step(g.next());
}

/** An argument of a system call for kwwasi: a number, or a buffer (its bytes, where its output goes, both; none: NULL). */
type Part = Num | { len: number; in?: Uint8Array[]; out?: (b: Uint8Array) => void };

/** longjmp() on its way to the frame that called setjmp(). */
class Longjmp {
	readonly jump: Jump;
	readonly val: number;
	constructor(jump: Jump, val: number) {
		this.jump = jump;
		this.val = val;
	}
}
/** SYS_exit in a thread. */
class ThreadExit {}

// ---- The program's memory ----

/** A page's state (one byte each): mapped, written since it was last zero, and its protection. */
const P_USED = 1, P_DIRTY = 2, P_PROT = 2 /* the shift of PROT_READ 1, WRITE 2, EXEC 4 */;
/** The state buffer: Int32 words, then the file mappings, the signal actions and the pages. */
const S_LOCK = 0, S_BASE = 1, S_HINT = 2, S_CAUGHT = 3, S_LIVE = 4, S_MAIN_GONE = 5, S_MM = 6, S_SHARED = 7, S_FLAGS = 8, S_END = 9, S_FREE = 10, S_THREADS = 11, S_SIZE = 12;
const MAPS_AT = 256, MAPS = 512, MAP_WORDS = 8, ACTIONS_AT = MAPS_AT + MAPS * MAP_WORDS * 4, ACTION_WORDS = 8, PAGES_AT = 0x8000;
const PAGES = 1 << 20;

/** A mapping of a file, or a shared anonymous one. */
interface FileMap {
	slot: number;
	page: number;
	n: number;
	/** The address of the stand-in process's mapping (R_MMAP). */
	at: number;
	/** A shared one that is written: the page of the copy of what was last the same there. */
	shadow: number;
	shared: boolean;
	/** The file can be written through the descriptor. */
	writable: boolean;
}

class Arena {
	readonly words: Int32Array;
	readonly #pages: Uint8Array;
	#memory: WebAssembly.Memory;
	#max: number;
	#blocks: boolean;

	constructor(state: SharedArrayBuffer | ArrayBuffer, memory: WebAssembly.Memory, max: number) {
		this.words = new Int32Array(state as ArrayBuffer, 0, PAGES_AT / 4);
		this.#pages = new Uint8Array(state as ArrayBuffer, PAGES_AT, PAGES);
		this.#memory = memory;
		this.#max = Math.min(max * 16, PAGES);
		this.#blocks = !(state instanceof ArrayBuffer);
		if (!this.words[S_BASE]) this.words[S_BASE] = this.words[S_HINT] = this.words[S_END] = memory.buffer.byteLength / PAGE;
	}
	get base(): number {
		return this.words[S_BASE]!;
	}
	lock<T>(f: () => T): T {
		while (Atomics.compareExchange(this.words, S_LOCK, 0, 1)) if (this.#blocks) Atomics.wait(this.words, S_LOCK, 1, 1);
		try {
			return f();
		} finally {
			Atomics.store(this.words, S_LOCK, 0);
			if (this.#blocks) Atomics.notify(this.words, S_LOCK, 1);
		}
	}
	/** Held by a thread that changes mappings, across its requests to kwwasi. */
	lockMaps(): void {
		while (Atomics.compareExchange(this.words, S_MM, 0, 1)) if (this.#blocks) Atomics.wait(this.words, S_MM, 1, 1);
		// Mappings that another thread made may be past the end of this one's buffer.
		if (this.#blocks) this.lock(() => this.#grow(0));
	}
	unlockMaps(): void {
		Atomics.store(this.words, S_MM, 0);
		if (this.#blocks) Atomics.notify(this.words, S_MM, 1);
	}
	#u8(): Uint8Array {
		return new Uint8Array(this.#memory.buffer);
	}
	/**
	 * Grow the memory by `n` pages of 64 KiB (0: only look). Its size is what
	 * grow() says: when another thread grew it, this one's `buffer` may still be
	 * the old, shorter one, until a grow() here. What was grown since the last
	 * time, but not here (S_END), the program grew itself: those pages are its own.
	 */
	#grow(n: number): boolean {
		try {
			// Not grow(0) without threads: V8 has every worker that has the memory look through all its memories then.
			const alone = !n && !Atomics.load(this.words, S_THREADS);
			const at = alone ? this.#memory.buffer.byteLength / PAGE : this.#memory.grow(n) * 16;
			for (let p = this.words[S_END]!; p < at; p++) this.#pages[p]! = P_USED | 7 << P_PROT;
			this.words[S_END] = at + n * 16;
			return true;
		} catch {
			return false;
		}
	}
	/** The program ends by itself, with this memory (makeRoom()). */
	leave(): void {
		if (!this.words[S_THREADS]) this.words[S_SIZE] = this.#memory.buffer.byteLength / 65536;
	}
	/** Have the memory reach page `end`. */
	#reach(end: number): boolean {
		const more = end - this.words[S_END]!;
		return more <= 0 || (end <= this.#max && this.#grow(Math.ceil(more / 16)));
	}
	/** Take `n` pages (at page `at`: exactly there, with `free` only if they are), zeroed; the first, or -1. */
	take(n: number, prot: number, at?: number, free = false): number {
		return this.lock(() => {
			const pages = this.#pages;
			this.#grow(0);
			if (at === undefined) {
				let run = 0, p = this.words[S_HINT]!;
				let first = -1;
				for (; p < this.#max && run < n; p++) {
					if (pages[p]! & P_USED) run = 0;
					else {
						if (first < 0) first = p;
						run++;
					}
				}
				if (run < n) return -1;
				at = p - n;
				if (!this.#reach(p)) return -1;
				if (at === first) this.words[S_HINT] = p;
			} else if (at < this.base || (free && !this.isFree(at, n)) || !this.#reach(at + n)) return -1;
			const u8 = this.#u8();
			for (let p = at; p < at + n; p++) {
				if (pages[p]! & P_DIRTY) {
					let q = p + 1;
					while (q < at + n && pages[q]! & P_DIRTY) pages[q++]! &= ~P_DIRTY;
					u8.fill(0, p * PAGE, q * PAGE);
				}
				pages[p] = P_USED | P_DIRTY | (prot & 7) << P_PROT;
			}
			return at;
		});
	}
	free(page: number, n: number): void {
		this.lock(() => {
			for (let p = Math.max(page, this.base); p < page + n && p < PAGES; p++) this.#pages[p]! &= P_DIRTY;
			if (page < this.words[S_HINT]!) this.words[S_HINT] = Math.max(page, this.base);
		});
	}
	/** Are the `n` pages from `page` all free? */
	isFree(page: number, n: number): boolean {
		for (let p = page; p < page + n; p++) if (p >= this.#max || this.#pages[p]! & P_USED) return false;
		return true;
	}
	/** Is each of the pages mapped (the program's data and stack below the arena are)? */
	mapped(page: number, n: number): boolean {
		if (page <= 0) return n === 0;
		for (let p = Math.max(page, this.base); p < page + n; p++) if (p >= PAGES || !(this.#pages[p]! & P_USED)) return false;
		return true;
	}
	protect(page: number, n: number, prot: number): void {
		for (let p = Math.max(page, this.base); p < page + n; p++) this.#pages[p] = (this.#pages[p]! & (P_USED | P_DIRTY)) | (prot & 7) << P_PROT;
	}
	prot(page: number): number {
		return this.#pages[page]! >> P_PROT;
	}
	/** May the program's [ptr, ptr + len) be read (or written) for it? NULL may not. */
	ok(ptr: number, len: number, write: boolean): boolean {
		if (!len) return true;
		const end = ptr + len;
		if (!ptr) return false;
		if (end > this.#memory.buffer.byteLength) {
			// Another thread may have grown it: grow() gives this one the new buffer.
			this.#memory.grow(0);
			if (end > this.#memory.buffer.byteLength) return false;
		}
		const need = write ? 2 << P_PROT : 7 << P_PROT;
		for (let p = Math.max(Math.floor(ptr / PAGE), this.base); p * PAGE < end; p++) if (!(this.#pages[p]! & need)) return false;
		return true;
	}

	/** The file mappings that overlap the pages. */
	maps(page = 0, n = PAGES): FileMap[] {
		const out: FileMap[] = [], w = this.words;
		for (let slot = 0; slot < MAPS; slot++) {
			const i = MAPS_AT / 4 + slot * MAP_WORDS;
			if (w[i + 1]! && w[i]! < page + n && w[i]! + w[i + 1]! > page)
				out.push({ slot, page: w[i]!, n: w[i + 1]!, at: (w[i + 3]! * 2 ** 32 + (w[i + 2]! >>> 0)) * PAGE, shadow: w[i + 4]!, shared: !!(w[i + 5]! & 1), writable: !!(w[i + 5]! & 2) });
		}
		return out;
	}
	/** Store a mapping (n 0: drop it); false: no room. */
	putMap(m: Omit<FileMap, "slot"> & { slot?: number }): boolean {
		return this.lock(() => {
			const w = this.words;
			let slot = m.slot ?? 0;
			if (m.slot === undefined) while (slot < MAPS && w[MAPS_AT / 4 + slot * MAP_WORDS + 1]!) slot++;
			if (slot >= MAPS) return false;
			const i = MAPS_AT / 4 + slot * MAP_WORDS, at = m.at / PAGE;
			Atomics.add(w, S_SHARED, (m.shared && m.n ? 1 : 0) - (w[i + 1]! ? w[i + 5]! & 1 : 0));
			w.set([m.page, m.n, at | 0, Math.floor(at / 2 ** 32), m.shadow, (m.shared ? 1 : 0) | (m.writable ? 2 : 0)], i);
			return true;
		});
	}
}

/**
 * A forked program's memory and state, made by its parent's worker, which
 * uses them again once the program has ended (S_FREE): an engine frees them
 * at a garbage collection only, and a worker that waits for its children
 * hardly has one.
 */
interface Room {
	memory: WebAssembly.Memory;
	state: SharedArrayBuffer;
	max: number;
	/** Of a free one: its bytes. */
	size: number;
}
let rooms: Room[] = [];
/** The most rooms that wait for the next fork, and their bytes; and how much larger than needed one may be. */
const ROOMS = 8, ROOM_BYTES = 64 << 20, ROOM_SLACK = 16 << 20;

/** @internal The owner: no worker runs the program any more. A forked one's memory can serve another. */
export function waliGone(start: WaliStart): void {
	if (start.fork && !(start.state instanceof ArrayBuffer)) Atomics.store(new Int32Array(start.state), S_FREE, 1);
}

/** A copy of a program's memory `from` and its `state` for a forked child. */
function makeRoom(from: Uint8Array, state: SharedArrayBuffer, max: number): Room {
	const free = rooms.filter((r) => Atomics.load(new Int32Array(r.state), S_FREE));
	for (const r of free) {
		if (r.size) continue;
		r.size = new Int32Array(r.state)[S_SIZE]! * 65536;
		// It was killed or had threads; or this side's view is of before its memory grew.
		if (!r.size || r.memory.buffer.byteLength !== r.size) r.size = (r.memory.grow(0), r.memory.buffer.byteLength);
	}
	const far = (r: Room) => Math.abs(r.size - from.length);
	let room = free.filter((r) => r.max === max && r.size <= from.length + ROOM_SLACK).sort((a, b) => far(a) - far(b))[0];
	// Of the others, those that are too many go.
	let count = 0, bytes = 0;
	rooms = rooms.filter((r) => r !== room && (!free.includes(r) || (++count <= ROOMS && (bytes += r.size) <= ROOM_BYTES)));
	const more = room ? from.length - room.size : 0;
	try {
		if (more > 0) room!.memory.grow(more / 65536);
	} catch {
		room = undefined;
	}
	const fresh = !room;
	room ??= { memory: new WebAssembly.Memory({ initial: from.length / 65536, maximum: max, shared: true } as WebAssembly.MemoryDescriptor), state: new SharedArrayBuffer(state.byteLength), max, size: 0 };
	const to = new Uint8Array(room.memory.buffer), pages = to.length / PAGE, n = from.length / PAGE;
	if (fresh) {
		// Empty pages are so already, and cost nothing while nobody writes them.
		const words = new Int32Array(from.buffer, 0, from.length / 4);
		const empty = (p: number) => {
			for (let i = p * PAGE / 4, end = i + PAGE / 4; i < end; i++) if (words[i]) return false;
			return true;
		};
		for (let p = 0; p < n; p++) {
			const at = p;
			while (p < n && !empty(p)) p++;
			if (p > at) to.set(from.subarray(at * PAGE, p * PAGE), at * PAGE);
		}
	} else {
		to.set(from);
		to.fill(0, from.length); // another program's
	}
	const was = new Uint8Array(state), st = new Uint8Array(room.state), words = new Int32Array(room.state, 0, PAGES_AT / 4);
	st.set(was.subarray(0, PAGES_AT + n));
	st.fill(0, PAGES_AT + n, PAGES_AT + pages);
	// What the program had grown itself (Arena's #grow()).
	for (let p = words[S_END]!; p < n; p++) st[PAGES_AT + p] = P_USED | 7 << P_PROT;
	words[S_END] = pages;
	words[S_FREE] = words[S_THREADS] = words[S_SIZE] = room.size = 0;
	rooms.push(room);
	return room;
}

interface Action {
	handler: number;
	flags: bigint;
	restorer: number;
	mask: bigint;
}

// ---- The calls ----

class Wali {
	readonly #h: WaliHost;
	readonly #start: WaliStart;
	readonly #arena: Arena;
	#ex!: Record<string, any>;
	#table: WebAssembly.Table | undefined;
	#warned = new Set<string>();

	constructor(host: WaliHost, start: WaliStart) {
		this.#h = host;
		this.#start = start;
		this.#arena = new Arena(start.state, host.memory, start.max);
		const f = start.fork;
		this.#thread = f ? f.thread : host.thread;
		this.#other = !f && !!this.#thread;
		if (f) {
			this.#mask = this.#sentMask = f.mask;
			this.#altStack = f.altStack;
			for (const j of f.jumps) this.#jumps.set(j.id, j);
			this.#jumpId = f.jumps.reduce((n, j) => Math.max(n, j.id), 0);
			this.#buf = f.unwound;
			this.#envDone = true;
			this.#arena.words[S_LIVE] = 0;
		}
	}

	get #u8(): Uint8Array<ArrayBuffer> {
		return new Uint8Array(this.#h.memory.buffer as ArrayBuffer);
	}
	get #dv(): DataView {
		return new DataView(this.#h.memory.buffer);
	}
	#debug(what: string): void {
		if (!this.#start.debug || this.#warned.has(what)) return;
		this.#warned.add(what);
		this.#h.log(`[wasi] wali: ${what}`);
	}

	// ---- Requests ----

	/** A system call in the stand-in process: its result, or -errno. */
	#sys(nr: number, parts: Part[]): Maybe<number> {
		const req = new Enc(8 + parts.length * 16).u32(nr).u32(parts.length), data: Uint8Array[] = [], outs: Array<(b: Uint8Array) => void> = [];
		for (const p of parts) {
			if (typeof p !== "object") {
				req.u32(0).u32(0).u64(BigInt(p));
				continue;
			}
			req.u32((p.in ? 1 : 0) | (p.out ? 2 : 0)).u32(p.len).u64(0n);
			if (p.in) data.push(...p.in);
			if (p.out) outs.push(p.out);
		}
		return then(this.#h.call(R_SYSCALL, req, data), (r) => {
			if (r.linux) return -r.linux;
			const v = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
			let at = 8;
			for (const out of outs) {
				const n = v.getUint32(at, true);
				out(r.data.subarray(at + 4, at + 4 + n));
				at += 4 + n;
			}
			return Number(v.getBigInt64(0, true));
		});
	}
	/** A request of kwwasi's own: 0 or -errno. */
	#simple(op: number, req: Enc, data?: Uint8Array[]): Maybe<number> {
		return then(this.#h.call(op, req, data), (r) => -r.linux);
	}
	#reply(r: Reply): DataView {
		return new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
	}
	/** The program's buffer the kernel reads, or writes; NULL as such. -EFAULT if it is not in its memory. */
	#in(ptr: number, len: number): Part | undefined {
		if (!ptr) return { len };
		return this.#arena.ok(ptr, len, false) ? { len, in: [this.#u8.subarray(ptr, ptr + len)] } : undefined;
	}
	#out(ptr: number, len: number, both = false): Part | undefined {
		if (!ptr) return { len };
		if (!this.#arena.ok(ptr, len, true)) return undefined;
		return { len, in: both ? [this.#u8.subarray(ptr, ptr + len)] : undefined, out: (b) => this.#u8.set(b.subarray(0, len), ptr) };
	}
	/** A path or name with its NUL, or -errno. */
	#path(ptr: number): Uint8Array | number {
		const u8 = this.#u8;
		if (!ptr) return -EFAULT;
		for (let end = ptr; ; end++) {
			if (end - ptr > 65536) return -ENAMETOOLONG;
			if (end >= u8.length) return -EFAULT;
			if (!u8[end]) return this.#arena.ok(ptr, end + 1 - ptr, false) ? u8.slice(ptr, end + 1) : -EFAULT;
		}
	}
	#pathPart(ptr: number): Part | number {
		const s = this.#path(ptr);
		return typeof s === "number" ? s : { len: s.length, in: [s] };
	}

	/** A FORWARD entry's function. */
	#forward(spec: string): (...a: Num[]) => Maybe<number> {
		const [name, ...words] = spec.split(" ");
		const nr = NR[name as keyof typeof NR];
		type Arg = (a: Num[], next: () => Num) => Part | number | undefined;
		// Each gives a Part; a negative number in `err` ends the call.
		let err = 0;
		const args: Arg[] = words.map((w): Arg => {
			const m = /^([<>=])(!?)(?:\[(\d)\])?(\d+)(?::(\d+))?$/.exec(w);
			if (m) {
				const [, dir, must, count, size] = m;
				if (size === "0") return () => 0;
				return (a, next) => {
					const ptr = Number(next()) >>> 0;
					if (must && !ptr) return void (err = -EFAULT);
					let len = Number(size);
					if (count !== undefined) {
						len *= Number(a[Number(count)]) >>> 0;
						if (len > MESSAGE) return void (err = -EINVAL);
					}
					const p = dir === "<" ? this.#in(ptr, len) : this.#out(ptr, len, dir === "=");
					if (!p) err = -EFAULT;
					return p;
				};
			}
			if (w[0] === "#") return () => Number(w.slice(1));
			if (w.startsWith(">&")) {
				return (a, next) => {
					const ptr = Number(next()) >>> 0, lenPtr = Number(a[Number(w[2])]) >>> 0;
					if (!ptr) return { len: 0 };
					if (!this.#arena.ok(lenPtr, 4, true)) return void (err = -EFAULT);
					const len = this.#dv.getInt32(lenPtr, true);
					if (len < 0) return void (err = -EINVAL);
					const p = this.#out(ptr, Math.min(len, 65536));
					if (!p) err = -EFAULT;
					return p;
				};
			}
			switch (w) {
				case "@": return () => AT_FDCWD;
				case "i": return (_a, next) => Number(next()) | 0;
				case "l": return (_a, next) => next();
				case "o": return (_a, next) => swapFlags(Number(next()) & ~O_LARGEFILE);
				case "&": return (_a, next) => {
					const ptr = Number(next()) >>> 0;
					const p = this.#out(ptr, 4, true);
					if (!p) err = -EFAULT;
					// No more than was given room for above.
					else if (ptr && typeof p === "object") p.in = [new Uint8Array(new Uint32Array([Math.min(this.#dv.getUint32(ptr, true), 65536)]).buffer)];
					return p;
				};
				case "s": return (_a, next) => {
					const p = this.#pathPart(Number(next()) >>> 0);
					if (typeof p === "number") err = p;
					return p;
				};
			}
			throw new Error(`wali: ${spec}`);
		});
		/** Those that take the count itself: what is above the limit is not offered to the kernel. */
		const clamps = words.flatMap((w) => {
			const m = /^>\[(\d)\]1:(\d+)$/.exec(w);
			return m ? [[Number(m[1]), Number(m[2])] as const] : [];
		});
		return (...a) => {
			err = 0;
			for (const [k, most] of clamps) if (Number(a[k]) >>> 0 > most && (Number(a[k]) > 0 || name !== "readlinkat")) a[k] = most;
			let i = 0;
			const next = () => a[i++] ?? 0;
			const parts: Part[] = [];
			for (const f of args) {
				const p = f(a, next);
				if (err) return err;
				parts.push(p!);
			}
			return this.#sys(nr, parts);
		};
	}

	// ---- Signals ----

	/** The program's mask in this thread: as it asked, with a running handler's; and what kwwasi was told (undefined: not known yet). */
	#mask: bigint | undefined;
	#sentMask: bigint | undefined;
	/** Signals wait in kwwasi that were blocked when last looked, and the mask has changed since. */
	#again = false;
	#held = false;
	#depth = 0;
	#altStack: [number, number, number] = [0, 2, 0];
	/** Where handlers find their siginfo and (an empty) ucontext: pages of this thread. */
	#infoPage = 0;

	#action(sig: number, set?: Action): Action {
		const w = this.#arena.words, i = ACTIONS_AT / 4 + sig * ACTION_WORDS;
		const u64 = (j: number) => BigInt(w[i + j]! >>> 0) | BigInt(w[i + j + 1]! >>> 0) << 32n;
		const old = { handler: w[i]! >>> 0, restorer: w[i + 1]! >>> 0, flags: u64(2), mask: u64(4) };
		if (set) {
			const n = (v: bigint) => Number(BigInt.asIntN(32, v));
			w.set([set.handler | 0, set.restorer | 0, n(set.flags), n(set.flags >> 32n), n(set.mask), n(set.mask >> 32n), 1], i);
		}
		return old;
	}
	/** Has the action of `sig` been set, or asked for, before? */
	#known(sig: number): boolean {
		return !!this.#arena.words[ACTIONS_AT / 4 + sig * ACTION_WORDS + 6];
	}
	*#currentMask(): Task<bigint> {
		if (this.#mask === undefined) {
			const r: Reply = yield this.#h.call(R_SIGMASK, new Enc().u32(0).u64(0n));
			this.#mask = this.#sentMask = r.linux ? 0n : this.#reply(r).getBigUint64(0, true);
		}
		return this.#mask;
	}
	*#setMask(mask: bigint): Task<void> {
		mask &= ~(sigBit(SIGKILL) | sigBit(SIGSTOP));
		this.#mask = mask;
		if (this.#held) this.#again = true;
		if (this.#sentMask === mask) return;
		this.#sentMask = mask;
		yield this.#h.call(R_SIGMASK, new Enc().u32(1).u64(mask));
	}
	#asked = 0;
	#quiet(): boolean {
		if (this.#h.sync || !this.#arena.words[S_CAUGHT]) return false;
		const now = Number(this.#h.now(1)) / 1e6;
		if (now - this.#asked < 20) return false;
		this.#asked = now;
		return true;
	}
	/** Is there anything to look for? */
	#due(): boolean {
		if (this.#h.signalled()) this.#again = true;
		return this.#again;
	}
	/** Run the handlers of the signals that have come and are not blocked: whether any ran, and all of those with SA_RESTART. */
	*#deliver(): Task<{ ran: boolean; restart: boolean }> {
		const did = { ran: false, restart: true };
		while (this.#due()) {
			this.#again = false;
			const mask = yield* this.#currentMask();
			const r: Reply = yield this.#h.call(R_SIGINFO, new Enc().u64(~mask));
			if (r.linux) break;
			const v = this.#reply(r), took = v.getBigUint64(0, true);
			const left = v.getBigUint64(8, true);
			this.#held = left !== 0n;
			// One that came to the process and to this thread: the second time.
			if (left & ~mask) this.#again = true;
			const infos = r.data.slice(16);
			for (let sig = 1, i = 0; sig <= 64; sig++) {
				if (!(took & sigBit(sig))) continue;
				const info = infos.subarray(i * 128, ++i * 128), act = this.#action(sig);
				if (act.handler === 0 || act.handler === SIG_IGN) continue;
				did.ran = true;
				if (!(act.flags & SA_RESTART)) did.restart = false;
				if (act.flags & SA_RESETHAND) {
					this.#action(sig, { handler: 0, flags: 0n, restorer: 0, mask: 0n });
					yield this.#simple(R_SIGACTION, new Enc().u32(sig).u32(0));
				}
				yield* this.#handle(sig, act, info);
			}
		}
		return did;
	}
	*#handle(sig: number, act: Action, info: Uint8Array): Task<void> {
		const fn = this.#table && act.handler < this.#table.length ? this.#table.get(act.handler) as ((...a: number[]) => unknown) | null : null;
		if (!fn) return this.#debug(`the handler of signal ${sig}, table entry ${act.handler}, is no function`);
		if (!this.#infoPage) {
			const p = this.#arena.take(4, 3);
			if (p < 0) return;
			this.#infoPage = p * PAGE;
		}
		// Eight handlers deep, each has a siginfo of its own.
		const at = this.#infoPage + (this.#depth % 8) * 2048;
		this.#u8.fill(0, at, at + 2048).set(info, at);
		const before = yield* this.#currentMask();
		this.#mask = before | act.mask | (act.flags & SA_NODEFER ? 0n : sigBit(sig));
		const deadline = this.#deadline;
		this.#depth++;
		try {
			yield* this.#root(fn, [sig, at, at + 128]);
		} finally {
			this.#depth--;
			this.#deadline = deadline;
		}
		// Not after a longjmp() out of it: the mask stays then, as on Linux.
		yield* this.#setMask(before);
	}
	/**
	 * Point the module's loops (loopChecks()) and the owner at a word for this
	 * thread. They are in one page of the program's that stays: an owner that
	 * sets one late, after its thread ended, does no harm. Not before a
	 * program needs it, as it takes memory.
	 */
	#watchLoops(): void {
		const flag = this.#ex[FLAG] as WebAssembly.Global | undefined;
		if (!flag || this.#flag || !this.#h.sync) return;
		const w = this.#arena.words;
		if (!w[S_FLAGS]) {
			const page = this.#arena.take(1, 3);
			if (page < 0) return;
			if (Atomics.compareExchange(w, S_FLAGS, 0, page)) this.#arena.free(page, 1);
		}
		// Pairs: the word, and whether it is a thread's.
		const at = w[S_FLAGS]! * PAGE;
		if (!this.#arena.ok(at, PAGE, true)) return;
		const words = new Int32Array(this.#h.memory.buffer as ArrayBuffer, at, PAGE / 4);
		let i = 0;
		while (i < words.length && Atomics.compareExchange(words, i + 1, 0, 1)) i += 2;
		if (i >= words.length) return;
		Atomics.store(words, i, 0);
		(this.#ex[CHECK] as WebAssembly.Table).set(0, wasmFunction(() => this.#check()) as never);
		this.#flag = at + i * 4;
		flag.value = this.#flag;
		this.#h.flagAt(this.#flag);
		// One that came before the owner knew.
		if (this.#due()) Atomics.store(words, i, 1);
	}
	#unwatchLoops(): void {
		if (!this.#flag) return;
		this.#h.flagAt(0);
		Atomics.store(new Int32Array(this.#h.memory.buffer as ArrayBuffer), (this.#flag >> 2) + 1, 0);
		this.#flag = 0;
	}
	#flag = 0;
	/** A loop saw its word set: run the handlers here. */
	#check(): void {
		// A stack that is being rewound goes on first.
		if (this.#ex.asyncify_get_state?.()) return;
		if (this.#flag) Atomics.store(new Int32Array(this.#h.memory.buffer as ArrayBuffer), this.#flag >>> 2, 0);
		if (!this.#due()) return;
		// A function that calls nothing may use 128 bytes below the stack pointer without moving it.
		const sp = this.#ex[STACK] as WebAssembly.Global | undefined, was = sp?.value;
		if (sp) sp.value = was - 128;
		drive(this.#deliver());
		if (sp) sp.value = was;
	}
	*#sigaction(sig: number, act: number, old: number, size: number): Task<number> {
		if (size !== 8 || sig < 1 || sig > 64 || (act && (sig === SIGKILL || sig === SIGSTOP))) return -EINVAL;
		if ((act && !this.#arena.ok(act, 24, false)) || (old && !this.#arena.ok(old, 24, true))) return -EFAULT;
		const dv = this.#dv;
		// musl's own (32 to 34) are kwwasi's libc's there: only noted here (kwwasi.c, do_tkill()).
		const reserved = sig >= 32 && sig <= 34;
		const next = act ? { handler: dv.getUint32(act, true), flags: dv.getBigUint64(act + 4, true), restorer: dv.getUint32(act + 12, true), mask: dv.getBigUint64(act + 16, true) } : undefined;
		if (!this.#known(sig) && !reserved) {
			// Ignored when the program was started (nohup)?
			const r: Reply = yield this.#h.call(R_SIGACTION, new Enc().u32(sig).u32(3));
			this.#action(sig, { handler: !r.linux && this.#reply(r).getUint32(0, true) ? SIG_IGN : 0, flags: 0n, restorer: 0, mask: 0n });
		}
		/** As R_SIGACTION has it; its flags matter for SIGCHLD only. */
		const how = (a: Action) => (a.handler === 0 ? 0 : a.handler === SIG_IGN ? 1 : 2) | (sig === SIGCHLD ? (a.flags & SA_NOCLDSTOP ? 0x100 : 0) | (a.flags & SA_NOCLDWAIT ? 0x200 : 0) : 0);
		const was = this.#action(sig);
		if (next) {
			if ((how(next) & 3) === 2) {
				Atomics.store(this.#arena.words, S_CAUGHT, 1);
				this.#watchLoops();
			}
			this.#action(sig, next);
			if (!reserved && how(next) !== how(was)) {
				const r: number = yield this.#simple(R_SIGACTION, new Enc().u32(sig).u32(how(next)));
				if (r) {
					this.#action(sig, was);
					return r;
				}
			}
		}
		if (old) {
			const out = this.#dv;
			out.setUint32(old, was.handler, true);
			out.setBigUint64(old + 4, was.flags, true);
			out.setUint32(old + 12, was.restorer, true);
			out.setBigUint64(old + 16, was.mask, true);
		}
		return 0;
	}
	*#sigprocmask(how: number, set: number, old: number, size: number): Task<number> {
		if (size !== 8) return -EINVAL;
		if ((set && !this.#arena.ok(set, 8, false)) || (old && !this.#arena.ok(old, 8, true))) return -EFAULT;
		const now = yield* this.#currentMask();
		if (set) {
			if (how < 0 || how > 2) return -EINVAL;
			const m = this.#dv.getBigUint64(set, true);
			yield* this.#setMask(how === 0 ? now | m : how === 1 ? now & ~m : m);
		}
		if (old) this.#dv.setBigUint64(old, now, true);
		return 0;
	}
	/** Wait with the mask at `ptr` (NULL: the program's) for `body`, a call that a handler ends with EINTR; then the mask is as before. */
	*#masked(ptr: number, size: number, body: () => Maybe<number>): Task<number> {
		let before: bigint | undefined;
		if (ptr) {
			if (size !== 8) return -EINVAL;
			if (!this.#arena.ok(ptr, 8, false)) return -EFAULT;
			before = yield* this.#currentMask();
			// A signal that this lets through ends the wait: kwwasi keeps it as not seen yet.
			yield* this.#setMask(this.#dv.getBigUint64(ptr, true));
		}
		let r = -EINTR;
		// Until it is over, or a handler ran: first for signals that the old mask held back.
		while (!(yield* this.#deliver()).ran) if ((r = yield body()) !== -EINTR) break;
		if (before !== undefined) yield* this.#setMask(before);
		return r;
	}
	#sigwait(set: number, info: number, ts: number, size: number): Maybe<number> {
		if (size !== 8) return -EINVAL;
		if (!this.#arena.ok(set, 8, false) || !set || (info && !this.#arena.ok(info, 128, true))) return -EFAULT;
		if (ts && this.#deadline === undefined) {
			const t = this.#time(ts);
			if (typeof t === "number") return t;
			this.#until(t);
		}
		const left = this.#deadline === undefined ? -1n : this.#deadline - this.#h.now(1);
		return then(this.#h.call(R_SIGWAIT, new Enc().u64(this.#dv.getBigUint64(set, true)).u64(this.#deadline === undefined ? -1n : left > 0n ? left : 0n)), (r) => {
			if (r.linux) return -r.linux;
			if (info) this.#u8.set(r.data.subarray(4, 132), info);
			return this.#reply(r).getUint32(0, true);
		});
	}
	#sigaltstack(ss: number, old: number): number {
		if ((ss && !this.#arena.ok(ss, 12, false)) || (old && !this.#arena.ok(old, 12, true))) return -EFAULT;
		const dv = this.#dv, was = this.#altStack;
		if (ss) {
			const sp = dv.getUint32(ss, true), flags = dv.getInt32(ss + 4, true), size = dv.getUint32(ss + 8, true);
			const mode = flags & 0x7fffffff;
			if (mode !== 0 && mode !== 1 && mode !== 2) return -EINVAL;
			if (mode !== 2 && size < 2048) return -ENOMEM;
			this.#altStack = mode === 2 ? [0, 2, 0] : [sp, flags & ~1, size];
		}
		if (old) was.forEach((v, i) => dv.setInt32(old + i * 4, v, true));
		return 0;
	}

	// ---- Time ----

	/** When the call that waits now has to end (monotonic ns): kept when it is made again after a signal that no handler took. */
	#deadline: bigint | undefined;

	/** Poll `fds` (n pollfd in guest layout) until #deadline: the result, with `out` given the array. */
	#ppoll(fds: Uint8Array, out: (b: Uint8Array) => void): Maybe<number> {
		const ts = new BigInt64Array(2);
		if (this.#deadline !== undefined) {
			const left = this.#deadline - this.#h.now(1);
			if (left > 0n) ts.set([left / 1000000000n, left % 1000000000n]);
		}
		return this.#sys(NR.ppoll, [
			fds.length ? { len: fds.length, in: [fds], out } : { len: 0 }, fds.length / 8,
			this.#deadline === undefined ? { len: 16 } : { len: 16, in: [new Uint8Array(ts.buffer)] }, 0, 8,
		]);
	}
	/** Set #deadline from a relative time, unless the call is being made again. */
	#until(ns: bigint | undefined): void {
		if (ns !== undefined) this.#deadline ??= this.#h.now(1) + ns;
	}
	/** A timespec (`unit` 1), or timeval (1000), as ns; -errno. */
	#time(ptr: number, unit = 1n): bigint | number {
		if (!this.#arena.ok(ptr, 16, false)) return -EFAULT;
		const s = this.#dv.getBigInt64(ptr, true), f = this.#dv.getBigInt64(ptr + 8, true);
		if (s < 0n || f < 0n || f * unit >= 1000000000n) return -EINVAL;
		return (s > 0x7fffffffn ? 0x7fffffffn : s) * 1000000000n + f * unit;
	}
	#putTime(ptr: number, ns: bigint, unit = 1n): void {
		if (ns < 0n) ns = 0n;
		this.#dv.setBigInt64(ptr, ns / 1000000000n, true);
		this.#dv.setBigInt64(ptr + 8, ns % 1000000000n / unit, true);
	}
	/** Linux's clocks by the four there are. */
	#clock(id: number): bigint | undefined {
		const as = [0, 1, 2, 3, 1, 0, 1, 1, 0, 1, undefined, 0][id];
		return as === undefined ? undefined : this.#h.now(as);
	}
	#nanosleep(req: number, rem: number, clock?: number, flags = 0): Maybe<number> {
		const t = this.#time(req);
		if (typeof t === "number") return t;
		let ns = t;
		if (clock !== undefined) {
			const now = this.#clock(clock);
			if (now === undefined) return -EINVAL;
			if (clock >= 3 && clock <= 6) return -EOPNOTSUPP;
			if (flags & 1) ns = t > now ? t - now : 0n;
		}
		this.#until(ns);
		const left = () => this.#deadline! - this.#h.now(1);
		// Where no handler can want to run, no request is needed.
		if (!Atomics.load(this.#arena.words, S_CAUGHT)) {
			const ms = Number(left()) / 1e6;
			return ms > 0 ? then(this.#h.sleep(ms), () => 0) : 0;
		}
		if (left() <= 0n) return 0;
		return then(this.#ppoll(new Uint8Array(), () => {}), (r) => {
			if (r === -EINTR && rem && !(flags & 1)) {
				if (!this.#arena.ok(rem, 16, true)) return -EFAULT;
				this.#putTime(rem, left());
			}
			return r;
		});
	}
	#poll(ptr: number, n: number, ns: bigint | undefined): Maybe<number> {
		if (n > 65536) return -EINVAL;
		if (n && !this.#arena.ok(ptr, n * 8, true)) return -EFAULT;
		this.#until(ns);
		return this.#ppoll(this.#u8.slice(ptr, ptr + n * 8), (b) => this.#u8.set(b, ptr));
	}
	#select(n: number, sets: number[], timeout: number, unit: bigint): Maybe<number> {
		if (n < 0) return -EINVAL;
		n = Math.min(n, 1024);
		const bytes = Math.ceil(n / 64) * 8;
		if (sets.some((s) => s && !this.#arena.ok(s, bytes, true))) return -EFAULT;
		if (timeout && this.#deadline === undefined) {
			const t = this.#time(timeout, unit);
			if (typeof t === "number") return t;
			this.#until(t);
		}
		// POLLIN, POLLOUT, POLLPRI; and what makes each ready (POLLERR 8, POLLHUP 16).
		const ask = [1, 4, 2], tell = [1 | 8 | 16, 4 | 8, 2], u8 = this.#u8;
		const wants: Array<[number, number]> = [];
		for (let fd = 0; fd < n; fd++) {
			let ev = 0;
			sets.forEach((s, k) => s && u8[s + (fd >> 3)]! & 1 << (fd & 7) && (ev |= ask[k]!));
			if (ev) wants.push([fd, ev]);
		}
		const fds = new Uint8Array(wants.length * 8), fv = new DataView(fds.buffer);
		wants.forEach(([fd, ev], i) => (fv.setInt32(i * 8, fd, true), fv.setInt16(i * 8 + 4, ev, true)));
		let got = fds;
		return then(this.#ppoll(fds, (b) => (got = b.slice())), (r) => {
			if (r < 0) return r;
			const gv = new DataView(got.buffer), revents = wants.map((_, i) => gv.getUint16(i * 8 + 6, true));
			if (revents.some((e) => e & 32)) return -EBADF;
			const mem = this.#u8;
			let count = 0;
			sets.forEach((s, k) => {
				if (!s) return;
				mem.fill(0, s, s + bytes);
				wants.forEach(([fd, ev], i) => {
					if (ev & ask[k]! && revents[i]! & tell[k]!) (mem[s + (fd >> 3)]! |= 1 << (fd & 7), count++);
				});
			});
			return count;
		});
	}
	#epollWait(ep: number, ptr: number, max: number, ms: number): Maybe<number> {
		if (max <= 0 || max > 0x7fffffff / 12) return -EINVAL;
		max = Math.min(max, 16384);
		if (!ptr || !this.#arena.ok(ptr, max * 12, true)) return -EFAULT;
		if (ms >= 0) this.#until(BigInt(ms) * 1000000n);
		const left = this.#deadline === undefined ? -1 : Math.max(0, Math.ceil(Number(this.#deadline - this.#h.now(1)) / 1e6));
		return this.#sys(NR.epoll_pwait, [ep, { len: max * 16, out: (b) => {
			// Packed here: u32 events, u64 data.
			const from = new DataView(b.buffer, b.byteOffset, b.byteLength), to = this.#dv;
			for (let i = 0; i * 16 < b.length; i++) {
				to.setUint32(ptr + i * 12, from.getUint32(i * 16, true), true);
				to.setBigUint64(ptr + i * 12 + 4, from.getBigUint64(i * 16 + 8, true), true);
			}
		} }, max, left, 0, 8]);
	}
	/**
	 * Futexes on the program's own memory. Signals are looked for now and
	 * then. A wait in a shared mapping also looks whether another process
	 * changed the word; a wake there reaches one by that only.
	 */
	*#futex(addr: number, op: number, val: number, timeout: number, val3: number): Task<number> {
		const cmd = op & 127;
		if (addr & 3) return -EINVAL;
		if (!this.#arena.ok(addr, 4, false)) return -EFAULT;
		const words = () => new Int32Array(this.#h.memory.buffer as ArrayBuffer);
		if ((cmd === 9 || cmd === 10) && !val3) return -EINVAL;
		if (cmd === 1 || cmd === 10) return Atomics.notify(words(), addr >> 2, val);
		// Those moved to the other futex are woken instead: they look at theirs again, which is allowed. `timeout` is a count here.
		if (cmd === 3 || cmd === 4) {
			if (cmd === 4 && Atomics.load(words(), addr >> 2) !== (val3 | 0)) return -EAGAIN;
			return Atomics.notify(words(), addr >> 2, Math.min(0x7fffffff, (val >>> 0) + (timeout >>> 0)));
		}
		if (cmd !== 0 && cmd !== 9) return (this.#debug(`futex operation ${cmd}`), -ENOSYS);
		if (timeout && this.#deadline === undefined) {
			const t = this.#time(timeout);
			if (typeof t === "number") return t;
			// WAIT_BITSET's is a point in time, on the realtime clock with FUTEX_CLOCK_REALTIME.
			this.#deadline = cmd === 0 ? this.#h.now(1) + t : t - (op & 256 ? this.#h.now(0) - this.#h.now(1) : 0n);
		}
		const signals = Atomics.load(this.#arena.words, S_CAUGHT) !== 0;
		const shared = !(op & 128) && !!this.#arena.words[S_SHARED] && this.#arena.maps(Math.floor(addr / PAGE), 1).some((m) => m.shared);
		for (let first = true;; first = false) {
			if (shared && !first) yield* this.#syncAll();
			if (Atomics.load(words(), addr >> 2) !== (val | 0)) return -EAGAIN;
			let ms = this.#deadline === undefined ? Infinity : Number(this.#deadline - this.#h.now(1)) / 1e6;
			if (ms <= 0) return -ETIMEDOUT;
			if (!this.#h.sync) {
				// No other thread can change it: until the time is up, or a signal.
				const until: bigint | undefined = this.#deadline;
				if (shared) this.#deadline = this.#h.now(1) + BigInt(Math.floor(Math.min(ms, 5) * 1e6));
				yield this.#ppoll(new Uint8Array(), () => {});
				this.#deadline = until;
				if (this.#due()) return -EINTR;
				continue;
			}
			if (signals) ms = Math.min(ms, 20);
			if (shared) ms = Math.min(ms, 5);
			if (Atomics.wait(words(), addr >> 2, val | 0, ms) !== "timed-out") return 0;
			if (signals && this.#due()) return -EINTR;
		}
	}

	// ---- Files ----

	/** The iovecs at `ptr`, or -errno. */
	#iovs(ptr: number, n: number, write: boolean): Array<[number, number]> | number {
		if (n < 0 || n > 1024) return -EINVAL;
		if (!this.#arena.ok(ptr, n * 8, false)) return -EFAULT;
		const dv = this.#dv, out: Array<[number, number]> = [];
		for (let i = 0; i < n; i++) {
			const p = dv.getUint32(ptr + i * 8, true), len = dv.getUint32(ptr + i * 8 + 4, true);
			if (!this.#arena.ok(p, len, write)) return -EFAULT;
			out.push([p, len]);
		}
		return out;
	}
	/** Read into, or write from, the buffers: more than CHUNK in several requests, as long as each does all it was asked. */
	*#io(fd: number, bufs: Array<[number, number]> | number, write: boolean, off?: bigint): Task<number> {
		if (typeof bufs === "number") return bufs;
		const size = bufs.reduce((n, [, l]) => n + l, 0);
		let done = 0;
		do {
			const n = Math.min(CHUNK, size - done), part: Uint8Array[] = [], u8 = this.#u8;
			let skip = done, left = n;
			for (const [p, l] of bufs) {
				if (skip >= l) {
					skip -= l;
					continue;
				}
				const take = Math.min(l - skip, left);
				if (take) part.push(u8.subarray(p + skip, p + skip + take));
				left -= take;
				skip = 0;
				if (!left) break;
			}
			const req = new Enc().u32(fd);
			if (!write) req.u32(n);
			if (off !== undefined) req.u64(off + BigInt(done));
			const r: Reply = yield this.#h.call(write ? (off === undefined ? R_WRITE : R_PWRITE) : off === undefined ? R_READ : R_PREAD, req, write ? part : undefined);
			if (r.linux) return done || -r.linux;
			let got = write ? this.#reply(r).getUint32(0, true) : r.data.length;
			if (!write) {
				let at = 0;
				for (const p of part) {
					// The memory may have grown, and its views with it, on another thread; these stay good for what they cover.
					p.set(r.data.subarray(at, at + p.length));
					at += p.length;
					if (at >= r.data.length) break;
				}
			}
			done += got;
			if (got < n) break;
		} while (done < size);
		return done;
	}
	#putStat(ptr: number, b: Uint8Array): void {
		const from = new DataView(b.buffer, b.byteOffset, b.byteLength), to = this.#dv;
		this.#u8.fill(0, ptr, ptr + 144);
		this.#u8.set(b.subarray(0, 16), ptr); // dev, ino
		to.setBigUint64(ptr + 16, BigInt(from.getUint32(20, true)), true); // nlink
		to.setUint32(ptr + 24, from.getUint32(16, true), true); // mode
		to.setUint32(ptr + 28, from.getUint32(24, true), true); // uid
		to.setUint32(ptr + 32, from.getUint32(28, true), true); // gid
		to.setBigUint64(ptr + 40, from.getBigUint64(32, true), true); // rdev
		to.setBigUint64(ptr + 48, from.getBigUint64(48, true), true); // size
		to.setBigInt64(ptr + 56, BigInt(from.getInt32(56, true)), true); // blksize
		this.#u8.set(b.subarray(64, 120), ptr + 64); // blocks, the times
	}
	#stat(dirfd: number, path: number, ptr: number, flags: number): Maybe<number> {
		const p = this.#pathPart(path);
		if (typeof p === "number") return p;
		if (!this.#arena.ok(ptr, 144, true)) return -EFAULT;
		return this.#sys(NR.newfstatat, [dirfd, p, { len: 128, out: (b) => this.#putStat(ptr, b) }, flags]);
	}
	#fcntl(fd: number, cmd: number, arg: bigint): Maybe<number> {
		const spec = FCNTL[cmd];
		let part: Part | undefined = spec ? undefined : Number(BigInt.asIntN(32, arg));
		if (spec) {
			const ptr = Number(BigInt.asUintN(32, arg)), len = Number(spec.slice(1));
			part = spec[0] === "<" ? this.#in(ptr, len) : this.#out(ptr, len, spec[0] === "=");
			if (!part || !ptr) return -EFAULT;
		}
		if (cmd === F_SETFL) part = swapFlags((part as number) & ~O_LARGEFILE);
		return then(this.#sys(NR.fcntl, [fd, cmd, part!]), (r) => {
			if (r === -ENOSYS) return (this.#debug(`fcntl command ${cmd}`), -EINVAL);
			return cmd === F_GETFL && r >= 0 ? swapFlags(r) : r;
		});
	}
	#ioctl(fd: number, cmd: number, arg: number): Maybe<number> {
		cmd >>>= 0;
		const spec = IOCTL[cmd];
		let part: Part | undefined = arg;
		if (spec) {
			const len = Number(spec.slice(1));
			part = !arg ? undefined : spec[0] === "<" ? this.#in(arg, len) : this.#out(arg, len, spec[0] === "=");
		}
		const known = !!spec || IOCTL_NUMBER.has(cmd);
		if (known && part !== undefined) return then(this.#sys(NR.ioctl, [fd, cmd, part]), (r) => r === -ENOSYS ? -ENOTTY : r);
		// EBADF comes before all else.
		return then(this.#sys(NR.fcntl, [fd, 1, 0]), (r) => {
			if (r < 0) return r;
			if (known) return -EFAULT;
			this.#debug(`ioctl 0x${cmd.toString(16)}`);
			return -ENOTTY;
		});
	}
	/** utimes' and futimesat's timevals. */
	#utimes(dirfd: number, path: number, tv: number): Maybe<number> {
		const p = this.#pathPart(path);
		if (typeof p === "number") return p;
		if (!tv) return this.#sys(NR.utimensat, [dirfd, p, { len: 32 }, 0]);
		if (!this.#arena.ok(tv, 32, false)) return -EFAULT;
		const ts = new BigInt64Array(4);
		for (let i = 0; i < 4; i++) ts[i] = this.#dv.getBigInt64(tv + i * 8, true) * (i & 1 ? 1000n : 1n);
		return this.#sys(NR.utimensat, [dirfd, p, { len: 32, in: [new Uint8Array(ts.buffer)] }, 0]);
	}

	// ---- Sockets ----

	#sendto(fd: number, buf: number, len: number, flags: number, addr: number, alen: number): Maybe<number> {
		if (!this.#arena.ok(buf, len, false)) return -EFAULT;
		const name = this.#in(addr, addr ? alen : 0);
		if (!name || alen > 65536) return alen > 65536 ? -EINVAL : -EFAULT;
		const send = (at: number): Maybe<number> => {
			const n = Math.min(len - at, MESSAGE);
			const data = this.#u8.subarray(buf + at, buf + at + n);
			return then(this.#sys(NR.sendto, [fd, { len: n, in: [data] }, n, flags, name, addr ? alen : 0]), (r) =>
				r < 0 ? at || r : r === n && at + n < len ? send(at + n) : at + r);
		};
		return send(0);
	}
	#recvfrom(fd: number, buf: number, len: number, flags: number, addr: number, alen: number): Maybe<number> {
		if (!this.#arena.ok(buf, len, true)) return -EFAULT;
		let room = 0;
		if (addr && alen) {
			if (!this.#arena.ok(alen, 4, true)) return -EFAULT;
			room = this.#dv.getInt32(alen, true);
			if (room < 0) return -EINVAL;
			room = Math.min(room, 128);
			if (!this.#arena.ok(addr, room, true)) return -EFAULT;
		}
		const recv = (at: number): Maybe<number> => {
			const n = Math.min(len - at, MESSAGE);
			const size = new Uint8Array(new Uint32Array([room]).buffer);
			return then(this.#sys(NR.recvfrom, [fd, { len: n, out: (b) => this.#u8.set(b, buf + at) }, n, flags,
				addr && alen ? { len: room, out: (b) => this.#u8.set(b, addr) } : { len: 0 },
				addr && alen ? { len: 4, in: [size], out: (b) => this.#u8.set(b, alen) } : { len: 0 }]), (r) => {
				if (r < 0) return at || r;
				// MSG_WAITALL: kwwasi's may be short.
				return r > 0 && flags & 0x100 && !(flags & 0x42) && at + r < len ? recv(at + r) : at + r;
			});
		};
		return recv(0);
	}
	/** A msghdr (36 bytes: u32 name, namelen, iov, i32 iovlen, 4 bytes, u32 control, controllen, 4 bytes, i32 flags). */
	#msghdr(ptr: number, write: boolean) {
		if (!this.#arena.ok(ptr, 36, write)) return -EFAULT;
		const dv = this.#dv, u32 = (at: number) => dv.getUint32(ptr + at, true);
		const name = u32(0), control = u32(20), controllen = u32(24);
		if (name && u32(4) > 0x7fffffff) return -EINVAL;
		const namelen = name ? Math.min(u32(4), 128) : 0;
		if (u32(12) > 1024) return -EMSGSIZE;
		const iovs = this.#iovs(u32(8), u32(12), write);
		if (typeof iovs === "number") return iovs;
		const size = iovs.reduce((s, [, l]) => s + l, 0);
		if (!this.#arena.ok(name, namelen, write) || (control && !this.#arena.ok(control, controllen, write))) return -EFAULT;
		return { name, namelen, iovs, size, control, controllen };
	}
	#sendmsg(fd: number, ptr: number, flags: number): Maybe<number> {
		const m = this.#msghdr(ptr, false);
		if (typeof m === "number") return m;
		if (m.controllen > 65536) return -EINVAL;
		const send = (at: number): Maybe<number> => {
			const u8 = this.#u8, data: Uint8Array[] = [];
			let size = 0, skip = at;
			for (const [p, l] of m.iovs) {
				const from = Math.min(l, skip), take = Math.min(l - from, MESSAGE - size);
				skip -= from;
				if (take) data.push(u8.subarray(p + from, p + from + take));
				size += take;
			}
			// The control goes with the first part.
			return then(this.#sys(NR.sendmsg, [fd, m.name ? { len: m.namelen, in: [u8.subarray(m.name, m.name + m.namelen)] } : { len: 0 }, { len: size, in: data },
				m.control && !at ? { len: m.controllen, in: [u8.subarray(m.control, m.control + m.controllen)] } : { len: 0 }, flags]), (r) =>
				r < 0 ? at || r : r === size && at + size < m.size ? send(at + size) : at + r);
		};
		return send(0);
	}
	#recvmsg(fd: number, ptr: number, flags: number): Maybe<number> {
		const m = this.#msghdr(ptr, true);
		if (typeof m === "number") return m;
		return this.#sys(NR.recvmsg, [fd, m.name ? { len: m.namelen, out: (b) => this.#u8.set(b, m.name) } : { len: 0 }, { len: Math.min(m.size, MESSAGE), out: (b) => {
			let at = 0;
			for (const [p, l] of m.iovs) {
				if (at >= b.length) break;
				this.#u8.set(b.subarray(at, at + l), p);
				at += l;
			}
		} }, m.control ? { len: Math.min(m.controllen, 65536), out: (b) => this.#u8.set(b, m.control) } : { len: 0 }, { len: 12, out: (b) => {
			const v = new DataView(b.buffer, b.byteOffset, b.byteLength), dv = this.#dv;
			if (m.name) dv.setUint32(ptr + 4, v.getUint32(0, true), true);
			dv.setUint32(ptr + 24, v.getUint32(4, true), true);
			dv.setUint32(ptr + 32, v.getUint32(8, true), true);
		} }, flags]);
	}

	// ---- mmap ----

	/** One thread at a time changes mappings: `f` with the lock. */
	*#mm<T>(f: () => Task<T>): Task<T> {
		this.#arena.lockMaps();
		try {
			return yield* f();
		} finally {
			this.#arena.unlockMaps();
		}
	}
	/** Fill [ptr, ptr + len) from the stand-in process's mapping at `at`; what is past the file's end stays as it is. */
	*#fill(at: number, ptr: number, len: number): Task<number> {
		for (let done = 0; done < len;) {
			const r: Reply = yield this.#h.call(R_MREAD, new Enc().u64(BigInt(at + done)).u32(Math.min(CHUNK, len - done)));
			if (r.linux) return -r.linux;
			if (!r.data.length) break;
			this.#u8.set(r.data, ptr + done);
			done += r.data.length;
		}
		return 0;
	}
	#unmapThere(at: number, len: number): Maybe<number> {
		return this.#simple(R_MUNMAP, new Enc().u64(BigInt(at)).u64(BigInt(len)));
	}
	*#mmap(addr: number, len: number, prot: number, flags: number, fd: number, off: bigint): Task<number> {
		const n = Math.ceil(len / PAGE), shared = (flags & 15) === 1 || (flags & 15) === 3, anon = !!(flags & 0x20);
		if (!len || (!shared && (flags & 15) !== 2) || off % BigInt(PAGE) || off < 0n) return -EINVAL;
		let page: number | undefined;
		if (flags & 0x100010) {
			// MAP_FIXED (NOREPLACE): within the arena only; below are the program's own data and stack.
			if (addr % PAGE) return -EINVAL;
			page = addr / PAGE;
			if (page < this.#arena.base) return (this.#debug("mmap with MAP_FIXED below the arena"), -ENOMEM);
			if (!(flags & 0x10) && !this.#arena.isFree(page, n)) return -17; // EEXIST
		}
		const env = !anon && fd === ENV_FD ? this.#envFile() : undefined;
		// The stand-in process's: also whether the kernel would do it.
		let at = 0, writable = false;
		const there = !env && (!anon || (shared && n <= SHARED_PAGES));
		if (there) {
			const r: Reply = yield this.#h.call(R_MMAP, new Enc().u32(fd).u32(prot).u32((shared ? 1 : 2) | (flags & 0x20)).u64(off).u64(BigInt(n * PAGE)));
			if (r.linux) return -r.linux;
			at = Number(this.#reply(r).getBigUint64(0, true));
			writable = this.#reply(r).getUint32(8, true) !== 0;
		} else if (shared) this.#debug("a large shared anonymous mapping: not shared with forked children");
		// What a fixed one replaces stays taken: another thread's mapping cannot come between.
		if (page !== undefined && flags & 0x10) yield* this.#munmap(addr, len, { keep: true });
		page = this.#arena.take(n, prot, page, !(flags & 0x10));
		const ptr = page * PAGE;
		let shadow = 0, err = page < 0 ? -ENOMEM : 0;
		if (err && flags & 0x10) this.#arena.free(addr / PAGE, n);
		if (env) this.#u8.set(env.subarray(Number(off), Number(off) + len), ptr);
		if (!there) return err || ptr;
		if (!err && !anon) err = yield* this.#fill(at, ptr, n * PAGE);
		if (!err && shared && writable && prot & 2 && (shadow = this.#shadow(page, n)) < 0) err = -ENOMEM;
		if (!err && !this.#arena.putMap({ page, n, at, shadow, shared, writable })) err = -ENOMEM;
		if (err) {
			if (page >= 0) this.#arena.free(page, n);
			if (shadow > 0) this.#arena.free(shadow, n);
			yield this.#unmapThere(at, n * PAGE);
		}
		return err || ptr;
	}
	/** Pages with a copy of [page, page + n), or -1. */
	#shadow(page: number, n: number): number {
		const p = this.#arena.take(n, 0);
		if (p > 0) this.#u8.copyWithin(p * PAGE, page * PAGE, (page + n) * PAGE);
		return p;
	}
	/** Send the bytes that the program changed in a shared mapping's pages [page, page + n). */
	*#writeBack(m: FileMap, page: number, n: number): Task<number> {
		if (!m.shadow) return 0;
		const from = Math.max(page, m.page), end = Math.min(page + n, m.page + m.n);
		let runs: Array<[number, number]> = [], data: Uint8Array[] = [], bytes = 0;
		const send = (): Maybe<number> => {
			const req = new Enc(8 + runs.length * 12).u32(runs.length);
			for (const [at, len] of runs) req.u64(BigInt(at)).u32(len);
			const r = this.#simple(R_MWRITE, req, data);
			runs = [];
			data = [];
			bytes = 0;
			return r;
		};
		let err = 0;
		for (let p = from; p < end; p++) {
			const copy = (m.shadow + p - m.page) * PAGE;
			if (this.#same(p * PAGE, copy)) continue;
			// As it is now: another thread may go on changing it.
			const now = this.#u8.slice(p * PAGE, (p + 1) * PAGE), was = this.#u8.subarray(copy, copy + PAGE);
			for (let i = 0; i < PAGE; i++) {
				if (now[i] === was[i]) continue;
				const start = i;
				while (i < PAGE && now[i] !== was[i]) i++;
				runs.push([m.at + (p - m.page) * PAGE + start, i - start]);
				data.push(now.subarray(start, i));
				bytes += i - start;
			}
			was.set(now);
			if (bytes > CHUNK / 2 || runs.length > 16384) err = (yield send()) || err;
		}
		return runs.length ? (yield send()) || err : err;
	}
	/** Are the pages at `a` and `b` the same? */
	#same(a: number, b: number): boolean {
		const x = new Int32Array(this.#h.memory.buffer as ArrayBuffer, a, PAGE / 4), y = new Int32Array(this.#h.memory.buffer as ArrayBuffer, b, PAGE / 4);
		for (let i = 0; i < PAGE / 4; i++) if (x[i] !== y[i]) return false;
		return true;
	}
	/** Bring a shared mapping's pages [page, page + n) together with the stand-in process's: the program's changes there, then others' here. */
	*#sync(m: FileMap, page: number, n: number): Task<number> {
		if (!m.shared) return 0;
		const err = yield* this.#writeBack(m, page, n);
		const from = Math.max(page, m.page), len = (Math.min(page + n, m.page + m.n) - from) * PAGE;
		for (let done = 0; done < len;) {
			const r: Reply = yield this.#h.call(R_MREAD, new Enc().u64(BigInt(m.at + (from - m.page) * PAGE + done)).u32(Math.min(CHUNK, len - done)));
			if (r.linux || !r.data.length) return err || -r.linux;
			const there = r.data, u8 = this.#u8, mem = from * PAGE + done, was = m.shadow ? (m.shadow + from - m.page) * PAGE + done : mem;
			const words = there.byteOffset % 4 ? undefined : new Int32Array(there.buffer, there.byteOffset, there.length >> 2), old = new Int32Array(u8.buffer, was, there.length >> 2);
			for (let i = 0; i < there.length; i++) {
				if (words && i % 4 === 0) while (i >> 2 < words.length && words[i >> 2] === old[i >> 2]) i += 4;
				if (i >= there.length || there[i] === u8[was + i]) continue;
				// What the program changed since it was sent goes there next time.
				if (u8[mem + i] === u8[was + i]) u8[mem + i] = there[i]!;
				u8[was + i] = there[i]!;
			}
			done += there.length;
		}
		return err;
	}
	/** The shared mappings, around a call of SYNCS. */
	#syncAll(): Task<void> {
		return this.#mm(function* (this: Wali) {
			let pages = SYNC_PAGES;
			for (const m of this.#arena.maps()) if (m.shared && (pages -= m.n) >= 0) yield* this.#sync(m, m.page, m.n);
			if (pages < 0) this.#debug("large shared mappings: what other processes write there is seen at msync only");
		}.bind(this));
	}
	/** Every shared mapping, before the program ends, forks or is replaced. */
	*#writeBackAll(): Task<void> {
		for (const m of this.#arena.maps()) yield* this.#writeBack(m, m.page, m.n);
	}
	/** `keep`: the pages stay taken, for what replaces them. `moved`: the stand-in process's mapping of them is gone already. */
	*#munmap(addr: number, len: number, how: { keep?: boolean; moved?: boolean } = {}): Task<number> {
		if (addr % PAGE || !len) return -EINVAL;
		const page = addr / PAGE, n = Math.ceil(len / PAGE), end = page + n;
		for (const m of this.#arena.maps(page, n)) {
			const from = Math.max(page, m.page), to = Math.min(end, m.page + m.n);
			if (!how.moved) {
				yield* this.#writeBack(m, page, n);
				yield this.#unmapThere(m.at + (from - m.page) * PAGE, (to - from) * PAGE);
			}
			if (m.shadow) this.#arena.free(m.shadow + from - m.page, to - from);
			// What stays: the pages before, those after, or none.
			const after = m.page + m.n - to;
			const cut = (p: number, k: number) => ({ ...m, page: p, n: k, at: m.at + (p - m.page) * PAGE, shadow: m.shadow && m.shadow + p - m.page });
			this.#arena.putMap(from > m.page ? cut(m.page, from - m.page) : after ? cut(to, after) : { ...m, n: 0 });
			if (from > m.page && after && !this.#arena.putMap({ ...cut(to, after), slot: undefined })) this.#debug("too many mappings: the second part of one cut in two is no longer written back");
		}
		if (!how.keep) this.#arena.free(page, n);
		return 0;
	}
	*#mremap(addr: number, oldLen: number, newLen: number, flags: number, to: number): Task<number> {
		if (addr % PAGE || !newLen || flags & ~7 || (flags & 6 && !(flags & 1)) || (flags & 2 && to % PAGE)) return -EINVAL;
		const page = addr / PAGE, n = Math.ceil(oldLen / PAGE), want = Math.ceil(newLen / PAGE);
		if (flags & 4 && want !== n) return -EINVAL;
		if (page < this.#arena.base || !n || !this.#arena.mapped(page, n)) return -EFAULT;
		const maps = this.#arena.maps(page, n), file = maps[0], prot = this.#arena.prot(page);
		if (file && (maps.length > 1 || file.page > page || file.page + file.n < page + n)) return -EFAULT;
		if (want <= n && !(flags & 6)) {
			if (want < n) yield* this.#munmap(addr + want * PAGE, (n - want) * PAGE);
			return addr;
		}
		if (!file && !(flags & 6) && this.#arena.take(want - n, prot, page + n, true) >= 0) return addr;
		if (!(flags & 1)) return -ENOMEM;
		const same = Math.min(n, want);
		if (flags & 2) {
			if (to / PAGE < this.#arena.base || (to < addr + n * PAGE && addr < to + want * PAGE)) return -EINVAL;
			yield* this.#munmap(to, want * PAGE, { keep: true });
		}
		const dest = this.#arena.take(want, prot, flags & 2 ? to / PAGE : undefined);
		if (dest < 0) {
			if (flags & 2) this.#arena.free(to / PAGE, want);
			return -ENOMEM;
		}
		this.#u8.copyWithin(dest * PAGE, addr, addr + same * PAGE);
		if (file) {
			yield* this.#writeBack(file, page, n);
			const from = file.at + (page - file.page) * PAGE;
			const r: Reply = yield this.#h.call(R_MREMAP, new Enc().u64(BigInt(from)).u64(BigInt(n * PAGE)).u64(BigInt(want * PAGE)).u32(flags & 5));
			if (r.linux) {
				this.#arena.free(dest, want);
				return -r.linux;
			}
			const at = Number(this.#reply(r).getBigUint64(0, true));
			if (want > n) yield* this.#fill(at + n * PAGE, (dest + n) * PAGE, (want - n) * PAGE);
			const shadow = file.shadow ? this.#shadow(dest, want) : 0;
			if (flags & 4) yield* this.#fill(from, addr, n * PAGE);
			else yield* this.#munmap(addr, n * PAGE, { moved: true });
			if (shadow < 0 || !this.#arena.putMap({ page: dest, n: want, at, shadow, shared: file.shared, writable: file.writable })) this.#debug("no room to keep a moved mapping: it is no longer written back");
		} else if (flags & 4) this.#u8.fill(0, addr, addr + n * PAGE); // MREMAP_DONTUNMAP
		else yield* this.#munmap(addr, n * PAGE);
		return dest * PAGE;
	}
	*#mprotect(addr: number, len: number, prot: number): Task<number> {
		if (addr % PAGE) return -EINVAL;
		if (!len) return 0;
		const page = addr / PAGE, n = Math.ceil(len / PAGE);
		if (!addr || !this.#arena.mapped(page, n)) return -ENOMEM;
		if (prot & 2) {
			const maps = this.#arena.maps(page, n).filter((m) => m.shared);
			if (maps.some((m) => !m.writable)) return -EACCES;
			// It will be written: from here on there is something to compare with.
			for (const m of maps) {
				if (m.shadow) continue;
				const shadow = this.#shadow(m.page, m.n);
				if (shadow < 0) return -ENOMEM;
				this.#arena.putMap({ ...m, shadow });
			}
		}
		this.#arena.protect(page, n, prot);
		return 0;
	}
	*#msync(addr: number, len: number, flags: number): Task<number> {
		if (addr % PAGE || flags & ~7 || (flags & 5) === 5) return -EINVAL;
		const page = addr / PAGE, n = Math.ceil(len / PAGE);
		let r = 0;
		for (const m of this.#arena.maps(page, n)) {
			r = (yield* this.#sync(m, page, n)) || r;
			const from = Math.max(page, m.page), to = Math.min(page + n, m.page + m.n);
			if (flags & 4 && m.shared && !r) r = yield this.#simple(R_MSYNC, new Enc().u64(BigInt(m.at + (from - m.page) * PAGE)).u64(BigInt((to - from) * PAGE)).u32(4));
		}
		return r || (this.#arena.mapped(page, n) ? 0 : -ENOMEM);
	}
	*#madvise(addr: number, len: number, advice: number): Task<number> {
		if (addr % PAGE || !((advice >= 0 && advice <= 4) || (advice >= 8 && advice <= 25) || advice === 100 || advice === 101)) return -EINVAL;
		const page = addr / PAGE, n = Math.ceil(len / PAGE);
		if (!this.#arena.mapped(page, n)) return -ENOMEM;
		// MADV_DONTNEED: private pages are as new (the program's own data below the arena, which came from its file, stays).
		if (advice === 4 && page >= this.#arena.base) {
			let at = page;
			for (const m of this.#arena.maps(page, n).sort((a, b) => a.page - b.page)) {
				const from = Math.max(page, m.page), to = Math.min(page + n, m.page + m.n);
				this.#u8.fill(0, at * PAGE, from * PAGE);
				at = to;
				if (m.shared) continue;
				this.#u8.fill(0, from * PAGE, to * PAGE);
				yield* this.#fill(m.at + (from - m.page) * PAGE, from * PAGE, (to - from) * PAGE);
			}
			this.#u8.fill(0, at * PAGE, addr + n * PAGE);
		}
		return 0;
	}

	// ---- The start: arguments and the environment ----

	#envDone = false;
	#envAt = 0;
	#env: Uint8Array | undefined;
	/** The environment as libc reads it from a file: a line each, so a variable with a newline cannot be there. */
	#envFile(): Uint8Array {
		if (!this.#env) {
			const vars = this.#h.env.filter((v) => !v.includes(10) || (this.#debug(`${utf8d.decode(v).split("=")[0]} has a newline, which WALI's environment file cannot hold: left out`), false));
			this.#env = new Uint8Array(vars.reduce((n, v) => n + v.length + 1, 0));
			let at = 0;
			for (const v of vars) {
				this.#env.set(v, at);
				at += v.length;
				this.#env[at++] = 10;
			}
		}
		return this.#env;
	}
	/** Is it the path that __get_init_envfile() gave, which exists only until libc has closed it? */
	#isEnv(path: number): boolean {
		if (this.#envDone || !path) return false;
		const s = this.#path(path);
		return typeof s !== "number" && s.length === ENV_PATH.length && s.every((c, i) => c === ENV_PATH[i]);
	}

	// ---- The stack: fork, setjmp and longjmp, by Asyncify ----

	/** The stacks of wasm this thread runs: its own, and those of the signal handlers on it. */
	#roots: number[] = [];
	#rootId = 0;
	#unwinding: { fork: true } | { jump: number; mask: boolean } | undefined;
	/** What the import that is rewound to returns. */
	#rewound: Num = 0;
	/** Asyncify's buffer in the program's memory. */
	#buf = 0;
	#jumps = new Map<number, Jump>();
	#jumpId = 0;
	#thread: { tid: number; arg: number; fn: number } | undefined;
	/** A thread other than the program's first (a forked child has only that one). */
	#other = false;

	#globals(): Array<[string, number | bigint]> {
		return Object.keys(this.#ex).filter((k) => k.startsWith(GLOBAL)).map((k) => [k, (this.#ex[k] as WebAssembly.Global).value]);
	}
	#setGlobals(g: Array<[string, number | bigint]>): void {
		for (const [k, v] of g) (this.#ex[k] as WebAssembly.Global).value = v;
	}
	/** Call `fn`, a function of the program's, on a stack of its own, which can be unwound: again after each fork, setjmp and longjmp in it. */
	*#root(fn: (...a: number[]) => unknown, args: number[], rewind = false): Task<void> {
		const id = ++this.#rootId, ex = this.#ex;
		// On the message path the handler's imports suspend too, so it needs a suspender of its own.
		const f = this.#h.sync ? fn : WebAssembly.promising(fn as never) as (...a: number[]) => unknown;
		this.#roots.push(id);
		try {
			if (rewind) ex.asyncify_start_rewind(this.#buf);
			for (;;) {
				try {
					yield f(...args);
				} catch (e) {
					if (!(e instanceof Longjmp) || e.jump.root !== id) throw e;
					const { stack, globals, mask } = e.jump;
					this.#u8.set(stack, this.#buf + 8);
					this.#dv.setUint32(this.#buf, this.#buf + 8 + stack.length, true);
					this.#setGlobals(globals);
					if (mask !== undefined) yield* this.#setMask(mask);
					this.#rewound = e.val || 1;
					ex.asyncify_start_rewind(this.#buf);
					continue;
				}
				const op = this.#unwinding;
				if (!op) return;
				this.#unwinding = undefined;
				ex.asyncify_stop_unwind();
				if ("fork" in op) this.#rewound = BigInt(yield* this.#mm(() => this.#fork()));
				else {
					yield* this.#saveJump(id, op.jump, op.mask);
					this.#rewound = 0;
				}
				ex.asyncify_start_rewind(this.#buf);
			}
		} finally {
			this.#roots.pop();
		}
	}
	/** Is the stack being rewound to this import? Then it is there now, and returns #rewound. */
	#rewinding(): boolean {
		if (this.#ex.asyncify_get_state?.() !== 2) return false;
		this.#ex.asyncify_stop_rewind();
		return true;
	}
	/** Unwind the stack once the import returns; #root() goes on with `op`. False: no memory for it. */
	#unwind(op: { fork: true } | { jump: number; mask: boolean }): boolean {
		if (!this.#buf) {
			const p = this.#arena.take(ASYNCIFY_BYTES / PAGE, 3);
			if (p < 0) return false;
			this.#buf = p * PAGE;
		}
		this.#unwinding = op;
		this.#dv.setUint32(this.#buf, this.#buf + 8, true);
		this.#dv.setUint32(this.#buf + 4, this.#buf + ASYNCIFY_BYTES, true);
		this.#ex.asyncify_start_unwind(this.#buf);
		return true;
	}
	#stackBytes(): Uint8Array {
		return this.#u8.slice(this.#buf + 8, this.#dv.getUint32(this.#buf, true));
	}
	*#saveJump(root: number, addr: number, withMask: boolean): Task<void> {
		const sp = Number((this.#ex[STACK] as WebAssembly.Global | undefined)?.value ?? 0);
		// Those whose function has returned, and the one this replaces. (A jmp_buf may have been copied: the id is in it, bash does that.)
		for (const [id, j] of this.#jumps) if (j.root === root && (j.sp < sp || (j.addr === addr && j.sp === sp))) this.#jumps.delete(id);
		const id = ++this.#jumpId;
		this.#jumps.set(id, { id, root, addr, sp, stack: this.#stackBytes(), globals: this.#globals(), mask: withMask ? yield* this.#currentMask() : undefined });
		this.#dv.setUint32(addr, JUMP_MAGIC, true);
		this.#dv.setUint32(addr + 4, id, true);
	}
	#setjmp(addr: number, mask: boolean): number {
		if (this.#rewinding()) return Number(this.#rewound);
		if (!this.#ex.asyncify_start_unwind) this.#debug("setjmp without Asyncify (WasiExecOptions.wali.asyncify): a longjmp will end the program");
		else this.#unwind({ jump: addr >>> 0, mask });
		return 0;
	}
	#longjmp(addr: number, val: number): never {
		addr >>>= 0;
		const j = this.#dv.getUint32(addr, true) === JUMP_MAGIC ? this.#jumps.get(this.#dv.getUint32(addr + 4, true)) : undefined;
		if (!j) throw new Error(this.#ex.asyncify_start_unwind ? "longjmp to a setjmp whose function has returned" : "longjmp in a module without Asyncify (WasiExecOptions.wali.asyncify)");
		if (!this.#roots.includes(j.root)) throw new Error("longjmp into a signal handler that has returned");
		throw new Longjmp(j, val);
	}
	/** SYS_fork: unwinds, and #fork() does it. */
	#forkCall(): bigint {
		if (this.#rewinding()) return BigInt(this.#rewound);
		if (!this.#ex.asyncify_start_unwind) this.#debug("fork without Asyncify (WasiExecOptions.wali.asyncify): ENOSYS");
		else if (this.#roots.length > 1) this.#debug("fork in a signal handler: ENOSYS");
		else return this.#unwind({ fork: true }) ? 0n : BigInt(-ENOMEM);
		return BigInt(-ENOSYS);
	}
	*#fork(): Task<number> {
		const root = this.#roots[0]!, h = this.#h;
		yield* this.#writeBackAll();
		const r: Reply = yield h.call(R_FORK, new Enc());
		if (r.linux) return -r.linux;
		const pid = this.#reply(r).getUint32(0, true);
		// The unwound stack is in the memory that is copied now. The arena's lock is free: this thread does not hold it, and no other goes on in the child.
		try {
			const from = this.#u8;
			/** What another thread changed since is this program's to write back, not the child's. */
			const clean = (u8: Uint8Array, state: SharedArrayBuffer | ArrayBuffer) => {
				const words = new Int32Array(state as ArrayBuffer);
				words[S_LOCK] = words[S_MM] = 0;
				// None of the parent's threads is in the child.
				if (words[S_FLAGS]) u8.fill(0, words[S_FLAGS]! * PAGE, (words[S_FLAGS]! + 1) * PAGE);
				for (const m of this.#arena.maps()) if (m.shadow) u8.copyWithin(m.shadow * PAGE, m.page * PAGE, (m.page + m.n) * PAGE);
			};
			const fork: WaliFork = {
				globals: this.#globals(), unwound: this.#buf, mask: this.#mask, altStack: this.#altStack, thread: this.#thread,
				jumps: [...this.#jumps.values()].filter((j) => j.root === root).map((j) => ({ ...j, root: 1 })),
			};
			if (h.sync) {
				const { memory, state } = makeRoom(from, this.#start.state as SharedArrayBuffer, this.#start.max);
				clean(new Uint8Array(memory.buffer), state);
				h.forked(pid, state, fork, memory);
			} else {
				const state = (this.#start.state as ArrayBuffer).slice();
				fork.image = from.slice();
				clean(fork.image, state);
				h.forked(pid, state, fork);
			}
		} catch (e) {
			this.#debug(`fork: no copy of the memory: ${(e as Error)?.message ?? e}`);
			h.forked(pid, new ArrayBuffer(0), undefined);
			return -ENOMEM;
		}
		return pid;
	}
	*#execve(path: number, argv: number, envp: number): Task<number> {
		const s = this.#path(path);
		if (typeof s === "number") return s;
		const req = new Enc().str(s);
		for (const list of [argv, envp]) {
			const strs: Uint8Array[] = [];
			for (let p = list, total = 0; p; p += 4) {
				if (!this.#arena.ok(p, 4, false)) return -EFAULT;
				const at = this.#dv.getUint32(p, true);
				if (!at) break;
				const str = this.#path(at);
				if (typeof str === "number") return str === -ENAMETOOLONG ? -E2BIG : str;
				strs.push(str);
				if ((total += str.length) > 2 << 20) return -E2BIG;
			}
			req.u32(strs.length);
			for (const x of strs) req.str(x);
		}
		yield* this.#mm(() => this.#writeBackAll());
		// kwwasi replies to one that failed only: else the owner does, once the connection is closed.
		const r: number = yield this.#simple(R_EXEC, req);
		return r === -EXECED ? this.#h.exit(0) : r;
	}
	*#exit(code: number): Task<number> {
		yield* this.#mm(() => this.#writeBackAll());
		return this.#h.exit(code);
	}
	/** SYS_exit: this thread only. */
	*#exitThread(code: number): Task<number> {
		const w = this.#arena.words;
		if (this.#other) {
			if (Atomics.sub(w, S_LIVE, 1) === 1 && Atomics.load(w, S_MAIN_GONE)) return yield* this.#exit(code);
			throw new ThreadExit();
		}
		if (!Atomics.load(w, S_LIVE)) return yield* this.#exit(code);
		// The program's own thread: the others go on, and the last ends the program.
		Atomics.store(w, S_MAIN_GONE, 1);
		for (;;) {
			Atomics.wait(w, S_MAIN_GONE, 1, 20);
			if (this.#due()) yield* this.#deliver();
		}
	}
	#spawn(fn: number, arg: number): number {
		if (!this.#h.sync) return (this.#debug("threads need SharedArrayBuffer"), -EAGAIN);
		const w = this.#arena.words;
		// From now on others may set handlers, and signal this one.
		this.#watchLoops();
		Atomics.store(w, S_THREADS, 1);
		Atomics.add(w, S_LIVE, 1);
		const tid = this.#h.spawn(fn, arg);
		if (tid < 0) Atomics.sub(w, S_LIVE, 1);
		return tid;
	}

	// ---- The imports ----

	#calls(): Record<string, (...a: any[]) => Maybe<Num>> {
		const u = (n: number) => n >>> 0, h = this.#h;
		const out: Record<string, (...a: any[]) => Maybe<Num>> = {};
		for (const [name, spec] of Object.entries(FORWARD)) out[name] = this.#forward(spec);
		const forwarded = { ...out };
		const io = (fd: number, buf: number, n: number, write: boolean, off?: bigint) =>
			drive(this.#io(fd, this.#arena.ok(u(buf), u(n), !write) ? [[u(buf), Math.min(u(n), 0x7ffff000)]] : -EFAULT, write, off));
		/** read() and readv() of the environment's file. */
		const readEnv = (bufs: Array<[number, number]> | number): number => {
			if (typeof bufs === "number") return bufs;
			let n = 0;
			for (const [p, l] of bufs) {
				const part = this.#envFile().subarray(this.#envAt, this.#envAt + l);
				this.#u8.set(part, p);
				this.#envAt += part.length;
				n += part.length;
			}
			return n;
		};
		const env = (fd: number) => fd === ENV_FD && !this.#envDone;
		const put = (ptr: number, f: () => void) => this.#arena.ok(ptr, 16, true) ? (f(), 0) : -EFAULT;
		const tid = () => this.#other ? this.#thread!.tid : h.ids[0]!;
		const wait4 = this.#forward("wait4 i >4 i >144");
		return Object.assign(out, {
			// The environment's file is this side's.
			access: (path: number, mode: number) => this.#isEnv(path) ? 0 : forwarded.access!(path, mode),
			open: (path: number, flags: number, mode: number) => this.#isEnv(path) ? ENV_FD : forwarded.open!(path, flags, mode),
			openat: (fd: number, path: number, flags: number, mode: number) => this.#isEnv(path) ? ENV_FD : forwarded.openat!(fd, path, flags, mode),
			close: (fd: number) => {
				if (env(fd)) return (this.#envDone = true, 0);
				return forwarded.close!(fd);
			},
			fstat: (fd: number, ptr: number) => {
				if (!this.#arena.ok(u(ptr), 144, true)) return -EFAULT;
				if (env(fd)) {
					this.#u8.fill(0, u(ptr), u(ptr) + 144);
					this.#dv.setBigUint64(u(ptr) + 48, BigInt(this.#envFile().length), true);
					return 0;
				}
				return this.#sys(NR.fstat, [fd, { len: 128, out: (b) => this.#putStat(u(ptr), b) }]);
			},
			// Files.
			read: (fd: number, buf: number, n: number) => env(fd) ? readEnv(this.#arena.ok(u(buf), u(n), true) ? [[u(buf), u(n)]] : -EFAULT) : io(fd, buf, n, false),
			write: (fd: number, buf: number, n: number) => io(fd, buf, n, true),
			pread64: (fd: number, buf: number, n: number, off: bigint) => io(fd, buf, n, false, off),
			pwrite64: (fd: number, buf: number, n: number, off: bigint) => io(fd, buf, n, true, off),
			readv: (fd: number, iov: number, n: number) => env(fd) ? readEnv(this.#iovs(u(iov), n, true)) : drive(this.#io(fd, this.#iovs(u(iov), n, true), false)),
			writev: (fd: number, iov: number, n: number) => drive(this.#io(fd, this.#iovs(u(iov), n, false), true)),
			preadv: (fd: number, iov: number, n: number, off: Num) => drive(this.#io(fd, this.#iovs(u(iov), n, true), false, BigInt(off))),
			pwritev: (fd: number, iov: number, n: number, off: Num) => drive(this.#io(fd, this.#iovs(u(iov), n, false), true, BigInt(off))),
			lseek: (fd: number, off: bigint, whence: number) => then(h.call(R_SEEK, new Enc().u32(fd).u32(whence).u64(off)), (r) => r.linux ? -r.linux : this.#reply(r).getBigInt64(0, true)),
			ftruncate: (fd: number, size: bigint) => this.#simple(R_FTRUNCATE, new Enc().u32(fd).u64(size)),
			fsync: (fd: number) => this.#simple(R_FSYNC, new Enc().u32(fd).u32(0)),
			fdatasync: (fd: number) => this.#simple(R_FSYNC, new Enc().u32(fd).u32(1)),
			stat: (path: number, ptr: number) => this.#stat(AT_FDCWD, u(path), u(ptr), 0),
			lstat: (path: number, ptr: number) => this.#stat(AT_FDCWD, u(path), u(ptr), 0x100),
			newfstatat: (fd: number, path: number, ptr: number, flags: number) => this.#stat(fd, u(path), u(ptr), flags),
			fchmodat: (fd: number, path: number, mode: number, flags: number) => {
				if (flags & ~0x1100) return -EINVAL;
				return flags ? -EOPNOTSUPP : this.#fchmodat(fd, path, mode);
			},
			utimensat: (fd: number, path: number, times: number, flags: number) => path ? forwarded.utimensat!(fd, path, times, flags) : this.#futimens(fd, u(times), flags),
			utimes: (path: number, tv: number) => this.#utimes(AT_FDCWD, u(path), u(tv)),
			futimesat: (fd: number, path: number, tv: number) => this.#utimes(fd, u(path), u(tv)),
			fcntl: (fd: number, cmd: number, arg: Num) => this.#fcntl(fd, cmd, BigInt(arg)),
			ioctl: (fd: number, cmd: number, arg: number) => this.#ioctl(fd, cmd, u(arg)),
			dup2: (from: number, to: number) => from === to ? then(this.#sys(NR.fcntl, [from, 1, 0]), (r) => r < 0 ? r : to) : this.#sys(NR.dup3, [from, to, 0]),
			// Waiting.
			poll: (fds: number, n: bigint, ms: number) => this.#poll(u(fds), Number(n), ms < 0 ? undefined : BigInt(ms) * 1000000n),
			select: (n: number, r: number, w: number, e: number, tv: number) => then(this.#select(n, [u(r), u(w), u(e)], u(tv), 1000n), (got) => {
				if (tv && this.#deadline !== undefined && this.#arena.ok(u(tv), 16, true)) this.#putTime(u(tv), this.#deadline - h.now(1), 1000n);
				return got;
			}),
			epoll_create: (size: number) => size > 0 ? this.#sys(NR.epoll_create1, [0]) : -EINVAL,
			epoll_ctl: (ep: number, op: number, fd: number, ptr: number) => {
				if (!ptr) return this.#sys(NR.epoll_ctl, [ep, op, fd, { len: 16 }]);
				if (!this.#arena.ok(u(ptr), 12, false)) return -EFAULT;
				const ev = new Uint8Array(16), v = new DataView(ev.buffer);
				v.setUint32(0, this.#dv.getUint32(u(ptr), true), true);
				v.setBigUint64(8, this.#dv.getBigUint64(u(ptr) + 4, true), true);
				return this.#sys(NR.epoll_ctl, [ep, op, fd, { len: 16, in: [ev] }]);
			},
			epoll_wait: (ep: number, ptr: number, max: number, ms: number) => this.#epollWait(ep, u(ptr), max, ms),
			futex: (a: number, op: number, val: number, t: number, _a2: number, val3: number) => drive(this.#futex(u(a), op, val, u(t), val3)),
			nanosleep: (req: number, rem: number) => this.#nanosleep(u(req), u(rem)),
			clock_nanosleep: (id: number, flags: number, req: number, rem: number) => this.#nanosleep(u(req), u(rem), id, flags),
			// Time.
			clock_gettime: (id: number, ptr: number) => {
				const t = this.#clock(id);
				return t === undefined ? -EINVAL : put(u(ptr), () => this.#putTime(u(ptr), t));
			},
			clock_getres: (id: number, ptr: number) => this.#clock(id) === undefined ? -EINVAL : ptr ? put(u(ptr), () => this.#putTime(u(ptr), id === 5 || id === 6 ? 4000000n : 1n)) : 0,
			gettimeofday: (tv: number, tz: number) => {
				if ((tv && !this.#arena.ok(u(tv), 16, true)) || (tz && !this.#arena.ok(u(tz), 8, true))) return -EFAULT;
				if (tv) this.#putTime(u(tv), h.now(0), 1000n);
				if (tz) this.#dv.setBigUint64(u(tz), 0n, true);
				return 0;
			},
			time: (ptr: number) => {
				const s = h.now(0) / 1000000000n;
				if (ptr) this.#dv.setBigInt64(u(ptr), s, true);
				return s;
			},
			getrandom: (buf: number, len: number, flags: number) => {
				if (flags & ~7 || (flags & 6) === 6) return -EINVAL;
				if (!this.#arena.ok(u(buf), u(len), true)) return -EFAULT;
				h.random(u(buf), u(len));
				return u(len);
			},
			// Sockets.
			sendto: (fd: number, buf: number, len: number, flags: number, addr: number, alen: number) => this.#sendto(fd, u(buf), u(len), flags, u(addr), u(alen)),
			recvfrom: (fd: number, buf: number, len: number, flags: number, addr: number, alen: number) => this.#recvfrom(fd, u(buf), u(len), flags, u(addr), u(alen)),
			sendmsg: (fd: number, msg: number, flags: number) => this.#sendmsg(fd, u(msg), flags),
			recvmsg: (fd: number, msg: number, flags: number) => this.#recvmsg(fd, u(msg), flags),
			setsockopt: (fd: number, level: number, name: number, ptr: number, len: number) => {
				// SO_ATTACH_FILTER's struct has a pointer in it.
				if (level === 1 && (name === 26 || name === 50 || name === 51)) return -ENOPROTOOPT;
				if (len < 0 || len > 65536) return -EINVAL;
				const p = this.#in(u(ptr), len);
				return p ? this.#sys(NR.setsockopt, [fd, level, name, p, len]) : -EFAULT;
			},
			// Memory.
			mmap: (addr: number, len: number, prot: number, flags: number, fd: number, off: bigint) => drive(this.#mm(() => this.#mmap(u(addr), u(len), prot, flags, fd, off))),
			munmap: (addr: number, len: number) => drive(this.#mm(() => this.#munmap(u(addr), u(len)))),
			mremap: (addr: number, old: number, len: number, flags: number, to: number) => drive(this.#mm(() => this.#mremap(u(addr), u(old), u(len), flags, u(to)))),
			mprotect: (addr: number, len: number, prot: number) => drive(this.#mm(() => this.#mprotect(u(addr), u(len), prot))),
			msync: (addr: number, len: number, flags: number) => drive(this.#mm(() => this.#msync(u(addr), u(len), flags))),
			madvise: (addr: number, len: number, advice: number) => drive(this.#mm(() => this.#madvise(u(addr), u(len), advice))),
			brk: () => 0,
			mlock: () => 0, munlock: () => 0, mlockall: () => 0, munlockall: () => 0,
			// The process.
			getpid: () => h.ids[0]!, gettid: tid, set_tid_address: tid,
			sched_yield: () => 0, set_robust_list: () => 0,
			tkill: (t: number, sig: number) => this.#sys(NR.tkill, [t, sig]),
			tgkill: (p: number, t: number, sig: number) => this.#sys(NR.tgkill, [p, t, sig]),
			prctl: (op: number, a: bigint, b: bigint, c: bigint, d: bigint) => {
				const ptr = Number(BigInt.asUintN(32, a));
				let arg: Part | undefined = a;
				if (op === 15) {
					// A name of up to 16 bytes, which may end where the memory does.
					if (!this.#arena.ok(ptr, 1, false)) return -EFAULT;
					const name = new Uint8Array(16);
					name.set(this.#u8.subarray(ptr, ptr + 15));
					arg = { len: 16, in: [name] };
				} else if (op === 16) arg = ptr ? this.#out(ptr, 16) : undefined;
				return arg === undefined ? -EFAULT : then(this.#sys(NR.prctl, [op, arg, b, c, d]), (r) => r === -ENOSYS ? (this.#debug(`prctl ${op}`), -EINVAL) : r);
			},
			wait4: (pid: number, status: number, options: number, usage: number) => {
				if (options & ~0xe000000b) return -EINVAL;
				// __WNOTHREAD, __WALL and __WCLONE: every child is a forked process of this one.
				return wait4(pid, status, options & 11, usage);
			},
			execve: (path: number, argv: number, envp: number) => drive(this.#execve(u(path), u(argv), u(envp))),
			exit: (code: number) => drive(this.#exitThread(code)),
			exit_group: (code: number) => drive(this.#exit(code)),
			// Signals.
			rt_sigaction: (sig: number, act: number, old: number, size: number) => drive(this.#sigaction(sig, u(act), u(old), size)),
			rt_sigprocmask: (how: number, set: number, old: number, size: number) => drive(this.#sigprocmask(how, u(set), u(old), size)),
			rt_sigpending: (ptr: number, size: number) => {
				if (u(size) > 8) return -EINVAL;
				if (!this.#arena.ok(u(ptr), size, true)) return -EFAULT;
				return then(h.call(R_SIGMASK, new Enc().u32(0).u64(0n)), (r) => {
					if (r.linux) return -r.linux;
					this.#u8.set(r.data.subarray(8, 8 + size), u(ptr));
					return 0;
				});
			},
			rt_sigreturn: () => -EPERM,
			rt_sigtimedwait: (set: number, info: number, ts: number, size: number) => this.#sigwait(u(set), u(info), u(ts), size),
			sigaltstack: (ss: number, old: number) => this.#sigaltstack(u(ss), u(old)),
		});
	}
	#fchmodat(fd: number, path: number, mode: number): Maybe<number> {
		const p = this.#pathPart(path >>> 0);
		return typeof p === "number" ? p : this.#sys(NR.fchmodat, [fd, p, mode]);
	}
	/** utimensat() with a NULL path: the descriptor's file. */
	#futimens(fd: number, times: number, flags: number): Maybe<number> {
		const p = this.#in(times, 32);
		return p ? this.#sys(NR.utimensat, [fd, 0, p, flags]) : -EFAULT;
	}
	/** Those that wait with a mask of their own, and see to the handlers themselves (#masked()). */
	#maskedCalls(): Record<string, (...a: any[]) => Maybe<number>> {
		const u = (n: number) => n >>> 0;
		const pause = () => {
			this.#deadline = undefined;
			return this.#ppoll(new Uint8Array(), () => {});
		};
		return {
			ppoll: (fds: number, n: bigint, ts: number, mask: number, size: number) => {
				let ns: bigint | undefined;
				if (ts) {
					const t = this.#time(u(ts));
					if (typeof t === "number") return t;
					ns = t;
				}
				return drive(this.#masked(u(mask), size, () => this.#poll(u(fds), Number(n), ns)));
			},
			pselect6: (n: number, r: number, w: number, e: number, ts: number, sig: number) => {
				if (sig && !this.#arena.ok(u(sig), 16, false)) return -EFAULT;
				const mask = sig ? this.#dv.getUint32(u(sig), true) : 0, size = sig ? Number(this.#dv.getBigUint64(u(sig) + 8, true)) : 0;
				return drive(this.#masked(mask, size, () => this.#select(n, [u(r), u(w), u(e)], u(ts), 1n)));
			},
			epoll_pwait: (ep: number, ptr: number, max: number, ms: number, mask: number, size: number) =>
				drive(this.#masked(u(mask), size, () => this.#epollWait(ep, u(ptr), max, ms))),
			rt_sigsuspend: (mask: number, size: number) => size !== 8 ? -EINVAL : !mask ? -EFAULT : drive(this.#masked(u(mask), size, pause)),
			pause: () => drive(this.#masked(0, 8, pause)),
		};
	}

	/** An import's function around a call: signals before it returns, EINTR or the call again, and an i64. */
	#wrap(name: string, f: (...a: any[]) => Maybe<Num>, own: boolean): (...a: any[]) => Maybe<bigint> {
		const restarts = RESTARTS.has(name), syncs = SYNCS.has(name), self = this;
		const synced = function* (a: any[]): Task<Num> {
			yield* self.#syncAll();
			const r: Num = yield f(...a);
			yield* self.#syncAll();
			return r;
		};
		const guarded = (a: any[]): Maybe<Num> => {
			try {
				if (syncs && self.#arena.words[S_SHARED] && takesTurns(name, a[1])) return drive(synced(a));
				return f(...a);
			} catch (e) {
				if (e instanceof RangeError) return -EFAULT;
				throw e;
			}
		};
		const after = function* (a: any[], first: Maybe<Num>, ask: boolean): Task<Num> {
			let r: Num = yield first;
			// The message path hears of a signal with a reply only: ask, when a program that has handlers made none for a while.
			if (ask) yield self.#h.call(R_SIGMASK, new Enc().u32(0).u64(0n));
			for (;;) {
				if (own || r !== -EINTR) {
					if (self.#due()) yield* self.#deliver();
					return r;
				}
				const did = yield* self.#deliver();
				if (did.ran && !(did.restart && restarts)) return r;
				r = yield guarded(a);
			}
		};
		return (...a) => {
			const outer = this.#deadline;
			this.#deadline = undefined;
			const done = (r: Num) => {
				this.#deadline = outer;
				return BigInt(r);
			};
			const r = guarded(a), ask = !(r instanceof Promise) && this.#quiet();
			return !(r instanceof Promise) && r !== -EINTR && !this.#due() && !ask ? done(r) : then(drive(after(a, r, ask)), done);
		};
	}

	/** The `wali` imports of `module`. */
	imports(module: WebAssembly.Module): WebAssembly.ModuleImports {
		const h = this.#h, args = h.args;
		const calls = this.#calls(), masked = this.#maskedCalls();
		const u8 = () => this.#u8;
		// Answered here, without waiting.
		const plain: Record<string, (...a: any[]) => unknown> = {
			__init: () => 0,
			__deinit: () => 0,
			__cl_get_argc: () => args.length,
			__cl_get_argv_len: (i: number) => args[i]?.length ?? 0,
			__cl_copy_argv: (buf: number, i: number) => {
				const a = args[i];
				if (!a) return -1;
				u8().set(a, buf >>> 0);
				u8()[(buf >>> 0) + a.length] = 0;
				return 0;
			},
			__get_init_envfile: (buf: number, size: number) => {
				if (!this.#envFile().length || size < ENV_PATH.length) return (this.#envDone = true, 0);
				u8().set(ENV_PATH, buf >>> 0);
				return 1;
			},
			__wasm_thread_spawn: (fn: number, arg: number) => this.#spawn(fn >>> 0, arg >>> 0),
			setjmp: (env: number) => this.#setjmp(env, false),
			_setjmp: (env: number) => this.#setjmp(env, false),
			sigsetjmp: (env: number, save: number) => this.#setjmp(env, !!save),
			longjmp: (env: number, val: number) => this.#longjmp(env, val),
			_longjmp: (env: number, val: number) => this.#longjmp(env, val),
			SYS_fork: () => this.#forkCall(),
			SYS_vfork: () => this.#forkCall(),
		};
		const out: WebAssembly.ModuleImports = {};
		for (const { module: mod, name, kind } of WebAssembly.Module.imports(module)) {
			if (mod !== WALI_MODULE || kind !== "function") continue;
			if (plain[name]) {
				out[name] = plain[name] as WebAssembly.ImportValue;
				continue;
			}
			const sys = name.startsWith("SYS_") ? name.slice(4) : "";
			const f: ((...a: any[]) => unknown) | undefined = name === "__proc_exit" ? (code: number) => drive(this.#exit(code))
				: Object.hasOwn(masked, sys) ? this.#wrap(sys, masked[sys]!, true)
				: Object.hasOwn(calls, sys) ? this.#wrap(sys, calls[sys]!, false) : undefined;
			if (f) out[name] = h.sync ? f as WebAssembly.ImportValue : new WebAssembly.Suspending(f as (...a: any[]) => Promise<unknown>) as unknown as WebAssembly.ImportValue;
			else {
				out[name] = () => {
					this.#debug(`${name} is not implemented (ENOSYS)`);
					return sys ? BigInt(-ENOSYS) : 0;
				};
			}
		}
		return out;
	}

	/** Run the program, or its thread, to its end. */
	*run(instance: WebAssembly.Instance): Task<"exit" | "done"> {
		const ex = this.#ex = instance.exports as Record<string, any>, fork = this.#start.fork, t = this.#thread;
		this.#table = ex[TABLE];
		if (fork) this.#setGlobals(fork.globals);
		const fn: ((...a: number[]) => unknown) | null | undefined = t ? this.#table?.get(t.fn) : ex._start;
		if (!fn) throw new Error(`the thread's function, table entry ${t?.fn}, is not there`);
		// The program's own thread waits with it until it sets a handler.
		if (this.#other || (fork && this.#arena.words[S_CAUGHT])) this.#watchLoops();
		try {
			yield* this.#root(fn, t ? [t.tid, t.arg] : [], !!fork);
		} catch (e) {
			if (e instanceof ThreadExit) return "done";
			throw e;
		} finally {
			this.#unwatchLoops();
			this.#arena.leave();
		}
		yield* this.#mm(() => this.#writeBackAll());
		return this.#other ? "done" : "exit";
	}
}

const ASYNCIFY_BYTES = 1 << 20;
const JUMP_MAGIC = 0x4a4d5057;
/** The environment's file (__get_init_envfile), and the descriptor it opens as. */
const ENV_PATH = utf8.encode("/proc/self/wali-environ\0");
const ENV_FD = 0x3fffffff;

/**
 * @internal The program's worker: instantiate and run a module that imports
 * `wali` ("done": a thread that ended, "exit": the program returned from
 * `_start`; SYS_exit_group throws WaliHost.exit()'s).
 */
export async function runWali(host: WaliHost, start: WaliStart, module: WebAssembly.Module): Promise<"exit" | "done"> {
	const wali = new Wali(host, start);
	const instance = await WebAssembly.instantiate(module, { [WALI_MODULE]: wali.imports(module), env: { memory: host.memory } });
	return await drive(wali.run(instance));
}
