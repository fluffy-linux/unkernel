// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest's WASI program in a worker of the host whose system calls the
// kernel does itself, in the name of the guest process that it is (prog.ts,
// Serving; kernel: arch/wasm/kernel/kwprog.c, KWPROG_IOC_SERVE). This is the
// worker's side, and where the layout of the memory between the two is.
//
// The worker (its entry calls serveWasiProgram(), wasi-program.ts) gets a
// "start-direct" message and makes three instances: prog-tramp.wat, whose
// exports the program imports; the program; and prog-hop-shim.wat, which
// implements them with arm64 system calls and has the program's memory and
// the shared one. That has the channel at 0 and a copy of the process's
// window at WINDOW. A call is one round trip: the shim writes it to the channel
// (CALL) and its input to the window and calls hop(), which counts REQ up,
// rings the bell, a word of the machine's that the kernel's thread watches,
// and sleeps on REP. The kernel's thread copies the call and the ranges it
// names to the kernel, the task does it, and the thread copies the result
// back, sets REP to REQ and wakes this one.
//
// The program's end is a call too, exit_group(), which nobody waits for:
// EXITED tells the other side that this worker unwinds by itself and can take
// the next program. A trap becomes a write() of kwwasi's message to stderr
// and exit_group(134).
// Universal: no node: imports, no DOM.

import { progHopShimWasm, progTrampWasm } from "./prog-shim.ts";
import { endedBy, threadCpuUs, WASI_MEMORY, WASI_MODULES } from "./wasi-common.ts";

/**
 * @internal The channel, in bytes. Int32 REQ and REP, each in a cache line of
 * its own: the calls made and answered. STATE: Int32, 0 at first, < 0 an
 * errno: the program cannot begin, and why is said at WINDOW, in as many bytes
 * as the first range is long. CALL: the call and its answer, s64 nr, s64 args[6], s64 ret (kwprog.c, struct
 * kw_prog_call_regs), then its RANGES, in[2] and out[2], each a u32 offset
 * from the shim's window and a u32 length, UP_TO_RET: at most what the call
 * returns.
 */
export const REQ = 0, REP = 64, STATE = 136, CALL = 144, RANGES = CALL + 64, UP_TO_RET = 0x80000000;
/** @internal At CALL, before the answer (ret). */
export const ANSWER_BYTES = 56;
/** @internal STATE: instantiated; its last call is posted, or about to be. */
export const LINKED = 1, EXITED = 2;
/** @internal The window's copy. */
export const WINDOW = 4096;

/** @internal The program and where things are, for its worker. */
export interface DirectStart {
	t: "start-direct";
	module: WebAssembly.Module;
	/** env.memory's limits when the module imports one. */
	memoryType?: { initial: number; maximum?: number };
	/** argv[0], for messages. */
	name: string;
	/** The channel and the window's copy, shared. */
	memory: WebAssembly.Memory;
	/** One Int32, counted up when STATE or REQ changed. */
	bell: SharedArrayBuffer;
	/** What of the window is the shim's, here and in the process. */
	window: { pa: number; va: bigint; len: number };
	/** struct kwprog_args (uapi/linux/kwprog.h); `pa`: its strings. */
	args: { pa: number; argc: number; argvLen: number; envc: number; envLen: number; cwd: number };
}

const ENOEXEC = 8, ENOMEM = 12;
const WASI_ENOSYS = 52;
/** @internal The exit status of a program that trapped, as kwwasi's. */
export const TRAP_STATUS = 134;
/** At most this much of a trap's message (bytes). */
const MESSAGE_MAX = 4096;

/** @internal A program's last words, as kwwasi's. */
export const lastWords = (name: string, why: string): Uint8Array<ArrayBuffer> => {
	const room = new Uint8Array(MESSAGE_MAX);
	return room.subarray(0, new TextEncoder().encodeInto(`kwwasi: ${name}: ${why}\n`, room).written);
};
/** @internal Write a call to the channel, one that reads at most `len` bytes at the window's start: to be posted yet. */
export function writeCall(channel: ArrayBufferLike, nr: 64n | 94n, a0: bigint, a1 = 0n, len = 0): void {
	new BigInt64Array(channel, CALL, 8).set([nr, a0, a1, BigInt(len), 0n, 0n, 0n, 0n]);
	new Uint32Array(channel, RANGES, 8).set([0, len, 0, 0, 0, 0, 0, 0]);
}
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

