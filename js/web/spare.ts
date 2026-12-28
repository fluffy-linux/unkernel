// SPDX-License-Identifier: MIT
// The workers that a kernel in a worker needs: its CPUs, the clock of its
// programs, the data disk's flusher. The page starts them, and not the
// kernel's worker, which uses them. For Chrome (158) can lose a worker of
// another worker, if both end at about the same time: the other one then
// waits for that end for ever, and keeps its memory, the whole machine's.
// On two processors that was one reload in ten.
//
// The kernel must not have to wait for a page that is busy. So the page
// starts them together with the kernel's worker (worker.ts), each with a
// port to that one, and there they are spare until it tells them which
// script to run (web-spare-entry.ts). The scripts, and what starts them,
// notice nothing of this: see web-worker-entry.ts.

/** What the page and a kernel's worker say to each other about them, beside what core/worker-protocol.ts has. */
export type SpareMessage =
	/** The page: these are there. */
	| { t: "spares"; ports: [name: string, port: MessagePort][] }
	/** The page: that one failed, spare or in use. */
	| { t: "spare-error"; name: string; message: string }
	/** The kernel's worker: one more, please. */
	| { t: "spare"; name: string; port: MessagePort };

/** @internal The dist's spare worker: its code (inlined by the build) as a Blob URL. */
export function inlineSpareUrl(code: string): URL {
	return new URL(blobUrl ??= URL.createObjectURL(new Blob([code], { type: "text/javascript" })));
}
let blobUrl: string | undefined;

/** Start those of `kernel`, the worker of a kernel on so many CPUs, and any more when it asks. Returns what ends them. */
export function startSpares(kernel: Worker, cpus: number): () => void {
	const workers: Worker[] = [], ports: [string, MessagePort][] = [], names = ["unkernel-clock", "unkernel-flush"];
	const start = (name: string, port: MessagePort) => {
		const w = new Worker(new URL("./web-spare-entry.ts", import.meta.url), { type: "module", name });
		w.onerror = (e) => {
			e.preventDefault();
			kernel.postMessage({ t: "spare-error", name, message: e.message } satisfies SpareMessage);
		};
		w.postMessage(port, [port]);
		workers.push(w);
	};
	for (let cpu = 1; cpu < cpus; cpu++) names.push(`unkernel-cpu${cpu}`);
	for (const name of names) {
		const { port1, port2 } = new MessageChannel();
		start(name, port1);
		ports.push([name, port2]);
	}
	kernel.postMessage({ t: "spares", ports } satisfies SpareMessage, ports.map(([, port]) => port));
	kernel.addEventListener("message", ({ data: m }: MessageEvent<SpareMessage>) => {
		if (m.t === "spare") start(m.name, m.port);
	});
	return () => {
		for (const w of workers) w.terminate();
	};
}
