// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What disk.mjs and smoke.mjs share: the Debian guest on Node with the Wine
// disks, and a run() that shows output as it comes and can time out.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs } from "../../js/node.ts";

export const here = dirname(fileURLToPath(import.meta.url));
export const build = process.env.KW_BUILD ? resolve(process.env.KW_BUILD) : join(here, "../../vendor/build");
export const optDisk = join(build, "wine/wine-opt.ext4");
export const FLAVOURS = ["debian-arm64", "wow64", "amd64", "i386", "proton-x86_64", "proton-arm64"];

/** Boots Debian with `data` (written) and the kwwine disk; /mnt/wine-test is this directory, /mnt/out `out`. */
export async function boot(data, { out, ...opts } = {}) {
	const vm = await createKernel({
		distro: join(build, "distro/debian.erofs"),
		disks: [{ kind: "file", path: data }, { kind: "file", path: optDisk, readOnly: true }],
		net: { kind: "net", backend: { kind: "direct" } },
		memoryMiB: 3072,
		mounts: { "/mnt/wine-test": { fs: nodeFs(here), readOnly: true }, "/mnt/kwbuild": { fs: nodeFs(build), readOnly: true }, ...(out ? { "/mnt/out": nodeFs(out) } : {}) },
		...opts,
	});
	let console_ = "";
	vm.onOutput((b) => (console_ += Buffer.from(b).toString("latin1")));
	return Object.assign(vm, { console: () => console_ });
}

/**
 * Runs a bash command; returns { code, out, ms }. After `timeout` seconds
 * every process of the session's group is killed and code is "timeout".
 */
export async function run(vm, cmd, { user = "user", timeout = 600, show = false } = {}) {
	const t = performance.now();
	const p = await vm.spawn("bash", ["-c", cmd], { user, pty: false });
	let out = "", timedOut = false;
	const read = async (s) => {
		const d = new TextDecoder();
		for await (const b of s) {
			const x = d.decode(b, { stream: true });
			out += x;
			if (show) process.stderr.write(x);
		}
	};
	const timer = setTimeout(() => {
		timedOut = true;
		p.kill("SIGKILL");
		p.close(); // what it left running holds the pipes
	}, timeout * 1000);
	await Promise.all([read(p.stdout), read(p.stderr)]).catch(() => {});
	const end = await p.ended.catch((e) => ({ type: e.code }));
	clearTimeout(timer);
	const code = timedOut ? "timeout" : end.type === "exit" ? end.code : end.type === "signal" ? `signal ${end.signal}` : end.type;
	return { code, out, ms: Math.round(performance.now() - t) };
}

/** A clean power-off (the overlay stopped, the data disk synced); false when it hangs. */
export async function powerOff(vm) {
	vm.write("\nsudo poweroff\n");
	if (await Promise.race([vm.exited.then(() => true), new Promise((r) => setTimeout(() => r(false), 120_000))])) return true;
	await vm.stop();
	return false;
}
