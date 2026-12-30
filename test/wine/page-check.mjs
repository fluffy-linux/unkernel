#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The launcher's Windows folder (web/src/apps/windows/, .agents/wine.md) in
// headless Chromium: starts the page's Vite dev server (web/), which
// builds guest/wine/programs.sh's programs, opens the page (Debian, an empty
// data disk) and clicks the folder's tiles, each installing what it misses
// (apt over the page's network, and for the first one Wine from the upstream
// releases: this needs the internet). For each:
//
//   wine        Notepad's window; typed text goes in, its File menu opens by
//               mouse, and Save As writes the text to a file of the guest
//   winarch     three windows, one per architecture, that count a click and
//               keys (gdi.c's own text, so only that its pixels change)
//   the cubes   the window's corner is the program's clear colour, the
//               middle is not blank and changes; then the same program as
//               --frames 60, which compares its last frame with a software
//               renderer's (PASS)
//   windoom     the same, and its picture changes on the arrow keys
//   imguidx11   many colours, most of them off the background
//
//   node test/wine/page-check.mjs [--gpu] [--port N] [--dport N] [--tiles A,B]
//        [--defaults] [--cpus N] [--mem MB] [--distro NAME]
//        [--timedemo ENV,...] [--interrupt] [--again] [--dimmed A,B] [--built]
//        [--icd FILE] [--shots DIR] [--timeout S] [--verbose]
//
// --gpu (or KW_GPU=1): the host's GPU, else SwiftShader (slow). --port: the
// dev server's, --dport: DevTools' (default --port + 1). --tiles: only
// these. --defaults: the CPUs, memory and distro a visitor of the page gets
// (4 CPUs and the SMP kernel on a desktop), else Debian on one CPU with 2 GiB;
// --cpus, --mem and --distro set one of them. --timedemo: then windoom's frame
// rate over the first 1000 tics of Freedoom's demo, once per ENV ("" as the
// tile runs it, DXVK=1, WINE_D3D_CONFIG=csmt=1, ...); passes nor fails.
// --interrupt: the first tile's install is cancelled part of the way first,
// which must leave nothing in the guest, then done again. --again: the first
// tile is started a second time, for the time that takes. --dimmed: these
// tiles must be dimmed for want of the programs (KW_WINE_PROGRAMS=0 in the
// environment). --built: the built page (web/.output, `pnpm build:web` first), not the
// dev server. --icd: an aarch64 libvulkan_kw.so put over the image's. --shots: a PNG per tile. Exit 0 all passed, 1 a check failed, 2 it did not run.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";
import { playwrightChromium, realGpu, webgpuFlags } from "../chromium.ts";
import { sleep, startServer } from "../../web/test/lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const opt = (n, d) => (args.includes(n) ? args[args.indexOf(n) + 1] : d);
const port = Number(opt("--port", "9390")), dport = Number(opt("--dport", String(port + 1)));
const shots = opt("--shots", ""), verbose = flag("--verbose"), icd = opt("--icd", "");
const timeout = Number(opt("--timeout", "1800")) * 1000;

const TILES = ["wine", "winarch", "windoom", "imguidx11", "d3d8cube32", "d3d9cube", "d3d9dxvk", "d3d11cube", "d3d11dxvk", "d3d12cube"];
/** The cube tiles: the program each runs, and its environment. */
const CUBES = { d3d8cube32: ["x86/cube8", ""], d3d9cube: ["x64/cube9", ""], d3d9dxvk: ["x64/cube9", "DXVK=1 "], d3d11cube: ["x64/cube11", ""], d3d11dxvk: ["x64/cube11", "DXVK=1 "], d3d12cube: ["x64/cube12", ""] };
const tiles = opt("--tiles", TILES.join(",")).split(",");

