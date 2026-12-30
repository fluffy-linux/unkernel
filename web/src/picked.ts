// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A directory tree in the guest made of parts of big .tar.gz files that
// others publish, by a recipe (guest/wine/upstream.py writes it and says how;
// apps/wine.ts uses it for Wine), so that nothing has to be hosted for it and
// only what is needed is downloaded.
//
// - A recipe names, per archive, byte ranges of whole deflate blocks, each
//   with how many bits of its first and last bytes are its own, and the 32
//   KiB before it as far as it refers back to them. The page fetches the
//   ranges (Range requests, from a server that allows them across origins),
//   and inflates each with the browser's own DecompressionStream: that wants
//   a whole stream, so prelude() makes a beginning that ends where the range
//   starts, down to the bit, and ending() an end.
// - Each file is checked against its SHA-256, after its edits, if it has any
//   (crypto.subtle needs a secure context; without one nothing here is
//   checked, but the page has no WebGPU or guest GL there either).
// - The ranges are kept in the Cache API (filecache.ts), so an
//   install that stopped goes on where it was, and one after a reset of the
//   data disk downloads nothing.
// - The files go into the guest as tars of about BATCH bytes, with holes for
//   their zero pages (GNU tar's sparse files), into DIR.part, which becomes DIR
//   once all is there and on the disk: DIR is whole or missing.
import { CACHE_NAME, sha256 } from "./filecache.ts";
import type { KernelHandle } from "./sdk.ts";

export interface Recipe {
	/** Names this very tree. */
	id: string;
	/** Every file's time (seconds). */
	epoch: number;
	/** The archives; ranges: [start, length, bits of the first byte that are the range's (0: all), bits of the last one that are not (-1: the archive's own end), window (deflated, base64; empty: zeros)]. url "": the caller's own. */
	archives: { url: string; size: number; ranges: [number, number, number, number, string][] }[];
	/** [path, executable, archive, range, offset in what the range makes, size there, SHA-256 (base64), edits: [position, bytes dropped, bytes put there (base64)]] */
	files: [string, 0 | 1, number, number, number, number, string, [number, number, string][]?][];
	/** Files that are in no archive: [path, executable, base64]. */
	inline: [string, 0 | 1, string][];
	/** [path, target] */
	links: [string, string][];
	/** Empty directories. */
	dirs: string[];
}

const WINDOW = 32 << 10;
const BATCH = 16 << 20;
const PARALLEL = 6;
const TRIES = 5;
/** A request that brings nothing for this long is tried again. */
const STALL_MS = 30_000;
const PAGE = 4096;

