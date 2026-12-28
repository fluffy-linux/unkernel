// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WebAssembly programs (/dev/kwprog; js/core/prog.ts), whose processes do
// their system calls, with more than one CPU, on Alpine:
//
//   node test/wasm-programs-smp.ts [--worker] [ROUNDS]
//   UNKERNEL_TEST_CPUS=n ...        CPUs (default 4, at least 2)
//   UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR, ZIG: as wasm-programs.ts
//
// Exit 0 when every check passes: programs on each CPU and on all at once
// (calls, traps, deep stacks, kills from another CPU); affinity changes and
// cpusets, which move a running program's process and take effect while one
// starts; one that waits while its CPU runs others; and what other CPUs do
// beside one that computes: page table changes and TLB flushes of their own
// and of its address space, RCU grace periods, and what needs its CPU, none
// of which waits for it; a restored snapshot; ROUNDS (default 1)
// times 300 programs that are killed at random while others change their
// affinity. The guest's log has no warning in the end.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs, type KernelInstance } from "../js/node.ts";
import { TRAP } from "./wasi/engines.ts";
import { STARTED } from "./wasi/guest.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
if (!existsSync(distro)) {
	console.log(`FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const worker = process.argv.includes("--worker"), cpus = Number(process.env.UNKERNEL_TEST_CPUS) || 4;
const rounds = Number(process.argv.slice(2).find((a) => /^\d+$/.test(a)) ?? 1);
if (cpus < 2) {
	console.log("skip: one CPU");
	process.exit(0);
}
const zig = process.env.ZIG ?? "zig";
const dir = mkdtempSync(path.join(tmpdir(), "kwprog-"));
const cc = (target: string, src: string, out: string) =>
	execFileSync(zig, ["cc", "-target", target, "-O2", "-s", ...(target.startsWith("aarch64") ? ["-mcpu=generic", "-static"] : []), "-o", path.join(dir, out), path.join(root, src)]);
cc("aarch64-linux-musl", "guest/src/kwprog.c", "kwprog");
for (const t of ["storm", "taskset"]) cc("aarch64-linux-musl", `test/wasi/${t}.c`, t);
for (const t of ["hello", "cat", "calls", "prog"]) cc("wasm32-wasi", `test/wasi/${t}.c`, `${t}.wasm`);

const hostLog: string[] = [];
const boot = (opts: object = {}): Promise<KernelInstance> => createKernel({
	kernel, distro, worker, cpus, log: (m: string) => hostLog.push(m),
	mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } }, ...opts,
}) as Promise<KernelInstance>;
let vm = await boot();

let failed = 0;
const report = (name: string, bad?: unknown) => {
	if (bad) failed++;
	console.log(bad ? `FAIL ${name}: ${(bad as Error)?.message ?? bad}` : `ok   ${name}`);
};
/** A command in the guest, as root. `cpu PID`: the CPU it is on; `ms`: a clock. */
async function sh(cmd: string, seconds = 60) {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			vm.exec("sh", ["-c", `${STARTED} W=/root/w; P=$W/kwprog; cpu() { cut -d' ' -f39 /proc/$1/stat; }; ms() { read u x < /proc/uptime; echo $((\${u%.*}\${u#*.} * 10)); }; ${cmd}`], { user: "root" }),
			vm.exited.then((r) => { throw new Error(`the kernel ended: ${r.reason}\n${hostLog.slice(-12).join("\n")}`); }),
			new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`no answer in ${seconds} s`)), seconds * 1000))),
		]);
	} finally {
		clearTimeout(timer);
	}
}
async function check(name: string, cmd: string, want: string | RegExp, seconds?: number) {
	try {
		const r = await sh(`{ ${cmd}\n} 2>&1`, seconds), out = (r.stdout + r.stderr).replace(/^(Killed|Terminated)\n/gm, "");
		if (typeof want === "string") assert.equal(out, want);
		else assert.match(out, want);
		report(name);
		return out;
	} catch (e) {
		report(name, e);
	}
}
const last = cpus - 1, all = Array.from({ length: cpus }, (_, i) => i), each = `for c in ${all.join(" ")}; do`;

