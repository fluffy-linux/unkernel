// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The probes of /prog-probe.html (prog-probe.ts): what WebAssembly programs on
// their task's stack (js/core/prog.ts) need of the engine, one by one and
// without a kernel, so that a failure names its cause. Also the module
// worker that runs them ({ probe: depth } from its parent): the page's
// kernel lives in a worker, its other CPUs in workers of that one.
import { checkPrograms } from "../../js/core/prog-check.ts";

export interface Probe {
	name: string;
	/** null: could not be tried here. */
	ok: boolean | null;
	detail: string;
	/** kwprog cannot do without it. */
	needed: boolean;
}

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
const instance = (base64: string, imports: object = {}) => new WebAssembly.Instance(new WebAssembly.Module(bytes(base64)), imports as WebAssembly.Imports).exports as Record<string, any>;
const suspending = (f: (...a: any[]) => unknown) => new WebAssembly.Suspending(f as (...a: unknown[]) => Promise<unknown>) as unknown;
const promising = (f: unknown) => WebAssembly.promising(f as (...a: unknown[]) => unknown) as (...a: unknown[]) => Promise<unknown>;
const turn = () => new Promise<void>((r) => setTimeout(r, 0));
const text = (e: unknown) => `${(e as Error)?.name ?? typeof e}: ${(e as Error)?.message ?? e}`;

// The kernel's side: (import "h" "f" (func $f (result i32))), a table "t" of 1 funcref,
// "sys" calls $f, "run" calls the table's 0.
const KERNEL = "AGFzbQEAAAABBQFgAAF/AgcBAWgBZgAAAwMCAAAEBAFwAAEHEQMBdAEAA3N5cwABA3J1bgACCg4CBAAQAAsHAEEAEQAACw==";
// The program's: (import "m" "f" (func $f (result i32))), "g" returns $f() + 1.
const PROGRAM = "AGFzbQEAAAABBQFgAAF/AgcBAW0BZgAAAwIBAAcFAQFnAAEKCQEHABAAQQFqCw==";
// Two memories, "a" "m" (1 to 65536 pages) and "b" "m": "copy" (to a from b), "back" (to b from a), "load" (a byte of a).
const TWO_MEMORIES = "AGFzbQEAAAABDAJgA39/fwBgAX8BfwISAgFhAW0CAQGAgAQBYgFtAgAAAwQDAAABBxYDBGNvcHkAAARiYWNrAAEEbG9hZAACCiMDDAAgACABIAL8CgABCwwAIAAgASAC/AoBAAsHACAALQAACw==";
// try/catch_all that gives 7 around: "caught" (import "h" "f"), "trap" (unreachable), "overflow" (a recursion without end).
const EXCEPTIONS = "AGFzbQEAAAABCgJgAAF/YAF/AX8CBwEBaAFmAAADBQQAAAEABxwDBmNhdWdodAABBHRyYXAAAghvdmVyZmxvdwAECjAECgAGfxAAGUEHCwsJAAZ/ABlBBwsLDAAgAEEBahADQQFqCwwABn9BABADGUEHCws=";
// "g" recurses without end, the global "n" counts.
const DEEP = "AGFzbQEAAAABCgJgAX8Bf2AAAX8DAwIAAQYGAX8BQQALBwkCAW4DAAFnAAEKGQIQACAAJAAgAEEBahAAQQFqCwYAQQEQAAs=";

/** A module of about `size` bytes: a custom section. */
function large(size: number): Uint8Array<ArrayBuffer> {
	const b = new Uint8Array(size + 16);
	b.set([0, 97, 115, 109, 1, 0, 0, 0, 0]);
	const n = size - 6;
	for (let i = 0; i < 5; i++) b[9 + i] = ((n >>> (7 * i)) & 127) | (i < 4 ? 128 : 0);
	return b.slice(0, 14 + n);
}

