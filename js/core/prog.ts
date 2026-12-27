// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwprog's host side: guest programs that are WebAssembly
// modules and run on their task's own stack in the kernel (kernel:
// arch/wasm/kernel/kwprog.c, whose top describes the whole).
//
// The host of CPU 0 compiles a module when the kernel asks (wasm_prog_compile;
// or has it from before, wasm_prog_lookup): ProgHost. The host of the CPU whose
// task will run it (on SMP each is a thread with an instance of the kernel of
// its own: cpu.ts) instantiates it (wasm_prog_attach): ProgRunner. Another
// CPU's gets the WebAssembly.Module as a message, once the kernel asks for it
// there (wasm_prog_send); an instance could not move between threads, and
// neither can a task with one. There are three instances, prog-tramp.wat, the
// program and prog-shim.wat, wired to each other and to the kernel's exports,
// and the shim's entry in prog-enter.wat's table, whose "enter" is in the
// kernel's function table. No function of this file is ever between the
// program and the kernel: JSPI cannot suspend a stack with a JavaScript frame
// on it. What a program imports of WASI and the shim does not have answers
// ENOSYS here, which is only a leaf.
//
// Before it is compiled, a module is made preemptible (prog-preempt.ts): it
// then polls the kernel by itself, through prog-fuel.wat, however it computes.
//
// What cannot run this way (threads, other imports, no memory left) is an
// error for the kernel to return; the carrier in the guest then runs the
// program through wasi-exec.ts, which also has the messages about it.
//
// Programs for KWPROG_IOC_SERVE are not made preemptible, and run in workers
// (prog-serve.ts); their modules come the same way.
//
// A trap in the program unwinds the task's stack down to the kernel's entry
// (ret_from_fork, a promising export), whose promise then rejects:
// stackEnded() tells the program's end apart from a kernel's trap.

import { ARGS_HEADER, ProgServer, SCRATCH_MIN } from "./prog-serve.ts";
import { compilePreemptible, ENTRY_EXPORT, REFUEL_EXPORT } from "./prog-preempt.ts";
import { progEnterWasm, progFuelWasm, progShimWasm, progTrampWasm } from "./prog-shim.ts";
import type { CpuDown } from "./cpu.ts";
import { type Compiled, importedMemory, ModuleCache } from "./wasi-exec.ts";
import { endedBy, WASI_MEMORY, WASI_MODULES, wasiErrno } from "./wasi-common.ts";
import type { WasiProgramEndpoint } from "./wasi-program.ts";
import { yieldToEventLoop } from "./wasi.ts";

const ENOENT = -2, ENOEXEC = -8, EAGAIN = -11, ENOMEM = -12, EFAULT = -14, ENODEV = -19, EINVAL = -22, EINPROGRESS = -115;
const WASI_ENOSYS = 52;
/** struct kw_prog_identity, and what follows a chunk (kwprog.c). */
const IDENTITY = 40, MORE = 1, LAST_SAME = 2;
/** At most this much of a trap's message, name included (bytes). */
const MESSAGE_MAX = 4096;
/** At most this much of modules that the guest sent and that are not compiled yet: any user can send them (bytes). */
const PENDING_MAX = 128 << 20;
/** A module up to this size does not wait for the compilation of a larger one (bytes). */
const SMALL_MODULE = 1 << 20;

/** A task's wasm stack in this thread, from its start to its end (Kernel.stacks, runCpu()). */
export interface TaskStack {
	task: bigint;
	/** The kernel is done with it: the task exited, or went on on another one. */
	dropped?: boolean;
}

interface Running {
	id: number;
	/** Its entry's index in prog-enter.wat's table. */
	index: number;
	/** The shim's flag: a call into the kernel is under way. */
	inKernel: WebAssembly.Global;
	/** argv[0], for messages; and the window, which they go through. */
	name: string;
	pa: number;
	len: number;
}

