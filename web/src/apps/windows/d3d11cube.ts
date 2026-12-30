// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Direct3D 11 cube (Wine): test/wine/apps/d3d/cube11.cpp, x86-64, through FEX;
// Wine's wined3d turns Direct3D 11 into guest GL, at feature level 10_0 (../wine.ts,
// .agents/wine.md).
import type { TerminalApp } from "../types.ts";
import { WINE_CUBE_README, WINE_DOWNLOADS, WINE_FILES, WINE_PACKAGES, WINE_TREE } from "../wine.ts";

export default {
	id: "d3d11cube",
	title: "Direct3D 11",
	desc: "An x86-64 Windows program drawing with Direct3D 11 in Wine, on this browser's WebGL2 (guest GL)",
	// A cube and the version (crafted).
	icon: { svg: '<path opacity=".6" transform="translate(-1.5 -1.5) scale(.88)" fill-rule="evenodd" d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7Zm0 2.3L6.2 7.9 12 11l5.8-3.1Zm-6.5 4.8v6.2l5.5 3V12.6Zm13 0-5.5 3v6.2l5.5-3Z"/><text x="23" y="22.5" font-size="11" font-weight="800" text-anchor="end" font-family="sans-serif">11</text>' },
	colors: ["#0284c7", "#4c1d95"],
	needs: { net: true, wayland: true, wine: true },
	packages: { debian: WINE_PACKAGES },
	waylandIds: ["d3d11cube.exe"],
	files: {
		...WINE_FILES,
		README: "An x86-64 Windows program drawing with Direct3D 11 (feature level 10_0): FEX turns\n" +
			"its code into arm64, Wine's wined3d its Direct3D into OpenGL, and the guest's\n" +
			"OpenGL is this browser's WebGL2 (guest GL, Options).\n" + WINE_CUBE_README,
	},
	downloads: WINE_DOWNLOADS,
	tree: WINE_TREE,
	commands: ["cat README", "./wine.sh -a x64/cube11 d3d11cube"],
} satisfies TerminalApp;
