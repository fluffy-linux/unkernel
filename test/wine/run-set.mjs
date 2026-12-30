#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The Windows test programs (apps/MANIFEST.md, vendor/wine-tests) in the
// guest, compared with what they do under Wine on a real machine. A cell is
// flavour x architecture x Direct3D layer: one VM in headless Chromium
// (browser-check.mjs) that runs each program with a time limit of its own.
//
//   node test/wine/run-set.mjs --gpu [--flavour F,...] [--arch A,...]
//        [--layer L,...] [--suite S,...] [--only PROGRAM,...] [--jobs N]
//        [--timeout S] [--out DIR] [--port N] [--no-sound] [--fresh]
//        [--env NAME=VALUE]... [--disk FILE] [--kernel FILE] [--tree DIR]
//        [--profile DELAY,SECONDS --cdp-port N]
//   node test/wine/run-set.mjs --table [--out DIR]     the table again
//   node test/wine/run-set.mjs --list                  programs and layers
//
// Flavours: proton-arm64 (default), wow64, i386, proton-x86_64, amd64,
// debian-arm64. Architectures: aarch64, x86_64, i686 (default: those the
// flavour runs). Layers:
//   none     sanity: no Direct3D
//   gl       wined3d on OpenGL (virgl), with ddraw, d3d8 to d3d11 and WGL
//   vk       wined3d on its Vulkan renderer (kwvk)
//   vkd3d    Direct3D 12 on the Wine's own vkd3d, and plain Vulkan
//   dxvk-1   DXVK 1.10.3 (dxvk-2, dxvk-3: 2.7.1, 3.2.1)
//   vkd3d-proton   Direct3D 12 on vkd3d-proton 3.2
// Suites: sanity, cubes, probes (the default), winetest, apps. --only takes a
// program (cube9: all its variants; cube9:, the plain one), a variant (cube9:sm3) or
// probe11/TEST,... for some tests of a probe.
//
// A result is one of
//   pass    exit 0
//   known   only what fails upstream too (KNOWN: the manifest's host runs), or
//           needs a shader stage that WebGL2 and WebGPU lack (STAGES)
//   FAIL    a test failed, or the picture is wrong
//   CRASH   an unhandled exception      HANG   no end within its time
//   START   the program did not get as far as its first test
//   BLANK   it ran for its time, but its last picture is the empty desktop
//   LOST    the VM or the page died with it
// A probe with failures, a crash or a hang runs what did not pass again, each
// test in a process of its own, and those results count.
//
// Writes to --out (default vendor/build/wine/set) FLAVOUR-ARCH-LAYER.json,
// into which a later run merges its programs (--fresh: does not), a directory
// of the same name with each program's log and its last frame when that is
// wrong (PROGRAM.png, and .ref.png as it should be), and table.md. Exit 0
// when every program passed or is known.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { encodePng } from "./xwd.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const build = process.env.KW_BUILD ? resolve(process.env.KW_BUILD) : join(root, "vendor/build");
const tests = join(root, "vendor/wine-tests");
const args = process.argv.slice(2);
const opt = (name, dflt) => (args.includes(name) ? args[args.indexOf(name) + 1] : dflt);
const all = (name) => args.flatMap((a, i) => (a === name ? [args[i + 1]] : []));
const list = (name, dflt) => opt(name, dflt)?.split(",");
const out = resolve(opt("--out", join(build, "wine/set")));

const ARCHS = { "debian-arm64": ["aarch64"], wow64: ["x86_64", "i686"], amd64: ["x86_64", "i686"], i386: ["i686"], "proton-x86_64": ["x86_64", "i686"], "proton-arm64": ["aarch64", "x86_64", "i686"] };
const LAYERS = ["none", "gl", "vk", "vkd3d", "dxvk-1", "dxvk-2", "dxvk-3", "vkd3d-proton"];
const D3D = "d3d8,d3d9,d3d10,d3d10_1,d3d10core,d3d11,dxgi,d3d12,d3d12core";
const W = ["gl", "vk"], DX = ["dxvk-1", "dxvk-2", "dxvk-3"], D12 = ["vkd3d", "vkd3d-proton"];

