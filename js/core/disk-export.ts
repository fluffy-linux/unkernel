// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Toushun
// Writes out a disk that the guest goes on using (exportTo() of CowDisk and
// OpfsDisk) as a kwsparse image of the moment the export starts, like a
// copy-on-write snapshot: before a block changes that the export has yet to
// write, its content is set aside. A discard is only a hint, and is done
// when the export has ended: what the guest deletes may be large. The disk
// is never in memory as a whole: it is read a span at a time, as the stream
// takes the image.
//
// The image's header names its blocks before their data (kwsparse.ts), so
// there are two passes: the first finds the blocks that are not all zeros,
// the second writes them.

import { isZeroBlock, kwsparseHeader } from "./kwsparse.ts";
import { yieldToEventLoop } from "./wasi.ts";

const BLOCK = 4096;
/** Blocks read at a time: 1 MiB. */
export const EXPORT_SPAN = 256;
/** What may be set aside in bytes: beyond it, writes wait until the export has got past some of it. */
const ASIDE_MAX = 64 * 1048576;

/** What an export needs of its disk. */
export interface ExportSource {
	/** The disk's size in bytes. */
	size(): number;
	/** Resolves once the writes submitted before are done. */
	settled(): Promise<unknown>;
	/** The spans (block number / EXPORT_SPAN) that may hold data, ascending. */
	spans(): number[];
	/** Fill `buf`, all zeros, with what the disk holds now from block `b` on. */
	read(b: number, buf: Uint8Array): unknown;
	discard(off: number, len: number): unknown;
}

export class DiskExport {
	#disk: ExportSource;
	#asideMax: number;
	/** While an export runs: resolves once every write so far may be done. */
	#writes: Promise<void> | null = null;
	/** Resolves when the spans are known. */
	#started: Promise<void> = Promise.resolve();
	/** Resolves when the export has ended, and its own requests to the disk too. */
	#busy: Promise<void> | null = null;
	#spans: number[] = [];
	/** The image's blocks, once the first pass has found them. */
	#blocks: number[] | null = null;
	/** The second pass has read the blocks before this one. */
	#past = 0;
	/** For each block of the disk 1 if it was discarded since the start and not written after that. */
	#discards: Uint8Array | null = null;
	/** Blocks that changed since the start, as they were (null: all zeros). */
	#aside = new Map<number, Uint8Array | null>();
	#asideBytes = 0;
	#reads = 0;
	#lastRead: unknown;
	/** Resolves when the export gets on. */
	#step: PromiseWithResolvers<void> = Promise.withResolvers();
	/** Rejects when the export has to end early. */
	#stopped: PromiseWithResolvers<never> = Promise.withResolvers();

	constructor(disk: ExportSource, asideMax: number = ASIDE_MAX) {
		this.#disk = disk;
		this.#asideMax = asideMax;
	}

	/** An export runs: every write waits for before(), and discard() takes the discards. */
	get running(): boolean {
		return this.#writes !== null;
	}

	/** An export runs, or its last requests to the disk do. */
	get busy(): boolean {
		return this.#busy !== null;
	}

	/** Discard these bytes once the export has ended. */
	discard(off: number, len: number): void {
		this.#discards ??= new Uint8Array(Math.ceil(this.#disk.size() / BLOCK));
		this.#discards.fill(1, Math.ceil(off / BLOCK), Math.floor((off + len) / BLOCK));
	}

	/**
	 * `len` bytes from `off` on are about to change: resolves when they may, in
	 * the order of the calls. Their content is read at once, beside that of
	 * the writes before, as a store can be slow to answer. Never rejects:
	 * content that cannot be read ends the export, not the write.
	 */
	before(off: number, len: number): Promise<void> {
		const b0 = Math.floor(off / BLOCK), b1 = Math.floor((off + len - 1) / BLOCK);
		this.#discards?.fill(0, b0, b1 + 1);
		const aside = this.#setAside(b0, b1).catch((e) => this.#end(e));
		return this.#writes = this.#writes!.then(() => aside);
	}

	/** End the export that runs, if one does, with this error: the disk goes away, say. Resolves when it is not busy any more. */
	async stop(e: unknown): Promise<void> {
		if (!this.#busy) return;
		this.#end(e);
		await this.#busy;
	}

	#end(e: unknown): void {
		this.#stopped.reject(e);
		this.#forget();
	}

