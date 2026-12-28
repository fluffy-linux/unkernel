// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unit tests for OpfsDisk (core/opfs-disk.ts) and the OPFS data disk
// (web/disk.ts openDataDisk({ backend: "opfs" }), importDataDisk) over an
// in-memory directory that stands in for OPFS: extents, the two-slot
// header, lazy handles and request order, discard, flush and crashes,
// write generations and snapshots, seeding cut off by a crash, growing,
// the lock, export, detach and failed writes.
//
//   node --test test/opfs-disk.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { CowDisk, ZeroBase, type OverlayStore, type StoreIndex } from "../js/core/block.ts";
import { decodeKwsparse, encodeKwsparse } from "../js/core/kwsparse.ts";
import { DiskInUseError, OPFS_EXTENT, OpfsDisk, decodeHeader, encodeHeaderSlot, type OpfsDiskDir, type OpfsHeader, type OpfsSyncFile } from "../js/core/opfs-disk.ts";
import { FakeIdb, assertSame, exportBesideWrites, random } from "./disk-helpers.ts";
import { until } from "./net-helpers.ts";
import { DATA_DISK_FENCE, fencedIdentity, importDataDisk, isFencedIdentity, openDataDisk } from "../js/web/disk.ts";
import { opfsDir } from "../js/web/opfs.ts";

const B = 4096;
const E = OPFS_EXTENT;
const MiB = 1048576;

/** One file: its bytes now, and what a crash leaves (the bytes at its last flush). */
class FakeFile {
	data = new Uint8Array(0);
	durable = new Uint8Array(0);
	open = false;
	flushes = 0;
}

const named = (name: string, msg: string) => Object.assign(new Error(msg), { name });

/**
 * An OpfsDiskDir in memory. Opening is asynchronous (a macrotask) and can be
 * held until the test releases it; writes can fail (a quota on the sum of
 * lengths, as Chromium charges it). crash() drops everything not flushed.
 */
class FakeDir implements OpfsDiskDir {
	files = new Map<string, FakeFile>();
	holdOpens = false;
	pending: Array<() => void> = [];
	opens = 0;
	quota = Infinity;
	failFlush = false;

	async list(): Promise<string[]> {
		return [...this.files.keys()];
	}

	open(name: string, create: boolean): Promise<OpfsSyncFile> {
		const run = (): OpfsSyncFile => {
			let f = this.files.get(name);
			if (!f) {
				if (!create) throw named("NotFoundError", `${name}: not found`);
				f = new FakeFile();
				this.files.set(name, f);
			}
			if (f.open) throw new DiskInUseError(`${name}: open elsewhere`);
			f.open = true;
			this.opens++;
			return this.#handle(f);
		};
		return new Promise((resolve, reject) => {
			const go = () => { try { resolve(run()); } catch (e) { reject(e); } };
			if (this.holdOpens) this.pending.push(go);
			else setTimeout(go, 0);
		});
	}

	#handle(f: FakeFile): OpfsSyncFile {
		let closed = false;
		const live = () => { if (closed) throw named("InvalidStateError", "closed"); };
		const used = () => { let n = 0; for (const x of this.files.values()) n += x.data.length; return n; };
		return {
			read: (buf, { at }) => {
				live();
				const n = Math.max(0, Math.min(buf.length, f.data.length - at));
				buf.set(f.data.subarray(at, at + n));
				return n;
			},
			write: (buf, { at }) => {
				live();
				const end = at + buf.length;
				if (end > f.data.length) {
					if (used() + end - f.data.length > this.quota) throw named("QuotaExceededError", "quota");
					const d = new Uint8Array(end);
					d.set(f.data);
					f.data = d;
				}
				f.data.set(buf, at);
				return buf.length;
			},
			getSize: () => { live(); return f.data.length; },
			flush: () => {
				live();
				if (this.failFlush) throw new Error("disk gone");
				f.durable = f.data.slice();
				f.flushes++;
			},
			close: () => { if (!closed) { closed = true; f.open = false; } },
		};
	}

	async remove(name: string): Promise<void> {
		const f = this.files.get(name);
		if (f?.open) throw new DiskInUseError(`${name}: open`);
		this.files.delete(name);
	}

	async size(name: string): Promise<number> {
		const f = this.files.get(name);
		if (!f) throw named("NotFoundError", name);
		return f.data.length;
	}

	release(): void { this.pending.shift()!(); }
	releaseAll(): void { while (this.pending.length) this.release(); }

	/** The page or browser died: every handle is gone, and each file is as at its last flush. */
	crash(): void {
		for (const f of this.files.values()) {
			f.data = f.durable.slice();
			f.open = false;
		}
	}

	extents(): number[] {
		return [...this.files.keys()].filter((n) => /^e\d+$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
	}
}

test("OPFS reuses name handles from the size scan but recreates names after removal", async () => {
	const files = new FakeDir();
	let lookups = 0;
	const h: Parameters<typeof opfsDir>[0] = {
		kind: "directory",
		async *keys() { yield* await files.list(); },
		async getDirectoryHandle() { return h; },
		async getFileHandle(name, { create = false } = {}) {
			lookups++;
			const first = await files.open(name, create);
			first.close();
			const identity = files.files.get(name);
			return {
				kind: "file",
				getFile: async () => new File([new Uint8Array(await files.size(name))], name),
				createSyncAccessHandle: async () => {
					if (files.files.get(name) !== identity) throw named("NotFoundError", name);
					return files.open(name, false);
				},
			};
		},
		removeEntry: (name) => files.remove(name),
	};
	const dir = opfsDir(h);
	(await dir.open("e0", true)).close();
	assert.equal(await dir.size!("e0"), 0);
	(await dir.open("e0", false)).close();
	assert.equal(lookups, 1);
	await dir.remove("e0");
	(await dir.open("e0", true)).close();
	assert.equal(lookups, 2);
	await files.remove("e0"); // a separate owner replaced the file name
	(await dir.open("e0", true)).close();
	assert.equal(lookups, 3);
});

