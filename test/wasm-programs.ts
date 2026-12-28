// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WebAssembly programs in the guest: each runs in a worker of the host while
// its guest process does its system calls (/dev/kwprog; js/core/prog.ts,
// prog-serve.ts, prog-worker.ts), on Alpine.
// Builds kwwasi, kwprog and the test programs in test/wasi/ with zig.
//
//   node [--expose-gc] test/wasm-programs.ts [--worker] [--bench]
//   --worker     the kernel in a worker, which starts the programs' (Node starts
//                this again with test/wasi/threads.ts in every thread, to see them)
//   --bench      instead: what a call costs and what files copy at, next to programs over kwwasi's
//                connection (KWWASI_RUN=vsock), by turns in one guest
//   UNKERNEL_TEST_CPUS=n ...   CPUs (default 1; with more, the SMP kernel)
//   UNKERNEL_TEST_SPIN_US=n ...   wasmPrograms.spinUs
//   UNKERNEL_DIST=1 ...   the built package (pnpm build) instead of the sources
//   UNKERNEL_TEST_KERNEL=path ...   another bundle instead of the bundled kernel
//   UNKERNEL_TEST_DISTRO_DIR=dir    where alpine.erofs is (default vendor/build/distro)
//   ZIG=path                        zig 0.16
//
// Exit 0 when every check passes: arguments, files, exit statuses and errors,
// data larger than the window, waits beside which others run, programs one
// after another and at once; that the workers come back. Signals, stops and a
// tracer while a program waits in a call and while it computes, x86-64 and i386 processes, a terminal and
// its job control, interrupted calls; every exit status; traps, a recursion
// without end among them; a worker that dies; programs that cannot start,
// which kwwasi takes, and those that ask for more than WASI: refused; a call beside a process that computes, and
// other processes beside a program that does; the small carrier (kwprog), a program run by its name, and a host without
// the device; snapshots
// and park cycles while programs wait, compute, copy, start and end: the machine goes on as if
// there had been none, and in one restored from them they end as kwwasi's do; that wasmPrograms.max
// holds; and that nothing is left
// of any of them, on the host (threads, programs, file descriptors, with
// --expose-gc memories) and in the guest (processes, memory). With the kernel in a
// browser (web/test/sdk/run.mjs) its threads are not seen.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus as hostCpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CreateKernelOptions, KernelSnapshot, Pty } from "../js/node.ts";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { ProgHost } from "../js/core/prog.ts";
import { CALL, CALL_BYTES, CALLS_MAX, CLOCK, CLOCK_BYTES, keepBytes, shimBytes, shimImports, WINDOW } from "../js/core/prog-worker.ts";
import { ProgServer } from "../js/core/prog-serve.ts";
import { type Compiled, WorkerPool } from "../js/core/wasi-exec.ts";
import { attacks, num } from "./wasi/attacks.ts";
import { browser, TRAP } from "./wasi/engines.ts";
import { grown, type GuestLeft, guestLeft, LEFT, STARTED } from "./wasi/guest.ts";
import { named, preload, Threads, type Thread } from "./wasi/threads.ts";

const worker = process.argv.includes("--worker"), cpus = Number(process.env.UNKERNEL_TEST_CPUS) || 1;
if (worker && !browser) preload();
const { createKernel, nodeFs, serveWasiPrograms } = await import(process.env.UNKERNEL_DIST ? "unkernel" : "../js/node.ts") as typeof import("../js/node.ts");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.log(`FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const zig = process.env.ZIG ?? "zig";
const wasmAs = path.join(root, "vendor/toolchain/binaryen/bin/wasm-as");

// The embedded shim is what its source makes.
execFileSync(process.execPath, [path.join(root, "js/core/prog-shim.build.mjs"), "--check", wasmAs], { stdio: "inherit" });

const dir = mkdtempSync(path.join(tmpdir(), "kwprog-"));
const cc = (target: string, src: string, out: string) =>
	execFileSync(zig, ["cc", "-target", target, "-O2", "-s", ...(target.startsWith("aarch64") ? ["-mcpu=generic", "-static"] : target.startsWith("x86") ? ["-static"] : ["-mcpu=generic+bulk_memory+bulk_memory_opt"]), "-o", path.join(dir, out), path.join(root, src)]);
for (const t of ["kwwasi", "kwprog"]) cc("aarch64-linux-musl", `guest/src/${t}.c`, t);
for (const t of ["tracer", "latency"]) cc("aarch64-linux-musl", `test/wasi/${t}.c`, t);
cc("aarch64-linux-musl", "test/wasi/clock.c", "clock.a64");
for (const [target, out] of [["x86_64-linux-musl", "x64"], ["x86-linux-musl", "i386"]] as const) cc(target, "test/wasi/x86.c", out);
for (const t of ["hello", "cat", "calls", "prog", "loop", "clock", "mistyped", "paths"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);
execFileSync(wasmAs, [path.join(root, "test/wasi/catch.wat"), "--enable-exception-handling", "-o", path.join(dir, "catch.wasm")]);
writeFileSync(path.join(dir, "bad.wasm"), "not a module");
// An empty _start, a memory, and a start function that does not end.
writeFileSync(path.join(dir, "start.wasm"), Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 3, 2, 0, 0, 5, 3, 1, 0, 1,
	7, 19, 2, 6, 95, 115, 116, 97, 114, 116, 0, 0, 6, 109, 101, 109, 111, 114, 121, 2, 0, 8, 1, 1, 10, 12, 2, 2, 0, 11, 7, 0, 3, 64, 12, 0, 11, 11]));
/** What a program's worker has beside the program, and names near it: with more CPUs the shim's memory is the kernel's. */
const OTHERS: [module: string, name: string, type: number[]][] = [
	["hop", "memory", [2, 3, 1, 128, 128, 4]], ["hop", "memory", [2, 0, 1]], ["hop", "hop", [0, 0]], ["hop", "enter", [0, 0]], ["hop", "leave", [0, 0]], ["hop", "channel", [3, 0x7f, 0]], ["hop", "cycles", [0, 0]], ["hop", "clock", [3, 0x7f, 0]],
	["prog", "memory", [2, 0, 1]], ["tramp", "table", [1, 0x70, 0, 1]], ["window", "pa", [3, 0x7f, 0]], ["args", "pa", [3, 0x7f, 0]], ["env", "table", [1, 0x70, 0, 1]],
	["env", "memory", [2, 3, 1, 128, 128, 4]], ["env", "memory", [0, 0]], ["env", "tag", [4, 0, 0]], ["kw_prog", "constructor", [0, 0]], ["kw_prog", "memory", [2, 0, 1]],
	["wasi_snapshot_preview1", "table", [1, 0x70, 0, 1]], ["wasi_snapshot_preview1", "memory", [2, 0, 1]], ["wasi_snapshot_preview1", "broken", [3, 0x7f, 1]],
	// Functions that WASI has not: no JavaScript function answers for them (js/core/prog.ts, foreign()).
	...["no_such_call", "toString", "table", "fd_seek0"].map((name): [string, string, number[]] => ["wasi_snapshot_preview1", name, [0, 0]]), ["wasi_unstable", "sock_accept", [0, 0]], ["wasi_unstable", "constructor", [0, 0]], ["constructor", "name", [0, 0]],
];
const text = (s: string) => [s.length, ...Buffer.from(s)];
/** Each imports one of those; _start is empty. */
for (const [i, [module, name, type]] of OTHERS.entries()) {
	const entry = [1, ...text(module), ...text(name), ...type], fn = type[0] === 0 ? 1 : 0, memory = type[0] === 2 ? [] : [5, 3, 1, 0, 1];
	writeFileSync(path.join(dir, `other${i}.wasm`), Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, entry.length, ...entry, 3, 2, 1, 0, ...memory,
		7, 19, 2, ...text("_start"), 0, fn, ...text("memory"), 2, 0, 10, 4, 1, 2, 0, 11]));
}
/** Its imported memory of 1 page, and 2 more grown: exits with 100 if those are its whole memory, and zero. */
const own = [1, 1, 0x7f, ...num(2), 0x40, 0, 0x1a, 0x03, 0x40, 0x20, 0, 0x28, 2, 0, 0x04, 0x40, ...num(1), 0x10, 0, 0x0b,
	0x20, 0, ...num(4), 0x6a, 0x22, 0, ...num(3 << 16), 0x49, 0x0d, 0, 0x0b, 0x3f, 0, ...num(97), 0x6a, 0x10, 0, 0x0b];
writeFileSync(path.join(dir, "own.wasm"), Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 8, 2, 96, 0, 0, 96, 1, 127, 0,
	2, 51, 2, ...text("env"), ...text("memory"), 2, 1, 1, 3, ...text("wasi_snapshot_preview1"), ...text("proc_exit"), 0, 1, 3, 2, 1, 0, 7, 10, 1, ...text("_start"), 0, 1,
	10, own.length + 2, 1, own.length, ...own]));

const all = new Threads(worker), threads = all.live;
const hostLog: string[] = [];
const spin = { spinUs: Number(process.env.UNKERNEL_TEST_SPIN_US) || 0 };
const boot = (restore?: KernelSnapshot, wasmPrograms: CreateKernelOptions["wasmPrograms"] = spin) => createKernel({
	kernel, distro, worker, cpus, log: (m: string) => hostLog.push(m), mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } }, restore, wasmPrograms,
});
let vm = await boot();
let wasi = serveWasiPrograms(vm.vsock!);
let failed = 0;
const report = (name: string, e?: unknown) => {
	if (e) failed++;
	console.log(e ? `FAIL ${name}: ${(e as Error)?.message ?? e}` : `ok   ${name}`);
};
/** A command in the guest, as root; `S FILE ARG...` runs a program of /root/w this way. */
async function sh(cmd: string, input?: string) {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			vm.exec("sh", ["-c", `${STARTED} W=/root/w; S() { f=$1; shift; KWWASI_RUN=direct-only exec $W/kwwasi $W/$f $f "$@"; }; ${cmd}`], { user: "root", input }),
			vm.exited.then((r) => { throw new Error(`the kernel ended: ${r.reason}\n${hostLog.slice(-12).join("\n")}`); }),
			new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in 60 s\n${hostLog.slice(-5).join("\n")}`)), 60000))),
		]);
	} finally {
		clearTimeout(timer);
	}
}
async function check(name: string, cmd: string, want: { stdout?: string | RegExp; stderr?: RegExp; code?: number }, input?: string) {
	try {
		const r = await sh(cmd, input);
		if (typeof want.stdout === "string") assert.equal(r.stdout, want.stdout, r.stderr || undefined);
		else if (want.stdout) assert.match(r.stdout, want.stdout);
		if (want.stderr) assert.match(r.stderr, want.stderr);
		assert.equal(r.exitCode, want.code ?? 0, r.stderr || undefined);
		report(name);
	} catch (e) {
		report(name, e);
	}
}
const stats = () => vm.stats().wasmPrograms!;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Until stats() has what is so now: a kernel's worker sends them twice a second. */
const fresh = () => sleep(worker ? 1100 : 0);
/** What `ok` tests, at most 5 s after it is first asked: threads end a moment after they are told to. */
async function settles(name: string, ok: () => boolean, what: () => unknown) {
	await fresh();
	for (const t = performance.now(); !ok() && performance.now() - t < 5000;) await sleep(10);
	report(name, ok() ? undefined : JSON.stringify(what()));
}
/** The threads that are not programs' (the kernel's own, its disks'); kwwasi's programs have their own. */
let others = 0;
const workersLeft = (after: string) => settles(`no program and no thread but idle ones after ${after}`,
	() => stats().running === 0 && stats().loaded === 0 && stats().workers === stats().idle && (!!browser || threads.size - others - wasi.stats.workers === stats().idle), () => [stats(), threads.size, others, wasi.stats.workers]);

