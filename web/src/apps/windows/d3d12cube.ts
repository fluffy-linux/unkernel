// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Direct3D 12 cube (Wine): test/wine/apps/d3d/cube12.cpp, x86-64, through FEX;
// Wine's own vkd3d turns Direct3D 12 into Vulkan, on kwvk (../wine.ts,
// .agents/wine.md). vkd3d makes two pipelines at start-up that WebGPU cannot run
// (1D-array storage images) and the cube never uses.
import type { TerminalApp } from "../types.ts";
import { WINE_CUBE_README, WINE_DOWNLOADS, WINE_FILES, WINE_VK_PACKAGES, WINE_TREE } from "../wine.ts";

export default {
	id: "d3d12cube",
	title: "Direct3D 12",
	desc: "An x86-64 Windows program drawing with Direct3D 12 in Wine, on this browser's WebGPU (guest Vulkan)",
	// A cube and the version (crafted).
	icon: { svg: '<path opacity=".6" transform="translate(-1.5 -1.5) scale(.88)" fill-rule="evenodd" d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7Zm0 2.3L6.2 7.9 12 11l5.8-3.1Zm-6.5 4.8v6.2l5.5 3V12.6Zm13 0-5.5 3v6.2l5.5-3Z"/><text x="23" y="22.5" font-size="11" font-weight="800" text-anchor="end" font-family="sans-serif">12</text>' },
	colors: ["#ac162c", "#134e4a"],
	needs: { net: true, wayland: true, wine: true, vk: true },
	packages: { debian: WINE_VK_PACKAGES },
	waylandIds: ["d3d12cube.exe"],
	files: {
		...WINE_FILES,
		README: "An x86-64 Windows program drawing with Direct3D 12: FEX turns its code into arm64,\n" +
			"Wine's vkd3d its Direct3D into Vulkan, and the guest's Vulkan is this browser's\n" +
			"WebGPU (guest Vulkan, Options). At the start kwvk names two pipelines that\n" +
			"\"cannot run on WebGPU\"; the cube never uses them.\n" + WINE_CUBE_README,
	},
	downloads: WINE_DOWNLOADS,
	tree: WINE_TREE,
	commands: ["cat README", "./wine.sh -a x64/cube12 d3d12cube"],
} satisfies TerminalApp;