const fill = (v: number, n = B) => new Uint8Array(n).fill(v);
const tick = () => new Promise((r) => setTimeout(r, 0));
const quiet = { log: () => {} };

async function rd(d: { read(off: number, v: Uint8Array[]): unknown }, off: number, len: number): Promise<Uint8Array> {
	const v = new Uint8Array(len);
	await d.read(off, [v]);
	return v;
}

/** A formatted disk of `size` bytes in a fresh directory. */
async function fresh(size = 64 * MiB, opts: { maxOpen?: number; onError?: (e: unknown) => void } = {}) {
	const dir = new FakeDir();
	const d = await OpfsDisk.open(dir, { name: "kwdisk:test", ...quiet, ...opts });
	await d.format({ identity: `test size=${size}`, size });
	return { dir, d };
}

/** The small template the data disk tests seed from: blocks 0..3 and one in extent 2. */
function template(size = 64 * MiB) {
	const blocks: Array<[number, Uint8Array]> = [[0, fill(0xa0)], [1, fill(0xa1)], [3, fill(0xa3)], [(2 * E) / B + 5, fill(0xa5)]];
	return { size, bytes: encodeKwsparse({ size, blocks }), blocks };
}

test("format: a template's blocks land in their extents, one file per extent written; absent extents read as zeros", async () => {
	const dir = new FakeDir();
	const d = await OpfsDisk.open(dir, { name: "kwdisk:t", ...quiet });
	assert.equal(d.complete, false);
	assert.throws(() => d.read(0, [new Uint8Array(B)]), /not formatted/);
	const t = template();
	await d.format({ identity: "t size=1", size: t.size, image: decodeKwsparse(t.bytes) });
	assert.equal(d.complete, true);
	assert.deepEqual(dir.extents(), [0, 2]);
	assert.equal(dir.files.get("e0")!.data.length, 4 * B, "never pre-sized: an extent is as long as its last write");
	assert.deepEqual(await rd(d, 0, 4 * B), Uint8Array.from([...fill(0xa0), ...fill(0xa1), ...fill(0), ...fill(0xa3)]));
	assert.deepEqual(await rd(d, E, 2 * B), fill(0, 2 * B), "a missing extent reads as zeros");
	assert.deepEqual(await rd(d, 2 * E + 5 * B, B), fill(0xa5));
	assert.deepEqual(await rd(d, 2 * E + 6 * B, B), fill(0), "past a short extent's end: zeros");
	const uid = d.uid;
	d.close();
	const again = await OpfsDisk.open(dir, { name: "kwdisk:t", ...quiet });
	assert.equal(again.complete, true);
	assert.equal(again.uid, uid);
	assert.equal(again.gen, 0);
	assert.equal(again.size, t.size);
	assert.equal(again.header?.origin, undefined);
	again.close();
});

test("a short generation header write fails before writing any extent", async () => {
	const { d, dir } = await fresh();
	await d.write(0, [fill(1)]);
	await d.flush();
	d.close();
	const open = dir.open.bind(dir);
	dir.open = async (name, create) => {
		const file = await open(name, create);
		if (name === "meta") {
			const write = file.write;
			file.write = (buf, pos) => write(buf.subarray(0, 20), pos);
		}
		return file;
	};
	const reopened = await OpfsDisk.open(dir, { name: d.name, ...quiet });
	assert.throws(() => reopened.write(0, [fill(2), fill(2)]), /short header write/);
	assert.equal(reopened.gen, 1);
	assert.deepEqual(await rd(reopened, 0, B), fill(1));
	reopened.close();
});

test("a short extent write returns an error but its written prefix remains dirty", async () => {
	const { d, dir } = await fresh();
	const open = dir.open.bind(dir);
	dir.open = async (name, create) => {
		const file = await open(name, create);
		if (name === "e0") {
			const write = file.write;
			file.write = (buf, pos) => write(buf.subarray(0, B), pos);
		}
		return file;
	};
	await assert.rejects(d.write(0, [fill(1), fill(2)]) as Promise<void>, /short write/);
	assert.equal(d.storedBytes, B);
	await d.flush();
	assert.deepEqual(dir.files.get("e0")?.durable, fill(1));
	d.close();
});

test("warm fragmented transfers stay synchronous and zero-fill a short extent", async () => {
	const { d } = await fresh();
	await d.write(0, [fill(1)]);
	const a = fill(2), b = fill(3), c = fill(4);
	const before = d.stats.fileWrites;
	assert.equal(d.write(0, [a, b]), undefined);
	assert.equal(d.stats.fileWrites - before, 1);
	const reads = d.stats.fileReads;
	assert.equal(d.read(0, [a, b, c]), undefined);
	assert.deepEqual(a, fill(2));
	assert.deepEqual(b, fill(3));
	assert.deepEqual(c, fill(0));
	assert.equal(d.stats.fileReads - reads, 1);
	d.close();
});

test("a queued fragmented write owns its input, and large transfers use bounded spans", async () => {
	const { d, dir } = await fresh();
	const a = fill(1, 320 * 1024), b = fill(2, 320 * 1024);
	dir.holdOpens = true;
	const written = d.write(0, [a, b]);
	a.fill(0); b.fill(0);
	dir.releaseAll();
	await written;
	assert.equal(d.stats.fileWrites, 2);
	assert.equal(d.read(0, [a, b]), undefined);
	assert.equal(d.stats.fileReads, 2);
	assert.deepEqual(a, fill(1, a.length));
	assert.deepEqual(b, fill(2, b.length));
	d.close();
});

test("sequential fragmented reads reuse a bounded window without stale bytes after writes or discard", async () => {
	const { d } = await fresh();
	const part = 64 * 1024, step = 2 * part;
	await d.write(0, [fill(1, 6 * step)]);
	const a = fill(9, part), b = fill(9, part);
	const reads = d.stats.fileReads;
	for (let i = 0; i < 3; i++) await d.read(i * step, [a, b]);
	assert.equal(d.stats.fileReads - reads, 2, "third read uses the second read's prefetched bytes");
	assert.deepEqual(a, fill(1, part));
	await d.write(3 * step, [fill(2, part)]);
	await d.read(3 * step, [a, b]);
	assert.deepEqual(a, fill(2, part));
	assert.deepEqual(b, fill(1, part));
	await d.discard(4 * step, step);
	await d.read(4 * step, [a, b]);
	assert.deepEqual(a, fill(0, part));
	assert.deepEqual(b, fill(0, part));
	await d.discard(0, E);
	await d.read(5 * step, [a, b]);
	assert.deepEqual(a, fill(0, part));
	d.close();
});

