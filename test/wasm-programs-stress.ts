// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Robustness of WebAssembly programs (/dev/kwprog; js/core/prog.ts), run as
// binfmt_misc runs them (the default), on Alpine:
//
//   node [--expose-gc] test/wasm-programs-stress.ts [--worker] [ROUNDS]
//   --worker                        the kernel in a worker
//   UNKERNEL_TEST_CPUS=n ...        CPUs (default 1; more: the SMP kernel)
//   UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR, ZIG: as wasm-programs.ts
//
// Exit 0 when every check passes: hostile pointers and random calls
// (test/wasi/hostile.c); ROUNDS (default 1) times 3000 programs one after
// another, 300 killed at a random moment and 60 at a time, and that nothing
// is left of them afterwards, on the host (programs, file descriptors, address
// space) and in the guest (memory, processes); memories grown to 4 GiB; the
// guest out of memory; programs of an unprivileged user that means to stall
// the guest or the host (test/wasi/attacks.ts, hostile.c; WORST: how late, in
// ms, another process may wake, default 60); what a shell sees of a program
// run by its name; programs that take kwwasi's connection, and every one
// where there is no device.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attacks } from "./wasi/attacks.ts";
import { grown, type GuestLeft, guestLeft, LEFT, STARTED } from "./wasi/guest.ts";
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
cc("aarch64-linux-musl", "test/wasi/wake.c", "wake");
cc("aarch64-linux-musl", "test/wasi/mapped.c", "mapped");
cc("aarch64-linux-musl", "test/wasi/loop.c", "loop.a64");
cc("aarch64-linux-musl", "test/wasi/load.c", "load");
cc("aarch64-linux-musl", "test/wasi/taskset.c", "taskset");
mkdirSync(path.join(dir, "attacks"));
for (const [i, a] of attacks.entries()) writeFileSync(path.join(dir, "attacks", `${i}.wasm`), a.module());
for (const t of ["hello", "cat", "calls", "hostile", "loop"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);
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
/** This process's memory (MiB). Not with >>, which has 32 bits: 4 GiB would be nothing, 2 to 4 less than nothing. */
const rss = () => Math.round(process.memoryUsage.rss() / 2 ** 20);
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
/** A command's output (stdout and stderr) and that nothing of it took kwwasi's connection, unless `workers`. */
async function check(name: string, cmd: string, want: string | RegExp, workers = 0) {
	const before = wasi.stats.started;
	try {
		const r = await sh(`{ ${cmd}\n} 2>&1`), out = (r.stdout + r.stderr).replace(/^(Killed|Terminated|Hangup|User defined signal 1|Alarm clock|Segmentation fault|Broken pipe)( \(core dumped\))?\n/gm, ""); // the shell's words
		if (typeof want === "string") assert.equal(out, want);
		else assert.match(out, want);
		assert.equal(wasi.stats.started - before, workers, "programs over kwwasi's connection");
		report(name, undefined);
	} catch (e) {
		report(name, e);
	}
}

interface Left { loaded: number; running: number; fds: number; mappings: number; virtualGiB: number; procs: number; memMiB: number; guest: GuestLeft }
async function left(): Promise<Left> {
	for (let i = 0; i < 5; i++) {
		(globalThis as { gc?: () => void }).gc?.();
		await sleep(100);
	}
	const guest = guestLeft((await sh(LEFT)).stdout);
	if (worker) await sleep(1100); // its stats come once a second
	const { loaded, running, workers } = vm.stats().wasmPrograms!;
	return {
		loaded, running, fds: readdirSync("/proc/self/fd").length - 4 * (workers + wasi.stats.workers), // 4 are a thread's own
		mappings: readFileSync("/proc/self/maps", "utf8").split("\n").length,
		virtualGiB: Math.round(Number(/^VmSize:\s+(\d+)/m.exec(readFileSync("/proc/self/status", "utf8"))![1]) / 2 ** 20), procs: guest.procs, memMiB: Math.round(guest.freeKiB / 1024), guest,
	};
}
/**
 * Nothing is left of the programs since `before`. Without --expose-gc V8 frees memories when it likes: not checked.
 * gc() reaches this thread only. A program's memory belongs to its worker, whose V8 frees it when it likes while the
 * worker is kept, so there is a ceiling only, which many rounds must stay below: what 200 programs reserve.
 * After `programs`, if given, that each may have left a page (which 2100 of are 8 MiB) or an object of the kernel's.
 */
function clean(what: string, before: Left, after: Left, programs?: number) {
	const most = grown(before.guest, after.guest), say = ({ guest: _, ...l }: Left) => JSON.stringify(l);
	const gc = !!(globalThis as { gc?: unknown }).gc;
	const bad = (programs && most.n > programs / 4) || after.loaded || after.running || after.fds > before.fds + 3 || after.procs > before.procs + 3 ||
		after.memMiB < before.memMiB - 8 || (gc && after.virtualGiB > 2500);
	report(`nothing is left after ${what}`, bad && `${say(before)}, then ${say(after)}, ${most.n} more of ${most.name}`);
	if (!bad) console.log(`     ${say(after)}, ${most.n} more of ${most.name}`);
}

try {
	await sh("cp -r /mnt/kw /root/w && chmod -R 755 /root/w && mkdir -p /tmp/h");
	await check("pointers and lengths at the end of memory and beyond, in every call", "cd /tmp/h && $W/hostile.wasm edge", "edge ok\n");
	await check("a million random calls", "cd /tmp/h && for s in 1 2 3 4 5 6 7 8 9 10; do $W/hostile.wasm fuzz $s$$ 100000 < /dev/null > /dev/null 2>&1 || echo $s ended with $?; done; rm -rf /tmp/h/*", "");

	await sh("$W/hello.wasm; $W/cat.wasm /etc/hostname; $W/loop.wasm 1");
	const start = await left();
	for (let round = 0; round < rounds; round++) {
		let before = await left();
		const t = performance.now();
		await check("3000 programs, one after another", "i=0; while [ $i -lt 3000 ]; do $W/hello.wasm > /dev/null; [ $? = 41 ] || echo bad; i=$((i+1)); done", "");
		console.log(`     ${((performance.now() - t) / 3000).toFixed(2)} ms each`);
		clean("3000 programs", before, await left(), 3000);

		// Killed while they compute, wait in a pipe, sleep, open and write files, load; whichever it is after 0 to 30 ms.
		before = await left();
		const kills = Array.from({ length: 300 }, (_, i) => {
			const what = ["$W/hostile.wasm fuzz $n 1000000000 < /dev/null", "$W/calls.wasm write 1000000000", "$W/cat.wasm < /tmp/p", "$W/calls.wasm copy 4000000 < /dev/zero",
				"$W/calls.wasm stat 1000000000 /etc/hostname", "$W/loop.wasm 1000000000000"][i % 6];
			return `n=${i + 1}; ${what} > /dev/null 2>&1 & p=$!; sleep 0.0${String(Math.floor(Math.random() * 30)).padStart(2, "0")}; kill -${i % 4 ? 9 : 15} $p; wait $p; s=$?; [ $s = ${i % 4 ? 137 : 143} ] || echo ${i}: $s`;
		}).join("\n");
		await check("300 programs killed at random moments", `cd /tmp/h; mkfifo /tmp/p; exec 5<> /tmp/p\n${kills}\nrm -rf /tmp/p /tmp/h/*`, "");
		clean("the killed ones", before, await left());

		before = await left();
		// The host runs 64 at a time (ProgServer), and Chromium has address space for 125 memories in a process.
		const many = 60;
		await check(`${many} at a time, all waiting, then all going on`,
			`mkfifo /tmp/p; exec 5<> /tmp/p; w=; i=0; while [ $i -lt ${many} ]; do $W/calls.wasm copy 1 < /tmp/p > /tmp/o.$i & w="$w $!"; i=$((i+1)); done; waits $w; pidof calls.wasm | wc -w; head -c 4000 /dev/zero | tr '\\0' x >&5; n=0; until [ $(cat /tmp/o.* | wc -c) = 4000 ] || [ $n = 200 ]; do n=$((n+1)); sleep 0.1; done; ` +
			"cat /tmp/o.* | wc -c; exec 5>&-; kill -9 $(jobs -p) 2> /dev/null; wait; rm /tmp/p /tmp/o.*", `${many}\n4000\n`);
		clean(`${many} at a time`, before, await left());
		// Each of these has up to 4 GiB, of which it writes a byte in every 64 KiB.
		before = await left();
		const had = rss();
		await check("memories of 4 GiB, five at a time", "for i in 1 2 3 4 5; do $W/hostile.wasm max & done; wait", "65536 pages\n".repeat(5));
		clean("those", before, await left());
		// No worker that had such a memory waits for the next program with it: nobody calls its V8's gc().
		await check("two more, one after another", "$W/hostile.wasm max; $W/hostile.wasm max", "65536 pages\n".repeat(2));
		const t1 = performance.now();
		let more: number;
		while ((more = rss() - had) > 100 && performance.now() - t1 < 5000) await sleep(5);
		report("... whose memory the host has back at once", more > 100 && `${more} MiB more after 5 s`);
		console.log(`     after ${Math.round(performance.now() - t1)} ms`);
	}
	if (rounds > 1) clean(`${rounds} rounds`, start, await left());

	// The guest out of memory: the OOM killer called by sysrq, since a guest that really runs out may first thrash for
	// minutes, whatever runs in it.
	const oom = (adj: number, other: number) => `mkfifo /tmp/p; exec 5<> /tmp/p; $W/cat.wasm < /tmp/p > /tmp/o & p=$!; sleep 100 & q=$!; waits $p; echo ${adj} > /proc/$p/oom_score_adj; echo ${other} > /proc/$q/oom_score_adj; echo f > /proc/sysrq-trigger; sleep 0.3;`;
	await check("the OOM killer takes a program that waits", `${oom(1000, 0)} wait $p; echo $?; kill $q; rm /tmp/p`, "137\n");
	await check("... or another process, and the program goes on", `${oom(-1000, 1000)} wait $q; echo $?; echo data >&5; got /tmp/o; kill $p; wait $p; echo $?; rm /tmp/p`, "137\ndata\n143\n");
	await check("a program fills a file system: an error",
		"mount -t tmpfs -o size=200m t /mnt; $W/calls.wasm copy 1000000 < /dev/zero > /mnt/x; echo $?; wc -c < /mnt/x; umount /mnt", "1\n209715200\n");

	const spinning = (adj: number, other: number) => `$W/loop.wasm 6000000000 > /tmp/got & p=$!; sleep 100 & q=$!; started $p; echo ${adj} > /proc/$p/oom_score_adj; echo ${other} > /proc/$q/oom_score_adj; echo f > /proc/sysrq-trigger; sleep 0.3;`;
	await check("the OOM killer takes one that computes", `${spinning(1000, 0)} wait $p; echo $?; kill $q`, "137\n");
	await check("... or another process, and it goes on", `${spinning(-1000, 1000)} wait $q; echo $?; wait $p; echo $?; $W/loop.wasm 6000000000 | cmp - /tmp/got`, "137\n0\n");
	{
		const limit = Number(process.env.WORST ?? 60);
		/** Lateness at the 99th percentile and at most (us), samples, and the status; then what it said. */
		const late = async (cmd: string) => {
			const [numbers, said] = (await sh(`${oneCpu} ${cmd} > /tmp/said 2>&1 & p=$!; $W/wake 3000 $p; kill -9 $p 2> /dev/null; pkill -9 -u nobody; wait $p; echo $?; echo; head -c 300 /tmp/said`, 60)).stdout.split("\n\n");
			return { n: numbers!.trim().split(/\s+/).map(Number), said: said ?? "" };
		};
		await sh("cp -r $W/attacks /tmp/attacks"); // nobody does not get into /root
		const ms = (us: number) => (us / 1000).toFixed(1);
		let alone = Infinity;
		for (const [name, cmd] of [["nothing", "sleep 3"], ["an aarch64 process", "$W/loop.a64 1000000000000"]] as const) {
			const [p99, max] = (await late(cmd)).n;
			alone = Math.min(alone, max! / 1000);
			console.log(`     beside ${name} a process wakes ${ms(p99!)} ms late (99 %), ${ms(max!)} at most`);
		}
		/** The best of three: the host's load is not in each of them, what the attack does is. */
		const least = async (cmd: string) => {
			let r = await late(cmd);
			for (let i = 0; i < 2 && !(r.n[1]! / 1000 < limit + alone); i++) {
				const again = await late(cmd);
				if (!(again.n[1]! >= r.n[1]!)) r = again;
			}
			return r;
		};
		for (const [i, a] of attacks.entries()) {
			const name = `attack by nobody: ${a.name}`, before = wasi.stats.started;
			try {
				const { n: [p99, max, n, status], said } = await least(`su nobody -s /bin/sh -c 'KWWASI_RUN=direct-only exec /tmp/attacks/${i}.wasm'`);
				const ran = `${ms(p99!)} ms late (99 %), ${ms(max!)} at most, of ${n}, ends with ${status}`;
				const refused = status === 126 && /: Exec format error\n$/.test(said);
				// One that runs is killed after 3 s, or ends by itself.
				report(`${name}: ${ran}`, (!(max! / 1000 < limit + alone) && "too late") || (refused !== !!a.refused && `refused: ${refused}`) || (status === 126 && !refused && said) || (wasi.stats.started !== before && "it took kwwasi's connection"));
			} catch (e) {
				report(name, e);
				if (/no answer|kernel ended/.test(`${e}`)) throw e;
			}
		}
		// The shim's own work (js/core/prog-shim.wat), with an environment of 1 MB.
		for (const what of ["env", "iov", "path", "name2", "link1", "link2", "clock"]) {
			const { n: [p99, max, n, status], said } = await least(`sh -c 'e=$(head -c 120000 /dev/zero | tr "\\0" a); for i in 1 2 3 4 5 6 7 8; do export E$i=$e; done; KWWASI_RUN=direct-only exec $0 loop ${what}' $W/hostile.wasm`);
			report(`calls that do much without a system call (${what}): ${ms(p99!)} ms late (99 %), ${ms(max!)} at most, of ${n}`, (!(max! / 1000 < limit + alone) && "too late") || (status !== 137 && `ends with ${status}: ${said}`));
		}
		// With several CPUs the kernel's memory is theirs nearly all the time: they give it back when they are killed.
		const has = () => vm.stats().wasmPrograms!;
		for (const t = performance.now(); (has().loaded || has().running) && performance.now() - t < 5000;) await sleep(50);
		report("... and the host has none of them left", (has().loaded || has().running) && JSON.stringify(has()));
		await check("... the guest is well", "pidof -x nothing; $W/hello.wasm | head -1", /hello\.wasm\n$/);
	}

	// Loaded and never run, by nobody: 256 MiB of modules, and twice as many programs as may run.
	for (const [mib, taken] of [[8, 31], [0, 128]] as const) {
		const before = rss();
		await check(`nobody loads modules of ${mib} MiB without end: ${taken} are taken`, `cp $W/load /tmp/load; rm -f /tmp/p /tmp/o; mkfifo /tmp/p; exec 5<> /tmp/p; su nobody -s /bin/sh -c 'exec /tmp/load 200 ${mib}' < /tmp/p > /tmp/o & until [ -s /tmp/o ]; do sleep 0.1; done; cat /tmp/o`, `${taken}: Out of memory\n`);
		const mibs = rss() - before;
		console.log(`     the host has ${mibs} MiB more`);
		// Those modules, the cache's 128 MiB and 128 MiB on their way.
		report("... which cost the host no more than them", mibs > taken * mib + 384 && `${mibs} MiB`);
		await check(`... another program ${mib ? "fits in the rest" : "takes the connection"} meanwhile`, "$W/hello.wasm | head -1", /hello\.wasm\n$/, mib ? 0 : 1);
		await check("... and none once they are gone", "pkill -9 load; while pidof load > /dev/null; do sleep 0.01; done; sleep 0.5; $W/hello.wasm | head -1", /hello\.wasm\n$/);
	}

	// What a shell sees.
	await check("a killed parent, an orphan that goes on", "rm -f /tmp/pid; mkfifo /tmp/p; sh -c '$0/cat.wasm < /tmp/p > /tmp/o & echo $! > /tmp/pid; exec sleep 100' $W & p=$!; exec 5<> /tmp/p; until [ -s /tmp/pid ]; do sleep 0.01; done; waits $(cat /tmp/pid); kill -9 $p; wait $p 2>/dev/null; echo orphan >&5; got /tmp/o; kill -9 $(cat /tmp/pid); rm /tmp/p /tmp/o", /orphan\n$/);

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
	const runs = (name: string) => sh(`until pidof ${name} > /dev/null; do sleep 0.01; done; started $(pidof ${name})`);
	await type("a terminal: Ctrl-Z stops one that computes", "/root/w/loop.wasm 1500000000; echo end=$?\n", /end=\$\?\r\n/);
	await runs("loop.wasm");
	await type("... the shell has the terminal", "\x1a", /Stopped/);
	await type("... jobs", "jobs\n", /Stopped.*loop\.wasm/);
	await type("... bg", "bg\n", /loop\.wasm 1500000000/);
	await type("... fg, and it ends by itself", "fg; echo fg=$?\n", /fg=0\r\n/);
	await type("Ctrl-\\ ends one (131)", "/root/w/cat.wasm\n", /cat\.wasm\r\n/);
	await runs("cat.wasm");
	await type("... the shell goes on", "\x1c", /# /);
	await type("... its status", "echo status=$?\n", /status=131\r\n/);
	await pty.close();

	// The writer has it open, so exec would be ETXTBSY: kwwasi by hand.
	await check("a module changed through a shared mapping, whose times stay: the new one runs", "mount -t tmpfs m /mnt; cp $W/verA.wasm /mnt/v.wasm; $W/mapped /mnt/v.wasm $W/verB.wasm '/usr/lib/kw/kwwasi /mnt/v.wasm v'; umount /mnt", "variant A\nvariant B\n");

	// What cannot run so.
	await check("wasi-threads: over kwwasi's connection", "cd /; $W/threads.wasm exit; echo $?", "7\n", 1);
	await check("KWWASI_RUN=direct-only: an error instead", "KWWASI_RUN=direct-only $W/threads.wasm exit; echo $?", "kwwasi: /root/w/threads.wasm: Exec format error\n126\n");
	await check("KWWASI_RUN empty: as unset", "KWWASI_RUN= $W/loop.wasm 10 > /dev/null; echo $?", "0\n");
	await check("KWWASI_RUN with a value it does not have", "for r in worker VSOCK; do KWWASI_RUN=$r $W/loop.wasm 10 2>&1; echo $?; done",
		["worker", "VSOCK"].map((r) => `kwwasi: KWWASI_RUN=${r}: not direct, direct-only or vsock\n126\n`).join(""));
	await check("KWWASI_RUN=vsock", "KWWASI_RUN=vsock $W/loop.wasm 10 > /dev/null; echo $?", "0\n", 1);
	await check("arguments that leave the window no room for them: kwwasi's connection has it", "a=$(head -c 130000 /dev/zero | tr '\\0' a); $W/hello.wasm $a $a $a $a $a $a $a $a $a $a $a $a | wc -c", /^15601\d\d\n$/);
	await check("any user", "cp $W/cat.wasm /tmp/c.wasm; su nobody -s /bin/sh -c 'id -un; /tmp/c.wasm /etc/hostname > /dev/null; echo $?; /tmp/c.wasm /etc/shadow; echo $?'", /^nobody\n0\n.*Permission denied\n1\n$/);
	await check("descriptors: the caller's stay, but close-on-exec ones", "mkfifo /tmp/p; exec 5<> /tmp/p; $W/cat.wasm < /tmp/p 7< /etc/hostname & p=$!; waits $p; ls /proc/$p/fd | tr '\\n' ' '; kill $p; rm /tmp/p", "0 1 2 3 5 7 ");
	vm.stop();
	await vm.exited;

	// Without the device.
	const other = await createKernel({ kernel, distro, worker, cpus, wasmPrograms: false, log: () => {} });
	const server = serveWasiPrograms(other.vsock!);
	await other.exec("sh", ["-c", "cat > /tmp/hello.wasm; chmod 755 /tmp/hello.wasm"], { user: "root", input: readFileSync(path.join(dir, "hello.wasm")) });
	const r = await other.exec("sh", ["-c", "ls /dev/kwprog 2> /dev/null; cat /proc/sys/fs/binfmt_misc/wasi | grep interpreter; /tmp/hello.wasm | head -1"], { user: "root" });
	report("no device: every program over kwwasi's connection", (r.stdout !== "interpreter /usr/lib/kw/kwwasi\nargv[0]=/tmp/hello.wasm\n" || server.stats.started !== 1) && JSON.stringify([r, server.stats]));
	other.stop();
	await other.exited;

} catch (e) {
	report("the test itself", (e as Error)?.stack ?? e);
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
