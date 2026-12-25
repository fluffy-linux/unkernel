// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// js/node.ts for the tests of WASI programs, with the kernel in a browser
// (page.ts): what those tests use of it, so that they run there as they are
// (run.mjs, which puts this in js/node.ts's place). A stat is as of the last
// answer of the page, at most a few ms old.
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { launch } from "./launch.mjs";

const page = await launch();
const vms = [], servers = [];
/** The last close() of a listener or a server. */
let closing = Promise.resolve();
const b64 = (b) => Buffer.from(b).toString("base64");
const unb64 = (s) => new Uint8Array(Buffer.from(s, "base64"));

async function call(name, ...args) {
	const r = JSON.parse(await page.evaluate(`kwCall(${JSON.stringify(name)}, ${JSON.stringify(args)})`));
	r.stats.forEach((s, i) => vms[i] && (vms[i].last = s));
	r.wasi.forEach((s, i) => servers[i] && (servers[i].stats = s)); // servers start one after another
	for (const e of r.events) {
		const vm = vms[e.vm];
		if (e.log !== undefined) vm?.log?.(e.log);
		if (e.wasi !== undefined) vm?.log?.(e.wasi);
		if (e.exited) vm?.onExit(e.exited);
		if (e.output !== undefined) for (const f of vm?.outputs ?? []) f(unb64(e.output));
	}
	if (r.error !== undefined) throw new Error(r.error);
	return r.value;
}
/** The state goes on while nothing is asked. */
let polling = false;
setInterval(() => {
	if (polling || !vms.length) return;
	polling = true;
	// A file's age counts for the tests (it is as old as its copy in the page), so a change goes there at once.
	Promise.all(vms.map((vm) => vm.sync())).then(() => call("state")).catch(() => {}).finally(() => (polling = false));
}, 5).unref();

const stream = (n) => new ReadableStream({ pull: async (c) => { const v = await call("pull", n); if (v === null) c.close(); else c.enqueue(unb64(v)); } });

class Vm {
	outputs = new Set();
	last = {};
	constructor(i, opts, dir) {
		this.i = i;
		this.log = opts.log;
		this.dir = dir;
		this.sent = new Map();
		this.exited = new Promise((r) => (this.onExit = r));
		this.mounts = { get: (at) => ({ unmount: () => call("unmount", i, at) }) };
		this.vsock = {
			vm: this,
			listen: (port) => {
				const l = call("listen", i, port);
				return {
					close: () => void (closing = l.then((n) => call("closeThing", n))),
					accept: async () => {
						const n = await call("accept", await l);
						return n === null ? null : {
							readable: stream(n), writable: new WritableStream({ write: (b) => call("connWrite", n, b64(b)) }, { highWaterMark: 1000 }),
							// After the writes, which are queued.
							close: () => void setTimeout(() => call("closeThing", n), 20), reset: () => void setTimeout(() => call("reset", n), 20),
						};
					},
				};
			},
		};
	}
	stats() { return this.last; }
	onOutput(f) { this.outputs.add(f); return () => this.outputs.delete(f); }
	/** The mounted directory's files as they are now. */
	sync() {
		return this.dir ? (this.syncing = (this.syncing ?? Promise.resolve()).catch(() => {}).then(() => this.#sync())) : Promise.resolve();
	}
	async #sync() {
		if (!existsSync(this.dir)) return;
		const now = new Map(readdirSync(this.dir, { recursive: true }).map((f) => [f, statSync(path.join(this.dir, f))]).filter(([, s]) => s.isFile()));
		for (const [f, s] of now) {
			const id = `${s.ino} ${s.mtimeMs} ${s.size}`;
			if (this.sent.get(f) === id) continue;
			this.sent.set(f, id);
			await call("put", this.i, f, b64(readFileSync(path.join(this.dir, f))), s.mode & 0o777);
		}
		for (const f of this.sent.keys()) if (!now.has(f)) { this.sent.delete(f); await call("drop", this.i, f); }
	}
	async exec(file, args, { input, ...opts } = {}) {
		await this.sync();
		return call("exec", this.i, file, args, { ...opts, ...(input === undefined ? {} : { input: b64(Buffer.from(input)) }) });
	}
	async spawn(file, args, opts) {
		const n = await call("spawn", this.i, file, args, opts);
		return { output: stream(n), write: (s) => call("ptyWrite", n, b64(Buffer.from(s))), close: () => call("ptyClose", n) };
	}
	snapshot(opts) { return call("snapshot", this.i, opts ?? {}); }
	async stop() { await call("stop", this.i); }
}

export const nodeFs = (dir) => ({ dir });
export async function createKernel({ kernel, distro, log, mounts, ...opts }) {
	const [[at, m] = []] = Object.entries(mounts ?? {});
	const { i, sharedMemory } = await call("create", { ...opts, mount: at });
	page.sharedMemory = sharedMemory;
	return (vms[i] = new Vm(i, { log }, m?.fs.dir));
}
export function serveWasiPrograms({ vm }, { log, ...opts } = {}) {
	const s = {
		stats: { started: 0, running: 0, threads: 0, failed: 0, requests: 0, received: 0, cached: 0, workers: 0, idle: 0, channels: 0, busyMs: 0 },
		shared: page.sharedMemory && opts.sharedMemory !== false,
		close: () => void (closing = n.then((n) => call("unserve", n))),
	};
	// The port is free once what listened there has closed.
	const n = closing.catch(() => {}).then(() => call("serve", vm.i, opts));
	servers.push(s);
	return s;
}
