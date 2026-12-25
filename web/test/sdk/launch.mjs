// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A browser with a fresh profile and evaluate(), for the tests of WASI
// programs: Chromium as in ../lib.mjs, or with KW_BROWSER=firefox or webkit
// Playwright's build of that (KW_PLAYWRIGHT: the path of a playwright-core
// package, which this repository does not have; PLAYWRIGHT_BROWSERS_PATH as
// Playwright's own).
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openPage, startServer } from "../lib.mjs";

export const engine = process.env.KW_BROWSER ?? "chromium";

/** evaluate(expression), goto(url), addInitScript(js), version and close(). */
export async function openBrowser(name) {
	if (engine === "chromium") {
		const page = await openPage(name, { full: true });
		const version = await page.evaluate("navigator.userAgent.match(/Chrome\\/([\\d.]+)/)[1]");
		return {
			version, evaluate: page.evaluate, exceptions: page.exceptions, close: () => page.close(),
			goto: (url) => page.send("Page.navigate", { url }), addInitScript: (source) => page.send("Page.addScriptToEvaluateOnNewDocument", { source }),
		};
	}
	if (!process.env.KW_PLAYWRIGHT) throw new Error("KW_BROWSER needs KW_PLAYWRIGHT=path/to/node_modules/playwright-core");
	const { default: playwright } = await import(pathToFileURL(path.join(process.env.KW_PLAYWRIGHT, "index.js")).href);
	const browser = await playwright[engine].launch();
	const page = await browser.newPage(), exceptions = [];
	page.on("pageerror", (e) => exceptions.push(e.stack ?? String(e)));
	return {
		version: browser.version(), exceptions, close: () => browser.close(), evaluate: (js) => page.evaluate(js),
		goto: (url) => page.goto(url, { waitUntil: "commit" }), addInitScript: (source) => page.addInitScript(source),
	};
}

/** A page of the dev server with page.ts in it. KW_HOST: the address to load it from (a LAN address: not a secure context, so not cross-origin isolated). */
export async function launch() {
	const port = 26000 + Math.floor(Math.random() * 3000);
	const server = await startServer({ port, dev: true, env: { KW_LOCAL: "1" }, host: "0.0.0.0" });
	process.on("exit", () => void server.kill());
	const page = await openBrowser(`programs-${port}`);
	process.on("exit", () => void page.close());
	await page.goto(`http://${process.env.KW_HOST ?? "127.0.0.1"}:${port}/llms.txt`);
	for (let i = 0; ; i++) {
		if (await page.evaluate("location.pathname === '/llms.txt' && document.readyState === 'complete'").catch(() => false)) break;
		if (i > 100) throw new Error("the page did not load");
		await new Promise((r) => setTimeout(r, 100));
	}
	await page.evaluate("import('/test/sdk/page.ts').then(() => true)");
	console.log(`     ${engine} ${page.version}, cross-origin isolated: ${await page.evaluate("crossOriginIsolated")}`);
	return page;
}
