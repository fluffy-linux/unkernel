// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// browser-check.mjs --profile DELAY,SECONDS: where a program's time goes. When
// the guest has drawn for DELAY seconds, for SECONDS: V8's CPU profile of the
// page's thread (kernel, kwemu and renderers run there), what changed in
// kwemu's counters (a kernel/build.sh stats bundle, --kernel) and in the
// JIT's, and the guest's instruction samples by process and file.
import { readFileSync, writeFileSync } from "node:fs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function connect(port) {
	let page;
	for (let i = 0; !page && i < 100; i++, await wait(100)) page = (await fetch(`http://127.0.0.1:${port}/json/list`).then((r) => r.json(), () => [])).find((t) => t.type === "page");
	if (!page) throw new Error("no DevTools target");
	const ws = new WebSocket(page.webSocketDebuggerUrl), waiting = new Map();
	await new Promise((r, x) => ((ws.onopen = r), (ws.onerror = x)));
	ws.onmessage = (m) => {
		const d = JSON.parse(m.data);
		waiting.get(d.id)?.(d.result ?? {}), waiting.delete(d.id);
	};
	let id = 0;
	const send = (method, params = {}) => new Promise((r) => (waiting.set(++id, r), ws.send(JSON.stringify({ id, method, params }))));
	return { ws, send, eval: async (expression) => JSON.parse((await send("Runtime.evaluate", { returnByValue: true, awaitPromise: true, expression })).result?.value ?? "null") };
}

/** Self time by function; kwemu's modules are "guest code (JIT)". */
export function selfTimes(p) {
	const by = new Map(p.nodes.map((n) => [n.id, n])), self = new Map();
	let total = 0;
	p.samples.forEach((i, k) => {
		const { functionName: f, url } = by.get(i).callFrame, dt = p.timeDeltas[k];
		const name = /^wasm/.test(url) && /^(f|\d+|wasm-function\[?\d+\]?|)$/.test(f) ? "guest code (JIT)" : f || "(anonymous)";
		self.set(name, (self.get(name) ?? 0) + dt), (total += dt);
	});
	return { total, rows: [...self].sort((a, b) => b[1] - a[1]) };
}

const SNAP = `(async () => {
	const s = kwvm.stats(), p = await kwvm.profile?.();
	return JSON.stringify({ t: performance.now(), jit: s.jit, k: s.kwemu && { icount: Number(s.kwemu.icount), words: Array.from(s.kwemu.words, Number) }, switches: s.switches,
		vk: s.vk?.renderer ?? kwvm.vk?.stats?.renderer, gl: kwvm.gl?.stats?.renderer, files: p?.files, rows: p?.rows?.map((r) => [r.comm, r.pid, r.pc, r.insnSamples]), procPages: p?.procPages });
})()`;

/** The report; the raw data goes to `${out}.json` and `${out}.cpuprofile`. */
export async function profile(port, out, delay, secs) {
	const c = await connect(port);
	while (!(await c.eval("JSON.stringify(!!globalThis.kwDrawing?.())").catch(() => false))) await wait(250);
	await wait(delay * 1000);
	await c.send("Profiler.enable");
	await c.send("Profiler.setSamplingInterval", { interval: 500 });
	const a = await c.eval(SNAP);
	await c.send("Profiler.start");
	await wait(secs * 1000);
	const { profile: p } = await c.send("Profiler.stop");
	const b = await c.eval(SNAP);
	c.ws.close();
	writeFileSync(`${out}.cpuprofile`, JSON.stringify(p));
	writeFileSync(`${out}.json`, JSON.stringify([a, b]));
	const text = report(a, b, p);
	writeFileSync(`${out}.txt`, text);
	return text;
}