try {
	await check("every CPU is up", `cp -r /mnt/kw /root/w; cp /mnt/kw/taskset /usr/local/bin/; n=0; while [ $(nproc) -lt ${cpus} ] && [ $n -lt 100 ]; do sleep 0.1; n=$((n+1)); done; nproc`, `${cpus}\n`);

	// 1. On each CPU, and on all of them.
	await check("a program on each CPU", `${each} taskset -c $c $P $W/hello.wasm on $c | sed -n 3p; done`, all.map((c) => `argv[2]=${c}\n`).join(""));
	await check("... stays there", `${each} taskset -c $c $P $W/prog.wasm spin 400 & started $!; [ $(cpu $!) = $c ] || echo $c: $(cpu $!); wait $!; echo $?; done`, "0\n".repeat(cpus));
	await check("... traps, and ends alone", `${each} taskset -c $c $P $W/prog.wasm oob; echo $?; taskset -c $c $P $W/prog.wasm deep stat /etc/hostname; echo $?; done`,
		`kwwasi: /root/w/prog.wasm: ${TRAP.bounds}\n134\nkwwasi: /root/w/prog.wasm: ${TRAP.stack}\n134\n`.repeat(cpus));
	await check("... copies more than its window", `head -c 3000000 /dev/urandom > /tmp/big; ${each} taskset -c $c $P $W/calls.wasm copy 4000000 < /tmp/big | cmp - /tmp/big || echo $c; done`, "");
	await check("on every CPU at once, with system calls and reschedules", `${each} for i in 1 2 3; do taskset -c $c $P $W/calls.wasm stat 200000 /etc/hostname & done; done; wait; echo done`, "done\n");
	const spread = await check("as many as there are CPUs, placed by the scheduler",
		`${each} $P $W/prog.wasm spin 1500 & p="$p $!"; done; started $p; sleep 0.5; for i in $p; do cpu $i; done | sort -n | uniq | wc -l; wait`, /^\d+\n$/);
	console.log(`     they are on ${spread?.trim()} of ${cpus} CPUs`);
	await check("a pipeline from CPU to CPU", `taskset -c 0 $P $W/cat.wasm /tmp/big | taskset -c ${last} $P $W/cat.wasm | taskset -c 1 $P $W/cat.wasm | cmp - /tmp/big && echo same`, "same\n");

	// 2. Affinity: the process moves with its program running.
	const calls = "$P $W/calls.wasm stat 1000000000 /etc/hostname & p=$!; started $p;";
	const on = (cpu: number) => `n=0; until [ $(cpu $p) = ${cpu} ]; do [ $((n+=1)) -lt 200 ] || { echo still on $(cpu $p); break; }; sleep 0.01; done; sleep 0.05; cpu $p`;
	await check("taskset to another CPU, of a program that makes calls: it moves, each time", `taskset -c 1 ${calls} ${all.map((c) => `taskset -cp ${c} $p; taskset -cp $p; ${on(c)};`).join(" ")} kill -9 $p; wait $p; echo $?`,
		all.map((c) => `${c} \n${c}\n`).join("") + "137\n");
	await check("... again and again: no call is lost, none is done twice", `$P $W/calls.wasm write 300000 > /tmp/got & p=$!; started $p; i=0; while taskset -cp $((i%${cpus})) $p 2> /dev/null; do i=$((i+1)); done; wait $p; echo $?; wc -c < /tmp/got; [ $i -gt 20 ] || echo only $i`, "0\n300000\n");
	await check("... of one that waits in read()", `mkfifo /tmp/f; taskset -c 1 $P $W/calls.wasm copy 4000000 < /tmp/f > /tmp/o & p=$!; exec 5<> /tmp/f; waits $p; taskset -cp 0 $p; echo $?; echo data >&5; got /tmp/o; ${on(0)}; kill -9 $p; wait $p; echo $?; rm /tmp/f`, "0\ndata\n0\n137\n");
	await check("... of one that computes: at its next call", `taskset -c 1 $P $W/prog.wasm spin 1000 & p=$!; started $p; taskset -cp 0 $p; echo $?; wait $p; echo $?`, "0\n0\n");
	await check("a cpuset without its CPU: it goes on in there", `mount -t cgroup2 c /sys/fs/cgroup 2> /dev/null; cd /sys/fs/cgroup; echo +cpuset > cgroup.subtree_control; mkdir t; echo 0 > t/cpuset.cpus; taskset -c 1 ${calls} echo $p > t/cgroup.procs; echo $?; ${on(0)}; kill -9 $p; wait $p; echo $?; rmdir t`, "0\n0\n137\n");
	await check("affinity changes while programs start", `i=0; while [ $i -lt 100 ]; do $P $W/hello.wasm x > /tmp/o.$i & p=$!; for c in ${all.join(" ")} 0-${last}; do taskset -cp $c $p > /dev/null 2>&1; done; wait $p; [ $? = 42 ] || echo bad; i=$((i+1)); done; cat /tmp/o.* | grep -c 'argv.1.=x'; rm /tmp/o.*`, "100\n");

	// 3. A CPU with a program that waits, and kills from another CPU.
	await check("a program waits in read() while its CPU runs others", `mkfifo /tmp/f; taskset -c 1 $P $W/cat.wasm < /tmp/f & p=$!; exec 5> /tmp/f; waits $p; taskset -c 1 sh -c 'n=0; while [ $n -lt 50000 ]; do n=$((n+1)); done; echo $n'; taskset -c 1 $W/kwprog $W/prog.wasm spin 100; echo data >&5; exec 5>&-; wait $p; echo $?; rm /tmp/f`, "50000\ndata\n0\n");
	for (const [what, cmd, until = "started"] of [["waits", "$W/cat.wasm < /tmp/f", "waits"], ["computes", "$W/prog.wasm hog 1000000000"], ["makes calls", "$W/calls.wasm stat 1000000000 /etc/hostname"]] as const)
		await check(`kill -9 from another CPU of one that ${what}`, `mkfifo /tmp/f; exec 5<> /tmp/f; ${each} taskset -c $c $P ${cmd} & p=$!; ${until} $p; taskset -c $(((c+1)%${cpus})) kill -9 $p; wait $p; echo $?; done; rm /tmp/f`, "137\n".repeat(cpus));

	// 4. Beside a program that computes and makes no call (its process on the last CPU). $h: that one.
	// The shell keeps off that CPU, so as not to share it.
	const beside = `taskset -cp 0-${last - 1} $$; here="taskset -c 0-${last - 1}"; still() { [ -e /proc/$h/fd ] && kill -0 $h && echo beside; };`;
	const others = async (name: string, cmd: string, limit: number) => {
		const timed = `a=$(ms); ${cmd}; b=$(($(ms) - a)); still; echo took $b; kill -9 $h; wait $h; echo $?`, took = (out?: string) => Number(/took (\d+)/.exec(out ?? "")?.[1]);
		const alone = took((await sh(`${beside} sleep 1000 & h=$!; ${timed}`)).stdout); // on a loaded host that takes longer, too
		const out = await check(`beside one that computes: ${name}`, `${beside} taskset -c ${last} $P $W/prog.wasm hog 1000000000 & h=$!; started $h; ${timed}`, /beside\ntook \d+\n137\n$/);
		if (out && !(took(out) <= Math.max(limit, 3 * alone))) report(`beside one that computes: ${name}, in time`, `${took(out)} ms, ${alone} without it`);
		return out;
	};
	await others("other processes", "$here sh -c 'n=0; while [ $n -lt 100 ]; do /bin/true; n=$((n+1)); done'", 2000);
	const map = await others("two CPUs map, protect and unmap: no flush is lost, none waits", "$here $W/storm map 1200", 1800);
	console.log(`     ${map?.split("\n")[0]}, the longest took ${map?.split("\n")[1]} ms`);
	const poke = await others("1000 flushes of its address space", "$here $W/storm poke $h 1000", 1500);
	console.log(`     in ${poke?.split("\n")[0]} ms`);
	await others("RCU grace periods (20 mounts and unmounts)", `$here sh -c 'mkdir -p /tmp/m; n=0; while [ $n -lt 20 ]; do mount -t tmpfs t /tmp/m && umount /tmp/m; n=$((n+1)); done'`, 1500);
	await others("programs on other CPUs", "for i in 1 2 3 4 5; do $here $P $W/hello.wasm x > /dev/null; done", 1500);
	await others("what needs its CPU: 20 processes started there, or moved there", `n=0; while [ $n -lt 20 ]; do taskset -c ${last} true; n=$((n+1)); done`, 1500);
	await others("work on every CPU: caches dropped, memory compacted, 20 times", "n=0; while [ $n -lt 20 ]; do echo 1 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory; n=$((n+1)); done", 1500);

	// 5. A restored machine.
	const snap = await vm.snapshot({ stop: true });
	vm = await boot({ restore: snap });
	await check("programs on each CPU after a restore", `${each} taskset -c $c $P $W/hello.wasm on $c | sed -n 3p; done`, all.map((c) => `argv[2]=${c}\n`).join(""));

	// 6. Random kills, on every CPU, with affinity changes and page table changes beside them.
	for (let round = 0; round < rounds; round++) {
		const jobs = all.map((lane) => {
			const kills = Array.from({ length: Math.ceil(300 / cpus) }, (_, i) => {
				const cmd = ["$W/calls.wasm write 1000000000", "$W/cat.wasm < /tmp/p", "$W/calls.wasm copy 4000000 < /dev/zero", "$W/calls.wasm stat 1000000000 /etc/hostname", "$W/prog.wasm hog 1000000000"][i % 5];
				const signal = i % 4 ? 9 : 15, want = i % 4 ? 137 : 143;
				return `$P ${cmd} > /dev/null 2>&1 & p=$!; taskset -cp ${Math.floor(Math.random() * cpus)} $p > /dev/null 2>&1; sleep 0.0${String(Math.floor(Math.random() * 30)).padStart(2, "0")}; kill -${signal} $p; wait $p; s=$?; [ $s = ${want} ] || echo ${lane}.${i}: $s`;
			}).join("\n");
			return `(\n${kills}\n) &`;
		}).join("\n");
		await check(`300 programs killed at random moments, ${cpus} at a time`, `mkfifo /tmp/p; exec 5<> /tmp/p; $W/storm map 5000 > /dev/null 2>&1 & s=$!\n${jobs}\nwait $s; echo $?; wait; rm /tmp/p`, "0\n", 180);
	}
	await new Promise((r) => setTimeout(r, 1500)); // worker mode: stats come once a second
	const { loaded, running } = vm.stats().wasmPrograms!;
	report("nothing is left of them on the host", (loaded || running) && `${loaded} loaded, ${running} running`);
	await check("the guest's log has no warning", "dmesg | grep -E 'WARNING|BUG:|rcu.*stall|lost the program|detected|hung|Oops'", "");
	const bad = hostLog.filter((m) => /trap|fatal/i.test(m));
	report("the host's log has no trap", bad.length && bad.join("\n"));
	vm.stop();
	await vm.exited;
} catch (e) {
	report("the test itself", (e as Error)?.stack ?? e);
}
rmSync(dir, { recursive: true, force: true });
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
