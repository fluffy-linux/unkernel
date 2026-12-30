// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Dear ImGui's Direct3D 11 example (Wine): x86-64, its HLSL compiled at the
// start by Wine's d3dcompiler_47 (../wine.ts, .agents/wine.md).
import type { TerminalApp } from "../types.ts";
import { WINE_DOWNLOADS, WINE_FILES, WINE_VK_PACKAGES } from "../wine.ts";

export default {
	id: "imguidx11",
	title: "Dear ImGui",
	desc: "Dear ImGui's Direct3D 11 demo, an x86-64 Windows program in Wine: windows, sliders and text to click",
	// A panel with sliders (crafted).
	icon: { svg: '<path fill-rule="evenodd" d="M3 3.5h18v17H3Zm2 4.5v10.5h14V8Z"/><path d="M7 10h6v2H7Zm0 4h10v2H7Z"/>' },
	colors: ["#0284c7", "#581c87"],
	needs: { net: true, wayland: true, wine: true },
	packages: { debian: WINE_VK_PACKAGES },
	waylandIds: ["imguidx11.exe"],
	files: {
		...WINE_FILES,
		README: "Dear ImGui's demo (https://github.com/ocornut/imgui, MIT), its Direct3D 11 example\n" +
			"built for x86-64 Windows: FEX turns its code into arm64, Wine's wined3d its\n" +
			"Direct3D into the guest's OpenGL, this browser's WebGL2 (guest GL, Options).\n" +
			"Other builds in the Wine image:\n" +
			"  ./wine.sh -a x86/imgui-dx9 imgui32       32-bit, Direct3D 9\n" +
			"  ./wine.sh -a x64/imgui-dx12 imgui12      Direct3D 12, on guest Vulkan\n" +
			"  ./wine.sh -a arm64/imgui-dx11 imguiarm   arm64 code\n",
	},
	downloads: WINE_DOWNLOADS,
	commands: ["cat README", "./wine.sh -a x64/imgui-dx11 imguidx11"],
} satisfies TerminalApp;
