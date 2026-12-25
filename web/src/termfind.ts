// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Find in a terminal's history and screen (keys.ts find: ⌘F on Apple
// devices, Ctrl-Shift-F, or the prefix's f): a bar at the top right of its
// Terminal window (.term-find, in the window's .term-stack, outside the
// wterm), bound to the terminal that was current when it opened. wterm
// searches its core, not the DOM (it draws only the rows in view, so the
// browser's own find misses the rest): literal text, case-insensitive. Typing
// searches, Enter and ⇧Enter go to the next and the previous match, Esc
// closes the bar and gives the terminal back the focus. Switching terminals
// closes it. focus.ts counts the bar as the page's, not the guest's.
import type { SearchState, WTerm } from "@wterm/dom";
import { currentTerminal, termTabs$ } from "./termtabs.ts";

interface Bar { el: HTMLElement; input: HTMLInputElement; term: WTerm; unsubscribe: () => void }
let bar: Bar | null = null;

/** Open the bar for terminal n (its wterm), or select its query if it is open already. */
export function openFind(n: number, term: WTerm): void {
	if (bar?.term === term) { focusField(bar.input); return; }
	closeFind(false);
	const box = term.element.parentElement;
	if (!box) return;
	const el = document.createElement("div");
	el.className = "term-find";
	el.setAttribute("role", "search");
	el.innerHTML = `<input type="text" aria-label="Find in the terminal" placeholder="Find" spellcheck="false" autocomplete="off" enterkeyhint="search">`
		+ `<span class="term-find-count" aria-live="polite"></span>`
		+ `<button type="button" data-dir="-1" title="Previous match (⇧Enter)" aria-label="Previous match">↑</button>`
		+ `<button type="button" data-dir="1" title="Next match (Enter)" aria-label="Next match">↓</button>`
		+ `<button type="button" data-close title="Close (Esc)" aria-label="Close">×</button>`;
	const input = el.querySelector("input")!, count = el.querySelector<HTMLElement>(".term-find-count")!;
	input.maxLength = 1024; // wterm's limit, in the same UTF-16 units (a longer query throws)
	const show = (s: SearchState) => {
		count.textContent = !s.query ? "" : s.count ? `${s.activeIndex + 1}/${s.count}${s.limited ? "+" : ""}` : s.searching ? "…" : "none";
	};
	const step = (dir: number) => { if (dir < 0) term.findPrevious(); else term.findNext(); };
	input.addEventListener("input", () => { if (input.value) term.search(input.value); else term.clearSearch(); });
	input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } });
	// Esc from the field or a button.
	el.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(true); } });
	// The buttons never take the focus: it stays in the field.
	el.addEventListener("mousedown", (e) => { if (e.target !== input) e.preventDefault(); });
	el.addEventListener("click", (e) => {
		const b = (e.target as Element).closest("button");
		if (!b) return;
		if (b.hasAttribute("data-close")) closeFind(true);
		else step(Number(b.dataset.dir));
	});
	term.onSearchChange = show;
	const unsubscribe = termTabs$.subscribe(() => { if (bar?.el === el && currentTerminal() !== n) closeFind(false); });
	bar = { el, input, term, unsubscribe };
	box.appendChild(el);
	const s = term.getSearchState();
	if (s.query) { input.value = s.query; show(s); }
	focusField(input);
}

/** Focus and select the bar's field; again in the next frame if its window, being raised or restored, was still inert. */
function focusField(input: HTMLInputElement): void {
	input.focus();
	input.select();
	if (document.activeElement !== input) requestAnimationFrame(() => { if (bar?.input === input) { input.focus(); input.select(); } });
}

/** Close the bar, clearing its matches; focus: give its terminal the focus. */
function closeFind(focus: boolean): void {
	if (!bar) return;
	const { el, term, unsubscribe } = bar;
	bar = null;
	unsubscribe();
	term.onSearchChange = null;
	term.clearSearch();
	el.remove();
	if (focus) term.focus();
}