interface Loaded {
	/** What came of the module, until it is compiled, and its size. */
	chunks: Uint8Array<ArrayBuffer>[];
	bytes: number;
	/** Every chunk came, or none is needed. */
	sent?: boolean;
	compiled?: Compiled;
	status: number;
	/** For a worker: compiled as it is. */
	plain?: boolean;
	/** The secondary CPUs whose hosts were given it. */
	sentTo: Set<number>;
	/** The module file's identity, when that is settled. */
	identity?: string;
}

/** Counters (InstanceStats.wasmPrograms). */
export interface ProgStats {
	/** Programs the kernel knows, and those with an instance, of all CPUs. */
	loaded: number;
	attached: number;
	/** Modules sent by the guest, and compiled ones kept. */
	received: number;
	cached: number;
	/** Wasm stacks of the kernel's tasks, of all CPUs. */
	stacks: number;
	/** Programs that run in workers while their task does their system calls, and the workers: all, and those without a program. */
	serving: number;
	workers: number;
	idle: number;
}

/** ProgRunner.counters: words, on a SharedArrayBuffer for a secondary CPU. */
export const PROG_COUNTER_WORDS = 2;
const ATTACHED = 0, STACKS = 1;

const unbase64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * compilePreemptible() with the branch hints. Node 24's V8 reads those only
 * with a flag, which it looks at during the call. The flag is the process's,
 * but nothing else of this thread runs while it is set, and a module that
 * another thread compiles then has at most its own hints read, which change
 * the order of its code and no result (a malformed section is ignored). Code
 * caches are keyed by the flags too (v8.cachedDataVersionTag()): a script that
 * another thread loads with one meanwhile is compiled anew.
 * Without the flag (browsers, other versions) programs are only slower.
 * @internal
 */
export const compileProgram = (bytes: Uint8Array): Promise<WebAssembly.Module> => compilePreemptible(bytes as Uint8Array<ArrayBuffer>, yieldToEventLoop, (own) => {
	const node = typeof process === "undefined" ? undefined : process;
	const wanted = node?.versions?.v8?.startsWith("13.6.") && !/wasm[-_]branch[-_]hinting/.test(`${node.execArgv} ${node.env?.NODE_OPTIONS}`); // else as the user has it
	const v8 = wanted ? node!.getBuiltinModule?.("node:v8") : undefined;
	v8?.setFlagsFromString("--experimental-wasm-branch-hinting");
	const module = WebAssembly.compile(own);
	v8?.setFlagsFromString("--no-experimental-wasm-branch-hinting");
	return module;
});

/** prog-shim.wat, for a kernel whose memory is shared or not. */
function shimBytes(shared: boolean): Uint8Array<ArrayBuffer> {
	const bytes = unbase64(progShimWasm);
	if (!shared) return bytes;
	// Its first import: "kernel" "memory", a memory (2), limits with a maximum (1; 3: shared too).
	const name = "\x06kernel\x06memory\x02\x01", at = String.fromCharCode(...bytes.subarray(0, 1024)).indexOf(name);
	if (at < 0) throw new Error("prog-shim.wat: no import of the kernel's memory");
	bytes[at + name.length - 1] = 3;
	return bytes;
}

export interface ProgRunnerOptions {
	memory: () => WebAssembly.Memory;
	log: (msg: string) => void;
	/** The compiled module of a program, where ProgHost is (CPU 0); without it they come by give(). */
	compiled?: (id: number) => Compiled | undefined;
	/** PROG_COUNTER_WORDS. */
	counters?: Int32Array;
}

