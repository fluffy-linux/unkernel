// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Prototype check of WebAssembly programs that run on their task's own stack
// in the kernel (/dev/kwprog; js/core/prog.ts, guest/src/kwprog.c), on
// Alpine. Builds the carrier and the test programs in test/wasi/ with zig
// and mounts them in the guest.
//
//   node test/wasm-programs.ts [--worker]     the kernel in a worker
//   UNKERNEL_TEST_CPUS=n ...        CPUs (default 1; more: the SMP kernel)
//   UNKERNEL_TEST_KERNEL=path ...   another bundle instead of the bundled kernel
//   UNKERNEL_TEST_DISTRO_DIR=dir    where alpine.erofs is (default vendor/build/distro)
//   ZIG=path                        zig 0.16
//
// Exit 0 when every check passes: arguments, files and exit statuses; that
// other processes run while a program waits for its stdin, and beside one
// that computes and polls; that one which computes without a call is
// preempted (another process's timers and the console beside it, half of the
// CPU to each of two, kill -9) and has the results it has in Node; kills (waiting, computing, one that catches every
// exception); traps, a recursion without end among them, with system calls
// at every depth; refusals; snapshots refused while a program runs. It
// prints what a stat() costs, here and through kwwasi, on the same machine, and
// how late a process wakes beside a program and beside arm64 code.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { WASI } from "node:wasi";
import { createKernel, nodeFs, serveWasiPrograms, type KernelInstance } from "../js/node.ts";
import { ProgHost } from "../js/core/prog.ts";
import { TRAP, v8 } from "./wasi/engines.ts";
import { STARTED } from "./wasi/guest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.log(`FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const worker = process.argv.includes("--worker"), cpus = Number(process.env.UNKERNEL_TEST_CPUS) || undefined;
const zig = process.env.ZIG ?? "zig";
const wasmAs = path.join(root, "vendor/toolchain/binaryen/bin/wasm-as");

// The embedded shim is what its source makes.
execFileSync(process.execPath, [path.join(root, "js/core/prog-shim.build.mjs"), "--check", wasmAs], { stdio: "inherit" });

const dir = mkdtempSync(path.join(tmpdir(), "kwprog-"));
const cc = (target: string, src: string, out: string) =>
	execFileSync(zig, ["cc", "-target", target, "-O2", "-s", ...(target.startsWith("aarch64") ? ["-mcpu=generic", "-static"] : ["-mcpu=generic+bulk_memory+bulk_memory_opt"]), "-o", path.join(dir, out), path.join(root, src)]);
cc("aarch64-linux-musl", "guest/src/kwprog.c", "kwprog");
cc("aarch64-linux-musl", "guest/src/kwwasi.c", "kwwasi");
cc("aarch64-linux-musl", "test/wasi/latency.c", "latency");
for (const t of ["hello", "cat", "calls", "prog", "compute"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);
writeFileSync(path.join(dir, "features.wat"), readFileSync(path.join(root, "test/wasi/features.wat"), "utf8").replace(/;;@legacy[^]*?;;@end/, ""));
execFileSync(wasmAs, [path.join(dir, "features.wat"), "-all", "--disable-custom-descriptors", "-o", path.join(dir, "features.wasm")]);
execFileSync(wasmAs, [path.join(root, "test/wasi/catch.wat"), "--enable-exception-handling", "-o", path.join(dir, "catch.wasm")]);
writeFileSync(path.join(dir, "bad.wasm"), "not a module");
// (import "env" "f" (func)), and an empty _start.
writeFileSync(path.join(dir, "import.wasm"), Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 9, 1, 3, 101, 110, 118, 1, 102, 0, 0,
	3, 2, 1, 0, 7, 10, 1, 6, 95, 115, 116, 97, 114, 116, 0, 1, 10, 4, 1, 2, 0, 11]));

