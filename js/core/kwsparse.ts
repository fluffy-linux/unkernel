// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// "kwsparse": a sparse disk image, the format of the data disk template
// (kernel/build.sh datadisk, bundled as the custom section
// "unkernel.datadisk") and of the page's data disk export. Shared by the
// SDK, the page and kernel/tools/kwsparse.mjs.
//
// Layout (all little-endian), usually gzip-compressed (.kwsparse.gz):
//   0      "KWSPARS1"         magic (8 bytes)
//   8      u64 size           disk size in bytes
//   16     u32 blockSize      4096
//   20     u32 count N
//   24     N x u64            block indices, strictly ascending
//   24+8N  N x blockSize      block data
// Only blocks that are not all zeros are stored; every other block reads as
// zeros.

import { isZeroBytes } from "./zero-scan.ts";

export const KWSPARSE_MAGIC = "KWSPARS1";
const HEADER = 24;

/** A decoded kwsparse image: indices[i] is the disk block whose content is block(i). */
export interface KwsparseImage {
	size: number;
	blockSize: number;
	indices: number[];
	/** The block data, all blocks back to back. */
	data: Uint8Array;
	block(i: number): Uint8Array;
	/** Block index -> data (views into `data`). */
	map(): Map<number, Uint8Array>;
}

/** All bytes zero? */
export function isZeroBlock(b: Uint8Array): boolean {
	return isZeroBytes(b, 0, b.length);
}

/** The header of a kwsparse image holding the given block indices (ascending). */
export function kwsparseHeader(size: number, blockSize: number, indices: readonly number[]): Uint8Array {
	checkGeometry(size, blockSize);
	const out = new Uint8Array(HEADER + 8 * indices.length);
	const dv = new DataView(out.buffer);
	for (let i = 0; i < 8; i++) out[i] = KWSPARSE_MAGIC.charCodeAt(i);
	dv.setBigUint64(8, BigInt(size), true);
	dv.setUint32(16, blockSize, true);
	dv.setUint32(20, indices.length, true);
	let prev = -1;
	indices.forEach((b, i) => {
		if (!(b > prev) || !Number.isSafeInteger(b) || (b + 1) * blockSize > size)
			throw new Error(`kwsparse: bad block index ${b}`);
		prev = b;
		dv.setBigUint64(HEADER + 8 * i, BigInt(b), true);
	});
	return out;
}

function checkGeometry(size: number, blockSize: number): void {
	if (!Number.isSafeInteger(size) || size < 0) throw new Error(`kwsparse: bad image size ${size}`);
	if (!Number.isInteger(blockSize) || blockSize < 512 || blockSize > 0xffffffff || blockSize & (blockSize - 1))
		throw new Error(`kwsparse: bad block size ${blockSize}`);
}

/**
 * Encode blocks into one (uncompressed) kwsparse image. `blocks` are
 * [index, data] pairs in any order; all-zero blocks are dropped.
 */
export function encodeKwsparse({ size, blockSize = 4096, blocks }: {
	size: number;
	blockSize?: number;
	blocks: Iterable<[number, Uint8Array]>;
}): Uint8Array {
	const list = [...blocks].filter(([, d]) => {
		if (d.length !== blockSize) throw new Error(`kwsparse: block of ${d.length} bytes, expected ${blockSize}`);
		return !isZeroBlock(d);
	}).sort((a, b) => a[0] - b[0]);
	const head = kwsparseHeader(size, blockSize, list.map(([b]) => b));
	const out = new Uint8Array(head.length + list.length * blockSize);
	out.set(head);
	list.forEach(([, d], i) => out.set(d, head.length + i * blockSize));
	return out;
}

/** The first HEADER bytes: the disk's size, the block size and the number of blocks. */
function parseHeader(u8: Uint8Array): { size: number; blockSize: number; n: number } {
	if (u8.length < HEADER) throw new Error("kwsparse: truncated header");
	for (let i = 0; i < 8; i++)
		if (u8[i] !== KWSPARSE_MAGIC.charCodeAt(i)) throw new Error("not a kwsparse image (bad magic)");
	const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	const size = Number(dv.getBigUint64(8, true));
	const blockSize = dv.getUint32(16, true);
	const n = dv.getUint32(20, true);
	checkGeometry(size, blockSize);
	return { size, blockSize, n };
}

/** Add the block indices in `u8` (8 bytes each) to `indices`. */
function parseIndices(u8: Uint8Array, { size, blockSize }: { size: number; blockSize: number }, indices: number[]): void {
	const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
	for (let at = 0; at < u8.length; at += 8) {
		const b = Number(dv.getBigUint64(at, true));
		if (!(b > (indices.at(-1) ?? -1)) || (b + 1) * blockSize > size) throw new Error(`kwsparse: bad or unsorted block index ${b}`);
		indices.push(b);
	}
}

