// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest's WASI program in a worker of the host whose system calls the
// kernel does itself, in the name of the guest process that it is (prog.ts,
// prog-serve.ts; kernel: arch/wasm/kernel/kwprog.c, KWPROG_IOC_RUN). This is
// the worker's side, and where the layout of the memory between the two is.
//
// The worker (its entry calls serveWasiProgram(), wasi-program.ts) gets a
// "start-direct" message and makes three instances: prog-tramp.wat, whose
// exports the program imports; the program; and prog-shim.wat, which
// implements them with arm64 system calls and has the program's memory and
// one with the channel and the process's window. A request is one round trip: the
// shim writes a call to the channel (CALL), or a few, of which the next is done
// if the one before went as it says, and their input to the window, and calls
// hop(), which counts REQ up, says so and sleeps on REP.
//
// With one CPU the kernel's memory is not shared. The channel is at 0 of a
// small shared one, a copy of the window at WINDOW. hop() rings the bell, a
// word of the machine's that the kernel's thread watches; that thread copies
// the call and the ranges it names to the kernel, the task does it, and the
// thread copies the result back, sets REP to REQ and wakes this one.
//
// On SMP the shim has the kernel's memory, with the channel and the window
// themselves (kwprog.c, struct kw_prog_chan). hop() raises the interrupt on the
// CPU where the task waits (WORD), and the kernel answers by itself. The
// program has no way to that memory: its imports are functions of
// prog-tramp.wat and at most a memory of its own. As this thread outlives the
// order to end it, and the kernel's pages do not, it uses them only inside its
// gate, a word of the host's (OUT, IN), and never again once that is SHUT: by
// wasm_prog_end() (prog-serve.ts), or by this side when it is done.
//
// The program's end is a call too, exit_group(), which nobody waits for:
// EXITED tells the other side that this worker unwinds by itself and can take
// the next program. A trap becomes a write() of kwwasi's message to stderr
// and exit_group(134).
// Universal: no node: imports, no DOM.

import { progKeepWasm, progShimWasm, progTrampWasm } from "./prog-shim.ts";
import { endedBy, threadCpuUs, WASI_MEMORY } from "./wasi-common.ts";

/**
 * @internal The channel, in bytes. Int32 REQ and REP, each in a cache line of
 * its own: the calls made and answered. WORD: the address of the interrupt
 * word to raise, 0 while the task is awake (SMP). STATE: Int32, 0 at first, < 0 an
 * errno: the program cannot begin, and why is said at the window's start, in as
 * many bytes as the first range is long. PAGES: u32, the program's memory at its
 * last call (64 KiB). RANGES: of a request, in[2] and out[2],
 * each a u32 offset from the shim's window and a u32 length, UP_TO_RET: at most
 * what the last call returns. COUNT: u32, the calls of the request, CALLS_MAX at
 * most; FAIL: u32, bit i: the next call is done if call i failed, else if it did
 * not; DONE: u32, the last call that was done. CALL: the calls and their
 * results, each s64 nr, s64 args[6], s64 ret (kwprog.c, struct kw_prog_calls).
 * CLOCK: with one CPU, the kernel's struct kw_prog_clock.
 */
export const REQ = 0, REP = 64, WORD = 68, STATE = 136, PAGES = 140, RANGES = 144, COUNT = 176, FAIL = 180, DONE = 184, CALL = 192, CLOCK = 512, UP_TO_RET = 0x80000000;
/** @internal A call's size, and in it the result. */
export const CALL_BYTES = 64, CALL_RET = 56;
/** @internal */
export const CALLS_MAX = 5, CLOCK_BYTES = 24;
/** @internal STATE: instantiated; its last call is posted, or about to be. */
export const LINKED = 1, EXITED = 2;
/** @internal ... its thread died; its last call may still be under way (SMP: the kernel's KW_PROG_DEAD). */
export const DEAD = 3;
/** @internal The channel's size, and with one CPU where the window's copy is. */
export const WINDOW = 4096;
/** @internal A worker's gate: it may use the kernel's memory, it does, it never will again; it does, and is to shut it then. */
export const OUT = 0, IN = 1, SHUT = 2, LAST = 3;
/** WASM_IRQ_PROG_CALL's bit (kernel asm/irq.h). */
const IRQ_PROG_CALL_BIT = 1 << 16;