/** The programs that run on one CPU: in its thread, with its instance of the kernel. */
export class ProgRunner {
	#opts: ProgRunnerOptions;
	#exports: WebAssembly.Exports | undefined;
	#fault: ((len: number) => Promise<unknown>) | undefined;
	/** Modules sent here for the next wasm_prog_attach() of their program; they go with it, and the oldest when there are many. */
	#given = new Map<number, Compiled>();
	/** About as many programs as a Chromium process has room for (125 memories): fewer would push each other's module out. */
	static readonly GIVEN_LIMIT = 128;
	/** By task. */
	#running = new Map<bigint, Running>();
	#tramp: WebAssembly.Module | undefined;
	#shim: WebAssembly.Module | undefined;
	#fuel: WebAssembly.Module | undefined;
	/** prog-enter.wat's instance: "enter", and the table with free entries (0 is never used). */
	#enter: { enter: unknown; table: WebAssembly.Table } | undefined;
	#free: number[] = [];
	/** Every shim's own memory: constants. */
	#own: WebAssembly.Memory | undefined;
	readonly counters: Int32Array;

	constructor(opts: ProgRunnerOptions) {
		this.#opts = opts;
		this.counters = opts.counters ?? new Int32Array(PROG_COUNTER_WORDS);
	}

	/** Bind to this thread's instance of the kernel, before it starts. */
	attach(exports: WebAssembly.Exports): void {
		this.#exports = exports;
		if (typeof exports.kw_prog_fault === "function")
			this.#fault = WebAssembly.promising(exports.kw_prog_fault as (len: number) => unknown) as (len: number) => Promise<unknown>;
	}