const t0 = performance.now();
const secs = () => ((performance.now() - t0) / 1000).toFixed(1);
const say = (s) => console.log(`[${secs()}] ${s}`);
let fails = 0;
const report = (name, ok, detail = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}  ${detail}`); if (!ok) fails++; };

/** The first 1000 tics of DEMO1 in run-set.mjs's freedoom1.wad, in base64. */
function shortDemo() {
	const b = readFileSync(resolve(here, "../../vendor/wine-tests/apps/chocolate-doom/data/freedoom1.wad")), dir = b.readUInt32LE(8);
	for (let e = dir; e < dir + 16 * b.readUInt32LE(4); e += 16) {
		if (b.toString("latin1", e + 8, e + 14) !== "DEMO1\0") continue;
		const at = b.readUInt32LE(e);
		return Buffer.concat([b.subarray(at, at + 13 + 4 * 1000), Buffer.from([0x80])]).toString("base64"); // header, tics, end
	}
	throw new Error("no DEMO1 in freedoom1.wad");
}

/** Decode an 8-bit RGB or RGBA PNG (Page.captureScreenshot's) to { width, height, rgba }. */
function decodePng(buf) {
	let at = 8, width = 0, height = 0, type = 0;
	const idat = [];
	while (at < buf.length) {
		const len = buf.readUInt32BE(at), name = buf.toString("latin1", at + 4, at + 8), data = buf.subarray(at + 8, at + 8 + len);
		if (name === "IHDR") { width = data.readUInt32BE(0); height = data.readUInt32BE(4); type = data[9]; }
		else if (name === "IDAT") idat.push(data);
		at += 12 + len;
	}
	const bpp = type === 6 ? 4 : 3, raw = inflateSync(Buffer.concat(idat)), stride = width * bpp, rgba = new Uint8Array(width * height * 4);
	let prev = new Uint8Array(stride);
	for (let y = 0; y < height; y++) {
		const f = raw[y * (stride + 1)], line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), cur = new Uint8Array(stride);
		for (let i = 0; i < stride; i++) {
			const a = i >= bpp ? cur[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
			const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
			cur[i] = (line[i] + [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f]) & 255;
		}
		for (let x = 0; x < width; x++) rgba.set([cur[x * bpp], cur[x * bpp + 1], cur[x * bpp + 2], 255], (y * width + x) * 4);
		prev = cur;
	}
	return { width, height, rgba };
}
const pixel = (img, x, y) => [...img.rgba.subarray((y * img.width + x) * 4, (y * img.width + x) * 4 + 3)];
const near = (a, b, d = 3) => a.every((v, i) => Math.abs(v - b[i]) <= d);
/** Pixels that differ between two pictures of a size, all of them for others. */
function changed(a, b) {
	if (a.width !== b.width || a.height !== b.height) return a.width * a.height;
	let n = 0;
	for (let i = 0; i < a.rgba.length; i += 4) if (a.rgba[i] !== b.rgba[i] || a.rgba[i + 1] !== b.rgba[i + 1] || a.rgba[i + 2] !== b.rgba[i + 2]) n++;
	return n;
}
/** Its number of colours, and pixels off the most common one. */
function colours(img) {
	const m = new Map();
	for (let i = 0; i < img.rgba.length; i += 4) { const k = (img.rgba[i] << 16) | (img.rgba[i + 1] << 8) | img.rgba[i + 2]; m.set(k, (m.get(k) ?? 0) + 1); }
	return { n: m.size, off: img.width * img.height - Math.max(...m.values()) };
}

if (shots) mkdirSync(shots, { recursive: true });
say(`${flag("--built") ? "the built page" : "dev server"} on localhost:${port}, DevTools on ${dport}, ${realGpu ? "the host's GPU" : "SwiftShader"}`);
const server = await startServer({ port, host: "127.0.0.1", dev: !flag("--built") }).catch((e) => { console.error(`the page's server did not start: ${e.message}`); process.exit(2); });
const profile = mkdtempSync(join(tmpdir(), "kw-winepage-"));
const chrome = spawn(process.env.CHROME || playwrightChromium(), [...webgpuFlags(realGpu), "--hide-scrollbars", "--window-size=1400,900", `--remote-debugging-port=${dport}`, `--user-data-dir=${profile}`, "about:blank"], { stdio: ["ignore", "ignore", verbose ? "inherit" : "ignore"] });
const cleanup = async () => { chrome.kill("SIGKILL"); await server.kill(); await sleep(300); rmSync(profile, { recursive: true, force: true, maxRetries: 5 }); };
const quit = async (why, code = 2) => { console.error(why); await cleanup(); process.exit(code); };
setTimeout(() => void quit(`no result within ${timeout / 1000} s`), timeout).unref();

