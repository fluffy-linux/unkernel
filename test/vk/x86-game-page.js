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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** colours, black and mean of an RGBA image: enough to tell a picture from black or one colour */
const judge = (img) => {
	const colours = new Set();
	let black = 0, sum = 0;
	for (let i = 0; i < img.data.length; i += 4) {
		const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
		colours.add((r << 16) | (g << 8) | b);
		if (r + g + b < 24) black++;
		sum += r + g + b;
	}
	const n = img.data.length / 4;
	return { width: img.width, height: img.height, colours: colours.size, black: +(black / n).toFixed(3), mean: +(sum / n / 3).toFixed(1) };
};
/**
 * --wayland: wland/headless on this page serves vsock port 1023 for the
 * relay the script starts in the guest; external buffers resolve through
 * vm.vk.externalImage. Every `every` seconds (frames=N over the run) the
 * program's window goes to the out dir as frame-<s>s.png; click=S:X,Y;...
 * clicks the window at (X, Y), surface px, S seconds after the run starts.
 */
async function wayland(vm, wl) {
	const W = await import("/wland/headless.mjs");
	const listener = vm.vsock.listen(1023);
	const conns = { [Symbol.asyncIterator]: () => ({ next: async () => { const c = await listener.accept(); return c ? { value: c, done: false } : { value: undefined, done: true }; } }) };
	const hl = await W.createHeadless({
		link: conns, width: 1280, height: 720, frameInterval: 16,
		gpu: {
			resolveExternal(ref) {
				const bmp = vm.vk.externalImage(ref);
				wl.resolves++;
				if (!bmp) return wl.nulls++, null;
				const cv = new OffscreenCanvas(bmp.width, bmp.height), g = cv.getContext("2d");
				g.drawImage(bmp, 0, 0);
				bmp.close();
				return { width: cv.width, height: cv.height, data: new Uint8Array(g.getImageData(0, 0, cv.width, cv.height).data.buffer) };
			},
			release() {},
		},
		onEvent(ev) {
			if (ev.type === "commit") ev.external ? wl.externalCommits++ : wl.otherCommits++;
			else if (ev.type === "error" && wl.errors.length < 20) wl.errors.push(ev.detail);
		},
	});
	wl.frames = [];
	const grab = async (name) => {
		const win = hl.windows()[0];
		const img = win && hl.surfacePixels(win.conn, win.surface);
		if (!img) return log(`frame ${name}: no window yet`);
		const f = { name: `frame-${name}.png`, title: win.title, ...judge(img) };
		wl.frames.push(f);
		log(`frame ${JSON.stringify(f)}`);
		await post(`/file/${f.name}`, await W.encodePNG(img));
	};
	const timers = (q.get("click") || "").split(";").filter(Boolean).map((c) => {
		const [at, x, y] = c.split(/[:,]/).map(Number);
		return setTimeout(() => {
			const win = hl.windows()[0];
			if (!win) return log(`click ${c}: no window`);
			// a move first, then press and release apart: the app sees the hover and each event in its own frame
			hl.pointerMove(win.originX + x - 4, win.originY + y);
			setTimeout(() => hl.pointerMove(win.originX + x, win.originY + y), 500);
			setTimeout(() => hl.pointerDown(), 1000);
			setTimeout(() => hl.pointerUp(), 1300);
			log(`click at ${at} s: (${x}, ${y}) in "${win.title}"`);
		}, at * 1000);
	});
	let stop = false, t = 0;
	const every = Number(q.get("every")) || 10;
	const loop = (async () => {
		while (!stop) {
			for (let i = 0; i < every * 10 && !stop; i++) await sleep(100);
			t += every;
			if (!stop) await grab(`${t}s`);
		}
	})();
	return async () => {
		stop = true;
		timers.forEach(clearTimeout);
		await loop;
		hl.dispose?.();
		listener.close();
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
	const wl = { resolves: 0, nulls: 0, externalCommits: 0, otherCommits: 0, errors: [] };
	const wlEnd = q.get("wayland") ? await wayland(vm, wl) : null;
	const script = await (await fetch("/img/run.sh")).text();
	const r = await vm.exec("sh", ["-c", script], { user: "root", timeout: Number(q.get("t") || 900) * 1000 });
	log(`exit ${r.exitCode ?? r.signal}`);
	if (wlEnd) await wlEnd();
	await post("/file/output.txt", r.stdout + (r.stderr ? `\n--- stderr\n${r.stderr}` : ""));
	post("/result", JSON.stringify({ exitCode: r.exitCode, signal: r.signal, status: vm.vk?.status, stats: vm.vk?.stats, wayland: wlEnd ? wl : undefined }));
} catch (e) {
	post("/result", JSON.stringify({ error: String(e?.stack || e) }));
}
