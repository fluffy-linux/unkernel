// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The kernel's side of WebAssembly programs that run in workers and whose
// system calls their task in the guest does (KWPROG_IOC_RUN; kernel:
// arch/wasm/kernel/kwprog.c; the worker's side and the layout of the memory
// between the two: prog-worker.ts). It is in the thread of the kernel, of CPU
// 0's on SMP: prog.ts has the modules, this has the workers.
//
// What the two say to each other with one CPU: a worker counts the machine's
// bell up when its program started, failed or has a system call. The kernel's thread looks
// at the bell when the kernel reads its clock and when it is idle (hear() and
// listen(), wasi.ts), and raises WASM_IRQ_PROG_CALL; the kernel then asks for
// the state of each program whose task sleeps (wasm_prog_ready()).
//
// On SMP the workers have the kernel's memory and talk to it by themselves.
// Here they are started and ended, the latter only outside their gate
// (Served.gate), and a dead one's part is played. The channel and the window
// are the kernel's until wasm_prog_end() returned 0, which runs in this thread
// too, so nothing here uses them later.
// Universal: no node: imports, no DOM.

import { type DirectStart, CALL, CALL_BYTES, CALL_RET, CALLS_MAX, CLOCK, CLOCK_BYTES, COUNT, DEAD, DONE, EXITED, IN, keepBytes, LAST, lastWords, LINKED, NR_exit_group, NR_write, OUT, PAGES, RANGES, REP, REQ, result, shimImports, SHUT, STATE, TRAP_STATUS, UP_TO_RET, WINDOW, writeCall } from "./prog-worker.ts";
import { type Compiled, type ProgramWorker, WorkerPool } from "./wasi-exec.ts";
import type { WasiProgramEndpoint } from "./wasi-program.ts";

const ENOENT = -2, ENOEXEC = -8, EAGAIN = -11, ENOMEM = -12, EFAULT = -14, ENODEV = -19, EINVAL = -22, ESTALE = -116;
/** struct kwprog_args, and KWPROG_SCRATCH_MIN (uapi/linux/kwprog.h). */
const ARGS_HEADER = 32, SCRATCH_MIN = 65536;
/** KW_PROG_* (kwprog.c). */
const STARTING = 0, RUNS = 1, CALLS = 2, DIED = 3;
/** Programs at a time, unless told otherwise: each is a thread, and any user can start them. */
export const RUNNING_MAX = 64;
/**
 * Workers kept for the next program, for so long (ms), and only with a memory of at most so many pages of 64 KiB: a
 * worker holds what its last program had until the engine looks, which without another program it does not do. A new
 * one takes some 25 ms more to start. Zig's programs begin with 257 pages, a stack of 16 MiB.
 */
const IDLE_WORKERS = 2, IDLE_MS = 30000, IDLE_PAGES = 512;

/**
 * V8 13.6 (Node 24) may free the machine code between wasm and an imported
 * JavaScript function twice, and end the process, when a thread stops using it
 * while another begins to. All threads share that code, one for each type of
 * function, compiled after 1000 calls. An instance that stays here has those
 * of the shim's imports in use for good (shimImports()).
 */
let kept: WebAssembly.Exports | undefined;
function keep(): void {
	if (kept) return;
	const hop = shimImports({ hop: () => {}, enter: () => {}, leave: () => {}, cpu: (task) => task, cycles: () => 0 });
	kept = new WebAssembly.Instance(new WebAssembly.Module(keepBytes()), { hop }).exports;
	(kept.run as (n: number) => void)(2000);
}

interface Served {
	worker: ProgramWorker;
	/** The channel, and where in its memory it is. */
	ctl: Int32Array;
	channel: number;
	/** That memory. */
	bytes: Uint8Array;
	/** SMP: the worker's gate (prog-worker.ts, OUT). */
	gate?: Int32Array;
	/** The shim's part of the window: in the channel's memory, in the kernel, and its length. */
	at: number;
	pa: number;
	va: bigint;
	len: number;
	/** One CPU: struct kw_prog_calls and struct kw_prog_clock (0: none) in the kernel. */
	call: number;
	clock: number;
	/** argv[0], for messages. */
	name: string;
	/** The last call, exit_group(), was answered: it did not end the task (seccomp, a tracer). */
	refused?: boolean;
	/** SMP: the gate may be shut because this side asked for it (LAST), not because the worker is done. */
	told?: boolean;
	/** The worker is gone: nothing changes the channel but this side. */
	gone?: boolean;
	/** ... in the middle of its program: what is to be written to stderr yet, before exit_group(). */
	words?: Uint8Array;
	/** ... and the call under way is one of these two. */
	speaks?: boolean;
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
	/** Raise WASM_IRQ_PROG: a program's worker died. */
	died: () => void;
	/** What is added to performance.now() for the guest's monotonic clock (Kernel.sharedClock()). */
	clockOffset: () => Float64Array;
	/** How long a program and its task look for the other before they sleep (us); default 0. */
	spinUs?: number;
	/** CPUs of the guest, each a thread. */
	cpus: number;
	/** Programs at a time; one more is an error, ENOMEM. Default RUNNING_MAX. Twice as many threads, with those of ended programs. */
	max?: number;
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