	/** The module of program `id`, which will run here. */
	give(id: number, compiled: Compiled): void {
		this.#given.set(id, compiled);
		if (this.#given.size > ProgRunner.GIVEN_LIMIT) this.#given.delete(this.#given.keys().next().value!);
	}

	/** Program `id` is no more: nobody comes for a module given for it. An instance has its own reference. */
	forget(id: number): void {
		this.#given.delete(id);
	}

	/** This thread has `n` tasks' stacks. */
	countStacks(n: number): void {
		this.counters[STACKS] = n;
	}

	imports(): Record<string, unknown> {
		return {
			wasm_prog_attach: (id: number, slot: number, pa: bigint, va: bigint, len: number, task: bigint): number => {
				const { compiled: find } = this.#opts, compiled = find ? find(id) : this.#given.get(id);
				if (!compiled) return find ? ENOENT : EAGAIN; // ENOENT: a restored snapshot's
				this.#given.delete(id);
				try {
					return this.#attach(id, compiled, slot, Number(pa), va, len, task);
				} catch (e) {
					// A LinkError: a WASI import of another type than the shim's. A RangeError: V8 has no room for the memory
					// (what other engines throw then was not looked at; kwwasi takes either errno alike).
					this.#opts.log(`[prog] cannot instantiate the program: ${(e as Error)?.message ?? e}`);
					return e instanceof RangeError ? ENOMEM : ENOEXEC;
				}
			},
			wasm_prog_detach: (id: number, index: number): void => {
				for (const [task, r] of this.#running) {
					// In a restored snapshot `index` may be another program's by now.
					if (r.id !== id || r.index !== index) continue;
					this.#running.delete(task);
					this.#enter!.table.set(index, null);
					this.#free.push(index);
					this.counters[ATTACHED]!--;
					return;
				}
			},
		};
	}

	/** The index of a new program's entry; the kernel's slot `slot` gets "enter" the first time. */
	#entry(slot: number, run: unknown): number {
		if (!this.#enter) {
			const { enter, table } = new WebAssembly.Instance(new WebAssembly.Module(unbase64(progEnterWasm))).exports;
			(this.#exports!.__indirect_function_table as WebAssembly.Table).set(slot, enter);
			this.#enter = { enter, table: table as WebAssembly.Table };
		}
		const { table } = this.#enter;
		if (!this.#free.length) {
			// Free entries, last first.
			const had = table.grow(table.length), end = table.length;
			for (let i = end - 1; i >= had; i--) this.#free.push(i);
		}
		const index = this.#free.pop()!;
		table.set(index, run);
		return index;
	}

	#attach(id: number, { module, memory: limits }: Compiled, slot: number, pa: number, va: bigint, len: number, task: bigint): number {
		const kernel = this.#exports;
		if (!kernel || this.#running.has(task)) return EINVAL;
		const memory = this.#opts.memory(), shared = !(memory.buffer instanceof ArrayBuffer);
		// Read once: the process may write there at any time, and the shim trusts these.
		const header = new Uint32Array(new Uint8Array(memory.buffer, pa, ARGS_HEADER).slice().buffer);
		const [argc, argvLen, envc, envLen, cwd] = header as unknown as [number, number, number, number, number];
		const args = Math.ceil((ARGS_HEADER + argvLen + envLen) / 16) * 16;
		if (args + SCRATCH_MIN > len) return EFAULT;
		const strings = new Uint8Array(memory.buffer, pa + ARGS_HEADER, Math.min(argvLen, MESSAGE_MAX / 2)).slice();
		const end = strings.indexOf(0);

		const constant = (value: number | bigint): WebAssembly.Global =>
			new WebAssembly.Global({ value: typeof value === "bigint" ? "i64" : "i32" } as WebAssembly.GlobalDescriptor, value);
		this.#tramp ??= new WebAssembly.Module(unbase64(progTrampWasm));
		this.#shim ??= new WebAssembly.Module(shimBytes(shared));
		if (!this.#own) {
			this.#own = new WebAssembly.Memory({ initial: 1, maximum: 1 });
			new Uint8Array(this.#own.buffer, 0, 256).forEach((_, i, own) => (own[i] = i ? wasiErrno(i) : 0));
		}
		const { table, poll, ...all } = new WebAssembly.Instance(this.#tramp).exports;
		// Preview 1, and preview 0, whose own variants end in "0"; it has no sock_accept.
		// Without Object.prototype: a module may import any name.
		const wasi: Record<string, Record<string, WebAssembly.ImportValue>> = { wasi_snapshot_preview1: Object.create(null), wasi_unstable: Object.create(null) };
		for (const [name, fn] of Object.entries(all)) {
			if (name.endsWith("0")) continue;
			wasi.wasi_snapshot_preview1![name] = fn as WebAssembly.ImportValue;
			if (name !== "sock_accept") wasi.wasi_unstable![name] = (all[`${name}0`] ?? fn) as WebAssembly.ImportValue;
		}
		for (const i of WebAssembly.Module.imports(module)) if (WASI_MODULES.includes(i.module)) wasi[i.module]![i.name] ??= () => WASI_ENOSYS;
		const imported = limits && new WebAssembly.Memory({ initial: limits.initial, ...(limits.maximum === undefined ? {} : { maximum: limits.maximum }) });
		const program = new WebAssembly.Instance(module, {
			...wasi,
			kw_prog: { poll: poll! },
			...(imported ? { [WASI_MEMORY.module]: { [WASI_MEMORY.name]: imported } } : {}),
		} as WebAssembly.Imports).exports;
		this.#fuel ??= new WebAssembly.Module(unbase64(progFuelWasm));
		const fuel = new WebAssembly.Instance(this.#fuel, { tramp: { poll: poll! }, host: { now: () => performance.now() } } as WebAssembly.Imports).exports;
		(program[REFUEL_EXPORT] as WebAssembly.Table).set(0, fuel.refuel);
		const shim = new WebAssembly.Instance(this.#shim, {
			kernel: { memory, kw_prog_syscall: kernel.kw_prog_syscall!, kw_prog_poll: kernel.kw_prog_poll! },
			prog: { memory: (imported ?? program.memory)!, _start: program[ENTRY_EXPORT]! },
			own: { memory: this.#own },
			tramp: { table: table! },
			window: { pa: constant(pa + args), va: constant(va + BigInt(args)), len: constant(len - args) },
			args: {
				id: constant(id), pa: constant(pa + ARGS_HEADER), argc: constant(argc), argv_len: constant(argvLen), envc: constant(envc), env_len: constant(envLen),
				cwd: constant(cwd <= 4 ? cwd : 0),
			},
		} as WebAssembly.Imports).exports;

		const index = this.#entry(slot, shim.run);
		this.#running.set(task, { id, index, inKernel: shim.in_kernel as WebAssembly.Global, name: new TextDecoder().decode(end < 0 ? strings : strings.subarray(0, end)), pa, len });
		this.counters[ATTACHED]!++;
		return index;
	}

	/**
	 * A task's stack ended with `e`, and not by STACK_DROPPED: with a program
	 * on it that comes as a trap (prog-shim.wat). True if it was dropped, the
	 * kernel has ended (`ended`) with a program there, or the program trapped:
	 * the task then goes on in the kernel on a fresh stack, where it writes the
	 * message (kwwasi's words) and exits. False: a trap in the kernel.
	 */
	stackEnded(stack: TaskStack, e: unknown, ended: boolean, onEnd: (e: unknown) => void): boolean {
		if (stack.dropped) return true;
		const prog = this.#running.get(stack.task);
		if (!prog) return false;
		if (ended) return true;
		if (prog.inKernel.value || !this.#fault) return false;
		// Through a copy: encodeInto() refuses a shared memory's view in browsers.
		const room = new Uint8Array(Math.min(prog.len, MESSAGE_MAX));
		const { written } = new TextEncoder().encodeInto(`kwwasi: ${prog.name}: ${endedBy(e)}\n`, room);
		new Uint8Array(this.#opts.memory().buffer).set(room.subarray(0, written), prog.pa);
		this.#fault(written).then(() => onEnd(new Error("kw_prog_fault returned")), onEnd);
		return true;
	}
}

/** Why a program cannot have an import here (kwwasi's worker may have it), or undefined. */
function foreign({ module, name, kind }: WebAssembly.ModuleImportDescriptor): string | undefined {
	const known = kind === "function" ? WASI_MODULES.includes(module) || (module === "kw_prog" && name === "poll")
		: kind === "memory" && module === WASI_MEMORY.module && name === WASI_MEMORY.name;
	return known ? undefined : `it imports ${module}.${name}`;
}

const unfitMemory = (memory: Compiled["memory"]): string | undefined =>
	memory?.memory64 ? "a 64-bit memory" : memory?.shared ? "a shared memory" : undefined;

/** Why a module cannot run here, as far as its first bytes tell: before it is all taken from the guest and compiled. */
function unfitStart(bytes: Uint8Array): string | undefined {
	let why: string | undefined;
	try {
		const memory = importedMemory(bytes, (i) => (why ??= foreign(i)));
		return why ?? unfitMemory(memory);
	} catch {
		return why; // they end within the imports
	}
}

export interface ProgHostOptions extends ProgRunnerOptions {
	enabled: boolean | undefined;
	/** The kernel has a 32-bit memory, which the shim is made for. */
	supported: () => boolean;
	/** Raise WASM_IRQ_PROG. */
	raise: () => void;
	/** Post to the host of secondary CPU `cpu`, in order; false if there is no such CPU. */
	send: (cpu: number, msg: CpuDown) => boolean;
	/** The secondary CPUs' counters. */
	others: () => Iterable<Int32Array>;
	/** Start a worker running serveWasiProgram(); without it no program is served. */
	spawnWasi?: () => WasiProgramEndpoint;
	/** Raise WASM_IRQ_PROG_CALL. */
	raiseCall?: () => void;
}

/** CPU 0's host: the device and the modules, and the programs that run on CPU 0. */
export class ProgHost {
	#opts: ProgHostOptions;
	#runner: ProgRunner;
	#progs = new Map<number, Loaded>();
	#counts = { cached: 0 };
	/** Compiled code takes several times its module's size. */
	#cache = new ModuleCache(16, 128 << 20, this.#counts, compileProgram);
	#plainCounts = { cached: 0 };
	/** The modules for workers. */
	#plainCache = new ModuleCache(16, 128 << 20, this.#plainCounts);
	/** The programs in workers. */
	readonly server: ProgServer;
	/**
	 * The compilations, those of modules up to SMALL_MODULE and the others, each kind one after another:
	 * one needs several times its module's size meanwhile, and 128 at once had turns of 0.8 s.
	 */
	#queues = { small: Promise.resolve(), large: Promise.resolve() };
	/** Bytes of modules not compiled yet (PENDING_MAX). */
	#pending = 0;
	#received = 0;

	constructor(opts: ProgHostOptions) {
		this.#opts = opts;
		const compiled = (id: number) => this.#progs.get(id)?.compiled;
		this.#runner = new ProgRunner({ ...opts, compiled });
		this.server = new ProgServer({ memory: opts.memory, log: opts.log, spawn: opts.spawnWasi, compiled, raise: () => opts.raiseCall?.() });
	}

	/** ProgRunner's, for CPU 0. */
	attach(exports: WebAssembly.Exports): void {
		this.#runner.attach(exports);
	}
	stackEnded(stack: TaskStack, e: unknown, ended: boolean, onEnd: (e: unknown) => void): boolean {
		return this.#runner.stackEnded(stack, e, ended, onEnd);
	}
	countStacks(n: number): void {
		this.#runner.countStacks(n);
	}

	imports(): Record<string, unknown> {
		return {
			wasm_driver_prog_init: (): number => {
				if (!this.#opts.enabled || !this.server.available) return ENODEV;
				if (this.#opts.supported()) return 0;
				this.#opts.log("[prog] WebAssembly programs need a kernel with a 32-bit memory; not offered");
				return ENODEV;
			},
			wasm_prog_plain: (id: number): number => {
				if (!this.server.available) return ENODEV;
				this.#program(id).plain = true;
				return 0;
			},
			wasm_prog_lookup: (id: number, ident: bigint): number => this.#lookup(id, Number(ident)),
			wasm_prog_compile: (id: number, ptr: bigint, len: bigint, more: number): number => this.#compile(id, Number(ptr), Number(len), more),
			wasm_prog_status: (id: number): number => this.#progs.get(id)?.status ?? ENOENT,
			wasm_prog_send: (id: number, cpu: number): number => this.#send(id, cpu),
			wasm_prog_free: (id: number): void => {
				const p = this.#progs.get(id);
				if (!p) return;
				this.#pending -= p.bytes;
				p.chunks.length = 0; // #queues may hold `p` for long yet
				this.#progs.delete(id);
				// After every "prog" of it: those come from here too, and none follows.
				for (const cpu of p.sentTo) this.#opts.send(cpu, { t: "prog-free", id });
			},
			...this.#runner.imports(),
			...this.server.imports(),
		};
	}

	/** Whether programs run here: the device is offered, or a resumed guest's takes programs. */
	get enabled(): boolean {
		return !!this.#opts.enabled && this.#opts.supported();
	}

	/** A task has a program on its stack, on any CPU. */
	get running(): boolean {
		return this.stats.attached > 0;
	}

	get stats(): ProgStats {
		const all = [this.#runner.counters, ...this.#opts.others()];
		const sum = (word: number) => all.reduce((n, c) => n + Atomics.load(c, word), 0);
		return { loaded: this.#progs.size, attached: sum(ATTACHED), received: this.#received, cached: this.#counts.cached + this.#plainCounts.cached, stacks: sum(STACKS), serving: this.server.serving, ...this.server.workers };
	}

	#send(id: number, cpu: number): number {
		const p = this.#progs.get(id);
		if (!p?.compiled) return ENOENT; // the module's host is gone: a restored snapshot
		if (!cpu) return 0; // its ProgRunner looks here
		try {
			if (!this.#opts.send(cpu, { t: "prog", id, compiled: p.compiled })) return ENODEV;
			p.sentTo.add(cpu);
			return 0;
		} catch (e) {
			this.#opts.log(`[prog] cannot send the module to CPU ${cpu}: ${(e as Error)?.message ?? e}`);
			return ENOEXEC;
		}
	}

	#program(id: number): Loaded {
		let p = this.#progs.get(id);
		if (!p) this.#progs.set(id, (p = { chunks: [], bytes: 0, status: EINPROGRESS, plain: true, sentTo: new Set() }));
		return p;
	}

	#cacheOf(p: Loaded): ModuleCache {
		return p.plain ? this.#plainCache : this.#cache;
	}

	#lookup(id: number, ptr: number): number {
		const p = this.#program(id);
		p.identity = new Uint8Array(this.#opts.memory().buffer, ptr, IDENTITY).join();
		p.compiled = this.#cacheOf(p).lookup(p.identity);
		if (!p.compiled) return ENOENT;
		p.sent = true;
		p.status = 0;
		return 0;
	}

	#compile(id: number, ptr: number, len: number, more: number): number {
		if (!this.enabled) return ENOEXEC; // a snapshot of a guest that was offered the device
		const p = this.#program(id);
		if (p.sent) return EINVAL;
		const bytes = new Uint8Array(this.#opts.memory().buffer, ptr, len).slice();
		const unfit = p.bytes ? undefined : unfitStart(bytes);
		if (unfit) {
			this.#refuse(p, unfit);
			return ENOEXEC;
		}
		if (this.#pending + len > PENDING_MAX) return ENOMEM;
		this.#pending += len;
		p.bytes += len;
		p.chunks.push(bytes);
		if (more === MORE) return 0;
		p.sent = true;
		this.#received++;
		const build = async () => {
			if (this.#progs.get(id) !== p) return; // freed meanwhile, and its bytes with it
			const { bytes } = p;
			p.bytes = 0; // no longer wasm_prog_free()'s to count
			try {
				await this.#build(p, bytes, more === LAST_SAME);
			} catch (e) {
				this.#refuse(p, (e as Error)?.message ?? e);
			} finally {
				this.#pending -= bytes;
				this.#opts.raise();
			}
		};
		// Caught: the embedder's log may throw, and the next module is built all the same.
		const kind = p.bytes <= SMALL_MODULE ? "small" : "large";
		this.#queues[kind] = this.#queues[kind].then(build).catch(() => {});
		return 0;
	}

	#refuse(p: Loaded, why: unknown): void {
		p.status = ENOEXEC;
		this.#opts.log(`[prog] not a program for ${p.plain ? "the kernel to serve" : "a task's stack"}: ${why}`);
	}

	/** Compile what came for `p`, `size` bytes; `same`: they are its identity's. */
	async #build(p: Loaded, size: number, same: boolean): Promise<void> {
		const bytes = new Uint8Array(size);
		let at = 0;
		for (const chunk of p.chunks.splice(0)) {
			bytes.set(chunk, at);
			at += chunk.length;
		}
		const { key, module } = await this.#cacheOf(p).compile(bytes);
		const compiled = await module, unfit = this.#unfit(compiled);
		if (unfit) throw new Error(unfit);
		p.compiled = compiled;
		p.status = 0;
		if (same && p.identity !== undefined) this.#cacheOf(p).remember(p.identity, key);
	}

	/** Why a module cannot run here (it may as one of kwwasi's), or undefined. */
	#unfit({ module, memory }: Compiled): string | undefined {
		const why = unfitMemory(memory) ?? WebAssembly.Module.imports(module).map(foreign).find(Boolean);
		if (why) return why;
		const exports = WebAssembly.Module.exports(module);
		if (!exports.some((e) => e.name === "_start" && e.kind === "function")) return "no _start export (not a WASI command)";
		if (!memory && !exports.some((e) => e.name === "memory" && e.kind === "memory")) return "it exports no memory";
		return undefined;
	}
}
