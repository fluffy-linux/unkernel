// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Trees out of parts of archives (web/src/picked.ts), with recipes from
// guest/wine/upstream.py for an archive made here: every way a deflate block
// can begin in a byte, sparse files, long names, edits, a server that fails.
// Needs python3 and GNU tar.
//   node --test web/test/picked.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeTree, readRange, readRecipe, recipeBytes, gnuTar, type Recipe } from "../src/picked.ts";
import type { KernelHandle } from "../src/sdk.ts";

const EPOCH = 1_700_000_000, URL_ = "https://host/up.tar.gz";
const tmp = mkdtempSync(join(tmpdir(), "kw-picked-"));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

/** Bytes that compress to about a half, with references far back; the same each run. */
let seed = 1;
const rand = () => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) >>> 16;
const noise = (n: number) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = i > 9000 && rand() % 5 ? b[i - 9000 + (i >> 12) % 7]! : 32 + (rand() % 64); return b; };

const up = join(tmp, "up/top"), tree = join(tmp, "tree"), gz = join(tmp, "up.tar.gz");
mkdirSync(up, { recursive: true });
for (let i = 0; i < 40; i++) writeFileSync(join(up, `f${String(i).padStart(2, "0")}`), noise(300_000 + i * 1111));
writeFileSync(join(up, "f07"), Buffer.concat([noise(5000), Buffer.alloc(200_000), noise(70_001), Buffer.alloc(9000)])); // holes
writeFileSync(join(up, "holes"), Buffer.concat(Array.from({ length: 60 }, () => Buffer.concat([noise(4096), Buffer.alloc(8192)])))); // more runs than one header has
execFileSync("tar", ["-czf", gz, "-C", join(tmp, "up"), "top"]);
const long = "d/".repeat(60) + "file";
mkdirSync(join(tree, "d/".repeat(60)), { recursive: true });
mkdirSync(join(tree, "apps/empty"), { recursive: true });
for (const f of ["f03", "f07", "f13", "f14", "f22", "f31", "f39", "holes"]) cpSync(join(up, f), join(tree, f));
cpSync(join(up, "f27"), join(tree, long));
const edited = readFileSync(join(up, "f17"));
edited[1000]! ^= 1; edited[200_000]! ^= 1;
writeFileSync(join(tree, "f17"), edited);
writeFileSync(join(tree, "small"), "in no archive\n");
writeFileSync(join(tree, "script"), "#!/bin/sh\n");
chmodSync(join(tree, "script"), 0o755);
symlinkSync(`/${long}`, join(tree, "link"));
execFileSync("python3", ["-I", join(import.meta.dirname, "../../guest/wine/upstream.py"), tree, join(tmp, "r.json"), String(EPOCH), `${URL_}=${gz}`]);
const recipe = JSON.parse(readFileSync(join(tmp, "r.json"), "utf8")) as Recipe;
const archive = readFileSync(gz);

let asked = 0;
const serve = (reply?: (from: number, to: number) => Response | null) => {
	asked = 0;
	globalThis.fetch = (async (_url: string, init: RequestInit) => {
		asked++;
		const [, a, b] = /bytes=(\d+)-(\d+)/.exec((init.headers as Record<string, string>).range!)!;
		return reply?.(+a!, +b!) ?? new Response(archive.subarray(+a!, +b! + 1), { status: 206 });
	}) as typeof fetch;
};
const opts = (signal = new AbortController().signal) => ({ url: (u: string) => u, signal });

test("a tree is made byte for byte, sparse, from ranges of the archive", async () => {
	serve();
	const out = join(tmp, "out");
	mkdirSync(out);
	const p = await readRecipe(recipe, { ...opts(), write: async (e) => { execFileSync("tar", ["-xof", "-", "-C", out], { input: gnuTar(e, recipe.epoch) }); } });
	execFileSync("diff", ["-r", "--no-dereference", tree, out]);
	const ranges = recipe.archives[0]!.ranges;
	assert.ok(ranges.length > 2 && asked === ranges.length, `${ranges.length} ranges`);
	assert.ok(recipeBytes(recipe) < archive.length * 0.6);
	assert.equal(p.got, p.total);
	assert.equal(p.written, p.size);
	assert.equal(statSync(join(out, "f07")).mtimeMs, EPOCH * 1000);
	assert.equal(statSync(join(out, "script")).mode & 0o777, 0o755);
	assert.ok(statSync(join(out, "holes")).blocks * 512 < 400_000, "holes are holes");
});

