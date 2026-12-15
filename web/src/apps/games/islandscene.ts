// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// IslandScene: Sam Cox's free Unreal Engine 5.0 demo (itch.io), an x86-64
// Linux build, on guest Vulkan in a window on the page (Debian; ue.ts has
// what it shares with the other Unreal Engine games). The first launch
// fetches the game from itch.io (225 MiB zip, 362 MiB unpacked into
// ~/.apps/islandscene/game, pinned by size and SHA-256), installs the amd64
// libraries it needs from multiarch (glibc, libgcc, libstdc++, the Vulkan
// loader, libudev: its static SDL 2 crashes in LINUX_JoystickQuit without
// libudev.so.1, Wayland and xkbcommon) and runs it as the session's user on
// the kernel's x86 front end (a kernel from branch x86-exp, with the Debian
// image's x86-64 ICD) or else on box64 (KW_X86, ue.sh). It ships both
// SF_VULKAN_ES31 and SF_VULKAN_SM5 shaders: play.sh starts the mobile
// renderer (-featureleveles31), which ran its menu without renderer errors
// in test/vk/x86-game-check.mjs (x86 front end, 2026-12-15; nothing
// presented there, -RenderOffScreen), at 640x360; RENDERER=sm5 the desktop
// one, which still crashes on kwvk. Its SDL has Wayland and X11 drivers:
// Wayland by default, WSI=x11 through Xwayland. It wants about 3 GiB of
// guest memory (the harness's), more than the page's default 2 GiB.
import type { TerminalApp } from "../types.ts";
import { ITCH_SH, UE_PACKAGES, UE_SH } from "../ue.ts";
import { XWL_SH } from "../xwl.ts";

// https://sam-cox.itch.io/islandscene: "IslandScene 1.01 Linux.zip" (2026-12-15).
const GAME = "sam-cox.itch.io/islandscene";
const UPLOAD = 6892119;
const FILE = "IslandScene 1.01 Linux.zip";
const SIZE = 236504530;
const SHA256 = "1815723b8e225d3857f4b5a5e117a340e96c7b9940ec6d6394c1498fcaebbb3a";
const INNER = "IslandScene 1.01 Linux/Linux";

const PLAY = String.raw`#!/bin/sh
# IslandScene (Unreal Engine 5.0) on guest Vulkan. Written by the unkernel
# launcher (web/src/apps/games/islandscene.ts).
#   ./play.sh                  the mobile renderer (ES3.1), a 640x360 window
#   RES=1280x720 ./play.sh     another size
#   RENDERER=sm5 ./play.sh     the desktop renderer (SM5): it crashes on kwvk today
#   WSI=x11, KW_X86=native|box64: see ue.sh
# More arguments go to the game. Its log: game/IslandScene/Saved/Logs/.
set -e
cd "$(dirname "$0")"
./itch.sh ${GAME} ${UPLOAD} ${SHA256} ${SIZE} "${FILE}" "${INNER}" game 370
bin=game/IslandScene/Binaries/Linux/IslandScene
chmod 755 "$bin"
res=$RES
[ -n "$res" ] || res=640x360
w=$(echo "$res" | cut -dx -f1)
h=$(echo "$res" | cut -dx -f2)
set -- -vulkan -nosound -stdout -FullStdOutLogOutput -unattended -NoSplash "-ResX=$w" "-ResY=$h" -windowed "$@"
[ "$RENDERER" = sm5 ] || set -- -featureleveles31 "$@"
# SDL 2.0's Wayland app id: the page's window is this app's.
export SDL_VIDEO_WAYLAND_WMCLASS=islandscene MEM_MIB=2900
exec ./ue.sh "$bin" IslandScene "$@"
`;

export default {
	id: "islandscene",
	title: "IslandScene",
	desc: "Unreal Engine 5's IslandScene demo (x86-64, from itch.io) in a window on the page, on this browser's WebGPU (guest Vulkan; experimental)",
	// An island: a palm on a mound over the sea (crafted).
	icon: { svg: '<path d="M11 21c.4-4 .2-8-1-11.5l1.6-.5c1.2 3.6 1.5 7.7 1.1 12Z"/><path d="M11 9.5C9 6.8 5.8 6.3 3.5 7.6c2.6-.2 4.7.6 6.3 2.4-2.6-.6-5 .2-6.3 2 2.4-1.3 5-1.3 7.5.1Zm1-.3c1.3-3 4.4-4.2 7-3.4-2.6.4-4.4 1.6-5.4 3.7 2.4-1.2 5-.9 6.6.7-2.6-.8-5-.5-7 .8Z"/><path d="M2 21.5c2.5-3 6-4.3 10-4.3s7.5 1.3 10 4.3Z" opacity=".55"/>' },
	colors: ["#0ea5e9", "#134e4a"],
	needs: { net: true, wayland: true, vk: true },
	packages: { debian: UE_PACKAGES },
	files: {
		README: "IslandScene by Sam Cox (https://sam-cox.itch.io/islandscene), an Unreal Engine 5.0\n" +
			"demo for x86-64 Linux, on guest Vulkan: kwvk on this browser's WebGPU. Experimental.\n" +
			"The first start downloads it from itch.io (225 MiB, 362 MiB unpacked here) and the\n" +
			"amd64 libraries it needs; the window then takes minutes to appear.\n" +
			"x86-64 code runs on the kernel's x86 front end where the kernel has one (built from\n" +
			"branch x86-exp), else on box64. It wants about 3 GiB of memory (Settings).\n" +
			"  ./play.sh                    the mobile renderer, 640x360\n" +
			"  RES=1280x720 ./play.sh       another window size\n" +
			"  RENDERER=sm5 ./play.sh       the desktop renderer (crashes on kwvk today)\n" +
			"  WSI=x11 ./play.sh            through Xwayland instead of Wayland\n" +
			"  KW_X86=box64 ./play.sh       box64 even where the kernel runs x86-64 itself\n",
		"play.sh": { content: PLAY, mode: 0o755 },
		"ue.sh": { content: UE_SH, mode: 0o755 },
		"itch.sh": { content: ITCH_SH, mode: 0o755 },
		"xwl.sh": { content: XWL_SH, mode: 0o755 },
	},
	commands: ["cat README", "./play.sh"],
} satisfies TerminalApp;
