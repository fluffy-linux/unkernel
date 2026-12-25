// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Runs a test of WASI programs written for Node (test/wasm-programs.ts,
// test/wasi-binfmt.ts, ...) with the kernel in a browser:
//
//   node --import ./web/test/sdk/run.mjs test/wasm-programs.ts [--worker]
//
// with the test's own options and environment, and launch.mjs's.
import { registerHooks } from "node:module";

process.env.UNKERNEL_TEST_BROWSER = process.env.KW_BROWSER ?? "chromium";
registerHooks({
	resolve(specifier, context, next) {
		if (/(^|\/)js\/node\.ts$/.test(specifier)) return { url: new URL("./node.mjs", import.meta.url).href, shortCircuit: true };
		return next(specifier, context);
	},
});
