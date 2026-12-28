// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Toushun
// Helpers of the disk tests: comparing large content, and an IndexedDB in
// memory.
import assert from "node:assert/strict";

/** The same bytes? (assert.deepEqual() takes minutes and gigabytes to tell how megabytes differ.) */
export function assertSame(got: Uint8Array, want: Uint8Array, what: string): void {
	if (Buffer.from(got.buffer, got.byteOffset, got.length).equals(want)) return;
	const at = got.findIndex((v, i) => v !== want[i]);
	assert.fail(`${what}: ${got.length} bytes, expected ${want.length}; at ${at}: ${got.subarray(at, at + 4)}, expected ${want.subarray(at, at + 4)}`);
}

/** Pseudorandom integers below n, the same in every run. */
export function random(seed: number): (n: number) => number {
	return (n) => (seed = (seed * 48271) % 2147483647) % n;
}

type Stores = Record<string, Map<IDBValidKey, unknown>>;

/**
 * Enough of IndexedDB to run IdbStore (js/web/disk.ts) on Node. `store`
 * holds what was committed; `cut` ends the page: once that many readwrite
 * transactions have committed, no other one does or settles.
 */
export class FakeIdb {
	store: Stores | null = null;
	commits = 0;
	cut = Infinity;
	/** How many records fit into a store, and the most requests that waited at once. */
	room = Infinity;
	most = 0;

	/** Put this in place of globalThis.indexedDB; returns what puts it back. */
	install(): () => void {
		const g = globalThis as unknown as Record<string, unknown>, was = [g.indexedDB, g.IDBKeyRange];
		g.indexedDB = this;
		g.IDBKeyRange = { bound: (lo: number, hi: number) => ({ lo, hi }), lowerBound: (lo: number) => ({ lo, hi: Infinity }) };
		return () => { [g.indexedDB, g.IDBKeyRange] = was; };
	}

	open(): Record<string, unknown> {
		const r: Record<string, unknown> = {};
		setImmediate(() => {
			r.result = { createObjectStore: (n: string) => { this.store![n] = new Map(); }, close: () => {}, transaction: (names: string | string[], mode: string) => this.#transaction([names].flat(), mode) };
			if (!this.store) {
				this.store = {};
				(r.onupgradeneeded as () => void)();
			}
			(r.onsuccess as () => void)();
		});
		return r;
	}

	#transaction(names: string[], mode: string): Record<string, unknown> {
		// Its own copy of the stores, which take its place when it commits.
		const own: Stores = Object.fromEntries(names.map((n) => [n, new Map(this.store![n])]));
		let ended = false;
		const todo: Array<() => void> = [];
		const tx: Record<string, unknown> = {
			objectStore: (n: string) => {
				const m = own[n]!, req = (fn: () => unknown) => {
					if (ended) throw new DOMException("the transaction has ended", "TransactionInactiveError");
					const r: Record<string, unknown> = {};
					todo.push(() => {
						r.result = fn();
						if (m.size > this.room) { // the transaction knows why, its requests do not
							tx.error = new DOMException("no room", "QuotaExceededError");
							r.error = new DOMException("the transaction was aborted", "AbortError");
							(r.onerror as (() => void) | undefined)?.();
							(tx.abort as () => void)();
						} else (r.onsuccess as (() => void) | undefined)?.();
					});
					this.most = Math.max(this.most, todo.length);
					return r;
				};
				const keys = (q?: { lo: number; hi: number } | null, count = Infinity) => [...m.keys()].filter((k) => !q || ((k as number) >= q.lo && (k as number) <= q.hi)).sort((a, b) => (a < b ? -1 : 1)).slice(0, count);
				return {
					get: (k: IDBValidKey) => req(() => m.get(k)), count: () => req(() => m.size),
					getAllKeys: (q?: { lo: number; hi: number }, c?: number) => req(() => keys(q, c)), getAll: (q?: { lo: number; hi: number }, c?: number) => req(() => keys(q, c).map((k) => m.get(k))),
					put: (v: unknown, k: IDBValidKey) => { const copy = structuredClone(v); return req(() => m.set(k, copy)); },
					delete: (k: IDBValidKey) => req(() => m.delete(k)), clear: () => req(() => m.clear()),
				};
			},
			abort: () => {
				if (ended) return;
				ended = true;
				setImmediate(() => (tx.onabort as () => void)());
			},
		};
		const step = () => {
			if (ended) return;
			const next = todo.shift();
			if (next) { next(); setImmediate(step); return; }
			ended = true;
			if (mode === "readwrite") {
				if (this.commits >= this.cut) return;
				this.commits++;
				Object.assign(this.store!, own);
			}
			(tx.oncomplete as () => void)();
		};
		setImmediate(step);
		return tx;
	}
}