test("a failed extent cannot complete a read while a sibling can still write guest memory", async () => {
	const { d, dir } = await fresh();
	await d.write(E - B, [fill(1), fill(2)]);
	await d.flush();
	d.close();
	const reopened = await OpfsDisk.open(dir, { name: d.name, ...quiet });
	const open = dir.open.bind(dir);
	let release!: () => void;
	const hold = new Promise<void>((resolve) => { release = resolve; });
	dir.open = async (name, create) => {
		if (name === "e1") throw new Error("cannot read e1");
		if (name === "e0") await hold;
		return open(name, create);
	};
	const dst = fill(0);
	let settled = false;
	const res = Promise.resolve(reopened.read(E - B, [dst, fill(0)]));
	void res.then(() => { settled = true; }, () => { settled = true; });
	await tick();
	assert.equal(settled, false);
	release();
	await assert.rejects(res, /cannot read e1/);
	assert.deepEqual(dst, fill(1));
	reopened.close();
});

test("reads and writes across an extent boundary and over several views", async () => {
	const { dir, d } = await fresh();
	const a = fill(1, 3 * B), b = fill(2, 2 * B);
	await d.write(E - 2 * B, [a, b]); // 5 blocks from 2 before the boundary
	assert.equal(d.stats.fileWrites, 2, "one write for each contiguous span on disk");
	assert.deepEqual(dir.extents(), [0, 1]);
	assert.equal(dir.files.get("e0")!.data.length, E);
	assert.equal(dir.files.get("e1")!.data.length, 3 * B);
	const x = new Uint8Array(B), y = new Uint8Array(4 * B);
	await d.read(E - 2 * B, [x, y]);
	assert.equal(d.stats.fileReads, 2, "one read for each contiguous span on disk");
	assert.deepEqual(x, fill(1));
	assert.deepEqual(y, Uint8Array.from([...fill(1, 2 * B), ...fill(2, 2 * B)]));
	// 512-byte writes need no read-modify-write.
	await d.write(E + 512, [fill(9, 512)]);
	assert.deepEqual((await rd(d, E, B)).subarray(0, 1536), Uint8Array.from([...fill(1, 512), ...fill(9, 512), ...fill(1, 512)]));
});

test("handles open lazily: a miss returns a promise, and requests on one extent keep their order", async () => {
	const { dir, d } = await fresh(64 * MiB, { maxOpen: 2 });
	await d.write(0, [fill(1)]);
	await d.write(E, [fill(2)]);
	await d.write(2 * E, [fill(3)]); // a third handle: the first one is closed
	assert.equal(d.stats.evictions, 1);
	dir.holdOpens = true;
	const data = fill(7);
	const w = d.write(0, [data]);
	assert.ok(w instanceof Promise, "extent 0's handle must be opened again");
	data.fill(8); // the guest's page changes after the submission: the write took a copy
	const w2 = d.write(B / 2, [fill(5, 512)]);
	const r = d.read(0, [new Uint8Array(B)]);
	assert.ok(w2 instanceof Promise && r instanceof Promise, "later requests on the extent wait for the first");
	const out = new Uint8Array(B);
	const r2 = d.read(0, [out]);
	assert.equal(dir.pending.length, 1, "one open for all of them");
	dir.releaseAll();
	await Promise.all([w, w2, r, r2]);
	const want = fill(7);
	want.fill(5, 2048, 2560);
	assert.deepEqual(out, want);
	// Another extent's requests do not wait for extent 0's.
	dir.holdOpens = false;
});

test("discard: a wholly covered extent is deleted, a partial one zeroed inside the file and never extended", async () => {
	const { dir, d } = await fresh(32 * MiB);
	await d.write(0, [fill(1, 4 * B)]);
	await d.write(E, [fill(2, 4 * B)]);
	await d.write(3 * E, [fill(3, B)]); // the last extent
	await d.discard(E, E); // all of extent 1
	assert.deepEqual(dir.extents(), [0, 3]);
	assert.equal(d.stats.deletes, 1);
	assert.deepEqual(await rd(d, E, B), fill(0));
	await d.writeZeroes(B, 8 * B); // blocks 1..8 of extent 0, a file 4 blocks long
	assert.equal(dir.files.get("e0")!.data.length, 4 * B, "zeros past the end are not written");
	assert.deepEqual(await rd(d, 0, 2 * B), Uint8Array.from([...fill(1), ...fill(0)]));
	await d.discard(2 * E, 2 * E); // extent 2 (missing) and 3 (the last)
	assert.deepEqual(dir.extents(), [0]);
	assert.deepEqual(await rd(d, 3 * E, B), fill(0));
	await d.write(E + B, [fill(4)]); // a deleted extent comes back on a write
	assert.deepEqual(await rd(d, E, 2 * B), Uint8Array.from([...fill(0), ...fill(4)]));
});

test("flush: only the extents written since the last flush; a crash keeps exactly what was flushed", async () => {
	const { dir, d } = await fresh();
	await d.write(0, [fill(1)]);
	await d.write(2 * E, [fill(2)]);
	await d.flush();
	assert.equal(dir.files.get("e0")!.flushes, 1);
	assert.equal(dir.files.get("e2")!.flushes, 1);
	await d.write(B, [fill(3)]);
	await d.flush();
	assert.equal(dir.files.get("e0")!.flushes, 2);
	assert.equal(dir.files.get("e2")!.flushes, 1, "an extent not written since is not flushed");
	await d.write(2 * E, [fill(9)]); // not flushed
	dir.crash();
	const again = await OpfsDisk.open(dir, { name: "kwdisk:test", ...quiet });
	assert.deepEqual(await rd(again, 0, 2 * B), Uint8Array.from([...fill(1), ...fill(3)]));
	assert.deepEqual(await rd(again, 2 * E, B), fill(2), "the write after the last flush is gone");
});

