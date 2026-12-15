#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// An x86-64 Linux Vulkan program (e.g. an Unreal Engine game) on guest
// Vulkan in headless Chrome with WebGPU: a kernel bundle with the x86
// front end (branch x86-exp; .agents/x64.md) boots the base shell with
// the disk of x86-root.sh, which the script below mounts at /mnt/r and
// chroots into (proc, sys, dev and a tmpfs /tmp in it). The program runs
// there as uid 1000 (/usr/bin/runas) with KWVK_DEBUG=1, from /game, for
// at most --secs seconds; its output, the page's log (the renderer's
// "[vk] kwvk: ..." lines: refused pipelines, lost devices) and the
// guest's console go to --out. The SDK runs from its sources (js/), the
// translator is $KW_BUILD/vk/kwvk-naga.wasm.
//
//   node test/vk/x86-game-check.mjs --kernel BUNDLE [--disk FILE] [--secs S] [--mem MIB] [--out DIR] [--browser BIN] [--capture-shaders] [--env NAME=VALUE]... [--wayland [--every S] [--click S:X,Y;...]] -- PROGRAM ARGS...
//
// PROGRAM is a path in the disk's root, e.g. for Unreal Engine 5.0's
// IslandScene (x86-root.sh OUT DIR with the game's Linux directory):
//
//   node test/vk/x86-game-check.mjs --kernel ../x86-exp/vendor/build/bundle/unkernel.wasm -- \
//     /game/IslandScene/Binaries/Linux/IslandScene IslandScene -vulkan -RenderOffScreen \
//     -nosound -stdout -FullStdOutLogOutput -unattended -NoSplash -ResX=640 -ResY=360 -windowed
//
// (-featureleveles31: the mobile renderer.) The browser: the Playwright
// Chromium (BIN or $CHROME), the only one with a WebGPU adapter here: on
// SwiftShader, or on the host's GPU with --gpu or KW_GPU=1 (test/chromium.ts).
// --capture-shaders writes every shader the translator or the WGSL compiler
// refuses to --out: shader-fail-N.spv, .json (the options and the error)
// and, for the WGSL compiler's refusals, .wgsl (vk-host.ts KWVK_CAPTURE).
// --wayland (a disk made by x86-root.sh --wayland): the program gets a
// window and presents: wland/headless on the page serves the relay
// (/usr/lib/kw/wlandr --external-buffers, started by the base shell outside
// the chroot; its socket in /run/kwvk-wl), SDL_VIDEODRIVER=wayland, and
// swapchain images reach the page as external buffers (vm.vk.externalImage);
// every --every seconds (default 10) the window's last frame goes to --out
// as frame-<s>s.png (without -RenderOffScreen, which makes no window);
// --click S:X,Y;... clicks the window at (X, Y) (its pixels) S seconds
// after the program starts (e.g. a menu's button).
// --env NAME=VALUE (repeatable) sets a variable for PROGRAM (e.g.
// KWVK_EXTERNAL=0, KWVK_TRACE=/tmp/trace).
// Prints the renderer's stats and errors. Exit 0 when the page ran the
// script, 2 when it did not.
import { spawn } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { playwrightChromium, webgpuFlags } from "../chromium.ts";

