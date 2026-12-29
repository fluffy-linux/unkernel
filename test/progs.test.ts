// SPDX-License-Identifier: GPL-2.0-or-later
// Programs that are WebAssembly modules (the kernel's arch/wasm/kernel/prog.c; js/core/prog.ts and
// progs.ts): what one of them leaves behind is not the next one's, and none can end the machine.
// The programs are test/progs/*.wat, assembled here with Binaryen's wasm-as and put into files as the
// kernel wants them (binfmt_wasm.c); test/progs/run.c, an aarch64 program that zig builds (and an x86-64
// one, if the kernel runs those too), starts them.
//
//   UNKERNEL_TEST_KERNEL=vendor/build/kernel/vmlinux32.wasm node --test test/progs.test.ts
//   UNKERNEL_TEST_CPUS=N   the machine's CPUs, with an SMP kernel (vendor/build/kernel-smp's; default 1)
//   WASM_AS=path           wasm-as (default: vendor/toolchain/binaryen's)
//   ZIG=path               zig for the guest's init (default: zig on PATH)
import test, { after, before, describe, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import threads, { type WorkerOptions } from "node:worker_threads";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cpuTransfer, stopCpus, type CpuEndpoint, type CpuInit } from "../js/core/cpu.ts";
import { createKernelOn } from "../js/core/create-kernel.ts";
import type { KernelHandle, KernelInstance, Platform } from "../js/core/instance.ts";
import { collectNow } from "../js/core/prog-clock.ts";
import { ENTRY_EXPORT } from "../js/core/prog-preempt.ts";
import { bundledKernelUrl, type CreateKernelOptions } from "../js/node.ts";
import { nodePlatform } from "../js/node/platform.ts";
import { spawnNodeWorker } from "../js/node/worker.ts";
import { spawnWebWorker } from "../js/web/worker.ts";
import { page } from "./web-worker.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : fileURLToPath(bundledKernelUrl);
const cpus = Number(process.env.UNKERNEL_TEST_CPUS || 1);
const wasmAs = process.env.WASM_AS ?? path.join(root, "vendor/toolchain/binaryen/bin/wasm-as");
const noProgs = !readFileSync(kernel).includes("kw_prog_syscall") && `${kernel} runs no WebAssembly programs (CONFIG_BINFMT_WASM)`;
/** The machines whose ELF files the kernel runs (x86-64's: CONFIG_WASM_X86). */
const machines = readFileSync(kernel).includes("x86_user_mode_loop") ? ["aarch64", "x86_64"] : ["aarch64"];

