// SPDX-License-Identifier: GPL-2.0-or-later
// A browser's workers on Node's, as far as a kernel in a worker needs them there (js/web/worker.ts): with these its
// files run here as they are. In them nothing tells that this is Node. A worker can start none itself.
import { Worker, type Transferable } from "node:worker_threads";
import type { TestContext } from "node:test";

/** What runs first in each: the global scope of a dedicated worker. */
const SCOPE = `
const { parentPort, workerData } = require("node:worker_threads"), { exit } = process, events = new EventTarget();
Object.assign(globalThis, {
	self: globalThis, name: workerData.name, onmessage: null, process: undefined,
	postMessage: (m, transfer) => parentPort.postMessage(m, transfer),
	addEventListener: events.addEventListener.bind(events),
	dispatchEvent(e) {
		globalThis["on" + e.type]?.(e);
		return events.dispatchEvent(e);
	},
	close: () => exit(),
	Worker: class { constructor() { throw new Error("a worker of a worker"); } },
	Blob: class { constructor(parts) { this.text = parts.join(""); } },
	ErrorEvent: class extends Event { constructor(type, init) { super(type, init); this.message = init.message; } },
});
URL.createObjectURL = (blob) => "data:text/javascript," + encodeURIComponent(blob.text);
if (workerData.fails) throw new Error("it does not start");
import(workerData.url).then(() => parentPort.on("message", (data) => dispatchEvent(new MessageEvent("message", { data }))));
`;

/** This thread is a browser's page until the test ends. The names of its workers, as they start; the first `fails` with the name `failing` don't, and the kernel is started only when its worker has heard of one of them. */
export function page(t: TestContext, failing = "", fails = 0): { names: string[]; running: () => number } {
	const names: string[] = [], scope = globalThis as { Worker?: unknown }, before = scope.Worker;
	let running = 0, held: (() => void)[] | undefined = fails ? [] : undefined;
	t.after(() => { scope.Worker = before; });
	scope.Worker = class extends EventTarget {
		onerror?: (e: Event) => void;
		#thread: Worker;
		#name: string;
		constructor(url: URL, { name }: { name: string }) {
			super();
			this.#name = name;
			names.push(name);
			running++;
			this.#thread = new Worker(SCOPE, { eval: true, workerData: { url: String(url), name, fails: name === failing && fails-- > 0 } });
			this.#thread.on("message", (data) => this.dispatchEvent(new MessageEvent("message", { data })));
			this.#thread.on("error", ({ message }: Error) => {
				const e = Object.assign(new Event("error", { cancelable: true }), { message });
				const posts = held ?? [];
				held = undefined;
				this.onerror?.(e);
				this.dispatchEvent(e);
				for (const post of posts) post();
			});
			this.#thread.on("exit", () => running--);
			t.after(() => this.#thread.terminate());
		}
		postMessage(m: unknown, transfer?: Transferable[]) {
			const post = () => this.#thread.postMessage(m, transfer);
			if (held && this.#name === "unkernel" && (m as { t: string }).t !== "spares") held.push(post);
			else post();
		}
		terminate() { void this.#thread.terminate(); }
	};
	return { names, running: () => running };
}