// name, suite, directory, arguments, layers, seconds
const P = (name, suite, dir, argv, layers, secs, more) => ({ name, exe: name.split(":")[0], suite, dir, argv, layers, secs, ...more });
const cube = (name, argv, layers) => P(name, "cubes", "d3d", `--frames 60 ${argv}`, layers, 100, { dump: true });
const wt = (exe, unit, layers, secs, more) => P(`${exe}:${unit}`, "winetest", "probes", unit, layers, secs, { exe: `winetest/${exe}`, winetest: true, ...more });
const app = (name, dir, exe, argv, layers, secs, more) => P(name, "apps", dir, argv, layers, secs, { exe, app: true, ...more });
const PROGRAMS = [
	...["hello", "threads", "files", "seh", "x87", "exit"].map((n) => P(n, "sanity", "sanity", "", ["none"], 90)),
	P("gdi", "sanity", "sanity", "--frames 5", ["none"], 90),
	P("sound", "sanity", "sanity", "", ["none"], 90),
	cube("cubedd", "", W),
	cube("cube8", "", [...W, "dxvk-2", "dxvk-3"]),
	cube("cube9", "", [...W, ...DX]),
	cube("cube9:sm3", "--sm3", [...W, ...DX]),
	cube("cube9:ff", "--ff", [...W, ...DX]),
	cube("cube9:ex", "--ex", [...W, ...DX]),
	cube("cube10", "", [...W, ...DX]),
	cube("cube11", "", [...W, ...DX]),
	cube("cube11:flip", "--flip", [...W, ...DX]),
	cube("cube11:fl9_1", "--fl 9_1", [...W, ...DX]),
	cube("cube12", "", D12),
	cube("cube12:dxil", "--dxil", D12),
	cube("cubegl", "", ["gl"]),
	cube("cubevk", "", ["vkd3d"]),
	P("probe9", "probes", "probes", "", [...W, ...DX], 240, { probe: true }),
	P("probe9:reset", "probes", "probes", "--only present_and_reset", W, 90),
	P("probe11", "probes", "probes", "", [...W, ...DX], 300, { probe: true }),
	P("probe12", "probes", "probes", "", D12, 300, { probe: true }),
	P("modes", "probes", "probes", "", [...W, ...DX], 180, { probe: true }),
	P("hlslrt", "probes", "probes", "", [...W, ...DX], 180, { probe: true }),
	wt("ddraw_test", "refcount", ["gl"], 180),
	wt("d3d9_test", "stateblock", ["gl"], 300),
	wt("d3d8_test", "stateblock", ["gl"], 300),
	wt("d3d12_test", "d3d12", ["vkd3d"], 300),
	wt("d3dcompiler_47_test", "reflection", ["gl"], 180),
	wt("d3dcompiler_47_test", "hlsl_d3d11", ["gl"], 300),
	wt("d3dcompiler_43_test", "hlsl_d3d11", ["gl"], 300),
	wt("d3d9_test", "d3d9ex", ["gl"], 400),
	wt("ddraw_test", "ddrawmodes", ["gl"], 300),
	...["dx9", "dx10", "dx11", "opengl3", "dx12"].map((a) =>
		app(`imgui-${a}`, "apps/imgui/ARCH", `imgui-${a}`, "", a === "dx12" ? D12 : a === "opengl3" ? ["gl"] : [...W, ...DX], 120, { env: "KW_FRAMES=100" })),
	...["triangle", "gears"].map((a) => app(`vkd3d-${a}`, "apps/vkd3d-demos/ARCH", `vkd3d-${a}`, "", D12, 40, { runs: true })),
	app("doom", "apps/chocolate-doom", "ARCH/chocolate-doom", "-iwad '..\\data\\freedoom1.wad' -window -geometry 640x480 -timedemo '..\\data\\short'", [...W, ...DX], 300, { env: "SDL_RENDER_DRIVER=direct3d", runs: true, want: /timed (\d+) gametics in (\d+) realtics[^\n]*/ }),
	app("doom:d3d11", "apps/chocolate-doom", "ARCH/chocolate-doom", "-iwad '..\\data\\freedoom1.wad' -window -geometry 640x480 -timedemo '..\\data\\short'", [...W, ...DX], 300, { env: "SDL_RENDER_DRIVER=direct3d11", runs: true, want: /timed (\d+) gametics in (\d+) realtics[^\n]*/ }),
	...[["map", "02.Quake3Map", "b"], ["terrain", "12.TerrainRendering", "b"], ["occlusion", "26.OcclusionQuery", "b"], ["shaders", "10.Shaders", "b\\ny"], ["gl", "02.Quake3Map", "a"]].map(([n, exe, keys]) =>
		app(`irrlicht:${n}`, "apps/irrlicht", `irrlicht-1.8.5/bin/Win32-VisualStudio/${exe}`, "", n === "gl" ? ["gl"] : [...W, ...DX], 60, { runs: true, stdin: `${keys}\\n`, archs: ["i686"] })),
	...[["d3d9", [...W, ...DX]], ["d3d11", [...W, ...DX]], ["gl", ["gl"]]].map(([r, layers]) =>
		app(`fteqw:${r}`, "apps/fteqw", "ARCH/fteqw", `-basedir '..\\data\\lite' -window -width 640 -height 480 +set vid_renderer ${r} +set pkg_autoupdate 0 -condebug +set log_enable 1 +timedemo demo1`, layers, 420, { runs: true, tail: "data/lite/fte/qconsole.log", want: /[0-9]+ frames +[0-9.]+ seconds +[0-9.]+ fps/ })),
	...[["fr08", "fr08v101", 60], ["kkrieger", "pno0001", 180]].map(([n, exe, secs]) => app(n, `apps/${n}`, `i686/${exe}`, "", [...W, ...DX], secs, { runs: true, archs: ["i686"], keys: true, optional: true })),
];