interface Left { fds: number; large: number; small: number; procs: number; memMiB: number; guest: GuestLeft }
/**
 * The host's mappings above 256 KiB (memories, stacks), and below (code: about once in a run V8 begins another
 * region of it, of some 200). Not V8's heap pages of 256 KiB, of which it keeps some 2000 of ended threads for 8 s.
 */
function mappings(): { large: number; small: number } {
	const n = { large: 0, small: 0 };
	for (const l of readFileSync("/proc/self/maps", "utf8").split("\n").filter(Boolean)) {
		const [from, to] = l.split(" ", 1)[0]!.split("-").map((a) => parseInt(a, 16)), size = to! - from!;
		if (size !== 256 << 10 || !l.includes(" rw-p 00000000 00:00 0")) n[size > 256 << 10 ? "large" : "small"]++;
	}
	return n;
}
async function left(): Promise<Left> {
	const guest = guestLeft((await sh(LEFT)).stdout);
	for (let i = 0; i < 5; i++) {
		await all.gc();
		await sleep(100);
	}
	return { fds: readdirSync("/proc/self/fd").length, ...mappings(), procs: guest.procs, memMiB: Math.round(guest.freeKiB / 1024), guest };
}
/**
 * V8 frees memories when it likes, unless it is told (--expose-gc). After `programs`, if given, that each may have left
 * a page (which 1100 of are 4 MiB) or an object of the kernel's.
 */
function clean(after: string, a: Left, b: Left, programs?: number) {
	const most = grown(a.guest, b.guest), say = ({ guest: _, ...l }: Left) => JSON.stringify(l);
	const what = `${say(a)}, then ${say(b)}, ${most.n} more of ${most.name}`;
	const bad = (programs && most.n > programs / 4) || b.fds > a.fds + 5 || b.procs > a.procs + 2 || b.memMiB < a.memMiB - 4 || ((globalThis as { gc?: unknown }).gc && (b.large > a.large + 150 || b.small > a.small + 300));
	console.log(`     ${what}`);
	report(`nothing is left after ${after}`, bad ? what : undefined);
}

/** What the kernel sends the host is bounded: modules not compiled yet, and it takes more once they are freed, or do not go on. */
async function pendingCheck() {
	const chunk = 8 << 20, memory = { buffer: new ArrayBuffer(chunk) } as WebAssembly.Memory;
	const host = new ProgHost({ memory: () => memory, log: () => {}, enabled: true, supported: () => true, raise: () => {}, clockOffset: () => new Float64Array(1), cpus: 1, spawnWasi: () => { throw new Error("nothing is started here"); } });
	const { wasm_prog_compile: send, wasm_prog_free: free } = host.imports() as Record<string, (...a: unknown[]) => number>;
	let taken = 0;
	while (taken < 100 && !send!(1 + taken % 4, 0n, BigInt(chunk), 1)) taken++;
	const full = send!(5, 0n, BigInt(chunk), 1);
	for (let id = 1; id <= 5; id++) free!(id);
	const after = send!(6, 0n, BigInt(chunk), 1);
	assert.deepEqual([taken, full, after], [16, -12, 0]);
	free!(6);
	// Two that stop in the middle (their files may be a FUSE server's): after 5 s another has their room.
	for (let i = 0; i < 16; i++) assert.equal(send!(200 + i % 2, 0n, BigInt(chunk), 1), 0);
	assert.equal(send!(202, 0n, BigInt(chunk), 1), -12);
	await sleep(5100);
	assert.deepEqual([send!(202, 0n, BigInt(chunk), 1), send!(200, 0n, BigInt(chunk), 1), send!(201, 0n, BigInt(chunk), 1)], [0, -12, 0]);
	for (let id = 200; id <= 202; id++) free!(id);
	// All of a module, and freed before its turn, again and again.
	setFlagsFromString("--expose-gc");
	const gc = runInNewContext("gc") as () => void, before = process.memoryUsage().arrayBuffers;
	for (let id = 7; id < 107; id++) {
		assert.equal(send!(id, 0n, BigInt(chunk), 0), 0);
		free!(id);
	}
	gc();
	const held = process.memoryUsage().arrayBuffers - before;
	assert.ok(held <= 128 << 20, `${held >> 20} MiB of freed modules are held`);
}

/**
 * ProgServer's keep() has V8's import wrappers of all that the shim calls: of the same types, and by the same functions
 * (shimImports(): the parameters that a function declares count too).
 */
function keepCheck() {
	const functions = (bytes: Uint8Array<ArrayBuffer>) => WebAssembly.Module.imports(new WebAssembly.Module(bytes)).filter((i) => i.kind === "function").map((i) => `${i.module}.${i.name}`);
	const calls: string[] = [], note = (name: string) => () => void calls.push(name);
	const hop = shimImports({ hop: note("hop"), enter: note("enter"), leave: note("leave"), cpu: (t) => (calls.push("cpu"), t), cycles: () => calls.push("cycles") });
	assert.deepEqual(functions(keepBytes()), functions(shimBytes()));
	assert.deepEqual(Object.keys(hop).map((n) => `hop.${n}`).sort(), functions(shimBytes()).sort());
	(new WebAssembly.Instance(new WebAssembly.Module(keepBytes()), { hop }).exports.run as (n: number) => void)(2);
	assert.deepEqual(calls.sort(), [...Object.keys(hop), ...Object.keys(hop)].sort());
}

/** An idle worker ends by itself after a while, unless a program takes it. */
async function idleCheck() {
	const stats = { workers: 0, idle: 0 }, ended: number[] = [], exits: (() => void)[] = [];
	let n = 0;
	const pool = new WorkerPool(() => {
		const id = n++;
		let exit = () => {};
		return { post: () => {}, listen: (h) => void (exit = h.exit), terminate: () => (ended.push(id), exits.push(exit)) };
	}, 2, stats, 100);
	const a = pool.take(), b = pool.take();
	pool.release(a, true);
	pool.release(b, true);
	assert.equal(pool.take(), b);
	await sleep(200);
	exits[0]!();
	assert.deepEqual([ended, stats], [[0], { workers: 1, idle: 0 }]);
	pool.release(b, true);
	await sleep(200);
	// Told to end, but there yet: no program gets it.
	assert.deepEqual([ended, stats], [[0, 1], { workers: 1, idle: 0 }]);
	assert.notEqual(pool.take(), b);
	exits[1]!();
	assert.deepEqual(stats, { workers: 1, idle: 0 });
}

/** `max` programs run, and as many threads of ended ones that go on, which here do so for as long as the test wants. */
function threadsCheck() {
	const memory = { buffer: new ArrayBuffer(1 << 20) } as WebAssembly.Memory, exits: (() => void)[] = [];
	const module = new WebAssembly.Module(Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0]));
	const server = new ProgServer({
		memory: () => memory, log: () => {}, raise: () => {}, died: () => {}, clockOffset: () => new Float64Array(new SharedArrayBuffer(8)), cpus: 1, max: 2,
		compiled: () => ({ module }) as Compiled, spawn: () => ({ post: () => {}, listen: (h) => void exits.push(h.exit), terminate: () => {} }),
	});
	const { wasm_prog_start: start, wasm_prog_end: end } = server.imports() as Record<string, (...a: unknown[]) => number>;
	const run = (id: number) => start!(id, 65536n, 0n, 131072, 0n, 0n);
	assert.deepEqual([run(1), run(2), run(3)], [0, 0, -12]);
	end!(1);
	end!(2);
	assert.deepEqual([run(3), run(4)], [0, 0]);
	end!(3);
	end!(4);
	assert.deepEqual([server.running, server.workers, run(5)], [0, { workers: 4, idle: 0 }, -12]);
	exits[0]!();
	assert.deepEqual([run(5), run(6)], [0, -12]);
	server.close();
}