/** @internal The program and where things are, for its worker. */
export interface DirectStart {
	t: "start-direct";
	module: WebAssembly.Module;
	/** env.memory's limits when the module imports one. */
	memoryType?: { initial: number; maximum?: number };
	/** argv[0], for messages. */
	name: string;
	/** The channel and the window's copy, shared; or the kernel's. */
	memory: WebAssembly.Memory;
	/** Where the channel is there. */
	channel: number;
	/** One CPU: one Int32, counted up when STATE or REQ changed. */
	bell?: SharedArrayBuffer;
	/** SMP: one Int32, this program's gate. */
	gate?: SharedArrayBuffer;
	/** Where struct kw_prog_clock is in `memory`, 0: the clocks are a call. */
	clock: number;
	/** What makes performance.now() the kernel's clocksource: its thread's timeOrigin, and a Float64 to add (ms). */
	clocksource: { timeOrigin: number; offset: SharedArrayBuffer };
	/** How long to look for an answer before the thread sleeps (us). */
	spinUs: number;
	/** What of the window is the shim's, here and in the process. */
	window: { pa: number; va: bigint; len: number };
	/** struct kwprog_args (uapi/linux/kwprog.h); `pa`: its strings. */
	args: { pa: number; argc: number; argvLen: number; envc: number; envLen: number; cwd: number };
}

const ENOEXEC = 8, ENOMEM = 12;
/** @internal The exit status of a program that trapped, as kwwasi's. */
export const TRAP_STATUS = 134;
/** At most this much of a trap's message (bytes). */
const MESSAGE_MAX = 4096;

/** @internal A program's last words, as kwwasi's. */
export const lastWords = (name: string, why: string): Uint8Array<ArrayBuffer> => {
	const room = new Uint8Array(MESSAGE_MAX);
	return room.subarray(0, new TextEncoder().encodeInto(`kwwasi: ${name}: ${why}\n`, room).written);
};
/** @internal Write a call to the channel at `at`, one that reads at most `len` bytes at the window's start: to be posted yet. */
export function writeCall(buffer: ArrayBufferLike, at: number, nr: 64n | 94n, a0: bigint, a1 = 0n, len = 0): void {
	new BigInt64Array(buffer, at + CALL, 8).set([nr, a0, a1, BigInt(len), 0n, 0n, 0n, 0n]);
	new Uint32Array(buffer, at + RANGES, 10).set([0, len, 0, 0, 0, 0, 0, 0, 1, 0]);
}
/** @internal The result of the call at `at`. */
export const result = (buffer: ArrayBufferLike, at: number): number => Number(new BigInt64Array(buffer, at + CALL, 8)[7]!);
/** @internal */
export const NR_write = 64n, NR_exit_group = 94n;
/** What the engine throws when its stack ended, for its words. */
function stackEnd(): unknown {
	const deeper = (): number => deeper() + 1;
	try {
		return deeper();
	} catch (e) {
		return e;
	}
}

const unbase64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
/** @internal prog-shim.wat. */
export const shimBytes = (): Uint8Array<ArrayBuffer> => unbase64(progShimWasm);
/** @internal prog-keep.wat. */
export const keepBytes = (): Uint8Array<ArrayBuffer> => unbase64(progKeepWasm);
let tramp: WebAssembly.Module | undefined, shim: WebAssembly.Module | undefined;
const trampModule = (): WebAssembly.Module => (tramp ??= new WebAssembly.Module(unbase64(progTrampWasm)));

/**
 * Prog-tramp.wat's functions by the module and the name that a program imports:
 * preview 1's, and preview 0's, whose own variants end in "0"; it has no sock_accept.
 */
function wasiImports<T>(all: Map<string, T>): Record<string, Map<string, T>> {
	const p1 = new Map<string, T>(), p0 = new Map<string, T>();
	for (const [name, fn] of all) {
		if (name.endsWith("0") || name === "table") continue;
		p1.set(name, fn);
		if (name !== "sock_accept") p0.set(name, all.get(`${name}0`) ?? fn);
	}
	return { wasi_snapshot_preview1: p1, wasi_unstable: p0 };
}
let provided: ReturnType<typeof wasiImports> | undefined;
/** @internal Whether a program can import that function here. */
export function isProvided(module: string, name: string): boolean {
	provided ??= wasiImports(new Map(WebAssembly.Module.exports(trampModule()).map((e) => [e.name, true])));
	return Object.hasOwn(provided, module) && provided[module]!.has(name);
}

/** How many waits a spinner goes without a look after one in vain: first, and at most. */
const SKIP_MIN = 8, SKIP_MAX = 1024;
const pause = (Atomics as { pause?: () => void }).pause ?? (() => {});
/**
 * Look for up to `max` ms until `value()` is `n`; false: go to sleep. Less and
 * less often while that is in vain: the call takes long, or the host's cores are
 * busy, where the thread that is to answer may wait for this one's. kwprog.c's
 * kw_prog_spin() is its like.
 */