// What fails on a real GPU under Wine 11.23 too (MANIFEST.md): per layer, a
// probe's tests or `true` for the whole program; the totals of a Wine test.
// Wine 11.0 has two more than 11.23 (run on the same machine with llvmpipe,
// 2026-12-30): a buffer texture, and its HLSL compiler lacks stores to
// structured buffers (E5017).
const W11 = { probe11: ["texture_buffer"] }, HLSL = { hlslrt: ["compile_and_run"] };
const KNOWN = {
	gl: { "cube11:fl9_1": true, probe11: ["sample_mask", ...W11.probe11], ...HLSL },
	vk: { "cube11:fl9_1": true, probe9: ["ff_diffuse", "ff_fog", "msaa4_resolve", "srgb", "autogen_mips", "query_occlusion_event"], probe11: ["sampler_border", "sampler_border_linear"], ...HLSL },
	vkd3d: { probe12: ["execute_indirect_draws", "bundle", "cached_pipeline", "render_pass"] },
	"dxvk-1": HLSL, "dxvk-2": HLSL, "dxvk-3": HLSL,
};
// What WebGL2 and WebGPU have no stage for (.agents/wine.md): not looked for
// as a gap, but listed apart from what upstream fails.
const STAGES = { probe11: ["geometry_shader", "geometry_layers", "stream_output", "tessellation"], probe12: ["geometry_shader", "tessellation"] };

// The first 1000 tics of Freedoom's 7117-tic demo: the whole one takes so
// long in the guest that slow and hung look the same.
const wad = join(tests, "apps/chocolate-doom/data/freedoom1.wad"), shortDemo = join(dirname(wad), "short.lmp");
if (existsSync(wad) && !existsSync(shortDemo)) {
	const b = readFileSync(wad), dir = b.readUInt32LE(8);
	for (let i = 0; i < b.readUInt32LE(4); i++) {
		const e = dir + 16 * i, at = b.readUInt32LE(e);
		if (b.toString("latin1", e + 8, e + 16).replace(/\0.*/, "") !== "DEMO1") continue;
		writeFileSync(shortDemo, Buffer.concat([b.subarray(at, at + 13 + 4 * 1000), Buffer.from([0x80])])); // header, tics, end
	}
}

if (args.includes("--list")) {
	for (const p of PROGRAMS) console.log(`${p.suite.padEnd(9)} ${p.name.padEnd(28)} ${p.layers.join(" ")}`);
	process.exit(0);
}