const HELLO = "argv[0]=/root/w/hello.wasm\nargv[1]=again\nKW_GREETING=(unset)\ngetcwd=/\n";

async function checks() {
	try {
		await pendingCheck();
		report("at most 128 MiB of modules wait for their compilation");
	} catch (e) {
		report("at most 128 MiB of modules wait for their compilation", e);
	}
	try {
		await idleCheck();
		report("idle workers end after a while");
	} catch (e) {
		report("idle workers end after a while", e);
	}
	try {
		threadsCheck();
		report("threads that do not end count, up to twice as many as may run");
	} catch (e) {
		report("threads that do not end count, up to twice as many as may run", e);
	}
	report("the calls, the clocks and the window do not overlap in the channel (kwprog.c has the kernel's side)", !(CALL + CALLS_MAX * CALL_BYTES <= CLOCK && CLOCK + CLOCK_BYTES <= WINDOW));
	try {
		keepCheck();
		report("the host keeps V8's wrappers of all that the shim calls");
	} catch (e) {
		report("the host keeps V8's wrappers of all that the shim calls", e);
	}
	await check("argv, env, exit status", "KW_GREETING=hola S hello.wasm one 'two words'",
		{ stdout: "argv[0]=/root/w/hello.wasm\nargv[1]=one\nargv[2]=two words\nKW_GREETING=hola\ngetcwd=/\n", code: 43 });
	await fresh();
	try {
		const { received, running, workers, idle } = stats();
		assert.deepEqual({ received, running, workers, idle }, { received: 1, running: 0, workers: 1, idle: 1 });
		report("it ran in a worker, which is kept");
	} catch (e) {
		report("it ran in a worker, which is kept", e);
	}
	await check("arguments larger than the default window", "a=$(head -c 100000 /dev/zero | tr '\\0' a); b=$(head -c 100000 /dev/zero | tr '\\0' b); (X=$a S hello.wasm $b) | wc -c",
		{ stdout: /^1000\d\d\n$/ });
	await check("a file", "(S cat.wasm /etc/alpine-release) | cmp - /etc/alpine-release", {});
	await check("a missing file", "S cat.wasm /nope", { stderr: /nope: No such file or directory/, code: 1 });
	await check("stdin from the host", "S cat.wasm", { stdout: "from the host\n" }, "from the host\n");
	await check("many small writes", "(S calls.wasm write 1000) | wc -c", { stdout: "1000\n" });
	await check("pread() and stat() again and again", "(S calls.wasm pread 5000 /etc/hostname) && (S calls.wasm stat 5000 /etc/hostname) && S calls.wasm reread 5000 /etc/hostname", {});
	await check("stat() of a missing file", "S calls.wasm stat 1 /nope", { code: 1 });
	await check("reads and writes larger than the window",
		"head -c 3000000 /dev/urandom > /tmp/big; (S calls.wasm copy 4000000) < /tmp/big | cmp - /tmp/big && (S calls.wasm copy 4000000) < /tmp/big > /tmp/big2 && cmp /tmp/big /tmp/big2", {});
	await check("64 KiB reads and writes of a file", "S calls.wasm rate 65536 /tmp/rate", { stdout: /^\d+ MB\/s reading, \d+ MB\/s writing\n$/ });
	await check("a nonblocking stdin", "mkfifo /tmp/n; exec 5<> /tmp/n; S calls.wasm nbread < /tmp/n", { stdout: "EAGAIN\n" });
	await check("every call with a descriptor, on closed ones", "mkdir -p /tmp/w; S calls.wasm own", { stdout: "own ok\n" });
	await check("writes from a memory that grew", "(S prog.wasm grow) | tr -d g | wc -c; (S prog.wasm grow) | wc -c", { stdout: "0\n8388608\n" });
	await check("a pipeline of two programs", "(S cat.wasm /etc/os-release) | (S cat.wasm) | cmp - /etc/os-release", {});
	await check("a read() of an empty pipe lets another process run",
		"mkfifo /tmp/f; (S cat.wasm) < /tmp/f > /tmp/out & p=$!; exec 5> /tmp/f; waits $p; n=0; while [ $n -lt 100000 ]; do n=$((n+1)); done; " +
		"echo counted, out has $(wc -c < /tmp/out); echo data >&5; exec 5>&-; wait $p; echo $?; cat /tmp/out", { stdout: "counted, out has 0\n0\ndata\n" });
	await check("20 programs at once", "for i in $(seq 20); do (S cat.wasm /etc/hostname) > /tmp/o$i & done; wait; for i in $(seq 20); do cmp /tmp/o$i /etc/hostname || exit 1; done", {});
	await check("50 programs one after another", "for i in $(seq 50); do (S hello.wasm again) > /tmp/h; [ $? = 42 ] || exit 1; done; cat /tmp/h", { stdout: HELLO });
	await check("not a module: an error, without another way", "S bad.wasm", { stderr: /bad\.wasm/, code: 126 });
	await fresh();
	others = threads.size - stats().workers;
	await workersLeft("those");
	await signals();
	await terminal();
	await tracing();
	await x86();
	await ends();
	if (!browser) await deaths(); // nobody here can end a thread there
	await unfit();
	await busy();
	await many();
	await snapshots();
	await names();
	await clocks();
	await carrier();
	await off();
	await sh("rm -f /tmp/p; mkfifo /tmp/p; exec 5<> /tmp/p; (S cat.wasm) < /tmp/p > /dev/null 2>&1 & a=$!; (S loop.wasm 1000000000000) > /dev/null 2>&1 & b=$!; (S calls.wasm write 1000000000) > /dev/null 2>&1 & started $a $b $!");
	const t = performance.now();
	const { reason } = await vm.stop();
	report("the kernel stops", performance.now() - t < 10000 && reason !== "panic" ? undefined : `${reason} after ${performance.now() - t} ms`);
	await settles("... and with it the threads of the programs that ran", () => threads.size === 0 && named("unkernel-wasi") === 0, () => [stats(), threads.size, named("unkernel-wasi")]);
	await limited();
}

/** A program that waits in read(), and writes to /tmp/o, or computes without a call; its pid in $p. */
const WAITS = "rm -f /tmp/p; mkfifo /tmp/p; exec 5<> /tmp/p; S cat.wasm < /tmp/p > /tmp/o & p=$!; waits $p;";
const COMPUTES = "S loop.wasm 1000000000000 & p=$!; started $p;";
/** Its status, and that it was gone at once: within half a second, or on a loaded host 20 times what an aarch64 process takes. */
const ENDED = "up() { read u x < /proc/uptime; echo $((${u%.*} * 100 + 1${u#*.} - 100)); }; a=$(up); wait $p; s=$?; b=$(($(up) - a)); echo $s; [ $b -lt 50 ] || { sleep 1000 & q=$!; a=$(up); kill -9 $q; wait $q; a=$(($(up) - a)); [ $b -lt $((20 * a)) ] || echo late: $b, not $a; }; [ ! -e /proc/$p ] || echo still there";

