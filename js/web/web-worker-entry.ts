// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The kernel worker's entry in browsers (started by worker.ts): serve the
// kernel (core/worker-serve.ts) over the worker's own message port, with
// the browser device kinds (devices.ts: the IndexedDB data disk, HTTP
// disks, Wisp). The workers that it needs itself (an SMP kernel's other
// CPUs, cpu.ts, above all) are the page's (spare.ts). Every
// URL it gets is absolute (in the package it runs from a Blob URL, whose
// base means nothing), and it finds nothing through import.meta.url. The
// build bundles it into a module that imports nothing.

import { serveKernel } from "../core/worker-serve.ts";
import type { ToWorker } from "../core/worker-protocol.ts";
import { spawnWebCpu, webCpuBlock } from "./cpu.ts";
import { webDevices } from "./devices.ts";
import { ProgStore } from "./prog-store.ts";
import type { SpareMessage } from "./spare.ts";
import { openWebUsbByKey } from "./usb.ts";

/** The dedicated worker's global (the page's tsconfig has no webworker lib). */
const scope = globalThis as unknown as {
	postMessage(msg: unknown, transfer: Transferable[]): void;
	addEventListener<M = ToWorker>(type: "message", fn: (e: MessageEvent<M>) => void): void;
};

/** The page's workers for this one (spare.ts), by their names: those that have no script yet, and those in use. */
const spares = new Map<string, MessagePort>(), used = new Map<string, Worker>();
scope.addEventListener<SpareMessage>("message", ({ data: m }) => {
	if (m.t === "spares") for (const [name, port] of m.ports) spares.set(name, port);
	else if (m.t === "spare-error" && !spares.delete(m.name)) {
		const w = used.get(m.name), e = new ErrorEvent("error", { message: m.message, cancelable: true });
		w?.onerror?.(e);
		w?.dispatchEvent(e);
	}
});
/** From here on `new Worker()` gives the script to the spare one with that name, or to one that the page starts now. What it returns is the port, with what a Worker has besides. */
Object.assign(globalThis, { Worker: function (url: URL | string, { name = "" }: WorkerOptions = {}) {
	const { port1, port2 } = new MessageChannel(), port = spares.get(name) ?? port1;
	if (!spares.delete(name)) scope.postMessage({ t: "spare", name, port: port2 } satisfies SpareMessage, [port2]);
	port.postMessage(String(url));
	port.start();
	const w = Object.assign(port, { onerror: null, terminate: () => port.postMessage(null) }) as unknown as Worker;
	used.set(name, w);
	return w;
} });

serveKernel({
	post: (msg, transfer) => scope.postMessage(msg, transfer ?? []),
	listen: (handler) => scope.addEventListener("message", (e) => handler(e.data)),
}, { devices: webDevices, spawnCpu: spawnWebCpu, whyNoCpus: () => webCpuBlock(), openUsb: openWebUsbByKey, openPrograms: (base, ready, log) => ProgStore.open({ base, ready, log }) });
