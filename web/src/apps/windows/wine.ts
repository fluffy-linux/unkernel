// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Wine: a shell with Wine ready and Notepad open, for trying Windows programs
// (../wine.ts, .agents/wine.md).
import { winePrograms } from "../../sdk.ts";
import type { TerminalApp } from "../types.ts";
import { WINE_FILES, WINE_PACKAGES, WINE_TREE } from "../wine.ts";

export default {
	id: "wine",
	title: "Wine",
	desc: "Windows programs in windows on the page: a shell with Wine (arm64, x86-64 and 32-bit x86 through FEX), Notepad open",
	// A wine glass (crafted).
	icon: { svg: '<path d="M7 2.5h10c.9 5.8-.7 9.6-4 10.4v6.6h3.2a1 1 0 0 1 0 2H7.8a1 1 0 0 1 0-2H11v-6.6C7.7 12.1 6.1 8.3 7 2.5Zm1.7 2c-.05.9-.05 1.7.05 2.5h6.5c.1-.8.1-1.6.05-2.5Z" fill-rule="evenodd"/>' },
	colors: ["#9f1239", "#4c0519"],
	terminal: "window",
	needs: { net: true, wayland: true, wine: true },
	packages: { debian: WINE_PACKAGES },
	waylandIds: ["notepad.exe", "winecfg.exe", "winemine.exe", "regedit.exe", "explorer.exe", "taskmgr.exe"],
	files: {
		...WINE_FILES,
		README: `Windows programs in unkernel: Wine (GE-Proton for arm64, cut down) shows them as
windows on this page. arm64 programs run as they are; x86-64 and 32-bit x86 ones
through FEX. Drive C: is ~/.kw-wine/proton-arm64/drive_c, Z: is this system.

In this shell:
  wine winecfg                     Wine's settings
  wine winemine                    Minesweeper
  wine cmd                         the Windows command prompt (exit leaves it)
  wine regedit; wine explorer; wine taskmgr
  wine ~/Downloads/program.exe     a program dropped on the page
${winePrograms ? "  wine /opt/wine/apps/x86/gdi.exe  one of the test programs there (arm64, x64, x86)\n" : ""}  wineserver -k                    stop everything
Direct3D 8 to 11 is Wine's wined3d on guest GL, Direct3D 12 its vkd3d on guest
Vulkan (Options); DXVK=1 ./wine.sh program.exe takes DXVK on guest Vulkan. No
sound, browser engine (Gecko), .NET (Mono) or 16-bit programs here.
`,
	},
	tree: WINE_TREE,
	commands: ["cat README", "./wine.sh -s notepad"],
} satisfies TerminalApp;