async function signals() {
	for (const [what, start] of [["waits in read()", WAITS], ["computes", COMPUTES]] as const) {
		for (const [sig, code] of [["KILL", 137], ["TERM", 143], ["HUP", 129], ["USR1", 138], ["ALRM", 142], ["SEGV", 139]] as const)
			await check(`SIG${sig} while it ${what}`, `${start} kill -${sig} $p; ${ENDED}`, { stdout: `${code}\n` });
		await workersLeft(`the signals while it ${what}`);
	}
	await check("SIGKILL of one that catches every exception",
		"rm -f /tmp/p; mkfifo /tmp/p; exec 5<> /tmp/p; (S catch.wasm) < /tmp/p > /tmp/out & p=$!; started $p; echo x >&5; sleep 0.1; kill -9 $p; " + ENDED + "; cat /tmp/out", { stdout: "137\n" });
	await check("SIGPIPE: its default action", "{ (S cat.wasm /dev/zero); echo $? >&2; } | head -c 10 | wc -c", { stdout: "10\n", stderr: /^(Broken pipe\n)?141\n$/ });
	await check("... ignored by the caller: EPIPE", "trap '' PIPE; { (S cat.wasm /dev/zero); echo $? >&2; } | true", { stderr: /cat.wasm: .*Broken pipe\n1\n$/ });
	await check("signals that are ignored change nothing", `trap '' USR1; ${WAITS} for i in 1 2 3; do kill -CHLD $p; kill -WINCH $p; kill -USR1 $p; done; echo data >&5; got /tmp/o; kill $p; wait $p; echo $?`, { stdout: "data\n143\n" });
	await check("... and nothing of what one computes", "trap '' USR1; (S loop.wasm 1000000000) > /tmp/want; (S loop.wasm 1000000000) > /tmp/got & p=$!; started $p; for i in 1 2 3 4 5 6 7 8 9 10; do kill -CHLD $p; kill -WINCH $p; kill -USR1 $p; done; " +
		"cut -d' ' -f1 /proc/$p/syscall; wait $p; echo $?; cmp /tmp/want /tmp/got", { stdout: "-1\n0\n" });
	await check("SIGSTOP and SIGCONT while it waits in read()", `${WAITS} kill -STOP $p; stopped $p; echo data >&5; sleep 0.2; cat /tmp/o; echo stopped; kill -CONT $p; got /tmp/o; kill $p; wait $p; echo $?`,
		{ stdout: "stopped\ndata\n143\n" });
	await check("SIGKILL of a stopped one", `${WAITS} kill -STOP $p; stopped $p; kill -KILL $p; ${ENDED}; ${COMPUTES} kill -STOP $p; stopped $p; kill -KILL $p; ${ENDED}`, { stdout: "137\n137\n" });
	for (let tries = 1; ; tries++) try {
		// Stopped before it is done, for longer than it needs: then it only has to be told that its last write() worked.
		// Three times on a host that gave it less time then; one that does not go on never succeeds.
		const { stdout, stderr } = await sh("up() { read u x < /proc/uptime; echo $((${u%.*} * 100 + 1${u#*.} - 100)); }; a=$(up); (S loop.wasm 1000000000) > /tmp/want; b=$(up); (S loop.wasm 1000000000) > /tmp/got & p=$!; started $p; kill -STOP $p; " +
			"n=$((b-a)); while [ $(up) -lt $((b+2*n+20)) ]; do sleep 0.05; done; grep -o 'T (stopped)' /proc/$p/status; wc -c < /tmp/got; c=$(up); kill -CONT $p; wait $p; echo $?; cmp /tmp/want /tmp/got; echo $n $(($(up)-c))");
		const m = /^T \(stopped\)\n0\n0\n(\d+) (\d+)\n$/.exec(stdout);
		assert.ok(m, stdout + stderr);
		console.log(`     ${Number(m[1]) * 10} ms of computing; stopped meanwhile, ${Number(m[2]) * 10} ms after SIGCONT`);
		assert.ok(Number(m[2]) <= Number(m[1]) / 2, "it did not go on computing");
		report("SIGSTOP while it computes: that goes on, its next call waits for SIGCONT");
		break;
	} catch (e) {
		if (tries < 3) continue;
		report("SIGSTOP while it computes: that goes on, its next call waits for SIGCONT", e);
		break;
	}

	// Calls that a stop interrupts: they start over, ppoll() with what was left of its timeout then, as for arm64 code.
	for (const [name, stopped, during] of [
		["one stop", 400, "sleep 0.3; kill -STOP $p; sleep 0.4; kill -CONT $p;"],
		["a stop beyond its time", 1500, "sleep 0.3; kill -STOP $p; sleep 1.5; kill -CONT $p;"],
		["40 stops", 400, "for i in $(seq 40); do kill -STOP $p; sleep 0.01; kill -CONT $p; sleep 0.01; done;"],
		["10 tracers", 0, "for i in $(seq 10); do $W/tracer attach $p > /dev/null; sleep 0.02; done;"]] as const)
		try {
			const r = await sh(`(S clock.wasm abs 1000) > /tmp/took & p=$!; started $p; ${during} wait $p; echo $?; cat /tmp/took`);
			const m = /^0\nrealtime ok (\d+)\nmonotonic ok (\d+)\n$/.exec(r.stdout);
			assert.ok(m, r.stdout + r.stderr);
			const took = m.slice(1).map(Number), want = [1000 + stopped, 1000];
			console.log(`     1 s in ppoll(), ${name}: ${took[0]} ms, and the next one ${took[1]}`);
			assert.ok(took.every((ms, i) => ms >= 990 && Math.abs(ms - want[i]!) < 400), `${took}, not ${want}`);
			report(`ppoll() with a timeout and ${name}`);
		} catch (e) {
			report(`ppoll() with a timeout and ${name}`, e);
		}
	await check("read() of a pipe, stopped 100 times: all of the data, once",
		"rm -f /tmp/p; mkfifo /tmp/p; seq 200 > /tmp/want; (S cat.wasm) < /tmp/p > /tmp/got & p=$!; exec 6> /tmp/p; started $p; for i in $(seq 200); do echo $i >&6; case $i in *[05]|*[27]) kill -STOP $p; sleep 0.002; kill -CONT $p;; esac; done; exec 6>&-; wait $p; echo $?; cmp /tmp/want /tmp/got", { stdout: "0\n" });
	await check("a program that calls without a pause, stopped and traced all the while",
		"(S calls.wasm write 200000) > /tmp/got & p=$!; started $p; n=0; while kill -STOP $p 2> /dev/null; do kill -CONT $p; n=$((n+1)); [ $((n%10)) != 0 ] || $W/tracer attach $p > /dev/null 2>&1; [ $n -lt 300 ] || break; done; wait $p; echo $?; wc -c < /tmp/got; [ $n -gt 10 ] || echo only $n", { stdout: "0\n200000\n" });
	await check("a write() to a full pipe, stopped", "rm -f /tmp/p; mkfifo /tmp/p; exec 5<> /tmp/p; (S calls.wasm copy 300000) < /dev/zero > /tmp/p & p=$!; waits $p; for i in 1 2 3 4 5; do kill -STOP $p; sleep 0.01; kill -CONT $p; sleep 0.01; done; head -c 1000000 <&5 | tr -d '\\0' | wc -c; kill -9 $p; wait $p; echo $?", { stdout: "0\n137\n" });
	await workersLeft("the stops");
}