/** Parse an uncompressed kwsparse image (see gunzipIfNeeded). The result views `bytes`. */
export function decodeKwsparse(bytes: Uint8Array | ArrayBuffer): KwsparseImage {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	const { size, blockSize, n } = parseHeader(u8);
	const dataAt = HEADER + 8 * n;
	if (u8.length !== dataAt + n * blockSize)
		throw new Error(`kwsparse: ${u8.length} bytes, expected ${dataAt + n * blockSize} for ${n} blocks`);
	const indices: number[] = [];
	parseIndices(u8.subarray(HEADER, dataAt), { size, blockSize }, indices);
	const data = u8.subarray(dataAt);
	const block = (i: number) => data.subarray(i * blockSize, (i + 1) * blockSize);
	return {
		size, blockSize, indices, data, block,
		map: () => new Map(indices.map((b, i) => [b, block(i)])),
	};
}

export const isGzip = (u8: Uint8Array): boolean => u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b;

/** Gunzip (DecompressionStream: browsers and Node) if the bytes are gzip. */
export async function gunzipIfNeeded(bytes: Uint8Array | ArrayBuffer): Promise<Uint8Array> {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	if (!isGzip(u8)) return u8;
	const stream = new Blob([u8 as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
	return new Uint8Array(await new Response(stream).arrayBuffer());
}

/** Decode a kwsparse image, gzipped or not. */
export async function readKwsparse(bytes: Uint8Array | ArrayBuffer): Promise<KwsparseImage> {
	return decodeKwsparse(await gunzipIfNeeded(bytes));
}

/** Blocks of an image in ascending order, some at a time: [index, data] pairs. */
export type KwsparseBlocks = AsyncIterable<Array<[number, Uint8Array]>>;

/**
 * Read a kwsparse image, gzipped or not, from a Blob (a file) as it comes,
 * for one that may be too large to be in memory as a whole (readKwsparse()).
 * blocks() gives the blocks, `batch` at a time, and can be called once; it
 * throws if the image ends early, goes on after them or is damaged (gzip's
 * checksum), which only its end tells.
 */
export async function openKwsparse(image: Blob): Promise<{ size: number; blockSize: number; indices: number[]; blocks(batch?: number): KwsparseBlocks }> {
	const gz = isGzip(new Uint8Array(await image.slice(0, 2).arrayBuffer()));
	// Unpacked in small pieces: what one unpacks to, up to a thousand times its size, is in memory at once.
	const small = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
		transform(p, c) { for (let o = 0; o < p.length; o += 65536) c.enqueue(p.subarray(o, o + 65536)); },
	});
	const reader = (gz ? image.stream().pipeThrough(small).pipeThrough(new DecompressionStream("gzip")) : image.stream()).getReader();
	let buf: Uint8Array = new Uint8Array(0);
	/** Is there more (in `buf` then)? */
	const more = async (): Promise<boolean> => {
		while (!buf.length) {
			const { done, value } = await reader.read();
			if (done) return false;
			buf = value;
		}
		return true;
	};
	/** The next n bytes. */
	const take = async (n: number): Promise<Uint8Array> => {
		const out = new Uint8Array(n);
		for (let at = 0; at < n;) {
			if (!await more()) throw new Error("kwsparse: the image ends early");
			const part = buf.subarray(0, n - at);
			out.set(part, at);
			at += part.length;
			buf = buf.subarray(part.length);
		}
		return out;
	};
	const { size, blockSize, n } = parseHeader(await take(HEADER));
	const indices: number[] = [];
	while (indices.length < n) parseIndices(await take(8 * Math.min(n - indices.length, 8192)), { size, blockSize }, indices);
	return {
		size, blockSize, indices,
		async *blocks(batch = 256) {
			try {
				for (let i = 0; i < n; i += batch) {
					const part = indices.slice(i, i + batch), data = await take(part.length * blockSize);
					yield part.map((b, j): [number, Uint8Array] => [b, data.subarray(j * blockSize, (j + 1) * blockSize)]);
				}
				if (await more()) throw new Error("kwsparse: the image goes on after its blocks");
			} finally {
				void reader.cancel().catch(() => {});
			}
		},
	};
}

/**
 * gzip parts (kwsparseHeader() and blocks) with CompressionStream into a
 * Blob. The output is not byte-for-byte reproducible across engines; the
 * build tool uses zlib for that.
 */
export function gzipBlob(parts: BlobPart[]): Promise<Blob> {
	return new Response(new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"))).blob();
}
