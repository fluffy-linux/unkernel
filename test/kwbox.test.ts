// SPDX-License-Identifier: MIT
// kwbox (guest/src/kwbox.c) linked with every tool, as the base's kw
// layer has it, and with only some (tty, 9p and cmd, a distribution's
// guest that needs no more): each runs the TOOLs it was linked with, and
// its usage names those alone. Built for this host with its C compiler
// (CC, else cc), as each tool's source builds alone (guest/base/build.sh's
// objects, without its cross compiler). And kwbox wherever a guest has
// it: the SDK runs it by name, kwtty's sessions find it on the guest's
// own PATH, and kwcmd's links point at the kwbox that made them.
//
//   node --test test/kwbox.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readlinkSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { KWBOX, noKwbox } from "../js/core/mounts.ts";

const root = path.join(import.meta.dirname, "..");
const cc = process.env.CC || "cc";
const work = mkdtempSync(path.join(tmpdir(), "kwbox-test-"));
test.after(() => rmSync(work, { recursive: true, force: true }));

/** Each tool's object, its main renamed, as guest/base/build.sh compiles it. */
const objects = new Map<string, string>();
function object(tool: string): string {
	let o = objects.get(tool);
	if (!o) {
		o = path.join(work, `${tool}.o`);
		const src = tool === "vtest_bridge" ? ["-DVTEST_BRIDGE_STREAM_ONLY", path.join(root, "gl/bridge/vtest-bridge.c")]
			: [path.join(root, "guest/src", `${tool}.c`)];
		execFileSync(cc, ["-O2", "-c", `-Dmain=${tool}_main`, "-o", o, ...src], { stdio: "pipe" });
		objects.set(tool, o);
	}
	return o;
}

/** kwbox linked with TOOLS, in a directory of its own (it is told apart from a host command by its name). */
function kwbox(name: string, tools: string[]): string {
	const dir = path.join(work, name);
	mkdirSync(dir);
	const bin = path.join(dir, "kwbox");
	execFileSync(cc, ["-O2", "-o", bin, path.join(root, "guest/src/kwbox.c"), ...tools.map(object)], { stdio: "pipe" });
	return bin;
}

const run = (bin: string, ...args: string[]) => {
	const r = spawnSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
	return { code: r.status, err: r.stderr };
};
const usage = (tools: string) => `usage: kwbox TOOL [ARG...], TOOL one of ${tools} growfs\n`;

/** kwwasi is musl's alone (its spawn sets the ids by posix_spawnattr_t's __fn): with another C library every tool is all but it. */
const musl = !/^#define __GLIBC__ /m.test(execFileSync(cc, ["-E", "-dM", "-include", "features.h", "-x", "c", "/dev/null"], { encoding: "utf8" }));

test("kwbox linked with every tool runs each", () => {
	const bin = kwbox("all", ["kwvsock", "kwshm", "kwtty", "kw9p", ...musl ? ["kwwasi"] : [], "kwcmd", "kwhotplug", "vtest_bridge"]);
	assert.deepEqual(run(bin), { code: 2, err: usage(`tty 9p vsock shm ${musl ? "wasi " : ""}cmd hotplug vtest`) });
	assert.deepEqual(run(bin, "9p"), { code: 2, err: "usage: kwbox 9p NAME MOUNTPOINT [ro]\n" });
	assert.match(run(bin, "vsock").err, /^usage: kwbox vsock /);
});

test("kwbox linked with tty, 9p and cmd has those TOOLs alone", () => {
	const bin = kwbox("some", ["kwtty", "kw9p", "kwcmd"]);
	assert.deepEqual(run(bin), { code: 2, err: usage("tty 9p cmd") });
	assert.deepEqual(run(bin, "9p"), { code: 2, err: "usage: kwbox 9p NAME MOUNTPOINT [ro]\n" });
	assert.match(run(bin, "tty").err, /^usage: kwbox tty /);
	for (const t of ["vsock", "shm", "wasi", "hotplug", "vtest"]) assert.deepEqual(run(bin, t), { code: 2, err: usage("tty 9p cmd") }, t);
});

test("the SDK runs kwbox by name, and knows a guest without one by kwtty's refusal", () => {
	assert.equal(KWBOX, "kwbox");
	assert.ok(noKwbox("exec kwbox: No such file or directory"));
	assert.ok(!noKwbox("kw9p: mount /host: Permission denied"));
});

test("kwtty's sessions get the guest's own PATH, the one kwtty was started with, else the usual one", () => {
	const src = path.join(work, "kwtty-path.c");
	writeFileSync(src, `#define main kwtty_main
#include "${path.join(root, "guest/src/kwtty.c")}"
#undef main
int main(void)
{
	struct account a = { "u", "/home/u", "/bin/sh", 1000, 1000 };
	char *d[5];

	if (account_env(&a, d))
		return 1;
	puts(d[4]);
	return 0;
}
`);
	const bin = path.join(work, "kwtty-path");
	execFileSync(cc, ["-O2", "-o", bin, src], { stdio: "pipe" });
	const env = (e: Record<string, string>) => spawnSync(bin, [], { encoding: "utf8", env: e }).stdout;
	assert.equal(env({ PATH: "/sw/*/bin" }), "PATH=/run/kw/bin:/home/u/.local/bin:/sw/*/bin:/usr/lib/kw/bin\n");
	assert.equal(env({}), "PATH=/run/kw/bin:/home/u/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/kw/bin\n");
});

test("kwcmd's links point at the kwbox that made them, wherever it is", () => {
	const run = path.join(work, "run-kw");
	const o = path.join(work, "kwcmd-here.o");
	execFileSync(cc, ["-O2", "-c", "-Dmain=kwcmd_main", `-DKWCMD_RUN="${run}"`, "-o", o, path.join(root, "guest/src/kwcmd.c")], { stdio: "pipe" });
	const dir = path.join(work, "here");
	mkdirSync(dir);
	const bin = path.join(dir, "kwbox");
	execFileSync(cc, ["-O2", "-o", bin, path.join(root, "guest/src/kwbox.c"), object("kwtty"), object("kw9p"), o], { stdio: "pipe" });
	const links = () => Object.fromEntries(readdirSync(path.join(run, "bin")).sort().map((n) => [n, readlinkSync(path.join(run, "bin", n))]));
	execFileSync(bin, ["cmd", "sync", "hello", "upper"]);
	assert.deepEqual(links(), { hello: realpathSync(bin), upper: realpathSync(bin) });
	execFileSync(bin, ["cmd", "sync", "upper"]);
	assert.deepEqual(links(), { upper: realpathSync(bin) });
	// Another kwbox (the guest's moved): its sync takes the links over.
	const moved = path.join(work, "moved");
	mkdirSync(moved);
	copyFileSync(bin, path.join(moved, "kwbox"));
	execFileSync(path.join(moved, "kwbox"), ["cmd", "sync", "upper"], { stdio: "pipe" });
	assert.deepEqual(links(), { upper: realpathSync(path.join(moved, "kwbox")) });
});
