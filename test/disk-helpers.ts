// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Toushun
// Helpers for the tests of an export (js/core/disk-export.ts) of both disks.
import assert from "node:assert/strict";
import type { CowDisk } from "../js/core/block.ts";
import { decodeKwsparse, type KwsparseImage } from "../js/core/kwsparse.ts";
import type { OpfsDisk } from "../js/core/opfs-disk.ts";

/** What exportTo() of `d` writes, decoded; `meanwhile` runs once the header has come. */
export async function exported(d: CowDisk | OpfsDisk, meanwhile?: () => unknown): Promise<{ img: KwsparseImage; blocks: number; size: number }> {
	const pieces: Uint8Array[] = [];
	const r = await d.exportTo(new WritableStream({ write: async (p) => {
		pieces.push(p.slice());
		if (pieces.length === 1) await meanwhile?.();
	} }));
	return { img: decodeKwsparse(Uint8Array.from(Buffer.concat(pieces))), ...r };
}

/** The same bytes? (assert.deepEqual() takes minutes to tell how megabytes differ.) */
export function assertSame(got: Uint8Array, want: Uint8Array, what: string): void {
	assert.ok(Buffer.from(got.buffer, got.byteOffset, got.length).equals(want), `${what} differs at ${got.findIndex((v, i) => v !== want[i])}`);
}

/**
 * Write to `d` (whose content is `now`), discard and flush at random, then
 * export it while that goes on: the image must be the disk as it was when
 * the export began, and the disk what was written.
 */
export async function exportBesideWrites(d: CowDisk | OpfsDisk, now: Uint8Array, seed: number): Promise<void> {
	const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n, tick = () => new Promise((r) => setTimeout(r));
	// A block that is discarded and then written in part keeps its other parts: with discards it is whole blocks here, as from the guest.
	const unit = rnd(2) ? 4096 : 512;
	const touch = (): unknown => {
		const off = rnd(now.length / unit) * unit, len = Math.min(now.length - off, (1 + rnd((rnd(8) ? 24576 : 2048000) / unit)) * unit), v = rnd(256), op = rnd(8);
		if (op === 0) return d.flush();
		now.fill(op < 3 ? 0 : v, off, off + len);
		if (op > 2) return d.write(off, [new Uint8Array(len).fill(v)]);
		return unit === 512 ? d.writeZeroes(off, len) : d.discard(off, len);
	};
	for (let i = 0; i < 20; i++) await touch();
	const before = now.slice(), pieces: Uint8Array[] = [], going: unknown[] = [];
	const done = d.exportTo(new WritableStream({ write: async (p) => { pieces.push(p.slice()); for (let i = rnd(4); i--;) await tick(); } }));
	for (let i = 0; i < 40; i++) {
		going.push(touch());
		if (rnd(3) === 0) await tick();
	}
	await Promise.all([done, ...going]);
	const img = decodeKwsparse(Uint8Array.from(Buffer.concat(pieces))), got = new Uint8Array(now.length);
	img.indices.forEach((b, i) => got.set(img.block(i), b * img.blockSize));
	assertSame(got, before, `the image (seed ${seed})`);
	const disk = new Uint8Array(now.length);
	await d.read(0, [disk]);
	assertSame(disk, now, `the disk (seed ${seed})`);
}
