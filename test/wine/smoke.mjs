#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Every Wine of setup.sh in the Debian guest on Node (.agents/wine.md): the
// prepared disks (disk.mjs), no network needed, no GPU (GL is llvmpipe
// here; browser-check.mjs has guest GL and Vulkan). Per flavour, each step
// timed, in this order:
//
//   version   wine --version
//   prefix    wine wineboot in a new prefix, until wineserver has gone
//   cmd       wine cmd /c echo hi, from no wineserver (cold)
//   warm      the same with the wineserver kept
//   pe64/32   kwhello.exe (a thread, TLS, an access violation handled, a file)
//   window    kwwindow.exe under Xvfb: its red and blue halves in a
//             screenshot (PNG in --out)
//   notepad   Wine's notepad.exe under Xvfb: a window of that name, and a
//             screenshot with text in it
//   d3d9, d3d11, gl   kwd3d.exe on wined3d and Mesa's software GL
//
//   node test/wine/smoke.mjs [--flavour NAME,...] [--steps NAME,...] [--cpus N]
//        [--mem MIB] [--timeout S] [--out DIR] [--cmd SHELL] [--no-jit]
//
// Needs disk.mjs's images and pe/build.sh's programs. The data disk is
// copied (a reflink where it can be). --cmd runs SHELL instead of the steps,
// as the user, with Xvfb on :9. Writes results.json and one .log per step
// to --out (default vendor/build/wine/out). Exit 0 when every step passed.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { boot, build, FLAVOURS, powerOff, run } from "./vm.mjs";
import { decodeXwd, encodePng } from "./xwd.mjs";

const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const flavours = opt("--flavour", FLAVOURS.join(",")).split(",");
const only = opt("--steps")?.split(",");
const timeout = Number(opt("--timeout", "300"));
const out = resolve(opt("--out", join(build, "wine/out")));
mkdirSync(out, { recursive: true });
const base = join(build, "wine/wine-data.img");
if (!existsSync(base)) {
	console.error(`no ${base} (node test/wine/disk.mjs)`);
	process.exit(2);
}
const data = join(out, `data-${process.pid}.img`);
if (spawnSync("cp", ["--reflink=auto", "--sparse=always", base, data]).status !== 0) process.exit(2);

const t0 = performance.now();
const vm = await boot(data, { out, memoryMiB: Number(opt("--mem", "3072")), cpus: Number(opt("--cpus", "1")), ...(args.includes("--no-jit") ? { jit: false } : {}), log: (m) => console.log(m) });
await run(vm, "Xvfb :9 -noreset -screen 0 1024x768x24 -nolisten tcp >/tmp/xvfb.log 2>&1 & for i in $(seq 100); do [ -S /tmp/.X11-unix/X9 ] && break; sleep 0.1; done");
console.log(`booted, Xvfb up after ${((performance.now() - t0) / 1000).toFixed(1)} s`);

