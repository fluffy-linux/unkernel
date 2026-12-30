#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The prepared disks of the Wine tests (.agents/wine.md), so that a test
// needs no network: wine-opt.ext4 (opt-disk.sh: the pinned upstream builds,
// mounted at /opt/wine) and wine-data.img, a data disk whose Debian upper
// layer has what setup.sh installs from apt for the flavours. Made once;
// delete them to make them again (the data disk after a new Debian image).
//
//   node test/wine/disk.mjs [--out FILE] [--prefixes] [FLAVOUR...]
//
// --prefixes: also a prefix per flavour (kw-wine FLAVOUR wine wineboot), in
// the home of the user "user", so that programs start at once.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createImageFromKwsparse } from "../../js/node.ts";
import { boot, build, FLAVOURS, here, optDisk, powerOff, run } from "./vm.mjs";

const args = process.argv.slice(2);
const oi = args.indexOf("--out");
const out = resolve(oi >= 0 ? args.splice(oi, 2)[1] : join(build, "wine/wine-data.img"));
const pi = args.indexOf("--prefixes");
if (pi >= 0) args.splice(pi, 1);
if (existsSync(out)) {
	console.log(`${out} exists; delete it to make it again`);
	process.exit(0);
}
mkdirSync(dirname(out), { recursive: true });
if (!existsSync(optDisk) && spawnSync(join(here, "opt-disk.sh"), { stdio: "inherit" }).status !== 0) process.exit(1);
const tmp = `${out}.tmp`;
rmSync(tmp, { force: true });
await createImageFromKwsparse(tmp, readFileSync(join(build, "disk/kwdata.kwsparse.gz")));
truncateSync(tmp, 16 * 2 ** 30); // sparse; the guest grows the file system at boot
const t0 = performance.now();
const vm = await boot(tmp);
const step = async (what, cmd, opts) => {
	const r = await run(vm, cmd, { show: true, timeout: 3 * 3600, ...opts });
	console.log(`[wine-disk] ${what}: exit ${r.code} after ${(r.ms / 1000).toFixed(1)} s`);
	return r.code === 0;
};
let ok = await step("setup.sh", `bash /mnt/wine-test/setup.sh ${args.join(" ")}`, { user: "root" });
if (ok && pi >= 0)
	for (const f of args.length ? args : FLAVOURS) await step(`prefix ${f}`, `. kw-wine-env ${f}; wine wineboot; wineserver -w`, { timeout: 1800 });
if (!(await powerOff(vm))) {
	console.error("[wine-disk] no power-off within 120 s");
	ok = false;
}
if (!ok) process.exit(1);
renameSync(tmp, out);
console.log(`[wine-disk] ${out}: ${((statSync(out).blocks * 512) / 1048576).toFixed(0)} MiB used, made in ${((performance.now() - t0) / 1000).toFixed(0)} s`);
process.exit(0);
