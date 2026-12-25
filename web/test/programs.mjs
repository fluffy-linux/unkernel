#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Headless-Chromium test of WASI programs in the page: on their guest task's
// stack (?wasmprog=1: js/core/prog.ts) and in workers of the page (kwwasi:
// js/web/wasi.ts), over the DevTools protocol (lib.mjs). No internet access.
//
//   node web/test/programs.mjs [--dev] [--chrome path] [--verbose]
//        [--only probe,worker,smp,inline,lan,binfmt,off,unfit] [--bench]
//
// Runs against the built output (web/.output, `pnpm build:web` with Alpine
// in vendor/build/distro) or, with --dev, the Vite dev server. ZIG names a Zig
// that builds the programs (test/wasi/). Takes the whole Chromium, not its
// headless shell (lib.mjs findChrome()).
//   probe    /prog-probe.html: what the programs need of the engine
//   worker   the page's default: the kernel in a worker, on one CPU
//   smp      two CPUs, each a worker
//   inline   ?worker=0: the kernel on the page's thread
//   lan      the page from this machine's address over http: not cross-origin
//            isolated, so the kernel is inline and kwwasi has no shared memory
//   binfmt   ?wasmprog=binfmt: a program run by its name goes on its task's stack
//   off      without ?wasmprog: no device, every program in a worker
//   unfit    an engine without multi-memory: the same, with a line in the log
//   --bench  only the times, in `worker`, `smp` and `inline`
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import path from "node:path";
import { flag, openPage, opt, sleep, startServer, webDir } from "./lib.mjs";

const bench = flag("bench");
const only = opt("only", bench ? "worker,smp,inline" : "probe,worker,smp,inline,lan,binfmt,off,unfit").split(",");
const root = path.join(webDir, "..");
const dir = mkdtempSync(path.join(tmpdir(), "kw-programs-"));
const programs = ["hello", "cat", "calls", "prog", "compute"];
for (const p of programs)
	execFileSync(process.env.ZIG ?? "zig", ["cc", "-target", "wasm32-wasi", "-O2", "-s", "-mcpu=generic+bulk_memory+bulk_memory_opt", "-o", path.join(dir, `${p}.wasm`), path.join(root, `test/wasi/${p}.c`)]);
const files = Object.fromEntries(programs.map((p) => [`${p}.wasm`, readFileSync(path.join(dir, `${p}.wasm`))]));
rmSync(dir, { recursive: true });

const leb = (n) => { const b = []; do { b.push((n & 127) | (n > 127 ? 128 : 0)); n >>>= 7; } while (n); return b; };
const section = (id, ...body) => [id, ...leb(body.length), ...body];
const str = (s) => [s.length, ...Buffer.from(s)];
const LARGE = 9 << 20;
// _start: proc_exit(7); then a data section of LARGE bytes and a little, whose bytes the guest adds.
files["large.head"] = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0,
	...section(1, 2, 96, 1, 127, 0, 96, 0, 0), ...section(2, 1, ...str("wasi_snapshot_preview1"), ...str("proc_exit"), 0, 0),
	...section(3, 1, 1), ...section(5, 1, 0, ...leb(200)), ...section(7, 2, ...str("memory"), 2, 0, ...str("_start"), 0, 1),
	...section(10, 1, 6, 0, 65, 7, 16, 0, 11), 11, ...leb(1 + 1 + leb(LARGE).length + LARGE), 1, 1, ...leb(LARGE)]);
// (import "env" "f" (func)), and an empty _start.
files["import.wasm"] = Buffer.from([0, 97, 115, 109, 1, 0, 0, 0, ...section(1, 1, 96, 0, 0), ...section(2, 1, ...str("env"), ...str("f"), 0, 0),
	...section(3, 1, 0), ...section(7, 1, ...str("_start"), 0, 1), ...section(10, 1, 2, 0, 11)]);

let failed = 0, passed = 0;
const check = (name, ok, detail = "") => {
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};
const lan = Object.values(networkInterfaces()).flat().find((i) => i.family === "IPv4" && !i.internal)?.address;