/** Screenshot of the X screen to NAME.png; returns the image. */
async function shot(name) {
	const r = await run(vm, `DISPLAY=:9 xwd -root -silent -out /tmp/s.xwd && cp /tmp/s.xwd /mnt/out/s.xwd`);
	if (r.code !== 0) return null;
	const img = decodeXwd(readFileSync(join(out, "s.xwd")));
	writeFileSync(join(out, `${name}.png`), encodePng(img));
	return img;
}
const pe = (flavour, bits) => `/mnt/kwbuild/wine/pe/${bits === 32 ? "i386" : flavour === "debian-arm64" || flavour === "arm64pe" ? "aarch64" : "x86_64"}`;
const at = (img, x, y) => [...img.data.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)].join();
const results = {};
try {
	if (args.includes("--cmd")) {
		const r = await run(vm, `export DISPLAY=:9; ${opt("--cmd")}`, { show: true, timeout });
		console.log(`exit ${r.code} after ${(r.ms / 1000).toFixed(1)} s`);
		await shot("cmd");
		results.cmd = r;
	} else
		for (const f of flavours) {
			const env = `export DISPLAY=:9; . /mnt/wine-test/kw-wine-env ${f}`;
			const main = f === "i386" ? 32 : 64;
			results[f] = {};
			const step = async (name, cmd, judge, secs = timeout) => {
				if (only && !only.includes(name)) return;
				const r = await run(vm, `${env}; ${cmd}`, { timeout: secs });
				const bad = r.code === "timeout" ? `no end within ${secs} s` : (await judge?.(r)) ?? (r.code === 0 ? "" : `exit ${r.code}`);
				results[f][name] = { ok: !bad, ms: r.ms, code: r.code, ...(bad ? { why: bad } : {}) };
				writeFileSync(join(out, `${f}-${name}.log`), r.out);
				console.log(`${bad ? "FAIL" : "ok  "} ${f.padEnd(14)} ${name.padEnd(8)} ${(r.ms / 1000).toFixed(1).padStart(6)} s  ${bad || r.out.trim().split("\n").at(-1).slice(0, 100)}`);
				if (r.code === "timeout") await run(vm, `pkill -9 -f 'wine|\\.exe'; sleep 1`, { user: "root", timeout: 30 });
			};
			const has = (s) => (r) => (r.out.includes(s) ? "" : `no "${s}" (exit ${r.code}): ${r.out.trim().split("\n").at(-1).slice(0, 160)}`);
			await step("version", "wine --version");
			await step("prefix", "wine wineboot; r=$?; wineserver -w; ls $WINEPREFIX/system.reg >/dev/null && exit $r", undefined, 1800);
			await step("cmd", "wine cmd /c echo hi; wineserver -w", has("hi\r"));
			await step("warm", "wineserver -p60; wine cmd /c ver >/dev/null; TIMEFORMAT='%R s'; time wine cmd /c echo hi; wineserver -k", has("hi\r"));
			await step(`pe${main}`, `wine ${pe(f, main)}/kwhello.exe`, has(`kwhello: ${main}-bit, thread 16, faults 1, file ok`));
			if (main === 64 && f !== "debian-arm64") await step("pe32", `wine ${pe(f, 32)}/kwhello.exe`, has("kwhello: 32-bit, thread 16, faults 1, file ok"));
			if (f === "proton-arm64") await step("pearm64", "wine /mnt/kwbuild/wine/pe/aarch64/kwhello.exe", has("kwhello: 64-bit, thread 16, faults 1, file ok"));
			await step("window", `wine ${pe(f, main)}/kwwindow.exe 60 & for i in $(seq 600); do xwininfo -root -tree | grep -q '"kwwindow"' && break; sleep 0.1; done; sleep 2`, async () => {
				const img = await shot(`${f}-window`);
				if (!img) return "no screenshot";
				const l = at(img, 100, 200), r = at(img, 300, 200);
				return l === "255,0,0" && r === "0,0,255" ? "" : `pixels ${l} and ${r}, want red and blue`;
			});
			await run(vm, `${env}; wineserver -k`, { timeout: 30 });
			await step("notepad", "echo 'Hello from Wine' > /tmp/h.txt; wine notepad 'Z:\\tmp\\h.txt' & for i in $(seq 600); do xwininfo -root -tree | grep -qi 'notepad\"' && break; sleep 0.1; done; sleep 3; xwininfo -root -tree", async (r) => {
				await shot(`${f}-notepad`);
				return /notepad"/i.test(r.out) ? "" : "no notepad window";
			});
			await run(vm, `${env}; wineserver -k`, { timeout: 30 });
			for (const api of ["gl", "d3d9", "d3d11"]) await step(api, `wine ${pe(f, main)}/kwd3d.exe ${api}`, has(`${api}: passed`));
			await run(vm, `${env}; wineserver -k`, { timeout: 30 });
		}
} finally {
	writeFileSync(join(out, "results.json"), JSON.stringify(results, null, "\t"));
	writeFileSync(join(out, "console.log"), vm.console());
	const oops = (await run(vm, "dmesg | grep -v 'kw_\\|random:' | tail -n 40", { user: "root" })).out;
	writeFileSync(join(out, "dmesg.log"), oops);
	await powerOff(vm);
	rmSync(data);
}
const all = Object.values(results).flatMap((f) => ("code" in f ? [{ ok: f.code === 0 }] : Object.values(f)));
console.log(`${all.filter((r) => r.ok).length} of ${all.length} ok; output in ${out}`);
process.exit(all.every((r) => r.ok) ? 0 : 1);
