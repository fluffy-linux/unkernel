// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The engines' words for what ends a WASI program, for the tests that run in
// Node (V8) and in browsers (web/test/sdk/run.mjs): V8's, SpiderMonkey's,
// JavaScriptCore's.

/** The browser the kernel runs in; undefined: Node. */
export const browser = process.env.UNKERNEL_TEST_BROWSER;
/** Is that V8? */
export const v8 = !browser || browser === "chromium";

const engine = v8 ? 0 : browser === "firefox" ? 1 : 2;
export const TRAP = {
	unreachable: ["wasm trap: unreachable", "wasm trap: unreachable executed", "wasm trap: Unreachable code should not be executed"][engine]!,
	bounds: ["wasm trap: memory access out of bounds", "wasm trap: index out of bounds", "wasm trap: Out of bounds memory access"][engine]!,
	division: ["wasm trap: divide by zero", "wasm trap: integer divide by zero", "wasm trap: Division by zero"][engine]!,
	stack: ["Maximum call stack size exceeded", "too much recursion", "Maximum call stack size exceeded."][engine]!,
};