test("a range may begin and end at any bit", async () => {
	// Each two neighbouring blocks of the archive, by upstream.py's own list of them.
	const py = `import sys, json; sys.argv = ["x"]
src = open(${JSON.stringify(join(import.meta.dirname, "../../guest/wine/upstream.py"))}).read().rsplit("main()", 1)[0]
exec(src); at, tar = blocks(open(${JSON.stringify(gz)}, "rb").read()); print(json.dumps(at)); open(${JSON.stringify(join(tmp, "tar"))}, "wb").write(tar)`;
	const at = JSON.parse(execFileSync("python3", ["-I", "-c", py], { encoding: "utf8" })) as [number, number | null, number][];
	const tar = readFileSync(join(tmp, "tar")), WIN = 32 << 10, seen = new Set<string>();
	const { deflateRawSync } = await import("node:zlib");
	for (let i = 0; i + 1 < at.length; i++) {
		const [pos, left, from] = at[i]!, [end, over, to] = at[i + 1]!;
		if (from < WIN) continue;
		const start = pos - (left ? 1 : 0);
		const got = await readRange(archive.subarray(start, end), left!, over ?? -1, deflateRawSync(tar.subarray(from - WIN, from)).toString("base64"), to - from);
		assert.ok(Buffer.from(got).equals(tar.subarray(from, to)), `block ${i}, bits ${left} to ${over}`);
		seen.add(`from ${left}`).add(`to ${over}`);
	}
	assert.equal(seen.size, 17, [...seen].sort().join(", ")); // 8 beginnings, 8 ends, and the archive's own
});

test("a failed range is asked for again, a wrong one ends in an error that names it", async () => {
	let n = 0;
	serve(() => (n++ === 0 ? new Response("busy", { status: 503 }) : null));
	await readRecipe(recipe, { ...opts(), write: async () => {} });
	assert.equal(asked, recipe.archives[0]!.ranges.length + 1);
	const [start, length] = recipe.archives[0]!.ranges[1]!;
	serve((a, b) => { if (a !== start) return null; const x = Buffer.from(archive.subarray(a, b + 1)); x[length >> 1]! ^= 4; return new Response(x, { status: 206 }); });
	await assert.rejects(readRecipe(recipe, { ...opts(), write: async () => {} }), new RegExp(`${URL_}, ${length} bytes from ${start}: `));
});

/** A guest that is this machine, its home a directory here. */
const vmAt = (home: string) => ({
	exec: async (cmd: string, args: string[], o: { input?: Uint8Array }) => {
		try { return { exitCode: 0, stdout: execFileSync(cmd, args, { input: o.input, env: { ...process.env, HOME: home }, encoding: "utf8", stdio: "pipe" }), stderr: "" }; }
		catch (e) { const x = e as { status: number; stderr: string }; return { exitCode: x.status, stdout: "", stderr: x.stderr }; }
	},
}) as unknown as KernelHandle;

test("a tree is whole or missing, and made once for two that want it", async () => {
	const home = join(tmp, "home"), stop = new AbortController();
	mkdirSync(home);
	const vm = vmAt(home), ls = () => execFileSync("find", [home, "-mindepth", "1", "-maxdepth", "2", "-printf", "%P\n"], { encoding: "utf8" }).trim().split("\n").filter(Boolean).sort();
	serve(() => { if (asked === 2) stop.abort(); return null; });
	await assert.rejects(makeTree(vm, "~/x/wine-1", recipe, opts(stop.signal)));
	assert.deepEqual(ls(), ["x"]);
	serve();
	let waited = 0;
	mkdirSync(join(tmp, "own/more"), { recursive: true });
	writeFileSync(join(tmp, "own/more/prog"), "ours");
	const pack = async () => new Uint8Array(execFileSync("tar", ["-czf", "-", "-C", join(tmp, "own"), "more"]));
	await assert.rejects(makeTree(vm, "~/x/wine-1", recipe, { ...opts(), pack: () => Promise.reject(new Error("no pack")) }), /no pack/);
	assert.deepEqual([ls(), asked], [["x"], 0]);
	const both = await Promise.all([1, 2].map(() => makeTree(vm, "~/x/wine-1", recipe, { ...opts(), pack, onWait: () => waited++ })));
	assert.deepEqual([waited, both.filter(Boolean).length, asked], [1, 1, recipe.archives[0]!.ranges.length]);
	assert.deepEqual(ls(), ["x", "x/wine-1"]);
	assert.equal(readFileSync(join(home, "x/wine-1/more/prog"), "utf8"), "ours");
	rmSync(join(home, "x/wine-1/more"), { recursive: true });
	execFileSync("diff", ["-r", "--no-dereference", tree, join(home, "x/wine-1")]);
});

test("the page's Wine recipe has the scripts as they are in test/wine/", () => {
	const root = join(import.meta.dirname, "../..");
	const wine = JSON.parse(readFileSync(join(root, "web/src/apps/wine/recipe.json"), "utf8")) as Recipe;
	for (const [name, x, b] of wine.inline.filter((f) => f[0].startsWith("bin/")))
		assert.ok(x === 1 && Buffer.from(b, "base64").equals(readFileSync(join(root, "test/wine", name.slice(4)))), `${name}: run guest/wine/recipe.sh`);
	assert.equal(wine.inline.filter((f) => f[0].startsWith("bin/")).length, 3);
	const id = readFileSync(join(root, "web/src/apps/wine/id.ts"), "utf8");
	assert.ok(id.includes(`WINE_ID = "${wine.id}"`) && id.includes(`WINE_BYTES = ${recipeBytes(wine)};`), "id.ts is recipe.json's");
});
