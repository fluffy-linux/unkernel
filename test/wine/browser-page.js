// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The page of browser-check.mjs: Debian with the Wine disks, guest GL and
// guest Vulkan, then the check's steps one after another, each output
// posted as it ends, with a screenshot of the X screen.
const post = (path, body) => fetch(path, { method: "POST", body }).catch(() => {});
const t0 = performance.now();
const log = (s) => post("/log", `[${((performance.now() - t0) / 1000).toFixed(1)}] ${s}`);
addEventListener("error", (e) => log(`error: ${e.message}`));
addEventListener("unhandledrejection", (e) => log(`error: ${e.reason?.stack || e.reason}`));
let consoleBuf = "";
setInterval(() => {
	if (consoleBuf) post("/console", consoleBuf), (consoleBuf = "");
}, 500);
try {
	const cfg = await (await fetch("/config.json")).json();
	if (cfg.capture) {
		const seen = new Set();
		globalThis.KWVK_CAPTURE = (c) => {
			const key = `${c.moduleId} ${c.opts.stage} ${c.error}`;
			if (seen.has(key)) return;
			seen.add(key);
			const name = `shader-fail-${seen.size}`;
			post(`/file/${name}.spv`, c.spirv);
			post(`/file/${name}.json`, JSON.stringify({ opts: c.opts, error: c.error }));
			if (c.wgsl) post(`/file/${name}.wgsl`, c.wgsl);
		};
	}
	const { createKernel } = await import("/js/web.ts");
	const adapter = await navigator.gpu?.requestAdapter();
	log(`WebGPU adapter: ${adapter ? `${adapter.info?.vendor} ${adapter.info?.architecture} ${adapter.info?.description}` : "(none)"}`);
	const tree = {};
	for (const f of cfg.files) {
		const parts = f.split("/");
		let d = tree;
		for (const p of parts.slice(0, -1)) d = d[p] ??= {};
		d[parts.at(-1)] = new Uint8Array(await (await fetch(`/files/${f}`)).arrayBuffer());
	}
	const vm = await createKernel({
		kernel: "/img/unkernel.wasm",
		distro: "/img/debian.erofs",
		disks: [{ kind: "http", url: "/img/wine-data.img" }, { kind: "http", url: "/img/wine-opt.ext4" }],
		gl: true, gpu: true, vk: true, sound: cfg.sound,
		memoryMiB: cfg.mem, cpus: cfg.cpus, ...(cfg.profile ? { profile: { insns: 200000 } } : {}),
		mounts: { "/mnt/wine-test": { fs: tree, readOnly: true } },
		log,
	});
	vm.onOutput((b) => (consoleBuf += new TextDecoder().decode(b)));
	globalThis.kwvm = vm;
	const sh = (cmd, user) => vm.exec("bash", ["-c", cmd], { user, encoding: "buffer", maxBuffer: 256 << 20 });
	const text = (b) => new TextDecoder().decode(b);
	const setup = await sh(cfg.setup, "root");
	log(`booted; setup exit ${setup.exitCode} ${text(setup.stdout)}${text(setup.stderr)}`);
	for (const s of cfg.steps) {
		const t = performance.now();
		const gl0 = { ...vm.gl?.gpu?.stats };
		// for host-profile.mjs: the step's program is past its start
		const drawn = () => (vm.gl?.gpu?.stats?.submits ?? 0) + (vm.gl?.stats?.renderer?.submits ?? 0) + (vm.vk?.stats?.renderer?.submits ?? 0), drawn0 = drawn();
		if (!s.as && s.name !== "prep") globalThis.kwDrawing = () => drawn() - drawn0 > 100;
		const r = await sh(s.cmd, s.user || "user");
		const ms = Math.round(performance.now() - t);
		if (s.as) { // a screenshot or a file, as it is
			await post(s.as === "shot" ? `/step/${s.name}` : `/file/${s.as}`, r.stdout);
			continue;
		}
		await post(`/step/${s.name}?code=${r.exitCode ?? `signal${r.signal}`}&ms=${ms}`, text(r.stdout) + text(r.stderr));
		const gl1 = vm.gl?.gpu?.stats ?? {};
		log(`${s.name}: exit ${r.exitCode}, ${ms} ms; vk ${JSON.stringify(vm.vk?.stats?.renderer ?? vm.vk?.status)}; gl submits ${(gl1.submits ?? 0) - (gl0.submits ?? 0)}`);
	}
	await post("/result", JSON.stringify({ vk: vm.vk?.stats, vkStatus: vm.vk?.status, gl: vm.gl?.status, dmesg: text((await sh("dmesg | tail -n 60", "root")).stdout) }));
} catch (e) {
	post("/result", JSON.stringify({ error: String(e?.stack || e) }));
}
