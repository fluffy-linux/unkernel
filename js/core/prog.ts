// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwprog's host side (experimental): guest programs that are WebAssembly
// modules and run on their task's own stack in the kernel (kernel:
// arch/wasm/kernel/kwprog.c, whose top describes the whole).
//
// The host compiles a module when the kernel asks (wasm_prog_compile; or has
// it from before, wasm_prog_lookup), and instantiates it for the task that
// will run it (wasm_prog_attach): three instances, prog-tramp.wat, the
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
// A trap in the program unwinds the task's stack down to the kernel's entry
// (ret_from_fork, a promising export), whose promise then rejects:
// stackEnded() tells the program's end apart from a kernel's trap.

import { compilePreemptible, ENTRY_EXPORT, REFUEL_EXPORT } from "./prog-preempt.ts";
import { progEnterWasm, progFuelWasm, progShimWasm, progTrampWasm } from "./prog-shim.ts";
import { type Compiled, ModuleCache } from "./wasi-exec.ts";
import { WASI_MEMORY, WASI_MODULES, wasiErrno } from "./wasi-program.ts";
import { yieldToEventLoop } from "./wasi.ts";

const ENOENT = -2, ENOEXEC = -8, ENOMEM = -12, EFAULT = -14, ENODEV = -19, EINVAL = -22, EINPROGRESS = -115;
const WASI_ENOSYS = 52;
/** struct kwprog_args, and KWPROG_SCRATCH_MIN (uapi/linux/kwprog.h). */
const ARGS_HEADER = 32, SCRATCH_MIN = 65536;
/** struct kw_prog_identity, and what follows a chunk (kwprog.c). */
const IDENTITY = 40, MORE = 1, LAST_SAME = 2;
/** At most this much of a trap's message, name included (bytes). */
const MESSAGE_MAX = 4096;

/** A task's wasm stack, from its start to its end (Kernel.stacks). */
export interface TaskStack {
	/** The program that runs on it. */
	prog?: Running;
	/** The kernel is done with it: the task exited. */
	dropped?: boolean;
}

interface Running {
	id: number;
	/** The shim's flag: a call into the kernel is under way. */
	inKernel: WebAssembly.Global;
	/** argv[0], for messages; and the window, which they go through. */
	name: string;
	pa: number;
	len: number;
}

interface Loaded {
	chunks: Uint8Array<ArrayBuffer>[];
	/** Every chunk came, or none is needed. */
	sent?: boolean;
	compiled?: Compiled;
	status: number;
	/** The module file's identity, when that is settled. */
	identity?: string;
	/** Its entry's index in prog-enter.wat's table. */
	index?: number;
}

/** @internal Counters for tests. */
export interface ProgStats {
	/** Programs that the kernel knows, and those with an instance. */
	loaded: number;
	attached: number;
	/** Modules sent, and compiled ones kept. */
	received: number;
	cached: number;
	/** The size of the entries' table. */
	entries: number;
}

export interface ProgHostOptions {
	enabled: boolean | undefined;
	memory: () => WebAssembly.Memory;
	/** The kernel is the UP one with a 32-bit memory, which the shim is made for. */
	supported: () => boolean;
	/** Raise WASM_IRQ_PROG. */
	raise: () => void;
	/** The stack that `task` runs on. */
	stackOf: (task: bigint) => TaskStack | undefined;
	log: (msg: string) => void;
}

const unbase64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/**
 * compilePreemptible() with the branch hints. Node 24's V8 reads those only
 * with a flag, which it looks at during the call. The flag is the process's,
 * but nothing else of this thread runs while it is set, and a module that
 * another thread compiles then has at most its own hints read, which change
 * the order of its code and no result (a malformed section is ignored).
 * Without the flag (browsers, other versions) programs are only slower.
 */
const compileProgram = (bytes: Uint8Array): Promise<WebAssembly.Module> => compilePreemptible(bytes as Uint8Array<ArrayBuffer>, yieldToEventLoop, (own) => {
	const node = typeof process === "undefined" ? undefined : process;
	const wanted = node?.versions?.v8?.startsWith("13.6.") && !/wasm[-_]branch[-_]hinting/.test(`${node.execArgv} ${node.env?.NODE_OPTIONS}`); // else as the user has it
	const v8 = wanted ? node!.getBuiltinModule?.("node:v8") : undefined;
	v8?.setFlagsFromString("--experimental-wasm-branch-hinting");
	const module = WebAssembly.compile(own);
	v8?.setFlagsFromString("--no-experimental-wasm-branch-hinting");
	return module;
});

