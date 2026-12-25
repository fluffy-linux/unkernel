// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
// The owner's kick of CPU 0 in worker mode (worker-shared.ts, SharedOwner #ring()):
//
//   node --test test/worker-shared.test.ts
import test from "node:test";
import assert from "node:assert/strict";
import { newSharedControl, SharedOwner } from "../js/core/worker-shared.ts";
import type { ToWorker } from "../js/core/worker-protocol.ts";

const IDLE = 1; // the control block's word (worker-shared.ts)
const IPI_KICK = 1 << 27;
const IRQ_WORD = 8; // byte offset of CPU 0's pending word in the fake kernel memory

function owner(): { owner: SharedOwner; control: Int32Array; irq: Int32Array; posted: ToWorker[] } {
	const buffer = newSharedControl();
	const posted: ToWorker[] = [];
	const o = new SharedOwner(buffer, (msg) => posted.push(msg));
	const memory = new SharedArrayBuffer(64);
	o.kickThrough(memory, IRQ_WORD);
	return { owner: o, control: new Int32Array(buffer), irq: new Int32Array(memory, IRQ_WORD, 1), posted };
}

test("the kick bit is set only while the kernel runs, and kept with other bits", () => {
	const { owner: o, control, irq, posted } = owner();
	irq[0] = 1 << 24;
	o.resize(80, 24);
	assert.equal(irq[0], (1 << 24) | IPI_KICK);
	assert.deepEqual(posted, []);
	irq[0] = 0;
	Atomics.store(control, IDLE, 1); // waiting idle: a "kick" message instead
	o.resize(81, 24);
	assert.equal(irq[0], 0);
	assert.deepEqual(posted, [{ t: "kick" }]);
});

test("no kick bit after close(), and a late irq-share is ignored", () => {
	const { owner: o, irq } = owner();
	o.close();
	o.resize(80, 24);
	assert.equal(irq[0], 0);
	// Too short for a view at IRQ_WORD: taken, it would throw.
	assert.doesNotThrow(() => o.kickThrough(new SharedArrayBuffer(4), IRQ_WORD));
});
