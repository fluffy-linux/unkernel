// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// kwprog's host side: guest programs that are WebAssembly modules, whose
// system calls the kernel does as their process's (kernel:
// arch/wasm/kernel/kwprog.c, whose top describes the whole).
//
// It is in the thread of the kernel, of CPU 0's on SMP. ProgHost offers the
// device and has the modules: it compiles one when the kernel asks
// (wasm_prog_compile; or has it from before, wasm_prog_lookup). Each program
// then runs in a worker (prog-worker.ts), which ProgServer starts and talks to
// (prog-serve.ts).
//
// What cannot run this way (threads, other imports, no memory left) is an
// error for the kernel to return; the carrier in the guest then runs the
// program through wasi-exec.ts, which also has the messages about it.

import { ProgServer, RUNNING_MAX } from "./prog-serve.ts";
import { isProvided, shimBytes } from "./prog-worker.ts";
import { type Compiled, importedMemory, ModuleCache, tooMany, wasiSharedChannelAvailable } from "./wasi-exec.ts";
import { WASI_MEMORY } from "./wasi-common.ts";
import type { WasiProgramEndpoint } from "./wasi-program.ts";

const ENOENT = -2, ENOEXEC = -8, ENOMEM = -12, ENODEV = -19, EINVAL = -22, EINPROGRESS = -115;
/** struct kw_prog_identity, and what follows a chunk (kwprog.c). */
const IDENTITY = 40, MORE = 1, LAST_SAME = 2;
/** At most this much of modules that the guest sent and that are not compiled yet: any user can send them (bytes). */
const PENDING_MAX = 128 << 20;
/** ... of which a program that sent nothing for so long (ms) leaves its part to another: its file may be a FUSE server's. */
const STALLED_MS = 5000;
/** At most this much of modules that programs hold, loaded or running, each module once (bytes): any user can load them and wait. */
const LOADED_MAX = 256 << 20;
/** A module up to this size does not wait for the compilation of a larger one (bytes). */
const SMALL_MODULE = 1 << 20;

interface Loaded {
	/** What came of the module, until it is compiled, and its size. */
	chunks: Uint8Array<ArrayBuffer>[];
	bytes: number;
	/** When the last of it came (performance.now()). */
	at: number;
	/** Every chunk came, or none is needed. */
	sent?: boolean;
	compiled?: Compiled;
	status: number;
	/** The module file's identity, when that is settled. */
	identity?: string;
}

/** Counters (InstanceStats.wasmPrograms). */
export interface ProgStats {
	/** Programs the kernel knows, and those that run. */
	loaded: number;
	running: number;
	/** Modules sent by the guest, and compiled ones kept. */
	received: number;
	cached: number;
	/** The workers they run in: all, and those without a program. */
	workers: number;
	idle: number;
}

/**
 * Why a program cannot have an import here (over kwwasi's connection it may), or undefined. A WASI function that there
 * is not is no exception: what answered ENOSYS for it would be a JavaScript function of a type that the program
 * chooses, whose wrapper nothing keeps (shimImports()).
 */
function foreign({ module, name, kind }: WebAssembly.ModuleImportDescriptor): string | undefined {
	const known = kind === "function" ? isProvided(module, name)
		: kind === "memory" && module === WASI_MEMORY.module && name === WASI_MEMORY.name;
	return known ? undefined : `it imports ${module}.${name}`;
}

const unfitMemory = (memory: Compiled["memory"]): string | undefined =>
	memory?.memory64 ? "a 64-bit memory" : memory?.shared ? "a shared memory" : undefined;

/** Why a module cannot run here, as far as its first bytes tell: before it is all taken from the guest and compiled. */
function unfitStart(bytes: Uint8Array): string | undefined {
	let why = tooMany(bytes);
	if (why) return why;
	try {
		const memory = importedMemory(bytes, (i) => (why ??= foreign(i)));
		return why ?? unfitMemory(memory);
	} catch {
		return why; // they end within the imports
	}
}

