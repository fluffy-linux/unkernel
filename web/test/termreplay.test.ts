// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
import assert from "node:assert/strict";
import test from "node:test";
import { writeHistory, writePtyOutput } from "../src/termreplay.ts";

test("replay draws each byte, then delivers effects starting with the first live byte", () => {
	const writes: string[] = [], replies: string[] = [], bells: number[] = [];
	const term: Parameters<typeof writeHistory>[0] = {
		write(data) {
			const text = typeof data === "string" ? data : new TextDecoder().decode(data);
			writes.push(text);
			this.onData?.(text);
			this.onBell?.(1);
		},
		onData: (data) => replies.push(data), onBell: (n) => bells.push(n),
		onBinary: null, onClipboardWrite: null, onTitle: null, onWorkingDirectory: null, onShellIntegration: null, onResize: null,
	};
	writeHistory(term, "saved console");
	const enc = new TextEncoder();
	let remaining = writePtyOutput(term, enc.encode("ab"), 3);
	assert.equal(remaining, 1);
	remaining = writePtyOutput(term, enc.encode("cde"), remaining);
	assert.equal(remaining, 0);
	writePtyOutput(term, enc.encode("f"), remaining);
	assert.deepEqual(writes, ["saved console", "ab", "c", "de", "f"]);
	assert.deepEqual(replies, ["de", "f"]);
	assert.deepEqual(bells, [1, 1]);
});
