// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwprog's host side (experimental): guest programs that are WebAssembly
// modules and run on their task's own stack in the kernel (kernel:
// arch/wasm/kernel/kwprog.c, whose top describes the whole).
//
// The host compiles a module when the kernel asks (wasm_prog_compile), and
// instantiates it for the task that will run it (wasm_prog_attach): three
// instances, prog-tramp.wat, the program and prog-shim.wat, wired to each
// other and to the kernel's exports, and the shim's entry in the kernel's
// function table. No function of this file is ever between the program and
// the kernel: JSPI cannot suspend a stack with a JavaScript frame on it.
// What a program imports of WASI and the shim does not have answers ENOSYS
// here, which is only a leaf.
//
// A trap in the program unwinds the task's stack down to the kernel's entry
// (ret_from_fork, a promising export), whose promise then rejects:
// stackEnded() tells the program's end apart from a kernel's trap.

import { progShimWasm, progTrampWasm } from "./prog-shim.ts";
import { wasiErrno } from "./wasi-program.ts";

const ENOENT = -2, ENOEXEC = -8, EFAULT = -14, ENODEV = -19, EINVAL = -22, EINPROGRESS = -115;
const SIGILL = 4, SIGABRT = 6, SIGFPE = 8, SIGSEGV = 11;
const WASI_ENOSYS = 52;
/** struct kwprog_args, and KWPROG_SCRATCH_MIN (uapi/linux/kwprog.h). */
const ARGS_HEADER = 16, SCRATCH_MIN = 16384;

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
}

interface Loaded {
	chunks: Uint8Array<ArrayBuffer>[] | undefined;
	module: WebAssembly.Module | undefined;
	status: number;
	/** The table slot it has, and what was there. */
	slot?: number;
	saved?: unknown;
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

/** The signal a trap ends the program with. Engines word them differently: SIGILL if in doubt. */
function trapSignal(e: unknown): number {
	const m = String((e as Error)?.message ?? e);
	if (e instanceof RangeError || /out of bounds|out-of-bounds|stack|null function/i.test(m)) return SIGSEGV;
	if (e instanceof WebAssembly.RuntimeError) return /divi|remainder|overflow|unrepresentable/i.test(m) ? SIGFPE : SIGILL;
	return SIGABRT; // an exception of its own that nothing caught
}

export class ProgHost {
	#opts: ProgHostOptions;
	#exports: WebAssembly.Exports | undefined;
	#fault: ((signo: number) => Promise<unknown>) | undefined;
	#progs = new Map<number, Loaded>();
	#tramp: WebAssembly.Module | undefined;
	#shim: WebAssembly.Module | undefined;

	constructor(opts: ProgHostOptions) {
		this.#opts = opts;
	}

	/** Bind to the kernel's instance, before it starts. */
	attach(exports: WebAssembly.Exports): void {
		this.#exports = exports;
		if (typeof exports.kw_prog_fault === "function")
			this.#fault = WebAssembly.promising(exports.kw_prog_fault as (signo: number) => unknown) as (signo: number) => Promise<unknown>;
	}