	/**
	 * Write the image to `out` and close it, or abort it if that fails;
	 * resolves to its number of blocks. After an export that runs.
	 */
	async run(out: WritableStream<Uint8Array>): Promise<number> {
		const writer = out.getWriter();
		while (this.#busy) await this.#busy;
		const ended = Promise.withResolvers<void>();
		this.#busy = ended.promise;
		this.#asideBytes = 0;
		this.#step = Promise.withResolvers();
		this.#stopped = Promise.withResolvers();
		this.#stopped.promise.catch(() => {});
		this.#writes = this.#started = this.#disk.settled().then(() => { this.#spans = this.#disk.spans(); }).catch((e) => this.#end(e));
		try {
			await this.#started;
			const size = this.#disk.size(), blocks: number[] = [];
			for (const s of this.#spans) {
				const data = await this.#read(s);
				for (let k = 0; k < EXPORT_SPAN; k++) if (!isZeroBlock(data.subarray(k * BLOCK, (k + 1) * BLOCK))) blocks.push(s * EXPORT_SPAN + k);
			}
			this.#blocks = blocks;
			await this.#orStop(writer.write(kwsparseHeader(size, BLOCK, blocks)));
			for (let i = 0; i < blocks.length;) {
				const s = Math.floor(blocks[i]! / EXPORT_SPAN), data = await this.#read(s);
				let n = 0; // its blocks move together at the front
				for (let k; i < blocks.length && (k = blocks[i]! - s * EXPORT_SPAN) < EXPORT_SPAN; i++) data.copyWithin(n++ * BLOCK, k * BLOCK, (k + 1) * BLOCK);
				this.#passed((s + 1) * EXPORT_SPAN);
				await this.#orStop(writer.write(data.subarray(0, n * BLOCK)));
			}
			await this.#orStop(writer.close());
			return blocks.length;
		} catch (e) {
			void writer.abort(e).catch(() => {}); // it may still be busy with a piece
			throw e;
		} finally {
			this.#forget();
			// The writes that wait go first, then others need not wait any more.
			for (let w; w !== this.#writes;) await (w = this.#writes);
			this.#writes = null;
			void Promise.allSettled([this.#lastRead, ...this.#discardNow()]).then(() => {
				this.#busy = null;
				ended.resolve();
			});
		}
	}

	/** Do the discards that were put off, in runs of blocks. */
	#discardNow(): unknown[] {
		const marks = this.#discards, done: unknown[] = [];
		this.#discards = null;
		if (marks) for (let a = marks.indexOf(1), b; a >= 0; a = marks.indexOf(1, b)) {
			b = marks.indexOf(0, a);
			if (b < 0) b = marks.length;
			try { done.push(this.#disk.discard(a * BLOCK, (b - a) * BLOCK)); } catch {} // the disk was detached
		}
		return done;
	}

	#orStop<T>(p: T | Promise<T>): Promise<T> {
		return Promise.race([this.#stopped.promise, p]);
	}

	/** Span `s` as it was at the start. */
	async #read(s: number): Promise<Uint8Array> {
		// The disk may answer at once each time: let the thread's other work have a turn.
		if (++this.#reads % 16 === 0) await yieldToEventLoop();
		const b = s * EXPORT_SPAN, data = new Uint8Array(EXPORT_SPAN * BLOCK);
		await this.#orStop(this.#lastRead = this.#disk.read(b, data));
		// What changed since the start, during this read too, was set aside before.
		for (let k = 0; k < EXPORT_SPAN; k++) {
			const old = this.#aside.get(b + k);
			if (old) data.set(old, k * BLOCK);
			else if (old === null) data.fill(0, k * BLOCK, (k + 1) * BLOCK);
		}
		return data;
	}

	/** Set aside what the export still needs of blocks b0 to b1. */
	async #setAside(b0: number, b1: number): Promise<void> {
		if (!this.#spans.length) await this.#started;
		for (let b = b0, to; b <= b1; b = to + 1) {
			to = Math.min(b1, (Math.floor(b / EXPORT_SPAN) + 1) * EXPORT_SPAN - 1);
			while (this.#asideBytes >= this.#asideMax && this.#needed(b, to).length) await this.#step.promise;
			const some = this.#needed(b, to).length * BLOCK;
			if (!some) continue;
			// Counted until it is here, as other writes read theirs beside it. (One before this that
			// changes the same blocks is not done before they are set aside: all read the old content.)
			this.#asideBytes += some;
			const data = new Uint8Array((to - b + 1) * BLOCK);
			await this.#disk.read(b, data);
			this.#asideBytes -= some;
			for (const n of this.#needed(b, to)) {
				const old = data.subarray((n - b) * BLOCK, (n - b + 1) * BLOCK), zero = isZeroBlock(old);
				this.#aside.set(n, zero ? null : old.slice());
				if (!zero) this.#asideBytes += BLOCK;
			}
		}
	}

	/** Those of blocks b0 to b1, all of one span, that the export has yet to read and that are not set aside. */
	#needed(b0: number, b1: number): number[] {
		const out: number[] = [], list = this.#blocks;
		if (list) for (let i = lowerBound(list, Math.max(b0, this.#past)); i < list.length && list[i]! <= b1; i++) out.push(list[i]!);
		else {
			const s = Math.floor(b0 / EXPORT_SPAN);
			if (this.#spans[lowerBound(this.#spans, s)] === s) for (let b = b0; b <= b1; b++) out.push(b);
		}
		return out.filter((b) => !this.#aside.has(b));
	}

	/** The second pass has read the blocks before `b`: what was set aside of them can go. */
	#passed(b: number): void {
		this.#past = b;
		for (const [n, old] of this.#aside) {
			if (n >= b) continue;
			this.#aside.delete(n);
			if (old) this.#asideBytes -= BLOCK;
		}
		this.#step.resolve();
		this.#step = Promise.withResolvers();
	}

	/** Nothing more is needed. */
	#forget(): void {
		this.#spans = [];
		this.#blocks = null;
		this.#passed(0);
		this.#aside.clear();
		this.#asideBytes = 0;
	}
}

/** The index of the first entry of `a` (ascending) that is not less than `x`. */
function lowerBound(a: readonly number[], x: number): number {
	let lo = 0, hi = a.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (a[mid]! < x) lo = mid + 1;
		else hi = mid;
	}
	return lo;
}