/** The page with `query`, its machine up and the programs in /root/w. */
async function withPage(server, query, fn, { host = "127.0.0.1", init } = {}) {
	const page = await openPage(`programs-${server.port}`, { full: true });
	try {
		if (init) await page.send("Page.addScriptToEvaluateOnNewDocument", { source: init });
		await page.goto(`http://${host}:${server.port}/?distro=alpine&data=0&net=0${query}`);
		await page.waitFor("!!globalThis.KW?.vm", "the machine", 120000);
		await page.evaluate(`globalThis.sh = async (cmd, b64) => {
			const r = await KW.vm.exec("/bin/sh", ["-c", cmd], { user: "root", ...(b64 ? { input: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) } : {}) });
			return { out: r.stdout, err: r.stderr, code: r.exitCode };
		}`);
		/** A command in the guest as root, in /root/w; `ms`: its time. */
		const sh = async (cmd, { input, ms = 60000 } = {}) => {
			const t = performance.now();
			const r = await Promise.race([
				page.evaluate(`sh(${JSON.stringify(`cd /root/w 2> /dev/null; ${cmd}`)}, ${JSON.stringify(input?.toString("base64") ?? "")})`),
				sleep(ms).then(() => { throw new Error(`no end of ${cmd.slice(0, 80)} within ${ms / 1000} s`); }),
			]);
			return { ...r, ms: performance.now() - t };
		};
		await sh("mkdir -p /root/w");
		for (const [name, bytes] of Object.entries(files)) await sh(`cat > /root/w/${name}; chmod 755 /root/w/${name}`, { input: bytes });
		await sh(`{ cat large.head; head -c ${LARGE} /dev/zero | tr '\\0' x; } > large.wasm; chmod 755 large.wasm`);
		const stats = () => page.evaluate("({ ...KW.wasi.stats })"), log = () => page.evaluate("KW.ui.diagText()");
		await fn({ page, sh, stats, log });
	} finally {
		await page.close();
	}
}

/** What a program sees and how it ends, by `run`: KWWASI_RUN=… or nothing. `stack`: on its task's stack. */
async function smoke(mode, how, run, stack, { sh, stats }) {
	const is = (name, r, want) => check(`${mode}, ${how}: ${name}`, Object.entries(want).every(([k, v]) => (v instanceof RegExp ? v.test(r[k]) : r[k] === v)),
		Object.entries(want).every(([k, v]) => (v instanceof RegExp ? v.test(r[k]) : r[k] === v)) ? "" : JSON.stringify(r));
	const before = (await stats()).started;
	is("hello", await sh(`echo in | ${run} ./hello.wasm a b`), { out: /argv\[2\]=b\n/, code: 43 });
	is("300 stat()s", await sh(`${run} ./calls.wasm stat 300 /etc/hostname`), { err: "", code: 0 });
	is("a read() of an empty pipe, with another process running", await sh(`mkfifo f; ${run} ./cat.wasm < f > out & exec 5> f; n=0; while [ $n -lt 20000 ]; do n=$((n+1)); done; ` +
		"echo counted, $(wc -c < out); echo data >&5; exec 5>&-; wait $!; cat out; rm f out"), { out: "counted, 0\ndata\n", code: 0 });
	is("kill -9 while it waits", await sh(`mkfifo f; exec 5<> f; ${run} ./cat.wasm < f & p=$!; sleep 0.3; kill -9 $p; wait $p; echo $?; rm f`), { out: "137\n" });
	is("kill -9 while it computes, and the guest answers before", await sh(`${run} ./compute.wasm forever & p=$!; sleep 0.5; echo here; kill -9 $p; wait $p; echo $?`), { out: "here\n137\n" });
	// (prog.wasm calls the device's own import, which a worker has not.)
	if (stack) for (const [what, why] of [["trap", "wasm trap: unreachable"], ["oob", "wasm trap: memory access out of bounds"], ["deep stat /etc/hostname", "Maximum call stack size exceeded"]])
		is(`a trap: ${what}`, await sh(`${run} ./prog.wasm ${what}`), { err: `kwwasi: ./prog.wasm: ${why}\n`, code: 134 });
	is("1 MB through a pipe", await sh(`head -c 1000000 /dev/urandom > big; ${run} ./calls.wasm copy 65536 < big | cmp - big && echo same; rm big`), { out: "same\n" });
	is("20 at a time", await sh(`i=0; while [ $i -lt 20 ]; do ${run} ./hello.wasm $i > /dev/null & i=$((i+1)); done; wait; ${run} ./hello.wasm > /dev/null; echo $?`), { out: "41\n" });
	const workers = (await stats()).started - before;
	check(`${mode}, ${how}: ${stack ? "no worker had a part" : "all in workers"}`, stack ? workers === 0 : workers >= 27, `${workers} programs in workers`);
}