/** A terminal, and a shell's job control on it. */
async function terminal() {
	const pty: Pty = await vm.spawn("sh", ["-i"], { user: "root", cwd: "/tmp", env: { KWWASI_RUN: "direct-only" } });
	const screen = { text: "" };
	void (async () => {
		const d = new TextDecoder();
		for await (const b of pty.output) screen.text += d.decode(b, { stream: true });
	})().catch(() => {});
	const type = async (name: string, keys: string, want: RegExp) => {
		const at = screen.text.length;
		await pty.write(keys);
		for (let i = 0; i < 200 && !want.test(screen.text.slice(at)); i++) await sleep(50);
		report(name, want.test(screen.text.slice(at)) ? undefined : `${JSON.stringify(screen.text.slice(at))} is not ${want}`);
	};
	const runs = (name: string) => sh(`until pidof ${name} > /dev/null; do sleep 0.01; done; started $(pidof ${name}); sleep 0.1`);
	await type("a terminal: line by line, echoed", "/root/w/kwwasi /root/w/cat.wasm cat.wasm\n", /cat\.wasm cat\.wasm\r\n/);
	await type("... input", "line\n", /line\r\nline\r\n/);
	await type("... Ctrl-Z in its read()", "\x1a", /Stopped/);
	await type("... fg", "fg\n", /fg\r\n[^\n]*cat\.wasm\r\n/);
	await sleep(200);
	await type("... the read() goes on", "again\n", /again\r\nagain\r\n/);
	await type("... Ctrl-C ends it", "\x03", /\^C/);
	await type("... its status", "echo status=$?\n", /status=130\r\n/);
	await type("one that computes", "/root/w/kwwasi /root/w/loop.wasm loop.wasm 1000000000000\n", /000\r\n/);
	await runs("kwwasi");
	await type("... Ctrl-Z", "\x1a", /Stopped/);
	await type("... bg", "bg\n", /loop\.wasm/);
	await type("... fg, Ctrl-C", "fg\n", /fg\r\n[^\n]*loop\.wasm/);
	await sleep(200);
	await type("... ends it", "\x03", /\^C/);
	await type("... its status", "echo status=$?\n", /status=130\r\n/);
	await type("one that reads the terminal in the background is stopped (SIGTTIN)", "/root/w/kwwasi /root/w/cat.wasm cat.wasm &\n", /&\r\n[^\n]*# /);
	await runs("kwwasi");
	await type("... as jobs tells", "\njobs\n", /Stopped \(tty input\)/);
	await type("... and reads it in the foreground", "fg\n", /fg\r\n[^\n]*cat\.wasm\r\n/);
	await sleep(200);
	await type("... what is typed then", "abc\n", /abc\r\nabc\r\n/);
	await type("... to its end", "\x04", /# /);
	await type("... with status 0", "echo eof=$?\n", /eof=0\r\n/);
	await pty.close();
	await workersLeft("the terminal");
}

/** x86-64 and i386 processes, whose system calls and registers are others: they cannot be a program, and can execute one. */
async function x86() {
	for (const [bin, what] of [["x64", "an x86-64 process"], ["i386", "an i386 process"]]) {
		await check(`${what} is refused by /dev/kwprog`, `$W/${bin} ioctl $W/hello.wasm`, { stdout: "LOAD: Not supported\nRUN: Not supported\n" });
		await check("... and becomes a program through execve(), which does its calls as arm64's", `KWWASI_RUN=direct-only $W/${bin} exec $W/kwwasi $W/hello.wasm hello.wasm again`, { stdout: HELLO, code: 42 });
		await check("... its seccomp filter sees them as such", `KWWASI_RUN=direct-only $W/${bin} filter $W/kwwasi $W/calls.wasm calls.wasm write 1`, { stdout: "", code: 1 });
	}
	await workersLeft("those of x86 processes");
}

async function tracing() {
	await check("ptrace from the start: its system calls", "KWWASI_RUN=direct-only $W/tracer run $W/kwwasi $W/cat.wasm cat.wasm /etc/hostname | tail -4", { stdout: /^openat\(\/etc\/hostname\)\n\S+\nexit_group\(0\)\nexit 0\n$/ });
	await check("... of a trap", "KWWASI_RUN=direct-only $W/tracer run $W/kwwasi $W/prog.wasm prog.wasm trap | tail -2", { stdout: "exit_group(134)\nexit 134\n" });
	await check("attached while it waits in read(): it goes on after", `${WAITS} $W/tracer attach $p; echo data >&5; got /tmp/o; kill $p; wait $p; echo $?`, { stdout: "attached: stopped\nin system call 63\ndetached\ndata\n143\n" });
	await check("attached while it computes: it goes on after", "(S loop.wasm 300000000) > /tmp/want; (S loop.wasm 300000000) > /tmp/got & p=$!; started $p; $W/tracer attach $p | head -1; wait $p; echo $?; cmp /tmp/want /tmp/got", { stdout: "attached: stopped\n0\n" });
	// execve, rt_sigreturn, rt_sigaction, munmap: only that process may end. 1000: no such call.
	for (const nr of [221, 139, 134, 215, 1000])
		await check(`a tracer makes one of its calls number ${nr}`, `${WAITS} $W/tracer inject $p ${nr} | tail -1; echo x >&5; sleep 0.2; kill -9 $p 2> /dev/null; wait $p; (S hello.wasm) | head -1`, { stdout: /argv\[0\]=\/root\/w\/hello\.wasm\n$/ });
	for (const [exec, what] of [["exec", "a file"], ["exec86", "an x86-64 file"]])
		await check(`a tracer makes its read() an execve() of ${what} with the same entry: it ends`, `${WAITS} $W/tracer ${exec} $p | tail -1; sleep 0.2; echo x >&5; wait $p; echo $?; rm /tmp/entry`, { stdout: "detached\n137\n" });
	await workersLeft("the tracers");
}

async function ends() {
	await check("every exit status", "for i in $(seq 0 255); do (S calls.wasm exit $i); s=$?; [ $s = $i ] || echo $i: $s; done", { stdout: "" });
	await check("... and what is none, as through kwwasi", "for i in 256 259 65537 -1 -2147483648; do (S calls.wasm exit $i); a=$?; KWWASI_RUN=vsock $W/kwwasi $W/calls.wasm calls.wasm exit $i; [ $a = $? ] || echo $i: $a; done", { stdout: "" });
	await check("a return from _start: 0", "S calls.wasm write 0", {});
	for (const [how, words] of [["trap", TRAP.unreachable], ["oob", TRAP.bounds], ["div", TRAP.division],
		...["deep", "deep stat /etc/hostname", "deep write > /tmp/out"].map((how) => [how, TRAP.stack])] as [string, string][])
		await check(`a trap: ${how}`, `S prog.wasm ${how}`, { code: 134, stderr: new RegExp(`^kwwasi: /root/w/prog.wasm: ${words}\n$`) });
	await check("a trap whose message nobody reads: SIGPIPE", "rm -f /tmp/p /tmp/s; mkfifo /tmp/p; { (S prog.wasm trap) 2>&1; echo $? > /tmp/s; } | true; cat /tmp/s", { stdout: "141\n" });
	// Where the stack ends is not at the same depth every time (the worker's code is compiled meanwhile): a trap there, never a program that hangs.
	await check("an exit from any depth of the stack",
		"lo=0; hi=1000000; while [ $((hi-lo)) -gt 1 ]; do m=$(((lo+hi)/2)); (S prog.wasm deep exit $m) 2>/dev/null; case $? in 7) lo=$m;; 134) hi=$m;; *) echo bad;; esac; done; " +
		"n=$((lo-60)); while [ $n -lt $((lo+20)) ]; do (S prog.wasm deep exit $n); case $? in 7|134) ;; *) echo bad $n;; esac; n=$((n+1)); done 2> /dev/null; [ $lo -gt 100 ] || echo $lo; echo ok", { stdout: "ok\n" });
	await workersLeft("the ends");
}

/** Threads that end by themselves: here because the test ends them. */
async function deaths() {
	const programs = () => [...threads].filter((w) => w.threadName === "unkernel-wasi");
	const dies = async (name: string, cmd: string, want: { stdout: string; stderr: RegExp }, kill = (w: Thread) => void w.terminate()) => {
		await sh("rm -f /tmp/on");
		const r = sh(`${cmd} & p=$!; started $p; sleep 0.1; echo > /tmp/on; ${ENDED}`);
		await sh("until [ -e /tmp/on ]; do sleep 0.01; done");
		programs().forEach(kill);
		try {
			const { stdout, stderr } = await r;
			assert.equal(stdout, want.stdout, stderr);
			assert.match(stderr, want.stderr);
			report(name);
		} catch (e) {
			report(name, e);
		}
	};
	const gone = { stdout: "134\n", stderr: /^kwwasi: \/root\/w\/\w+\.wasm: its worker ended\n$/ };
	await dies("the thread of a program that computes dies", "S loop.wasm 1000000000000", gone);
	await dies("... of one in read()", "rm -f /tmp/p; mkfifo /tmp/p; exec 5<> /tmp/p; S cat.wasm < /tmp/p", gone);
	await dies("... of one in ppoll()", "(S clock.wasm abs 100000)", gone);
	await dies("... of one in write()", "rm -f /tmp/p; mkfifo /tmp/p; exec 5<> /tmp/p; (S cat.wasm /dev/zero) > /tmp/p", gone);
	await workersLeft("the dead threads");
	await check("a program runs then", "S hello.wasm again | head -1", { stdout: "argv[0]=/root/w/hello.wasm\n" });
	{
		// One that throws: a message it does not know what to do with, while it is idle. The next program may get it all the same.
		for (const w of programs()) await w.postMessage({ t: "start-direct" });
		await check("... and after an idle thread threw", "KWWASI_RUN=direct $W/kwwasi $W/hello.wasm hello.wasm again | head -1", { stdout: "argv[0]=/root/w/hello.wasm\n" });
	}
	{
		// At any moment, in a program that calls without a pause.
		let bad = "";
		for (let i = 0; i < 40; i++) {
			const r = sh("(S calls.wasm write 100000000) > /dev/null");
			await sleep(20 + Math.random() * 20);
			for (const t = performance.now(); !programs().length && performance.now() - t < 5000;) await sleep(1);
			let done = false;
			void r.then(() => (done = true));
			while (!done) { // again where it was not this program's yet
				programs().forEach((w) => void w.terminate());
				await sleep(50);
			}
			const { exitCode, stderr } = await r;
			// Before it began: the device's error, as nothing was done yet.
			if (!(exitCode === 134 && /its worker ended\n$/.test(stderr)) && !(exitCode === 126 && /I\/O error\n$/.test(stderr))) bad += `${exitCode} ${stderr}`;
		}
		report("40 threads that die at any moment", bad || undefined);
	}
	await workersLeft("those");
}

async function unfit() {
	const before = all.started, wasi0 = wasi.stats.started;
	await check("a program that cannot be instantiated: kwwasi's worker runs it", "for i in $(seq 20); do KWWASI_RUN=direct $W/kwwasi $W/mistyped.wasm mistyped.wasm < /dev/null || echo $?; done", { stdout: "ready\n".repeat(20) });
	report("... 20 of them, one after another, in two threads", wasi.stats.started - wasi0 === 20 && (browser || all.started - before <= 2) ? undefined : `${wasi.stats.started - wasi0} programs, ${all.started - before} threads`);
	await check("... and with direct-only: an error", "S mistyped.wasm < /dev/null", { stdout: "", stderr: /^kwwasi: \/root\/w\/mistyped\.wasm: Exec format error\n$/, code: 126 });
	const reasons = () => hostLog.filter((m) => /cannot instantiate the program: .*sched_yield/.test(m)).length;
	await settles("... the host's log says why", () => reasons() === 21, reasons);
	await check("killed while it still starts", "S start.wasm & p=$!; sleep 0.3; kill -STOP $p; sleep 0.05; kill -CONT $p; sleep 0.05; kill -9 $p; " + ENDED, { stdout: "137\n" });
	await check("a program that imports what else its worker has, the kernel's memory for one: refused", `for i in $(seq 0 ${OTHERS.length - 1}); do (S other$i.wasm) 2>&1; echo $?; done`,
		{ stdout: OTHERS.map((_, i) => `kwwasi: /root/w/other${i}.wasm: Exec format error\n126\n`).join("") });
	await check("a memory that it imports is its own", "S own.wasm", { code: 100 });
	const wasi1 = wasi.stats.started;
	const crowd = check("70 at a time: kwwasi's workers take those beyond 64", "rm -f /tmp/p /tmp/on; mkfifo /tmp/p; exec 5<> /tmp/p; w=; for i in $(seq 70); do KWWASI_RUN=direct $W/kwwasi $W/calls.wasm calls.wasm copy 1 < /tmp/p > /tmp/o.$i & w=\"$w $!\"; done; " +
		"until [ -e /tmp/on ]; do sleep 0.05; done; head -c 7000 /dev/zero | tr '\\0' x >&5; n=0; until [ $(cat /tmp/o.* | wc -c) = 7000 ] || [ $n = 100 ]; do n=$((n+1)); sleep 0.1; done; cat /tmp/o.* | wc -c; kill -9 $w; wait; rm /tmp/o.*", { stdout: "7000\n" });
	// All of them are there before the first one ends.
	for (const t = performance.now(); stats().running + wasi.stats.running < 70 && performance.now() - t < 40000;) await sleep(20);
	await sh("echo > /tmp/on");
	await crowd;
	report("... 6 of them", wasi.stats.started - wasi1 === 6 ? undefined : `${wasi.stats.started - wasi1}`);
	await settles("kwwasi's programs are gone too", () => wasi.stats.running === 0 && wasi.stats.workers === wasi.stats.idle, () => wasi.stats);
	wasi.close(); // its idle threads
	await workersLeft("the ones that could not start");
	wasi = serveWasiPrograms(vm.vsock!);
}

/** The program's own time for a call, in us; the rest of the guest does not hold it up. */
async function busy() {
	const per = async (beside: string) => {
		const r = await sh(`${beside && `${beside} & h=$!; sleep 0.2;`} for i in 1 2 3; do (S prog.wasm bench write 3000) 2>&1 > /dev/null; done; ${beside && "kill -9 $h; wait $h;"} true`);
		const best = Math.min(...[...r.stdout.matchAll(/^(\d+) ns$/gm)].map((m) => Number(m[1]) / 1000));
		assert.ok(best < Infinity, r.stdout + r.stderr);
		return best;
	};
	try {
		const alone = await per("");
		console.log(`     a write(): ${alone.toFixed(1)} us alone (load ${loadavg()[0]!.toFixed(0)})`);
		for (const [name, beside] of [["aarch64 code that computes", "$W/latency hog"], ["three of them", "sh -c '$0/latency hog & $0/latency hog & exec $0/latency hog' $W"], ["a shell's loop", "sh -c 'while :; do :; done'"], ["large copies in the kernel", "dd if=/dev/zero of=/dev/null bs=4M"]] as const) {
			const us = await per(beside);
			console.log(`     ... ${us.toFixed(1)} us beside ${name}`);
			// A slice of the other's, on a loaded host too; without the bell the 20 ms until the kernel yields to its host.
			report(`a call beside ${name}`, us < 5000 ? undefined : `${us} us, ${alone} alone`);
			await sh("killall -9 latency");
		}
	} catch (e) {
		report("a call beside a process that computes", e);
	}
	// And the other way around: other processes, and what the host types, beside a program that computes.
	const wakes = async (hog: string) => {
		const r = await sh(`${hog && `${hog} > /dev/null 2>&1 & p=$!; started $p;`} $W/latency 500 1000; ${hog && "kill -9 $p; wait $p;"} true`), m = /^(\d+) (\d+) (\d+)\n$/.exec(r.stdout);
		assert.ok(m, r.stdout + r.stderr);
		return m.slice(1).map(Number);
	};
	const answers = async () => {
		const took: number[] = [];
		for (let i = 0; i < 20; i++) {
			const t = performance.now(), r = await sh("cat", `line ${i}\n`);
			assert.equal(r.stdout, `line ${i}\n`);
			took.push(performance.now() - t);
		}
		return took.sort((a, b) => a - b)[10]!;
	};
	try {
		const alone = await wakes(""), own = await wakes("S loop.wasm 1000000000000");
		console.log(`     a 1 ms sleep ends late by ${own} us (median, p99, max) beside a program that computes, ${alone} us alone`);
		report("a process wakes in time beside a program that computes", own[1]! <= Math.max(alone[1]! * 2, 10000) ? undefined : `${own}`);
		const before = await answers(), hog = sh("S loop.wasm 1000000000000");
		await sh("until pidof kwwasi > /dev/null; do sleep 0.01; done; started $(pidof kwwasi)");
		const ms = await answers();
		await sh("killall -9 kwwasi");
		await hog;
		report("... and a command answers its input", ms < Math.max(200, 10 * before) ? undefined : `${ms} ms, ${before} alone`);
	} catch (e) {
		report("other processes beside a program that computes", e);
	}
}

/** What a path means, with the shim's guess at it (prog-shim.wat): as over the connection, where kwwasi looks each time. */
async function names() {
	const clean = "rm -rf /pq* /tmp/n; mkdir -p /tmp/n/c /tmp/n/out";
	for (const mode of ["", "auto", "root", "cwd", "off"]) for (const seed of [1, 2]) {
		// The same calls from the same start, twice; what they say, and what is there at the end.
		const run = (how: string, out: string) => `${clean}; (cd /tmp/n/c && KWWASI_RUN=${how} KWWASI_CWD=${mode} exec $W/kwwasi $W/paths.wasm paths.wasm 3000 ${seed}) > /tmp/${out} 2>&1; echo $? >> /tmp/${out}; ` +
			`(cd / && find pq* /tmp/n -exec stat -c '%N %F %s %h' {} + 2>&1 | sort) >> /tmp/${out}`;
		await check(`3000 calls whose paths are the cwd's, the root's, both's or nobody's in turn, KWWASI_CWD=${mode}, seed ${seed}: as over the connection`,
			`${run("direct-only", "nd")}; ${run("vsock", "nv")}; ${clean}; grep -c ': 0 ' /tmp/nd; cmp /tmp/nd /tmp/nv || { diff /tmp/nv /tmp/nd | head -20; false; }`, { stdout: /^\d{3,}\n$/ });
	}
}

/** The clocks that the shim reads by itself are the guest's: also once that sets them, adjusts them, or gives a process others. */
async function clocks() {
	const reads = "(S clock.wasm pipe 100)", none = /^min \d+ us, median \d+ us, 0 negative of 100\n$/;
	await check("clocks: a program's monotonic clock is not ahead of the guest's", `${reads} | $W/clock.a64 recv`, { stdout: none });
	await check("clocks: date -s shows in a program that makes no call meanwhile",
		"(S clock.wasm watch 1500) > /tmp/cw & p=$!; started $p; sleep 0.3; n=$(date +%s); date -s @$((n + 1000)) > /dev/null; sleep 0.3; date -s @$(($(date +%s) - 1000)) > /dev/null; wait $p; cat /tmp/cw", { stdout: "steps 1000 -1000\n" });
	// 5 % slower: the offsets are none, so each reading is a call.
	await check("clocks: ... and one that is slewed", `$W/clock.a64 tick 9500 && ${reads} | $W/clock.a64 recv; $W/clock.a64 tick 10000`, { stdout: none });
	await check("clocks: ... and once it is not", `${reads} | $W/clock.a64 recv`, { stdout: none });
	const both = "$W/clock.a64 now; KWWASI_RUN=direct-only $W/kwwasi $W/clock.wasm clock.wasm now; $W/clock.a64 now";
	await check("clocks: a time namespace's", `export W; $W/clock.a64 ahead 100000 /bin/sh -c '${both}' | awk 'NR % 2 == 0 { s = substr($1, 1, length($1) - 9) + 0; if (s < 100000 || s < last) bad = 1; last = s } END { print NR, bad + 0 }'`, { stdout: "6 0\n" });
}

/** kwprog.c, which does little more than the device needs; and a program run by its name. */
async function carrier() {
	await check("the small carrier: argv, env, exit status", "KW_GREETING=hola $W/kwprog $W/hello.wasm one 'two words'",
		{ stdout: "argv[0]=/root/w/hello.wasm\nargv[1]=one\nargv[2]=two words\nKW_GREETING=hola\ngetcwd=/\n", code: 43 });
	await check("... what is not a module", "$W/kwprog $W/bad.wasm", { stderr: /Exec format error/, code: 126 });
	await check("... for any user", "cp $W/kwprog $W/hello.wasm /tmp/; chmod 755 /tmp/kwprog /tmp/hello.wasm; su nobody -s /bin/sh -c '/tmp/kwprog /tmp/hello.wasm again'", { stdout: HELLO.replace("root/w", "tmp"), code: 42 });
	wasi.close();
	await check("a program run by its name, with no server for kwwasi", "$W/hello.wasm again", { stdout: HELLO, code: 42 });
	await workersLeft("those");
}

/** A host with wasmPrograms: false. */
async function off() {
	const first = vm, snap = await vm.snapshot();
	vm = await boot(snap, false);
	try {
		await check("a snapshot of a guest with the device where programs are off: none runs so", "$W/kwprog $W/hello.wasm", { stderr: /kwprog: .*hello\.wasm: /, code: 126 });
		const server = serveWasiPrograms(vm.vsock!);
		await check("... and one run by its name takes kwwasi's connection", "$W/hello.wasm again", { stdout: HELLO, code: 42 });
		report("... to the server", server.stats.started === 1 ? undefined : JSON.stringify(server.stats));
		await vm.stop();
		vm = await boot(undefined, false);
		await check("no device with wasmPrograms: false", "/mnt/kw/kwprog /mnt/kw/hello.wasm", { stderr: /\/dev\/kwprog: No such file or directory/, code: 126 });
	} finally {
		await vm.stop();
		vm = first;
	}
}

/** wasmPrograms: { max }, on a machine of its own. */
async function limited() {
	for (const max of [0, -1, 1.5, NaN, "2" as unknown as number])
		report(`max: ${typeof max} ${max} is an error`, await boot(undefined, { max }).then((k) => k.stop().then(() => "it booted"), (e: Error) => /wasmPrograms: max is/.test(e.message) ? undefined : e));
	for (const spinUs of [-1, 0.5, 1001, NaN])
		report(`spinUs: ${spinUs} is an error`, await boot(undefined, { spinUs }).then((k) => k.stop().then(() => "it booted"), (e: Error) => /wasmPrograms: spinUs is/.test(e.message) ? undefined : e));
	vm = await boot(undefined, { spinUs: spin.spinUs || 20, max: 2 });
	wasi = serveWasiPrograms(vm.vsock!);
	await sh("cp -r /mnt/kw /root/w");
	{
		// Both of its threads look for the other's next step then.
		const r = await sh("up() { read u x < /proc/uptime; echo $((${u%.*} * 100 + 1${u#*.} - 100)); }; a=$(up); (S clock.wasm calls 500) < /dev/null; echo $((($(up) - a) * 10))"), [cpu, passed] = r.stdout.split("\n").map(Number);
		console.log(`     ${cpu} ms of CPU time in ${passed} ms of small calls with spinUs`);
		report("a program's CPU time is not more than the time that passed, with spinUs", passed! >= 500 && cpu! > 0 && cpu! <= passed! + 10 ? undefined : r.stdout + r.stderr);
	}
	await sh("mkfifo /tmp/p; for i in 1 2; do (S cat.wasm <> /tmp/p) > /dev/null 2>&1 & done; started $!; echo $! > /tmp/pid");
	await settles("max: 2: two run", () => stats().running === 2, stats);
	await check("... a third is an error", "S hello.wasm", { stdout: "", stderr: /./, code: 126 });
	await check("... or takes kwwasi's connection", "$W/hello.wasm again", { stdout: HELLO, code: 42 });
	report("... to the server", wasi.stats.started === 1 && stats().running === 2 ? undefined : JSON.stringify([wasi.stats, stats()]));
	await sh("kill -9 $(cat /tmp/pid)");
	await settles("... one ends", () => stats().running === 1, stats);
	await check("... and there is room", "S hello.wasm again", { stdout: HELLO, code: 42 });
	await sh("killall -9 kwwasi");
	if (!browser) { // which does not say that a thread goes on
		// V8 13.6 does not end these before their loop ends by itself (attacks.ts).
		writeFileSync(path.join(dir, "fill.wasm"), attacks.find((a) => /memory\.fill/.test(a.name))!.module());
		await sh("cp /mnt/kw/fill.wasm /root/w; for i in 1 2 3 4; do (S fill.wasm) & p=$!; started $p; sleep 0.3; kill -9 $p; wait $p; done 2> /dev/null; true");
		await fresh();
		const { workers, idle } = stats();
		if (workers - idle < 4) console.log(`skip ... but not beside four threads that do not end: this engine ends ${4 - (workers - idle)} of 4 in memory.fill`);
		else await check("... but not beside four threads that do not end", "S hello.wasm", { stdout: "", stderr: /./, code: 126 });
		for (const t = performance.now(); stats().workers > stats().idle && performance.now() - t < 60000;) await sleep(100);
		await check("... until they do", "S hello.wasm again", { stdout: HELLO, code: 42 });
	}
	await vm.stop();
}

async function many() {
	await sh("(S hello.wasm)"); // a first one of each
	let before = await left();
	await check("3000 programs, one after another", "i=0; while [ $i -lt 3000 ]; do (S hello.wasm) > /dev/null; [ $? = 41 ] || echo bad; i=$((i+1)); done", { stdout: "" });
	await workersLeft("those");
	clean("3000 programs", before, await left(), 3000);
	before = await left();
	const kills = Array.from({ length: 200 }, (_, i) => {
		const what = ["calls.wasm write 1000000000", "cat.wasm < /tmp/q", "calls.wasm copy 4000000 < /dev/zero", "calls.wasm stat 1000000000 /etc/hostname", "loop.wasm 1000000000000", "hello.wasm"][i % 6];
		const ms = i % 6 === 5 ? 1 + Math.random() * 15 : Math.random() * 40;
		return `(S ${what}) > /dev/null 2>&1 & p=$!; sleep ${(ms / 1000).toFixed(4)}; kill -${i % 4 ? 9 : 15} $p 2> /dev/null; wait $p; s=$?; case $s in ${i % 4 ? 137 : 143}${i % 6 === 5 ? "|41" : ""}) ;; *) echo ${i}: $s;; esac; ` +
			`(S hello.wasm again) > /tmp/h; [ $? = 42 ] || echo ${i} bad; cmp /tmp/h /tmp/hello`;
	}).join("\n");
	await check("200 programs killed at random moments, each before another one", `rm -f /tmp/q; mkfifo /tmp/q; exec 5<> /tmp/q; (S hello.wasm again) > /tmp/hello\n${kills}`, { stdout: "" });
	await workersLeft("the killed ones");
	clean("the killed ones", before, await left());
	before = await left();
	const crowd = (times: number) => check(`60 at a time, ${times} times, killed in any order`,
		`rm -f /tmp/q; mkfifo /tmp/q; exec 5<> /tmp/q; for r in $(seq ${times}); do w=; for i in $(seq 30); do S cat.wasm < /tmp/q & w="$w $!"; S loop.wasm 1000000000000 & w="$w $!"; done; started $w; for p in $(echo $w | tr ' ' '\\n' | shuf); do kill -9 $p; done; for p in $w; do wait $p; [ $? = 137 ] || echo $?; done; done`, { stdout: "" });
	await crowd(1); // what the host's allocator keeps of so many threads
	before = await left();
	await crowd(5);
	await workersLeft("those");
	clean("those", before, await left());
}

/** Programs whose shells outlive the connection that starts them: each one's status is in /tmp/s/NAME.rc, its stderr in .err. */
const APART = 'rm -rf /tmp/s; mkdir /tmp/s; cd /tmp/s; apart() { n=$1; ( (echo $(exec sh -c \'echo $PPID\') > $n.pid; eval "$2"); echo $? > $n.rc) 2> $n.err > /dev/null < /dev/null & };';
/**
 * One that waits for its stdin, one that computes for ever and one for a while, one blocked writing to a full pipe, one in ppoll(),
 * two that copy a file of 30 MB with calls of 4 MB, again and again until there is a file "stop", one that makes many small calls,
 * and one of kwwasi's.
 */
const ALL = `${APART} mkfifo in full; exec 5<> in; exec 6<> full;
	apart wait "S cat.wasm < in > wait.out"; apart loop "S loop.wasm 1000000000000"; apart sum "S loop.wasm 6000000000 > sum.out";
	apart full "S cat.wasm /tmp/big > full"; apart poll "S clock.wasm abs 10000 > poll.out";
	apart copy "while [ ! -e stop ]; do (S calls.wasm copy 4000000) < /tmp/huge > copy.out || exit; cmp copy.out /tmp/huge || exit 99; done";
	apart pipe "while [ ! -e stop ]; do { (S calls.wasm copy 4000000) < /tmp/huge; echo \\$? >&2; } | cmp - /tmp/huge || exit 99; done";
	apart small "S calls.wasm write 3000000 > small.out";
	apart kwwasi "KWWASI_RUN=vsock exec $W/kwwasi $W/cat.wasm cat.wasm < in";
	for n in kwwasi wait loop sum full poll small; do until [ -s $n.pid ]; do sleep 0.01; done; [ $n = kwwasi ] || started $(cat $n.pid); done; sleep 0.3; [ ! -e kwwasi.rc ] || cat kwwasi.err; echo $n`;
const NAMES = ["wait", "loop", "sum", "full", "poll", "copy", "pipe", "small", "kwwasi"];
const LOST = /^kwwasi: lost the connection to the host \([^)]+\): [^\n]*snapshot[^\n]*\n$/;

/** In a machine restored while ALL ran: each ended at once, in kwwasi's words; and the next programs run. */
async function restored(of: string) {
	/** Which error the connection had is all that may differ. */
	const same = (a: string, b: string) => a.replace(/\([^)]+\)/g, "") === b.replace(/\([^)]+\)/g, "");
	const t = performance.now();
	await sh("touch /tmp/s/stop");
	const ended = async () => (await sh("cd /tmp/s; ls *.rc | wc -l")).stdout.trim() === `${NAMES.length}`;
	while (!(await ended()) && performance.now() - t < 5000) await sleep(20);
	const took = Math.round(performance.now() - t), got = async (f: string) => (await sh(`cat /tmp/s/${f}`)).stdout;
	const words = await got("kwwasi.err");
	report(`${of}: kwwasi's program ended`, LOST.test(words) && await got("kwwasi.rc") === "126\n" ? undefined : JSON.stringify(words));
	const bad: string[] = [];
	for (const n of NAMES) {
		const rc = await got(`${n}.rc`), err = await got(`${n}.err`);
		// These two may have been between two programs.
		if (n === "copy" && rc === "0\n" && !err) continue;
		if (n === "pipe") {
			// Its program's status is in .err, after its words; the pipeline's is that of cmp: 99 if the copy is too short.
			const [, lost, short] = /^(?:0\n)*(?:(kwwasi: [^\n]*\n)126\n(cmp: [^\n]*\n)?)?(?:0\n)*$/.exec(err) ?? [];
			if (/^(0\n)*$/.test(err) && rc === "0\n") continue;
			if (lost && same(lost, words) && rc === "99\n") continue;
			// The snapshot came after its last write() and before its end: cmp has all of the file, and the shell goes on.
			if (lost && same(lost, words) && !short && rc === "0\n") {
				console.log(`     ${of}: the pipe's program had written all of its file, and was lost before its end`);
				continue;
			}
		}
		if (rc !== "126\n" || !same(err, words)) bad.push(`${n}: ${JSON.stringify([rc, err])}, not ${JSON.stringify(words)}`);
	}
	report(`${of}: all the programs that ran ended with 126 and the same words, in ${took} ms`, bad.length ? bad.join(", ") : undefined);
	await check(`${of}: no process of them is left`, "pidof kwwasi", { code: 1 });
	await fresh();
	report(`${of}: the host has none`, stats().running || stats().loaded ? JSON.stringify(stats()) : undefined);
	await check(`${of}: programs run`, "(S hello.wasm again) | head -1; (S calls.wasm copy 4000000) < /tmp/huge | cmp - /tmp/huge; (S prog.wasm trap) 2> /dev/null; echo $?; for i in $(seq 20); do (S cat.wasm /etc/hostname) > /tmp/o$i & done; wait; for i in $(seq 20); do cmp /tmp/o$i /etc/hostname; done",
		{ stdout: "argv[0]=/root/w/hello.wasm\n134\n" });
	await settles(`${of}: ... and end`, () => stats().running === 0 && stats().loaded === 0 && stats().workers === stats().idle, stats);
	await check(`${of}: no warning in the guest's log`, "dmesg | grep -E 'WARNING|BUG:|rcu.*stall|detected|hung|Oops|corrupt'", { stdout: "", code: 1 });
}

