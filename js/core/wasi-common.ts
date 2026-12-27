// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What both ways to run a guest's WASI program share: its calls served by
// kwwasi (wasi-program.ts, wasi-exec.ts) or by the kernel (prog-worker.ts,
// prog.ts, prog-shim.build.mjs). No state, no imports.

/** @internal The import modules a program may use: WASI preview 1, and preview 0 (adapted). */
export const WASI_MODULES = ["wasi_snapshot_preview1", "wasi_unstable"];
/** @internal A program's imported memory. */
export const WASI_MEMORY = { module: "env", name: "memory" } as const;

// Linux errno (asm-generic, which arm64 uses) -> WASI errno. One with no
// WASI counterpart (ENOTBLK, ENODATA, EREMOTEIO, ...) is EIO.
const LINUX_TO_WASI: Record<number, number> = {
	1: 63, 2: 44, 3: 71, 4: 27, 5: 29, 6: 60, 7: 1, 8: 45, 9: 8, 10: 12, 11: 6, 12: 48, 13: 2, 14: 21,
	16: 10, 17: 20, 18: 75, 19: 43, 20: 54, 21: 31, 22: 28, 23: 41, 24: 33, 25: 59, 26: 74, 27: 22,
	28: 51, 29: 70, 30: 69, 31: 34, 32: 64, 33: 18, 34: 68, 35: 16, 36: 37, 37: 46, 38: 52, 39: 55,
	40: 32, 42: 49, 43: 24, 61: 29, 67: 47, 71: 65, 72: 36, 74: 9, 75: 61, 84: 25, 88: 57, 89: 17,
	90: 35, 91: 67, 92: 50, 93: 66, 94: 58, 95: 58, 97: 5, 98: 3, 99: 4, 100: 38, 101: 40, 102: 39,
	103: 13, 104: 15, 105: 42, 106: 30, 107: 53, 110: 73, 111: 14, 112: 23, 113: 23, 114: 7, 115: 26,
	116: 72, 122: 19, 125: 11, 130: 62, 131: 56,
};
/**
 * @internal What ended a program that did not exit, for its stderr: the
 * engine's words, without JavaScriptCore's "(evaluating '…')", which is a
 * line of this SDK's.
 */
export const endedBy = (e: unknown): string =>
	(e instanceof WebAssembly.RuntimeError ? "wasm trap: " : "") + `${(e as Error)?.message ?? e}`.replace(/ \(evaluating '[^]*'\)$/, "");
/** @internal A Linux errno as WASI's. */
export const wasiErrno = (linux: number): number => LINUX_TO_WASI[linux] ?? 29;

/**
 * @internal This thread's CPU time (us), where the engine tells it: Node's
 * process.threadCpuUsage() (getrusage(RUSAGE_THREAD), so in a worker its
 * own thread's). Browsers have none.
 */
export const threadCpuUs: (() => number) | undefined = (() => {
	const p = (globalThis as { process?: { threadCpuUsage?: () => { user: number; system: number } } }).process;
	const f = p?.threadCpuUsage;
	if (typeof f !== "function") return undefined;
	try {
		f.call(p);
	} catch {
		return undefined;
	}
	return () => {
		const u = f.call(p);
		return u.user + u.system;
	};
})();