function bmpToPng(file) {
	const b = readFileSync(file), width = b.readInt32LE(18), h = b.readInt32LE(22), height = Math.abs(h), step = b.readUInt16LE(28) / 8;
	const at = b.readUInt32LE(10), stride = (width * step + 3) & ~3, data = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const s = at + (h < 0 ? y : height - 1 - y) * stride + x * step;
			data.set([b[s + 2], b[s + 1], b[s], 255], (y * width + x) * 4);
		}
	return encodePng({ width, height, data });
}

const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
/** The guest's shell command of a program in a cell, and the files it needs. */
function command(p, cell) {
	const { arch, layer } = cell, files = {};
	const env = [];
	// the Direct3D of the layer, whatever the prefix has (a Proton prefix, DXVK)
	if (["gl", "vk", "vkd3d"].includes(layer)) env.push(`export WINEDLLOVERRIDES="$WINEDLLOVERRIDES;${D3D}=b"`);
	if (layer === "vk") env.push('export WINE_D3D_CONFIG="renderer=vulkan${WINE_D3D_CONFIG:+,$WINE_D3D_CONFIG}"');
	if (DX.includes(layer) || layer === "vkd3d-proton") env.push("export DXVK_LOG_LEVEL=${DXVK_LOG_LEVEL:-warn} DXVK_LOG_PATH=none");
	env.push('export WINEDEBUG="${KW_WINEDEBUG:--all,err+all,fixme-all,+loaddll}"');
	if (p.env) env.push(`export ${p.env}`);
	const top = p.dir.replace("ARCH", arch), dir = join(tests, top);
	const exe = p.exe.replace("ARCH", arch) + (p.exe.endsWith("fteqw") && arch === "x86_64" ? "64" : "");
	const add = (d, as) => {
		for (const f of readdirSync(d)) {
			const path = join(d, f);
			if (statSync(path).isDirectory()) {
				if (!["i686", "x86_64", "aarch64"].includes(f) || f === arch) add(path, `${as}/${f}`);
			} else files[`${as}/${f}`] = path;
		}
	};
	const get = [];
	let cmd;
	if (p.app) {
		if (!existsSync(join(dir, `${exe}.exe`))) return null;
		add(dir, top);
		const base = exe.split("/").at(-1), sub = exe.split("/").slice(0, -1).join("/") || ".";
		cmd = `rm -rf /tmp/app; cp -r /mnt/wine-test/files/${top} /tmp/app; chmod -R u+w /tmp/app; cd ${q(`/tmp/app/${sub}`)}\n`;
		if (p.keys) cmd += "( for i in 1 2 3 4; do sleep 6; xdotool key Return 2>/dev/null; done ) &\n";
		const run = `wine ${q(`${base}.exe`)} ${p.argv}`;
		// a program that does not end by itself: until what it prints is there, or its time is over
		if (p.runs) {
			cmd += `${p.stdin ? `printf '${p.stdin}' | ` : ""}timeout -k 5 ${p.secs - 15} ${run} >/tmp/app.out 2>&1 & a=$!\n`;
			cmd += `while kill -0 $a 2>/dev/null; do sleep 1; ${p.want ? `grep -aqE ${q(p.want.source.replaceAll("\\d", "[0-9]").replace(/\[\^\\n\].*/, ""))} /tmp/app.out ${p.tail ? `/tmp/app/${p.tail}` : ""} 2>/dev/null && { echo "== seen"; kill $a; break; };` : ""} done; wait $a; r=$?; cat /tmp/app.out; ${p.tail ? `echo "== ${p.tail}"; tail -n 60 /tmp/app/${p.tail};` : ""} wineserver -k; wineserver -w; exit $r`;
		} else cmd += run;
	} else {
		const d = p.dir === "probes" && p.winetest ? `probes/${arch}/winetest` : `${top}/${arch}`, base = exe.replace("winetest/", "");
		const host = join(tests, d, `${base}.exe`);
		if (!existsSync(host)) return null;
		files[`${d}/${base}.exe`] = host;
		const g = `/mnt/wine-test/files/${d}/${base}.exe`;
		let argv = p.argv;
		if (p.dump) {
			const f = p.name.replace(":", "-");
			argv += ` --dump 'Z:\\tmp\\${f}.bmp'`;
			get.push(`/tmp/${f}.bmp`, `/tmp/${f}.bmp.ref.bmp`);
		}
		const some = p.tests ? `--only ${p.tests.join(",")}` : "";
		cmd = `cd /tmp; wine ${g} ${argv} ${some}`;
		if (p.probe)
			// what did not pass again, alone
			cmd = `cd /tmp; timeout -k 5 ${p.secs / 2} wine ${g} ${argv} ${some} >/tmp/probe.out 2>&1; r=$?; cat /tmp/probe.out
[ $r != 0 ] || exit 0
[ $r != 124 ] || { echo "== timeout"; wineserver -k; }
for t in $(${p.tests ? `echo ${p.tests.join(" ")}` : `wine ${g} --list 2>/dev/null | tr -d '\\r'`}); do
	grep -aqE ": (PASS|SKIP) $t(:|.?$)" /tmp/probe.out && continue
	echo "== alone $t"; timeout -k 5 45 wine ${g} --only $t; e=$?; echo "== alone $t: exit $e"; [ $e != 124 ] || wineserver -k
done; exit $r`;
	}
	return { cmd: `${env.join("\n")}\n${cmd}`, files, get };
}