async function snapshots() {
	const first = vm;
	/** Go on in a machine restored from `snap`, and come back. */
	const inside = async (snap: KernelSnapshot, fn: () => Promise<void>) => {
		vm = await boot(snap);
		serveWasiPrograms(vm.vsock!);
		try {
			await fn();
		} finally {
			await vm.stop();
			vm = first;
		}
	};
	/** A snapshot must be taken, whatever programs do; its time in ms. */
	const take = async (opts?: Parameters<typeof vm.snapshot>[0]) => {
		const t = performance.now(), snap = await vm.snapshot(opts);
		return { snap, ms: performance.now() - t };
	};
	try {
		await sh("for i in $(seq 10); do cat /tmp/big; done > /tmp/huge");
		await check("programs that wait, compute, write and copy", ALL, { stdout: "small\n" });
		const snaps: KernelSnapshot[] = [], from = performance.now();
		let longest = 0;
		for (let i = 0; i < 12; i++) {
			const { snap, ms } = await take(i % 4 === 3 ? { commit: () => sleep(200).then(() => {}), hold: () => "continue" } : {});
			if (i === 0 || i === 3) snaps.push(snap); // one with a wait at the snapshot point
			longest = Math.max(longest, ms);
			await sleep(Math.random() * 100);
		}
		report(`12 snapshots beside them, the longest in ${Math.round(longest)} ms`);
		await check("100 park cycles beside them", "i=0; while [ $i -lt 100 ]; do echo > /proc/kwpark; until read a r b d c < /proc/kwpark; [ $r = $d ]; do :; done; case $c in 'result 0 '*) ;; *) echo $c;; esac; i=$((i+1)); done", { stdout: "" });
		const parked = performance.now() - from;
		// What each would have done without: all of it, once.
		await check("... the one that waits gets its input", "cd /tmp/s; [ ! -e wait.rc ] || echo over; kill -9 $(cat kwwasi.pid); echo once > in; sleep 0.3; cat wait.out", { stdout: "once\n" });
		await check("... the full pipe's is all there", "cd /tmp/s; [ ! -e full.rc ] || echo over; head -c 3000000 < full | cmp - /tmp/big; until [ -e full.rc ]; do sleep 0.05; done; cat full.rc full.err", { stdout: "0\n" });
		// Each has the minute that sh() gives, on a loaded host too.
		for (const n of ["sum", "poll", "copy", "pipe", "small"])
			await check(`... ${n} ends as if there had been none`, `cd /tmp/s; touch stop; until [ -e ${n}.rc ]; do sleep 0.05; done; cat ${n}.rc ${n}.err | uniq`, { stdout: "0\n" });
		await check("... with all of its output", "cd /tmp/s; (S loop.wasm 6000000000) | cmp - sum.out; wc -c < small.out; [ ! -e loop.rc ] || echo over", { stdout: "3000000\n" });
		// A ppoll() that is interrupted goes on with what was left then, so the parked time comes on top, as a stop's does.
		const polled = (await sh("cat /tmp/s/poll.out")).stdout, times = [...polled.matchAll(/ ok (\d+)$/gm)].map((m) => Number(m[1]));
		report("... ppoll() took as long as it was to", times.length === 2 && times.every((ms) => ms >= 9990 && ms < 10500 + parked) ? undefined : `${polled}, ${Math.round(parked)} ms of snapshots`);
		await sh("killall -9 kwwasi; sleep 0.1");
		await workersLeft("the snapshots");

		// Restored, twice from the same one; then one that programs run in is saved again, and stops.
		await inside(snaps[1]!, () => restored("restored from one that waited for its commit"));
		await inside(snaps[0]!, async () => {
			await restored("restored");
			await check("programs in the restored machine", ALL, { stdout: "small\n" });
			const { snap } = await take({ stop: true });
			await vm.exited;
			vm = await boot(snap);
			serveWasiPrograms(vm.vsock!);
			await restored("restored from a restored one that stopped");
		});

		// Not one that did nothing yet: it starts again (here one whose start function does not end).
		await sh("rm -f /tmp/st.*; ((S start.wasm); echo $? > /tmp/st.rc) > /dev/null 2> /tmp/st.err < /dev/null &");
		const starts = async () => {
			const t = performance.now();
			while (!stats().running && performance.now() - t < 5000) await sleep(20);
			await sleep(200);
			await fresh();
			return stats().running === 1;
		};
		report("a program that starts", await starts() ? undefined : JSON.stringify(stats()));
		const starting = await take();
		await inside(starting.snap, async () => {
			report("... starts again in a machine restored from then", await starts() ? undefined : JSON.stringify(stats()));
			await check("... and is ended there", "kill -9 $(pidof kwwasi); until [ -e /tmp/st.rc ]; do sleep 0.01; done; cat /tmp/st.rc /tmp/st.err", { stdout: /^137\n(Killed\n)?$/ });
			await settles("... with its thread", () => stats().running === 0 && stats().loaded === 0 && stats().workers === 0, stats);
		});
		report("... goes on starting in the one that goes on", await starts() ? undefined : JSON.stringify(stats()));
		await sh("killall -9 kwwasi");

		// While programs start and end, at any moment of that.
		const lanes = [1, 2, 3], each = 150;
		await sh(`rm -rf /tmp/l; mkdir /tmp/l; cd /tmp/l; for l in ${lanes.join(" ")}; do (i=0; while [ $i -lt ${each} ]; do (S hello.wasm x) > /dev/null 2>> err.$l; echo $? >> rc.$l; i=$((i+1)); done; echo end >> rc.$l) > /dev/null 2>&1 < /dev/null & done`);
		const taken: KernelSnapshot[] = [];
		const over = async () => (await sh("cat /tmp/l/rc.* | grep -c end")).stdout.trim() === `${lanes.length}`;
		let n = 0;
		longest = 0;
		while (!(await over())) {
			const { snap, ms } = await take();
			longest = Math.max(longest, ms);
			// A few, from all of the time (they are large).
			if (taken.length < 5) taken.push(snap);
			else if (Math.random() < 5 / ++n) taken[Math.floor(Math.random() * 5)] = snap;
			await sleep(Math.random() * 20);
		}
		report(`${taken.length + n} snapshots while programs start and end, the longest in ${Math.round(longest)} ms`, taken.length < 5 ? "too few" : undefined);
		await check("... each program ran", "cd /tmp/l; cat rc.* | sort | uniq -c | awk '{ print $1, $2 }'; cat err.*", { stdout: `${lanes.length * each} 42\n${lanes.length} end\n` });
		for (const [i, snap] of taken.entries())
			await inside(snap, async () => {
				for (const t = performance.now(); !(await over()) && performance.now() - t < 50000;) await sleep(100);
				const { stdout } = await sh("cd /tmp/l; cat rc.* | sort | uniq -c | awk '{ print $1, $2 }'; echo; cat err.*"), at = stdout.indexOf("\n\n");
				const count = Object.fromEntries(stdout.slice(0, at).split("\n").map((l) => l.split(" ").reverse())) as Record<string, string>;
				const { 42: ran, 126: lost = 0, end, ...other } = count, words = stdout.slice(at + 2).match(/[^\n]*\n/g) ?? [];
				const ok = Number(ran) + Number(lost) === lanes.length * each && Number(lost) <= lanes.length && Number(end) === lanes.length && !Object.keys(other).length &&
					words.length === Number(lost) && words.every((w) => LOST.test(w));
				report(`restored from one of them (${i + 1}): ${lost} that ran then are lost, the others run`, ok ? undefined : stdout);
			});
		await workersLeft("those snapshots");
	} catch (e) {
		report("snapshots", (e as Error)?.stack ?? e);
	}
}