function spinner(max: number, value: () => number): (n: number) => boolean {
	let skip = 0, penalty = SKIP_MIN;
	return (n) => {
		if (skip) {
			skip--;
			return false;
		}
		const end = performance.now() + max;
		for (let i = 1; value() !== n; i++) {
			pause();
			if (i % 16 || performance.now() < end) continue;
			skip = penalty;
			penalty = Math.min(SKIP_MAX, 2 * penalty);
			return false;
		}
		penalty = Math.max(SKIP_MIN, penalty / 2);
		return true;
	};
}

/** What the shim calls: JavaScript functions of this thread's. */
interface ShimCalls {
	hop(last: number): void;
	enter(): void;
	leave(): void;
	cpu(task: number): number;
	cycles(): number;
}
/**
 * @internal The functions that the shim imports. V8 compiles a wrapper for each
 * type of function and number of parameters that it declares, those with a
 * default too, and may free one twice (prog-serve.ts, keep()): so these are
 * made here only, for a program's worker and for keep(), and are the only
 * JavaScript functions that a program or its shim can call.
 */
export const shimImports = (f: ShimCalls): Record<keyof ShimCalls, WebAssembly.ImportValue> => ({
	hop: (last: number) => f.hop(last),
	enter: () => f.enter(),
	leave: () => f.leave(),
	cpu: (task: number) => f.cpu(task),
	cycles: () => f.cycles(),
});

const constant = (value: number | bigint): WebAssembly.Global =>
	new WebAssembly.Global({ value: typeof value === "bigint" ? "i64" : "i32" } as WebAssembly.GlobalDescriptor, value);