/** What each program imports, and its ways to the kernel. */
const PRELUDE = `
  (type $one (func (param i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (import "linux" "syscall" (func $syscall (param i64 i64 i64 i64 i64 i64 i64) (result i64)))
  (import "env" "memory" (memory 1 65536 shared))
  (import "env" "__indirect_function_table" (table $functions 1 funcref))
  (import "env" "__stack_pointer" (global $sp (mut i64)))
  (import "env" "__leaving" (global $leaving (mut i32)))
  (import "env" "__frame" (global $frame (mut i32)))
  (import "env" "__memory_base" (global $data i64))
  (import "env" "__table_base32" (global $table i32))
  (table $polls (export "kw_prog:refuel") 1 funcref)
  (global (export "resume.places") i32 (i32.const 2))
  (func $openat (param i64 i64 i64) (result i64)
    (call $syscall (i64.const 56) (local.get 0) (local.get 1) (local.get 2) (i64.const 0) (i64.const 0) (i64.const 0)))
  (func $write (param i64 i64 i64) (result i64)
    (call $syscall (i64.const 64) (local.get 0) (local.get 1) (local.get 2) (i64.const 0) (i64.const 0) (i64.const 0)))
  (func $clock_gettime (param i64 i64) (result i64)
    (call $syscall (i64.const 113) (local.get 0) (local.get 1) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))
  (func $mmap (param i64 i64 i64 i64 i64) (result i64)
    (call $syscall (i64.const 222) (local.get 0) (local.get 1) (local.get 2) (local.get 3) (local.get 4) (i64.const 0)))
  (func $instance (param i64 i64 i64) (result i64)
    (call $syscall (i64.const 1000) (local.get 0) (local.get 1) (local.get 2) (i64.const 0) (i64.const 0) (i64.const 0)))
  (func $sleep ;; for 1 ms
    (i64.store (i32.const 0x2000) (i64.const 0))
    (i64.store (i32.const 0x2008) (i64.const 1000000))
    (drop (call $syscall (i64.const 101) (i64.const 0x2000) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0))))
  (func $say (param i64 i64)
    (drop (call $write (i64.const 1) (local.get 0) (local.get 1))))
  ;; To copy a program, and to end it, the kernel wants it to have left its stack: so whoever calls these has to return at once.
  (func $leave
    (global.set $frame (i32.wrap_i64 (global.get $sp)))
    (global.set $leaving (i32.const 1)))
  (func $fork
    (drop (call $syscall (i64.const 220) (i64.const 17) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))
    (call $leave))
  (func $exit (param i64)
    (drop (call $syscall (i64.const 94) (local.get 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0) (i64.const 0)))
    (call $leave))
  ;; Function number $1 of the process, with $0.
  (func $function (param i64 i32) (result i64)
    (call_indirect $functions (type $one) (local.get 0) ${"(i64.const 0) ".repeat(15)}(local.get 1)))
`;

/** A number as WebAssembly writes it, in `size` bytes. */
const leb = (n: number, size: number) => Array.from({ length: size }, (_, i) => ((n >>> (7 * i)) & 127) | (i < size - 1 ? 128 : 0));
const custom = (name: string, content: Uint8Array) => Buffer.concat([Buffer.from([0, ...leb(1 + name.length + content.length, 5), name.length]), Buffer.from(name), content]);

/** The module of test/progs/NAME.wat; and its texts, one behind the other, which are to be at $data. */
function assemble(name: string, dir: string): [module: Buffer, texts: Buffer] {
	const texts: Buffer[] = [];
	let size = 0;
	const wat = readFileSync(path.join(root, `test/progs/${name}.wat`), "utf8").replace("@prelude@", () => PRELUDE).replace(/\(@text@ "(.*?)"\)/g, (_, s: string) => {
		const text = Buffer.from(JSON.parse(`"${s}"`) as string), at = size;
		texts.push(text);
		size += text.length;
		return `(i64.add (global.get $data) (i64.const ${at})) (i64.const ${text.length})`;
	});
	const from = path.join(dir, `${name}.wat`), to = path.join(dir, `${name}.wasm`);
	writeFileSync(from, wat);
	const as = spawnSync(wasmAs, [from, "--enable-threads", "--enable-bulk-memory", "--enable-mutable-globals", "--enable-reference-types", "--enable-tail-call", "-o", to], { encoding: "utf8" });
	assert.equal(as.status, 0, `${name}.wat: ${as.error ?? as.stderr}`);
	return [readFileSync(to), Buffer.concat(texts)];
}

