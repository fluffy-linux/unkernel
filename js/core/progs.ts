// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The host's part of WebAssembly programs for a kernel on several CPUs (the
// kernel's: arch/wasm/kernel/prog.c, and progs.c, whose top describes what is
// different from one CPU; prog.ts is the host's part for that). Each CPU's
// thread has one of these.
//
// The kernel says what a process is: a memory, and a list of files with their
// places in the memory and in the function table. This thread makes that of it
// which cannot be shared, when the kernel asks for it (wasm_prog_ready): the
// table, an instance for each file, the shim between them and the kernel
// (progs-shim.wat). It keeps them for the next process that has this memory:
// as each start of a program has the same files in the same places, that one's
// instances are there already. But a user's own code can be such that it could
// have put anything into the tables (prog-user.ts): after a process that had
// such code the memory begins another life, in which nothing of this is used.
//
// Memories and compiled modules go to all other CPUs' threads as soon as they
// exist, by a message port to each. The kernel counts what was sent to a CPU
// and what has arrived there (struct kw_prog_cpu), and lets a thread return to
// its event loop when something is on its way.
//
// No function of this file is ever between a program and the kernel: JSPI
// cannot suspend a stack with a JavaScript frame on it.

import { FRAMES, SIGABRT, SIGILL, SIGNALS, constant, most, only, own, owner, places, room, variable, wire, words } from "./prog.ts";
import { collect, collectNow, thread } from "./prog-clock.ts";
import { REFUEL_EXPORT } from "./prog-preempt.ts";
import { progPagesWasm } from "./prog-shim.ts";
import { compile, Job, tame, type Tamed } from "./prog-user.ts";
import { progsEnterWasm, progsMemoryWasm, progsShimWasm } from "./progs-shim.ts";

const ENOEXEC = -8, EAGAIN = -11, ENOMEM = -12, EBUSY = -16;

/** struct kw_prog_cpu (the kernel's asm/progs.h): its size, and where its words are. */
const CPU = 128, RUNNING = 16, USER = 20, SENT = 24, GOT = 28, IRQS = 32, TICK = 40;
/** struct kw_part (progs.c): so many in each piece of the list, four words each. */
const PIECE = 128;
/** What progs-enter.wat's table has for each memory: these of its shim, and these of its keeper. */
const SHIM = ["run", "call"], KEEPER = ["copy_from", "copy_to", "clear", "kick", "swap"], ENTRIES = SHIM.length + KEEPER.length;

/** A file's modules, compiled once for all processes and CPUs. What a CPU has made comes from it, so the parts of one file can come here in any order. */
interface File {
	module?: WebAssembly.Module;
	/** What the second module is made of, since a process needed it, and that itself, since one did here. */
	second?: Uint8Array;
	resume?: Tamed;
	/** A user has brought it (prog-user.ts). Then of its module: Tamed.reach. */
	user?: boolean;
	reach: number;
	/** What makes one of the two, here. */
	job?: Job<Tamed>;
}

/** One of a process's files on this CPU. */
interface Part {
	file: number;
	/** Where its data are in the memory, and its functions in the table. */
	memory: number;
	table: number;
	functions: number;
	modules: File;
	/** Its places in the table of the second modules, by which a frame says whose it is. */
	base: number;
	places: number;
	/** What its second module may import: what it had itself, and what it exports. */
	imports: Record<string, unknown>;
	exports: WebAssembly.Exports;
	/** The second module's instance is made. */
	ready?: boolean;
}

/** What runs a process on this CPU. */
interface Shell {
	table: WebAssembly.Table;
	/** The second modules'. */
	resumes: WebAssembly.Table;
	/** What all its files import. */
	common: Record<string, unknown>;
	shim: WebAssembly.Exports;
	/** The first of them are the process's; behind them may be some of the last one's. */
	parts: Part[];
}

/** A memory on this CPU. */
interface Place {
	memory: WebAssembly.Memory;
	/** Where the kernel keeps who has it. */
	known: number;
	keeper: WebAssembly.Exports;
	/** What copies another one's content into it, and which. */
	copier?: { from: WebAssembly.Memory; copy: (from: number, to: number) => void };
	shell?: Shell;
	/** The memory's life that this shell is from. */
	life?: number;
}