const hostLog: string[] = [];
const boot = (opts: object = {}): Promise<KernelInstance> => createKernel({
	kernel, distro, worker, cpus, log: (m: string) => hostLog.push(m),
	mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } }, ...opts,
}) as Promise<KernelInstance>;
let vm = await boot();
serveWasiPrograms(vm.vsock!);

let failed = 0;
const pass = (name: string) => console.log(`ok   ${name}`);
const fail = (name: string, why: unknown) => {
	failed++;
	console.log(`FAIL ${name}: ${(why as Error)?.message ?? why}`);
};
/** A command in the guest, as root, with `P` (kwprog) and `W` (the programs) set. Fails when the kernel ends or takes 60 s. */
async function sh(cmd: string, input?: string) {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			vm.exec("sh", ["-c", `${STARTED} W=/root/w; P=$W/kwprog; ${cmd}`], { user: "root", input }),
			vm.exited.then((r) => { throw new Error(`the kernel ended: ${r.reason}\n${hostLog.slice(-12).join("\n")}`); }),
			new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error("no answer in 60 s")), 60000))),
		]);
	} finally {
		clearTimeout(timer);
	}
}
async function check(name: string, cmd: string, want: { stdout?: string | RegExp; stderr?: RegExp; code?: number }, input?: string) {
	try {
		const r = await sh(cmd, input);
		if (typeof want.stdout === "string") assert.equal(r.stdout, want.stdout, r.stderr);
		else if (want.stdout) assert.match(r.stdout, want.stdout, r.stderr);
		if (want.stderr) assert.match(r.stderr, want.stderr);
		assert.equal(r.exitCode, want.code ?? 0, r.stderr);
		pass(name);
		return r;
	} catch (e) {
		fail(name, e);
	}
}
const HELLO = "argv[0]=/root/w/hello.wasm\nargv[1]=again\nKW_GREETING=(unset)\ngetcwd=/\n";
/** The kernel is well and runs another program. */
const healthy = (after: string) => check(`a program runs after ${after}`, "$P $W/hello.wasm again", { stdout: HELLO, code: 42 });