process.removeAllListeners("warning"); // stripTypeScriptTypes is experimental
const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const build = process.env.KW_BUILD ? resolve(process.env.KW_BUILD) : join(root, "vendor/build");
const argv = process.argv.slice(2);
const dash = argv.indexOf("--");
const args = dash >= 0 ? argv.slice(0, dash) : argv;
const program = dash >= 0 ? argv.slice(dash + 1) : [];
const opt = (name, dflt) => {
	const i = args.indexOf(name);
	return i >= 0 ? args[i + 1] : dflt;
};
const kernel = opt("--kernel") ? resolve(opt("--kernel")) : "";
const disk = resolve(opt("--disk", join(build, "vk/x86-root.ext4")));
const naga = join(build, "vk/kwvk-naga.wasm");
const secs = Number(opt("--secs", "600"));
const browser = opt("--browser", process.env.CHROME || playwrightChromium());
for (const [f, what] of [[kernel, "--kernel (a bundle with the x86 front end)"], [disk, "the disk (test/vk/x86-root.sh)"], [naga, "the translator (vk/build.sh naga)"]]) {
	if (!f || !existsSync(f)) {
		console.error(`no ${f || "file"}: ${what}`);
		process.exit(2);
	}
}
if (!program.length) {
	console.error("no program (after --)");
	process.exit(2);
}
const out = resolve(opt("--out", "") || mkdtempSync("/tmp/kwvk-x86."));
mkdirSync(out, { recursive: true });
const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const wayland = args.includes("--wayland");
const envs = args.flatMap((a, i) => (a === "--env" && /^\w+=/.test(args[i + 1] || "") ? [args[i + 1]] : []));
const script = `R=/mnt/r
mkdir -p $R && mount -t ext4 /dev/wda $R || exit 2
mount -t proc proc $R/proc; mount -t sysfs sys $R/sys; mount --bind /dev $R/dev; mount -t tmpfs tmp $R/tmp
export HOME=/home/user KWVK_DEBUG=1${envs.map((e) => ` ${quote(e)}`).join("")}
${wayland ? `[ -x $R/usr/lib/kw/wlandr ] || { echo "no /usr/lib/kw/wlandr: a disk made by x86-root.sh --wayland"; exit 2; }
mount -t tmpfs run $R/run; W=$R/run/kwvk-wl; mkdir -p $W; chmod 755 $W
XDG_RUNTIME_DIR=$W setsid $R/usr/lib/kw/wlandr --link vsock:2:1023 --display kwvk-w --external-buffers </dev/null >/tmp/wlandr.log 2>&1 &
i=0; while [ ! -S $W/kwvk-w ] && [ $i -lt 100 ]; do sleep 0.1; i=$((i+1)); done
[ -S $W/kwvk-w ] || { echo "wlandr did not start:"; cat /tmp/wlandr.log; exit 2; }
chmod 777 $W/kwvk-w
export XDG_RUNTIME_DIR=/run/kwvk-wl WAYLAND_DISPLAY=kwvk-w SDL_VIDEODRIVER=wayland
` : ""}cd $R/game
chroot $R /usr/bin/runas ${program.map(quote).join(" ")} >/tmp/program.log 2>&1 &
P=$!
i=0; while kill -0 $P 2>/dev/null && [ $i -lt ${secs} ]; do sleep 1; i=$((i+1)); done
kill -9 $P 2>/dev/null; wait $P; echo "program status $? after $i s"
cat /tmp/program.log
${wayland ? "echo '--- wlandr'; cat /tmp/wlandr.log\n" : ""}`;
writeFileSync(join(out, "run.sh"), script);
const WEBGPU_FLAGS = webgpuFlags();
const pageLog = join(out, "page.log"), consoleLog = join(out, "console.log");
writeFileSync(pageLog, "");
writeFileSync(consoleLog, "");
function sendFile(req, res, file, type) {
	const st = statSync(file);
	const h = { "content-type": type, "accept-ranges": "bytes", "cache-control": "no-cache" };
	const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
	let start = 0, end = st.size - 1, status = 200;
	if (m) {
		start = Number(m[1]);
		if (m[2]) end = Math.min(Number(m[2]), st.size - 1);
		status = 206;
		h["content-range"] = `bytes ${start}-${end}/${st.size}`;
	}
	h["content-length"] = String(end - start + 1);
	res.writeHead(status, h);
	if (req.method === "HEAD") res.end();
	else createReadStream(file, { start, end }).pipe(res);
}
let resolveResult;
const result = new Promise((r) => (resolveResult = r));
const server = createServer(async (req, res) => {
	const p = decodeURIComponent(new URL(req.url, "http://x").pathname);
	if (req.method === "POST") {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = Buffer.concat(chunks);
		res.end("ok");
		if (p === "/log") {
			appendFileSync(pageLog, body + "\n");
			console.log(`page: ${body}`);
		} else if (p === "/console") appendFileSync(consoleLog, body);
		else if (p.startsWith("/file/") && /^[\w.-]+$/.test(p.slice(6))) writeFileSync(join(out, p.slice(6)), body);
		else if (p === "/result") resolveResult(body.toString());
		return;
	}
	if (p === "/img/unkernel.wasm") return sendFile(req, res, kernel, "application/wasm");
	if (p === "/img/x86-root.ext4") return sendFile(req, res, disk, "application/octet-stream");
	if (p === "/img/run.sh") return sendFile(req, res, join(out, "run.sh"), "text/plain");
	if (p === "/js/kwvk-naga.wasm") return sendFile(req, res, naga, "application/wasm");
	if (p.startsWith("/wland/") && /^[\w.-]+$/.test(p.slice(7))) {
		const file = join(root, "web/node_modules/wland/dist", p.slice(7));
		if (existsSync(file)) return sendFile(req, res, file, file.endsWith(".wasm") ? "application/wasm" : file.endsWith(".mjs") ? "text/javascript" : "application/octet-stream");
	}
	if (p === "/test/x86-game.html" || p === "/test/x86-game-page.js") return sendFile(req, res, join(here, p.slice(6)), p.endsWith(".js") ? "text/javascript" : "text/html");
	if (p.startsWith("/js/")) {
		const rel = normalize(p.slice(1)), file = join(root, rel);
		if (rel.startsWith("js/") && existsSync(file) && statSync(file).isFile()) {
			if (file.endsWith(".ts")) {
				res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store" });
				const code = stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip", sourceUrl: rel });
				res.end(code);
				return;
			}
			return sendFile(req, res, file, file.endsWith(".wasm") ? "application/wasm" : /\.m?js$/.test(file) ? "text/javascript" : "application/octet-stream");
		}
	}
	res.writeHead(404);
	res.end();
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const pageUrl = `http://127.0.0.1:${server.address().port}/test/x86-game.html?t=${secs + 120}&mem=${opt("--mem", "3072")}${args.includes("--capture-shaders") ? "&capture=1" : ""}${wayland ? `&wayland=1&every=${opt("--every", "10")}&click=${encodeURIComponent(opt("--click", ""))}` : ""}`;
console.log(`== ${pageUrl}\n   output in ${out}`);
const chrome = spawn(browser, [...WEBGPU_FLAGS, "--no-first-run", `--user-data-dir=${join(out, "chromium-profile")}`, pageUrl], { stdio: ["ignore", "ignore", "pipe"] });
let chromeErr = "";
chrome.stderr.on("data", (d) => (chromeErr += d));
chrome.on("error", (e) => {
	console.error(`cannot run ${browser}: ${e.message}`);
	process.exit(2);
});
const exited = new Promise((r) => chrome.on("exit", () => r(null)));
const body = await Promise.race([result, exited, new Promise((r) => setTimeout(() => r(null), (secs + 300) * 1000))]);
chrome.kill("SIGKILL");
server.close();
writeFileSync(join(out, "chromium.log"), chromeErr);
await exited;
rmSync(join(out, "chromium-profile"), { recursive: true, force: true });
if (body === null) {
	console.error(`no result from the page (or the browser exited); see ${out}`);
	process.exit(2);
}
writeFileSync(join(out, "result.json"), body);
const res = JSON.parse(body);
if (res.error) {
	console.log(`FAIL the page: ${res.error}`);
	process.exit(2);
}
const output = existsSync(join(out, "output.txt")) ? readFileSync(join(out, "output.txt"), "utf8") : "";
console.log(output.split("\n")[0]);
const r = res.stats?.renderer ?? {};
console.log(`renderer: ${res.status?.state}; submits ${r.submits}, draws ${r.draws}, dispatches ${r.dispatches}, presents ${r.presents} (external ${r.externalPresents}), bytes read ${r.bytesRead}, pipelines ${r.pipelines}, errors ${r.errors}, lost ${r.lost}`);
if (res.wayland) {
	const { frames = [], ...wl } = res.wayland;
	console.log(`wayland: ${JSON.stringify(wl)}`);
	for (const f of frames) console.log(`  ${f.name}: ${f.width}x${f.height}, ${f.colours} colours, ${(f.black * 100).toFixed(1)}% black, mean ${f.mean}`);
}
for (const line of new Set(readFileSync(pageLog, "utf8").split("\n").map((l) => l.replace(/^\[[\d.]+\] /, "")).filter((l) => l.startsWith("[vk]")))) console.log(line);
console.log(`output in ${out}`);
process.exit(0);
