// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Toushun
// Helpers of the disk tests: comparing large content.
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
