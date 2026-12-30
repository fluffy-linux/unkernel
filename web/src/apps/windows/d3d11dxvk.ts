// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Direct3D 11 cube on DXVK (Wine): the program of d3d11cube.ts with DXVK 1.10.3's
// d3d11.dll and dxgi.dll beside it, Direct3D 11 as Vulkan on kwvk (../wine.ts,
// .agents/wine.md).
import type { TerminalApp } from "../types.ts";
import { WINE_CUBE_README, WINE_DOWNLOADS, WINE_FILES, WINE_VK_PACKAGES, WINE_TREE } from "../wine.ts";

export default {
	id: "d3d11dxvk",
	title: "Direct3D 11 (DXVK)",
	desc: "An x86-64 Windows program drawing with Direct3D 11 in Wine, through DXVK on this browser's WebGPU (guest Vulkan)",
	// A cube and the version (crafted).
	icon: { svg: '<path opacity=".6" transform="translate(-1.5 -1.5) scale(.88)" fill-rule="evenodd" d="M12 2.5 20.5 7v10L12 21.5 3.5 17V7Zm0 2.3L6.2 7.9 12 11l5.8-3.1Zm-6.5 4.8v6.2l5.5 3V12.6Zm13 0-5.5 3v6.2l5.5-3Z"/><text x="23" y="22.5" font-size="11" font-weight="800" text-anchor="end" font-family="sans-serif">11</text>' },
	colors: ["#ac162c", "#4c1d95"],
	needs: { net: true, wayland: true, wine: true, vk: true },
	packages: { debian: WINE_VK_PACKAGES },
	waylandIds: ["d3d11dxvk.exe"],
	files: {
		...WINE_FILES,
		README: "An x86-64 Windows program drawing with Direct3D 11: FEX turns its code into arm64,\n" +
			"DXVK its Direct3D into Vulkan, and the guest's Vulkan is this browser's WebGPU\n" +
			"(guest Vulkan, Options). The first frames wait for its shaders.\n" + WINE_CUBE_README,
	},
	downloads: WINE_DOWNLOADS,
	tree: WINE_TREE,
	commands: ["cat README", "DXVK=1 ./wine.sh -a x64/cube11 d3d11dxvk"],
} satisfies TerminalApp;