/** A program as a file for the kernel: an ELF file in the first section, with everything but the code; the module; and last "resume", a second module, which only a program needs that goes on after it has left its stack. */
function program(name: string, dir: string, resume: Buffer = Buffer.from("\0asm\x01\0\0\0", "latin1")): Buffer {
	const [module, texts] = assemble(name, dir), size = texts.length;
	const segments: [type: number, address: bigint, file: number, memory: number][] = [[1, 0n, size, size], [1, 2n ** 32n, 0, 16], [0x6474e551, 0n, 0, 65536]];
	const elf = Buffer.alloc(64 + 56 * segments.length);
	elf.write("\x7fELF\x02\x01\x01", "latin1");
	elf.writeUInt16LE(3, 16); // a shared object, for
	elf.writeUInt16LE(183, 18); // AArch64
	elf.writeUInt32LE(1, 20);
	elf.writeBigUInt64LE(2n ** 32n, 24); // it begins with its first function
	elf.writeBigUInt64LE(64n, 32);
	elf.writeUInt16LE(64, 52);
	elf.writeUInt16LE(56, 54);
	elf.writeUInt16LE(segments.length, 56);
	segments.forEach(([type, address, file, memory], i) => {
		const at = 64 + 56 * i;
		elf.writeUInt32LE(type, at);
		elf.writeBigUInt64LE(BigInt(elf.length), at + 8);
		elf.writeBigUInt64LE(address, at + 16);
		elf.writeBigUInt64LE(BigInt(file), at + 32);
		elf.writeBigUInt64LE(BigInt(memory), at + 40);
	});
	return Buffer.concat([module.subarray(0, 8), custom("linux.elf", Buffer.concat([elf, texts])), module.subarray(8), custom("resume", resume)]);
}

/** An initramfs (cpio, newc). */
function cpio(files: [name: string, mode: number, content?: Uint8Array, device?: [number, number]][]): Uint8Array {
	const parts: Uint8Array[] = [];
	const put = (b: Uint8Array) => parts.push(b, new Uint8Array(-b.length & 3));
	[...files, ["TRAILER!!!", 0] as const].forEach(([name, mode, content = new Uint8Array(), [major, minor] = [0, 0]], i) => {
		const n = [i + 1, mode, 0, 0, 1, 0, content.length, 0, 0, major, minor, name.length + 1, 0].map((v) => v.toString(16).padStart(8, "0")).join("");
		put(Buffer.from(`070701${n}${name}\0`));
		put(content);
	});
	return Buffer.concat(parts);
}