/** What the kernel sends the host is bounded: modules not compiled yet, and it takes more once they are freed. */
function pendingCheck() {
	const chunk = 8 << 20, memory = { buffer: new ArrayBuffer(chunk) } as WebAssembly.Memory;
	const host = new ProgHost({ memory: () => memory, log: () => {}, enabled: true, supported: () => true, raise: () => {}, send: () => false, others: () => [] });
	const { wasm_prog_compile: send, wasm_prog_free: free } = host.imports() as Record<string, (...a: unknown[]) => number>;
	let taken = 0;
	while (taken < 100 && !send!(1 + taken % 4, 0n, BigInt(chunk), 1)) taken++;
	const full = send!(5, 0n, BigInt(chunk), 1);
	for (let id = 1; id <= 5; id++) free!(id);
	const after = send!(6, 0n, BigInt(chunk), 1);
	assert.deepEqual([taken, full, after], [16, -12, 0]);
	free!(6);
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

try {
	try {
		pendingCheck();
		pass("at most 128 MiB of modules wait for their compilation");
	} catch (e) {
		fail("at most 128 MiB of modules wait for their compilation", e);
	}
	await check("setup", "cp -r /mnt/kw /root/w && ls /dev/kwprog", { stdout: "/dev/kwprog\n" });
	await check("argv, env, exit status", "KW_GREETING=hola $P $W/hello.wasm one 'two words'",
		{ stdout: "argv[0]=/root/w/hello.wasm\nargv[1]=one\nargv[2]=two words\nKW_GREETING=hola\ngetcwd=/\n", code: 43 });
	await check("arguments larger than the default window", "a=$(head -c 100000 /dev/zero | tr '\\0' a); b=$(head -c 100000 /dev/zero | tr '\\0' b); X=$a $P $W/hello.wasm $b | wc -c",
		{ stdout: /^1000\d\d\n$/ });
	await check("a file", "$P $W/cat.wasm /etc/alpine-release | cmp - /etc/alpine-release", {});
	await check("a missing file", "$P $W/cat.wasm /nope", { stderr: /nope: No such file or directory/, code: 1 });
	await check("stdin from the host", "$P $W/cat.wasm", { stdout: "from the host\n" }, "from the host\n");
	await check("many small writes", "$P $W/calls.wasm write 1000 | wc -c", { stdout: "1000\n" });
	await check("reads and writes larger than the window",
		"head -c 3000000 /dev/urandom > /tmp/big; $P $W/calls.wasm copy 4000000 < /tmp/big | cmp - /tmp/big && $P $W/calls.wasm copy 4000000 < /tmp/big > /tmp/big2 && cmp /tmp/big /tmp/big2", {});
	await check("writes from a memory that grew", "$P $W/prog.wasm grow | tr -d g | wc -c; $P $W/prog.wasm grow | wc -c", { stdout: "0\n8388608\n" });
	await check("SIGPIPE", "$P $W/cat.wasm /dev/zero | head -c 100000 | wc -c", { stdout: "100000\n" });
	await check("a pipeline of two programs", "$P $W/cat.wasm /etc/os-release | $P $W/cat.wasm | cmp - /etc/os-release", {});

	// 1. What a stat() costs: the same program both ways, the difference of two counts.
	const perCall = async (run: string, few: number, many: number) => {
		const timed = async (n: number) => {
			let best = Infinity;
			for (let i = 0; i < 3; i++) {
				const t = performance.now();
				const r = await sh(`${run} ${n} /etc/hostname`);
				best = Math.min(best, performance.now() - t);
				assert.equal(r.exitCode, 0, r.stderr);
			}
			return best;
		};
		return (await timed(many) - await timed(few)) * 1e6 / (many - few);
	};
	const direct = await perCall("$P $W/calls.wasm stat", 200000, 1000000);
	const kwwasi = await perCall("KWWASI_RUN=worker $W/kwwasi $W/calls.wasm calls.wasm stat", 5000, 25000);
	console.log(`     stat(): ${direct.toFixed(0)} ns on the task's stack, ${kwwasi.toFixed(0)} ns through kwwasi`);
	const most = Math.max(2000, kwwasi / 10); // a slow or loaded host
	if (direct < most) pass("a stat() takes less than 2 us, or a tenth of kwwasi's");
	else fail("a stat() takes less than 2 us, or a tenth of kwwasi's", `${direct.toFixed(0)} ns`);
	const n = direct < 10000 ? 1000000 : 10000; // an engine without its JIT
	const own = await sh(`for b in 'stat ${n} /etc/hostname' 'clock ${n}' 'poll ${n}'; do echo $b $($P $W/prog.wasm bench $b 2>&1); done; echo write ${n} $($P $W/prog.wasm bench write ${n} 2>&1 >/dev/null)`);
	console.log(own.stdout.replace(/^/gm, "     as the program times it: ").trimEnd().replace(/\n {5}as.*$/, ""));

	// 2. A program that waits lets others run: the loop ends before the program's input comes.
	await check("a read() of an empty pipe lets another process run",
		"mkfifo /tmp/f; $P $W/cat.wasm < /tmp/f > /tmp/out & exec 5> /tmp/f; waits $!; n=0; while [ $n -lt 100000 ]; do n=$((n+1)); done; " +
		"echo counted, out has $(wc -c < /tmp/out); echo data >&5; exec 5>&-; wait $!; cat /tmp/out; rm /tmp/f", { stdout: "counted, out has 0\ndata\n" });
	await check("beside a program that computes and polls, timers and other processes go on",
		// The sleep: at most 0.15 s longer than one before.
		"read c x < /proc/uptime; sleep 0.3; read d x < /proc/uptime; $P $W/prog.wasm spin 4000 & p=$!; started $p; read a x < /proc/uptime; sleep 0.3; read b x < /proc/uptime; n=0; while [ $n -lt 20000 ]; do n=$((n+1)); done; kill -0 $p && echo counted; wait $p; echo $? $((${b%.*}${b#*.} - ${a%.*}${a#*.} < ${d%.*}${d#*.} - ${c%.*}${c#*.} + 15))",
		{ stdout: "counted\n0 1\n" });
	await check("two programs that poll share the CPU", "$P $W/prog.wasm spin 300 & $P $W/prog.wasm spin 300; wait $!; echo $?", { stdout: "0\n" });

	// 3. Programs that compute without a call are preempted (js/core/prog-preempt.ts) as arm64 code is.
	const beside = async (hog: string): Promise<number[]> => {
		const r = await sh(`${hog} > /dev/null 2>&1 & p=$!; ${hog.startsWith("$P") ? "started $p;" : ""} sleep 0.3; $W/latency 500 1000; kill -9 $p; wait $p; echo $?`);
		const m = /^(\d+) (\d+) (\d+)\n137\n$/.exec(r.stdout);
		assert.ok(m, `${hog}: ${r.stdout}${r.stderr}`);
		console.log(`     a 1 ms sleep beside ${hog.replace(/\$\w+\//g, "")} ends late by ${m[1]} us (median), ${m[2]} us (p99), ${m[3]} us (max)`);
		return m.slice(1).map(Number);
	};
	try {
		const native = await beside("$W/latency hog");
		for (const hog of ["forever", "recurse", "chase 100000", "sort 100000", "words 100000", "fill 64 1000000", "copy 1000 1000000"]) {
			const own = await beside(`$P $W/compute.wasm ${hog}`);
			assert.ok(own[1]! <= Math.max(native[1]! * 2, 10000), `${hog}: ${own}, native: ${native}`);
		}
		pass("beside a program that computes without a call, a process wakes in time, and kill -9 ends it");
	} catch (e) {
		fail("beside a program that computes without a call, a process wakes in time, and kill -9 ends it", e);
	}
	await check("half of the CPU each, to a program that computes and to arm64 code",
		"$P $W/compute.wasm forever & a=$!; started $a; $W/latency hog & b=$!; sleep 2; x=$(cut -d' ' -f14 /proc/$a/stat); y=$(cut -d' ' -f14 /proc/$b/stat); kill -9 $a $b; wait; echo $x $y >&2; [ $((x*10)) -gt $((y*7)) ] && [ $((y*10)) -gt $((x*7)) ]", {});
	{
		// From the host's side: what it types comes back while the program computes.
		const answers = async () => {
			const took: number[] = [];
			for (let i = 0; i < 20; i++) {
				const t = performance.now();
				const r = await sh("cat", `line ${i}\n`);
				assert.equal(r.stdout, `line ${i}\n`);
				took.push(performance.now() - t);
			}
			return took.sort((a, b) => a - b);
		};
		const most = Math.max(200, 10 * (await answers())[10]!); // a loaded host
		const hog = sh("exec $P $W/compute.wasm forever");
		await sh("until pidof kwprog > /dev/null; do sleep 0.01; done; started $(pidof kwprog)");
		const took = await answers();
		const name = "beside a program that computes, a command answers its input at once";
		console.log(`     a cat run from the host beside it: ${took[10]!.toFixed(0)} ms (median), ${took[19]!.toFixed(0)} ms (max)`);
		if (took[10]! < most) pass(name);
		else fail(name, `${took}`);
		await check("kill -9 of a program that computes without a call", "killall -9 kwprog", {});
		const t = performance.now(), { exitCode } = await hog;
		if (exitCode !== 0 && performance.now() - t < most) pass("it ends at once");
		else fail("it ends at once", `${exitCode} after ${performance.now() - t} ms`);
	}
	{
		// What the rewriter adds changes nothing.
		const plain = (name: string): string => {
			const out = path.join(dir, `${name}.out`), fd = openSync(out, "w");
			const wasi = new WASI({ version: "preview1", args: [name], stdout: fd, stderr: openSync("/dev/null", "w"), returnOnExit: true });
			wasi.start(new WebAssembly.Instance(new WebAssembly.Module(readFileSync(path.join(dir, `${name}.wasm`))), wasi.getImportObject() as WebAssembly.Imports));
			closeSync(fd);
			return readFileSync(out, "utf8");
		};
		await check("results of computing are what they are without preemption", "$P $W/compute.wasm", { stdout: plain("compute") });
		await check("tail calls, exceptions, SIMD, atomics, multi-value, GC, bulk memory: too", "$P $W/features.wasm", { stdout: plain("features") });
	}

	// 4. Kills.
	const waiting = "[ -p /tmp/w ] || mkfifo /tmp/w; exec 6<> /tmp/w; $P $W/cat.wasm < /tmp/w & p=$!; waits $p";
	const gone = "sleep 0.05; [ ! -e /proc/$p ] || echo still there";
	await check("kill -9 while it waits in read()", `${waiting}; kill -9 $p; wait $p; echo $?; ${gone}`, { stdout: "137\n" });
	await healthy("that");
	await check("SIGTERM while it waits in read()", `${waiting}; kill $p; wait $p; echo $?; ${gone}`, { stdout: "143\n" });
	await check("kill -9 while it computes and polls", `$P $W/prog.wasm spin 100000 & p=$!; started $p; kill -9 $p; wait $p; echo $?; ${gone}`, { stdout: "137\n" });
	await check("kill -9 of one that catches every exception",
		`mkfifo /tmp/f; $P $W/catch.wasm < /tmp/f > /tmp/out & p=$!; exec 5> /tmp/f; waits $p; echo x >&5; sleep 0.1; waits $p; kill -9 $p; wait $p; echo $?; exec 5>&-; rm /tmp/f; ${gone}; cat /tmp/out`, { stdout: "137\n" });
	await check("SIGSTOP and SIGCONT while it waits in read()",
		"mkfifo /tmp/f; $P $W/cat.wasm < /tmp/f & p=$!; exec 5> /tmp/f; waits $p; kill -STOP $p; sleep 0.1; grep State /proc/$p/status; kill -CONT $p; echo data >&5; exec 5>&-; wait $p; echo $?; rm /tmp/f",
		{ stdout: /^State:\tT \(stopped\)\ndata\n0\n$/ });
	await healthy("the kills");

	// 5. Traps end the program alone.
	for (const [how, stderr] of [["trap", TRAP.unreachable], ["oob", TRAP.bounds], ["div", TRAP.division],
		...["deep", "deep stat /etc/hostname", "deep stat /proc/self/status", "deep write > /tmp/out"].map((how) => [how, TRAP.stack])] as [string, string][])
		await check(`a program's trap: ${how}`, `$P $W/prog.wasm ${how}; exit $?`, { code: 134, stderr: new RegExp(`^kwwasi: /root/w/prog.wasm: ${stderr}\n$`) });
	// exit_group() (all of do_exit()) at depths up to where the stack ends, which in other engines than V8 is not
	// at the same depth every time: there the program may trap, but not the kernel.
	await check("an exit from any depth of the stack",
		"lo=0; hi=100000; while [ $((hi-lo)) -gt 1 ]; do m=$(((lo+hi)/2)); $P $W/prog.wasm deep exit $m 2>/dev/null; case $? in 7) lo=$m;; 134) hi=$m;; *) echo bad;; esac; done; " +
		`n=$((lo-60)); while [ $n -lt $lo ]; do $P $W/prog.wasm deep exit $n; case $? in ${v8 ? "7" : "7|134"}) ;; *) echo bad $n;; esac; n=$((n+1)); done 2> /dev/null; echo ok`, { stdout: "ok\n" });
	await healthy("the traps");

	// 6. What is refused.
	await check("not a module", "$P $W/bad.wasm", { stderr: /Exec format error/, code: 126 });
	await check("a module with imports this has not", "$P $W/import.wasm", { stderr: /Exec format error/, code: 126 });
	await check("any user", "cp $P $W/hello.wasm /tmp/; chmod 755 /tmp/kwprog /tmp/hello.wasm; su nobody -s /bin/sh -c '/tmp/kwprog /tmp/hello.wasm again'", { stdout: HELLO.replace("root/w", "tmp"), code: 42 });
	// Each takes a slot of the kernel's function table and an instance.
	await check("200 programs, one after another", "i=0; while [ $i -lt 200 ]; do $P $W/hello.wasm again > /tmp/out; [ $? = 42 ] || echo bad; i=$((i+1)); done; cat /tmp/out", { stdout: HELLO });
	await check("100 at a time",
		'mkfifo /tmp/f; exec 5<> /tmp/f; w=; i=0; while [ $i -lt 100 ]; do $P $W/cat.wasm < /tmp/f & w="$w $!"; i=$((i+1)); done; waits $w; pidof kwprog | wc -w; killall -9 kwprog; wait; rm /tmp/f; $P $W/hello.wasm again',
		{ stdout: `100\n${HELLO}`, code: 42 });

	// 7. A running program's state is on its stack: no snapshot.
	const bg = await sh("mkfifo /tmp/s; $P $W/cat.wasm < /tmp/s > /tmp/out 2>&1 & p=$!; echo $p; exec 5<> /tmp/s; waits $p; sleep 1000 <&5 >/dev/null 2>&1 &");
	const t = performance.now();
	await vm.snapshot().then(() => fail("a snapshot is refused while a program runs", "it was taken"),
		(e: Error) => /kwprog/.test(e.message) && performance.now() - t < 1000 ? pass(`a snapshot is refused while a program runs (${e.message})`) : fail("a snapshot is refused while a program runs", e));
	await check("the program goes on after that", `echo still > /tmp/s; sleep 0.1; cat /tmp/out; kill -9 ${bg.stdout.trim()}`, { stdout: "still\n" });
	await healthy("the refused snapshot");
	const snap = await vm.snapshot({ stop: true });
	vm = await boot({ restore: snap });
	await healthy("a restore");
	const { exitCode, stdout } = await sh("$W/hello.wasm again");
	if (exitCode === 42 && stdout === HELLO) pass("a program run by its name, with nothing said about programs and no server for them");
	else fail("a program run by its name, with nothing said about programs and no server for them", JSON.stringify([exitCode, stdout]));
	const on = await vm.snapshot({ stop: true });
	vm = await boot({ restore: on, wasmPrograms: false });
	await check("a snapshot of a guest with the device where programs are off: none runs so", "$P $W/hello.wasm", { stderr: /kwprog: .*hello\.wasm: /, code: 126 });
	const server = serveWasiPrograms(vm.vsock!);
	await check("... and one run by its name runs in a worker", "$W/hello.wasm again", { stdout: HELLO, code: 42 });
	if (server.stats.started !== 1) fail("... in a worker", JSON.stringify(server.stats));
	vm.stop();
	await vm.exited;
	vm = await boot({ restore: on });

	// 8. The machine stops with a program on a stack.
	await sh("sleep 1000 | $P $W/cat.wasm > /dev/null 2>&1 & waits $!");
	vm.stop();
	const end = await vm.exited;
	assert.equal(end.kind, "stopped");
	await new Promise((r) => setTimeout(r, 50));
	pass("the machine stops with a program waiting");

	vm = await boot({ wasmPrograms: false });
	await check("no device with wasmPrograms: false", "/mnt/kw/kwprog /mnt/kw/hello.wasm", { stderr: /\/dev\/kwprog: No such file or directory/, code: 126 });
	vm.stop();
} catch (e) {
	fail("the test itself", (e as Error)?.stack ?? e);
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
