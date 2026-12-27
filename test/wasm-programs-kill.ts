// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Served WebAssembly programs (KWWASI_RUN=serve; js/core/prog-serve.ts) that
// are started and killed at random moments on every CPU, on Alpine: a
// program's worker has the kernel's memory, and must not write to its pages
// once they are free.
//
//   node [--expose-gc] test/wasm-programs-kill.ts [--worker] [KILLS]
//   KILLS                       how many programs (default 2000)
//   UNKERNEL_TEST_CPUS=n ...    CPUs (default 4)
//   UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR, ZIG: as wasm-programs.ts.
//     With a kernel that has CONFIG_PAGE_POISONING (the shipped ones do not)
//     every page is checked, when it is taken again, for writes since it was
//     freed.
//
// Exit 0 when every check passes: each program ended by its signal, or a few by
// themselves before it, most in the middle of large reads and writes; files that are written and compared all the
// while are whole; the guest's log has no warning; and nothing is left of the
// programs, on the host (threads) or in the guest (memory, processes).
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STARTED } from "./wasi/guest.ts";
import { preload, Threads } from "./wasi/threads.ts";

const worker = process.argv.includes("--worker"), cpus = Number(process.env.UNKERNEL_TEST_CPUS) || 4;
if (worker) preload();
const { createKernel, nodeFs } = await import("../js/node.ts");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.log(`FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const kills = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 2000);
const dir = mkdtempSync(path.join(tmpdir(), "kwkill-"));
const cc = (target: string, src: string, out: string) => execFileSync(process.env.ZIG ?? "zig", ["cc", "-target", target, "-O2", "-s",
	...(target.startsWith("aarch64") ? ["-mcpu=generic", "-static"] : ["-mcpu=generic+bulk_memory+bulk_memory_opt"]), "-o", path.join(dir, out), path.join(root, src)]);
cc("aarch64-linux-musl", "guest/src/kwwasi.c", "kwwasi");
for (const t of ["hello", "cat", "calls", "loop"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);

let failed = 0;
const report = (name: string, bad?: unknown) => {
	if (bad) failed++;
	console.log(bad ? `FAIL ${name}: ${(bad as Error)?.message ?? bad}` : `ok   ${name}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const all = new Threads(worker), hostLog: string[] = [];
const vm = await createKernel({
	kernel, distro, worker, cpus, cmdline: "console=hvc0 rdinit=/init page_poison=1", log: (m: string) => hostLog.push(m), mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } },
});
async function sh(cmd: string, seconds = 60): Promise<string> {
	let timer: NodeJS.Timeout | undefined;
	try {
		const r = await Promise.race([
			vm.exec("sh", ["-c", `${STARTED} W=/root/w; S() { f=$1; shift; KWWASI_RUN=serve-only exec $W/kwwasi $W/$f $f "$@"; }; ${cmd}`], { user: "root" }),
			vm.exited.then((r) => { throw new Error(`the kernel ended: ${r.reason}\n${hostLog.slice(-12).join("\n")}`); }),
			new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${seconds} s\n${hostLog.slice(-5).join("\n")}`)), seconds * 1000))),
		]);
		return r.stdout + r.stderr.replace(/^(Killed|Terminated)\n/gm, "");
	} finally {
		clearTimeout(timer);
	}
}
const threads = () => [...all.live].filter((t) => t.threadName === "unkernel-wasi").length;
/** Processes without the kernel's workers, which come and go; free pages with those on the CPUs' own lists, which hold up to 150 MiB for a while. */
async function left() {
	const [procs, kib] = (await sh("echo 3 > /proc/sys/vm/drop_caches; sleep 0.5; cat /proc/[0-9]*/comm 2> /dev/null | grep -vc '^kworker/'; cat /proc/meminfo /proc/zoneinfo | awk '/^MemFree/ { n += $2 } / count:/ { n += $2 * 4 } END { print n }'")).split("\n").map(Number);
	return { procs: procs!, memMiB: Math.round(kib! / 1024) };
}

/** What the programs do; $A: arguments of 960 KB, for a window of 2 MiB, which is copied for longer. */
const WHAT = [
	"calls.wasm copy 4000000 < /dev/zero", "cat.wasm < /tmp/q", "calls.wasm rate 1000000 /tmp/r/LANE", "calls.wasm copy 4000000 $A < /dev/zero",
	"calls.wasm copy 4000000 $A < /tmp/big", "loop.wasm 1000000000000", "calls.wasm write 1000000000", "calls.wasm stat 1000000000 /etc/hostname",
];
function lane(n: number, count: number): string {
	const each = Array.from({ length: count }, (_, i) => {
		const signal = i % 4 ? 9 : 15, ms = Math.random() * (i % 2 ? 60 : 15), what = WHAT[(i + n) % WHAT.length]!, ends = /rate|big/.test(what);
		return `(S ${what.replace("LANE", `${n}`)}) > /dev/null 2>&1 & p=$!; ${i % 3 && !ends ? "started $p;" : ""} sleep ${(ms / 1000).toFixed(4)}; kill -${signal} $p 2> /dev/null; wait $p; case $? in ${128 + signal}) ;; ${ends ? "0) echo ended;; " : ""}*) echo ${n}.${i} failed;; esac`;
	}).join("\n");
	return `(\n${each}\n) &`;
}

try {
	await sh("cp -r /mnt/kw /root/w; mkdir -p /tmp/r /tmp/c; mount -t tmpfs r /tmp/r; mount -t tmpfs c /tmp/c; mkfifo /tmp/q; head -c 100000000 /dev/zero > /tmp/big; n=0; while [ $(nproc) -lt " + cpus + " ] && [ $n -lt 100 ]; do sleep 0.1; n=$((n+1)); done");
	report("every CPU is up", (await sh("nproc")).trim() === `${cpus}` ? undefined : "no");
	const poison = (await sh("dmesg | grep -c 'Unknown kernel command line.*page_poison'")).trim() === "0";
	console.log(`     ${cpus} CPUs, ${worker ? "in a worker" : "inline"}, load ${loadavg()[0]!.toFixed(0)}${poison ? ", freed pages are checked" : ""}`);
	const batch = (count: number) => {
		const lanes = cpus * 2, a = "a=$(head -c 120000 /dev/zero | tr '\\0' a); A=\"$a $a $a $a $a $a $a $a\"; exec 5<> /tmp/q;";
		// A file: it is too long for a command.
		writeFileSync(path.join(dir, `${count}.sh`), `${a} while [ ! -e /tmp/stop ]; do head -c 6000000 /dev/urandom > /tmp/c/a; cp /tmp/c/a /tmp/c/b; cat /tmp/c/b > /tmp/c/d; cmp /tmp/c/a /tmp/c/d || echo corrupt; rm /tmp/c/*; done & c=$!
${Array.from({ length: lanes }, (_, n) => `${lane(n, Math.ceil(count / lanes))} l="$l $!"`).join("\n")}
wait $l; echo > /tmp/stop; wait $c; rm -f /tmp/stop /tmp/r/*; echo done`);
		return sh(`. /mnt/kw/${count}.sh`, 1500);
	};
	// What the first ones leave for good: caches, idle threads.
	await batch(100);
	const before = await left(), t = performance.now();
	const said = await batch(kills), out = said.replace(/^ended\n/gm, ""), ended = said.split("ended\n").length - 1;
	report("few ended by themselves before that", ended > kills / 10 ? `${ended} of ${kills}` : undefined);
	report(`${kills} programs killed at random moments (${ended} had ended), ${cpus * 2} at a time, beside files that stay whole`, out !== "done\n" && out.slice(0, 1000));
	console.log(`     in ${((performance.now() - t) / 1000).toFixed(0)} s, load ${loadavg()[0]!.toFixed(0)}`);
	await sleep(1100);
	const s = () => vm.stats().wasmPrograms!;
	for (const t = performance.now(); (s().serving || s().loaded || threads() > s().idle) && performance.now() - t < 5000;) await sleep(50);
	report("no program is left on the host, and no thread but idle ones", s().serving || s().loaded || threads() !== s().idle ? `${JSON.stringify(s())}, ${threads()} threads` : undefined);
	const after = await left();
	console.log(`     ${JSON.stringify(before)}, then ${JSON.stringify(after)}`);
	report("nothing is left of them in the guest", after.procs > before.procs + 3 || after.memMiB < before.memMiB - 3 ? "see above" : undefined);
	report("a program runs then", /argv\[1\]=x/.test(await sh("(S hello.wasm x)")) ? undefined : "no");
	const log = await sh("dmesg | grep -iE 'WARNING|BUG|bad page|pagealloc|corrupt|list_(add|del)|ODEBUG|Oops|stall.* on CPU|hung|lost the program'");
	report("the guest's log has no warning", log);
	report("the host's log has no trap", hostLog.filter((m) => /trap|fatal|unkernel:/i.test(m)).join("\n"));
	void vm.stop();
	await vm.exited;
} catch (e) {
	report("the test itself", (e as Error)?.stack ?? e);
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
