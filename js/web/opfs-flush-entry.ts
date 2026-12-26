// SPDX-License-Identifier: MIT
// The flusher's worker (opfs.ts, class Flusher). FileSystemSyncAccessHandle.flush()
// returns when the device has the data, often after tens of milliseconds, and in
// the kernel's worker the whole guest would stand still for that time. So this
// worker has handles of its own on the same files (mode "readwrite-unsafe")
// and flushes those: a flush is the file's, whichever handle has written.
// A message { dir }: the disk's directory, by its path; { id, flush, close, end }:
// files to flush, handles to close, or (end) all of them, answered with { id }
// or { id, error }, one message after the other: no handle is closed under a
// flush asked for before.

interface Handle { flush(): void; close(): void }
interface Dir {
	getDirectoryHandle(name: string): Promise<Dir>;
	getFileHandle(name: string): Promise<{ createSyncAccessHandle(o: { mode: string }): Promise<Handle> }>;
}
interface Ask { dir?: string[]; id: number; flush?: string[]; close?: string[]; end?: boolean }
const scope = self as unknown as { onmessage: (e: { data: Ask }) => void; postMessage(m: unknown): void };
let dir: Promise<Dir>;
/** The open handles, that used last at the end; more than MAX_OPEN only during a flush. */
const handles = new Map<string, Handle>(), MAX_OPEN = 128;

async function handle(name: string): Promise<Handle> {
	const h = handles.get(name) ?? await (await (await dir).getFileHandle(name)).createSyncAccessHandle({ mode: "readwrite-unsafe" });
	handles.delete(name);
	handles.set(name, h);
	return h;
}

function closeHandle(name: string): void {
	handles.get(name)?.close();
	handles.delete(name);
}

let before: Promise<void> = Promise.resolve();
scope.onmessage = ({ data }) => void (before = before.then(() => answer(data)));

async function answer({ dir: path, id, flush = [], close = [], end }: Ask): Promise<void> {
	if (path) {
		dir = path.reduce((d, name) => d.then((x) => x.getDirectoryHandle(name)), navigator.storage.getDirectory() as unknown as Promise<Dir>);
		dir.catch(() => {});
		return;
	}
	try {
		for (const name of end ? [...handles.keys()] : close) closeHandle(name);
		for (const h of await Promise.all(flush.map(handle))) h.flush();
		for (const name of handles.keys()) if (handles.size > MAX_OPEN) closeHandle(name);
		scope.postMessage({ id });
	} catch (e) {
		scope.postMessage({ id, error: `${(e as Error)?.name}: ${(e as Error)?.message}` });
	}
}