const PROBES: [name: string, needed: boolean, run: () => Promise<string> | string][] = [
	["JSPI is there", true, () => {
		if (typeof WebAssembly.Suspending !== "function" || typeof WebAssembly.promising !== "function") throw new Error("no WebAssembly.Suspending, promising");
		return "";
	}],
	["a stack sleeps with three instances' frames on it", true, async () => {
		const k = instance(KERNEL, { h: { f: suspending(async () => (await turn(), 41)) } });
		k.t.set(0, instance(PROGRAM, { m: { f: k.sys } }).g);
		const r = await promising(k.run)();
		if (r !== 42) throw new Error(`gave ${r}`);
		return "";
	}],
	["100 such stacks, woken last first", true, async () => {
		const wake: (() => void)[] = [];
		const k = instance(KERNEL, { h: { f: suspending(() => { const n = wake.length; return new Promise<number>((r) => wake.push(() => r(n))); }) } });
		k.t.set(0, instance(PROGRAM, { m: { f: k.sys } }).g);
		const all = Array.from({ length: 100 }, () => promising(k.run)());
		await turn();
		for (const w of wake.reverse()) w();
		const r = await Promise.all(all);
		if (r.some((v, i) => v !== i + 1)) throw new Error(`gave ${r.slice(0, 5)}...`);
		return "";
	}],
	["a JavaScript frame between is refused, not lost", false, async () => {
		const k = instance(KERNEL, { h: { f: suspending(async () => (await turn(), 41)) } });
		k.t.set(0, instance(PROGRAM, { m: { f: () => k.sys() } }).g);
		return promising(k.run)().then((r) => { throw new Error(`it gave ${r}`); }, text);
	}],
	["one module with two memories", true, () => {
		const a = new WebAssembly.Memory({ initial: 1, maximum: 1 }), b = new WebAssembly.Memory({ initial: 1 });
		const m = instance(TWO_MEMORIES, { a: { m: a }, b: { m: b } });
		new Uint8Array(b.buffer)[3] = 9;
		m.copy(5, 3, 1);
		if (m.load(5) !== 9) throw new Error("the copy went wrong");
		return "";
	}],
	["the same with one of them shared", false, () => {
		if (typeof SharedArrayBuffer !== "function") throw null;
		const wasm = bytes(TWO_MEMORIES);
		wasm[String.fromCharCode(...wasm).indexOf("\x01a\x01m\x02") + 5] = 3;
		const a = new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }), b = new WebAssembly.Memory({ initial: 1 });
		const m = new WebAssembly.Instance(new WebAssembly.Module(wasm), { a: { m: a }, b: { m: b } }).exports as Record<string, any>;
		new Uint8Array(b.buffer)[3] = 9;
		m.copy(5, 3, 1);
		if (m.load(5) !== 9) throw new Error("the copy went wrong");
		return "";
	}],
	["catch_all takes the exception of a sleeping import", true, async () => {
		const e = instance(EXCEPTIONS, { h: { f: suspending(async () => { await turn(); throw new Error("dropped"); }) } });
		const r = await promising(e.caught)();
		if (r !== 7) throw new Error(`gave ${r}`);
		return "";
	}],
	["catch_all takes no trap", true, async () => {
		const e = instance(EXCEPTIONS, { h: { f: () => 0 } });
		return promising(e.trap)().then((r) => { throw new Error(`it gave ${r}`); }, text);
	}],
	["catch_all takes no stack overflow", false, async () => {
		const e = instance(EXCEPTIONS, { h: { f: () => 0 } });
		return promising(e.overflow)().then((r) => { throw new Error(`it gave ${r}`); }, text);
	}],
	["how deep a program can recurse", false, async () => {
		const d = instance(DEEP), depth = async (g: () => unknown) => { try { await g(); } catch {} return d.n.value as number; };
		return `${await depth(promising(d.g))} small frames on such a stack, ${await depth(d.g)} on the thread's own`;
	}],
	["large modules in one call: new Module, new Instance", false, () => {
		const out: string[] = [];
		for (const mib of [1, 7, 9, 32]) {
			try {
				new WebAssembly.Module(large(mib << 20));
				out.push(`${mib} MiB yes`);
			} catch (e) {
				out.push(`${mib} MiB ${text(e)}`);
				break;
			}
		}
		return out.join("; ");
	}],
	["a large module compiled elsewhere: new Instance", false, async () => {
		const module = await WebAssembly.compile(large(32 << 20));
		new WebAssembly.Instance(module);
		return "32 MiB";
	}],
	["a compiled module goes to a worker", false, async () => {
		const channel = new MessageChannel();
		const module = new WebAssembly.Module(bytes(PROGRAM));
		const got = new Promise<unknown>((r, j) => { channel.port2.onmessage = (e) => r(e.data); channel.port2.onmessageerror = () => j(new Error("messageerror")); });
		channel.port1.postMessage(module);
		if (!(await got instanceof WebAssembly.Module)) throw new Error("something else came");
		channel.port1.close();
		return "";
	}],
	["the clock's step", false, () => {
		let least = Infinity;
		for (let i = 0, last = performance.now(); i < 20; ) {
			const t = performance.now();
			if (t !== last) { least = Math.min(least, t - last); last = t; i++; }
		}
		return `${(least * 1000).toFixed(1)} us`;
	}],
	["prog.ts and its shim run a program", true, async () => {
		const t = performance.now(), why = await checkPrograms(false);
		if (why) throw new Error(why);
		return `${(performance.now() - t).toFixed(1)} ms`;
	}],
	["the same on a shared memory", false, async () => {
		if (typeof SharedArrayBuffer !== "function") throw null;
		const why = await checkPrograms(true);
		if (why) throw new Error(why);
		return "";
	}],
];