const refusals = async (mode, { sh, stats }) => {
	const cases = [["imports it has not", "import.wasm", /./, 126], ...(mode === "inline" || mode === "lan" ? [["over 8 MiB on the page's thread", "large.wasm", /^$/, 7]] : [])];
	for (const [what, file, err, code] of cases) {
		const only = await sh(`KWWASI_RUN=direct-only ./${file}`), before = (await stats()).started, r = await sh(`KWWASI_RUN=direct ./${file}`);
		const took = (await stats()).started - before;
		check(`${mode}: a program refused goes to a worker: ${what}`, only.code === 126 && err.test(r.err) && r.code === code && (code === 126 || took === 1), `${only.err.trim()}; then ${r.err.trim() || `exit ${r.code}, ${took} in a worker`}`);
	}
	if (cases.length === 1) {
		const r = await sh("KWWASI_RUN=direct-only ./large.wasm");
		check(`${mode}: a program over 8 MiB`, r.code === 7 && r.err === "", `exit ${r.code} ${r.err}`);
	}
};

/** ns for each of N calls: `cmd` with $N, less a run with N = 1; the better of three. */
async function each(sh, cmd, n) {
	let best = Infinity;
	for (let i = 0; i < 3; i++) best = Math.min(best, (await sh(cmd.replace("$N", n))).ms - (await sh(cmd.replace("$N", 1))).ms);
	return (best / n) * 1e6;
}
async function measure(mode, { sh }) {
	const say = (what, text) => console.log(`     ${mode}: ${what}: ${text}`);
	const own = "KWWASI_RUN=direct-only", worker = "KWWASI_RUN=worker";
	await sh("head -c 1000000 /dev/zero > zeros");
	for (const [what, args, n] of [["stat()", "stat $N /etc/hostname", 1000000], ["pread() of 16 bytes", "pread $N zeros", 1000000], ["write() of 1 byte to /dev/null", "write $N > /dev/null", 1000000]])
		say(what, `${Math.round(await each(sh, `${own} ./calls.wasm ${args}`, n))} ns, in a worker ${Math.round(await each(sh, `${worker} ./calls.wasm ${args}`, n / 50))} ns`);
	say("64 KiB at a time in /dev/shm", `${(await sh(`${own} ./calls.wasm rate 65536 /dev/shm/r`)).out.trim()}, in a worker ${(await sh(`${worker} ./calls.wasm rate 65536 /dev/shm/r; rm /dev/shm/r`)).out.trim()}`);
	for (const [what, run] of [["hello", "./hello.wasm > /dev/null"]])
		say(what, `${((await each(sh, `i=0; while [ $i -lt $N ]; do ${own} ${run}; i=$((i+1)); done`, 100)) / 1e6).toFixed(1)} ms, in a worker ${((await each(sh, `i=0; while [ $i -lt $N ]; do ${worker} ${run}; i=$((i+1)); done`, 100)) / 1e6).toFixed(1)} ms`);
	// Computing, made preemptible or as it is in a worker: ms, compute.c's own clock.
	const names = ["tight", "bytes", "matrix", "sort", "calls", "sha256", "words"];
	for (const name of names) {
		const ms = async (run) => Math.min(...(await sh(`for i in 1 2 3; do ${run} ./compute.wasm ${name} > /dev/null; done`, { ms: 180000 })).err.match(/[\d.]+(?= ms|$)/gm)?.map(Number) ?? [NaN]);
		const a = await ms(own), b = await ms(worker);
		if (!Number.isNaN(a)) say(`compute ${name}`, `${a} ms, in a worker ${b} ms (${a >= b ? "+" : ""}${((a / b - 1) * 100).toFixed(0)} %)`);
	}
}