const unbase64 = (s: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

/** The bytes a recipe downloads. */
export const recipeBytes = (r: Recipe): number => r.archives.reduce((n, a) => n + a.ranges.reduce((m, x) => m + x[1], 0), 0);

/** Empty deflate blocks as bits, the first one first: a static one (10), and a dynamic one of 93, for the odd counts (upstream.py has their making). */
const STATIC = "0100000000";
const lengths: Record<number, number> = { 18: 2, 1: 2, 0: 1 };
const low = (v: number, n: number) => Array.from({ length: n }, (_, i) => (v >> i) & 1).join("");
const DYNAMIC = low(0, 1) + low(2, 2) + low(0, 5) + low(0, 5) + low(14, 4) +
	[16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1].map((c) => low(lengths[c] ?? 0, 3)).join("") +
	low(3, 2) + low(138 - 11, 7) + low(3, 2) + low(118 - 11, 7) + low(1, 2) + low(0, 1) + low(0, 1);

/** Deflate that makes `window` and ends `8 - left` bits into its last byte (left 0: with it). */
function prelude(window: Uint8Array, left: number): Uint8Array {
	const want = (8 - left) % 8;
	let bits = want % 2 ? DYNAMIC : "";
	while (bits.length % 8 !== want) bits += STATIC;
	const out = new Uint8Array(5 + window.length + Math.ceil(bits.length / 8));
	out.set([0, window.length & 255, window.length >> 8, ~window.length & 255, (~window.length >> 8) & 255]);
	out.set(window, 5);
	for (let i = 0; i < bits.length; i++) if (bits[i] === "1") out[5 + window.length + (i >> 3)]! |= 1 << (i & 7);
	return out;
}

/** The last byte of a range, `left` bits of which are the next block's, with an empty last block in their place. */
function ending(byte: number, left: number): Uint8Array {
	const own = left ? 8 - left : 0; // left 0: the byte is whole, and the block has bytes of its own
	const v = (left ? byte & ((1 << own) - 1) : 0) | (0b11 << own); // last, static (01), its end code (0000000)
	const out = Uint8Array.of(v & 255, v >> 8, 0).subarray(0, Math.ceil((own + 10) / 8));
	return left ? out : Uint8Array.of(byte, ...out);
}

/** Inflate `parts` (a raw deflate stream): its first `size` bytes. */
async function inflate(parts: Uint8Array[], size: number): Promise<Uint8Array<ArrayBuffer>> {
	const made = new Blob(parts as Uint8Array<ArrayBuffer>[]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
	const out = new Uint8Array(size), r = made.getReader();
	let at = 0;
	for (;;) {
		const { done, value } = await r.read();
		if (done) break;
		if (at < size) out.set(value.subarray(0, size - at), at);
		at += value.length;
	}
	if (at < size) throw new Error(`inflates to ${at} of ${size} bytes`);
	return out;
}

/** What a range of a recipe makes: its first `size` bytes. */
export async function readRange(bytes: Uint8Array, left: number, over: number, window: string, size: number): Promise<Uint8Array> {
	const win = window ? await inflate([unbase64(window)], WINDOW) : new Uint8Array(WINDOW);
	const head = prelude(win, left);
	if (left) head[head.length - 1]! |= (bytes[0]! >> (8 - left)) << (8 - left);
	const last = bytes.length - 1, body = bytes.subarray(left ? 1 : 0, over < 0 ? undefined : last);
	return (await inflate([head, body, ...(over < 0 ? [] : [ending(bytes[last]!, over)])], WINDOW + size)).subarray(WINDOW);
}

/** old with its edits. */
function edit(old: Uint8Array, edits: readonly [number, number, string][]): Uint8Array {
	const parts: Uint8Array[] = [];
	let at = 0;
	for (const [pos, drop, put] of edits) { parts.push(old.subarray(at, pos), unbase64(put)); at = pos + drop; }
	parts.push(old.subarray(at));
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	at = 0;
	for (const p of parts) { out.set(p, at); at += p.length; }
	return out;
}

interface TarEntry { name: string; mode: number; bytes?: Uint8Array; link?: string; dir?: boolean }

const enc = new TextEncoder();
const up = (n: number, to: number) => Math.ceil(n / to) * to;

/** The runs of b that are not zero pages: [start, length], and one of no length at the end where that is a hole. */
function runs(b: Uint8Array): [number, number][] {
	const out: [number, number][] = [];
	const words = new Uint32Array(b.byteOffset % 4 ? b.slice().buffer : b.buffer, b.byteOffset % 4 ? 0 : b.byteOffset, b.length >> 2);
	for (let p = 0; p < b.length; p += PAGE) {
		const e = Math.min(p + PAGE, b.length);
		let zero = true;
		for (let i = p >> 2; zero && i < e >> 2; i++) zero = words[i] === 0;
		for (let i = e & ~3; zero && i < e; i++) zero = b[i] === 0;
		if (zero) continue;
		const last = out[out.length - 1];
		if (last && last[0] + last[1] === p) last[1] = e - last[0];
		else out.push([p, e - p]);
	}
	const last = out[out.length - 1];
	if (!last || last[0] + last[1] < b.length) out.push([b.length, 0]);
	return out;
}

/** A GNU tar of the entries, their files sparse. */
export function gnuTar(entries: readonly TarEntry[], epoch: number): Uint8Array {
	const blocks: Uint8Array[] = [];
	const oct = (n: number, len: number) => `${n.toString(8).padStart(len - 1, "0")}\0`;
	const header = (name: string, mode: number, type: string, size: number, link = "", more?: (put: (at: number, s: string) => void) => void) => {
		const h = new Uint8Array(512);
		const put = (at: number, s: string) => h.set(enc.encode(s), at);
		put(0, name);
		put(100, oct(mode, 8) + oct(0, 8) + oct(0, 8) + oct(size, 12) + oct(epoch, 12) + "        " + type + link);
		put(257, "ustar  \0");
		more?.(put);
		put(148, `${h.reduce((n, b) => n + b, 0).toString(8).padStart(6, "0")}\0 `);
		blocks.push(h);
	};
	const data = (b: Uint8Array) => {
		blocks.push(b);
		if (b.length % 512) blocks.push(new Uint8Array(512 - (b.length % 512)));
	};
	/** A name that has no room in the header goes before it. */
	const long = (type: string, s: string) => {
		const b = enc.encode(s);
		if (b.length < 100) return s;
		header("././@LongLink", 0, type, b.length + 1);
		data(enc.encode(`${s}\0`));
		return new TextDecoder().decode(b.subarray(0, 99));
	};
	for (const e of entries) {
		const link = e.link === undefined ? "" : long("K", e.link), name = long("L", e.name);
		if (e.link !== undefined) header(name, 0o777, "2", 0, link);
		else if (e.dir) header(name, e.mode, "5", 0);
		else {
			const b = e.bytes!, r = runs(b);
			const stored = r.reduce((n, x) => n + x[1], 0);
			if (stored === b.length) { header(name, e.mode, "0", b.length); data(b); continue; }
			const at = (x: [number, number]) => oct(x[0], 12) + oct(x[1], 12);
			header(name, e.mode, "S", stored, "", (put) => {
				put(386, r.slice(0, 4).map(at).join(""));
				if (r.length > 4) put(482, "\x01");
				put(483, oct(b.length, 12));
			});
			for (let i = 4; i < r.length; i += 21) {
				const h = new Uint8Array(512);
				h.set(enc.encode(r.slice(i, i + 21).map(at).join("")));
				if (i + 21 < r.length) h[504] = 1;
				blocks.push(h);
			}
			for (const [p, n] of r) if (n) data(b.subarray(p, p + n));
		}
	}
	const out = new Uint8Array(up(blocks.reduce((n, b) => n + b.length, 1024), 10240));
	let p = 0;
	for (const b of blocks) { out.set(b, p); p += b.length; }
	return out;
}

/** The bytes of a range of url, from the browser cache or the server, tried again when the connection fails. */
async function getRange(url: string, start: number, length: number, signal: AbortSignal, onBytes: (n: number) => void): Promise<{ bytes: Uint8Array; cached: boolean }> {
	const cache = typeof caches === "undefined" ? null : await caches.open(CACHE_NAME).catch(() => null);
	const key = `${url}?kw-range=${start}-${length}`;
	const hit = await cache?.match(key).catch(() => undefined);
	if (hit) {
		const bytes = new Uint8Array(await hit.arrayBuffer());
		if (bytes.length === length) { onBytes(length); return { bytes, cached: true }; }
	}
	for (let t = 1; ; t++) {
		let at = 0;
		const stalled = new AbortController();
		let timer = setTimeout(() => stalled.abort(), STALL_MS);
		try {
			const res = await fetch(url, { headers: { range: `bytes=${start}-${start + length - 1}` }, cache: "no-store", signal: AbortSignal.any([signal, stalled.signal]) });
			if (res.status !== 206 || !res.body) {
				void res.body?.cancel().catch(() => {});
				throw new Error(res.ok ? "the server sends no ranges" : `HTTP ${res.status}`);
			}
			const bytes = new Uint8Array(length), r = res.body.getReader();
			for (;;) {
				const { done, value } = await r.read();
				if (done) break;
				if (at + value.length > length) throw new Error("more than was asked for");
				bytes.set(value, at);
				at += value.length;
				onBytes(value.length);
				clearTimeout(timer);
				timer = setTimeout(() => stalled.abort(), STALL_MS);
			}
			if (at !== length) throw new Error(`the connection ended after ${at} of ${length} bytes`);
			// A full quota only loses the cache. What it holds is checked again by the files' hashes.
			await cache?.put(key, new Response(bytes.slice(), { headers: { "content-type": "application/octet-stream" } })).catch(() => {});
			return { bytes, cached: false };
		} catch (e) {
			onBytes(-at);
			signal.throwIfAborted();
			if (t >= TRIES) throw new Error(`${url}: ${stalled.signal.aborted ? "no data from the server" : ((e as Error)?.message ?? e)}`);
			await new Promise((r) => setTimeout(r, 500 * 2 ** t));
		} finally {
			clearTimeout(timer);
		}
	}
}

async function dropRange(url: string, start: number, length: number): Promise<void> {
	if (typeof caches === "undefined") return;
	await caches.open(CACHE_NAME).then((c) => c.delete(`${url}?kw-range=${start}-${length}`)).catch(() => {});
}

export interface TreeProgress {
	/** Bytes downloaded, and those that were in the browser's cache. */
	got: number;
	cached: number;
	/** Of the tree's files (bytes, holes too), in the guest. */
	written: number;
	/** All of either. */
	total: number;
	size: number;
}

/**
 * The files of a recipe, checked, in batches for `write` (one at a time).
 * `url`: where an archive of the recipe is fetched from; `own`: the one
 * without a URL.
 */
export async function readRecipe(recipe: Recipe, opts: {
	url: (url: string) => string;
	own: () => Promise<Uint8Array>;
	signal: AbortSignal;
	write: (entries: TarEntry[]) => Promise<void>;
	onProgress?: (p: TreeProgress) => void;
}): Promise<TreeProgress> {
	const stop = new AbortController();
	const signal = AbortSignal.any([opts.signal, stop.signal]);
	const p: TreeProgress = { got: 0, cached: 0, written: 0, total: recipeBytes(recipe), size: recipe.files.reduce((n, f) => n + f[5], 0) };
	const tell = () => opts.onProgress?.(p);
	const jobs = recipe.archives.flatMap((a, i) => a.ranges.map((range, j) => ({ a, range, files: [] as Recipe["files"], id: `${i}/${j}` })));
	const byId = new Map(jobs.map((j) => [j.id, j]));
	for (const f of recipe.files) byId.get(`${f[2]}/${f[3]}`)!.files.push(f);

	const mode = (x: 0 | 1) => (x ? 0o755 : 0o644);
	let batch: TarEntry[] = [], held = 0, size = 0, writing: Promise<void> = Promise.resolve();
	const flush = () => {
		const b = batch, n = size;
		batch = [];
		held = size = 0;
		return (writing = writing.then(async () => { signal.throwIfAborted(); await opts.write(b); p.written += n; tell(); }));
	};
	let own: Promise<Uint8Array> | null = null;
	const one = async ({ a, range: [start, length, left, over, window], files }: (typeof jobs)[number]) => {
		for (let t = 0; ; t++) {
			let bytes: Uint8Array, cached = false;
			if (a.url) {
				({ bytes, cached } = await getRange(opts.url(a.url), start, length, signal, (n) => { p.got += n; tell(); }));
				if (cached) p.cached += length;
			} else {
				bytes = (await (own ??= opts.own())).subarray(start, start + length);
				p.got += length;
			}
			try {
				const made = await readRange(bytes, left, over, window, Math.max(...files.map((f) => f[4] + f[5])));
				const entries: TarEntry[] = [];
				for (const [name, x, , , at, n, want, edits] of files) {
					const b = edits ? edit(made.subarray(at, at + n), edits) : made.subarray(at, at + n);
					const sum = await sha256(b);
					if (sum !== null && sum !== [...unbase64(want)].map((v) => v.toString(16).padStart(2, "0")).join("")) throw new Error(`${name}: SHA-256 mismatch`);
					entries.push({ name, mode: mode(x), bytes: b });
				}
				batch.push(...entries);
				held += made.length;
				size += files.reduce((n, f) => n + f[5], 0);
				break;
			} catch (err) {
				const e = new Error(`${a.url ? opts.url(a.url) : "the page's own programs"}, ${length} bytes from ${start}: ${(err as Error)?.message ?? err}`);
				if (!a.url) throw e;
				// A bad copy: once more, from the server.
				await dropRange(opts.url(a.url), start, length);
				if (t) throw e;
				p.got -= length;
				if (cached) p.cached -= length;
			}
		}
		if (held >= BATCH) await flush();
	};
	let next = 0;
	const worker = async () => { while (next < jobs.length) await one(jobs[next++]!); };
	const workers = Array.from({ length: PARALLEL }, worker);
	try {
		await Promise.all(workers);
		batch.push(
			...recipe.inline.map(([name, x, b]) => ({ name, mode: mode(x), bytes: unbase64(b) })),
			...recipe.dirs.map((name) => ({ name, mode: 0o755, dir: true })),
			...recipe.links.map(([name, link]) => ({ name, mode: 0o777, link })),
		);
		await flush();
	} catch (e) {
		stop.abort(e);
		await Promise.allSettled([...workers, writing]);
		throw e;
	}
	return p;
}

// $1: the tree's directory (relative to ~, or absolute).
const BEGIN_SH = `cd ~ && rm -rf "$1.part" && mkdir -p "$1.part"`;
const WRITE_SH = `cd ~ && cd "$1.part" && tar -xof -`;
// On the disk before it has its name, or a page closed now could leave empty files under it.
const END_SH = `cd ~ && sync -f "$1.part" && rm -rf "$1" && mv "$1.part" "$1" && sync -f "$1"`;
const FAIL_SH = `cd ~ && rm -rf "$1.part"`;

/** The trees being made, by their directory: a second app that wants one waits for it. */
const making = new Map<string, Promise<unknown>>();

/** Make the recipe's tree at `dir` in the guest (relative to ~, or absolute); see the top of this file. */
export async function makeTree(vm: KernelHandle, dir: string, recipe: Recipe, opts: {
	url: (url: string) => string;
	own: () => Promise<Uint8Array>;
	signal: AbortSignal;
	onProgress?: (p: TreeProgress) => void;
	/** Another app makes it already; this one waits. */
	onWait?: () => void;
}): Promise<TreeProgress | null> {
	const at = dir.replace(/^~\//, "");
	const other = making.get(at);
	if (other) {
		opts.onWait?.();
		const ok = await Promise.race([
			other.then(() => true, () => false),
			new Promise<never>((_, no) => opts.signal.addEventListener("abort", () => no(opts.signal.reason), { once: true })),
		]);
		if (ok) return null;
		return makeTree(vm, dir, recipe, opts); // it was cancelled, or failed: this one's turn
	}
	const sh = async (script: string, input?: Uint8Array, signal?: AbortSignal) => {
		const r = await vm.exec("/bin/sh", ["-c", script, "sh", at], { input, signal });
		if (r.exitCode !== 0) throw new Error(`writing ${dir} failed: ${(r.stderr || r.stdout).trim() || `exit ${r.exitCode}`}`);
	};
	const work = (async () => {
		await sh(BEGIN_SH, undefined, opts.signal);
		try {
			const p = await readRecipe(recipe, { ...opts, write: (entries) => sh(WRITE_SH, gnuTar(entries, recipe.epoch), opts.signal) });
			await sh(END_SH);
			return p;
		} catch (e) {
			await sh(FAIL_SH).catch(() => {});
			throw e;
		}
	})();
	making.set(at, work);
	try { return await work; } finally { making.delete(at); }
}