export class ProgHost {
	#opts: ProgHostOptions;
	#exports: WebAssembly.Exports | undefined;
	#fault: ((len: number) => Promise<unknown>) | undefined;
	#progs = new Map<number, Loaded>();
	#counts = { cached: 0 };
	/** As kwwasi's (WasiExecOptions.moduleCache). */
	#cache = new ModuleCache(16, 512 << 20, this.#counts, compileProgram);
	/** The key in #cache for a file's identity (as ModuleCache.acquire(), but lookup() must answer at once). */
	#known = new Map<string, string>();
	#received = 0;
	#tramp: WebAssembly.Module | undefined;
	#shim: WebAssembly.Module | undefined;
	#fuel: WebAssembly.Module | undefined;
	/** prog-enter.wat's instance: "enter", and the table with free entries (0 is never used). */
	#enter: { enter: unknown; table: WebAssembly.Table } | undefined;
	#free: number[] = [];
	/** Every shim's own memory: constants. */
	#own: WebAssembly.Memory | undefined;

	constructor(opts: ProgHostOptions) {
		this.#opts = opts;
	}

	/** Bind to the kernel's instance, before it starts. */
	attach(exports: WebAssembly.Exports): void {
		this.#exports = exports;
		if (typeof exports.kw_prog_fault === "function")
			this.#fault = WebAssembly.promising(exports.kw_prog_fault as (len: number) => unknown) as (len: number) => Promise<unknown>;
	}