/** From one CPU's thread to another's. */
type Message =
	| { memory: number; object: WebAssembly.Memory; end: number; known: number }
	| { file: number; module: WebAssembly.Module; user: boolean; reach: number }
	| { file: number; second: Uint8Array }
	| { file: number; resume: Tamed }
	| { forget: number }
	| { drop: number; known: number }
	| { collect: true }
	| { kept: string; compiled: WebAssembly.Module; from: number }
	| { used: string }
	| { keep: string; content: Uint8Array; from: number }
	| { peer: number; port: MessagePort };

/** What another CPU's thread gets to begin with (CpuInit.progs). */
export interface ProgsInit {
	/** The address of kw_prog_cpus. */
	cpus: number;
	programsMiB?: number;
	programMiB?: number;
	/** The other CPUs, and a port to each. */
	peers: [number, MessagePort][];
}

export interface ProgsHostOptions {
	cpu: number;
	/** How many CPUs there can be (CPU 0's host only). */
	cpus?: number;
	/** The kernel's memory. */
	memory: () => WebAssembly.Memory;
	/** KernelConfig.programsMiB and programMiB. */
	programsMiB?: number;
	programMiB?: number;
	log: (message: string) => void;
	/** What keeps modules from visit to visit (web/prog-store.ts; CPU 0's host only). `ready` hears of those that it has, one by one. */
	store?: (ready: (name: string, module: WebAssembly.Module, second: number) => void) => Promise<Store | undefined>;
}

/** (ProgStore.) A name tells what is in a file, for good. */
interface Store {
	used(name: string): void;
	keep(name: string, bytes: Uint8Array, second: number): void;
}

