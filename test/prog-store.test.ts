// SPDX-License-Identifier: MIT
// Unit tests for ProgStore (web/prog-store.ts) over a Cache API and a service
// worker in memory: what a visit keeps is ready in the next one, what isn't
// used goes, and nothing goes wrong where the browser can't or has no room.
//
//   node --test test/prog-store.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { ProgStore } from "../js/web/prog-store.ts";

const BASE = "https://page.example/programs/";
/** A module whose one custom section is `n` bytes long: so modules differ, and have a size. */
function module(n: number, fill = 1): Uint8Array {
	const size = [(n + 2) & 127 | 128, (n + 2) >> 7 & 127 | 128, (n + 2) >> 14];
	return Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 0, ...size, 1, 120, ...new Uint8Array(n).fill(fill)]);
}

/** The browser: what its cache holds, across visits; `open()` is a visit. */
class Browser {
	files = new Map<string, Response>();
	asked: string[] = [];
	room = Infinity;
	worker = true;
	logs: string[] = [];
	cache = {
		match: async (url: string) => this.files.get(url)?.clone(),
		put: async (url: string, r: Response) => {
			const b = await r.clone().arrayBuffer();
			if ((this.room -= b.byteLength) < 0) throw Object.assign(new Error("no room"), { name: "QuotaExceededError" });
			this.files.set(url, r);
		},
		delete: async (url: string) => this.files.delete(url),
		keys: async () => [...this.files.keys()].map((url) => ({ url })),
	};
	names = () => [...this.files.keys()].map((u) => u.slice(BASE.length)).filter((n) => n !== "used.json").sort();
	told: string[] = [];
	async visit(calm = 1): Promise<ProgStore | undefined> {
		this.told = [];
		Object.assign(globalThis, {
			caches: { open: async () => this.cache },
			fetch: async (url: string, o?: { method?: string; body?: BodyInit }) => {
				this.asked.push(`${o?.method ?? "GET"} ${url.slice(BASE.length)}`);
				if (!this.worker) return new Response("<!DOCTYPE html>", { status: o?.method === "POST" ? 405 : 200 });
				if (o?.method === "POST") return new Response(o.body, { headers: { "content-type": "application/wasm" } });
				return this.files.get(url)?.clone() ?? new Response("", { status: 404 });
			},
		});
		const store = await ProgStore.open({ base: BASE, calm, log: (m) => this.logs.push(m), ready: (name, m, second) => this.told.push(`${name} ${second} ${m instanceof WebAssembly.Module}`) });
		await store?.loaded;
		return store;
	}
}

test("a module of one visit is ready in the next, compiled from the service worker's answer", async () => {
	const b = new Browser(), one = (await b.visit())!;
	assert.equal(one.get("a-1"), undefined);
	one.keep("a-1", module(100), 100 + 7);
	one.keep("b-2", module(200), 200 + 7);
	await one.save();
	assert.deepEqual(b.names(), ["a-1", "b-2"]);
	assert.ok(b.asked.includes("POST a-1") && b.asked.includes("GET a-1"), "stored as an answer that has an address, then asked for");
	b.asked = [];
	const two = (await b.visit())!;
	assert.deepEqual(b.asked.sort(), ["GET a-1", "GET b-2", "POST echo"]);
	assert.deepEqual(b.told.sort(), ["a-1 107 true", "b-2 207 true"]);
	const m = two.get("b-2")!;
	assert.ok(m instanceof WebAssembly.Module);
	assert.equal(WebAssembly.Module.customSections(m, "x")[0]!.byteLength, 200);
	two.keep("b-2", module(200), 200 + 7);
	await two.save();
	assert.equal(b.asked.filter((x) => x === "POST b-2").length, 0, "nothing is written twice");
});

test("many new modules don't wait for a calm moment, as they are in memory twice until they are written", async () => {
	const b = new Browser(), one = (await b.visit(3000))!;
	for (let i = 0; i < 17; i++) one.keep(`m-${i}`, module(2 ** 21 - 100 - i), 8);
	await new Promise((r) => setTimeout(r, 100));
	await one.save();
	assert.equal(b.names().length, 17);
	const before = b.names().length;
	one.keep("small", module(100), 8);
	await new Promise((r) => setTimeout(r, 50));
	assert.equal(b.names().length, before);
	for (let i = 20; i < 37; i++) one.keep(`m-${i}`, module(2 ** 21 - 100 - i), 8);
	for (let i = 0; i < 100 && !b.names().includes("small"); i++) await new Promise((r) => setTimeout(r, 20));
	assert.ok(b.names().length >= 34, `${b.names().length}`);
	one.keep("last", module(100), 8);
	await one.save();
});

test("what five visits didn't use goes, and also a file that no index names", async () => {
	const b = new Browser(), first = (await b.visit())!;
	first.keep("old-1", module(10), 10 + 7);
	first.keep("new-1", module(20), 20 + 7);
	await first.save();
	b.files.set(BASE + "lost-1", new Response(module(5) as BodyInit));
	for (let i = 0; i < 5; i++) {
		const s = (await b.visit())!;
		assert.ok(s.get("new-1"));
		s.used("new-1");
		assert.deepEqual(b.names(), ["new-1", "old-1"]);
		await s.save();
	}
	const last = (await b.visit())!;
	assert.deepEqual(b.names(), ["new-1"]);
	assert.equal(last.get("old-1"), undefined);
});

test("no room: what is there stays good, and nothing more is tried", async () => {
	const b = new Browser(), s = (await b.visit())!;
	s.keep("a-1", module(100), 100 + 7);
	await s.save();
	b.room = 50;
	s.keep("b-1", module(1000), 1000 + 7);
	await s.save();
	s.keep("c-1", module(1), 1 + 7);
	await s.save();
	assert.deepEqual(b.names(), ["a-1"]);
	assert.equal(b.logs.filter((m) => /nothing more is kept: no room/.test(m)).length, 1);
	assert.ok((await b.visit())!.get("a-1"));
});

test("a damaged entry is left out, and an index that can't be read is no index", async () => {
	const b = new Browser(), s = (await b.visit())!;
	s.keep("a-1", module(100), 100 + 7);
	s.keep("b-1", module(100), 100 + 7);
	await s.save();
	b.files.set(BASE + "a-1", new Response("not a module", { headers: { "content-type": "application/wasm" } }));
	const two = (await b.visit())!;
	assert.equal(two.get("a-1"), undefined);
	assert.ok(two.get("b-1"));
	assert.deepEqual(b.names(), ["b-1"]);
	b.files.set(BASE + "used.json", new Response("{"));
	assert.equal((await b.visit())!.get("b-1"), undefined);
	assert.deepEqual(b.names(), []);
});

test("without a service worker that answers, or without a Cache API, there is no store", async () => {
	const b = new Browser();
	b.worker = false;
	assert.equal(await b.visit(), undefined);
	b.worker = true;
	const visit = b.visit();
	assert.ok(await visit);
	Object.assign(globalThis, { caches: undefined });
	assert.equal(await ProgStore.open({ base: BASE }), undefined);
});
