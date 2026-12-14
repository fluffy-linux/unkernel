// SPDX-License-Identifier: MIT
// kwbox (guest/src/kwbox.c) linked with every tool, as the base's kw
// layer has it, and with only some (tty, 9p and cmd, a distribution's
// guest that needs no more): each runs the TOOLs it was linked with, and
// its usage names those alone. Built for this host with its C compiler
// (CC, else cc), as each tool's source builds alone (guest/base/build.sh's
// objects, without its cross compiler).
//
//   node --test test/kwbox.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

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

test("kwbox linked with every tool runs each", () => {
	const bin = kwbox("all", ["kwvsock", "kwshm", "kwtty", "kw9p", "kwwasi", "kwcmd", "kwhotplug", "vtest_bridge"]);
	assert.deepEqual(run(bin), { code: 2, err: usage("tty 9p vsock shm wasi cmd hotplug vtest") });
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
