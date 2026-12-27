// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The kernel's side of WebAssembly programs that run in workers and whose
// system calls their task in the guest does (KWPROG_IOC_SERVE; kernel:
// arch/wasm/kernel/kwprog.c; the worker's side and the layout of the memory
// between the two: prog-worker.ts). It is where the kernel runs (one CPU, no
// shared memory): prog.ts has the modules, this has the workers.
//
// What the two say to each other: a worker counts the machine's bell up when
// its program started, failed or has a system call. The kernel's thread looks
// at the bell when the kernel reads its clock and when it is idle (hear() and
// listen(), wasi.ts), and raises WASM_IRQ_PROG_CALL; the kernel then asks for
// the state of each program whose task sleeps (wasm_prog_ready()).
// Universal: no node: imports, no DOM.

import { ANSWER_BYTES, type DirectStart, CALL, EXITED, LINKED, RANGES, REP, REQ, STATE, UP_TO_RET, WINDOW } from "./prog-worker.ts";
import { type Compiled, type ProgramWorker, wasiSharedChannelAvailable, WorkerPool } from "./wasi-exec.ts";
import type { WasiProgramEndpoint } from "./wasi-program.ts";

const ENOENT = -2, ENOEXEC = -8, EAGAIN = -11, ENOMEM = -12, EFAULT = -14, ENODEV = -19, EINVAL = -22, ESTALE = -116;
/** struct kwprog_args, and KWPROG_SCRATCH_MIN (uapi/linux/kwprog.h). */
export const ARGS_HEADER = 32, SCRATCH_MIN = 65536;
/** KW_PROG_* (kwprog.c). */
const STARTING = 0, RUNS = 1, CALLS = 2;
/** Programs at a time: each is a thread, and any user can start them. */
const RUNNING_MAX = 64;
/** Workers kept for the next program. */
const IDLE_WORKERS = 2;

interface Served {
	worker: ProgramWorker;
	/** The channel and the window's copy, as the shared memory, words and bytes. */
	memory: WebAssembly.Memory;
	ctl: Int32Array;
	/** The shim's part of the window: here, in the kernel, and its length. */
	at: number;
	pa: number;
	len: number;
	/** struct kw_prog_call_regs in the kernel. */
	call: number;
	/** The worker is gone. */
	lost: boolean;
}

export interface ProgServerOptions {
	memory: () => WebAssembly.Memory;
	log: (msg: string) => void;
	/** Start a worker running serveWasiProgram() (Platform.spawnWasi). */
	spawn: (() => WasiProgramEndpoint) | undefined;
	/** The compiled module of a program. */
	compiled: (id: number) => Compiled | undefined;
	/** Raise WASM_IRQ_PROG_CALL. */
	raise: () => void;
}

/** @internal */
export class ProgServer {
	#opts: ProgServerOptions;
	#served = new Map<number, Served>();
	#counts = { workers: 0, idle: 0 };
	#pool: WorkerPool | undefined;
	/** A worker's memory, for its next program. */
	#memories = new WeakMap<ProgramWorker, WebAssembly.Memory>();
	/** Null until the first program: this is looked at whenever the kernel reads its clock. */
	bell: Int32Array | null = null;
	#heard = 0;
	/** An Atomics.waitAsync() on the bell is under way. */
	#listening = false;
	#closed = false;

	constructor(opts: ProgServerOptions) {
		this.#opts = opts;
	}

	get available(): boolean {
		return !!this.#opts.spawn && wasiSharedChannelAvailable();
	}
	get serving(): number {
		return this.#served.size;
	}
	get workers(): { workers: number; idle: number } {
		return this.#counts;
	}

