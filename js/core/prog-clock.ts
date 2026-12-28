// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The clock of WebAssembly programs (prog.ts): a thread of its own, which sets
// a word in each program's memory every PERIOD ms. The program looks at it in
// its loops and then lets the kernel have its turn: nothing else can stop code
// that computes, as the kernel runs in the same thread. While the machine is
// idle the clock is too.

/** ms. So late can a timer or a key be while a program computes. */
const PERIOD = 2;
/** After so many periods without work the clock sleeps until it is woken. */
const LAST = 50;
/** The word's address (prog-shim.wat; the programs' tool for polls). */
const WORD = 16;

/**
 * Have V8 collect this thread's garbage now. Memories that nobody uses any
 * more are garbage, and count until they are collected: Chrome gives a tab
 * 8 GiB (more on big machines) and addresses for 124 of them or some more. V8
 * is in no hurry while the kernel's memory is there too, and JavaScript cannot
 * ask. But V8 also collects before it says that it has no addresses for a
 * buffer: in Chrome all buffers share 1 TiB, where these 33 never fit at once.
 * They are given back at once: as garbage each would take the place of four
 * programs' memories until this thread collects again. Firefox refuses such
 * sizes at once, and collects when memories are many.
 */
export function collect(): void {
	const held: ArrayBuffer[] = [];
	try {
		for (let i = 0; i < 33; i++) held.push(new ArrayBuffer(0, { maxByteLength: 2 ** 35 - 2 ** 16 }));
	} catch {}
	for (const buffer of held) buffer.transferToFixedLength(0);
}

/** The same in the kernel's thread. (Node ends a thread of its own that finds no addresses for a buffer; but there one can ask.) */
export function collectNow(): void {
	type Node = { getBuiltinModule?: (name: string) => { setFlagsFromString(flags: string): void; runInNewContext(code: string): () => void } };
	const node = (globalThis as { process?: Node }).process?.getBuiltinModule;
	if (!node) return collect();
	node("node:v8").setFlagsFromString("--expose-gc");
	node("node:vm").runInNewContext("gc")();
}

// Its words: [0]: the machine is not idle; [1]: the clock sleeps; [2]: nothing, to wait on; [3]: it runs; [4]: PERIOD has passed (prog-shim.wat, "refuel").
const SOURCE = `"use strict";
const node = !globalThis.postMessage, port = node ? require("node:worker_threads").parentPort : globalThis, words = new Map();
// (Node ends a thread that finds no addresses for a buffer; but there one can ask.)
const collect = node ? (require("node:v8").setFlagsFromString("--expose-gc"), require("node:vm").runInNewContext("gc")) : ${collect};
const got = ({ ctl, id, buffer }) => {
	if (ctl) void run(ctl);
	else if (buffer) words.set(id, new Int32Array(buffer, ${WORD}, 1));
	else if (id) words.delete(id);
	else collect();
};
if (node) port.on("message", got); else onmessage = (e) => got(e.data);
async function run(ctl) {
	Atomics.store(ctl, 3, 1);
	Atomics.notify(ctl, 3);
	for (let idle = 0; ;) {
		await Atomics.waitAsync(ctl, 2, 0, ${PERIOD}).value;
		if (Atomics.load(ctl, 0)) {
			idle = 0;
			Atomics.store(ctl, 4, 1);
			for (const w of words.values()) Atomics.store(w, 0, 1);
		} else if (++idle > ${LAST}) {
			Atomics.store(ctl, 1, 1);
			await Atomics.waitAsync(ctl, 0, 0).value;
			Atomics.store(ctl, 1, 0);
		}
	}
}`;

export interface Thread {
	postMessage(message: unknown): void;
	terminate(): unknown;
	onerror?: unknown;
	// Node's:
	on?(event: "error", f: (e: Error) => void): void;
	unref?(): void;
}

/** A few lines of code from a string, so nothing to bundle, in a browser or in Node. */
export function thread(source: string): Thread {
	type Node = { getBuiltinModule?: (name: string) => { Worker: new (source: string, options: object) => Thread } };
	const node = (globalThis as { process?: Node }).process?.getBuiltinModule?.("node:worker_threads");
	return node ? new node.Worker(source, { eval: true }) : new Worker(URL.createObjectURL(new Blob([source], { type: "text/javascript" })), { name: "unkernel-clock" });
}

/**
 * No program may run before its clock does: a browser starts a thread only
 * while the event loop of this one runs, which a program that computes does not
 * let run, and nothing but the clock could stop it.
 */
export class Clock {
	/** Its words: no program can write to them. */
	memory = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true });
	#ctl = new Int32Array(this.memory.buffer);
	#thread = thread(SOURCE);
	/** It does; or why it never will. */
	runs: boolean | Error = false;

	constructor(log: (s: string) => void) {
		const t = this.#thread;
		const failed = (e: { message?: string }) => {
			const why = `the clock of WebAssembly programs failed: ${e.message ?? e}`;
			log(`[host] ${why}`); // (if it ran already, nothing stops a program that computes, from now on)
			this.runs ||= new Error(why);
		};
		if (t.on) t.on("error", failed);
		else t.onerror = failed;
		void Promise.resolve(Atomics.waitAsync(this.#ctl, 3, 0).value).then(() => {
			t.unref?.(); // from now on it does not keep Node alive
			this.runs ||= true;
		});
		this.#ctl[0] = 1;
		t.postMessage({ ctl: this.#ctl });
	}

	/** From now on program `id` has this memory; or none any more. */
	set(id: number, memory?: WebAssembly.Memory): void {
		this.#thread.postMessage({ id, buffer: memory?.buffer });
	}

	/** A memory lives as long as any thread has it, or has not collected its garbage since: and this one makes none, so it would never do that by itself. */
	forget(): void {
		this.#thread.postMessage({});
	}

	/** The kernel has nothing to do, */
	idle(): void {
		Atomics.store(this.#ctl, 0, 0);
	}

	/** or has again. */
	awake(): void {
		Atomics.store(this.#ctl, 0, 1);
		if (Atomics.load(this.#ctl, 1)) Atomics.notify(this.#ctl, 0);
	}

	stop(): void {
		void this.#thread.terminate();
	}
}
