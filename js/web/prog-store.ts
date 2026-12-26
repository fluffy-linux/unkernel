// SPDX-License-Identifier: MIT
// Programs' modules kept by the browser from visit to visit, and with them the
// machine code that it has made of them. A program that is a WebAssembly module
// comes out of the machine's disk as bytes; what the engine compiles of those is
// gone with the page. The one thing that V8 keeps code with is an answer to a
// request: WebAssembly.compileStreaming(fetch(URL)), from the network or, here,
// from the Cache API through the page's service worker. So each module is put
// there under a name of its own, compiled once more from there (V8 sees that it
// has this module already, and only learns where its code can be kept), and at
// the next visit all of them are ready before the machine asks for the first,
// with nothing to read, unpack or check. Firefox keeps no code, but there, too,
// all that is done before.
//
// The page's service worker answers two requests for this, below `base`:
//   POST NAME   the same bytes back, as application/wasm: an answer that the
//               page made by itself has no address, and V8 keeps no code for it
//   GET NAME    what the Cache API's cache "programs" has for it, or 404
//
// NAME says what is in the file, for good: the image's sha256 and the number of
// the file in it. So nothing here is ever out of date, only unused: the names
// used in each visit are in the cache as well (INDEX), and what the last VISITS
// visits didn't use goes, and the longest unused when it is more than LIMIT.

const CACHE = "programs", INDEX = "used.json", VISITS = 5, LIMIT = 768 * 2 ** 20, SOON = 32 * 2 ** 20;

/** By name: the last visit that used it, its size in bytes, and where the file's second module begins (which the kernel wants to know). */
interface Index { visit: number; of: Record<string, [visit: number, bytes: number, second: number]> }

export interface ProgStoreOptions {
	/** The address below which the service worker answers, with a "/" at its end. */
	base: string;
	log?: (msg: string) => void;
	/** Called for each module of an earlier visit as soon as it is ready. */
	ready?: (name: string, module: WebAssembly.Module, second: number) => void;
	/** After the last new module, so many ms pass until they are written: the machine is starting something. (Or until SOON bytes wait: they are in memory a second time.) */
	calm?: number;
}

export class ProgStore {
	/** The modules that are ready. */
	#ready = new Map<string, WebAssembly.Module>();
	#index: Index = { visit: 1, of: {} };
	#base: string;
	#log: (msg: string) => void;
	#calm: number;
	#each: ProgStoreOptions["ready"];
	#news = new Map<string, [bytes: Uint8Array, second: number]>();
	/** Bytes that came since the last time that all of these were written. */
	#waiting = 0;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#changed = false;
	/** It doesn't work here, or no more: no room. */
	#off = false;
	/** Resolves when the modules of the last visits are ready. */
	loaded: Promise<void>;

	/** Undefined where the browser can't: no Cache API (a page that isn't secure), or no service worker to ask. */
	static async open(opts: ProgStoreOptions): Promise<ProgStore | undefined> {
		if (typeof caches === "undefined" || typeof WebAssembly.compileStreaming !== "function") return undefined;
		try {
			// Whoever answers a POST with the same bytes is the service worker.
			const r = await fetch(opts.base + "echo", { method: "POST", body: "echo" });
			if (!r.ok || await r.text() !== "echo") return undefined;
			return new ProgStore(opts, await caches.open(CACHE));
		} catch {
			return undefined;
		}
	}

	#cache: Cache;
	private constructor({ base, log = () => {}, ready, calm = 3000 }: ProgStoreOptions, cache: Cache) {
		this.#base = base;
		this.#log = log;
		this.#calm = calm;
		this.#each = ready;
		this.#cache = cache;
		this.loaded = this.#load();
	}

	async #load(): Promise<void> {
		const start = performance.now(), old = await this.#cache.match(this.#base + INDEX).then((r) => r?.json() as Promise<Index> | undefined).catch(() => undefined);
		if (old?.of) this.#index = { visit: old.visit + 1, of: old.of };
		const { visit, of } = this.#index;
		// The youngest first, as much of it as may stay.
		let bytes = 0;
		const names = Object.entries(of).sort(([, [a]], [, [b]]) => b - a), stay = names.filter(([, [last, size]]) => visit - last <= VISITS && (bytes += size) <= LIMIT);
		const gone = new Set(names.map(([name]) => name));
		for (const [name] of stay) gone.delete(name);
		for (const name of gone) delete of[name];
		await Promise.all(stay.map(async ([name, [, , second]]) => {
			try {
				const module = await WebAssembly.compileStreaming(fetch(this.#base + name));
				this.#ready.set(name, module);
				this.#each?.(name, module, second);
			} catch (e) {
				delete of[name];
				this.#log(`[host] programs: ${name}: ${(e as Error)?.message ?? e}`);
			}
		}));
		this.#log(`[host] programs: ${this.#ready.size} modules of the last visits were ready after ${Math.round(performance.now() - start)} ms`);
		// (Also files that no index names: a visit that ended before it wrote one.)
		for (const { url } of await this.#cache.keys()) {
			const name = url.slice(this.#base.length);
			if (name !== INDEX && !of[name]) await this.#cache.delete(url);
		}
	}

	/** The module of this name, if it is ready. */
	get(name: string): WebAssembly.Module | undefined {
		return this.#ready.get(name);
	}

	/** This visit uses it. */
	used(name: string): void {
		const entry = this.#index.of[name];
		if (!entry || entry[0] === this.#index.visit) return;
		entry[0] = this.#index.visit;
		this.#later();
	}

	/** Keep a module that was compiled of these bytes; the file's second one begins at `second`. */
	keep(name: string, bytes: Uint8Array, second: number): void {
		if (this.#off || this.#ready.has(name) || this.#news.has(name)) return;
		this.#news.set(name, [bytes, second]);
		this.#waiting += bytes.length;
		this.#later();
		if (this.#waiting > SOON) {
			this.#waiting = 0;
			void this.save();
		}
	}

	#later(): void {
		this.#changed = true;
		clearTimeout(this.#timer);
		this.#timer = setTimeout(() => void this.save(), this.#calm);
	}

	/** What is new, written now. */
	save(): Promise<void> {
		return this.#saving = this.#saving.then(() => this.#save());
	}
	#saving: Promise<void> = Promise.resolve();

	async #save(): Promise<void> {
		await this.loaded;
		if (this.#off) return;
		try {
			for (const [name, [bytes, second]] of this.#news) {
				const url = this.#base + name;
				await this.#cache.put(url, await fetch(url, { method: "POST", body: bytes as BufferSource }));
				this.#index.of[name] = [this.#index.visit, bytes.length, second];
				this.#ready.set(name, await WebAssembly.compileStreaming(fetch(url)));
				this.#news.delete(name);
				this.#changed = true;
			}
			this.#waiting = 0;
			if (this.#changed) await this.#cache.put(this.#base + INDEX, new Response(JSON.stringify(this.#index), { headers: { "content-type": "application/json" } }));
			this.#changed = false;
		} catch (e) {
			// Most likely the browser gives no more room. What is there stays good.
			this.#off = true;
			this.#news.clear();
			this.#log(`[host] programs: nothing more is kept: ${(e as Error)?.message ?? e}`);
		}
	}
}
