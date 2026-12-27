// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Can this engine run programs on their task's stack (prog.ts)? That needs
// more than the kernel does: JSPI that suspends a stack with the frames of
// several instances on it, several memories in one module, exceptions that
// come out of a suspended import, and room on the engine's stack for the shim's
// reserve. So one program, made preemptible as every other, runs here as in the
// kernel, with prog.ts's own ProgRunner and the real shim, on a stand-in for the
// kernel whose system call sleeps for a turn of the event loop. It takes a few
// milliseconds.

import { compileProgram, ProgRunner } from "./prog.ts";
import { yieldToEventLoop } from "./wasi.ts";

const wasm = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));

// (module
//   (type $enter (func (param i32 i32) (result i32)))
//   (import "host" "wait" (func $wait (param i64) (result i64)))
//   (table (export "__indirect_function_table") 2 funcref)
//   (func (export "kw_prog_syscall") (param i64 i64 i64 i64 i64 i64 i64) (result i64) (call $wait (local.get 0)))
//   (func (export "kw_prog_poll"))
//   (func (export "run") (param i32) (result i32) (call_indirect (type $enter) (local.get 0) (i32.const 0) (i32.const 1))))
const KERNEL = "AGFzbQEAAAABHwVgAX4BfmAHfn5+fn5+fgF+YAAAYAF/AX9gAn9/AX8CDQEEaG9zdAR3YWl0AAADBAMBAgMEBAFwAAIHRAQZX19pbmRpcmVjdF9mdW5jdGlvbl90YWJsZQEAD2t3X3By" +
	"b2dfc3lzY2FsbAABDGt3X3Byb2dfcG9sbAACA3J1bgADChcDBgAgABAACwIACwsAIABBAEEBEQQACw==";
// (module
//   (import "wasi_snapshot_preview1" "fd_write" (func $w (param i32 i32 i32 i32) (result i32)))
//   (memory (export "memory") 1)
//   (data (i32.const 0) "\10\00\00\00\05\00\00\00")
//   (data (i32.const 16) "hello")
//   (func (export "_start") (drop (call $w (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))
const PROGRAM = "AGFzbQEAAAABDAJgBH9/f38Bf2AAAAIjARZ3YXNpX3NuYXBzaG90X3ByZXZpZXcxCGZkX3dyaXRlAAADAgEBBQMBAAEHEwIGbWVtb3J5AgAGX3N0YXJ0AAEMAQIKDwENAEEBQQBBAUEIEAAa" +
	"CwsYAgBBAAsIEAAAAAUAAAAAQRALBWhlbGxv";

const NR_WRITE = 64n, WINDOW = 128 << 10;

const fit = new Map<boolean, Promise<string | undefined>>();
/** checkPrograms(), once in this thread for each `shared` if all is well: that does not change. */
export function checkProgramsOnce(shared: boolean): Promise<string | undefined> {
	let check = fit.get(shared);
	if (!check) {
		fit.set(shared, (check = checkPrograms(shared)));
		void check.then((why) => why && fit.delete(shared));
	}
	return check;
}

/**
 * Runs that program, on a memory like the kernel's (`shared`: the SMP
 * kernel's). Resolves with why it cannot run, or undefined.
 */
export async function checkPrograms(shared = false, timeoutMs = 5000): Promise<string | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		if (typeof WebAssembly.Suspending !== "function" || typeof WebAssembly.promising !== "function") return "no JSPI";
		const program = await compileProgram(wasm(PROGRAM));
		const memory = new WebAssembly.Memory({ initial: 4, maximum: 4, shared });
		const said = () => new TextDecoder("latin1").decode(new Uint8Array(memory.buffer).slice(0, WINDOW)).includes("hello");
		const run = async (dies: boolean): Promise<unknown> => {
			const calls: bigint[] = [];
			let why = "";
			const kernel = new WebAssembly.Instance(new WebAssembly.Module(wasm(KERNEL)), {
				host: {
					wait: new WebAssembly.Suspending(async (nr: bigint) => {
						calls.push(nr);
						await yieldToEventLoop();
						if (dies) throw new Error("dropped");
						return nr === NR_WRITE ? 5n : 0n;
					}),
				},
			} as unknown as WebAssembly.Imports).exports;
			const runner = new ProgRunner({ memory: () => memory, log: (m) => (why = m) });
			runner.attach(kernel);
			runner.give(0, { module: program, memory: undefined });
			// Program 0; its arguments: none (struct kwprog_args); the window at 0.
			const attach = runner.imports().wasm_prog_attach as (id: number, slot: number, pa: bigint, va: bigint, len: number, task: bigint) => number;
			const index = attach(0, 1, 0n, 0n, WINDOW, 1n);
			if (index < 0) throw new Error(why.replace(/^\[prog\] /, "") || `error ${index}`);
			const result = await WebAssembly.promising(kernel.run as (index: number) => number)(index);
			if (!calls.includes(NR_WRITE)) throw new Error("its system call did not arrive");
			return result;
		};
		const check = async (): Promise<string | undefined> => {
			// Two at a time, whose stacks take turns.
			const results = await Promise.all([run(false), run(false)]);
			if (results.some((r) => r !== 0) || !said()) return `the program went wrong (${results.join(", ")})`;
			// A stack is ended by an exception from the import it sleeps in, which must come out as the shim's trap.
			const end = await run(true).then(() => undefined, (e: unknown) => e);
			return end instanceof WebAssembly.RuntimeError ? undefined : `an ended stack gave ${end === undefined ? "a result" : String(end)}`;
		};
		return await Promise.race([check(), new Promise<string>((r) => (timer = setTimeout(() => r(`no answer within ${timeoutMs / 1000} s`), timeoutMs)))]);
	} catch (e) {
		return (e as Error)?.message || String(e);
	} finally {
		clearTimeout(timer);
	}
}
