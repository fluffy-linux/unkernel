// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The threads of a test on Node, those that other threads started too: with
// the kernel in a worker, that one starts the programs' (prog-serve.ts), and
// the test sees and ends them only through it. For that this module is
// preloaded in every thread (preload(); a Worker inherits --import), where it
// answers the main one on a BroadcastChannel.
import { readdirSync, readFileSync } from "node:fs";
import { BroadcastChannel, isMainThread, threadId, type Worker } from "node:worker_threads";

/** A thread, or one of another thread's: what is asked of that one resolves once its owner did it. */
export interface Thread {
	threadName: string | null;
	terminate(): unknown;
	postMessage(m: unknown): unknown;
}
type Asked = { ask: number; to?: number; id?: number; op: "terminate" | "post" | "gc"; m?: unknown };
type Told = { from: number; id: number; name?: string | null; ended?: true } | { from: number; done: number };

const CHANNEL = "unkernel-test-threads";
const gc = () => (globalThis as { gc?: () => void }).gc?.();

/** Start this test again with the module in each of its threads, unless it is so already. */
export function preload(): void {
	if (process.execArgv.includes(import.meta.url)) return;
	process.execve!(process.execPath, [process.execPath, ...process.execArgv, "--import", import.meta.url, ...process.argv.slice(1)], process.env);
}

/** Every thread until it ended, and how many there were. */
export class Threads {
	live = new Set<Thread>();
	started = 0;
	#far = new Map<string, Thread>();
	/** The threads that started some of those. */
	#parents = new Set<number>();
	#channel: BroadcastChannel | undefined;
	#asks = 0;
	#waits = new Map<number, () => void>();

	/** `nested`: those that other threads start too (preload() came before). */
	constructor(nested: boolean) {
		process.on("worker", (w) => {
			const id = w.threadId, far = `${id}/`;
			this.#add(w);
			w.once("exit", () => {
				this.live.delete(w);
				this.#parents.delete(id);
				// Its own end with it, and nobody is left to say so.
				for (const [key, t] of this.#far) if (key.startsWith(far)) this.#gone(key, t);
			});
		});
		if (!nested) return;
		this.#channel = new BroadcastChannel(CHANNEL);
		this.#channel.unref();
		this.#channel.onmessage = (e: unknown) => {
			const m = (e as { data: Told }).data;
			if (!("from" in m)) return;
			if ("done" in m) {
				this.#waits.get(m.done)?.();
				this.#waits.delete(m.done);
				return;
			}
			const key = `${m.from}/${m.id}`, t = this.#far.get(key);
			if (m.ended) return void (t && this.#gone(key, t)); // unless its owner ended before this came
			const far: Thread = {
				threadName: m.name ?? null,
				terminate: () => this.#ask({ to: m.from, id: m.id, op: "terminate" }),
				postMessage: (data) => this.#ask({ to: m.from, id: m.id, op: "post", m: data }),
			};
			this.#far.set(key, far);
			this.#parents.add(m.from);
			this.#add(far);
		};
	}

	/** Free memories, here and in the threads that started others. */
	async gc(): Promise<void> {
		gc();
		await Promise.all([...this.#parents].map((to) => this.#ask({ to, op: "gc" })));
	}

	#add(t: Thread): void {
		this.started++;
		this.live.add(t);
	}
	#gone(key: string, t: Thread): void {
		this.#far.delete(key);
		this.live.delete(t);
	}
	#ask(what: Omit<Asked, "ask">): Promise<void> {
		return new Promise((resolve) => {
			const ask = ++this.#asks;
			this.#waits.set(ask, resolve);
			this.#channel!.postMessage({ ask, ...what } satisfies Asked);
		});
	}
}

/** The threads of this process with that name, as the system has them. */
export const named = (name: string): number => readdirSync("/proc/self/task").filter((t) => {
	try {
		return readFileSync(`/proc/self/task/${t}/comm`, "utf8") === `${name}\n`;
	} catch {
		return false; // it ended just now
	}
}).length;

if (!isMainThread && process.execArgv.includes(import.meta.url)) {
	const own = new Map<number, Worker>();
	const channel = new BroadcastChannel(CHANNEL);
	channel.unref();
	const tell = (m: Told) => channel.postMessage(m);
	process.on("worker", (w) => {
		const id = w.threadId;
		own.set(id, w);
		tell({ from: threadId, id, name: w.threadName });
		w.once("exit", () => {
			own.delete(id);
			tell({ from: threadId, id, ended: true });
		});
	});
	channel.onmessage = (e: unknown) => {
		const m = (e as { data: Asked }).data;
		if (!("ask" in m) || m.to !== threadId) return;
		if (m.op === "gc") gc();
		else if (m.op === "post") own.get(m.id!)?.postMessage(m.m);
		else void own.get(m.id!)?.terminate();
		tell({ from: threadId, done: m.ask });
	};
}