async function bench() {
	const load = () => loadavg().map((l) => l.toFixed(1)).join(" ");
	console.log(`${new Date().toISOString().slice(0, 10)}, ${hostCpus()[0]?.model.trim()}, Node ${process.version}, the kernel ${worker ? "in a worker" : "inline"} on ${cpus} CPU${cpus > 1 ? "s" : ""}, load ${load()}; best of 7`);
	const runs = [["direct-only", 10000, "served by its process"], ["vsock", 3000, "over kwwasi's connection"]] as const;
	const calls: [string, (n: number) => string][] = [["stat()", (n) => `stat ${n} /etc/hostname`], ["pread() of 16 bytes", (n) => `pread ${n} /etc/hostname`], ["write() of 1 byte", (n) => `write ${n} > /dev/null`]];
	for (const [name, args] of calls) {
		const best = runs.map(() => [Infinity, Infinity]);
		for (let round = 0; round < 7; round++) for (const [i, [run, few]] of runs.entries()) for (const j of [0, 1]) {
			const t = performance.now(), r = await sh(`KWWASI_RUN=${run} exec $W/kwwasi $W/calls.wasm calls.wasm ${args(few * (1 + 4 * j))}`);
			if (r.exitCode) throw new Error(`${run} ${name}: ${r.exitCode} ${r.stderr}`);
			best[i]![j] = Math.min(best[i]![j]!, performance.now() - t);
		}
		console.log(`${name}: ${runs.map(([, few, what], i) => `${((best[i]![1]! - best[i]![0]!) * 1000 / (4 * few)).toFixed(2)} us ${what}`).join(", ")}`);
	}
	await sh("mkdir -p /tmp/b; mount -t tmpfs b /tmp/b");
	for (const size of [65536, 1 << 20]) {
		const best = runs.map(() => [0, 0]);
		for (let round = 0; round < 3; round++) for (const [i, [run]] of runs.entries()) {
			const r = await sh(`KWWASI_RUN=${run} exec $W/kwwasi $W/calls.wasm calls.wasm rate ${size} /tmp/b/f`), rate = /(\d+) MB\/s reading, (\d+) MB\/s/.exec(r.stdout);
			if (!rate) throw new Error(`${run} ${size}: ${r.exitCode} ${r.stderr}`);
			for (const j of [0, 1]) best[i]![j] = Math.max(best[i]![j]!, Number(rate[j + 1]));
		}
		console.log(`${size >> 10} KiB, tmpfs, MB/s read and written: ${runs.map(([, , what], i) => `${best[i]!.join(", ")} ${what}`).join("; ")}`);
	}
	console.log(`load at the end ${load()}`);
	await vm.stop();
}

try {
	const r = await sh("cp -r /mnt/kw /root/w && ls /dev/kwprog");
	assert.equal(r.exitCode, 0, r.stderr);
	await (process.argv.includes("--bench") ? bench() : checks());
} finally {
	rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} checks failed` : "all checks passed");
process.exit(failed ? 1 : 0);