/** Adds a note of the host's unless one like it, numbers aside, is there. */
const note = (set, x) => [...set].some((y) => y.replace(/\d+/g, "") === x.replace(/\d+/g, "")) || set.add(x);

/** A program's result from its log. */
function judge(p, cell, code, ms, text, notes) {
	const lines = text.replaceAll("\r", "").split("\n");
	const r = { status: "pass", exit: code, ms, notes };
	const fps = /fps ([\d.]+)/.exec(text) ?? /([\d.]+) fps/.exec(text);
	if (fps) r.fps = Number(fps[1]);
	const dlls = new Set();
	for (const m of text.matchAll(/Loaded L"[^"]*?\\\\([^"\\]+)" at \S+ (native|builtin)/g)) if (/^(d3d\w*|dxgi|ddraw|wined3d|libvkd3d-1|winevulkan)\.dll$/i.test(m[1])) dlls.add(`${m[1].toLowerCase()} ${m[2]}`);
	if (dlls.size) r.dlls = [...dlls];
	const known = KNOWN[cell.layer]?.[p.name];
	const errors = lines.filter((l) => /FAIL |CRASH|Unhandled|\berr:|err: |kwvk: |assert|panick/i.test(l) && !/openxr|winebth|summary/i.test(l)).filter((l, i, a) => a.indexOf(l) === i);
	r.errors = errors.slice(0, 12).map((l) => l.slice(0, 300));
	const crash = /wine: Unhandled|Unhandled (page fault|exception)|CRASH 0x|wineserver crashed/i.exec(text);
	if (p.probe) {
		// the last word on a test is its run alone
		const state = {}, why = {};
		let alone = "";
		for (const l of lines) {
			let m = /^== alone (\w+)(: exit (\d+))?/.exec(l);
			if (m) {
				alone = m[1];
				if (m[2] && m[3] !== "0" && !/^(FAIL)$/.test(state[alone])) (state[alone] = m[3] === "124" ? "HANG" : "CRASH"), (why[alone] = `exit ${m[3]}`);
				continue;
			}
			m = /^\w+: (PASS|FAIL|SKIP) (\w+)(?:: (.*))?$/.exec(l);
			if (m) (state[m[2]] = m[1]), (why[m[2]] = m[3] ?? "");
			else if ((m = /^\w+: CRASH (.*)/.exec(l)) && alone) (state[alone] = "CRASH"), (why[alone] = m[1]);
			else if ((m = /^\w+: FAIL (.*)/.exec(l))) (state[alone || "init"] = "FAIL"), (why[alone || "init"] = m[1]);
		}
		const names = Object.keys(state), bad = names.filter((n) => !["PASS", "SKIP"].includes(state[n]));
		r.passed = names.filter((n) => state[n] === "PASS").length;
		r.skipped = names.filter((n) => state[n] === "SKIP");
		r.failed = Object.fromEntries(bad.map((n) => [n, `${state[n] === "FAIL" ? "" : `${state[n]} `}${why[n]}`]));
		const limits = bad.filter((n) => STAGES[p.name]?.includes(n));
		if (limits.length) r.limits = limits;
		const gaps = bad.filter((n) => !(Array.isArray(known) && known.includes(n)) && !limits.includes(n));
		if (!names.length) r.status = code === 124 ? "HANG" : crash ? "CRASH" : code === 0 && /: PASS/.test(text) ? "pass" : "START";
		else if (gaps.length) r.status = r.passed ? "FAIL" : "START";
		else if (bad.length) r.status = "known";
		else if (code !== 0) r.status = "pass"; // what failed in one process passes alone
		if (code !== 0 && !bad.length) r.together = code; // worth knowing all the same
		return r;
	}
	if (p.winetest) {
		const m = /(\d+) tests executed \((\d+) marked as todo, (?:\d+ as flaky, )?(\d+) failures?\), (\d+) skipped/.exec(text);
		if (m) (r.tests = Number(m[1])), (r.failures = Number(m[3]));
		r.errors = lines.filter((l) => /Test failed|Unhandled/.test(l)).slice(0, 12).map((l) => l.slice(0, 240));
	}
	if (p.want) {
		const m = p.want.exec(text);
		if (m) (r.says = m[0]), (r.fps = /timed (\d+) gametics in (\d+)/.test(m[0]) ? Math.round((Number(m[1]) * 35) / Number(m[2])) : Number(/([\d.]+) fps/.exec(m[0])[1])), (r.status = "pass");
		else r.status = crash ? "CRASH" : code === 124 ? "HANG" : "START";
		return r;
	}
	if (p.runs) {
		r.status = crash ? "CRASH" : code === 124 || code === 0 ? "pass" : "START";
		return r;
	}
	if (code === 0) return r;
	// FEX (GE-Proton11-20's) does not raise the divide error: FEX-Emu/FEX issue 6097
	if (p.name === "seh" && cell.flavour === "proton-arm64" && cell.arch !== "aarch64") {
		const bad = lines.filter((l) => /^seh: .* FAIL$/.test(l));
		if (bad.length === 1 && /divide by zero/.test(bad[0])) return { ...r, status: "known", errors: bad };
	}
	const m = /check: ([\d.]+)% of pixels differ/.exec(text);
	if (m) r.differ = Number(m[1]);
	r.status = known ? "known" : crash ? "CRASH" : code === 124 ? "HANG" : m || p.winetest || p.suite === "sanity" ? "FAIL" : "START";
	return r;
}

const flavours = list("--flavour", "proton-arm64"), suites = list("--suite", "sanity,cubes,probes"), only = list("--only");
function wanted(p, cell) {
	if (!p.layers.includes(cell.layer) || (p.archs && !p.archs.includes(cell.arch))) return null;
	if (!only) return suites.includes(p.suite) && !p.optional ? p : null;
	const some = only.filter((o) => o.includes("/") && o.split("/")[0] === p.name).map((o) => o.split("/")[1]);
	if (some.length) return { ...p, tests: some };
	return only.some((o) => o === p.name || o === p.name.split(":")[0] || o === `${p.name}:`) ? p : null;
}

async function runCell(cell, port) {
	const dir = join(out, cell.id), file = join(out, `${cell.id}.json`);
	mkdirSync(dir, { recursive: true });
	const record = !args.includes("--fresh") && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { ...cell, results: {} };
	let todo = PROGRAMS.map((p) => wanted(p, cell)).filter(Boolean).map((p) => ({ p, c: command(p, cell) })).filter((x) => x.c);
	for (let round = 0; todo.length; round++) {
		const vm = join(dir, "vm");
		rmSync(vm, { recursive: true, force: true });
		mkdirSync(vm, { recursive: true });
		const id = (p) => p.name.replace(":", "-");
		const prep = `${[...DX, "vkd3d-proton"].includes(cell.layer) ? `kw-dxvk ${cell.flavour} ${cell.layer}` : ""}
wineserver -w; wineserver -p900; wine cmd /c ver`;
		const secs = (p) => Math.round((Number(opt("--timeout")) || p.secs) + (p.probe ? 45 * 6 : 0));
		const steps = [{ name: "prep", cmd: prep, timeout: 300, shotAt: 299 },
			...todo.map(({ p, c }) => ({ name: id(p), cmd: c.cmd, get: c.get, timeout: secs(p), shotAt: p.shotAt ?? (p.app ? 10 : 15) }))];
		writeFileSync(join(vm, "steps.json"), JSON.stringify({ files: Object.assign({}, ...todo.map((x) => x.c.files)), steps }));
		const argv = [join(here, "browser-check.mjs"), "--flavour", cell.flavour, "--steps-file", join(vm, "steps.json"), "--out", vm, "--port", String(port)];
		if (cell.arch === "i686") argv.push("--bits", "32");
		for (const a of ["--gpu", "--capture-shaders"]) if (args.includes(a)) argv.push(a);
		if (!args.includes("--no-sound")) argv.push("--sound");
		for (const a of ["--mem", "--cpus", "--disk", "--kernel", "--tree", "--profile", "--cdp-port"]) if (opt(a)) argv.push(a, opt(a));
		for (const e of all("--env")) argv.push("--env", e);
		await new Promise((r) => {
			const c = spawn(process.execPath, argv, { stdio: ["ignore", "pipe", "inherit"] });
			let log = "";
			c.stdout.on("data", (d) => (log += d));
			c.on("exit", () => (writeFileSync(join(vm, "check.log"), log), r()));
		});
		// the host's own notes (translator and renderer errors) come before the step's end in the page's log
		const notes = {}, ends = {};
		let some = new Set();
		for (const l of existsSync(join(vm, "page.log")) ? readFileSync(join(vm, "page.log"), "utf8").split("\n") : []) {
			const x = l.replace(/^\[[\d.]+\] /, ""), m = /^([\w.@+-]+): exit (\S+), (\d+) ms/.exec(x);
			if (m && !m[1].endsWith("-shot")) (notes[m[1]] = [...some]), (ends[m[1]] = { code: Number(m[2]), ms: Number(m[3]) }), (some = new Set());
			else if (/^\[(vk|gl)\] (?!link|ready)|a write to the guest failed|^error/.test(x)) note(some, x.slice(0, 400));
		}
		const done = (x) => ends[id(x.p)] && existsSync(join(vm, `${id(x.p)}.log`));
		const save = ({ p }, r) => {
			record.results[p.name] = { ...r, when: new Date().toISOString().slice(0, 16) };
			console.log(`${["pass", "known"].includes(r.status) ? "  " : "! "}${r.status.padEnd(6)} ${cell.id} ${p.name}  ${(r.ms / 1000).toFixed(1)} s${r.fps ? `, ${r.fps} fps` : ""}${r.failed ? `, ${r.passed} passed ${Object.entries(r.failed).map(([k, v]) => `\n             ${k}: ${v.slice(0, 160)}`).join("")}` : r.status === "pass" ? "" : `\n             ${(r.errors[0] ?? "").slice(0, 200)}`}`);
		};
		for (const x of todo.filter(done)) {
			const n = id(x.p), text = readFileSync(join(vm, `${n}.log`), "utf8"), e = ends[n];
			const r = judge(x.p, cell, e.code, e.ms, text, notes[n].slice(0, 20));
			writeFileSync(join(dir, `${n}.log`), text);
			for (const s of ["", ".ref"]) rmSync(join(dir, `${n}${s}.png`), { force: true });
			if (!["pass", "known"].includes(r.status) && x.p.dump) {
				for (const [from, to] of [[`${n}.${n}.bmp`, n], [`${n}.${n}.bmp.ref.bmp`, `${n}.ref`]]) {
					const f = join(vm, from);
					if (existsSync(f) && statSync(f).size > 54) writeFileSync(join(dir, `${to}.png`), bmpToPng(f));
				}
			} else if (existsSync(join(vm, `${n}.png`))) writeFileSync(join(dir, `${n}.png`), readFileSync(join(vm, `${n}.png`)));
			// one that only had to stay alive, and left the screen as it was before it
			const shot = (f) => (existsSync(join(vm, f)) ? readFileSync(join(vm, f)) : Buffer.alloc(0));
			if (x.p.runs && !x.p.want && r.status === "pass" && shot("prep.png").length && shot(`${n}.png`).equals(shot("prep.png"))) r.status = "BLANK";
			save(x, r);
		}
		const rest = todo.filter((x) => !done(x));
		if (rest.length) {
			const why = readFileSync(join(vm, "check.log"), "utf8").split("\n").filter((l) => l.startsWith("FAIL the page")).join(" ");
			if (!ends.prep || round > 12) {
				for (const x of rest) save(x, { status: "LOST", ms: 0, errors: [`no VM: ${why}`], notes: [...some] });
				todo = [];
				continue;
			}
			save(rest[0], { status: "LOST", ms: 0, errors: [why], notes: [...some].slice(0, 20) });
		}
		todo = rest.slice(1);
	}
	record.date = new Date().toISOString().slice(0, 10);
	writeFileSync(file, `${JSON.stringify(record, null, "\t")}\n`);
	return record;
}

const short = (r) => {
	if (!r) return "";
	const bad = r.failed ? Object.keys(r.failed) : [], limits = r.limits?.length ?? 0;
	if (r.status === "pass") return r.fps ? `ok ${Math.round(r.fps)}` : r.passed ? `ok ${r.passed}` : "ok";
	if (r.status === "known") return bad.length ? `ok ${r.passed}, ${[bad.length - limits && `${bad.length - limits} known`, limits && `${limits} no stage`].filter(Boolean).join(", ")}` : "known";
	return `**${r.status}**${bad.length && r.passed ? ` ${bad.length} of ${bad.length + r.passed}` : r.differ ? ` ${r.differ}%` : r.failures ? ` ${r.failures}` : ""}`;
};
function table() {
	const cells = readdirSync(out).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(out, f), "utf8"))).filter((c) => c.results);
	const lines = [];
	for (const layer of LAYERS) {
		const cs = cells.filter((c) => c.layer === layer);
		if (!cs.length) continue;
		lines.push(`### ${layer}`, "", `| | ${cs.map((c) => `${c.flavour} ${c.arch}`).join(" | ")} |`, `| --- |${" --- |".repeat(cs.length)}`);
		for (const p of PROGRAMS) if (cs.some((c) => c.results[p.name])) lines.push(`| \`${p.name}\` | ${cs.map((c) => short(c.results[p.name])).join(" | ")} |`);
		lines.push("");
	}
	writeFileSync(join(out, "table.md"), lines.join("\n"));
	return lines.join("\n");
}

