// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Chocolate Doom for Windows (Wine): the project's x86-64 release with
// Freedoom Phase 1, both as their GitHub releases have them, through the
// release mirror (GitHub's own have no CORS): 9.8 and 24 MB. SDL2 draws it
// with Direct3D 9, Wine's wined3d on guest GL (../wine.ts, .agents/wine.md):
// its Direct3D 11 renderer crashes in wined3d.dll (2026-12-30). No sound.
import type { TerminalApp } from "../types.ts";
import { WINE_DOWNLOADS, WINE_FILES, WINE_PACKAGES } from "../wine.ts";

const MIRROR = "https://mirror.unkernel.dev/github";

export default {
	id: "windoom",
	title: "Doom for Windows",
	desc: "Chocolate Doom's x86-64 Windows build with Freedoom, in Wine, drawn with Direct3D 9",
	// A skull in a window (crafted).
	icon: { svg: '<path fill-rule="evenodd" d="M3 3h18v18H3Zm2 4v12h14V7Zm7 1.5c2.8 0 4.7 1.7 4.7 4.1 0 1.3-.6 2.3-1.6 2.9V17H8.9v-1.5c-1-.6-1.6-1.6-1.6-2.9 0-2.4 1.9-4.1 4.7-4.1Zm-2.1 3.2a1.2 1.2 0 1 0 .01 0Zm4.2 0a1.2 1.2 0 1 0 .01 0Z"/>' },
	colors: ["#dc2626", "#172554"],
	needs: { net: true, wayland: true, wine: true },
	packages: { debian: WINE_PACKAGES },
	waylandIds: ["chocolate-doom.exe"],
	files: {
		...WINE_FILES,
		README: `Chocolate Doom for Windows with Freedoom (Phase 1), an x86-64 program in Wine: FEX
turns its code into arm64, Wine's wined3d its Direct3D 9 into the guest's
OpenGL, and that is this browser's WebGL2 (guest GL, Options).

  arrows  move        Ctrl   fire      Space  open doors
  Alt     strafe      Shift  run       Tab    map
  Esc     menu        Enter  select    F10    quit

run.sh's last line starts it; SDL_RENDER_DRIVER is direct3d (9), opengl or
software there (direct3d11 crashes). Doom's own Linux version is in the Games folder.
`,
	},
	downloads: [
		...WINE_DOWNLOADS,
		{
			url: `${MIRROR}/chocolate-doom/chocolate-doom/releases/download/chocolate-doom-3.1.1/chocolate-doom-3.1.1-win64.zip`,
			sha256: "58c34c61ae954493fce5ff01fd553898240a0de25658aa97b43ac9510c49581f", size: 9798661, cors: true,
			path: "chocolate-doom.zip", unless: "test -e doom/.ready",
		},
		{
			url: `${MIRROR}/freedoom/freedoom/releases/download/v0.13.0/freedoom-0.13.0.zip`,
			sha256: "3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59", size: 24143781, cors: true,
			path: "freedoom.zip", unless: "test -e doom/.ready",
		},
	],
	commands: [
		"cat README",
		"[ -e doom/.ready ] || { mkdir -p doom && bsdtar -xf chocolate-doom.zip -C doom && bsdtar -xf freedoom.zip -C doom --strip-components 1 '*/freedoom1.wad' '*/COPYING.txt' && touch doom/.ready && rm -f chocolate-doom.zip freedoom.zip; }",
		"cd doom && SDL_RENDER_DRIVER=direct3d ../wine.sh ./chocolate-doom.exe -iwad freedoom1.wad -window -geometry 640x480 -nosound -warp 1 1",
	],
} satisfies TerminalApp;
