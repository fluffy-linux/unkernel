// SPDX-License-Identifier: MIT
// Copyright 2026 the unkernel contributors
// Browser scenarios for the terminal integration, run by headless.mjs.
import assert from "node:assert/strict";
import { PROMPT } from "./lib.mjs";

function shell(page, n, command) {
	return page.evaluate(`KW.windows.send(${n}, ${JSON.stringify(command + "\r")})`);
}

async function key(page, key, code, modifiers = 0) {
	for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key, code, modifiers });
}

// Read from the pty as a script so the shell's interactive line editor cannot consume test input.
async function openShell(page) {
	await page.evaluate(`KW.windows.open({ file: "/bin/sh", args: ["-c", "echo tty-ready; exec sh /dev/stdin"] })`);
	await page.waitFor("/^tty-ready$/m.test(KW.windows.text(1))", "second shell ready");
}

export function terminalScenarios(base) {
	const url = base + "?distro=alpine&data=0&wisp=0&gl=0&mem=256";
	async function boot(page) {
		await page.emulate({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
		await page.goto(url);
		await page.waitScreen(PROMPT, "Alpine shell");
	}

	return {
		async "term-find"(page) {
			await boot(page);
			await shell(page, 0, "printf 'old-%s\\n' needle needle; seq 200");
			await page.waitScreen(/^200$/m, "both matches in scrollback");
			await page.waitFor("!document.querySelector('#term .term-grid').textContent.includes('old-needle')", "matches outside the painted rows");
			await page.click("#term");
			await key(page, "F", "KeyF", 2 | 8); // Ctrl-Shift-F
			await page.waitFor("document.activeElement?.matches('.term-find input')", "find field focused");
			await page.typeText("old-needle");
			const count = "document.querySelector('.term-find-count')?.textContent";
			const first = await page.waitFor(`/^[12]\\/2$/.test(${count}) && ${count}`, "two matches");
			await key(page, "Enter", "Enter");
			await page.waitFor(`${count} === '${first === "1/2" ? "2/2" : "1/2"}'`, "next match");
			await key(page, "Enter", "Enter", 8); // Shift-Enter
			await page.waitFor(`${count} === '${first}'`, "previous match");
			await key(page, "Escape", "Escape");
			await page.waitFor("document.querySelector('#term').contains(document.activeElement)", "Escape returns focus to the terminal");
			await key(page, "F", "KeyF", 2 | 8);
			await page.waitFor("document.activeElement?.matches('.term-find input')", "find opened again");
			await openShell(page);
			assert.equal(await page.evaluate("document.querySelector('.term-find') === null"), true, "find closed on tab switch");
		},

		async "term-resize"(page) {
			await boot(page);
			const win = "#win-terminal-1", width = `document.querySelector('${win}').offsetWidth`;
			const before = await page.evaluate(`({ width: ${width}, cols: term.cols, rows: term.rows })`);
			const [x, y] = await page.center(win + " .wm-edge-se");
			const mouse = (type, x, y, buttons) => page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", buttons, clickCount: 1 });
			await mouse("mousePressed", x, y, 1);
			await mouse("mouseMoved", x - 96, y - 61, 1);
			await page.waitFor(`${width} <= ${before.width - 80}`, "window edge moved");
			await page.evaluate("new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)))");
			assert.deepEqual(await page.evaluate("[term.cols, term.rows]"), [before.cols, before.rows], "grid held until release");
			await mouse("mouseReleased", x - 96, y - 61, 0);
			await page.waitFor(`term.cols < ${before.cols} && term.rows < ${before.rows}`, "both grid dimensions fit after release");
			const row = "parseFloat(getComputedStyle(term.element).getPropertyValue('--term-row-height'))";
			// style.css rounds the height only under (pointer: fine), which Chromium's headless shell does not match.
			if (await page.evaluate("matchMedia('(pointer: fine)').matches"))
				assert.equal(await page.evaluate(`term.element.clientHeight === term.rows * ${row}`), true, "viewport fits whole rows");
			else console.log("  (no fine pointer: the whole-rows height is not checked)");
			const { out } = await page.run("stty size");
			assert.equal(out, await page.evaluate("term.rows + ' ' + term.cols"), "guest tty fits the grid");
		},

		async "term-resume"(page) {
			await boot(page);
			await openShell(page);
			// Put the saved query beyond kwtty's first 16 KiB DATA frame.
			await shell(page, 1, "printf '%18000s\\n' x");
			for (const n of [0, 1]) {
				// The stock core answers CSI 5 n with four bytes, CSI 0 n. After the first
				// reply the next byte read must be the one we type after restoring.
				await shell(page, n, `kept=tty${n}; modes=$(stty -g); stty -echo -icanon min 1 time 0; ` +
					String.raw`query() { printf '\033[5n'; [ "$(dd bs=1 count=4 2>/dev/null)" = "$(printf '\033[0n')" ]; }; ` +
					'query && echo saved-$kept; if [ "$(dd bs=1 count=1 2>/dev/null)" = x ] && query; ' +
					'then echo fresh-$kept; else echo unexpected-$kept; fi; stty "$modes"');
				await page.waitFor(`/^saved-tty${n}$/m.test(KW.windows.text(${n}))`, "guest received the first live reply");
			}
			await page.evaluate("KW.suspend()");
			await page.goto(url);
			await page.waitFor("KW.windows.list().some(t => t.n === 1 && t.state === 'open')", "second shell reattached");
			for (const n of [0, 1]) {
				await page.waitFor(`/^saved-tty${n}$/m.test(KW.windows.text(${n}))`, "saved screen restored");
				await page.evaluate(`KW.windows.send(${n}, 'x')`);
				const result = await page.waitFor(`/^(fresh|unexpected)-tty${n}$/m.exec(KW.windows.text(${n}))?.[1]`, "original shell read input after resume");
				assert.equal(result, "fresh", "guest received only typed input and a fresh query reply");
			}
		},
	};
}