	imports(): Record<string, unknown> {
		return {
			wasm_driver_prog_init: (): number => {
				if (!this.#opts.enabled) return ENODEV;
				if (this.#opts.supported()) return 0;
				this.#opts.log("[prog] WebAssembly programs need the UP kernel with a 32-bit memory; not offered");
				return ENODEV;
			},
			wasm_prog_lookup: (id: number, ident: bigint): number => this.#lookup(id, Number(ident)),
			wasm_prog_compile: (id: number, ptr: bigint, len: bigint, more: number): number => this.#compile(id, Number(ptr), Number(len), more),
			wasm_prog_status: (id: number): number => this.#progs.get(id)?.status ?? ENOENT,
			wasm_prog_attach: (id: number, slot: number, pa: bigint, va: bigint, len: number, task: bigint): number => {
				try {
					return this.#attach(id, slot, Number(pa), va, len, task);
				} catch (e) {
					// No link or start error: #unfit() looked at the imports. V8's RangeError for a memory it cannot have.
					const memory = e instanceof RangeError || /memory/i.test(String((e as Error)?.message));
					this.#opts.log(`[prog] cannot instantiate the program: ${(e as Error)?.message ?? e}`);
					return memory ? ENOMEM : ENOEXEC;
				}
			},
			wasm_prog_free: (id: number): void => {
				const index = this.#progs.get(id)?.index;
				if (index !== undefined) {
					this.#enter!.table.set(index, null);
					this.#free.push(index);
				}
				this.#progs.delete(id);
			},
		};
	}

	/** @internal For tests. */
	get stats(): ProgStats {
		const entries = this.#enter?.table.length ?? 1;
		return { loaded: this.#progs.size, attached: entries - 1 - this.#free.length, received: this.#received, cached: this.#counts.cached, entries };
	}

	#program(id: number): Loaded {
		let p = this.#progs.get(id);
		if (!p) this.#progs.set(id, (p = { chunks: [], status: EINPROGRESS }));
		return p;
	}

	#lookup(id: number, ptr: number): number {
		const p = this.#program(id);
		p.identity = new Uint8Array(this.#opts.memory().buffer as ArrayBuffer, ptr, IDENTITY).join();
		const key = this.#known.get(p.identity);
		p.compiled = key === undefined ? undefined : this.#cache.compiled(key);
		if (!p.compiled) return ENOENT;
		p.sent = true;
		p.status = 0;
		return 0;
	}

	#compile(id: number, ptr: number, len: number, more: number): number {
		const p = this.#program(id);
		if (p.sent) return EINVAL;
		p.chunks.push(new Uint8Array(this.#opts.memory().buffer as ArrayBuffer, ptr, len).slice());
		if (more === MORE) return 0;
		p.sent = true;
		this.#received++;
		const chunks = p.chunks;
		p.chunks = [];
		const compile = async (): Promise<void> => {
			const { key, module } = await this.#cache.compile(new Uint8Array(await new Blob(chunks).arrayBuffer()));
			const compiled = await module;
			const unfit = this.#unfit(compiled);
			if (unfit) throw new Error(unfit);
			p.compiled = compiled;
			p.status = 0;
			if (more !== LAST_SAME || p.identity === undefined) return;
			this.#known.delete(p.identity);
			this.#known.set(p.identity, key);
			if (this.#known.size > ModuleCache.ID_LIMIT) this.#known.delete(this.#known.keys().next().value!);
		};
		compile().catch((e: unknown) => {
			p.status = ENOEXEC;
			this.#opts.log(`[prog] not a program for a task's stack: ${(e as Error)?.message ?? e}`);
		}).then(() => this.#opts.raise());
		return 0;
	}

	/** Why a module cannot run here (it may as one of kwwasi's), or undefined. */
	#unfit({ module, memory }: Compiled): string | undefined {
		if (memory?.memory64) return "a 64-bit memory";
		if (memory?.shared) return "a shared memory";
		for (const i of WebAssembly.Module.imports(module)) {
			const known = i.kind === "function" ? WASI_MODULES.includes(i.module) || (i.module === "kw_prog" && i.name === "poll")
				: i.kind === "memory" && memory && i.module === WASI_MEMORY.module && i.name === WASI_MEMORY.name;
			if (!known) return `it imports ${i.module}.${i.name}`;
		}
		const exports = WebAssembly.Module.exports(module);
		if (!exports.some((e) => e.name === "_start" && e.kind === "function")) return "no _start export (not a WASI command)";
		if (!memory && !exports.some((e) => e.name === "memory" && e.kind === "memory")) return "it exports no memory";
		return undefined;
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

	#attach(id: number, slot: number, pa: number, va: bigint, len: number, task: bigint): number {
		const p = this.#progs.get(id), kernel = this.#exports, stack = this.#opts.stackOf(task);
		if (!p?.compiled || !kernel) return ENOENT; // the module's host is gone: a restored snapshot
		if (!stack || stack.prog || p.index !== undefined) return EINVAL;
		const memory = this.#opts.memory();
		// Read once: the process may write there at any time, and the shim trusts these.
		const header = new Uint32Array(memory.buffer.slice(pa, pa + ARGS_HEADER));
		const [argc, argvLen, envc, envLen, cwd] = header as unknown as [number, number, number, number, number];
		const args = Math.ceil((ARGS_HEADER + argvLen + envLen) / 16) * 16;
		if (args + SCRATCH_MIN > len) return EFAULT;
		const strings = new Uint8Array(memory.buffer as ArrayBuffer, pa + ARGS_HEADER, Math.min(argvLen, MESSAGE_MAX / 2)).slice();
		const end = strings.indexOf(0);

		const constant = (value: number | bigint): WebAssembly.Global =>
			new WebAssembly.Global({ value: typeof value === "bigint" ? "i64" : "i32" } as WebAssembly.GlobalDescriptor, value);
		this.#tramp ??= new WebAssembly.Module(unbase64(progTrampWasm));
		this.#shim ??= new WebAssembly.Module(unbase64(progShimWasm));
		if (!this.#own) {
			this.#own = new WebAssembly.Memory({ initial: 1, maximum: 1 });
			new Uint8Array(this.#own.buffer, 0, 256).forEach((_, i, own) => (own[i] = i ? wasiErrno(i) : 0));
		}
		const { table, poll, ...all } = new WebAssembly.Instance(this.#tramp).exports;
		// Preview 1, and preview 0, whose own variants end in "0"; it has no sock_accept.
		const wasi: Record<string, Record<string, WebAssembly.ImportValue>> = { wasi_snapshot_preview1: {}, wasi_unstable: {} };
		for (const [name, fn] of Object.entries(all)) {
			if (name.endsWith("0")) continue;
			wasi.wasi_snapshot_preview1![name] = fn as WebAssembly.ImportValue;
			if (name !== "sock_accept") wasi.wasi_unstable![name] = (all[`${name}0`] ?? fn) as WebAssembly.ImportValue;
		}
		const { module, memory: limits } = p.compiled;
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

		p.index = this.#entry(slot, shim.run);
		stack.prog = { id, inKernel: shim.in_kernel as WebAssembly.Global, name: new TextDecoder().decode(end < 0 ? strings : strings.subarray(0, end)), pa, len };
		return p.index;
	}

	/**
	 * A task's stack ended with `e`. True if that was its program's end; when
	 * the program trapped, the task goes on in the kernel on a fresh stack,
	 * where it writes the message (kwwasi's words) and exits. False: a trap in
	 * the kernel.
	 */
	stackEnded(stack: TaskStack, e: unknown, onEnd: (e: unknown) => void): boolean {
		const prog = stack.prog;
		if (!prog) return false;
		if (stack.dropped) return true;
		if (prog.inKernel.value || !this.#fault) return false;
		const why = `${e instanceof WebAssembly.RuntimeError ? "wasm trap: " : ""}${(e as Error)?.message ?? e}`;
		const room = new Uint8Array(this.#opts.memory().buffer as ArrayBuffer, prog.pa, Math.min(prog.len, MESSAGE_MAX));
		const { written } = new TextEncoder().encodeInto(`kwwasi: ${prog.name}: ${why}\n`, room);
		this.#fault(written).then(() => onEnd(new Error("kw_prog_fault returned")), onEnd);
		return true;
	}
}