export async function runProbes(): Promise<Probe[]> {
	const out: Probe[] = [];
	for (const [name, needed, run] of PROBES) {
		let ok: boolean | null = true, detail: string, timer: ReturnType<typeof setTimeout> | undefined;
		try {
			detail = await Promise.race([run(), new Promise<never>((_, j) => (timer = setTimeout(() => j(new Error("no answer in 10 s")), 10000)))]);
		} catch (e) {
			ok = e === null ? null : false;
			detail = e === null ? "not cross-origin isolated: no shared memory" : text(e);
		}
		clearTimeout(timer);
		out.push({ name, ok, detail, needed });
	}
	return out;
}

/** The probes in a module worker (`depth` 1) or in a worker of that one (2), with a compiled module and a shared memory sent along. */
export function probeInWorker(depth: number): Promise<Probe[]> {
	return new Promise((resolve, reject) => {
		const w = new Worker(new URL("./prog-probe-run.ts", import.meta.url), { type: "module" });
		const end = (f: () => void) => { w.terminate(); f(); };
		const timer = setTimeout(() => end(() => reject(new Error("the worker gave no answer in 60 s"))), 60000);
		w.onmessage = (e: MessageEvent<Probe[] | string>) => {
			clearTimeout(timer);
			const got = e.data;
			end(() => (typeof got === "string" ? reject(new Error(got)) : resolve(got)));
		};
		w.onerror = (e) => { clearTimeout(timer); end(() => reject(new Error(e.message || "the worker did not start"))); };
		w.postMessage({ probe: depth, module: new WebAssembly.Module(bytes(PROGRAM)) });
	});
}

if (typeof document === "undefined")
	addEventListener("message", (e: MessageEvent<{ probe?: number; module: WebAssembly.Module }>) => {
		if (!e.data?.probe) return;
		const reply = (m: Probe[] | string) => (postMessage as (m: unknown) => void)(m);
		const sent = (): Probe => {
			const r = (new WebAssembly.Instance(e.data.module, { m: { f: () => 1 } }).exports.g as () => number)();
			return { name: "a module compiled by the parent runs here", ok: r === 2, detail: "", needed: false };
		};
		(e.data.probe > 1 ? probeInWorker(e.data.probe - 1) : runProbes().then((p) => [...p, sent()])).then(reply, (err) => reply(text(err)));
	});
