// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// /prog-probe.html: runs the probes (prog-probe-run.ts) at once and shows a
// report; `progProbe` on the page is the same as data (web/test/programs.mjs).
import { type Probe, probeInWorker, runProbes } from "./prog-probe-run.ts";

const report = document.getElementById("report")!;
const lines = [navigator.userAgent, `secure context: ${isSecureContext}; cross-origin isolated: ${crossOriginIsolated}`];
const show = () => (report.textContent = lines.join("\n"));
const results: Record<string, Probe[] | string> = {};
for (const [where, run] of [["the page's thread", runProbes], ["a worker", () => probeInWorker(1)], ["a worker's worker", () => probeInWorker(2)]] as const) {
	lines.push("", `${where}: running...`);
	show();
	const got = await run().catch((e: Error) => String(e.message));
	results[where] = got;
	lines.pop();
	if (typeof got === "string") lines.push(`${where}: FAILED: ${got}`);
	else lines.push(`${where}: ${got.every((p) => p.ok !== false || !p.needed) ? "can run programs on their task's stack" : "CANNOT run them"}`,
		...got.map((p) => `  ${p.ok === null ? "skip" : p.ok ? "ok  " : "FAIL"} ${p.name}${p.needed ? "" : " (not needed)"}${p.detail ? `: ${p.detail}` : ""}`));
	show();
}
(globalThis as { progProbe?: unknown }).progProbe = results;
