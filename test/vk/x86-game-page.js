// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The page of x86-game-check.mjs: boots the kernel bundle with no distro
// (the base shell, where x86-64 programs run on the x86 front end), the
// x86 root disk (x86-root.sh) as /dev/wda and `vk: true`, then runs the
// check's script as root and posts its output and the renderer's stats.
const q = new URLSearchParams(location.search);
const post = (path, body) => fetch(path, { method: "POST", body }).catch(() => {});
const t0 = performance.now();
const log = (s) => post("/log", `[${((performance.now() - t0) / 1000).toFixed(1)}] ${s}`);
addEventListener("error", (e) => log(`error: ${e.message}`));
addEventListener("unhandledrejection", (e) => log(`error: ${e.reason?.stack || e.reason}`));
let consoleBuf = "";
setInterval(() => {
	if (consoleBuf) post("/console", consoleBuf), (consoleBuf = "");
}, 500);
// --capture-shaders: every shader the translator or the WGSL compiler refuses goes to the out dir
// as shader-fail-N.spv, .json (the options and the error) and .wgsl (the WGSL compiler's refusals)
if (q.get("capture")) {
	const seen = new Set();
	globalThis.KWVK_CAPTURE = (c) => {
		// the retry of a compute pipeline with its read-only buffers kept (vk-host.ts readOnlyRetry) is its own capture
		const key = `${c.moduleId} ${c.opts.stage} ${c.opts.keepReadOnly ? "kept " : ""}${c.error}`;
		if (seen.has(key)) return;
		seen.add(key);
		const name = `shader-fail-${seen.size}`;
		post(`/file/${name}.spv`, c.spirv);
		post(`/file/${name}.json`, JSON.stringify({ moduleId: c.moduleId, opts: c.opts, error: c.error }));
		if (c.wgsl) post(`/file/${name}.wgsl`, c.wgsl);
		log(`captured ${name}: ${c.opts.stage} stage of shader module ${c.moduleId}${c.opts.keepReadOnly ? " (read-only buffers kept)" : ""}: ${c.error}`);
	};
}
try {
	const { createKernel } = await import("/js/web.ts");
	const adapter = await navigator.gpu?.requestAdapter();
	log(`WebGPU adapter: ${adapter ? `${JSON.stringify(adapter.info?.description || adapter.info?.vendor)}; features ${[...adapter.features].join(" ")}` : "(none)"}`);
	const vm = await createKernel({
		kernel: "/img/unkernel.wasm",
		disks: [{ kind: "http", url: "/img/x86-root.ext4" }],
		vk: true,
		memoryMiB: Number(q.get("mem")) || 3072,
		log,
	});
	vm.onOutput((b) => (consoleBuf += new TextDecoder().decode(b)));
	log(`booted; vk ${vm.vk?.status?.state}`);
	const script = await (await fetch("/img/run.sh")).text();
	const r = await vm.exec("sh", ["-c", script], { user: "root", timeout: Number(q.get("t") || 900) * 1000 });
	log(`exit ${r.exitCode ?? r.signal}`);
	await post("/file/output.txt", r.stdout + (r.stderr ? `\n--- stderr\n${r.stderr}` : ""));
	post("/result", JSON.stringify({ exitCode: r.exitCode, signal: r.signal, status: vm.vk?.status, stats: vm.vk?.stats }));
} catch (e) {
	post("/result", JSON.stringify({ error: String(e?.stack || e) }));
}