test("a flush waits for the requests before it, and counts for requestSync", async () => {
	const { dir, d } = await fresh(64 * MiB, { maxOpen: 1 });
	await d.write(0, [fill(1)]);
	dir.holdOpens = true;
	const w = d.write(E, [fill(2)]); // a new extent: its file is being created
	const mark = d.flushSeq;
	const f = d.flush();
	assert.ok(f instanceof Promise);
	let flushed = false;
	void d.whenFlushed(mark).then(() => { flushed = true; });
	await tick();
	assert.equal(flushed, false);
	dir.releaseAll();
	await Promise.all([w, f]);
	await tick();
	assert.equal(flushed, true);
	assert.equal(dir.files.get("e1")!.durable.length, B, "the flush covered the write before it");
	assert.equal(dir.files.get("e0")!.durable.length, B, "closing a written handle flushed it");
});

test("snapshots: the generation goes up before the first write after open and after each seal, durable before the data", async () => {
	const { dir, d } = await fresh();
	assert.equal(d.gen, 0);
	const st0 = d.snapshotState();
	assert.equal(st0.identity, `store kwdisk:test test size=${64 * MiB} uid=${d.uid}`);
	await d.write(0, [fill(1)]);
	assert.equal(d.gen, 1);
	await d.write(B, [fill(1)]);
	assert.equal(d.gen, 1, "one generation until the next seal");
	const { state, done } = d.snapshotSeal();
	await done;
	assert.equal(state.gen, 1);
	assert.equal(dir.files.get("e0")!.durable.length, 2 * B, "the seal flushed the data");
	await d.write(0, [fill(2)]);
	assert.equal(d.gen, 2);
	// The header with generation 2 is durable although the data is not flushed: a crash
	// now gives a disk that a restore of the generation-1 snapshot refuses.
	dir.crash();
	const again = await OpfsDisk.open(dir, { name: "kwdisk:test", ...quiet });
	assert.equal(again.gen, 2);
	assert.notEqual(again.snapshotState().gen, state.gen);
	assert.equal(again.snapshotState().identity, state.identity, "same disk, other generation");
	// A disk opened and only read keeps its generation; the first write bumps it.
	assert.equal(again.gen, 2);
	await again.write(0, [fill(3)]);
	assert.equal(again.gen, 3);
});

test("snapshots: the identity is a CowDisk store's of the same name, so a copy with the uid and generation matches", async () => {
	const { d } = await fresh(64 * MiB);
	const identity = `test size=${64 * MiB}`;
	const store: OverlayStore = {
		name: "kwdisk:test",
		async open(): Promise<StoreIndex> { return { keys: new Set(), initialized: true, gen: d.gen, uid: d.uid }; },
		async getBlocks() { return new Map(); },
		async save() {},
		async clear() {},
	};
	const cow = new CowDisk(new ZeroBase(64 * MiB), { store, log: () => {} });
	cow.adoptStore(await store.open(identity), identity);
	assert.deepEqual(cow.snapshotState(), d.snapshotState());
});

test("seeding cut off by a crash: the disk is not complete, and openDataDisk wipes it and seeds it again", async () => {
	const dir = new FakeDir();
	const t = template();
	// An earlier disk with an extent the template does not have.
	const first = await OpfsDisk.open(dir, { name: "kwdisk:kwdata-v1", ...quiet });
	await first.format({ identity: `kwdata-v1 size=${t.size} bs=4096`, size: t.size });
	await first.write(5 * E, [fill(5)]);
	first.close();
	// A format that dies after a few blocks.
	const d = await OpfsDisk.open(dir, { name: "kwdisk:kwdata-v1", ...quiet });
	await d.beginFormat({ identity: `kwdata-v1 size=${t.size} bs=4096`, size: t.size, origin: "template" });
	await d.putBlocks([[0, fill(0xa0)]]);
	dir.crash();
	const half = await OpfsDisk.open(dir, { name: "kwdisk:kwdata-v1", ...quiet });
	assert.equal(half.complete, false);
	assert.equal(half.header?.complete, false);
	half.close();
	const logs: string[] = [];
	const disk = await openDataDisk({ backend: "opfs", dir, template: t.bytes, log: (m) => logs.push(m) });
	assert.equal(disk.seeded, true);
	assert.ok(logs.some((m) => /cut off/.test(m)), logs.join("\n"));
	assert.deepEqual(dir.extents(), [0, 2], "the stale extent went with the wipe");
	assert.deepEqual(await rd(disk, 3 * B, B), fill(0xa3));
	assert.equal(disk.identity, `kwdata-v1 size=${t.size} bs=4096`);
	disk.close();
	// Complete now: a second open adopts it.
	const again = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	assert.equal(again.seeded, false);
	again.close();
});

test("a torn header write leaves the older slot; a disk of another format is refused untouched", async () => {
	const dir = new FakeDir();
	const t = template();
	const disk = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	await disk.write(0, [fill(1)]); // generation 1: a header write
	const seq = disk.header!.seq;
	disk.close();
	const meta = dir.files.get("meta")!;
	// Tear the newest slot.
	const at = (seq & 1) * 4096;
	meta.data[at + 20]! ^= 0xff;
	const h = decodeHeader(meta.data);
	assert.equal(h?.seq, seq - 1);
	assert.equal(h?.complete, true);
	meta.durable = meta.data.slice();
	// Another identity in the header: DataDiskFormatError, nothing changed.
	const other: OpfsHeader = { ...h!, seq: seq + 5, identity: "kwdata-v1 size=1 bs=512" };
	meta.data.set(encodeHeaderSlot(other), ((seq + 5) & 1) * 4096);
	const before = [...dir.files.keys()];
	await assert.rejects(openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet }), { name: "DataDiskFormatError" });
	assert.deepEqual([...dir.files.keys()], before);
	assert.equal(dir.files.get("meta")!.open, false, "the refused disk's lock is let go");
});

