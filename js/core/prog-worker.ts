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
 * its own: the calls made and answered. STATE: Int32, 0 at first, < 0 an errno: the program
 * cannot begin. CALL: the
 * call and its answer, s64 nr, s64 args[6], s64 ret (kwprog.c, struct
 * kw_prog_call_regs), then its RANGES, in[2] and out[2], each a u32 offset
 * from the shim's window and a u32 length, UP_TO_RET: at most what the call
 * returns.
 */
export const REQ = 0, REP = 64, STATE = 136, CALL = 144, RANGES = CALL + 64, UP_TO_RET = 0x80000000;
/** @internal At CALL, before the answer (ret). */
export const ANSWER_BYTES = 56;
/** @internal STATE: instantiated; its last call is posted. */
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

const NR_write = 64n, NR_exit_group = 94n;
const ENOEXEC = 8, ENOMEM = 12;
const WASI_ENOSYS = 52;
/** The exit status of a program that trapped, as kwwasi's. */
const TRAP_STATUS = 134;
/** At most this much of a trap's message (bytes). */
const MESSAGE_MAX = 4096;

const compile = (base64: string) => new WebAssembly.Module(Uint8Array.from(atob(base64), (c) => c.charCodeAt(0)));
let tramp: WebAssembly.Module | undefined, shim: WebAssembly.Module | undefined;

const constant = (value: number | bigint): WebAssembly.Global =>
	new WebAssembly.Global({ value: typeof value === "bigint" ? "i64" : "i32" } as WebAssembly.GlobalDescriptor, value);

/** @internal Run a program to its end; `log`: why one did not begin. */
export function runDirect(start: DirectStart, log: (msg: string) => void): void {
	const { module, memoryType, memory, window, args } = start;
	const ctl = new Int32Array(memory.buffer), bell = new Int32Array(start.bell);
	const req = REQ >> 2, rep = REP >> 2, state = STATE >> 2;
	const ring = () => {
		Atomics.add(bell, 0, 1);
		Atomics.notify(bell, 0);
	};
	/** The last call is posted: what is left of the program only unwinds. */
	let ended = false;
	const settle = (n: number) => {
		for (let at; (at = Atomics.load(ctl, rep)) !== n;) Atomics.wait(ctl, rep, at);
	};
	const hop = (last: number): void => {
		const n = (Atomics.load(ctl, req) + 1) | 0;
		// Never from within a call; and nothing comes after the last one.
		if (ended || Atomics.load(ctl, rep) !== Atomics.load(ctl, req)) throw new Error("unkernel: a system call within another");
		if (last) {
			ended = true;
			Atomics.store(ctl, state, EXITED);
		}
		Atomics.store(ctl, req, n);
		ring();
		if (!last) settle(n);
	};
	/** A call of this file's own, which reads `len` bytes at the window's start. */
	const call = (nr: bigint, a0: bigint, a1 = 0n, len = 0): bigint => {
		const c = new BigInt64Array(memory.buffer, CALL, 8), ranges = new Uint32Array(memory.buffer, RANGES, 8);
		c.fill(0n);
		c[0] = nr;
		c[1] = a0;
		c[2] = a1;
		c[3] = BigInt(len);
		ranges.fill(0);
		ranges[1] = len;
		hop(nr === NR_exit_group ? 1 : 0);
		return c[7]!;
	};

	const cpu0 = threadCpuUs?.() ?? 0, time0 = performance.now();
	let run: () => void;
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
		new WebAssembly.Instance((shim ??= compile(progHopShimWasm)), {
			hop: {
				memory, hop, call: constant(CALL),
				cpu: () => threadCpuUs ? (threadCpuUs() - cpu0) * 1000 : (performance.now() - time0) * 1e6,
			},
			prog: { memory: (imported ?? program.memory)! },
			tramp: { table: table! },
			window: { pa: constant(window.pa), va: constant(window.va), len: constant(window.len) },
			args: {
				pa: constant(args.pa), argc: constant(args.argc), argv_len: constant(args.argvLen), envc: constant(args.envc), env_len: constant(args.envLen),
				cwd: constant(args.cwd),
			},
		} as WebAssembly.Imports);
		run = program._start as () => void;
	} catch (e) {
		// As in prog.ts: a LinkError, or a RangeError when there is no room for the memory.
		log(`[prog] cannot instantiate the program: ${(e as Error)?.message ?? e}`);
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
		if (ended) return; // the shim's trap after proc_exit()
		// The engine's stack may have ended with a call half made.
		settle(Atomics.load(ctl, req));
		const room = new Uint8Array(Math.min(window.len, MESSAGE_MAX));
		const { written } = new TextEncoder().encodeInto(`kwwasi: ${start.name}: ${endedBy(e)}\n`, room);
		for (let at = 0; at < written;) {
			new Uint8Array(memory.buffer).set(room.subarray(at, written), window.pa);
			const n = Number(call(NR_write, 2n, window.va, written - at));
			if (n <= 0) break;
			at += n;
		}
		call(NR_exit_group, BigInt(TRAP_STATUS));
	}
}