mkdirSync(out, { recursive: true });
if (args.includes("--table")) {
	console.log(table());
	process.exit(0);
}
const cells = [];
for (const flavour of flavours) {
	if (!ARCHS[flavour]) console.error(`no flavour ${flavour}: ${Object.keys(ARCHS).join(" ")}`), process.exit(2);
	for (const arch of list("--arch", ARCHS[flavour].join(",")).filter((a) => ARCHS[flavour].includes(a)))
		for (const layer of list("--layer", "none,gl,vk,vkd3d,dxvk-1")) {
			if (!LAYERS.includes(layer)) console.error(`no layer ${layer}: ${LAYERS.join(" ")}`), process.exit(2);
			// DXVK's releases have x86 DLLs only
			if (arch === "aarch64" && (DX.includes(layer) || layer === "vkd3d-proton")) continue;
			const cell = { id: `${flavour}-${arch}-${layer}`, flavour, arch, layer, gpu: args.includes("--gpu") ? "host" : "SwiftShader" };
			if (PROGRAMS.some((p) => wanted(p, cell))) cells.push(cell);
		}
}
if (!cells.length) console.error("nothing to run: --list has the programs and their layers"), process.exit(2);
let bad = 0;
const port = Number(opt("--port", "0"));
await Promise.all(Array.from({ length: Number(opt("--jobs", "1")) }, async (_, slot) => {
	for (let cell; (cell = cells.shift()); ) {
		const ran = new Date().toISOString().slice(0, 16), r = await runCell(cell, port && port + slot);
		bad += Object.values(r.results).filter((x) => x.when >= ran && !["pass", "known"].includes(x.status)).length;
	}
}));
table();
console.log(`table: ${join(out, "table.md")}`);
process.exit(bad ? 1 : 0);