test("grow: a larger size relabels the identity and the new space reads as zeros; never shrinks; no snapshot mode", async () => {
	const dir = new FakeDir();
	const t = template();
	const d = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	assert.equal(d.size, t.size);
	d.close();
	const big = await openDataDisk({ backend: "opfs", dir, template: t.bytes, size: 2 * t.size, ...quiet });
	assert.equal(big.size, 2 * t.size);
	assert.equal(big.identity, `kwdata-v1 size=${2 * t.size} bs=4096`);
	assert.deepEqual(await rd(big, t.size + B, B), fill(0));
	big.close();
	const small = await openDataDisk({ backend: "opfs", dir, template: t.bytes, size: t.size, ...quiet });
	assert.equal(small.size, 2 * t.size, "a disk never shrinks");
	assert.throws(() => small.grow(t.size, "x"), /never shrinks/);
	small.close();
	await assert.rejects(openDataDisk({ backend: "opfs", dir, template: t.bytes, mode: "snapshot", ...quiet }), /no snapshot mode/);
});

test("the meta file is the lock: a second opener gets DiskInUseError, and gets it once the first lets go", async () => {
	const dir = new FakeDir();
	const t = template();
	const a = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	await assert.rejects(openDataDisk({ backend: "opfs", dir, template: t.bytes, waitMs: 150, ...quiet }), { name: "DiskInUseError" });
	const late = openDataDisk({ backend: "opfs", dir, template: t.bytes, waitMs: 3000, ...quiet });
	setTimeout(() => a.close(), 200); // a worker that ends a little later
	const b = await late;
	assert.equal(b.complete, true);
	b.close();
});

test("export: kwsparse of the blocks that are not all zeros; import replaces the disk with a new uid", async () => {
	const dir = new FakeDir();
	const t = template();
	const d = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	await d.write(E + 2 * B, [fill(6)]);
	await d.writeZeroes(B, B); // block 1 becomes zeros inside the file
	const { img, blocks, size } = await exported(d);
	assert.equal(size, t.size);
	assert.deepEqual(img.indices, [0, 3, E / B + 2, (2 * E) / B + 5]);
	assert.equal(blocks, 4);
	assert.deepEqual(img.block(2), fill(6));
	const uid = d.uid;
	d.close();
	const other = encodeKwsparse({ size: 2 * t.size, blocks: [[7, fill(7)]] });
	const r = await importDataDisk(other, { backend: "opfs", dir, ...quiet });
	assert.deepEqual(r, { size: 2 * t.size, blocks: 1 });
	const back = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	assert.equal(back.size, 2 * t.size);
	assert.notEqual(back.uid, uid);
	assert.equal(back.header?.origin, "imported");
	assert.deepEqual(await rd(back, 0, B), fill(0));
	assert.deepEqual(await rd(back, 7 * B, B), fill(7));
	assert.deepEqual(dir.extents(), [0]);
	back.close();
});

/** What a disk's exportTo() writes: the size of each piece, and the image. */
async function exported(d: OpfsDisk) {
	const pieces: Uint8Array[] = [];
	const r = await d.exportTo(new WritableStream({ write: (p) => { pieces.push(p); } }));
	return { ...r, pieces: pieces.map((p) => p.length), img: decodeKwsparse(Uint8Array.from(Buffer.concat(pieces))) };
}

test("export: the header, then at most 1 MiB at a time; the guest writes, discards whole extents, flushes and is suspended meanwhile", async () => {
	const { dir, d } = await fresh(3 * E + 7 * B);
	const all = Uint8Array.from({ length: d.size }, (_, i) => (i * 7 + (i >> 12)) & 255 || 1);
	await d.write(0, [all]);
	const { pieces, img, blocks } = await exported(d);
	assert.equal(blocks, 3 * E / B + 7);
	assert.deepEqual(pieces, [24 + 8 * blocks, ...Array(24).fill(MiB), 7 * B]);
	assertSame(img.data, all, "the image");

	/** Export it, running `meanwhile` once the header has come. */
	const beside = async (meanwhile: () => Promise<unknown>) => {
		const seen: Uint8Array[] = [];
		const { promise: held, resolve: go } = Promise.withResolvers<void>();
		const done = d.exportTo(new WritableStream({ write: (p) => { seen.push(p); return held; } }));
		await until(() => seen.length > 0);
		await meanwhile();
		go();
		await done;
		return decodeKwsparse(Buffer.concat(seen)).data;
	};
	assertSame(await beside(async () => {
		await Promise.all([d.write(B, [fill(9)]), d.discard(E, E), d.writeZeroes(2 * E + 5, 3 * B), d.write(E + 3 * B, [fill(8)])]);
		await d.flush();
		assertSame(dir.files.get("e1")!.durable.subarray(3 * B, 4 * B), fill(8), "saved during the export");
	}), all, "the image");
	all.fill(9, B, 2 * B);
	all.fill(0, E, 2 * E).fill(8, E + 3 * B, E + 4 * B);
	all.fill(0, 2 * E + 5, 2 * E + 5 + 3 * B);
	assertSame(await rd(d, 0, d.size), all, "the disk, with the discard done");
	// A machine that is suspended meanwhile finds its disk as it was: a discard is given up.
	await beside(async () => {
		await d.discard(0, E);
		assert.equal(d.snapshotSeal().state.gen, d.gen);
	});
	const { gen } = d;
	assertSame(await rd(d, 0, d.size), all, "the sealed disk");
	assert.equal(d.gen, gen);
	d.close();
	await assert.rejects(exported(d), /detached/);
});