	get running(): number {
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
			wasm_prog_start: (id: number, pa: bigint, va: bigint, len: number, call: bigint, clock: bigint): number => this.#start(id, Number(pa), va, len, Number(call), Number(clock), false),
			wasm_prog_start_shared: (id: number, pa: bigint, va: bigint, len: number, channel: bigint, clock: bigint): number => this.#start(id, Number(pa), va, len, Number(channel), Number(clock), true),
			wasm_prog_clock: (): void => this.#served.forEach((s) => this.#setClock(s)),
			wasm_prog_ready: (id: number): number => {
				const s = this.#served.get(id);
				if (!s) return ESTALE; // a restored snapshot's
				const state = Atomics.load(s.ctl, STATE >> 2);
				if (state <= 0) return state || (s.gone ? ESTALE : STARTING);
				if (this.#called(s)) return s.words && !s.speaks ? DIED : CALLS;
				return s.refused ? ESTALE : RUNS;
			},
			wasm_prog_take: (id: number): void => {
				const s = this.#served.get(id);
				if (!s) return;
				const kernel = this.#kernel(), own = s.bytes, count = Math.min(s.ctl[COUNT >> 2]! >>> 0, CALLS_MAX);
				kernel.set(own.subarray(COUNT, CALL + count * CALL_BYTES), s.call);
				for (let i = 0; i < 2; i++) {
					const [off, len] = this.#range(s, i);
					if (len) kernel.set(own.subarray(s.at + off, s.at + off + len), s.pa + off);
				}
			},
			wasm_prog_answer: (id: number): void => {
				const s = this.#served.get(id);
				if (!s) return;
				const kernel = this.#kernel(), own = s.bytes, count = Math.min(s.ctl[COUNT >> 2]! >>> 0, CALLS_MAX);
				own.set(kernel.subarray(s.call, s.call + CALL - COUNT + count * CALL_BYTES), COUNT);
				// What an earlier call wrote nobody reads.
				if (s.ctl[DONE >> 2] === count - 1) for (let i = 2; i < 4; i++) {
					const [off, len] = this.#range(s, i);
					if (len) own.set(kernel.subarray(s.pa + off, s.pa + off + len), s.at + off);
				}
				if (Atomics.load(s.ctl, STATE >> 2) === EXITED) s.refused = true;
				Atomics.store(s.ctl, REP >> 2, Atomics.load(s.ctl, REQ >> 2));
				Atomics.notify(s.ctl, REP >> 2);
				this.#speak(id, s);
			},
			wasm_prog_end: (id: number): number => {
				const s = this.#served.get(id);
				if (!s) return 0;
				// From here on the worker is not inside, or it is dead.
				const was = s.gate && !s.gone ? Atomics.compareExchange(s.gate, 0, OUT, SHUT) : SHUT;
				if (was === IN || was === LAST) {
					// One that is inside nearly all the time might not be met outside for long: it shuts the gate by itself.
					if (Atomics.compareExchange(s.gate!, 0, IN, LAST) === IN) s.told = true;
					return EAGAIN;
				}
				this.#served.delete(id);
				const state = Atomics.load(s.ctl, STATE >> 2);
				if (state < 0 && !s.gone) {
					const why = s.bytes.slice(s.at, s.at + new Uint32Array(s.ctl.buffer, s.channel + RANGES, 8)[1]!);
					this.#opts.log(`[prog] cannot instantiate the program: ${new TextDecoder().decode(why)}`);
				}
				// Else it computes, or waits for an answer that does not come, or is about to post its last call.
				const done = s.gate ? was === SHUT && !s.told : state < 0 || (state === EXITED && (s.refused || this.#called(s)));
				// The kernel's memory: a wait of #speak()'s would stay for as long as nobody uses that address.
				if (s.gate && s.words) Atomics.notify(s.ctl, REP >> 2);
				this.#pool!.release(s.worker, done && s.ctl[PAGES >> 2]! >>> 0 <= IDLE_PAGES);
				return 0;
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
	/** One CPU: the clocks as the kernel has them now. */
	#setClock(s: Served): void {
		if (s.gate || !s.clock) return;
		const from = new BigInt64Array(this.#opts.memory().buffer, s.clock, CLOCK_BYTES >> 3), to = new BigInt64Array(s.ctl.buffer, CLOCK, CLOCK_BYTES >> 3);
		const seq = CLOCK >> 2;
		Atomics.add(s.ctl, seq, 1); // odd
		for (let i = 1; i < from.length; i++) Atomics.store(to, i, from[i]!);
		Atomics.store(s.ctl, seq + 1, Number(from[0]! >> 32n));
		Atomics.add(s.ctl, seq, 1);
	}

	/** A call waits for its answer. */
	#called(s: Served): boolean {
		return Atomics.load(s.ctl, REQ >> 2) !== Atomics.load(s.ctl, REP >> 2);
	}

	/**
	 * The worker ended with its program neither ended nor failed to begin: what
	 * a trap's worker does itself (runDirect()), a call at a time, once the
	 * one under way is out of the way.
	 */
	#speak(id: number, s: Served): void {
		if (!s.words || this.#served.get(id) !== s) return;
		const rep = Atomics.load(s.ctl, REP >> 2);
		if (Atomics.load(s.ctl, REQ >> 2) !== rep) {
			if (!s.gate) return; // wasm_prog_answer() comes back here
			const r = Atomics.waitAsync(s.ctl, REP >> 2, rep);
			void Promise.resolve(r.value).then(() => this.#speak(id, s));
			return;
		}
		if (s.speaks) {
			const n = result(s.ctl.buffer, s.channel);
			s.words = s.words.subarray(n > 0 ? n : s.words.length);
			s.speaks = false;
		}
		if (s.words.length) {
			s.words = s.words.subarray(0, s.len);
			s.bytes.set(s.words, s.at);
			writeCall(s.ctl.buffer, s.channel, NR_write, 2n, s.va, s.words.length);
			s.speaks = true;
			Atomics.store(s.ctl, STATE >> 2, LINKED);
		} else {
			writeCall(s.ctl.buffer, s.channel, NR_exit_group, BigInt(TRAP_STATUS));
			s.words = undefined;
			Atomics.store(s.ctl, STATE >> 2, EXITED);
		}
		Atomics.add(s.ctl, REQ >> 2, 1);
		this.#opts.raise();
		this.#speak(id, s);
	}

	/** Range `i` of the call (prog-worker.ts, RANGES), never beyond the window. */
	#range(s: Served, i: number): [number, number] {
		const at = (RANGES >> 2) + i * 2, off = s.ctl[at]! >>> 0;
		let len = s.ctl[at + 1]! >>> 0;
		if (len >= UP_TO_RET) {
			const r = (CALL + s.ctl[DONE >> 2]! * CALL_BYTES + CALL_RET) >> 2, low = s.ctl[r]! >>> 0;
			// An errno is no length.
			len = s.ctl[r + 1] ? 0 : Math.min(len - UP_TO_RET, low);
		}
		return off >= s.len ? [0, 0] : [off, Math.min(len, s.len - off)];
	}

	/** `call`: struct kw_prog_calls, or with the kernel's memory shared struct kw_prog_chan. `clock`: struct kw_prog_clock or 0. */
	#start(id: number, pa: number, va: bigint, len: number, call: number, clock: number, shared: boolean): number {
		const compiled = this.#opts.compiled(id), { spawn } = this.#opts;
		if (!compiled) return ENOENT; // a restored snapshot's
		if (!spawn || this.#closed) return ENODEV;
		if (this.#served.has(id)) return EINVAL;
		// A thread that terminate() does not end (V8 13.6, in a loop of memory.grow or array.new) is no program any more,
		// but takes a core: any user could leave any number of them.
		const max = this.#opts.max ?? RUNNING_MAX;
		if (this.#served.size >= max || this.#counts.workers - this.#counts.idle >= 2 * max) return ENOMEM;
		const kernel = this.#kernel();
		// Read once: the process may write there at any time, and the shim trusts these. All of it, not only the arguments:
		// so much garbage has V8 look for the memories of ended workers, 10 GiB of address space each. Without it those
		// of 240 programs stayed after 300 were killed (Node 24, worker mode, 2026-12-28).
		const window = kernel.slice(pa, pa + len);
		const [argc, argvLen, envc, envLen, cwd] = new Uint32Array(window.buffer, 0, ARGS_HEADER >> 2) as unknown as [number, number, number, number, number];
		const args = Math.ceil((ARGS_HEADER + argvLen + envLen) / 16) * 16;
		if (args + SCRATCH_MIN > len) return EFAULT;
		const strings = window.subarray(ARGS_HEADER, ARGS_HEADER + argvLen), end = strings.indexOf(0);

		if (!shared) this.bell ??= new Int32Array(new SharedArrayBuffer(4));
		this.#pool ??= new WorkerPool(spawn, IDLE_WORKERS, this.#counts, IDLE_MS);
		let worker: ProgramWorker | undefined;
		try {
			keep();
			worker = this.#pool.take();
			let memory = shared ? this.#opts.memory() : this.#memories.get(worker);
			if (!memory || (!shared && memory.buffer.byteLength < WINDOW + len)) {
				const pages = Math.ceil((WINDOW + len) / 65536);
				memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
				this.#memories.set(worker, memory);
			}
			const bytes = new Uint8Array(memory.buffer), channel = shared ? call : 0, at = shared ? pa : WINDOW;
			if (shared) bytes.fill(0, channel, channel + WINDOW); // a start before this one failed, perhaps
			else {
				bytes.fill(0);
				bytes.set(window.subarray(0, ARGS_HEADER + argvLen + envLen), WINDOW);
			}
			const s: Served = {
				worker, ctl: new Int32Array(memory.buffer, channel, WINDOW >> 2), channel, ...(shared && { gate: new Int32Array(new SharedArrayBuffer(4)) }),
				bytes, at: at + args, pa: pa + args, va: va + BigInt(args), len: len - args, call, clock, name: new TextDecoder().decode(end < 0 ? strings : strings.subarray(0, end)),
			};
			this.#setClock(s);
			worker.on = {
				message: () => {},
				gone: (err) => {
					const why = err === undefined ? "its worker ended" : `${(err as Error)?.message ?? err}`;
					this.#opts.log(`[prog] ${s.name}: ${why}`);
					s.gone = true;
					const state = Atomics.load(s.ctl, STATE >> 2);
					if (state === LINKED || (state === EXITED && !s.refused && !this.#called(s))) {
						s.words = lastWords(s.name, why);
						// One CPU: wasm_prog_ready() tells it from the words.
						Atomics.store(s.ctl, STATE >> 2, s.gate ? DEAD : LINKED);
						this.#speak(id, s);
					} else if (s.gate && !state) Atomics.store(s.ctl, STATE >> 2, ESTALE);
					this.#opts.raise();
					this.#opts.died();
				},
			};
			// Not where a thread that looks takes the core of the one it looks for.
			const cores = (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency ?? 0;
			const spinUs = cores > this.#opts.cpus + this.#served.size + 1 ? this.#opts.spinUs ?? 0 : 0;
			const start: DirectStart = {
				t: "start-direct", module: compiled.module,
				...(compiled.memory && { memoryType: { initial: compiled.memory.initial, ...(compiled.memory.maximum === undefined ? {} : { maximum: compiled.memory.maximum }) } }),
				name: s.name,
				memory, channel, ...(shared ? { gate: s.gate!.buffer as SharedArrayBuffer } : { bell: this.bell!.buffer as SharedArrayBuffer }),
				spinUs, clock: shared || !clock ? clock : CLOCK, clocksource: { timeOrigin: performance.timeOrigin, offset: this.#opts.clockOffset().buffer as SharedArrayBuffer },
				window: { pa: s.at, va: s.va, len: s.len },
				args: { pa: at + ARGS_HEADER, argc, argvLen, envc, envLen, cwd: cwd <= 4 ? cwd : 0 },
			};
			worker.ep.post(start);
			this.#served.set(id, s);
			return spinUs;
		} catch (e) {
			if (worker) this.#pool.release(worker, false);
			this.#opts.log(`[prog] cannot start a worker for the program: ${(e as Error)?.message ?? e}`);
			return e instanceof RangeError ? ENOMEM : worker ? ENOEXEC : EAGAIN;
		}
	}
}
