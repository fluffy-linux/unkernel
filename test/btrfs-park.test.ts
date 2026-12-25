// SPDX-License-Identifier: MIT
// btrfs's kernel threads park (kernel/patches/linux, "btrfs: add park
// points to the cleaner and transaction kthreads"; .agents/kernel/
// parking.md): a machine whose root is btrfs, mounted read-write by the
// kernel with no initramfs, is saved and restored, as a distribution that
// is btrfs only (Fluffy) runs on Unkernel. Without the park points every
// snapshot fails: "snapshot: errno 16, btrfs-cleaner[N]:S did not park".
// Its init is test/btrfs/parktest.c (built here with zig cc, static aarch64
// musl), on a root made by mkfs.btrfs from a directory holding it. A
// snapshot the machine runs on from (its threads resumed on fresh stacks,
// in their loops' functions), then btrfs-transaction commits a write by
// itself; a snapshot it stops at, restored in a new instance: the files
// are there, a write is committed again, and the restored machine saves
// again (each thread back at its park point from its fresh stack).
//
// It needs a kernel with btrfs (kw_defconfig has none: add
// CONFIG_BTRFS_FS=y, as Fluffy's kernel does) and mkfs.btrfs on PATH;
// without either it is skipped.
//
//   UNKERNEL_TEST_KERNEL=vendor/build/kernel/vmlinux32.wasm node --test test/btrfs-park.test.ts
//   UNKERNEL_TEST_CPUS=N    the machine's CPUs, with an SMP kernel (vendor/build/kernel-smp's; default 1)
//   ZIG=path ...    zig for the guest program (default: zig on PATH)
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundledKernelUrl, createKernel, decodeSnapshot, encodeSnapshot, openDisk, type KernelInstance } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : fileURLToPath(bundledKernelUrl);
// btrfs built in: its functions are named in the kernel's name section
// (kernel/build.sh keeps it: wasm-opt -g).
const noBtrfs = !readFileSync(kernel).includes("btrfs_fill_super") && `${kernel} has no btrfs (CONFIG_BTRFS_FS=y)`;
const noMkfs = spawnSync("mkfs.btrfs", ["--version"]).status !== 0 && "no mkfs.btrfs on PATH";
const cpus = Number(process.env.UNKERNEL_TEST_CPUS || 1);
const CMDLINE = "console=hvc0 root=/dev/wda rootfstype=btrfs rootflags=commit=1 rw init=/parktest";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** The console as text; waitFor(re) resolves with the first match after `from` (default: anywhere). */
function screen(vm: KernelInstance) {
	const s = { text: "" };
	const dec = new TextDecoder();
	vm.onOutput((b) => { s.text += dec.decode(b, { stream: true }); });
	return {
		s,
		async waitFor(re: RegExp, from = 0, ms = 120000): Promise<RegExpExecArray> {
			for (const end = Date.now() + ms; ;) {
				const m = re.exec(s.text.slice(from));
				if (m) return m;
				if (/parktest: FAIL.*/.test(s.text)) throw new Error(`the guest failed:\n${s.text}`);
				if (Date.now() > end) throw new Error(`no ${re} on the console within ${ms} ms:\n${s.text}`);
				await sleep(50);
			}
		},
	};
}

test("a btrfs root's machine saved and restored: btrfs-cleaner and btrfs-transaction park, and run on after it", { skip: noBtrfs || noMkfs, timeout: 600000 }, async (t) => {
	const dir = mkdtempSync(path.join(tmpdir(), "kw-btrfs-park-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const tree = path.join(dir, "root");
	for (const d of ["proc", "sys"]) mkdirSync(path.join(tree, d), { recursive: true });
	const cc = spawnSync(process.env.ZIG ?? "zig", ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s",
		"-o", path.join(tree, "parktest"), path.join(root, "test/btrfs/parktest.c")], { encoding: "utf8" });
	assert.equal(cc.status, 0, `building parktest: ${cc.stderr}`);
	// Room to write in (a --shrink'd image has none).
	const img = path.join(dir, "root.btrfs");
	writeFileSync(img, "");
	truncateSync(img, 256 * 1048576);
	const mkfs = spawnSync("mkfs.btrfs", ["-q", "-r", tree, img], { encoding: "utf8" });
	assert.equal(mkfs.status, 0, `mkfs.btrfs: ${mkfs.stderr}`);

	const vm = await createKernel({ kernel, cpus, initrd: null, cmdline: CMDLINE, memoryMiB: 256, vsock: false, disks: [await openDisk(img)], log: () => {} });
	const a = screen(vm);
	try {
		await a.waitFor(/parktest: ready/);
		assert.equal(vm.stats().cpus, cpus);
		// Saved, and running on: every task parked, then resumed on a fresh stack.
		await vm.snapshot();
		let from = a.s.text.length;
		vm.write("commit\n");
		await a.waitFor(/parktest: committed \d+/, from);
		// Saved where it stops.
		const snap = decodeSnapshot(encodeSnapshot(await vm.snapshot({ stop: true })));
		await vm.exited;

		const vm2 = await createKernel({ kernel, cpus, restore: snap, vsock: false, disks: [await openDisk(img)], log: () => {} });
		const b = screen(vm2);
		try {
			vm2.write("check\n");
			await b.waitFor(/parktest: kept/);
			from = b.s.text.length;
			vm2.write("commit\n");
			await b.waitFor(/parktest: committed \d+/, from);
			await vm2.snapshot();
			vm2.write("check\ndone\n");
			const x = await vm2.exited;
			assert.equal(x.code, 0, `the restored machine powered off (${JSON.stringify(x)}):\n${b.s.text}`);
		} finally {
			await vm2.stop().catch(() => {});
		}
	} finally {
		await vm.stop().catch(() => {});
	}
});
