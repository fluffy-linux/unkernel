// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Robustness of WebAssembly programs on their task's own stack
// (/dev/kwprog; js/core/prog.ts), run as binfmt_misc runs them
// (the default), on Alpine:
//
//   node [--expose-gc] test/wasm-programs-stress.ts [--worker] [ROUNDS]
//   --worker                        the kernel in a worker
//   UNKERNEL_TEST_CPUS=n ...        CPUs (default 1; more: the SMP kernel)
//   UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR, ZIG: as wasm-programs.ts
//
// Exit 0 when every check passes: hostile pointers and random calls
// (test/wasi/hostile.c); ROUNDS (default 1) times 2000 programs one after
// another, 300 killed at a random moment and 200 at a time, and that nothing
// is left of them afterwards, on the host (instances, table entries, stacks,
// file descriptors, address space) and in the guest (memory, processes);
// memories grown to 4 GiB; the guest out of memory; signals, a terminal, job
// control and ptrace; programs that compute without a call: killed at random
// moments, sharing the CPU with aarch64 processes, out of memory, and as an
// unprivileged user that means to stall the guest (test/wasi/attacks.ts; WORST:
// how late, in ms, another process may wake, default 60); programs that go to a
// worker, and every one where there is no device; and
// that the kernel's tests pass on stacks a quarter of what the shim reserves
// for the kernel (prog-shim.build.mjs), with each of V8's compilers.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attacks } from "./wasi/attacks.ts";
import { browser, v8 } from "./wasi/engines.ts";
import { STARTED } from "./wasi/guest.ts";
import { createKernel, nodeFs, serveWasiPrograms, type KernelInstance, type Pty } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.log(`FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const rounds = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 1);
const worker = process.argv.includes("--worker"), cpus = Number(process.env.UNKERNEL_TEST_CPUS) || undefined;
const zig = process.env.ZIG ?? "zig";
const dir = mkdtempSync(path.join(tmpdir(), "kwprog-"));
const cc = (target: string, src: string, out: string) =>
	execFileSync(zig, ["cc", "-target", target, "-O2", "-s", ...(target.startsWith("aarch64") ? ["-mcpu=generic", "-static"] : []), "-o", path.join(dir, out), path.join(root, src)]);
cc("aarch64-linux-musl", "test/wasi/tracer.c", "tracer");
cc("aarch64-linux-musl", "test/wasi/wake.c", "wake");
cc("aarch64-linux-musl", "test/wasi/mapped.c", "mapped");
cc("aarch64-linux-musl", "test/wasi/loop.c", "loop.a64");
cc("aarch64-linux-musl", "test/wasi/taskset.c", "taskset");
mkdirSync(path.join(dir, "attacks"));
for (const [i, a] of attacks.entries()) writeFileSync(path.join(dir, "attacks", `${i}.wasm`), a.module());
for (const t of ["hello", "cat", "calls", "prog", "hostile", "loop"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);
// Two modules of the same size that print different things.
for (const v of ["A", "B"]) execFileSync(zig, ["cc", "-target", "wasm32-wasi", "-O2", "-s", `-DVARIANT="${v}"`, "-o", path.join(dir, `ver${v}.wasm`), path.join(root, "test/wasi/ver.c")]);
execFileSync(zig, ["build-exe", path.join(root, "test/wasi/threads.zig"), "-target", "wasm32-wasi", "-mcpu=generic+atomics+bulk_memory",
	"-fno-single-threaded", "-O", "ReleaseSmall", "--import-memory", "--shared-memory", "--max-memory=67108864", "--export=wasi_thread_start",
	`-femit-bin=${path.join(dir, "threads.wasm")}`], { cwd: dir });

const vm = await createKernel({
	kernel, distro, worker, cpus, memoryMiB: 512, zram: false, log: () => {},
	mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } },
}) as KernelInstance;
const wasi = serveWasiPrograms(vm.vsock!);
/** The shell, and what it starts, on one CPU: they have to share it. */
const oneCpu = `$W/taskset -cp ${(cpus ?? 1) - 1} $$;`;

let failed = 0;
const report = (name: string, bad: unknown) => {
	if (bad) failed++;
	console.log(bad ? `FAIL ${name}: ${(bad as Error)?.message ?? bad}` : `ok   ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function sh(cmd: string, seconds = 120) {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			vm.exec("sh", ["-c", `${STARTED} W=/root/w; cd /tmp; ${cmd}`], { user: "root" }),
			vm.exited.then((r) => { throw new Error(`the kernel ended: ${r.reason}`); }),
			new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${seconds} s`)), seconds * 1000))),
		]);
	} finally {
		clearTimeout(timer);
	}
}
/** A command's output (stdout and stderr) and that nothing of it ran in a worker, unless `workers`. */
async function check(name: string, cmd: string, want: string | RegExp, workers = 0) {
	const before = wasi.stats.started;
	try {
		const r = await sh(`{ ${cmd}\n} 2>&1`), out = (r.stdout + r.stderr).replace(/^(Killed|Terminated|Hangup|User defined signal 1|Alarm clock|Segmentation fault|Broken pipe)( \(core dumped\))?\n/gm, ""); // the shell's words
		if (typeof want === "string") assert.equal(out, want);
		else assert.match(out, want);
		assert.equal(wasi.stats.started - before, workers, "programs that ran in a worker");
		report(name, undefined);
	} catch (e) {
		report(name, e);
	}
}

interface Left { loaded: number; attached: number; stacks: number; fds: number; mappings: number; virtualGiB: number; procs: number; memMiB: number }
async function left(): Promise<Left> {
	await sh("echo 3 > /proc/sys/vm/drop_caches");
	for (let i = 0; i < 5; i++) {
		(globalThis as { gc?: () => void }).gc?.();
		await sleep(100);
	}
	const g = (await sh("ls -d /proc/[0-9]* | wc -l; awk '/^MemAvailable/ { print $2 }' /proc/meminfo")).stdout.split("\n").map(Number);
	if (worker) await sleep(1100); // its stats come once a second
	const { loaded, attached, stacks } = vm.stats().wasmPrograms!;
	return {
		loaded, attached, stacks, fds: readdirSync("/proc/self/fd").length, mappings: readFileSync("/proc/self/maps", "utf8").split("\n").length,
		virtualGiB: Math.round(Number(/^VmSize:\s+(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"))![1]) / 2 ** 20), procs: g[0]!, memMiB: Math.round(g[1]! / 1024),
	};
}
/**
 * Nothing is left of the programs since `before`. Without --expose-gc V8 frees memories when it likes: not checked.
 * Each CPU caches free pages: the guest's free memory dips by a few MiB per CPU after native processes too.
 * gc() reaches this thread only. A program's memory belongs to its CPU's thread, whose V8 frees it when it likes, so
 * with other threads there is a ceiling only, which many rounds must stay below: what 200 programs at a time reserve.
 */
function clean(what: string, before: Left, after: Left) {
	const gc = !!(globalThis as { gc?: unknown }).gc, threads = worker || (cpus ?? 1) > 1;
	const bad = after.loaded || after.attached || after.stacks > before.stacks + 3 || after.fds > before.fds + 3 || after.procs > before.procs + 3 ||
		after.memMiB < before.memMiB - 8 * (cpus ?? 1) || (gc && (threads ? after.virtualGiB > 2500 : after.virtualGiB > before.virtualGiB + 40 || after.mappings > before.mappings + 1000));
	report(`nothing is left after ${what}`, bad && `${JSON.stringify(before)}, then ${JSON.stringify(after)}`);
	if (!bad) console.log(`     ${JSON.stringify(after)}`);
}

try {
	await sh("cp -r /mnt/kw /root/w && chmod -R 755 /root/w && mkdir -p /tmp/h");
	await check("pointers and lengths at the end of memory and beyond, in every call", "cd /tmp/h && $W/hostile.wasm edge", "edge ok\n");
	await check("a million random calls", "cd /tmp/h && for s in 1 2 3 4 5 6 7 8 9 10; do $W/hostile.wasm fuzz $s$$ 100000 < /dev/null > /dev/null 2>&1 || echo $s ended with $?; done; rm -rf /tmp/h/*", "");

	await sh("$W/hello.wasm; $W/cat.wasm /etc/hostname; $W/prog.wasm spin 1");
	const start = await left();
	for (let round = 0; round < rounds; round++) {
		let before = await left();
		const t = performance.now();
		await check("2000 programs, one after another", "i=0; while [ $i -lt 2000 ]; do $W/hello.wasm > /dev/null; [ $? = 41 ] || echo bad; i=$((i+1)); done", "");
		console.log(`     ${((performance.now() - t) / 2000).toFixed(2)} ms each`);
		clean("2000 programs", before, await left());

		// Killed while they compute, wait in a pipe, sleep, open and write files, load; whichever it is after 0 to 30 ms.
		before = await left();
		const kills = Array.from({ length: 300 }, (_, i) => {
			const what = ["$W/hostile.wasm fuzz $n 1000000000 < /dev/null", "$W/calls.wasm write 1000000000", "$W/cat.wasm < /tmp/p", "$W/calls.wasm copy 4000000 < /dev/zero",
				"$W/calls.wasm stat 1000000000 /etc/hostname", "$W/prog.wasm spin 1000000"][i % 6];
			return `n=${i + 1}; ${what} > /dev/null 2>&1 & p=$!; sleep 0.0${String(Math.floor(Math.random() * 30)).padStart(2, "0")}; kill -${i % 4 ? 9 : 15} $p; wait $p; s=$?; [ $s = ${i % 4 ? 137 : 143} ] || echo ${i}: $s`;
		}).join("\n");
		await check("300 programs killed at random moments", `cd /tmp/h; mkfifo /tmp/p; exec 5<> /tmp/p\n${kills}\nrm -rf /tmp/p /tmp/h/*`, "");
		clean("the killed ones", before, await left());

		before = await left();
		// Chromium has address space for 125 memories in a process, the kernel's one of them.
		const many = browser === "chromium" ? 100 : 200;
		await check(`${many} at a time, all waiting, then all going on`,
			`mkfifo /tmp/p; exec 5<> /tmp/p; w=; i=0; while [ $i -lt ${many} ]; do $W/calls.wasm copy 1 < /tmp/p > /tmp/o.$i & w="$w $!"; i=$((i+1)); done; waits $w; pidof calls.wasm | wc -w; head -c 4000 /dev/zero | tr '\\0' x >&5; sleep 0.5; ` +
			"cat /tmp/o.* | wc -c; exec 5>&-; kill -9 $(jobs -p) 2> /dev/null; wait; rm /tmp/p /tmp/o.*", `${many}\n4000\n`);
		clean(`${many} at a time`, before, await left());
		// Each of these has up to 4 GiB, of which it writes a byte in every 64 KiB.
		before = await left();
		await check("memories of 4 GiB, five at a time", "for i in 1 2 3 4 5; do $W/hostile.wasm max & done; wait", "65536 pages\n".repeat(5));
		clean("those", before, await left());
	}
	if (rounds > 1) clean(`${rounds} rounds`, start, await left());

	// The guest out of memory: the OOM killer called by sysrq, since a guest that really runs out may first thrash for
	// minutes, whatever runs in it.
	const oom = (adj: number, other: number) => `mkfifo /tmp/p; exec 5<> /tmp/p; $W/cat.wasm < /tmp/p & p=$!; sleep 100 & q=$!; waits $p; echo ${adj} > /proc/$p/oom_score_adj; echo ${other} > /proc/$q/oom_score_adj; echo f > /proc/sysrq-trigger; sleep 0.3;`;
	await check("the OOM killer takes a program that waits", `${oom(1000, 0)} wait $p; echo $?; kill $q; rm /tmp/p`, "137\n");
	await check("... or another process, and the program goes on", `${oom(-1000, 1000)} wait $q; echo $?; echo data >&5; sleep 0.1; kill $p; wait $p; echo $?; rm /tmp/p`, "137\ndata\n143\n");
	await check("a program fills a file system: an error",
		"mount -t tmpfs -o size=200m t /mnt; $W/calls.wasm copy 1000000 < /dev/zero > /mnt/x; echo $?; wc -c < /mnt/x; umount /mnt", "1\n209715200\n");

	// Programs that never call: only js/core/prog-preempt.ts stops them.
	{
		const before = await left();
		const kills = Array.from({ length: 200 }, (_, i) => {
			const signal = [[9, 137], [15, 143], [1, 129], [9, 137]][i % 4]!;
			return `$W/loop.wasm 1000000000000 & p=$!; sleep 0.0${String(Math.floor(Math.random() * 60)).padStart(2, "0")}; kill -${signal[0]} $p; wait $p; s=$?; [ $s = ${signal[1]} ] || echo ${i}: $s`;
		}).join("\n");
		await check("200 that compute without a call, killed at random moments", kills, "");
		await check("30 at a time, killed in any order", `w=; i=0; while [ $i -lt 30 ]; do $W/loop.wasm 1000000000000 & w="$w $!"; i=$((i+1)); done; started $w; pidof loop.wasm | wc -w; for p in $(pidof loop.wasm | tr ' ' '\\n' | shuf); do kill -9 $p; sleep 0.01; done; wait; pidof loop.wasm | wc -w`, "30\n0\n");
		clean("those", before, await left());
	}
	for (const [wasm, a64] of [[1, 1], [4, 4], [10, 10], [20, 2]] as const) {
		const name = `${wasm} that compute without a call and ${a64} aarch64 processes: equal shares of the CPU`;
		const ticks = (n: number) => `for p in $w; do awk '{ print "w", $14 + $15 }' /proc/$p/stat; done; for p in $a; do awk '{ print "a", $14 + $15 }' /proc/$p/stat; done; echo end${n}`;
		try {
			const { stdout } = await sh(`${oneCpu} w=; a=; i=0; while [ $i -lt ${wasm} ]; do $W/loop.wasm 1000000000000 & w="$w $!"; i=$((i+1)); done; i=0; while [ $i -lt ${a64} ]; do $W/loop.a64 1000000000000 & a="$a $!"; i=$((i+1)); done; ` +
				`started $w; sleep 2; ${ticks(1)}; sleep 10; ${ticks(2)}; kill -9 $w $a; wait`);
			const [first, second] = stdout.split(/end\d\n/).map((t) => t.trim().split("\n").map((l) => Number(l.slice(2))));
			const used = second!.map((t, i) => t - first![i]!), sum = used.reduce((a, b) => a + b, 0), fair = 1 / (wasm + a64);
			const shares = used.map((t) => t / sum / fair), of = (a: number[]) => `${Math.min(...a).toFixed(2)} to ${Math.max(...a).toFixed(2)}`;
			console.log(`     of an equal share: wasm ${of(shares.slice(0, wasm))}, aarch64 ${of(shares.slice(wasm))}; ${sum} ticks in 10 s`);
			report(name, shares.some((s) => !(s > 0.75 && s < 1.25)) && shares.map((s) => s.toFixed(2)).join(" "));
		} catch (e) {
			report(name, e);
		}
	}
	const spinning = (adj: number, other: number) => `$W/loop.wasm 1000000000000 & p=$!; sleep 100 & q=$!; started $p; echo ${adj} > /proc/$p/oom_score_adj; echo ${other} > /proc/$q/oom_score_adj; echo f > /proc/sysrq-trigger; sleep 0.3;`;
	await check("the OOM killer takes one that computes without a call", `${spinning(1000, 0)} wait $p; echo $?; kill $q`, "137\n");
	await check("... or another process, and it goes on", `${spinning(-1000, 1000)} wait $q; echo $?; a=$(awk '{ print $14 }' /proc/$p/stat); sleep 0.3; [ $a -lt $(awk '{ print $14 }' /proc/$p/stat) ] && echo on; kill -9 $p; wait $p; echo $?`, "137\non\n137\n");
	{
		const limit = Number(process.env.WORST ?? 60);
		/** Lateness at the 99th percentile and at most (us), samples, and the status; then what it said. */
		const late = async (cmd: string) => {
			const [numbers, said] = (await sh(`${oneCpu} ${cmd} > /tmp/said 2>&1 & p=$!; $W/wake 3000 $p; kill -9 $p 2> /dev/null; pkill -9 -u nobody; wait $p; echo $?; echo; head -c 300 /tmp/said`, 60)).stdout.split("\n\n");
			return { n: numbers!.trim().split(/\s+/).map(Number), said: said ?? "" };
		};
		await sh("cp -r $W/attacks /tmp/attacks"); // nobody does not get into /root
		const ms = (us: number) => (us / 1000).toFixed(1);
		for (const [name, cmd] of [["nothing", "sleep 3"], ["an aarch64 process", "$W/loop.a64 1000000000000"]] as const) {
			const [p99, max] = (await late(cmd)).n;
			console.log(`     beside ${name} a process wakes ${ms(p99!)} ms late (99 %), ${ms(max!)} at most`);
		}
		for (const [i, a] of attacks.entries()) {
			const name = `attack by nobody: ${a.name}`, before = wasi.stats.started;
			try {
				const { n: [p99, max, n, status], said } = await late(`su nobody -s /bin/sh -c 'KWWASI_RUN=direct-only exec /tmp/attacks/${i}.wasm'`);
				const ran = `${ms(p99!)} ms late (99 %), ${ms(max!)} at most, of ${n}, ends with ${status}`;
				const refused = status === 126 && /: Exec format error\n$/.test(said);
				// One that runs is killed after 3 s, or ends by itself. Another engine than V8 may refuse more (Firefox: 50000 locals).
				report(`${name}: ${ran}`, (!(max! / 1000 < limit) && "too late") || (refused !== !!a.refused && (v8 || !refused) && `refused: ${refused}`) || (status === 126 && !refused && said) || (wasi.stats.started !== before && "a worker ran it"));
			} catch (e) {
				report(name, e);
				if (/no answer|kernel ended/.test(`${e}`)) throw e;
			}
		}
		// The shim's own work (js/core/prog-shim.wat), with an environment of 1 MB.
		for (const what of ["env", "iov", "path", "name2", "link1", "link2", "clock"]) {
			const { n: [p99, max, n, status], said } = await late(`sh -c 'e=$(head -c 120000 /dev/zero | tr "\\0" a); for i in 1 2 3 4 5 6 7 8; do export E$i=$e; done; KWWASI_RUN=direct-only exec $0 loop ${what}' $W/hostile.wasm`);
			report(`calls that do much without a system call (${what}): ${ms(p99!)} ms late (99 %), ${ms(max!)} at most, of ${n}`, (!(max! / 1000 < limit) && "too late") || (status !== 137 && `ends with ${status}: ${said}`));
		}
		await check("... the guest is well", "pidof -x nothing; $W/hello.wasm | head -1", /hello\.wasm\n$/);
	}

	// Signals.
	await check("SIGPIPE on a closed pipe: its default action", "{ $W/cat.wasm /dev/zero; echo $? >&2; } | head -c 10 | wc -c", /^(141\n10|10\n141)\n$/);
	await check("... ignored by the caller: EPIPE", "trap '' PIPE; { $W/cat.wasm /dev/zero; echo $? >&2; } | true", /cat.wasm: .*Broken pipe\n1\n$/);
	for (const [sig, code] of [["HUP", 129], ["USR1", 138], ["ALRM", 142], ["SEGV", 139]] as const)
		await check(`SIG${sig}: its default action`, `$W/prog.wasm spin 100000 & p=$!; started $p; kill -${sig} $p; wait $p; echo $?`, new RegExp(`(^|\\n)${code}\\n$`));
	await check("SIGCHLD, SIGWINCH and an ignored signal change nothing", "trap '' USR1; $W/prog.wasm spin 600 & p=$!; started $p; kill -CHLD $p; kill -WINCH $p; kill -USR1 $p; wait $p; echo $?", "0\n");
	await check("SIGSTOP and SIGCONT while it computes and polls",
		"$W/prog.wasm spin 600 & p=$!; started $p; kill -STOP $p; sleep 0.1; grep -o 'T (stopped)' /proc/$p/status; a=$(awk '{ print $14 }' /proc/$p/stat); sleep 0.3; [ $a = $(awk '{ print $14 }' /proc/$p/stat) ] && echo still; kill -CONT $p; wait $p; echo $?", "T (stopped)\nstill\n0\n");
	await check("a killed parent, an orphan that goes on", "rm -f /tmp/pid; mkfifo /tmp/p; sh -c '$0/cat.wasm < /tmp/p > /tmp/o & echo $! > /tmp/pid; exec sleep 100' $W & p=$!; exec 5<> /tmp/p; until [ -s /tmp/pid ]; do sleep 0.01; done; waits $(cat /tmp/pid); kill -9 $p; wait $p 2>/dev/null; echo orphan >&5; sleep 0.1; cat /tmp/o; kill -9 $(cat /tmp/pid); rm /tmp/p /tmp/o", /orphan\n$/);

	// A terminal, and a shell's job control on it.
	const pty: Pty = await vm.spawn("sh", ["-i"], { user: "root", cwd: "/tmp" });
	const screen = { text: "" };
	void (async () => {
		const d = new TextDecoder();
		for await (const b of pty.output) screen.text += d.decode(b, { stream: true });
	})().catch(() => {});
	const type = async (name: string, keys: string, want: RegExp) => {
		const at = screen.text.length;
		await pty.write(keys);
		for (let i = 0; i < 100 && !want.test(screen.text.slice(at)); i++) await sleep(50);
		report(name, !want.test(screen.text.slice(at)) && `${JSON.stringify(screen.text.slice(at))} is not ${want}`);
	};
	await type("a terminal: line by line, echoed", "/root/w/cat.wasm\n", /cat\.wasm\r\n/);
	await type("... input", "line\n", /line\r\nline\r\n/);
	await type("... Ctrl-C ends it (130)", "\x03", /\^C/);
	await type("... its status", "echo status=$?\n", /status=130\r\n/);
	const runs = (name: string) => sh(`until pidof ${name} > /dev/null; do sleep 0.01; done; started $(pidof ${name})`);
	await type("Ctrl-Z stops one that computes", "/root/w/prog.wasm spin 1500; echo end=$?\n", /end=\$\?\r\n/);
	await runs("prog.wasm");
	await type("... the shell has the terminal", "\x1a", /Stopped/);
	await type("... jobs", "jobs\n", /Stopped.*prog\.wasm/);
	await type("... bg", "bg\n", /prog\.wasm spin/);
	await type("... fg, and it ends by itself", "fg; echo fg=$?\n", /fg=0\r\n/);
	await type("one that reads the terminal in the background is stopped (SIGTTIN)", "/root/w/cat.wasm &\n", /cat\.wasm &\r\n[^\n]*# /);
	await sleep(200);
	await type("... as jobs tells", "\njobs\n", /Stopped \(tty input\)/);
	await type("... and reads it in the foreground", "fg\n", /fg\r\n\/root\/w\/cat\.wasm\r\n/);
	await sleep(200);
	await type("... what is typed then", "abc\n", /abc\r\nabc\r\n/);
	await type("... to its end", "\x04", /# /);
	await type("... with status 0", "echo eof=$?\n", /eof=0\r\n/);
	await type("Ctrl-\\ ends one (131)", "/root/w/cat.wasm\n", /cat\.wasm\r\n/);
	await runs("cat.wasm");
	await type("... the shell goes on", "\x1c", /# /);
	await type("... its status", "echo status=$?\n", /status=131\r\n/);
	await pty.close();

	// ptrace.
	await check("ptrace from the start: its system calls", "$W/tracer run $W/cat.wasm /etc/hostname | tail -4", /^openat\(\/etc\/hostname\)\n\S+\nexit_group\(0\)\nexit 0\n$/);
	await check("... of a trap", "$W/tracer run $W/prog.wasm trap 2> /dev/null | tail -2", "exit_group(134)\nexit 134\n");
	const waiting = "mkfifo /tmp/p; exec 5<> /tmp/p; $W/cat.wasm < /tmp/p & p=$!; waits $p;";
	await check("attached while it waits in read(): it goes on after", `${waiting} $W/tracer attach $p; echo data >&5; sleep 0.1; kill $p; wait $p; echo $?; rm /tmp/p`,
		"attached: stopped\nin system call 63\ndetached\ndata\n143\n");
	await check("attached while it computes and polls", "$W/prog.wasm spin 1000 & p=$!; started $p; $W/tracer attach $p | head -1; wait $p; echo $?", "attached: stopped\n0\n");
	// execve, rt_sigreturn: the program cannot go on, or gets an error; the kernel does. 1000: no such call.
	for (const nr of [221, 139, 134, 215, 1000])
		await check(`a tracer makes one of its calls number ${nr}: only that process may end`, `${waiting} $W/tracer inject $p ${nr} | tail -1; echo x >&5; sleep 0.2; kill -9 $p 2> /dev/null; wait $p; rm /tmp/p; $W/hello.wasm | head -1`, /argv\[0\]=\/root\/w\/hello\.wasm\n$/);
	await check("a tracer makes its read() an execve() of a file with the same entry: it ends", `${waiting} $W/tracer exec $p | tail -1; sleep 0.2; echo x >&5; wait $p; echo $?; rm /tmp/p /tmp/entry`, "detached\n137\n");

	// The writer has it open, so exec would be ETXTBSY: kwwasi by hand.
	await check("a module changed through a shared mapping, whose times stay: the new one runs", "mount -t tmpfs m /mnt; cp $W/verA.wasm /mnt/v.wasm; $W/mapped /mnt/v.wasm $W/verB.wasm '/usr/lib/kw/kwwasi /mnt/v.wasm v'; umount /mnt", "variant A\nvariant B\n");

	// What cannot run so.
	await check("wasi-threads: in a worker", "cd /; $W/threads.wasm exit; echo $?", "7\n", 1);
	await check("KWWASI_RUN=direct-only: an error instead", "KWWASI_RUN=direct-only $W/threads.wasm exit; echo $?", "kwwasi: /root/w/threads.wasm: Exec format error\n126\n");
	await check("KWWASI_RUN=worker", "KWWASI_RUN=worker $W/loop.wasm 10 > /dev/null; echo $?", "0\n", 1);
	await check("arguments that leave the window no room for them: as a worker's", "a=$(head -c 130000 /dev/zero | tr '\\0' a); $W/hello.wasm $a $a $a $a $a $a $a $a $a $a $a $a | wc -c", /^15601\d\d\n$/);
	await check("any user", "cp $W/cat.wasm /tmp/c.wasm; su nobody -s /bin/sh -c 'id -un; /tmp/c.wasm /etc/hostname > /dev/null; echo $?; /tmp/c.wasm /etc/shadow; echo $?'", /^nobody\n0\n.*Permission denied\n1\n$/);
	await check("descriptors: the caller's stay, but close-on-exec ones", "mkfifo /tmp/p; exec 5<> /tmp/p; $W/cat.wasm < /tmp/p 7< /etc/hostname & p=$!; waits $p; ls /proc/$p/fd | tr '\\n' ' '; kill $p; rm /tmp/p", "0 1 2 3 5 7 ");
	vm.stop();
	await vm.exited;

	// Without the device.
	const other = await createKernel({ kernel, distro, worker, cpus, wasmPrograms: false, log: () => {} });
	const server = serveWasiPrograms(other.vsock!);
	await other.exec("sh", ["-c", "cat > /tmp/hello.wasm; chmod 755 /tmp/hello.wasm"], { user: "root", input: readFileSync(path.join(dir, "hello.wasm")) });
	const r = await other.exec("sh", ["-c", "ls /dev/kwprog 2> /dev/null; cat /proc/sys/fs/binfmt_misc/wasi | grep interpreter; /tmp/hello.wasm | head -1"], { user: "root" });
	report("no device: every program in a worker", (r.stdout !== "interpreter /usr/lib/kw/kwwasi\nargv[0]=/tmp/hello.wasm\n" || server.stats.started !== 1) && JSON.stringify([r, server.stats]));
	other.stop();
	await other.exited;

	// The reserve: every kernel test on stacks a quarter of it.
	const bundle = kernel ?? path.join(root, "vendor/build/bundle/unkernel.wasm");
	for (const compiler of ["--liftoff", "--liftoff-only", "--no-liftoff"]) {
		const out = await new Promise<string>((r) => execFile(process.execPath, [compiler, "--wasm-stack-switching-stack-size=16", path.join(root, "js/cli.ts"), "--kernel", bundle, "--append", "console=hvc0 rdinit=/usr/bin/kwtest",
			...(worker ? ["--worker"] : []), ...(cpus ? ["--cpus", String(cpus)] : [])],
			{ timeout: 400000, maxBuffer: 1 << 26 }, (e, stdout, stderr) => r(`${stdout}${stderr}${e ? `\nexit ${e.code}` : ""}`)));
		if (/kwtest.*ENOENT|Failed to execute \/usr\/bin\/kwtest|No working init/.test(out)) console.log("skip the kernel's tests on 16 KiB stacks: a bundle without kwtest");
		else report(`the kernel's tests on 16 KiB stacks (${compiler})`, !/kwtest: 0 failure\(s\)/.test(out) && out.slice(-800));
	}
} catch (e) {
	report("the test itself", (e as Error)?.stack ?? e);
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