const compile = (base64: string) => new WebAssembly.Module(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
let tramp: WebAssembly.Module | undefined, shim: WebAssembly.Module | undefined;

const constant = (value: number | bigint): WebAssembly.Global =>
	new WebAssembly.Global({ value: typeof value === "bigint" ? "i64" : "i32" } as WebAssembly.GlobalDescriptor, value);

/** @internal Run a program to its end. */
export function runDirect(start: DirectStart): void {
	const { module, memoryType, memory, window, args } = start;
	const ctl = new Int32Array(memory.buffer), bell = new Int32Array(start.bell);
	const req = REQ >> 2, rep = REP >> 2, state = STATE >> 2;
	const ring = () => {
		Atomics.add(bell, 0, 1);
		Atomics.notify(bell, 0);
	};
	/**
	 * The last call is posted: what is left of the program only unwinds. The
	 * shared memory may be the next program's by now, which starts after that:
	 * the shim still writes zeros to the call's ranges, and nothing else does.
	 */
	let ended = false;
	const settle = (n: number) => {
		for (let at; (at = Atomics.load(ctl, rep)) !== n;) Atomics.wait(ctl, rep, at);
	};
	const hop = (last: number): void => {
		const n = (Atomics.load(ctl, req) + 1) | 0;
		// Never from within a call; and nothing comes after the last one.
		if (ended || Atomics.load(ctl, rep) !== Atomics.load(ctl, req)) throw new Error("unkernel: a system call within another");
		// The engine's stack may end in each of these calls (the catch at the end).
		if (last) Atomics.store(ctl, state, EXITED);
		Atomics.store(ctl, req, n);
		if (last) ended = true;
		ring();
		if (!last) settle(n);
	};
	/** A call of this file's own (writeCall()); its result. */
	const call = (...args: [nr: 64n | 94n, a0: bigint, a1?: bigint, len?: number]): number => {
		writeCall(memory.buffer, ...args);
		hop(args[0] === NR_exit_group ? 1 : 0);
		return ended ? 0 : Number(new BigInt64Array(memory.buffer, CALL, 8)[7]!);
	};

	const cpu0 = threadCpuUs?.() ?? 0, time0 = performance.now();
	let run: () => void, broken: WebAssembly.Global;
	try {
		const { table, poll: _, ...all } = new WebAssembly.Instance((tramp ??= compile(progTrampWasm))).exports;
		// Preview 1, and preview 0, whose own variants end in "0"; it has no sock_accept.
		// Without Object.prototype: a module may import any name.
		const wasi: Record<string, Record<string, WebAssembly.ImportValue>> = { wasi_snapshot_preview1: Object.create(null), wasi_unstable: Object.create(null) };
		for (const [name, fn] of Object.entries(all)) {
			if (name.endsWith("0")) continue;
			wasi.wasi_snapshot_preview1![name] = fn as WebAssembly.ImportValue;
			if (name !== "sock_accept") wasi.wasi_unstable![name] = (all[`${name}0`] ?? fn) as WebAssembly.ImportValue;
		}
		for (const i of WebAssembly.Module.imports(module)) if (WASI_MODULES.includes(i.module)) wasi[i.module]![i.name] ??= () => WASI_ENOSYS;
		const imported = memoryType && new WebAssembly.Memory(memoryType);
		const program = new WebAssembly.Instance(module, {
			...wasi,
			// Programs that poll by themselves for the kernel's sake need not here.
			kw_prog: { poll: () => {} },
			...(imported ? { [WASI_MEMORY.module]: { [WASI_MEMORY.name]: imported } } : {}),
		} as WebAssembly.Imports).exports;
		broken = new WebAssembly.Instance((shim ??= compile(progHopShimWasm)), {
			hop: {
				memory, hop, call: constant(CALL),
				// Its task's time is that of its system calls, as a process's system time is. Without threadCpuUs all time counts.
				cpu: (task: number) => threadCpuUs ? (threadCpuUs() - cpu0) * 1000 + task : (performance.now() - time0) * 1e6,
			},
			prog: { memory: (imported ?? program.memory)! },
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
		// As in prog.ts: a LinkError, or a RangeError when there is no room for the memory.
		const { written } = new TextEncoder().encodeInto(`${(e as Error)?.message ?? e}`, room);
		new Uint8Array(memory.buffer).set(room.subarray(0, written), WINDOW);
		new Uint32Array(memory.buffer, RANGES, 8)[1] = written;
		Atomics.store(ctl, state, e instanceof RangeError ? -ENOMEM : -ENOEXEC);
		ring();
		return;
	}
	Atomics.store(ctl, state, LINKED);
	ring();
	try {
		run();
		call(NR_exit_group, 0n);
	} catch (e) {
		// The engine's stack may have ended with a call half made: posted, but the bell did not ring;
		ring();
		if (ended) return; // or it is the shim's trap after proc_exit()
		Atomics.store(ctl, state, LINKED); // or before it was posted: a last one is none yet.
		settle(Atomics.load(ctl, req));
		for (let words = lastWords(start.name, endedBy(broken.value ? stackEnd() : e)); words.length;) {
			new Uint8Array(memory.buffer).set(words, window.pa);
			const n = call(NR_write, 2n, window.va, words.length);
			if (n <= 0) break;
			words = words.subarray(n);
		}
		call(NR_exit_group, BigInt(TRAP_STATUS));
	}
}