	/** The interrupt, if the bell rang since the last time: true if it did. */
	hear(): boolean {
		const { bell } = this;
		if (bell === null) return false;
		const rung = Atomics.load(bell, 0);
		if (rung === this.#heard) return false;
		this.#heard = rung;
		this.#opts.raise();
		return true;
	}

	/** The kernel's thread is about to wait for the event loop: raise the interrupt when the bell rings. */
	listen(): void {
		const { bell } = this;
		if (bell === null || this.#listening || this.#closed) return;
		const r = Atomics.waitAsync(bell, 0, this.#heard);
		if (!r.async) {
			queueMicrotask(() => this.hear());
			return;
		}
		this.#listening = true;
		void r.value.then(() => {
			this.#listening = false;
			// Heard already, by a kernel that was awake: it may be idle again by now.
			if (!this.#closed && !this.hear()) this.listen();
		});
	}

	imports(): Record<string, unknown> {
		return {
			wasm_prog_start: (id: number, pa: bigint, va: bigint, len: number, call: bigint): number => this.#start(id, Number(pa), va, len, Number(call)),
			wasm_prog_ready: (id: number): number => {
				const s = this.#served.get(id);
				if (!s || s.lost) return ESTALE; // the first: a restored snapshot's
				const state = Atomics.load(s.ctl, STATE >> 2);
				if (state <= 0) return state || STARTING;
				if (Atomics.load(s.ctl, REQ >> 2) !== Atomics.load(s.ctl, REP >> 2)) return CALLS;
				// EXITED: its exit_group() was refused (seccomp), and nothing is left of it.
				return state === LINKED ? RUNS : ESTALE;
			},
			wasm_prog_take: (id: number): void => {
				const s = this.#served.get(id);
				if (!s) return;
				const kernel = this.#kernel(), own = this.#bytes(s);
				kernel.set(own.subarray(CALL, CALL + ANSWER_BYTES), s.call);
				for (let i = 0; i < 2; i++) {
					const [off, len] = this.#range(s, i);
					if (len) kernel.set(own.subarray(s.at + off, s.at + off + len), s.pa + off);
				}
			},
			wasm_prog_answer: (id: number): void => {
				const s = this.#served.get(id);
				if (!s) return;
				const kernel = this.#kernel(), own = this.#bytes(s);
				const ret = s.call + ANSWER_BYTES;
				own.set(kernel.subarray(ret, ret + 8), CALL + ANSWER_BYTES);
				for (let i = 2; i < 4; i++) {
					const [off, len] = this.#range(s, i);
					if (len) own.set(kernel.subarray(s.pa + off, s.pa + off + len), s.at + off);
				}
				Atomics.store(s.ctl, REP >> 2, Atomics.load(s.ctl, REQ >> 2));
				Atomics.notify(s.ctl, REP >> 2);
			},
			wasm_prog_end: (id: number): void => {
				const s = this.#served.get(id);
				if (!s) return;
				this.#served.delete(id);
				// Not EXITED: it computes, or waits for an answer that does not come.
				this.#pool!.release(s.worker, Atomics.load(s.ctl, STATE >> 2) === EXITED);
			},
		};
	}

	/** The kernel ended. */
	close(): void {
		this.#closed = true;
		for (const s of this.#served.values()) this.#pool!.release(s.worker, false);
		this.#served.clear();
		this.#pool?.close();
		if (this.bell) Atomics.notify(this.bell, 0); // the listener goes
	}

	#u8: Uint8Array | undefined;
	#kernel(): Uint8Array {
		const { buffer } = this.#opts.memory();
		if (this.#u8?.buffer !== buffer) this.#u8 = new Uint8Array(buffer);
		return this.#u8!;
	}
	#bytes(s: Served): Uint8Array {
		return new Uint8Array(s.ctl.buffer);
	}

	/** Range `i` of the call (prog-worker.ts, RANGES), never beyond the window. */
	#range(s: Served, i: number): [number, number] {
		const at = (RANGES >> 2) + i * 2, off = s.ctl[at]! >>> 0;
		let len = s.ctl[at + 1]! >>> 0;
		if (len >= UP_TO_RET) {
			const r = (CALL + ANSWER_BYTES) >> 2, low = s.ctl[r]! >>> 0;
			// An errno is no length.
			len = s.ctl[r + 1] ? 0 : Math.min(len - UP_TO_RET, low);
		}
		return off >= s.len ? [0, 0] : [off, Math.min(len, s.len - off)];
	}

	#start(id: number, pa: number, va: bigint, len: number, call: number): number {
		const compiled = this.#opts.compiled(id), { spawn } = this.#opts;
		if (!compiled) return ENOENT; // a restored snapshot's
		if (!spawn || this.#closed) return ENODEV;
		if (this.#served.has(id)) return EINVAL;
		if (this.#served.size >= RUNNING_MAX) return ENOMEM;
		const kernel = this.#kernel();
		// Read once: the process may write there at any time, and the shim trusts these.
		const window = kernel.slice(pa, pa + len);
		const [argc, argvLen, envc, envLen, cwd] = new Uint32Array(window.buffer, 0, ARGS_HEADER >> 2) as unknown as [number, number, number, number, number];
		const args = Math.ceil((ARGS_HEADER + argvLen + envLen) / 16) * 16;
		if (args + SCRATCH_MIN > len) return EFAULT;
		const strings = window.subarray(ARGS_HEADER, ARGS_HEADER + argvLen), end = strings.indexOf(0);

		this.bell ??= new Int32Array(new SharedArrayBuffer(4));
		this.#pool ??= new WorkerPool(spawn, IDLE_WORKERS, this.#counts);
		let worker: ProgramWorker | undefined;
		try {
			worker = this.#pool.take();
			let memory = this.#memories.get(worker);
			if (!memory || memory.buffer.byteLength < WINDOW + len) {
				const pages = Math.ceil((WINDOW + len) / 65536);
				memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
				this.#memories.set(worker, memory);
			}
			const bytes = new Uint8Array(memory.buffer);
			bytes.fill(0);
			bytes.set(window.subarray(0, ARGS_HEADER + argvLen + envLen), WINDOW);
			const s: Served = { worker, memory, ctl: new Int32Array(memory.buffer), at: WINDOW + args, pa: pa + args, len: len - args, call, lost: false };
			worker.on = {
				message: (m) => {
					if (m.t === "log") this.#opts.log(m.msg);
				},
				gone: (err) => {
					this.#opts.log(`[prog] the program's worker ended${err === undefined ? "" : `: ${(err as Error)?.message ?? err}`}`);
					s.lost = true;
					this.#opts.raise();
				},
			};
			const start: DirectStart = {
				t: "start-direct", module: compiled.module,
				...(compiled.memory && { memoryType: { initial: compiled.memory.initial, ...(compiled.memory.maximum === undefined ? {} : { maximum: compiled.memory.maximum }) } }),
				name: new TextDecoder().decode(end < 0 ? strings : strings.subarray(0, end)),
				memory, bell: this.bell.buffer as SharedArrayBuffer,
				window: { pa: s.at, va: va + BigInt(args), len: s.len },
				args: { pa: WINDOW + ARGS_HEADER, argc, argvLen, envc, envLen, cwd: cwd <= 4 ? cwd : 0 },
			};
			worker.ep.post(start);
			this.#served.set(id, s);
			return 0;
		} catch (e) {
			if (worker) this.#pool.release(worker, false);
			this.#opts.log(`[prog] cannot start a worker for the program: ${(e as Error)?.message ?? e}`);
			return e instanceof RangeError ? ENOMEM : worker ? ENOEXEC : EAGAIN;
		}
	}
}
