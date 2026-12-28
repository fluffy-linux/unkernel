// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The tests of WebAssembly programs that run without kwwasi's connection to
// the host in every mode the kernel runs in: inline and in a worker, on 1, 2
// and 4 CPUs; and those that programs and kill have with spinUs (20), inline on
// 1 and 2 CPUs.
//
//   node test/wasm-programs-matrix.ts [--bench] [SUITE...]
//   SUITE: programs (wasm-programs.ts), smp (wasm-programs-smp.ts), stress
//     (wasm-programs-stress.ts), binfmt (wasi-binfmt.ts --direct) and kill
//     (wasm-programs-kill.ts), smp and kill with several CPUs
//     (but kill with spinUs); default all
//   --bench      instead: what a call costs and what a file copies at in each
//                mode, without kwwasi's connection and over it
//   UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR, ZIG: as wasm-programs.ts
//
// Prints each suite's checks passed, failed and skipped per mode, and the
// lines of those that failed, at once and again at the end; exit 0 when none did.
import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { cpus as hostCpus, loadavg, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs, serveWasiPrograms } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const modes = [false, true].flatMap((worker) => [1, 2, 4].map((cpus) => ({ worker, cpus, name: `${worker ? "worker" : "inline"}, ${cpus} CPU${cpus > 1 ? "s" : ""}` })));
const suites: Record<string, string[]> = {
	programs: ["--expose-gc", "test/wasm-programs.ts"], smp: ["test/wasm-programs-smp.ts"],
	stress: ["--expose-gc", "test/wasm-programs-stress.ts"], binfmt: ["test/wasi-binfmt.ts", "--direct"],
	kill: ["--expose-gc", "test/wasm-programs-kill.ts"],
};
/** With wasmPrograms.spinUs. */
const spins = [1, 2].map((cpus) => ({ worker: false, cpus, name: `inline, ${cpus} CPU${cpus > 1 ? "s" : ""}, spinUs 20`, spinUs: 20 }));
/** Whether a suite has anything to check with so many CPUs, or reads UNKERNEL_TEST_SPIN_US. */
const fits = (suite: string, cpus: number, spinUs: number) => spinUs ? suite === "programs" || suite === "kill" : cpus > 1 || (suite !== "smp" && suite !== "kill");
const table = (rows: string[][]) => rows.forEach((r) => console.log(`| ${r.join(" | ")} |`));
const args = process.argv.slice(2);

async function bench() {
	const zig = process.env.ZIG ?? "zig", dir = mkdtempSync(path.join(tmpdir(), "kwprog-"));
	const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
	const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
	for (const t of ["calls", "hello"]) execFileSync(zig, ["cc", "-target", "wasm32-wasi", "-O2", "-s", "-o", path.join(dir, `${t}.wasm`), path.join(root, `test/wasi/${t}.c`)]);
	console.log(`${new Date().toISOString().slice(0, 10)}, ${hostCpus()[0]?.model.trim()}, Node ${process.version}, load ${loadavg().map((l) => l.toFixed(1)).join(" ")}; served by the process / over kwwasi's connection`);
	table([["", "stat(), us", "pread() of 16 bytes, us", "write() of 1 byte, us", "read, 64 KiB, MB/s", "write, 64 KiB, MB/s", "hello.wasm, ms"], Array(7).fill("---")]);
	for (const { worker, cpus, name } of modes) {
		const vm = await createKernel({ kernel, distro, worker, cpus, log: () => {}, mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } } });
		serveWasiPrograms(vm.vsock!);
		const sh = async (cmd: string) => {
			const t = performance.now(), r = await vm.exec("sh", ["-c", cmd], { user: "root" });
			if (r.exitCode) throw new Error(`${cmd}: ${r.stderr}`);
			return { ms: performance.now() - t, out: r.stdout };
		};
		await sh("cp /mnt/kw/*.wasm /root; chmod 755 /root/*.wasm; mkdir -p /tmp/b; mount -t tmpfs b /tmp/b; sleep 3; true");
		const row: string[][] = [];
		for (const run of ["direct-only", "vsock"]) {
			const direct = run !== "vsock", few = direct ? 10000 : 3000, W = `KWWASI_RUN=${run} /root`;
			const call = async (cmd: (n: number) => string) => {
				const best = [Infinity, Infinity];
				for (let i = 0; i < 5; i++) for (const j of [0, 1]) best[j] = Math.min(best[j]!, (await sh(cmd(few * (1 + 4 * j)))).ms);
				return ((best[1]! - best[0]!) * 1000 / (4 * few)).toFixed(2);
			};
			const rate = /(\d+) MB\/s reading, (\d+) MB\/s/.exec((await sh(`${W}/calls.wasm rate 65536 /tmp/b/f`)).out)!;
			const hello = Math.min(...await (async () => { const t: number[] = []; for (let i = 0; i < 3; i++) t.push((await sh(`i=0; while [ $i -lt 50 ]; do ${W}/hello.wasm > /dev/null; i=$((i+1)); done`)).ms / 50); return t; })());
			row.push([await call((n) => `${W}/calls.wasm stat ${n} /etc/hostname`), await call((n) => `${W}/calls.wasm pread ${n} /etc/hostname`),
				await call((n) => `${W}/calls.wasm write ${n} > /dev/null`), rate[1]!, rate[2]!, hello.toFixed(1)]);
		}
		table([[name, ...row[0]!.map((v, i) => `${v} / ${row[1]![i]}`)]]);
		await vm.stop();
	}
	rmSync(dir, { recursive: true, force: true });
	console.log(`load at the end ${loadavg().map((l) => l.toFixed(1)).join(" ")}`);
}

if (args.includes("--bench")) {
	await bench();
	process.exit(0);
}
const names = args.length ? args : Object.keys(suites);
const failures: string[] = [], rows = [["", ...names], Array(names.length + 1).fill("---")];
for (const { worker, cpus, name, spinUs } of [...modes.map((m) => ({ ...m, spinUs: 0 })), ...spins]) {
	const row = [name];
	for (const suite of names) {
		if (!fits(suite, cpus, spinUs)) {
			row.push("-");
			continue;
		}
		const { out, code } = await new Promise<{ out: string; code: number | string | null }>((resolve) => {
			const p = spawn(process.execPath, [...suites[suite]!, ...(worker ? ["--worker"] : [])], { cwd: root, env: { ...process.env, UNKERNEL_TEST_CPUS: String(cpus), UNKERNEL_TEST_SPIN_US: String(spinUs) }, timeout: 1800000 });
			let out = "";
			for (const s of [p.stdout, p.stderr]) s.setEncoding("utf8").on("data", (d: string) => (out += d));
			p.on("close", (code, signal) => resolve({ out, code: code ?? signal }));
		});
		const count = (what: string) => out.match(new RegExp(`^${what}\\b`, "gm"))?.length ?? 0;
		const cell = `${count("ok")} ok, ${count("FAIL")} failed, ${count("skip")} skipped${code ? ` (exit ${code})` : ""}`;
		row.push(cell);
		console.log(`${name}, ${suite}: ${cell}`);
		if (code === 0) continue;
		const lines = out.match(/^FAIL.*(\n(?!ok|FAIL|skip).*){0,8}/gm)?.join("\n") || out.slice(-2000);
		console.log(lines);
		failures.push(`${name}, ${suite}:\n${lines}`);
	}
	rows.push(row);
}
table(rows);
for (const f of failures) console.log(`\n${f}`);
process.exit(failures.length ? 1 : 0);
