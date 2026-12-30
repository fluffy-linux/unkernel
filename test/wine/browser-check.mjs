#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Direct3D in Wine on guest GL (virgl on WebGL2) and guest Vulkan (kwvk on
// WebGPU), in headless Chromium (.agents/wine.md): the prepared disks
// (disk.mjs --prefixes), the SDK from its sources. For a flavour it runs
// kwd3d.exe (pe/) under Xvfb:
//
//   vk             the Vulkan device a Windows program sees
//   gl             the GL renderer it sees
//   d3d9 d3d11 d3d12          Wine's own wined3d (GL) and vkd3d
//   d3d9@dxvk-1 d3d11@dxvk-2 d3d12@vkd3d-proton ...   the same program on
//                  that layer (kw-dxvk), in the same prefix
//   d3d11:vulkan   wined3d on its Vulkan renderer
//   vulkaninfo     the guest's arm64 one, all of it
//
//   node test/wine/browser-check.mjs --flavour NAME [--probes A,B,...] [--gpu]
//        [--bits 32] [--cmd SHELL] [--env NAME=VALUE]... [--mem MIB] [--cpus N]
//        [--timeout S] [--out DIR] [--capture-shaders] [--files DIR] [--disk FILE]
//        [--steps-file JSON] [--sound] [--port N] [--tree DIR]
//        [--profile DELAY,SECONDS --cdp-port N] [--kernel FILE]
//
// --gpu (or KW_GPU=1): the host's GPU, else SwiftShader (test/chromium.ts).
// --timeout: seconds per step (default 300). --cmd: SHELL (as the user, the
// flavour's kw-wine-env sourced, DISPLAY set) instead of the probes. --files
// DIR: also at /mnt/wine-test/files in the guest. --steps-file: the steps
// from a file instead (run-set.mjs writes it), { files: { NAME: PATH },
// steps: [{ name, cmd, timeout, shotAt, get: [GUEST PATH] }] }; each file of
// `get` is written to --out as STEP.BASENAME, and the check ends when a step
// is a minute over its time. --sound: a sound card whose output goes nowhere.
// --tree: another worktree whose js/ and vendor/build to test (its ICDs and
// kernel, but this one's scripts and Wine disks). --port: of its HTTP server on 127.0.0.1 (default a free one). Writes a .log and a .png
// (the X screen, every 20 s while it runs: the last) per step to --out (default
// vendor/build/wine/browser). The disks are read over HTTP and never
// written. --profile: host-profile.mjs, once the program of the first step
// (of a steps file: the second) draws, to --out/profile.*. The ICDs of vendor/build/vk (vk/icd/build.sh, also x86_64 and
// i386) replace the image's. Exit 0 when every step's program passed.
import { spawn } from "node:child_process";
import { appendFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { dirname, join, normalize, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { playwrightChromium, realGpu, webgpuFlags } from "../chromium.ts";
import { profile as hostProfile } from "./host-profile.mjs";
import { decodeXwd, encodePng } from "./xwd.mjs";

process.removeAllListeners("warning"); // stripTypeScriptTypes is experimental
const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const root = resolve(opt("--tree", join(here, "../..")));
const own = process.env.KW_BUILD ? resolve(process.env.KW_BUILD) : join(here, "../../vendor/build");
const build = args.includes("--tree") ? join(root, "vendor/build") : own;
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const flavour = opt("--flavour", "wow64");
const probes = opt("--probes", "vk,gl,d3d9,d3d11,d3d12").split(",");
const out = resolve(opt("--out", join(own, "wine/browser")));
mkdirSync(out, { recursive: true });
const arch = { "debian-arm64": "aarch64", i386: "i386" }[flavour] ?? (opt("--bits") === "32" ? "i386" : "x86_64");

const files = {};
const add = (as, path) => {
	if (statSync(path).isDirectory()) for (const f of readdirSync(path)) add(`${as}/${f}`, join(path, f));
	else files[as] = path;
};
for (const f of ["kw-wine", "kw-wine-env", "kw-dxvk"]) add(f, join(here, f));
add("pe", join(own, `wine/pe/${arch}`));
if (opt("--files")) add("files", resolve(opt("--files")));
const given = opt("--steps-file") ? JSON.parse(readFileSync(opt("--steps-file"), "utf8")) : null;
for (const [as, path] of Object.entries(given?.files ?? {})) add(`files/${as}`, path);
for (const [a, d] of [["arm64", ""], ["x86_64", "x86_64/"], ["i386", "i386/"]])
	for (const f of ["libvulkan_kw.so", "kw_icd.json"]) if (existsSync(join(build, "vk", d, f))) add(`icd/${a}/${f}`, join(build, "vk", d, f));

const setup = `set -e
install -m 755 /mnt/wine-test/kw-* /usr/local/bin/
cd /mnt/wine-test/icd
cp arm64/libvulkan_kw.so /usr/lib/kw/libvulkan_kw.so
for a in x86_64 i386; do [ ! -d $a ] || { mkdir -p /usr/lib/kw/$a; cp $a/* /usr/lib/kw/$a/; }; done
mkdir -p /opt/wine; mountpoint -q /opt/wine || mount -o ro "$(blkid -L kwwine)" /opt/wine
mkdir -p /tmp/.X11-unix; chmod 1777 /tmp/.X11-unix
setsid runuser -u user -- Xvfb :9 -noreset -screen 0 1024x768x24 -nolisten tcp </dev/null >/tmp/xvfb.log 2>&1 &
for i in $(seq 100); do [ -S /tmp/.X11-unix/X9 ] && break; sleep 0.1; done
ls /dev/dri; ls /tmp/.virgl_test 2>&1 || :`;
// Xvfb has no DRI3: Mesa renders on the vtest link (gl.md)
const env = `. /etc/profile; export DISPLAY=:9 GALLIUM_DRIVER=virpipe LIBGL_ALWAYS_SOFTWARE=1 ${all("--env").map((e) => `'${e.replaceAll("'", "'\\''")}'`).join(" ")}; . kw-wine-env ${flavour}`;
// Wine 11's EGL asks Mesa for a hardware device, which refuses LIBGL_ALWAYS_SOFTWARE
const useGlx = "wine reg add 'HKCU\\Software\\Wine\\X11 Driver' /v UseEGL /d N /f >/dev/null 2>&1; ";
const wrap = (name, cmd, secs = Number(opt("--timeout", "300")), shotAt = 20) => ({
	name,
	cmd: `${env}
{ ${cmd}
} & p=$!
( while sleep ${shotAt}; do DISPLAY=:9 xwd -root -silent -out /tmp/shot.xwd && mv /tmp/shot.xwd /tmp/early.xwd; done ) & s=$!
i=0; while kill -0 $p 2>/dev/null && [ $i -lt ${secs * 5} ]; do sleep 0.2; i=$((i+1)); done
if kill -0 $p 2>/dev/null; then echo "TIMEOUT after ${secs} s"; ps ax -o pid,stat,time,args | grep -i '\\.exe\\|wine' | head -n 30; wineserver -k; kill -9 $p; r=124; else wait $p; r=$?; fi
kill $s 2>/dev/null; exit $r`,
});
const steps = given
	? given.steps.map((s) => ({ ...wrap(s.name, s.cmd, s.timeout, s.shotAt), secs: s.timeout, get: s.get }))
	: args.includes("--cmd")
	? [wrap("cmd", opt("--cmd"))]
	: probes.map((p, i) => {
			if (p === "vulkaninfo") return wrap(p, "env -u VK_DRIVER_FILES vulkaninfo");
			const [prog, asked] = p.split("@"), [api, renderer] = prog.split(":");
			// Wine's own DLLs again after a step on a layer, in the same prefix
			const layer = asked ?? (probes[i - 1]?.includes("@") ? "wined3d" : undefined);
			return wrap(p, `${useGlx}${layer ? layer.split("+").map((l) => `kw-dxvk ${flavour} ${l};`).join(" ") : ""} ${renderer ? `wine reg add 'HKCU\\Software\\Wine\\Direct3D' /v renderer /d ${renderer} /f >/dev/null;` : "wine reg delete 'HKCU\\Software\\Wine\\Direct3D' /v renderer /f >/dev/null 2>&1;"} wine /mnt/wine-test/pe/kwd3d.exe ${api}`);
		});
const config = { files: Object.keys(files), setup, steps: steps.flatMap((s) => [s, ...(s.get ?? []).map((f) => ({ name: `${s.name}-get`, as: `${s.name}.${f.split("/").at(-1)}`, cmd: `cat '${f}'; rm -f '${f}'` })), { name: `${s.name}-shot`, as: "shot", cmd: "f=/tmp/early.xwd; [ -s $f ] || { DISPLAY=:9 xwd -root -silent -out $f; }; cat $f; rm -f $f" }]), mem: Number(opt("--mem", "3072")), cpus: Number(opt("--cpus", "1")), capture: args.includes("--capture-shaders"), sound: args.includes("--sound"), profile: args.includes("--profile") };

const images = {
	"unkernel.wasm": opt("--kernel", join(build, "bundle/unkernel.wasm")),
	"debian.erofs": join(own, "distro/debian.erofs"),
	"wine-data.img": opt("--disk", join(own, "wine/wine-data.img")),
	"wine-opt.ext4": join(own, "wine/wine-opt.ext4"),
};
for (const f of Object.values(images)) if (!existsSync(f)) console.error(`no ${f} (node test/wine/disk.mjs --prefixes)`), process.exit(2);
const pageLog = join(out, "page.log"), consoleLog = join(out, "console.log");
writeFileSync(pageLog, "");
writeFileSync(consoleLog, "");
const isolated = { "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" };
function sendFile(req, res, file, type) {
	const st = statSync(file);
	const h = { "content-type": type, "accept-ranges": "bytes", "cache-control": "no-cache", ...isolated };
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
	if (req.method === "HEAD" || !st.size) res.end();
	else createReadStream(file, { start, end }).pipe(res);
}
let resolveResult, failed = 0, watch;
// with --steps-file, no step may take more than its own time and a minute
const beat = () => {
	if (!given) return;
	clearTimeout(watch);
	watch = setTimeout(() => resolveResult(JSON.stringify({ error: "the VM or the page hangs" })), (Math.max(...given.steps.map((s) => s.timeout)) + 60) * 1000);
};
const result = new Promise((r) => (resolveResult = r));
const server = createServer(async (req, res) => {
	const url = new URL(req.url, "http://x"), p = decodeURIComponent(url.pathname);
	if (req.method === "POST") {
		const chunks = [];
		for await (const c of req) chunks.push(c);
		const body = Buffer.concat(chunks);
		res.end("ok");
		if (p === "/log") {
			appendFileSync(pageLog, `${body}\n`);
			if (args.includes("--verbose") || /adapter|setup exit|error/i.test(body)) console.log(`page: ${body}`);
		} else if (p === "/console") appendFileSync(consoleLog, body);
		else if (p.startsWith("/file/") && /^[\w.-]+$/.test(p.slice(6))) writeFileSync(join(out, p.slice(6)), body);
		else if (p.startsWith("/step/") && /^[\w.@+:-]+$/.test(p.slice(6))) {
			const name = p.slice(6);
			beat();
			if (name.endsWith("-shot")) {
				try {
					writeFileSync(join(out, `${name.slice(0, -5).replace(":", "-")}.png`), encodePng(decodeXwd(body)));
				} catch {}
				return;
			}
			const code = url.searchParams.get("code");
			writeFileSync(join(out, `${name.replace(":", "-")}.log`), body);
			if (code !== "0") failed++;
			console.log(`${code === "0" ? "ok  " : "FAIL"} ${flavour} ${name}: exit ${code}, ${(url.searchParams.get("ms") / 1000).toFixed(1)} s`);
			// a line repeated in a loop counts once
			console.log(body.toString().trim().split("\n").filter((l, i, a) => l !== a[i - 1]).slice(args.includes("--cmd") ? -60 : -14).map((l) => `     ${l.slice(0, 220)}`).join("\n"));
		} else if (p === "/result") resolveResult(body.toString());
		return;
	}
	if (p === "/config.json") return res.writeHead(200, isolated), res.end(JSON.stringify(config));
	if (p.startsWith("/files/") && files[p.slice(7)]) return sendFile(req, res, files[p.slice(7)], "application/octet-stream");
	if (p.startsWith("/img/") && images[p.slice(5)]) return sendFile(req, res, images[p.slice(5)], p.endsWith(".wasm") ? "application/wasm" : "application/octet-stream");
	if (p === "/js/kwvk-naga.wasm") return sendFile(req, res, join(build, "vk/kwvk-naga.wasm"), "application/wasm");
	if (p === "/browser.html" || p === "/browser-page.js") return sendFile(req, res, join(here, p.slice(1)), p.endsWith(".js") ? "text/javascript" : "text/html");
	const rel = normalize(p.slice(1)), file = join(root, rel);
	if (rel.startsWith("js/") && !relative(root, file).startsWith("..") && existsSync(file) && statSync(file).isFile()) {
		if (!file.endsWith(".ts")) return sendFile(req, res, file, file.endsWith(".wasm") ? "application/wasm" : "text/javascript");
		res.writeHead(200, { "content-type": "text/javascript", "cache-control": "no-store", ...isolated });
		return res.end(stripTypeScriptTypes(readFileSync(file, "utf8"), { mode: "strip", sourceUrl: rel }));
	}
	res.writeHead(404);
	res.end();
});
await new Promise((r) => server.listen(Number(opt("--port", "0")), "127.0.0.1", r));
const userData = join(out, "chromium-profile");
beat();
console.log(`== ${flavour} on ${realGpu ? "the host's GPU" : "SwiftShader"}; output in ${out}`);
const chrome = spawn(playwrightChromium(), [...webgpuFlags(), ...(args.includes("--profile") ? [`--remote-debugging-port=${opt("--cdp-port", "9222")}`] : []), "--no-first-run", `--user-data-dir=${userData}`, `http://127.0.0.1:${server.address().port}/browser.html`], { stdio: ["ignore", "ignore", "pipe"] });
let chromeErr = "";
chrome.stderr.on("data", (d) => (chromeErr += d));
if (args.includes("--profile"))
	hostProfile(Number(opt("--cdp-port", "9222")), join(out, "profile"), ...opt("--profile").split(",").map(Number)).then((t) => console.log(t), (e) => console.log(`profile: ${e}`));
const exited = new Promise((r) => chrome.on("exit", () => r(null)));
const body = await Promise.race([result, exited, new Promise((r) => setTimeout(() => r(null), (steps.reduce((t, s) => t + (s.secs ?? Number(opt("--timeout", "300"))) + 60, 300)) * 1000))]);
clearTimeout(watch);
chrome.kill("SIGKILL");
server.close();
await exited;
writeFileSync(join(out, "chromium.log"), chromeErr);
rmSync(userData, { recursive: true, force: true });
if (body) writeFileSync(join(out, "result.json"), body);
const res = body ? JSON.parse(body) : { error: "no result from the page" };
if (res.error) console.log(`FAIL the page: ${res.error}`), process.exit(2);
for (const l of new Set(readFileSync(pageLog, "utf8").split("\n").map((x) => x.replace(/^\[[\d.]+\] /, "")).filter((x) => /^\[(vk|host|gl)\]/.test(x)))) console.log(`     ${l.slice(0, 260)}`);
console.log(`${steps.length - failed} of ${steps.length} ok`);
process.exit(failed ? 1 : 0);
