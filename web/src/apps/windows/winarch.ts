// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// One Windows program (test/wine/apps/sanity/gdi.c, a GDI window) as arm64,
// x86-64 and i386 code at once: the first runs as it is, the others through
// FEX's DLLs in the same Wine (../wine.ts, .agents/wine.md).
import type { TerminalApp } from "../types.ts";
import { WINE_DOWNLOADS, WINE_FILES, WINE_PACKAGES, WINE_TREE } from "../wine.ts";

export default {
	id: "winarch",
	title: "arm64, x64, x86",
	desc: "One Windows program built for arm64, x86-64 and 32-bit x86, all three running in Wine at once",
	// Three windows (crafted).
	icon: { svg: '<path opacity=".5" d="M3 3h11v2H5v7H3Z"/><path opacity=".75" d="M6 6.5h11v2H8v7H6Z"/><path fill-rule="evenodd" d="M9 10h12v11H9Zm1.5 3v6.5h9V13Z"/>' },
	colors: ["#0284c7", "#134e4a"],
	needs: { net: true, wayland: true, wine: true },
	packages: { debian: WINE_PACKAGES },
	waylandIds: ["winarch-arm64.exe", "winarch-x64.exe", "winarch-x86.exe"],
	files: {
		...WINE_FILES,
		README: "One small Windows program (a GDI window that counts keys and clicks), compiled for\n" +
			"arm64, x86-64 and 32-bit x86, all running at once in one Wine: the arm64 one is\n" +
			"this machine's own code, the others go through FEX. First each says hello.\n" +
			"Click a window and type; close all three to end.\n",
	},
	downloads: WINE_DOWNLOADS,
	tree: WINE_TREE,
	commands: [
		"cat README",
		"for a in arm64 x64 x86; do ./wine.sh -a $a/hello hello-$a; done",
		"for a in arm64 x64 x86; do ./wine.sh -a $a/gdi winarch-$a & done; wait",
	],
} satisfies TerminalApp;