export function report(a, b, p) {
	const lines = [], s = (b.t - a.t) / 1000, per = (n) => (n / s >= 1000 ? `${(n / s / 1000).toFixed(1)}K` : (n / s).toFixed(1));
	const { total, rows } = selfTimes(p);
	lines.push(`== the page's thread, ${(total / 1e6).toFixed(1)} s`);
	for (const [f, t] of rows.slice(0, 45)) lines.push(`${((100 * t) / total).toFixed(1).padStart(5)}%  ${f}`);
	const diff = (x, y) => Object.keys(y ?? {}).filter((k) => typeof y[k] === "number" && y[k] !== x?.[k]).map((k) => `${k} ${per(y[k] - (x?.[k] ?? 0))}`).join(", ");
	lines.push(`== per second, over ${s.toFixed(1)} s`, `jit: ${diff(a.jit, b.jit)}`, `vk: ${diff(a.vk, b.vk)}`, `gl: ${diff(a.gl, b.gl)}`, `kernel switches ${per(b.switches - a.switches)}`);
	if (b.k) {
		// kwemu.Stats, jitcore.Jx and kwemu.Gx (js/cli.ts printKwemuStats)
		const w = (i) => b.k.words[i] - (a.k?.words[i] ?? 0), jx = (i) => w(11 + 2 * 192 + 2 + 40 + i), gx = (i) => w(13 + 192 + 100 + i), cx = (i) => w(13 + 192 + 160 + i);
		const ic = b.k.icount - (a.k?.icount ?? 0);
		lines.push(`kwemu: ${(ic / s / 1e6).toFixed(1)} MIPS, compiled ${((100 * w(11 + 192)) / ic).toFixed(2)}%, hand-backs ${per(w(12 + 192))}, entries ${per(jx(0))}, stops ${per(jx(24))}, chained ${per(cx(0))}, chain to run ${per(cx(1))}`);
		lines.push(`  walks r ${per(w(7))} w ${per(w(8))} x ${per(w(9))}; slow lookups ${per(w(0))}, revalidated ${per(w(1))}, decoded ${per(w(2))}, nursery resets ${per(w(3))}, generic ${per(w(10))}`);
		lines.push(`  stores to code pages ${per(gx(0))}, into code ${per(gx(1))}, mark evictions ${per(gx(2))}, IC IVAU ${per(gx(12))}, retire all ${per(gx(11))}, flushes ${per(gx(43))} (logged entries ${per(gx(44))})`);
		lines.push(`  modules freed: grow ${per(jx(59))}, exit grow ${per(jx(60))}, clock ${per(jx(61))}, ring ${per(jx(62))}, other ${per(jx(63))}`);
	}
	if (b.rows) {
		const sum = (r) => r.reduce((m, [c, pid, , n]) => m.set(`${c} (${pid})`, (m.get(`${c} (${pid})`) ?? 0) + n), new Map());
		const x = sum(a.rows), y = [...sum(b.rows)].map(([k, n]) => [k, n - (x.get(k) ?? 0)]).sort((p, q) => q[1] - p[1]), all = y.reduce((t, r) => t + r[1], 0);
		lines.push(`== guest instructions by process (${all} samples)`, ...y.slice(0, 12).map(([k, n]) => `${((100 * n) / all).toFixed(1).padStart(5)}%  ${k}`));
		const f0 = new Map(a.files.map((f) => [f.path, f.insnSamples])), f1 = b.files.map((f) => [f.path, f.insnSamples - (f0.get(f.path) ?? 0)]).sort((p, q) => q[1] - p[1]);
		lines.push("== by file", ...f1.slice(0, 25).map(([k, n]) => `${((100 * n) / all).toFixed(1).padStart(5)}%  ${k}`));
	}
	return `${lines.join("\n")}\n`;
}

if (process.argv[1] === import.meta.filename) {
	const out = process.argv[2]; // the report again
	console.log(report(...JSON.parse(readFileSync(`${out}.json`, "utf8")), JSON.parse(readFileSync(`${out}.cpuprofile`, "utf8"))));
}