describe("WebAssembly programs", { skip: noProgs }, () => {
	const dir = mkdtempSync(path.join(tmpdir(), "kw-progs-"));
	let initrd: Uint8Array;

	before(() => {
		for (const machine of machines) {
			const cc = spawnSync(process.env.ZIG ?? "zig", ["cc", "-target", `${machine}-linux-musl`, "-mcpu=baseline", "-static", "-O2", "-s", "-o", path.join(dir, `run.${machine}`), path.join(root, "test/progs/run.c")], { encoding: "utf8" });
			assert.equal(cc.status, 0, `building run: ${cc.error ?? cc.stderr}`);
		}
		initrd = cpio([
			["dev", 0o40755], ["dev/console", 0o20600, undefined, [5, 1]], ["home", 0o40755], ["mnt", 0o40755], ["proc", 0o40755], ["tmp", 0o41777],
			["run", 0o100755, readFileSync(path.join(dir, "run.aarch64"))],
			...machines.map((machine): [string, number, Uint8Array] => [`run.${machine}`, 0o100755, readFileSync(path.join(dir, `run.${machine}`))]),
			...["execs", "plugins", "limit", "past", "spin", "start", "grabs"].map((name): [string, number, Uint8Array] => [name, 0o100755, program(name, dir)]),
			["late", 0o100755, program("late", dir, assemble("late.resume", dir)[0])],
			...["thief", "forks", "plugins", "counts", "waits", "copies", "spin"].map((name): [string, number, Uint8Array] => [`home/${name}`, 0o100755, program(name, dir)]),
			["home/large", 0o100755, program("plugins", dir)], // run.c makes it so
			...[["hogs", "hogs.resume"], ["greedy", "hogs.greedy"]].map(([name, second]): [string, number, Uint8Array] => [`home/${name}`, 0o100755, program("hogs", dir, assemble(second!, dir)[0])]),
		]);
	});
	after(() => rmSync(dir, { recursive: true, force: true }));

	/** What each line's program said (test/progs/run.c), and its status. `saved`: before the first one the machine is saved, and goes on as another. `took` gets the ms that each took, `all` the lines that the machine wrote. For `busy` ms this thread does nothing else. */
	async function run(lines: string[], { platform, saved, took, all, append = "", busy, ...opts }: Partial<CreateKernelOptions> & { worker?: true; platform?: Partial<Platform>; saved?: boolean; took?: number[]; all?: string[]; append?: string; busy?: number } = {}): Promise<string[]> {
		let text = "";
		const start = async (o: Partial<CreateKernelOptions>) => {
			const vm: KernelHandle = await createKernelOn({ ...nodePlatform(bundledKernelUrl), ...platform }, { kernel, cpus, vsock: false, log: (m) => { text += `[host] ${m}\n`; }, ...o, ...opts });
			const decoder = new TextDecoder();
			vm.onOutput((b) => { text += decoder.decode(b, { stream: true }); });
			return vm;
		};
		let vm = await start({ initrd, cmdline: `console=hvc0 rdinit=/run ${append} -- ${lines.map((l) => `"${l}"`).join(" ")}`, memoryMiB: 256 });
		if (busy) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, busy);
		if (saved) {
			for (const end = Date.now() + 60000; !text.includes("run: waits") && Date.now() < end; ) await sleep(20);
			vm = await start({ restore: await vm.snapshot({ stop: true }) });
		}
		const end = await Promise.race([vm.exited, sleep(60000, undefined, { ref: false })]);
		await vm.stop().catch(() => {});
		text = text.replaceAll("\r", "");
		assert.ok(end?.code === 0 && text.includes("run: done"), `the machine ended: ${JSON.stringify(end)}\n${text}`);
		took?.push(...[...text.matchAll(/^run: \d+ took (\d+) ms$/gm)].map((m) => Number(m[1])));
		all?.push(...text.split("\n"));
		return lines.map((_, i) => new RegExp(`^run: ${i + 1}: (.*)$`, "m").exec(text)?.[1] ?? "nothing");
	}

	test("the clock starts with the first program, and no program runs before it does", async (t) => {
		const { Worker } = threads, clocks: string[] = [];
		t.after(() => { threads.Worker = Worker; });
		threads.Worker = class extends Worker {
			constructor(source: string | URL, opts?: WorkerOptions) {
				super(source, opts);
				if (opts?.eval) clocks.push(String(source));
			}
		};
		assert.deepEqual(await run([]), []);
		assert.equal(clocks.length, 0);
		assert.deepEqual(await run(["0 /spin", "0 /plugins"]), [" (signal 14)", "its own function (0)"]);
		assert.equal(clocks.length, 1);
	});

	test("the first program does not wait for the clock for long", async () => {
		const took: number[] = [];
		assert.deepEqual(await run(["0 /plugins"], { took }), ["its own function (0)"]);
		assert.ok(took.length === 1 && took[0]! < 1000, `it took ${took} ms`);
	});

	test("a machine that was saved and restored runs programs, too", async () => {
		assert.deepEqual(await run(["0 /plugins"], { saved: true }), ["its own function (0)"]);
	});

	test("without SharedArrayBuffer, as on a page that isn't isolated, the machine runs, but no such program", { skip: cpus > 1 && "several CPUs are threads that share the machine's memory" }, async (t) => {
		const { SharedArrayBuffer } = globalThis;
		t.after(() => { globalThis.SharedArrayBuffer = SharedArrayBuffer; });
		Object.assign(globalThis, { SharedArrayBuffer: undefined });
		assert.deepEqual(await run(["0 /plugins", "0 /plugins"]), [" (98)", " (98)"]);
	});

	test("programs of every kind execute each other", async () => {
		const elf = machines.map((machine) => `/run.${machine}`), chain = [...elf, "/execs", ...elf.toReversed(), "/execs", ...elf, "/plugins"].join(" ");
		assert.deepEqual(await run([`0 ${chain}`, `1000 ${chain}`]), ["its own function (0)", "its own function (0)"]);
	});

	test("a program's functions are its own, whoever had its memory before", async () => {
		assert.deepEqual(await run(["0 /plugins", "0 /plugins", "1000 /plugins /tmp/thief", "0 /plugins"]),
			["its own function (0)", "its own function (0)", "stolen (0)", "its own function (0)"]);
	});

	test("nor are they a child's that was never finished", async () => {
		assert.equal((await run(["1000 /plugins /tmp/thief /tmp/forks", "0 /plugins"]))[1], "its own function (0)");
	});

	test("no file's functions get the places of another's", async () => {
		assert.deepEqual(await run(["1000 /plugins =/home/thief", "0 /plugins"]), ["no such plug-in (1)", "its own function (0)"]);
	});

	test("new memory is zero, whoever had it before", async () => {
		assert.deepEqual(await run(["1000 /past fill", "0 /past look"]), ["filled (0)", "zeros (0)"]);
	});

	test("new memory is zero, though the last program made the memory grow itself", async () => {
		assert.deepEqual(await run(["1000 /past grow", "0 /past look"]), ["filled (0)", "zeros (0)"]);
	});

	test("a program that is at its limit is told so, and the machine goes on", async () => {
		const [said] = await run(["1000 /limit", "0 /plugins"], { programMiB: 64 });
		assert.match(said!, /^ENOMEM \([23]\)$/);
	});

	test("a module with a start function is no program, and no plug-in", async () => {
		assert.deepEqual(await run(["1000 /start", "1000 /plugins /start", "0 /plugins"]), [" (98)", "no such plug-in (1)", "its own function (0)"]);
	});

	test("nor does a program's second module get to run one", async () => {
		const said = await run(["1000 /late", "1000 /late", "0 /plugins"]);
		for (const s of said.slice(0, 2)) assert.match(s, /^ \(signal \d+\)$/);
		assert.equal(said[2], "its own function (0)");
	});

	test("a program gets nothing of its host's JavaScript, and no plug-in does", async () => {
		const [said, ...others] = await run(["1000 /grabs", "1000 /plugins /grabs", "0 /plugins"]);
		assert.match(said!, /^ \((98|signal 9)\)$/); // (with several CPUs its instance is made when execve() can't fail any more)
		assert.deepEqual(others, ["no such plug-in (1)", "its own function (0)"]);
	});

	// From here on: files that a user brings, of which nobody knows what their code does (js/core/prog-user.ts).

	/** The host has changed this module. */
	const changed = (module: WebAssembly.Module) => WebAssembly.Module.exports(module).some(({ name }) => name === ENTRY_EXPORT);

	/** The modules of such files, once for each instance that was made of them (on CPU 0, where most programs of these tests run). */
	function instances(t: TestContext): WebAssembly.Module[] {
		const { Instance } = WebAssembly, made: WebAssembly.Module[] = [];
		t.after(() => { WebAssembly.Instance = Instance; });
		WebAssembly.Instance = class extends Instance {
			constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
				super(module, imports);
				if (changed(module)) made.push(module);
			}
		};
		return made;
	}

	test("however a program computes for ever, others have their turn, and it can be ended", async () => {
		const ways = ["loop", "calls", "table", "returns", "word", "fill", "stack"], took: number[] = [];
		const lines = ways.flatMap(([way]) => [`& 1000 /tmp/hogs ${way}`, "0 /plugins", `1000 /tmp/hogs ${way!.toUpperCase()}`]);
		assert.deepEqual(await run(lines, { took }), ways.flatMap(() => [" (signal 9)", "its own function (0)", " (signal 14)"]));
		assert.ok(took.length === lines.length && took.every((ms) => ms < 5000), `they took ${took} ms`);
	});

	test("nor do programs on other CPUs wait for one that computes for ever", { skip: cpus === 1 && "there is one CPU" }, async () => {
		const took: number[] = [], others = Array<string>(8).fill("& 1000 /tmp/hogs loop"); // (that many memories are not made ahead)
		assert.deepEqual(await run(["&1 1000 /tmp/hogs loop", ...others, "0 /plugins"], { took }), [...Array<string>(9).fill(" (signal 9)"), "its own function (0)"]);
		assert.ok(took.length === 10 && took.every((ms) => ms < 10000), `they took ${took} ms`);
	});

	test("a program cannot say itself how long it runs", async () => {
		const all: string[] = [];
		assert.deepEqual(await run(["1000 /tmp/greedy stack", "1000 /tmp/greedy stack", "0 /plugins"], { all }), [" (signal 11)", " (signal 11)", "its own function (0)"]);
		assert.equal(all.filter((line) => /greedy.* cannot go on: .*kw_prog:refuel/.test(line)).length, 2, all.join("\n"));
	});

	test("what would stop the whole machine is no program, and the kernel says why", async () => {
		const all: string[] = [];
		assert.deepEqual(await run(["1000 /tmp/waits", "1000 /tmp/copies", "0 /plugins"], { all }), [" (98)", " (98)", "its own function (0)"]);
		for (const why of [/waits.*memory\.atomic\.wait/, /copies.*many places of an imported table/]) assert.ok(all.some((line) => why.test(line)), all.join("\n"));
	});

	test("nor is a file that would take the host too long to look through, or too much memory", async () => {
		const all: string[] = [];
		assert.deepEqual(await run(["1000 /tmp/large", "0 /plugins"], { all }), [" (98)", "its own function (0)"]);
		assert.ok(all.some((line) => /large cannot run: (a user's program can have 64 MB at most|it has too many sections)/.test(line)), all.join("\n"));
	});

	test("a program that can change nothing but its memory gets the instances of the last one", async (t) => {
		const made = instances(t);
		assert.deepEqual(await run(Array(3).fill("1000 /tmp/plugins")), Array(3).fill("its own function (0)"));
		assert.equal(made.length, 1);
	});

	test("but not one with a state of its own", async (t) => {
		const made = instances(t);
		assert.deepEqual(await run(Array(3).fill("1000 /tmp/counts")), Array(3).fill("for the first time (0)"));
		assert.equal(made.length, 3);
	});

	test("the same file is another module when it is the system's own", async (t) => {
		const made = instances(t), first = "for the first time (0)";
		assert.deepEqual(await run(["0 /dev/counts", "ro /dev", "0 /dev/counts", "0 /dev/counts", "rw /dev", "0 /dev/counts"]), [first, "", first, "again (0)", "", first]);
		assert.equal(made.length, 2);
	});

	test("the program that the kernel itself starts, as init, is the system's own, wherever it lies", async (t) => {
		const made = instances(t), decoder = new TextDecoder();
		let text = "";
		const vm = await createKernelOn(nodePlatform(bundledKernelUrl), { kernel, cpus, vsock: false, initrd, cmdline: "console=hvc0 rdinit=/plugins", memoryMiB: 256 });
		vm.onOutput((b) => { text += decoder.decode(b, { stream: true }); });
		await Promise.race([vm.exited, sleep(60000, undefined, { ref: false })]); // (it ends, and with it the machine)
		await vm.stop().catch(() => {});
		assert.match(text, /its own function/);
		assert.equal(made.length, 0);
	});

	test("on a machine that trusts all files (kw.trust) they are the system's own", async (t) => {
		const made = instances(t);
		assert.deepEqual(await run(["1000 /tmp/counts", "1000 /tmp/counts"], { append: "kw.trust" }), ["for the first time (0)", "again (0)"]);
		assert.equal(made.length, 0);
	});

	// (js/web/prog-store.ts. Its names are what a mount's source says: the sha256 of the image.)
	test("only files of the system's own are kept for the next visit, as they are", { skip: cpus === 1 && "the kernel for one CPU keeps none" }, async () => {
		const kept: [string, Uint8Array<ArrayBuffer>][] = [], [root, user] = ["a", "b"].map((c) => c.repeat(64));
		assert.deepEqual(await run([`0 ${root}:/plugins`, `1000 ${user}:/plugins`], { programsStore: "http://a.page/", platform: { openPrograms: async () => ({ used() {}, keep: (name, bytes) => void kept.push([name, bytes.slice()]) }) } }),
			["its own function (0)", "its own function (0)"]);
		assert.deepEqual(kept.map(([name]) => name.replace(/-.*/, "")), [root]);
		assert.ok(!changed(new WebAssembly.Module(kept[0]![1])));
	});

	// From here on: the end of a machine. A browser ends a thread only in its event loop, so there each
	// CPU's has to be then, whatever it does (js/core/cpu.ts, stopCpus()).

	const several = { skip: cpus === 1 && "there is one CPU" };
	/** One program that is the system's own, and one that a user brought. */
	const compute = ["& 0 /spin on", "&1 1000 /tmp/spin on"];

	/** The machine as its last line begins to wait ("wait N"). */
	async function waits(t: TestContext, lines: string[], platform: Partial<Platform>, opts: { worker?: true; shm?: true } = {}): Promise<KernelHandle> {
		let text = "";
		const vm: KernelHandle = await createKernelOn({ ...nodePlatform(bundledKernelUrl), ...platform }, { kernel, cpus, vsock: false, log: (m) => { text += `[host] ${m}\n`; }, initrd, cmdline: `console=hvc0 rdinit=/run -- ${lines.map((l) => `"${l}"`).join(" ")}`, memoryMiB: 256, ...opts });
		t.after(() => vm.stop());
		const there = new Promise<void>((ok) => vm.onOutput((b) => {
			text += Buffer.from(b).toString();
			if (text.includes(`run: ${lines.length}: `)) ok();
		}));
		await Promise.race([there, vm.exited.then(() => assert.fail(text)), sleep(60000, undefined, { ref: false }).then(() => assert.fail(text))]);
		return vm;
	}

	/** Threads for the CPUs, which nobody ends: but Node's threads end themselves in their event loops, when they have nothing to do. */
	function alone(t: TestContext): { spawnCpu: (init: CpuInit) => CpuEndpoint; end: () => Promise<void> } {
		let started = 0, ended = 0;
		return {
			spawnCpu(init) {
				const thread = new threads.Worker(new URL("../js/node/cpu-entry.ts", import.meta.url));
				started++;
				thread.once("exit", () => ended++);
				t.after(() => thread.terminate());
				thread.unref();
				thread.postMessage(init, cpuTransfer(init) as never);
				return { listen: (h) => void thread.on("message", h.message).on("error", h.error), terminate() {} };
			},
			async end() {
				assert.equal(started, cpus - 1);
				for (const late = Date.now() + 20000; ended < started && Date.now() < late; ) await sleep(5);
				assert.equal(ended, started);
			},
		};
	}

	for (const [what, lines] of [["wait", []], ["compute", compute]] as const) test(`when a machine is stopped all its CPUs leave the kernel, while they ${what}`, several, async (t) => {
		const { spawnCpu, end } = alone(t), vm = await waits(t, [...lines, "wait 1000"], { spawnCpu });
		await vm.stop();
		await end();
	});

	test("and when it ends itself", several, async (t) => {
		const { spawnCpu, end } = alone(t), vm = await waits(t, [...compute, "wait 1"], { spawnCpu });
		assert.equal((await vm.exited).code, 0);
		await end();
	});

	for (const cpu of ["0", "1"]) test(`and when its kernel panics on CPU ${cpu}`, several, async (t) => {
		const { spawnCpu, end } = alone(t), vm = await waits(t, [...compute, "wait 0", `die ${cpu}`], { spawnCpu });
		assert.equal((await vm.exited).kind, "panic");
		await end();
	});

	test("and when others stop them, though the programs' clock has ended before", several, async (t) => {
		const { Worker } = threads, clocks: threads.Worker[] = [];
		t.after(() => { threads.Worker = Worker; });
		threads.Worker = class extends Worker {
			constructor(source: string | URL, opts?: WorkerOptions) {
				super(source, opts);
				if (opts?.eval) clocks.push(this);
			}
		};
		const { spawnCpu, end } = alone(t), vm = await waits(t, ["&1 0 /spin on", "wait 1000"], { spawnCpu });
		await clocks[0]!.terminate();
		stopCpus((vm as KernelInstance).kernel.allCpus!);
		await end();
	});

	test("and when it is terminated, as by a page that is left; then this thread, too, keeps nothing of its memory", { skip: several.skip || (process.platform !== "linux" && "it looks at this process's threads") }, async (t) => {
		const had: WeakRef<SharedArrayBuffer>[] = [];
		const vm = await waits(t, [...compute, "wait 1000"], { spawnWorker: () => {
			const thread = spawnNodeWorker();
			t.after(() => thread.terminate());
			return { ...thread, terminate() {}, listen: (h) => thread.listen({ ...h, message(m) {
				if (m.t === "irq-share") had.push(new WeakRef(m.cpus.memory));
				if (m.t === "shm-share") had.push(new WeakRef(m.memory));
				h.message(m);
			} }) };
		} }, { worker: true, shm: true });
		const before = readdirSync("/proc/self/task"), gone = () => {
			const now = readdirSync("/proc/self/task");
			return before.filter((id) => !now.includes(id)).length;
		};
		vm.terminate();
		for (const late = Date.now() + 20000; gone() < cpus - 1 && Date.now() < late; ) await sleep(5);
		assert.ok(gone() >= cpus - 1);
		collectNow();
		assert.deepEqual(had.map((ref) => ref.deref()), [undefined, undefined]);
	});

	// In a browser the page has the workers of a kernel that runs in one of them (js/web/spare.ts).

	/** A machine as a page has it. */
	const web = { worker: true, platform: { spawnWorker: spawnWebWorker } } as const;
	const names = ["unkernel", "unkernel-clock", "unkernel-flush", ...Array.from({ length: cpus - 1 }, (_, i) => `unkernel-cpu${i + 1}`)];

	test("a page starts all workers of its machine itself, and ends them", async (t) => {
		const workers = page(t);
		assert.deepEqual(await run([...(cpus > 1 ? ["&1 1000 /tmp/hogs loop"] : []), "0 /plugins", "1000 /tmp/hogs LOOP"], web), [...(cpus > 1 ? [" (signal 9)"] : []), "its own function (0)", " (signal 14)"]);
		assert.deepEqual(workers.names, names);
		for (const late = Date.now() + 20000; workers.running() && Date.now() < late; ) await sleep(5);
		assert.equal(workers.running(), 0);
	});

	test("the first program does not wait for a page that is busy", async (t) => {
		const took: number[] = [];
		page(t);
		assert.deepEqual(await run(["0 /plugins"], { ...web, took, busy: 6000 }), ["its own function (0)"]);
		assert.ok(took[0]! < 1000, `it took ${took} ms`);
	});

	test("a spare worker that does not start is replaced", several, async (t) => {
		const workers = page(t, "unkernel-cpu1", 1), all: string[] = [];
		assert.deepEqual(await run(["&1 0 /plugins", "0 /plugins"], { ...web, all }), ["its own function (0)", "its own function (0)"]);
		assert.deepEqual(workers.names, [...names, "unkernel-cpu1"]);
		assert.ok(!all.some((l) => l.includes("CPU 1")), "the kernel has heard nothing of it");
	});

	test("a machine whose CPU gets no worker that starts ends, and says so", several, async (t) => {
		page(t, "unkernel-cpu1", Infinity);
		await assert.rejects(run(["0 /plugins"], web), /fatal: CPU 1: Error: it does not start/);
	});
});
