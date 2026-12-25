// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The browser's half of node.mjs: the SDK from source on a page of the dev
// server, driven through one function. Everything that crosses is JSON;
// bytes are base64.
import { MemoryFs, createKernel, kernelSmpUrl, kernelUrl, loadKernelModule, serveWasiPrograms, type KernelHandle } from "../../src/sdk.ts";

const b64 = (b: Uint8Array): string => { let s = ""; for (let i = 0; i < b.length; i += 32768) s += String.fromCharCode(...b.subarray(i, i + 32768)); return btoa(s); };
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

type Any = any; // the other half is plain JavaScript
const vms: { vm: KernelHandle; files?: MemoryFs }[] = [], servers: Any[] = [], snaps: Any[] = [], things: Any[] = [];
const events: Any[] = [];
const modules = new Map<string, Promise<WebAssembly.Module>>();
const module = (url: string) => modules.get(url) ?? modules.set(url, loadKernelModule(url, { what: "kernel" } as Any)).get(url)!;
const errorOf = (e: unknown) => ({ error: (e as Error)?.message ?? String(e) });
/** A byte stream's reader by its number in `things`: "" at its end. */
const pull = async (r: ReadableStreamDefaultReader<Uint8Array>) => { const { value, done } = await r.read(); return done ? null : b64(value); };

const calls: Record<string, (...a: Any[]) => unknown> = {
	async create({ worker, cpus = 1, restore, mount, ...rest }: Any) {
		const i = vms.length, files = mount ? new MemoryFs() : undefined;
		const vm = await createKernel({
			...rest, kernel: await module(cpus > 1 ? kernelSmpUrl! : kernelUrl), ...(worker || cpus > 1 ? { worker: true } : {}), ...(cpus > 1 ? { cpus } : {}),
			distro: new URL("/distros/alpine.erofs", location.href).href, restore: restore === undefined ? undefined : snaps[restore],
			mounts: files ? { [mount]: { fs: files, readOnly: true } } : undefined,
			log: (text: string) => events.push({ vm: i, log: text }),
		} as Any) as KernelHandle;
		vms.push({ vm, files });
		void vm.exited.then((r) => events.push({ vm: i, exited: { kind: r.kind, code: r.code, reason: r.reason } }));
		vm.onOutput((b) => events.push({ vm: i, output: b64(b) }));
		return { i, sharedMemory: crossOriginIsolated && typeof Atomics.waitAsync === "function" };
	},
	put: (i: number, name: string, data: string, mode: number) => { const fs = vms[i]!.files!; fs.writeFile(`/${name}`, unb64(data)); fs.setattr(`/${name}`, { mode }); },
	drop: (i: number, name: string) => vms[i]!.files!.rm(`/${name}`),
	exec: async (i: number, file: string, args: string[], opts: Any) => {
		const r = await vms[i]!.vm.exec(file, args, { ...opts, input: opts.input === undefined ? undefined : unb64(opts.input) });
		return { ...r };
	},
	spawn: async (i: number, file: string, args: string[], opts: Any) => {
		const p = await vms[i]!.vm.spawn(file, args, opts);
		p.ended.catch(() => {});
		return things.push({ p, r: p.output.getReader() }) - 1;
	},
	ptyWrite: (n: number, data: string) => things[n].p.write(unb64(data)),
	ptyClose: (n: number) => things[n].p.close(),
	listen: (i: number, port: number) => things.push(vms[i]!.vm.vsock!.listen(port)) - 1,
	accept: async (n: number) => { const c = await things[n].accept(); return c && things.push({ c, r: c.readable.getReader(), w: c.writable.getWriter() }) - 1; },
	pull: (n: number) => pull(things[n].r),
	connWrite: (n: number, data: string) => { void things[n].w.write(unb64(data)).catch(() => {}); },
	closeThing: (n: number) => (things[n].c ?? things[n]).close(),
	reset: (n: number) => things[n].c.reset(),
	/** The last two are kept: each is a copy of the guest's memory. */
	snapshot: async (i: number, opts: Any) => { const n = snaps.push(await vms[i]!.vm.snapshot(opts)) - 1; delete snaps[n - 2]; return n; },
	unmount: (i: number, at: string) => vms[i]!.vm.mounts.get(at)!.unmount(),
	stop: (i: number) => vms[i]!.vm.stop(),
	serve: (i: number, opts: Any) => servers.push(serveWasiPrograms(vms[i]!.vm.vsock!, { ...opts, log: (m: string) => events.push({ vm: i, wasi: m }) })) - 1,
	unserve: (n: number) => servers[n].close(),
	state: () => null,
};
(globalThis as Any).kwCall = async (name: string, args: Any[]): Promise<string> => {
	let result: Any;
	try {
		result = { value: await calls[name]!(...args) };
	} catch (e) {
		result = errorOf(e);
	}
	const stats = vms.map(({ vm }) => { try { return { wasmPrograms: vm.stats().wasmPrograms }; } catch { return {}; } });
	return JSON.stringify({ ...result, events: events.splice(0), stats, wasi: servers.map((s) => s.stats) });
};