const port = 23000 + Math.floor(Math.random() * 1000);
const server = { ...(await startServer({ port, host: "0.0.0.0" })), port };
const queries = { worker: "&worker=1&cpus=1", smp: "&worker=1&cpus=2", inline: "&worker=0" };
const modes = {
	async probe() {
		const page = await openPage("probe", { full: true });
		try {
			await page.send("Page.navigate", { url: `http://127.0.0.1:${port}/prog-probe.html` });
			let got;
			for (let i = 0; i < 300 && !got; i++) { await sleep(200); got = await page.evaluate("globalThis.progProbe").catch(() => undefined); }
			if (!got) throw new Error("no results");
			for (const [where, probes] of Object.entries(got)) {
				const bad = typeof probes === "string" ? probes : probes.filter((p) => p.needed && p.ok === false).map((p) => `${p.name}: ${p.detail}`).join("; ");
				check(`probe: ${where} has what programs need`, !bad, bad || `${probes.length} probes`);
			}
		} finally { await page.close(); }
	},
	...Object.fromEntries(Object.entries(queries).map(([mode, q]) => [mode, () => withPage(server, `${q}&wasmprog=1`, async (vm) => {
		if (bench) return measure(mode, vm);
		await smoke(mode, "on the task's stack", "KWWASI_RUN=direct-only", true, vm);
		await smoke(mode, "in a worker", "KWWASI_RUN=worker", false, vm);
		await refusals(mode, vm);
	})])),
	async lan() {
		if (!lan) return console.log("skip lan: this machine has no address but the loopback one");
		await withPage(server, "&wasmprog=1", async (vm) => {
			check("lan: the page is not cross-origin isolated", await vm.page.evaluate("!crossOriginIsolated && !isSecureContext"));
			await smoke("lan", "on the task's stack", "KWWASI_RUN=direct-only", true, vm);
			await smoke("lan", "in a worker", "KWWASI_RUN=worker", false, vm);
			await refusals("lan", vm);
		}, { host: lan });
	},
	binfmt: () => withPage(server, `${queries.worker}&wasmprog=binfmt`, async (vm) => {
		await smoke("binfmt", "by its name", "", true, vm);
		const before = (await vm.stats()).started, r = await vm.sh("KWWASI_RUN=worker ./hello.wasm > /dev/null");
		check("binfmt: KWWASI_RUN=worker still means a worker", r.code === 41 && (await vm.stats()).started === before + 1);
	}),
	off: () => withPage(server, queries.worker, async (vm) => {
		check("off: no /dev/kwprog", (await vm.sh("[ ! -e /dev/kwprog ]")).code === 0);
		await smoke("off", "by its name", "", false, vm);
	}),
	// The page's thread, where a script gets in before the page: the check is the same in a worker.
	unfit: () => withPage(server, `${queries.inline}&wasmprog=1`, async (vm) => {
		const said = /\[prog\] this engine cannot run programs on their task's stack \([^)]*no multi-memory\)[^\n]*/.exec(await vm.log());
		check("unfit: the log says so", !!said, said?.[0] ?? (await vm.log()).split("\n").filter((l) => /prog/.test(l)).join("; "));
		check("unfit: no /dev/kwprog", (await vm.sh("[ ! -e /dev/kwprog ]")).code === 0);
		await smoke("unfit", "KWWASI_RUN=direct", "KWWASI_RUN=direct", false, vm);
	}, { init: `WebAssembly.Module = new Proxy(WebAssembly.Module, { construct(M, args, target) {
		const m = Reflect.construct(M, args, target);
		if (M.imports(m).filter((i) => i.kind === "memory").length > 1) throw new WebAssembly.CompileError("no multi-memory");
		return m;
	} });` }),
};
try {
	for (const mode of only) await modes[mode]().catch((e) => check(mode, false, e.stack ?? e));
} finally {
	await server.kill();
}
if (!bench) console.log(failed ? `FAIL: ${failed} of ${passed + failed}` : `PASS: ${passed} checks`);
process.exit(failed ? 1 : 0);