test("export: detach() ends it; a seal does not mind its reads", async () => {
	const { dir, d } = await fresh(64 * MiB, { maxOpen: 1 });
	await d.write(0, [fill(1)]);
	await d.write(E, [fill(2)]);
	await d.flush();
	dir.holdOpens = true;
	const done = d.exportTo(new WritableStream()); // waits for extent 0's file
	await until(() => dir.pending.length > 0);
	assert.equal(d.snapshotSeal().state.gen, d.gen);
	const gone = d.detach();
	dir.releaseAll();
	await assert.rejects(done, /detached/);
	await gone;
	assert.ok([...dir.files.values()].every((f) => !f.open), "no handle left open");

	const { d: d2 } = await fresh();
	await d2.write(0, [fill(1)]);
	let begun = false;
	const stuck = d2.exportTo(new WritableStream({ write: () => { begun = true; return new Promise(() => {}); } }));
	await until(() => begun);
	await d2.detach();
	await assert.rejects(stuck, /detached/, "also while its stream takes nothing more");

	const { dir: dir3, d: d3 } = await fresh(3 * E, { maxOpen: 1 });
	for (const x of [0, 1, 2]) await d3.write(x * E, [fill(1), fill(2)]);
	const ends = d3.exportTo(new WritableStream({ write: async () => { await d3.discard(E, B); }, close: () => { dir3.holdOpens = true; } }));
	await ends;
	assert.equal(dir3.pending.length, 1, "the discard waits for its file");
	assert.equal(d3.snapshotSeal().state.gen, d3.gen, "nor what the export does last");
	dir3.releaseAll();
	dir3.holdOpens = false;
	assertSame(await rd(d3, E, 2 * B), Buffer.concat([fill(0), fill(2)]), "the discard is done");
	begun = false;
	const open = d3.exportTo(new WritableStream({ write: () => { begun = true; return new Promise(() => {}); } }));
	await until(() => begun);
	d3.close();
	await assert.rejects(open, /closed/);
});

test("export: random writes, discards and flushes beside it: each image is the disk as it was when its export began, whatever the extents' size", async () => {
	const rnd = random(7);
	for (let round = 0; round < 32; round++) {
		const dir = new FakeDir(), size = 5 * MiB, extent = [E, MiB, 100 * B, 300 * B][round % 4]!;
		const meta = await dir.open("meta", true);
		meta.write(encodeHeaderSlot({ v: 1, seq: 1, identity: "x", size, extent, uid: "u", gen: 0, complete: true }), { at: 4096 });
		meta.close();
		const d = await OpfsDisk.open(dir, { name: "kwdisk:test", maxOpen: 2, ...quiet });
		await exportBesideWrites(d, new Uint8Array(size), rnd, `round ${round}, extents of ${extent}`);
		d.close();
	}
});

test("import: a file is read a batch at a time, and a damaged one leaves the saved disk as it is", async () => {
	const dir = new FakeDir();
	const t = template();
	(await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet })).close();
	const files = () => Buffer.concat([...dir.files].flatMap(([n, f]) => [Buffer.from(n), f.data]));
	const before = files();
	const blocks = Array.from({ length: 700 }, (_, i): [number, Uint8Array] => [i * 5, fill((i % 255) + 1)]);
	const image = gzipSync(encodeKwsparse({ size: t.size, blocks }));
	const load = (bytes: Uint8Array) => importDataDisk(new Blob([Uint8Array.from(bytes)]), { backend: "opfs", dir, ...quiet });
	const flipped = Uint8Array.from(image);
	flipped[image.length - 8]! ^= 1;
	for (const bad of [image.subarray(0, 1000), image.subarray(0, image.length - 1), flipped, t.bytes.subarray(0, t.bytes.length - B)]) await assert.rejects(load(bad));
	assertSame(files(), before, "the saved disk");
	assert.deepEqual(await load(image), { size: t.size, blocks: 700 });
	const d = await openDataDisk({ backend: "opfs", dir, template: t.bytes, ...quiet });
	for (const [b, v] of blocks) assertSame(await rd(d, b * B, 2 * B), Buffer.concat([v, fill(0)]), `block ${b} and the next`);
	d.close();
});

test("import into IndexedDB: a batch of blocks at a time in one transaction, so the old disk stays if it is cut off, does not fit, or the file ends early", async (t) => {
	const tpl = template(), blocks = Array.from({ length: 5000 }, (_, i): [number, Uint8Array] => [i * 2, fill((i % 255) + 1)]);
	const raw = encodeKwsparse({ size: 2 * tpl.size, blocks }), image = new Blob([gzipSync(raw)]);
	const open = () => openDataDisk({ template: tpl.bytes, ...quiet });
	const first = new FakeIdb();
	t.after(first.install());
	const { storeUid: uid } = await open(), { store } = first;
	/** A page whose store holds that disk, and what the next one finds there. */
	const page = (o: Partial<FakeIdb> = {}) => {
		const idb = Object.assign(new FakeIdb(), { store: { ...store } }, o);
		idb.install();
		return idb;
	};
	const next = async (idb: FakeIdb) => {
		page({ store: idb.store });
		const d = await open(), old = d.storeUid === uid;
		const want = old ? tpl.blocks : blocks;
		assert.equal(d.seeded, false);
		assert.deepEqual([...d.stored], want.map(([b]) => b));
		for (const [b, v] of want) assert.deepEqual(await rd(d, b * B, B), v);
		return old ? "the old disk" : "the new one";
	};
	const cut = page({ cut: 0 });
	let ended = false;
	void importDataDisk(image, quiet).then(() => { ended = true; });
	await until(() => cut.most > 1000);
	for (let i = 0; i < 200; i++) await tick();
	assert.equal(ended, false);
	assert.equal(await next(cut), "the old disk");

	const full = page({ room: 4000 });
	await assert.rejects(importDataDisk(image, quiet), { name: "QuotaExceededError" });
	assert.equal(await next(full), "the old disk");

	/** A file whose second reading, for which `then` gives the stream, goes wrong. */
	const twice = (then: () => ReadableStream) => {
		let passes = 0;
		return Object.assign(new Blob([Uint8Array.from(raw)]), { stream: () => ++passes === 1 ? new Blob([Uint8Array.from(raw)]).stream() : then() });
	};
	const short = page();
	await assert.rejects(importDataDisk(twice(() => new Blob([Uint8Array.from(raw.subarray(0, raw.length - B))]).stream()), quiet), /ends early/);
	assert.equal(await next(short), "the old disk");
	const mute = page();
	await assert.rejects(importDataDisk(twice(() => {
		let at = 0;
		return new ReadableStream({ pull(c) { if (at > 1e6) c.error(undefined); else c.enqueue(raw.slice(at, at += 65536)); } });
	}), quiet), (e) => e === undefined);
	assert.equal(await next(mute), "the old disk");

	const whole = page();
	assert.deepEqual(await importDataDisk(image, quiet), { size: 2 * tpl.size, blocks: 5000 });
	assert.ok(whole.most < 1100, `${whole.most} requests at once`);
	assert.equal(whole.commits, 1);
	assert.equal(await next(whole), "the new one");
});