	imports(): Record<string, unknown> {
		return {
			wasm_driver_prog_init: (): number => {
				if (!this.#opts.enabled) return ENODEV;
				if (this.#opts.supported()) return 0;
				this.#opts.log("[prog] WebAssembly programs need the UP kernel with a 32-bit memory; not offered");
				return ENODEV;
			},
			wasm_prog_compile: (id: number, ptr: bigint, len: bigint, more: number): number => this.#compile(id, Number(ptr), Number(len), !!more),
			wasm_prog_status: (id: number): number => this.#progs.get(id)?.status ?? ENOENT,
			wasm_prog_attach: (id: number, slot: number, pa: bigint, va: bigint, len: number, task: bigint): number => {
				try {
					return this.#attach(id, slot, Number(pa), va, len, task);
				} catch (e) {
					this.#opts.log(`[prog] cannot instantiate the program: ${(e as Error)?.message ?? e}`);
					return ENOEXEC;
				}
			},
			wasm_prog_free: (id: number): void => {
				const p = this.#progs.get(id);
				if (p?.slot !== undefined) (this.#exports!.__indirect_function_table as WebAssembly.Table).set(p.slot, p.saved);
				this.#progs.delete(id);
			},
		};
	}

	#compile(id: number, ptr: number, len: number, more: boolean): number {
		let p = this.#progs.get(id);
		if (!p) this.#progs.set(id, (p = { chunks: [], module: undefined, status: EINPROGRESS }));
		if (!p.chunks) return EINVAL;
		p.chunks.push(new Uint8Array(this.#opts.memory().buffer as ArrayBuffer, ptr, len).slice());
		if (more) return 0;
		const chunks = p.chunks;
		p.chunks = undefined;
		void new Response(new Blob(chunks)).arrayBuffer().then((bytes) => WebAssembly.compile(bytes)).then((module) => {
			p.module = module;
			p.status = 0;
		}, (e: unknown) => {
			p.status = ENOEXEC;
			this.#opts.log(`[prog] not a WebAssembly module: ${(e as Error)?.message ?? e}`);
		}).then(() => this.#opts.raise());
		return 0;
	}

	#attach(id: number, slot: number, pa: number, va: bigint, len: number, task: bigint): number {
		const p = this.#progs.get(id), kernel = this.#exports, stack = this.#opts.stackOf(task);
		if (!p?.module || !kernel) return ENOENT; // the module's host is gone: a restored snapshot
		if (!stack || stack.prog) return EINVAL;
		const memory = this.#opts.memory();
		// Read once: the process may write there at any time, and the shim trusts these.
		const header = new Uint32Array(memory.buffer.slice(pa, pa + ARGS_HEADER));
		const [argc, argvLen, envc, envLen] = header as unknown as [number, number, number, number];
		const args = Math.ceil((ARGS_HEADER + argvLen + envLen) / 16) * 16;
		if (args + SCRATCH_MIN > len) return EFAULT;

		const constant = (value: number | bigint): WebAssembly.Global =>
			new WebAssembly.Global({ value: typeof value === "bigint" ? "i64" : "i32" } as WebAssembly.GlobalDescriptor, value);
		this.#tramp ??= new WebAssembly.Module(unbase64(progTrampWasm));
		this.#shim ??= new WebAssembly.Module(unbase64(progShimWasm));
		const tramp = new WebAssembly.Instance(this.#tramp).exports;
		const { table, poll, ...wasi } = tramp;
		const nosys: Record<string, WebAssembly.ImportValue> = {};
		for (const i of WebAssembly.Module.imports(p.module))
			if (i.module === "wasi_snapshot_preview1" && i.kind === "function") nosys[i.name] = () => WASI_ENOSYS;
		const program = new WebAssembly.Instance(p.module, {
			wasi_snapshot_preview1: { ...nosys, ...wasi } as WebAssembly.ModuleImports,
			kw_prog: { poll: poll! } as WebAssembly.ModuleImports,
		}).exports;
		if (!(program.memory instanceof WebAssembly.Memory) || typeof program._start !== "function")
			throw new Error("it exports no memory or no _start (not a WASI command)");
		const shim = new WebAssembly.Instance(this.#shim, {
			kernel: { memory, kw_prog_syscall: kernel.kw_prog_syscall!, kw_prog_poll: kernel.kw_prog_poll! },
			prog: { memory: program.memory, _start: program._start },
			tramp: { table: table! },
			window: { pa: constant(pa + args), va: constant(va + BigInt(args)), len: constant(len - args) },
			args: { pa: constant(pa + ARGS_HEADER), argc: constant(argc), argv_len: constant(argvLen), envc: constant(envc), env_len: constant(envLen) },
		} as WebAssembly.Imports).exports;
		new Uint8Array((shim.own as WebAssembly.Memory).buffer, 0, 256).forEach((_, i, own) => (own[i] = i ? wasiErrno(i) : 0));

		const fns = kernel.__indirect_function_table as WebAssembly.Table;
		p.saved = fns.get(slot);
		p.slot = slot;
		fns.set(slot, shim.run);
		stack.prog = { id, inKernel: shim.in_kernel as WebAssembly.Global };
		return 0;
	}

	/**
	 * A task's stack ended with `e`. True if that was its program's end; when
	 * the program trapped, the task goes on in the kernel on a fresh stack,
	 * and dies there. False: a trap in the kernel.
	 */
	stackEnded(stack: TaskStack, e: unknown, onEnd: (e: unknown) => void): boolean {
		const prog = stack.prog;
		if (!prog) return false;
		if (stack.dropped) return true;
		if (prog.inKernel.value || !this.#fault) return false;
		const signo = trapSignal(e);
		this.#opts.log(`[prog] a program trapped (signal ${signo}): ${(e as Error)?.message ?? e}`);
		this.#fault(signo).then(() => onEnd(new Error("kw_prog_fault returned")), onEnd);
		return true;
	}
}
