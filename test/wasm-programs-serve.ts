// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WebAssembly programs that run in a worker of the host while their guest
// process does their system calls (KWWASI_RUN=serve; js/core/prog-serve.ts,
// prog-worker.ts), on Alpine, with one CPU and the kernel in this thread.
// Builds kwwasi and the test programs in test/wasi/ with zig.
//
//   node test/wasm-programs-serve.ts [--bench]
//   --bench      instead: what a call costs, next to programs on their task's
//                stack and in kwwasi's workers, by turns in one guest
//   UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR, ZIG: as wasm-programs.ts
//
// Exit 0 when every check passes: arguments, files, exit statuses and errors,
// data larger than the window, waits beside which others run, programs one
// after another and at once; that the workers come back.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { cpus as hostCpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs, serveWasiPrograms } from "../js/node.ts";
import { STARTED } from "./wasi/guest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.log(`FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const zig = process.env.ZIG ?? "zig";
const dir = mkdtempSync(path.join(tmpdir(), "kwserve-"));
const cc = (target: string, src: string, out: string) =>
	execFileSync(zig, ["cc", "-target", target, "-O2", "-s", ...(target.startsWith("aarch64") ? ["-mcpu=generic", "-static"] : ["-mcpu=generic+bulk_memory+bulk_memory_opt"]), "-o", path.join(dir, out), path.join(root, src)]);
cc("aarch64-linux-musl", "guest/src/kwwasi.c", "kwwasi");
for (const t of ["hello", "cat", "calls", "prog"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);
writeFileSync(path.join(dir, "bad.wasm"), "not a module");

const hostLog: string[] = [];
const vm = await createKernel({
	kernel, distro, log: (m: string) => hostLog.push(m), mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } },
});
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
			vm.exec("sh", ["-c", `${STARTED} W=/root/w; S() { f=$1; shift; KWWASI_RUN=serve exec $W/kwwasi $W/$f $f "$@"; }; ${cmd}`], { user: "root", input }),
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

async function checks() {
	const HELLO = "argv[0]=/root/w/hello.wasm\nargv[1]=again\nKW_GREETING=(unset)\ngetcwd=/\n";
	await check("argv, env, exit status", "KW_GREETING=hola S hello.wasm one 'two words'",
		{ stdout: "argv[0]=/root/w/hello.wasm\nargv[1]=one\nargv[2]=two words\nKW_GREETING=hola\ngetcwd=/\n", code: 43 });
	try {
		const { received, serving, workers, idle, attached } = stats();
		assert.deepEqual({ received, serving, workers, idle, attached }, { received: 1, serving: 0, workers: 1, idle: 1, attached: 0 });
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
	try {
		const { serving, idle, workers } = stats();
		assert.equal(serving, 0);
		assert.ok(idle <= 2 && workers <= 20, `${workers} workers, ${idle} idle`);
		report("no program is left");
	} catch (e) {
		report("no program is left", e);
	}
	const t = performance.now();
	const { reason } = await vm.stop();
	report("the kernel stops", performance.now() - t < 10000 && reason !== "panic" ? undefined : `${reason} after ${performance.now() - t} ms`);
}

async function bench() {
	serveWasiPrograms(vm.vsock!);
	const load = () => loadavg().map((l) => l.toFixed(1)).join(" ");
	console.log(`${new Date().toISOString().slice(0, 10)}, ${hostCpus()[0]?.model.trim()}, Node ${process.version}, load ${load()}; best of 7`);
	const runs = [["direct-only", 100000, "on its task's stack"], ["serve", 10000, "in a worker, served by its task"], ["worker", 3000, "in a worker, through kwwasi"]] as const;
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