export interface ProgHostOptions {
	memory: () => WebAssembly.Memory;
	log: (msg: string) => void;
	enabled: boolean | undefined;
	/** ProgServerOptions'. */
	max?: number;
	spinUs?: number;
	cpus: number;
	/** The kernel has a 32-bit memory, which the shim is made for. */
	supported: () => boolean;
	/** Raise WASM_IRQ_PROG. */
	raise: () => void;
	/** Start a worker running serveWasiProgram(); without it there is no device. */
	spawnWasi?: () => WasiProgramEndpoint;
	/** Raise WASM_IRQ_PROG_CALL. */
	raiseCall?: () => void;
	/** ProgServerOptions.clockOffset. */
	clockOffset: () => Float64Array;
}

/** The device and the modules. */
export class ProgHost {
	#opts: ProgHostOptions;
	#progs = new Map<number, Loaded>();
	/** The modules that #progs hold, by how many each, and their size together (LOADED_MAX). */
	#held = new Map<Compiled, number>();
	#heldBytes = 0;
	#counts = { cached: 0 };
	/** Compiled code takes several times its module's size. */
	#cache = new ModuleCache(16, 128 << 20, this.#counts);
	/** The programs that run. */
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
		this.server = new ProgServer({
			memory: opts.memory, log: opts.log, spawn: opts.spawnWasi, max: opts.max, spinUs: opts.spinUs, cpus: opts.cpus,
			compiled: (id) => this.#progs.get(id)?.compiled, raise: () => opts.raiseCall?.(), died: opts.raise, clockOffset: opts.clockOffset,
		});
	}

	#valid: boolean | undefined;
	/** Why programs cannot run here, or undefined. */
	#unable(): string | undefined {
		if (!this.#opts.supported()) return "a kernel with a 64-bit memory";
		if (!this.#opts.spawnWasi || !wasiSharedChannelAvailable()) return "no shared memory between threads here";
		return (this.#valid ??= WebAssembly.validate(shimBytes())) ? undefined : "the engine lacks something the shim needs (several memories, exceptions)";
	}

	imports(): Record<string, unknown> {
		return {
			wasm_driver_prog_init: (): number => {
				if (!this.#opts.enabled) return ENODEV;
				const why = this.#unable();
				if (why) this.#opts.log(`[prog] no /dev/kwprog for WebAssembly programs: ${why}`);
				return why ? ENODEV : 0;
			},
			wasm_prog_lookup: (id: number, ident: bigint): number => this.#lookup(id, Number(ident)),
			wasm_prog_compile: (id: number, ptr: bigint, len: bigint, more: number): number => this.#compile(id, Number(ptr), Number(len), more),
			wasm_prog_status: (id: number): number => this.#progs.get(id)?.status ?? ENOENT,
			wasm_prog_free: (id: number): void => {
				const p = this.#progs.get(id);
				if (!p) return;
				this.#pending -= p.bytes;
				p.chunks.length = 0; // #queues may hold `p` for long yet
				this.#progs.delete(id);
				if (p.compiled) this.#release(p.compiled);
			},
			...this.server.imports(),
		};
	}

	/** Whether programs run here: the device is offered, or a resumed guest's takes programs. */
	get enabled(): boolean {
		return !!this.#opts.enabled && !this.#unable();
	}

	get stats(): ProgStats {
		return { loaded: this.#progs.size, running: this.server.running, received: this.#received, ...this.#counts, ...this.server.workers };
	}

	/** Undefined: too many are loaded. Each has pages of the guest's too, which no process may have mapped. */
	#program(id: number): Loaded | undefined {
		let p = this.#progs.get(id);
		if (!p && this.#progs.size < 2 * (this.#opts.max ?? RUNNING_MAX)) this.#progs.set(id, (p = { chunks: [], bytes: 0, at: 0, status: EINPROGRESS }));
		return p;
	}

	/** Give `p` its module, and its status. */
	#hold(p: Loaded, compiled: Compiled): void {
		const others = this.#held.get(compiled) ?? 0;
		if (!others && this.#heldBytes + compiled.bytes > LOADED_MAX) {
			p.status = ENOMEM;
			return;
		}
		if (!others) this.#heldBytes += compiled.bytes;
		this.#held.set(compiled, others + 1);
		p.compiled = compiled;
		p.status = 0;
	}
	#release(compiled: Compiled): void {
		const others = this.#held.get(compiled)! - 1;
		if (others) this.#held.set(compiled, others);
		else {
			this.#held.delete(compiled);
			this.#heldBytes -= compiled.bytes;
		}
	}

	#lookup(id: number, ptr: number): number {
		const p = this.#program(id);
		if (!p) return ENOMEM;
		p.identity = new Uint8Array(this.#opts.memory().buffer, ptr, IDENTITY).join();
		const compiled = this.#cache.lookup(p.identity);
		if (!compiled) return ENOENT;
		p.sent = true;
		this.#hold(p, compiled);
		return p.status; // an error: the kernel sends the module, and #compile() has the same one
	}

	/** Room for `len` bytes more that wait, perhaps those of programs whose files do not go on. */
	#room(len: number): boolean {
		for (const p of this.#progs.values()) {
			if (this.#pending + len <= PENDING_MAX) break;
			if (p.sent || !p.bytes || performance.now() - p.at < STALLED_MS) continue;
			this.#pending -= p.bytes;
			p.bytes = p.chunks.length = 0;
			p.status = ENOMEM;
		}
		return this.#pending + len <= PENDING_MAX;
	}

	#compile(id: number, ptr: number, len: number, more: number): number {
		if (!this.enabled) return ENOEXEC; // a snapshot of a guest that was offered the device
		const p = this.#program(id);
		if (!p) return ENOMEM;
		if (p.status !== EINPROGRESS) return p.status || EINVAL;
		if (p.sent) return EINVAL;
		const bytes = new Uint8Array(this.#opts.memory().buffer, ptr, len).slice();
		const unfit = p.bytes ? undefined : unfitStart(bytes);
		if (unfit) {
			this.#refuse(p, unfit);
			return ENOEXEC;
		}
		if (!this.#room(len)) return ENOMEM;
		p.at = performance.now();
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
				await this.#build(id, p, bytes, more === LAST_SAME);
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
		this.#opts.log(`[prog] not a program for /dev/kwprog: ${why}`);
	}

	/** Compile what came for `p`, program `id`, `size` bytes; `same`: they are its identity's. */
	async #build(id: number, p: Loaded, size: number, same: boolean): Promise<void> {
		const bytes = new Uint8Array(size);
		let at = 0;
		for (const chunk of p.chunks.splice(0)) {
			bytes.set(chunk, at);
			at += chunk.length;
		}
		const { key, module } = await this.#cache.compile(bytes);
		const compiled = await module, unfit = this.#unfit(compiled);
		if (unfit) throw new Error(unfit);
		if (this.#progs.get(id) === p) this.#hold(p, compiled); // else freed meanwhile
		if (same && p.identity !== undefined) this.#cache.remember(p.identity, key);
	}

	/** Why a module cannot run here (it may over kwwasi's connection), or undefined. */
	#unfit({ module, memory }: Compiled): string | undefined {
		const why = unfitMemory(memory) ?? WebAssembly.Module.imports(module).map(foreign).find(Boolean);
		if (why) return why;
		const exports = WebAssembly.Module.exports(module);
		if (!exports.some((e) => e.name === "_start" && e.kind === "function")) return "no _start export (not a WASI command)";
		if (!memory && !exports.some((e) => e.name === "memory" && e.kind === "memory")) return "it exports no memory";
		return undefined;
	}
}
