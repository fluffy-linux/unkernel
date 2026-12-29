// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Toushun
// Writes out a disk that the guest goes on using (exportTo() of CowDisk and
// OpfsDisk) as a kwsparse image of the moment the export starts, like a
// copy-on-write snapshot. The disk is written a span at a time; before the
// guest changes one that is yet to be written, its content is set aside.

import { isZeroBlock, kwsparseHeader } from "./kwsparse.ts";
import { yieldToEventLoop } from "./wasi.ts";

const BLOCK = 4096;
/** What is read, set aside and written at a time, in bytes. */
export const EXPORT_SPAN = 1048576;
const PER = EXPORT_SPAN / BLOCK;
/** How many spans may be set aside: beyond it writes wait until the export has got past some. */
const ASIDE_MAX = 64;

/** What an export needs of its disk. */
export interface ExportSource {
	size(): number;
	/** Resolves once the writes submitted before are done. Does not reject. */
	settled(): Promise<unknown>;
	/** The spans (offset / EXPORT_SPAN) that may hold data, ascending. */
	spans(): number[];
	/** What the disk holds now: a write that comes later does not change it. */
	read(off: number, views: Uint8Array[]): unknown;
	/** A discard that was put off. */
	discard(off: number, len: number): unknown;
}

export class DiskExport {
	#disk: ExportSource;
	/** While an export runs: resolves once every write so far may be done. */
	#writes: Promise<unknown> | null = null;
	/** Resolves when #left is known. */
	#started: Promise<void> = Promise.resolve();
	/** Resolves when the export has ended. */
	#ended: Promise<void> = Promise.resolve();
	#out: WritableStreamDefaultWriter<Uint8Array> | null = null;
	/** The spans that are yet to be written. */
	#left = new Set<number>();
	/** Those of them that the guest has changed, or is about to, as they were. */
	#aside = new Map<number, Promise<Uint8Array>>();
	/** Resolves when there is room in #aside again. */
	#room = Promise.withResolvers<void>();
	/** For each block 1 if it was discarded since the start and not written after that. */
	#discarded: Uint8Array | null = null;

	constructor(disk: ExportSource) {
		this.#disk = disk;
	}

	/** While an export runs, every write waits for before(), and discard() takes the discards. */
	get running(): boolean {
		return this.#writes !== null;
	}

	/**
	 * The guest changes these bytes: resolves when it may, in the order of the
	 * calls. Never rejects: content that cannot be read ends the export, not
	 * the write.
	 */
	before(off: number, len: number): Promise<unknown> {
		this.#discarded?.fill(0, Math.floor(off / BLOCK), Math.ceil((off + len) / BLOCK));
		const aside = this.#setAside(Math.floor(off / EXPORT_SPAN), Math.floor((off + len - 1) / EXPORT_SPAN)).catch((e) => this.#abort(e));
		return this.#writes = this.#writes!.then(() => aside);
	}

	/** A discard is only a hint, and may be large: it is done when the export has ended. */
	discard(off: number, len: number): void {
		this.#discarded ??= new Uint8Array(Math.ceil(this.#disk.size() / BLOCK));
		this.#discarded.fill(1, Math.ceil(off / BLOCK), Math.floor((off + len) / BLOCK));
	}

	/** End the export that runs, if one does, with this error: the disk goes away, say. Resolves when it has ended. */
	stop(e: unknown): Promise<void> {
		this.#abort(e);
		return this.#ended;
	}

	/**
	 * Write the image to `out` and close it, or abort it if that fails;
	 * resolves to its number of blocks. Its header names the blocks that are
	 * not all zeros before their content, so the disk is read twice.
	 */
	async run(out: WritableStream<Uint8Array>): Promise<number> {
		if (this.#writes) throw new Error("the disk is being exported already");
		const w = this.#out = out.getWriter(), ended = Promise.withResolvers<void>();
		this.#ended = ended.promise;
		this.#writes = this.#started = this.#disk.settled().then(() => { this.#left = new Set(this.#disk.spans()); });
		try {
			await this.#started;
			const blocks: number[] = [], buf = new Uint8Array(EXPORT_SPAN);
			let reads = 0;
			for (const s of this.#left) {
				const data = await this.#read(s, buf), had = blocks.length;
				for (let b = 0; b < Math.floor(data.length / BLOCK); b++) if (!isZeroBlock(data.subarray(b * BLOCK, (b + 1) * BLOCK))) blocks.push(s * PER + b);
				if (blocks.length === had) this.#passed(s);
				if (++reads % 16 === 0) await yieldToEventLoop(); // a disk may answer at once each time
			}
			void w.write(kwsparseHeader(this.#disk.size(), BLOCK, blocks)).catch(() => {}); // (w.ready tells)
			for (let i = 0; i < blocks.length;) {
				const s = Math.floor(blocks[i]! / PER), data = await this.#read(s);
				let n = 0; // the span's blocks, moved together
				for (; Math.floor(blocks[i]! / PER) === s; i++, n++) data.copyWithin(n * BLOCK, (blocks[i]! % PER) * BLOCK, (blocks[i]! % PER + 1) * BLOCK);
				this.#passed(s);
				await w.ready;
				void w.write(data.subarray(0, n * BLOCK)).catch(() => {});
			}
			await w.ready;
			await w.close();
			return blocks.length;
		} catch (e) {
			this.#abort(e);
			throw e;
		} finally {
			for (const s of this.#left) this.#passed(s);
			// The writes that wait, then the discards, and what the guest asks for meanwhile.
			for (let last; last !== this.#writes || this.#discarded;) {
				if (last === this.#writes) this.#writes = this.#discardNow();
				await (last = this.#writes);
			}
			this.#writes = this.#out = null;
			ended.resolve();
		}
	}

	#abort(e: unknown): void {
		void this.#out?.abort(e).catch(() => {});
	}

	/** Span `s` as it was at the start: what the guest changes was set aside before. */
	#read(s: number, buf?: Uint8Array): Promise<Uint8Array> {
		return this.#aside.get(s) ?? this.#now(s, buf);
	}

	async #now(s: number, buf: Uint8Array = new Uint8Array(EXPORT_SPAN)): Promise<Uint8Array> {
		const data = buf.subarray(0, this.#disk.size() - s * EXPORT_SPAN);
		await this.#disk.read(s * EXPORT_SPAN, [data]);
		return data;
	}

	/** The export needs span `s` no more. */
	#passed(s: number): void {
		this.#left.delete(s);
		this.#aside.delete(s);
		this.#room.resolve();
		this.#room = Promise.withResolvers();
	}

	async #setAside(from: number, to: number): Promise<void> {
		await this.#started;
		for (let s = from; s <= to; s++) {
			while (this.#left.has(s) && !this.#aside.has(s) && this.#aside.size >= ASIDE_MAX) await this.#room.promise;
			if (!this.#left.has(s)) continue;
			if (!this.#aside.has(s)) this.#aside.set(s, this.#now(s));
			await this.#aside.get(s);
		}
	}

	/** Do the discards that were put off, in runs of blocks. */
	async #discardNow(): Promise<void> {
		const marks = this.#discarded, done: unknown[] = [];
		this.#discarded = null;
		if (marks) for (let a = marks.indexOf(1), b; a >= 0; a = marks.indexOf(1, b)) {
			b = marks.indexOf(0, a);
			if (b < 0) b = marks.length;
			try { done.push(this.#disk.discard(a * BLOCK, (b - a) * BLOCK)); } catch {} // the disk was detached
		}
		await Promise.allSettled(done);
	}
}