export class ProgsHost {
	#opts: ProgsHostOptions;
	#cpu: number;
	#kernel: Record<string, unknown> = {};
	#fault: (() => Promise<unknown>) | undefined;
	/** The kernel's memory, in words, and where kw_prog_cpus is in it. */
	#k!: Int32Array;
	#cpus = 0;
	#places = new Map<number, Place>();
	/** By the kernel's number for each; in #pieces what there is of one that the kernel is sending. */
	#files = new Map<number, File>();
	#pieces = new Map<number, Uint8Array[]>();
	/** Modules of earlier visits, by their names, and where the second ones begin in the files; and the names of files that the kernel is sending because they aren't among these. */
	#kept = new Map<string, { module: WebAssembly.Module; second: number }>();
	#names = new Map<number, string>();
	#store: Store | undefined;
	#peers = new Map<number, MessagePort>();
	/** What this thread has made for all, for a peer that comes later. */
	#made = new Map<string, Message>();
	/** The last trap, or why a file cannot run: in words, and the signal that says so. */
	#why = "";
	/** Where the C stack ended then. */
	#sp = 0n;
	#signal = SIGILL;
	/** CPU 0's thread has it, from the first memory on; and here is what it wants to know. */
	#clock: ProgsClock | undefined;
	#clockStart: ClockStart | undefined;
	#keeper = own(progsMemoryWasm);
	#shim = own(progsShimWasm);
	#enter = new WebAssembly.Instance(own(progsEnterWasm)).exports;
	/** Whose code runs (progs-shim.wat). */
	#running = variable("i32");
	/** An exception crosses files only if they have the same tag for it; it never leaves its process, nor its thread's stack. */
	#tags = {
		__cpp_exception: new WebAssembly.Tag({ parameters: ["i64"] }),
		__c_longjmp: new WebAssembly.Tag({ parameters: ["i64"] }),
	};

	constructor(opts: ProgsHostOptions) {
		this.#opts = opts;
		this.#cpu = opts.cpu;
		void opts.store?.((name, module, second) => {
			this.#kept.set(name, { module, second });
			this.#make(`kept ${name}`, { kept: name, compiled: module, from: second });
		}).then((store) => { this.#store = store; });
	}

	/** Another CPU's thread, before its kernel's instance is there. */
	begin(init: ProgsInit): void {
		this.#k = new Int32Array(this.#opts.memory().buffer);
		this.#cpus = init.cpus;
		for (const [cpu, port] of init.peers) this.#peer(cpu, port);
	}

	/** Bind to the kernel's instance, before it starts. */
	attach(exports: WebAssembly.Exports): void {
		const { kw_prog_syscall, kw_prog_poll, kw_prog_yield, kw_prog_cpus, kw_prog_clock } = exports;
		this.#k = new Int32Array(this.#opts.memory().buffer);
		this.#cpus = Number((kw_prog_cpus as WebAssembly.Global).value);
		this.#kernel = { memory: this.#opts.memory(), kw_prog_syscall, kw_prog_poll, kw_prog_yield, cpus: constant("i32", this.#cpus), cpu: constant("i32", this.#cpus + this.#cpu * CPU), me: constant("i32", (1 << this.#cpu) | 0), running: this.#running };
		this.#fault = WebAssembly.promising(exports.kw_prog_fault as () => unknown) as () => Promise<unknown>;
		if (!this.#cpu) this.#clockStart = { k: this.#k, cpus: this.#cpus >> 2, count: this.#opts.cpus ?? 1, asleep: Number((kw_prog_clock as WebAssembly.Global).value) >> 2 };
	}

	/** For the thread of CPU `cpu`, which is about to be started: a way to each other one. */
	join(cpu: number): ProgsInit {
		// (A restored snapshot has the counts of another session.)
		for (const word of [SENT, GOT]) for (const c of this.#peers.size ? [cpu] : [cpu, this.#cpu]) Atomics.store(this.#k, this.#word(c, word), 0);
		const peers: [number, MessagePort][] = [], others = [this.#cpu, ...this.#peers.keys()].filter((other) => other !== cpu);
		this.#peers.delete(cpu);
		for (const other of others) {
			const { port1, port2 } = new MessageChannel();
			peers.push([other, port1]);
			if (other === this.#cpu) this.#peer(cpu, port2);
			else this.#send(other, { peer: cpu, port: port2 }, [port2]);
		}
		return { cpus: this.#cpus, programsMiB: this.#opts.programsMiB, programMiB: this.#opts.programMiB, peers };
	}

	/** (The kernel tells the clock itself.) */
	idle(): void {}
	awake(): void {}
	/** (As ProgHost's.) All CPUs are to stop (cpu.ts, stopCpus()), so programs that compute call their kernel now. */
	stop(leave?: boolean): void {
		for (const { keeper } of this.#places.values()) (keeper.kick as (cpus: number) => void)(-1);
		if (!leave) this.#clock?.stop();
		for (const port of this.#peers.values()) port.close();
	}

	#word(cpu: number, word: number): number {
		return (this.#cpus + cpu * CPU + word) >> 2;
	}

	#peer(cpu: number, port: MessagePort): void {
		this.#peers.set(cpu, port);
		port.onmessage = (e: MessageEvent<Message>) => {
			this.#take(e.data);
			Atomics.add(this.#k, this.#word(this.#cpu, GOT), 1);
		};
		(port as { unref?: () => void }).unref?.(); // it never keeps Node alive
		for (const m of this.#made.values()) this.#send(cpu, m);
	}

	#send(cpu: number, m: Message, transfer: Transferable[] = []): void {
		Atomics.add(this.#k, this.#word(cpu, SENT), 1);
		this.#peers.get(cpu)!.postMessage(m, transfer);
	}

	#sendAll(m: Message): void {
		for (const cpu of this.#peers.keys()) this.#send(cpu, m);
	}

	/** Something for the store, which CPU 0's thread has. */
	#tell(m: Message, transfer: Transferable[] = []): void {
		if (this.#cpu === 0) this.#take(m);
		else this.#send(0, m, transfer);
	}

	/** Something from another CPU. */
	#take(m: Message): void {
		if ("memory" in m) this.#have(m.memory, m.object, m.end, m.known);
		else if ("module" in m) Object.assign(this.#file(m.file), { module: m.module, user: m.user, reach: m.reach });
		else if ("second" in m) this.#file(m.file).second = m.second;
		else if ("resume" in m) this.#resumes(m.file, m.resume);
		else if ("forget" in m) this.#files.delete(m.forget);
		else if ("drop" in m) this.#drop(m.drop, m.known);
		else if ("collect" in m) this.#collect();
		else if ("kept" in m) this.#kept.set(m.kept, { module: m.compiled, second: m.from });
		else if ("used" in m) this.#store?.used(m.used);
		else if ("keep" in m) this.#store?.keep(m.keep, m.content, m.from);
		else this.#peer(m.peer, m.port);
	}

	#file(n: number): File {
		let f = this.#files.get(n);
		if (!f) this.#files.set(n, (f = { reach: 0 }));
		return f;
	}

	/** File `n`'s second module, or one that another CPU has made meanwhile. The bytes that it is made of have served. */
	#resumes(n: number, resume: Tamed): void {
		const f = this.#file(n);
		f.resume ??= resume;
		f.second = f.job = undefined;
		this.#made.delete(`second ${n}`);
	}

	/** Memory `id` goes. Its number is free when no thread has it any more. */
	#drop(id: number, known: number): void {
		const memory = this.#places.get(id)?.memory;
		this.#places.delete(id);
		for (const p of this.#places.values()) if (p.copier?.from === memory) p.copier = undefined;
		for (let i = 0; i < ENTRIES; i++) this.#entry(id, i, null);
		this.#made.delete(`memory ${id}`);
		this.#clock?.set(id);
		Atomics.and(this.#k, known >> 2, ~(1 << this.#cpu));
	}

	#collect(): void {
		collectNow();
		this.#clock?.forget();
	}

	/** Memory `id` is known here from now on: the kernel on this CPU can copy from and to it. */
	#have(id: number, memory: WebAssembly.Memory, end: number, known: number): void {
		const keeper = new WebAssembly.Instance(this.#keeper, { kernel: { memory: this.#opts.memory(), end: constant("i32", end) }, program: { memory } } as WebAssembly.Imports).exports;
		this.#places.set(id, { memory, known, keeper });
		KEEPER.forEach((name, i) => this.#entry(id, SHIM.length + i, keeper[name]));
		const has = () => void Atomics.or(this.#k, known >> 2, 1 << this.#cpu);
		if (!this.#clockStart) return has();
		// No program may run before the clock does (prog-clock.ts), and none does before this CPU, too, has said that it has its memory.
		this.#clock ??= new ProgsClock(this.#clockStart, this.#opts.log);
		this.#clock.set(id, memory);
		if (this.#clock.runs) has();
		else void this.#clock.begins.then(has);
	}

	imports(): Record<string, unknown> {
		const { table, ...enter } = this.#enter;
		/** `f`'s answer to the kernel, or the error's number. */
		const answer = (f: () => number | void): number => {
			try {
				return f() ?? 0;
			} catch (e) {
				this.#why = words(e);
				return e instanceof RangeError ? ENOMEM : ENOEXEC; // a RangeError: no memory to be had
			}
		};
		return Object.assign(this.#told({
			wasm_prog_limit: (): bigint => BigInt((this.#opts.programsMiB ?? 4096) * 16),
			wasm_prog_most: (): bigint => BigInt(most(this.#opts.programMiB)),
			wasm_prog_piece: (n: number, at: bigint, len: bigint): void => {
				const pieces = this.#pieces.get(n);
				if (!len) this.#pieces.delete(n);
				else if (pieces) pieces.push(this.#bytes(at, Number(len)).slice());
				else this.#pieces.set(n, [this.#bytes(at, Number(len)).slice()]);
			},
			// The file's module, if an earlier visit kept it: then where its second one begins. An image whose source has its content's sha256 in the name tells what is in its files.
			wasm_prog_kept: (n: number, image: bigint, len: number, ino: bigint): bigint => {
				const sha256 = /[0-9a-f]{64}/.exec(new TextDecoder().decode(this.#bytes(image, len).slice()))?.[0], name = `${sha256}-${ino}`, kept = this.#kept.get(name);
				if (!kept) {
					if (sha256) this.#names.set(n, name);
					return 0n;
				}
				this.#file(n).module = kept.module;
				this.#make(`file ${n}`, { file: n, module: kept.module, user: false, reach: 0 });
				this.#tell({ used: name });
				return BigInt(kept.second);
			},
			wasm_prog_compile: (n: number, second: bigint, user: number): number => answer(() => {
				const f = this.#file(n);
				if (user) {
					f.job ??= new Job(tame(this.#whole(n, ArrayBuffer), "__indirect_function_table", "__table_base32"));
					const tamed = f.job.step();
					if (!tamed) return EBUSY;
					f.job = undefined;
					Object.assign(f, tamed, { user: true });
					return this.#make(`file ${n}`, { file: n, ...tamed, user: true });
				}
				const bytes = this.#whole(n, ArrayBuffer), module = compile(bytes), name = this.#names.get(n);
				this.#names.delete(n);
				f.module = module;
				this.#make(`file ${n}`, { file: n, module, user: false, reach: 0 });
				if (name) this.#tell({ keep: name, content: bytes, from: Number(second) }, [bytes.buffer]);
			}),
			// (For all threads, each of which makes a module of it, unless another one's comes first.)
			wasm_prog_second: (n: number): void => {
				const second = (this.#file(n).second = this.#whole(n, SharedArrayBuffer));
				this.#make(`second ${n}`, { file: n, second });
			},
			wasm_prog_forget_file: (n: number): void => {
				this.#pieces.delete(n);
				this.#names.delete(n);
				this.#files.delete(n);
				for (const what of ["file", "second", "resume"]) this.#made.delete(`${what} ${n}`);
				this.#sendAll({ forget: n });
			},
			wasm_prog_memory: (id: number, pages: bigint, end: bigint, known: bigint): number => {
				let object: WebAssembly.Memory;
				try {
					object = new WebAssembly.Memory({ initial: Number(pages), maximum: most(this.#opts.programMiB), shared: true });
				} catch (e) {
					// The engine has no addresses for another memory, however small: in Chrome there can be some 120.
					this.#why = words(e);
					return EAGAIN;
				}
				this.#have(id, object, Number(end), Number(known));
				this.#make(`memory ${id}`, { memory: id, object, end: Number(end), known: Number(known) });
				return 0;
			},
			wasm_prog_memory_drop: (id: number): void => {
				const { known } = this.#places.get(id)!;
				this.#drop(id, known);
				this.#sendAll({ drop: id, known });
			},
			wasm_prog_collect: (): void => {
				this.#sendAll({ collect: true });
				this.#collect();
			},
			wasm_prog_memory_grow: (id: number, pages: bigint): number => answer(() => {
				const { memory, keeper } = this.#places.get(id)!, more = Number(pages) - (keeper.size as Size)();
				if (more > 0) memory.grow(more);
			}),
			// The engine's other threads hear of it when they get to it; one that asks has.
			wasm_prog_memory_grown: (id: number): void => {
				this.#places.get(id)!.memory.grow(0);
			},
			wasm_prog_memory_size: (id: number): number => (this.#places.get(id)!.keeper.size as Size)(),
			wasm_prog_memory_wipe: (id: number, from: bigint, to: bigint): void => {
				(this.#places.get(id)!.keeper.wipe as Copy)(Number(from), Number(to));
			},
			wasm_prog_memory_copy: (id: number, parent: number, from: bigint, to: bigint): number => answer(() => {
				const p = this.#places.get(id)!, { memory } = this.#places.get(parent)!;
				if (p.copier?.from !== memory) p.copier = { from: memory, copy: copier(p.memory, memory) };
				p.copier.copy(Number(from), Number(to));
			}),
			wasm_prog_deep: (): number => Number(calls(DEEP) >= DEEP),
			wasm_prog_ready: (id: number, parts: bigint, have: number, count: number, life: number): number => answer(() => {
				const place = this.#places.get(id)!;
				if (place.life !== life) place.shell = undefined;
				place.life = life;
				return this.#ready(id, Number(parts), have, count);
			}),
			wasm_prog_resume: (id: number, sp: bigint): number => {
				let ready = 0;
				return answer(() => void (ready = this.#resume(this.#places.get(id)!, Number(sp)))) ? 0 : ready;
			},
			wasm_prog_why: (at: bigint, size: number): number => {
				// (Browsers encode into no shared memory.)
				const said = new Uint8Array(size);
				new TextEncoder().encodeInto(this.#why || "nobody said why", said.subarray(0, size - 1));
				this.#bytes(at, size).set(said);
				this.#why = "";
				return this.#signal;
			},
			wasm_prog_sp: (): bigint => this.#sp,
		}), enter);
	}

	/** An error in one of these is a mistake here, which the kernel cannot take: it goes through all its functions, and ends as a trap that says nothing (progs-shim.wat). So it is told first. */
	#told<T extends Record<string, (...args: never[]) => unknown>>(imports: T): T {
		for (const [name, f] of Object.entries(imports)) {
			imports[name as keyof T] = ((...args: never[]) => {
				try {
					return f(...args);
				} catch (e) {
					this.#opts.log(`[host] ${name}(${args.join(", ")}): ${(e as Error)?.stack ?? e}`);
					throw e;
				}
			}) as T[keyof T];
		}
		return imports;
	}

	/** Something that all other CPUs get, now or when they come. */
	#make(name: string, m: Message): void {
		this.#made.set(name, m);
		this.#sendAll(m);
	}

	#bytes(at: bigint, len: number): Uint8Array {
		return new Uint8Array(this.#k.buffer, Number(at), len);
	}

	/** All that the kernel has sent for file `n`. */
	#whole(n: number, buffer: new (size: number) => ArrayBufferLike): Uint8Array {
		const pieces = this.#pieces.get(n) ?? [], all = new Uint8Array(new buffer(pieces.reduce((n, piece) => n + piece.length, 0)));
		let at = 0;
		for (const piece of pieces) {
			all.set(piece, at);
			at += piece.length;
		}
		this.#pieces.delete(n);
		return all;
	}

	#entry(id: number, i: number, value: unknown): void {
		const table = this.#enter.table as WebAssembly.Table, at = id * ENTRIES + i;
		if (at >= table.length) table.grow((id + 1) * ENTRIES - table.length);
		table.set(at, value);
	}

	/**
	 * Instances of the first `count` files of the process in memory `id`. The
	 * kernel knows that the first `have` are there. Of the others the last
	 * process may have had the same. All that an instance changes is its
	 * part of the table; or a user has brought its file, and that could change
	 * more: then this returns 1.
	 */
	#ready(id: number, parts: number, have: number, count: number): number {
		let spoils = 0;
		const place = this.#places.get(id)!, pieces = new BigUint64Array(this.#k.buffer, parts, Math.ceil(count / PIECE));
		for (let i = have; i < count; i++) {
			const at = (Number(pieces[Math.floor(i / PIECE)]) + (i % PIECE) * 16) >> 2;
			const [file, memory, table, functions] = [0, 1, 2, 3].map((j) => this.#k[at + j]! >>> 0) as [number, number, number, number];
			const old = place.shell?.parts[i], modules = this.#files.get(file);
			if (modules && modules.reach > functions) spoils = 1;
			if (old?.file === file && old.memory === memory && old.table === table && old.functions === functions) continue;
			if (!modules?.module) return EAGAIN; // on its way
			if (!i) place.shell = undefined;
			const s = (place.shell ??= this.#shell(id, place));
			if (old && i) {
				// What the last process had from here on goes.
				const gone = s.parts.at(-1)!, end = gone.table + gone.functions;
				s.parts.length = i;
				for (let j = table; j < end; j++) s.table.set(j, null);
			}
			const last = s.parts[i - 1], base = last ? last.base + last.places : 0;
			room(s.table, table + functions);
			const imports = only({ ...s.common, __memory_base: constant("i64", BigInt(memory)), __table_base: constant("i64", BigInt(table)), __table_base32: constant("i32", table), __resume_base: constant("i32", base) });
			const exports = new WebAssembly.Instance(modules.module, only({ env: imports, linux: only({ syscall: s.shim.syscall }) })).exports;
			s.parts.push({ file, memory, table, functions, modules, base, places: places(exports, base), imports, exports: wire(exports, modules.user === true, s.shim) });
		}
		return spoils;
	}

	#shell(id: number, { memory }: Place): Shell {
		const table = new WebAssembly.Table({ element: "anyfunc", initial: 1 }), resumes = new WebAssembly.Table({ element: "anyfunc", initial: 0 });
		const sp = variable("i64"), tp = variable("i64"), leaving = variable("i32"), frame = variable("i32");
		const irqs = Number(new BigUint64Array(this.#k.buffer, this.#cpus + this.#cpu * CPU + IRQS, 1)[0]);
		const shim = new WebAssembly.Instance(this.#shim, {
			kernel: { ...this.#kernel, irqs: constant("i32", irqs) },
			program: { memory, functions: table, resumes, sp, tp, leaving, frame, self: constant("i32", id) },
		} as WebAssembly.Imports).exports;
		SHIM.forEach((name, i) => this.#entry(id, i, shim[name]));
		return { table, resumes, shim, parts: [], common: { memory, __indirect_function_table: table, __stack_pointer: sp, __thread_pointer: tp, __leaving: leaving, __frame: frame, __resume_table: resumes, ...this.#tags } };
	}

	/**
	 * Makes ready what the frames at `sp` need: the second module's instance
	 * for each file that has one there. A frame begins with a number, whose
	 * upper half is a place in the second modules' table, and its size. The
	 * innermost is the last one: it has the first number of its file's first
	 * place (it is in a system call) or of the second (in a poll). What is no
	 * frame at all traps later, in the program. Returns 1; or 2, if one of these
	 * could change more than its part of the table (#ready()); or, if the second
	 * module of file n is not here yet, -n.
	 */
	#resume({ memory, shell }: Place, sp: number): number {
		const s = shell!, view = new DataView(memory.buffer);
		let spoils = false;
		for (let at = sp, n = 0; at + 8 <= view.byteLength && n < FRAMES; n++) {
			const number = view.getUint32(at, true), size = view.getUint32(at + 4, true), place = number >>> 16;
			const part = owner(s.parts, place);
			if (!part) break;
			if (!part.ready) {
				const f = part.modules;
				if (!f.resume) {
					if (!f.second) return -part.file;
					const resume = f.user ? (f.job ??= new Job(tame(f.second.slice(), "__resume_table", "__resume_base"))).step() : { module: compile(f.second.slice()), reach: 0 };
					if (!resume) return -part.file;
					this.#resumes(part.file, resume);
					this.#make(`resume ${part.file}`, { file: part.file, resume });
				}
				if (s.resumes.length < part.base + part.places) s.resumes.grow(part.base + part.places - s.resumes.length);
				const { exports } = new WebAssembly.Instance(f.resume!.module, only({ env: part.imports, program: part.exports }));
				if (f.user) (exports[REFUEL_EXPORT] as WebAssembly.Table).set(0, s.shim.refuel);
				part.ready = true;
			}
			if (part.modules.resume && part.modules.resume.reach > part.places) spoils = true;
			if ((number & 65535) === 0 && place < part.base + 2) break;
			if (size < 8) break;
			at += size;
		}
		return spoils ? 2 : 1;
	}

	/**
	 * A task's stack ended with `e`. True if a program did that: the task
	 * goes on in the kernel on a fresh stack, where it logs why and exits.
	 * False: a trap in the kernel.
	 */
	trapped(e: unknown, onEnd: (e: unknown) => void): boolean {
		if (!this.#running.value) return false;
		const shell = this.#places.get(this.#running.value as number)?.shell;
		if (shell) this.#sp = BigInt((shell.common.__stack_pointer as WebAssembly.Global).value);
		this.#running.value = 0;
		Atomics.store(this.#k, this.#word(this.#cpu, USER), 0);
		this.#why = words(e);
		this.#signal = e instanceof WebAssembly.Exception ? SIGABRT : (SIGNALS.find(([about]) => about.test(this.#why))?.[1] ?? SIGILL);
		const where = /at (\S+) \(wasm:/.exec(String((e as Error)?.stack)); // the first function that has a name
		if (where) this.#why += ` in ${where[1]}`;
		this.#fault!().then(() => onEnd(new Error("kw_prog_fault returned")), onEnd);
		return true;
	}
}

type Copy = (from: number, to: number) => void;
type Size = () => number;

/**
 * A program that is so many calls deep doesn't leave its stack to move: built
 * again, its frames are those of the second modules, which are larger, and an
 * engine has 1 MB for a stack.
 */
const DEEP = 400;
/** How many calls are on this stack, up to `most`. (Firefox tells of 128 at most.) */
function calls(most: number): number {
	const E = Error as unknown as { stackTraceLimit?: number; prepareStackTrace?: unknown }, { stackTraceLimit, prepareStackTrace } = E;
	E.stackTraceLimit = most;
	E.prepareStackTrace = (_: unknown, sites: unknown[]) => sites.length;
	const stack = new Error().stack as unknown;
	E.stackTraceLimit = stackTraceLimit;
	E.prepareStackTrace = prepareStackTrace;
	if (typeof stack === "number") return stack;
	const lines = String(stack).split("\n").length;
	return lines > 120 ? most : lines;
}

const pagesModule = (() => {
	let module: WebAssembly.Module | undefined;
	return () => (module ??= own(progPagesWasm));
})();

/** What copies `from`'s content into `to`: by pages, so that what nobody touched takes no real memory there either. */
function copier(to: WebAssembly.Memory, from: WebAssembly.Memory): Copy {
	return new WebAssembly.Instance(pagesModule(), { to: { memory: to }, from: { memory: from } }).exports.copy as Copy;
}

/** What the clock's thread gets to begin with: the kernel's memory in words, and where in it kw_prog_cpus and kw_prog_clock are. */
interface ClockStart { k: Int32Array; cpus: number; count: number; asleep: number }

/**
 * The clock of WebAssembly programs (prog-clock.ts says what it is for) for
 * several CPUs: every PERIOD ms it sets each CPU's bit in the word of the
 * program whose code that runs. It sleeps when no CPU has run one for a while,
 * and the first that does wakes it (progs.c, kw_prog_switch()).
 */
class ProgsClock {
	#thread = thread(CLOCK);
	#word = new Int32Array(new SharedArrayBuffer(4));
	/** It runs; and when it begins to. */
	runs = false;
	readonly begins: Promise<void>;

	constructor(m: ClockStart, log: (s: string) => void) {
		const t = this.#thread;
		this.begins = new Promise<void>((ok) => {
			const failed = (e: { message?: string }) => {
				log(`[host] the clock of WebAssembly programs failed: ${e.message ?? e}`); // (a program that computes has its CPU for itself from now on)
				ok();
			};
			if (t.on) t.on("error", failed);
			else t.onerror = failed;
			t.postMessage({ ...m, runs: this.#word });
			void Promise.resolve(Atomics.waitAsync(this.#word, 0, 0).value).then(() => {
				t.unref?.(); // from now on it does not keep Node alive
				ok();
			});
		}).then(() => { this.runs = true; });
	}

	/** From now on program memory `id` is this one, or none. */
	set(id: number, memory?: WebAssembly.Memory): void {
		this.#thread.postMessage({ id, buffer: memory?.buffer });
	}

	/** (A memory lives as long as any thread has not collected its garbage, and this one makes none.) Until it has, there may be no addresses for a new memory. */
	forget(): void {
		Atomics.store(this.#word, 0, 0);
		this.#thread.postMessage({});
		Atomics.wait(this.#word, 0, 0, 5000);
	}

	stop(): void {
		void this.#thread.terminate();
	}
}

/** ms. So late can a timer or a key be while a program computes. */
const PERIOD = 2;
/** After so many periods without work the clock sleeps until it is woken. */
const LAST = 50;

const CLOCK = `"use strict";
const node = !globalThis.postMessage, port = node ? require("node:worker_threads").parentPort : globalThis, words = new Map(), wait = new Int32Array(new SharedArrayBuffer(4));
const collect = node ? (require("node:v8").setFlagsFromString("--expose-gc"), require("node:vm").runInNewContext("gc")) : ${collect};
const got = (m) => {
	if (m.k) void run(m);
	else if (m.buffer) words.set(m.id, new Int32Array(m.buffer, 16, 1));
	else if (m.id) words.delete(m.id);
	else {
		collect();
		tell();
	}
};
if (node) port.on("message", got); else onmessage = (e) => got(e.data);
let runs;
const tell = () => {
	Atomics.store(runs, 0, 1);
	Atomics.notify(runs, 0);
};
async function run({ k, cpus, count, asleep, runs: r }) {
	runs = r;
	tell();
	const tick = () => {
		let any = false;
		for (let cpu = 0, at = cpus; cpu < count; cpu++, at += ${CPU >> 2}) {
			const id = Atomics.load(k, at + ${RUNNING >> 2});
			if (!id) continue;
			any = true;
			Atomics.store(k, at + ${TICK >> 2}, 1);
			if (Atomics.load(k, at + ${USER >> 2})) { const w = words.get(id); if (w) Atomics.or(w, 0, 1 << cpu); }
		}
		return any;
	};
	for (let idle = 0; ;) {
		await Atomics.waitAsync(wait, 0, 0, ${PERIOD}).value;
		if (tick()) idle = 0;
		else if (++idle > ${LAST}) {
			Atomics.store(k, asleep, 1);
			if (tick()) Atomics.store(k, asleep, 0);
			else await Atomics.waitAsync(k, asleep, 1).value;
			idle = 0;
		}
	}
}`;
