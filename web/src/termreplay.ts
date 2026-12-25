// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
import type { WTerm } from "@wterm/dom";

// wterm drains the core's effects synchronously in write(), even for hidden
// tabs. Restore the screen and its modes without sending replies or repeating
// host actions. The next live write must reach the same handlers as before.
const effects = ["onData", "onBinary", "onResize", "onTitle", "onBell", "onClipboardWrite", "onWorkingDirectory", "onShellIntegration"] as const;
type ReplayTerminal = Pick<WTerm, "write" | typeof effects[number]>;

export function writeHistory(term: ReplayTerminal, data: string | Uint8Array): void {
	const handlers = Object.fromEntries(effects.map((key) => [key, term[key]]));
	try {
		for (const key of effects) term[key] = null;
		term.write(data);
	} finally {
		Object.assign(term, handlers);
	}
}

/** Write one output chunk from kwtty. History can span chunks or end inside one. */
export function writePtyOutput(term: ReplayTerminal, data: Uint8Array, history: number): number {
	const n = Math.min(history, data.length);
	if (n) {
		writeHistory(term, data.subarray(0, n));
		data = data.subarray(n);
	}
	if (data.length) term.write(data);
	return history - n;
}