test("import: the file is read no further than what is stored, but for a few batches", async () => {
	const raw = Uint8Array.from(encodeKwsparse({ size: 64 * MiB, blocks: Array.from({ length: 3000 }, (_, i): [number, Uint8Array] => [i, fill((i % 255) + 1)]) }));
	const dir = new FakeDir();
	let passes = 0, most = 0;
	const file = Object.assign(new Blob([raw]), { stream() {
		let at = 0;
		passes++;
		return new ReadableStream<Uint8Array>({ pull(c) {
			if (at >= raw.length) return c.close();
			c.enqueue(raw.slice(at, at += 65536));
			const stored = [...dir.files].reduce((n, [name, f]) => n + (name === "meta" ? 0 : f.data.length), 0);
			if (passes === 2) most = Math.max(most, at - stored);
		} }, { highWaterMark: 0 });
	}, arrayBuffer: () => { throw new Error("read as a whole"); } });
	assert.equal((await importDataDisk(file, { backend: "opfs", dir, ...quiet })).blocks, 3000);
	assert.equal(passes, 2);
	assert.ok(most > 0 && most < 3 * MiB, `${most} bytes ahead`);
});

test("detach: the requests in flight finish, then every request fails and the files are let go", async () => {
	const { dir, d } = await fresh();
	dir.holdOpens = true;
	const w = d.write(E, [fill(4)]);
	const det = d.detach();
	assert.throws(() => d.write(0, [fill(1)]), /detached/);
	assert.equal(d.persistent, false);
	assert.throws(() => d.snapshotState(), /detached/);
	dir.releaseAll();
	await w;
	await det;
	assert.equal(dir.files.get("e1")!.durable.length, B, "flushed before closing");
	assert.ok([...dir.files.values()].every((f) => !f.open), "no handle left open");
	dir.holdOpens = false;
	const again = await OpfsDisk.open(dir, { name: "kwdisk:test", ...quiet });
	assert.deepEqual(await rd(again, E, B), fill(4));
	again.close();
});

/** A FakeDir whose files another worker flushes too (OpfsDiskDir.flushAside): each flush is held until the test lets it go on or fail. */
class AsideDir extends FakeDir {
	asked: Array<{ names: string[]; done: () => void; fail: () => void }> = [];
	ends = 0;
	flushAside(names: string[]): Promise<void> {
		return new Promise((ok, no) => this.asked.push({
			names,
			done: () => { for (const n of names) { const f = this.files.get(n)!; f.durable = f.data.slice(); } ok(); },
			fail: () => no(named("NoModificationAllowedError", "open elsewhere")),
		}));
	}
	async end(): Promise<void> { await tick(); this.ends++; }
}

async function freshAside() {
	const dir = new AsideDir(), logs: string[] = [];
	const d = await OpfsDisk.open(dir, { name: "kwdisk:test", log: (m) => logs.push(m) });
	await d.format({ identity: `test size=${64 * MiB}`, size: 64 * MiB });
	return { dir, d, logs };
}

test("flushes by another worker: requests go on meanwhile, a flush ends after those before it, and no written file is closed under it", async () => {
	const { dir, d } = await freshAside();
	const ended: number[] = [];
	await d.write(0, [fill(1)]);
	const mark = d.flushSeq;
	const one = Promise.resolve(d.flush()).then(() => ended.push(1));
	d.write(0, [fill(2)]); // the handle is open: done at once
	await d.write(E, [fill(3)]);
	const two = Promise.resolve(d.flush()).then(() => ended.push(2));
	assert.deepEqual(dir.asked.map((a) => a.names), [["e0"], ["e0", "e1"]]);
	assert.equal(dir.files.get("e0")!.flushes, 0, "nothing was flushed here");
	let flushed = false;
	void d.whenFlushed(mark).then(() => { flushed = true; });
	dir.asked[1]!.done();
	await tick();
	assert.deepEqual(ended, []);
	assert.equal(flushed, false);
	dir.asked[0]!.done();
	await Promise.all([one, two]);
	assert.deepEqual(ended, [1, 2]);
	await tick();
	assert.equal(flushed, true);
	const none = d.flush();
	dir.asked[2]?.done();
	await none;
	assert.equal(dir.asked.length, 2, "with nothing written, nothing is asked for");
	d.close();
	assert.equal(dir.ends, 0);
	await tick();
	assert.equal(dir.ends, 1);
});

test("a seal, and closing, don't trust a flush that another worker is still at work on", async () => {
	for (const how of ["seal", "detach"]) {
		const { dir, d } = await freshAside();
		await d.write(0, [fill(1)]);
		const f = d.flush();
		assert.equal(dir.files.get("e0")!.durable.length, 0);
		if (how === "seal") d.snapshotSeal();
		else await d.detach();
		assert.deepEqual(dir.files.get("e0")!.durable, fill(1), how);
		if (how === "detach") assert.equal(dir.ends, 1, "detach() waits until the other worker has let go of the files");
		dir.asked[0]!.done();
		await f;
	}
});