/** @internal Run a program to its end. */
export function runDirect(start: DirectStart): void {
	const { module, memoryType, memory, channel, window, args } = start, { buffer } = memory;
	const ctl = new Int32Array(buffer, channel, WINDOW >> 2), words = new Int32Array(buffer);
	const bell = start.bell && new Int32Array(start.bell), gate = start.gate && new Int32Array(start.gate);
	const req = REQ >> 2, rep = REP >> 2, state = STATE >> 2;
	const ring = () => {
		if (bell) {
			Atomics.add(bell, 0, 1);
			Atomics.notify(bell, 0);
			return;
		}
		// Loaded after REQ or STATE was stored; the task stores WORD, then loads those (kw_prog_changed()).
		const word = Atomics.load(ctl, WORD >> 2) >>> 2;
		if (!word) return;
		Atomics.or(words, word, IRQ_PROG_CALL_BIT);
		Atomics.notify(words, word);
	};
	/**
	 * This thread may use `memory`. An exception (the engine's stack ended)
	 * comes before or after the gate's atomic access, never between that and
	 * `inside`: a builtin is called, and then a variable is set.
	 */
	let inside = !gate;
	const enter = () => {
		if (!gate) return;
		if (Atomics.compareExchange(gate, 0, OUT, IN) !== OUT) throw new Error("unkernel: the program's gate is not open");
		inside = true;
	};
	const leaveTo = (to: number) => {
		if (!gate) return;
		if (Atomics.compareExchange(gate, 0, IN, to) === LAST) Atomics.store(gate, 0, SHUT);
		inside = false;
	};
	const leave = () => leaveTo(OUT);
	/** The program was ended from outside, or this side is done. */
	const shut = () => !!gate && Atomics.load(gate, 0) === SHUT;
	/** The last call is posted: what is left of the program only unwinds, and `memory` is not to be touched. */
	let ended = false;
	const spin = start.spinUs ? spinner(start.spinUs / 1000, () => Atomics.load(ctl, rep)) : undefined;
	const settle = (n: number) => {
		if (spin?.(n)) return;
		for (let at; (at = Atomics.load(ctl, rep)) !== n;) Atomics.wait(ctl, rep, at);
	};
	/** Outside until call `n` is answered: by then the pages may be another's, which it reads, and SHUT the gate. */
	const answered = (n: number) => {
		leave();
		settle(n);
		enter();
	};
	const hop = (last: number): void => {
		const n = (Atomics.load(ctl, req) + 1) | 0;
		// Never from within a call; and nothing comes after the last one.
		if (ended || Atomics.load(ctl, rep) !== Atomics.load(ctl, req)) throw new Error("unkernel: a system call within another");
		// The engine's stack may end in each of these calls (the catch at the end).
		if (last) {
			ctl[PAGES >> 2] = progMemory!.buffer.byteLength / 65536;
			Atomics.store(ctl, state, EXITED);
		}
		Atomics.store(ctl, req, n);
		if (last) ended = true;
		ring();
		if (last) leaveTo(SHUT);
		else answered(n);
	};
	/** A call of this file's own (writeCall()); its result. */
	const call = (...args: [nr: 64n | 94n, a0: bigint, a1?: bigint, len?: number]): number => {
		if (!inside) enter();
		writeCall(buffer, channel, ...args);
		hop(args[0] === NR_exit_group ? 1 : 0);
		return ended ? 0 : result(buffer, channel);
	};

	// As the kernel's threads compute it (wasi.ts, cpu.ts), so that no clock is behind another.
	const originDelta = performance.timeOrigin - start.clocksource.timeOrigin, offset = new Float64Array(start.clocksource.offset);
	const cpu0 = threadCpuUs?.() ?? 0, time0 = performance.now();
	let run: () => void, broken: WebAssembly.Global, progMemory: WebAssembly.Memory | undefined;
	try {
		const { table, ...all } = new WebAssembly.Instance(trampModule()).exports;
		const wasi = Object.fromEntries(Object.entries(wasiImports(new Map(Object.entries(all)))).map(([module, fns]) => [module, Object.fromEntries(fns)]));
		const imported = memoryType && new WebAssembly.Memory(memoryType);
		const program = new WebAssembly.Instance(module, {
			...wasi,
			...(imported ? { [WASI_MEMORY.module]: { [WASI_MEMORY.name]: imported } } : {}),
		} as WebAssembly.Imports).exports;
		progMemory = imported ?? program.memory as WebAssembly.Memory;
		broken = new WebAssembly.Instance((shim ??= new WebAssembly.Module(shimBytes())), {
			hop: {
				memory, channel: constant(channel), clock: constant(start.clock),
				...shimImports({
					hop, enter, leave,
					cycles: () => Math.round((performance.now() + originDelta + offset[0]!) * 1e6),
					// Its task's time is that of its system calls, as a process's system time is. Not more than has passed:
					// with spinUs both threads are busy at once. Without threadCpuUs all time counts.
					cpu: (task) => Math.min(threadCpuUs ? (threadCpuUs() - cpu0) * 1000 + task : Infinity, (performance.now() - time0) * 1e6),
				}),
			},
			prog: { memory: progMemory },
			tramp: { table: table! },
			window: { pa: constant(window.pa), va: constant(window.va), len: constant(window.len) },
			args: {
				pa: constant(args.pa), argc: constant(args.argc), argv_len: constant(args.argvLen), envc: constant(args.envc), env_len: constant(args.envLen),
				cwd: constant(args.cwd),
			},
		} as WebAssembly.Imports).exports.broken as WebAssembly.Global;
		run = program._start as () => void;
	} catch (e) {
		const room = new Uint8Array(MESSAGE_MAX);
		// A LinkError: a WASI import of another type than the shim's. A RangeError: V8 has no room for the memory
		// (what other engines throw then was not looked at; kwwasi takes either errno alike).
		const { written } = new TextEncoder().encodeInto(`${(e as Error)?.message ?? e}`, room);
		if (shut()) return;
		enter();
		new Uint8Array(buffer).set(room.subarray(0, written), window.pa);
		new Uint32Array(buffer, channel + RANGES, 8)[1] = written;
		Atomics.store(ctl, state, e instanceof RangeError ? -ENOMEM : -ENOEXEC);
		ring();
		leaveTo(SHUT);
		return;
	}
	try {
		enter();
		Atomics.store(ctl, state, LINKED);
		ring();
		leave();
		run();
		call(NR_exit_group, 0n);
	} catch (e) {
		if (shut()) return; // it was ended, or it is the shim's trap after proc_exit()
		try {
			if (!inside) enter();
			// The engine's stack may have ended with a call half made: posted, but the bell did not ring;
			ring();
			if (ended) return leaveTo(SHUT);
			Atomics.store(ctl, state, LINKED); // or before it was posted: a last one is none yet.
			answered(Atomics.load(ctl, req));
			for (let words = lastWords(start.name, endedBy(broken.value ? stackEnd() : e)); words.length;) {
				new Uint8Array(buffer).set(words, window.pa);
				const n = call(NR_write, 2n, window.va, words.length);
				if (n <= 0) break;
				words = words.subarray(n);
			}
			call(NR_exit_group, BigInt(TRAP_STATUS));
		} catch (e) {
			if (!shut()) throw e;
		}
	}
}