try {
	let target;
	for (let i = 0; i < 100 && !target; i++) {
		await sleep(100);
		try { target = (await (await fetch(`http://127.0.0.1:${dport}/json/list`)).json()).find((t) => t.type === "page"); } catch {}
	}
	if (!target) throw new Error("Chromium did not start");
	const ws = new WebSocket(target.webSocketDebuggerUrl);
	await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
	let id = 0, loads = 0;
	const pending = new Map();
	ws.onmessage = (m) => {
		const msg = JSON.parse(m.data);
		if (msg.id) { pending.get(msg.id)?.(msg); pending.delete(msg.id); }
		if (msg.method === "Page.frameNavigated" && !msg.params.frame.parentId && loads++) void quit("the page was reloaded (a source changed under the dev server?)");
		if (msg.method === "Inspector.targetCrashed") void quit("the page crashed");
		if (msg.method === "Runtime.consoleAPICalled" && verbose) say(`page: ${msg.params.args.map((a) => a.value ?? a.description).join(" ").slice(0, 300)}`);
	};
	const send = (method, params = {}) => new Promise((r) => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
	const evaluate = async (expression) => {
		const r = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
		if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? r.result.exceptionDetails.text);
		return r.result?.result?.value;
	};
	const until = async (f, ms, step = 250) => {
		for (const end = performance.now() + ms; ;) { const v = await f(); if (v || performance.now() > end) return v; await sleep(step); }
	};
	const guest = async (cmd, s = 120, sh = "bash") => JSON.parse(await evaluate(`KW.vm.exec("${sh}", ["-lc", ${JSON.stringify(cmd)}], { timeout: ${s * 1000} }).then((r) => JSON.stringify({ code: r.exitCode, out: r.stdout + r.stderr }))`));
	const windows = async () => JSON.parse(await evaluate("JSON.stringify(KW.wayland.windows())"));
	const rectOf = async (key) => JSON.parse(await evaluate(`(() => { const el = KW.wayland.container().querySelector('[data-wland-window="${key}"]'); const c = el && [...el.querySelectorAll("canvas")].map((x) => x.getBoundingClientRect()).sort((a, b) => b.width * b.height - a.width * a.height)[0]; return JSON.stringify(c && c.width > 50 ? { x: c.x, y: c.y, width: c.width, height: c.height } : null); })()`));
	const none = { width: 1, height: 1, rgba: new Uint8Array(4) }; // of a window that is gone: fails every check
	const picture = async (clip) => clip === null ? none : decodePng(Buffer.from((await send("Page.captureScreenshot", { format: "png", ...(clip ? { clip: { ...clip, scale: 1 } } : {}) })).result.data, "base64"));
	const shot = async (name) => { if (shots) writeFileSync(join(shots, `${name}.png`), Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64")); };
	const click = async (x, y) => {
		await send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
		await sleep(100);
		for (const type of ["mousePressed", "mouseReleased"]) { await send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons: type === "mousePressed" ? 1 : 0, clickCount: 1 }); await sleep(100); }
	};
	const key = async (k, code, vk, { text, modifiers = 0 } = {}) => {
		await send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, text, modifiers });
		await sleep(30);
		await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
		await sleep(30);
	};
	const type = async (s) => {
		for (const c of s) {
			if (c === "\n") await key("Enter", "Enter", 13, { text: "\r" });
			else if (c === "/") await key(c, "Slash", 191, { text: c });
			else if (c === " ") await key(c, "Space", 32, { text: c });
			else await key(c, /\d/.test(c) ? `Digit${c}` : `Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0), { text: c });
		}
	};
	const terminal = async (name) => (await evaluate(`(() => { const w = KW.windows.list().filter((x) => x.name === ${JSON.stringify(name)}).at(-1); return w ? KW.windows.text(w.n).trim().slice(-1200) : ""; })()`));

	for (const d of ["Inspector", "Runtime", "Page"]) await send(`${d}.enable`);
	// localhost, not 127.0.0.1: the page's network relay takes this origin.
	const url = new URL(`http://localhost:${port}/?autosuspend=0&askleave=0&desktop=unkernel`);
	for (const [k, v] of flag("--defaults") ? [] : [["distro", "debian"], ["cpus", "1"], ["mem", "2048"]]) url.searchParams.set(k, v);
	for (const k of ["distro", "cpus", "mem"]) if (args.includes(`--${k}`)) url.searchParams.set(k, opt(`--${k}`));
	await send("Page.navigate", { url: url.href });
	if (!(await until(() => evaluate(`typeof KW !== "undefined" && !!KW.ready`).catch(() => false), 60000))) throw new Error("the page did not load");
	await evaluate("KW.ready().then(() => 1)");
	say(`the guest is up${url.search}: ${(await guest(". /etc/os-release; echo $ID, $(nproc) CPUs, $(awk '/MemTotal/ { print int($2 / 1024) }' /proc/meminfo) MiB", 120, "sh")).out.trim()}`);
	if (icd) {
		const b64 = readFileSync(resolve(icd)).toString("base64");
		await evaluate(`KW.vm.exec("sh", ["-c", "base64 -d > /tmp/icd.so && sudo install -m 755 /tmp/icd.so /usr/lib/kw/libvulkan_kw.so"], { input: ${JSON.stringify(b64)} }).then((r) => { if (r.exitCode) throw new Error("--icd: " + r.stderr); return 1; })`);
	}

	let offered = true; // this distro and boot have the tile
	/** Click a tile; "" or why not. */
	const press = (tile) => evaluate(`(async () => {
			const until = async (f) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 100)); return f(); };
			await until(() => document.querySelector("#dock-launcher"));
			if (!document.querySelector("#launcher")) document.querySelector("#dock-launcher").click();
			(await until(() => document.querySelector('#launcher-grid [data-folder="windows"]')))?.click();
			const b = await until(() => document.querySelector('#launcher-folder [data-app="${tile}"]'));
			if (!b) return "no tile";
			if (b.getAttribute("aria-disabled") === "true") return "not available: " + b.title;
			b.click(); return ""; })()`);
	const step = () => evaluate(`document.querySelector("[id^=installer-]")?.innerText ?? ""`);
	/** Click a tile; the first windows of its app ids, with a canvas each. */
	const launch = async (tile, ids) => {
		const at = performance.now();
		const r = await press(tile);
		if (r) { report(`${tile} tile`, false, r); offered = false; return null; }
		let was = "";
		const found = await until(async () => {
			// The installer's steps, by their first word, and what it logs of its own.
			const now = await step(), first = /^(Preparing|Downloading|Unpacking|Writing|Install\w*|Updating|Waiting)\b.*/m.exec(now)?.[0] ?? "";
			if (first.split(" ")[0] !== was) { was = first.split(" ")[0]; if (first) say(`${tile}: +${((performance.now() - at) / 1000).toFixed(1)} s: ${first}`); }
			if (/^Retry$/m.test(now)) return "failed";
			const w = await windows();
			const all = ids.map((i) => w.find((x) => x.appId.toLowerCase() === i));
			if (!all.every(Boolean)) return null;
			const rects = await Promise.all(all.map((x) => rectOf(x.key)));
			return rects.every(Boolean) ? all.map((x, i) => ({ ...x, rect: rects[i] })) : null;
		}, 420000, 500);
		if (found && found !== "failed") report(`${tile} window`, true, `after ${((performance.now() - at) / 1000).toFixed(0)} s, ${found.map((w) => `${w.appId} ${w.rect.width}x${w.rect.height}`).join(", ")}`);
		else { await shot(`${tile}-failed`); report(`${tile} window`, false, `${JSON.stringify(await windows())}; ${await evaluate(`document.querySelector("[id^=installer-]")?.innerText.slice(-600) ?? ""`)}\n${await terminal(tile)}`); }
		return found === "failed" ? null : found;
	};
	const close = async (tile) => {
		await guest(`. /opt/wine/bin/kw-wine-env proton-arm64; timeout 20 wineserver -k; pkill -x Xwayland`, 40).catch(() => {});
		await until(async () => (await windows()).length === 0, 15000);
		await evaluate(`(() => { for (const w of KW.windows.list().filter((x) => x.name === ${JSON.stringify(tile)})) KW.windows.close?.(w.n); return 1; })()`);
	};

	for (const tile of opt("--dimmed", "").split(",").filter(Boolean)) {
		const why = await press(tile);
		report(`${tile} is dimmed`, /^not available: .*guest\/wine\/programs\.sh/.test(why), why || "it starts");
	}
	if (flag("--interrupt")) {
		await press(tiles[0]);
		const seen = await until(async () => /Downloading Wine: (?:[4-9]\d|1\d\d)/.exec(await step())?.[0], 300000, 50);
		await evaluate(`(() => { const b = [...document.querySelectorAll("[id^=installer-] button")].find((x) => /cancel/i.test(x.innerText)); b?.click(); return !!b; })()`);
		await sleep(3000);
		const left = (await guest("ls -A ~/.local/share/kw-wine 2>/dev/null", 60, "sh")).out.trim();
		report("a cancelled install leaves nothing", !!seen && left === "", `at "${seen}", left: ${JSON.stringify(left)}`);
	}
	for (const tile of tiles) {
		say(`${tile}`);
		if (tile === "wine") {
			const w = (await launch(tile, ["notepad.exe"]))?.[0];
			if (w) {
				await sleep(5000);
				const r = await rectOf(w.key), before = await picture(r);
				const text = "typed on the page 123";
				await click(r.x + r.width / 2, r.y + r.height / 2);
				await type(text);
				await sleep(3000);
				const typed = await picture(r), white = pixel(typed, Math.round(r.width / 2), Math.round(r.height / 2));
				report("wine typing", near(white, [255, 255, 255]) && changed(before, typed) > 200, `text area ${white}, ${changed(before, typed)} pixels changed`);
				await click(r.x + 14, r.y + 12); // the File menu
				const n = await until(async () => { const d = changed(typed, await picture(r)); return d > 3000 ? d : 0; }, 15000);
				report("wine menu by mouse", !!n, `${n} pixels changed`);
				await shot("wine");
				await key("Escape", "Escape", 27); await key("Escape", "Escape", 27);
				await sleep(1000);
				await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17, modifiers: 2 });
				await key("s", "KeyS", 83, { modifiers: 2 });
				await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Control", code: "ControlLeft", windowsVirtualKeyCode: 17 });
				const dialog = await until(async () => (await windows()).some((x) => /save as/i.test(x.title)), 20000);
				await sleep(3000);
				await type("kwtest\n"); // in the folder it opens on; Notepad adds .txt
				const saved = await until(async () => { const o = (await guest("cat $(find ~ -name kwtest.txt 2>/dev/null | head -1) </dev/null 2>/dev/null")).out; return o.includes(text) ? o : ""; }, 20000, 1000);
				await shot("wine-saved");
				report("wine Save As", !!saved, `dialog ${dialog ? "opened" : "not seen"}, file ${JSON.stringify(saved)}`);
			}
		} else if (tile === "winarch") {
			const ws = await launch(tile, ["winarch-arm64.exe", "winarch-x64.exe", "winarch-x86.exe"]);
			if (!offered) { offered = true; continue; }
			const out = await guest("cd ~/.apps/winarch && for a in arm64 x64 x86; do timeout 60 ./wine.sh -a $a/hello hello-$a 2>/dev/null; done", 200);
			const hello = out.out.match(/hello: \w+ program|hello: PASS/g) ?? [];
			report("winarch hello", hello.length === 6 && new Set(hello).size === 4, hello.join(", "));
			for (const w of ws ?? []) {
				const bg = await until(async () => { const p = await picture(await rectOf(w.key)); return near(pixel(p, Math.max(0, p.width - 8), Math.max(0, p.height - 8)), [32, 48, 80]) ? p : null; }, 60000, 1000);
				if (!bg) { report(`${w.appId} pixels`, false, "never its own background"); continue; }
				report(`${w.appId} pixels`, colours(bg).n > 3, `background 32,48,80, ${colours(bg).n} colours`);
			}
			await shot(tile);
			const top = (await windows()).find((w) => w.focused);
			if (top) {
				const all = await rectOf(top.key), r = { ...all, y: all.y + 48, height: 30 }; // the line "N keys, N clicks" (the one above counts frames)
				const a = await picture(r);
				await sleep(1500);
				const still = changed(a, await picture(r));
				await click(all.x + all.width - 20, all.y + all.height - 20);
				await type("abc");
				const n = await until(async () => { const d = changed(a, await picture(r)); return d > 20 ? d : 0; }, 10000);
				await sleep(1000);
				await shot(`${tile}-input`);
				report(`${top.appId} counts input`, still === 0 && !!n, `its counters' line: ${still} pixels changed before, ${n} after a click and 3 keys`);
			}
		} else if (tile === "imguidx11" || tile === "windoom") {
			const w = (await launch(tile, [tile === "windoom" ? "chocolate-doom.exe" : "imguidx11.exe"]))?.[0];
			if (w) {
				const c = await until(async () => { const p = await picture(await rectOf(w.key)), x = colours(p); return x.n > 40 && x.off > p.width * p.height / 20 ? { p, ...x } : null; }, 120000, 1000);
				report(`${tile} pixels`, !!c, c ? `${c.n} colours, ${c.off} pixels off the most common` : "blank");
				await shot(tile);
				if (!c) console.log(await terminal(tile));
				else if (tile === "windoom") {
					await sleep(3000);
					const a = await picture(await rectOf(w.key));
					for (let i = 0; i < 20; i++) await key("ArrowRight", "ArrowRight", 39);
					await sleep(1000);
					const n = changed(a, await picture(await rectOf(w.key)));
					report("windoom turns on the right arrow", a !== none && n > a.width * a.height / 4, `${n} pixels changed`);
					await shot(`${tile}-turned`);
					for (const env of flag("--timedemo") ? opt("--timedemo").split(",") : []) {
						await guest("cd ~/.apps/windoom && . /opt/wine/bin/kw-wine-env proton-arm64 && timeout 20 wineserver -k; sleep 1", 40);
						const r = await guest(`cd ~/.apps/windoom/doom && echo ${shortDemo()} | base64 -d > short.lmp && ${env} SDL_RENDER_DRIVER=direct3d timeout 240 ../wine.sh ./chocolate-doom.exe -iwad freedoom1.wad -window -geometry 640x480 -nosound -nogui -timedemo short 2>&1 | grep -a -o 'timed .*'`, 260);
						say(`windoom --timedemo ${env || "(plain)"}: ${r.out.trim() || "no result"}`);
					}
				}
			}
		} else {
			const [program, env] = CUBES[tile];
			const w = (await launch(tile, [`${tile}.exe`]))?.[0];
			if (w) {
				const look = async () => { const p = await picture(await rectOf(w.key)), x = colours(p); return { p, corner: pixel(p, Math.min(8, p.width - 1), Math.max(0, p.height - 8)), ...x }; };
				const good = (x) => near(x.corner, [32, 48, 80]) && x.n >= 16 && x.off > x.p.width * x.p.height / 20;
				let last;
				const ok = await until(async () => { last = await look(); return good(last); }, 120000, 1000);
				await sleep(2000);
				const next = await look(), moved = last.p && changed(last.p, next.p);
				report(`${tile} pixels`, ok, `corner ${last.corner} (32,48,80), ${last.n} colours, ${last.off} pixels off the background`);
				report(`${tile} animates`, next.p !== none && moved > 1000, `${moved} pixels changed`);
				await sleep(8000);
				say(`${tile}: title "${(await windows()).find((x) => x.key === w.key)?.title}"`);
				await shot(tile);
				await key("Escape", "Escape", 27);
				report(`${tile} Esc closes it`, await until(async () => !(await windows()).some((x) => x.key === w.key), 15000), "");
			}
			if (!offered) { offered = true; continue; }
			const s = await guest(`cd ~/.apps/${tile} && ${env}timeout 170 ./wine.sh -a ${program} ${tile} --frames 60`, 200);
			const said = s.out.split("\n").filter((l) => /^cube\d+: /.test(l) && !/frame 1 ok/.test(l)).map((l) => l.trim());
			report(`${tile} --frames 60`, /: PASS/.test(s.out), said.slice(-4).join(" | ") || s.out.slice(-1500));
		}
		if (!offered) { offered = true; continue; }
		say(`${tile}: ${(await guest("awk '/MemAvailable/ { print int($2 / 1024) }' /proc/meminfo")).out.trim()} MiB available, ${(await guest("sudo dmesg | grep -ciE 'out of memory|oom-kill'")).out.trim()} OOM lines`);
		await close(tile);
		if (tile === tiles[0]) {
			for (const l of JSON.parse(await evaluate(`JSON.stringify(KW.ui.logView.lines.map((x) => x.line).filter((x) => /^\\[app\\] .*Wine: /.test(x)))`))) say(l);
			say(`${tile}: ${(await guest("sudo du -sm ~/.local/share/kw-wine ~/.kw-wine; df -m / | tail -1")).out.trim().replace(/\s*\n\s*/g, "; ")}`);
			const id = { wine: ["notepad.exe"], winarch: ["winarch-arm64.exe"], windoom: ["chocolate-doom.exe"] }[tile] ?? [`${tile}.exe`];
			if (flag("--again")) { say(`${tile} again`); await launch(tile, id); await close(tile); }
		}
	}
	console.log(fails ? `${fails} FAILED` : "all passed");
	await cleanup();
	process.exit(fails ? 1 : 0);
} catch (e) {
	await quit(`[${secs()}] ${e.stack}`);
}