test("where another worker can't flush, this one does, from the first time on", async () => {
	const { dir, d, logs } = await freshAside();
	await d.write(0, [fill(1)]);
	const f = d.flush();
	dir.asked[0]!.fail();
	await f;
	assert.deepEqual(dir.files.get("e0")!.durable, fill(1));
	assert.ok(logs.some((m) => /flushes are done in the kernel's worker/.test(m)), logs.join("\n"));
	await d.write(0, [fill(2)]);
	assert.equal(d.flush(), undefined, "done at once");
	assert.deepEqual(dir.files.get("e0")!.durable, fill(2));
	assert.equal(dir.asked.length, 1);
});

test("opfsDir: with its path, files are flushed by a worker of their own; one that doesn't start is no hindrance", async () => {
	const files = new FakeDir(), modes: string[] = [];
	const h: Parameters<typeof opfsDir>[0] = {
		kind: "directory",
		async *keys() { yield* await files.list(); },
		async getDirectoryHandle() { return h; },
		async getFileHandle(name) {
			return {
				kind: "file",
				async getFile() { throw new Error("not used here"); },
				createSyncAccessHandle: (o?: { mode: string }) => { modes.push(`${name} ${o?.mode ?? "alone"}`); return files.open(name, true); },
			};
		},
		async removeEntry(name) { await files.remove(name); },
	};
	const said: unknown[] = [];
	let broken = false, ended = 0;
	class FakeWorker {
		onmessage?: (e: { data: unknown }) => void;
		onerror?: () => void;
		constructor(url: URL) { said.push(url.pathname.split("/").at(-1)!.replace(/\.[jt]s$/, "")); if (broken) setTimeout(() => this.onerror?.(), 0); }
		postMessage(m: { id?: number }) { said.push(m); if (m.id && !broken) setTimeout(() => this.onmessage?.({ data: { id: m.id } }), 0); }
		terminate() { ended++; }
	}
	const scope = globalThis as { Worker?: unknown }, before = scope.Worker;
	scope.Worker = FakeWorker;
	try {
		assert.equal(opfsDir(h).flushAside, undefined, "without its path");
		const dir = opfsDir(h, ["kwdisk", "a"]);
		(await dir.open("meta", true)).close();
		(await dir.open("e0", true, true)).close();
		assert.deepEqual(modes, ["meta alone", "e0 readwrite-unsafe"]);
		await dir.remove("e0");
		assert.deepEqual(said, [], "no worker until there is something to flush");
		(await dir.open("e1", true, true)).close();
		await dir.flushAside!(["e1"]);
		await dir.remove("e1");
		await dir.end!();
		assert.deepEqual(said, ["opfs-flush-entry", { dir: ["kwdisk", "a"] }, { id: 1, flush: ["e1"] }, { id: 2, close: ["e1"] }, { id: 3, end: true }]);
		assert.equal(ended, 1);
		broken = true;
		(await dir.open("e2", true, true)).close();
		await assert.rejects(dir.flushAside!(["e2"]), /worker failed/);
		await assert.rejects(dir.flushAside!(["e2"]), /worker failed/);
		await dir.remove("e2");
		assert.deepEqual(await files.list(), ["meta"]);
		await dir.end!();
		assert.equal(ended, 2);
	} finally {
		scope.Worker = before;
	}
});

test("a flush that fails everywhere throws, and the next one tries again", async () => {
	const { dir, d } = await freshAside();
	await d.write(0, [fill(1)]);
	dir.failFlush = true;
	const f = d.flush();
	dir.asked[0]!.fail();
	await assert.rejects(Promise.resolve(f), /disk gone/);
	dir.failFlush = false;
	await d.flush();
	assert.deepEqual(dir.files.get("e0")!.durable, fill(1));
});

test("a failed write or flush throws (EIO in the guest) and reports to onError; QuotaExceededError included", async () => {
	const errors: unknown[] = [];
	const { dir, d } = await fresh(64 * MiB, { onError: (e) => errors.push(e) });
	await d.write(0, [fill(1)]);
	dir.quota = dir.files.get("meta")!.data.length + B + 512;
	await assert.rejects(Promise.resolve().then(() => d.write(E, [fill(2)])), { name: "QuotaExceededError" });
	assert.equal(errors.length, 1);
	assert.equal((errors[0] as Error).name, "QuotaExceededError");
	assert.throws(() => d.write(B, [fill(2)]), { name: "QuotaExceededError" }, "the open extent fails synchronously");
	assert.equal(errors.length, 2);
	assert.equal(d.stats.errors, 2);
	dir.quota = Infinity;
	await d.write(B, [fill(2)]);
	// A flush that fails: the extent stays dirty and the next flush retries it.
	dir.failFlush = true;
	assert.throws(() => d.flush(), /disk gone/);
	assert.equal(errors.length, 3);
	dir.failFlush = false;
	await d.flush();
	assert.equal(dir.files.get("e0")!.durable.length, 2 * B);
});

test("a request that waited leaves nothing behind once it settles: a seal right then works", async () => {
	const { dir, d } = await fresh(64 * MiB, { maxOpen: 1 });
	await d.write(0, [fill(1)]);
	dir.holdOpens = true;
	const w = d.write(E, [fill(2)]) as Promise<unknown>;
	let sealed: unknown = null;
	// As BlockHost does: completion handled in a reaction registered after the call returned.
	const seen = w.then(() => { sealed = d.snapshotSeal().state; });
	assert.throws(() => d.snapshotSeal(), /in flight/);
	dir.releaseAll();
	await seen;
	assert.equal((sealed as { gen: number }).gen, d.gen);
	assert.equal(d.saving, null);
});

test("the fence: a moved IndexedDB identity is one an older page's identity parser refuses", () => {
	const id = `kwdata-v1 size=${4 * 1024 * MiB} bs=4096`;
	const f = fencedIdentity(id);
	assert.equal(f, id + DATA_DISK_FENCE);
	assert.equal(fencedIdentity(f), f, "fencing twice changes nothing");
	assert.ok(isFencedIdentity(f) && !isFencedIdentity(id));
	// The SDK's identity match (web/disk.ts identitySize(), the same in older releases) does not take it.
	assert.equal(/^(.*) size=(\d+) bs=(\d+)$/.test(f), false);
});
