// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Chrono Leap: sachbeans's free Unreal Engine 5.3 puzzle platformer
// (itch.io), whose LinuxArm64 build runs natively in the guest (no x86), on
// guest Vulkan (Debian; ue.ts has what it shares with IslandScene). The first
// launch fetches it from itch.io (113 MiB zip, 294 MiB unpacked into
// ~/.apps/chronoleap/game, pinned by size and SHA-256). It ships only
// SF_VULKAN_SM5 shaders (the desktop renderer, which crashed on kwvk in
// UE 5.0's IslandScene, 2026-12-15): a test of SM5 rather than a game known
// to run. Its static SDL 2 has no Wayland driver (it names libX11 and no
// libwayland-client), so the window is X's, through Xwayland and
// xwayland-satellite (xwl.sh; frames read back). Untried in the guest.
import type { TerminalApp } from "../types.ts";
import { ITCH_SH, UE_PACKAGES, UE_SH, UE_X11_PACKAGES } from "../ue.ts";
import { XWL_DOWNLOAD, XWL_PREP, XWL_SH } from "../xwl.ts";

// https://sachbeans.itch.io/chrono-leap: "Chrono Leap LinuxArm64.zip" (2026-12-15).
const GAME = "sachbeans.itch.io/chrono-leap";
const UPLOAD = 10253849;
const FILE = "Chrono Leap LinuxArm64.zip";
const SIZE = 118124955;
const SHA256 = "5c01efeb2a29783d541af8884aab88a9bedd9d8060943b32cd45a4df7faba383";
const INNER = "Chrono Leap LinuxArm64";

const PLAY = String.raw`#!/bin/sh
# Chrono Leap (Unreal Engine 5.3, arm64) on guest Vulkan. Written by the
# unkernel launcher (web/src/apps/games/chronoleap.ts).
#   ./play.sh                  a 1280x720 window on X (Xwayland)
#   RES=640x360 ./play.sh      another size
# More arguments go to the game. Its log: game/ChronoLeap/Saved/Logs/.
set -e
cd "$(dirname "$0")"
./itch.sh ${GAME} ${UPLOAD} ${SHA256} ${SIZE} "${FILE}" "${INNER}" game 300
bin=game/Engine/Binaries/LinuxArm64/UnrealGame-LinuxArm64-Shipping
chmod 755 "$bin"
res=$RES
[ -n "$res" ] || res=1280x720
w=$(echo "$res" | cut -dx -f1)
h=$(echo "$res" | cut -dx -f2)
[ -n "$WSI" ] || WSI=x11
export WSI MEM_MIB=2900
exec ./ue.sh "$bin" ../../../ChronoLeap/ChronoLeap.uproject -vulkan -nosound -stdout -FullStdOutLogOutput -unattended "-ResX=$w" "-ResY=$h" -windowed "$@"
`;

export default {
	id: "chronoleap",
	title: "Chrono Leap",
	desc: "An Unreal Engine 5.3 puzzle platformer (arm64, from itch.io) in a window on the page, on this browser's WebGPU (guest Vulkan; experimental)",
	// An hourglass with an arrow leaping over it (crafted).
	icon: { svg: '<path d="M7 9h8v1.2c0 1.6-1.4 2.6-2.6 3.3 1.2.7 2.6 1.7 2.6 3.3V18H7v-1.2c0-1.6 1.4-2.6 2.6-3.3C8.4 12.8 7 11.8 7 10.2Zm-1-1.8h10V9H6Zm0 10.8h10v1.8H6Z"/><path d="M4 7.5C6 3.5 13 2 18.5 4.6l.5-1.6 2.5 3.7-4.3 1 .7-1.7C13.3 4 7.6 5 4 7.5Z"/>' },
	colors: ["#f59e0b", "#3b0764"],
	needs: { net: true, wayland: true, vk: true },
	packages: { debian: [...UE_PACKAGES, ...UE_X11_PACKAGES] },
	downloads: [XWL_DOWNLOAD],
	files: {
		README: "Chrono Leap by sachbeans (https://sachbeans.itch.io/chrono-leap), an Unreal Engine 5.3\n" +
			"game, its arm64 Linux build, on guest Vulkan: kwvk on this browser's WebGPU.\n" +
			"Experimental: it has only the desktop renderer's (SM5) shaders, which kwvk does not\n" +
			"run through yet. The first start downloads it from itch.io (113 MiB, 294 MiB unpacked);\n" +
			"the window (X, through Xwayland) can take minutes to appear. It wants about 3 GiB of\n" +
			"memory (Settings).\n" +
			"  ./play.sh                    1280x720\n" +
			"  RES=640x360 ./play.sh        another window size\n",
		"play.sh": { content: PLAY, mode: 0o755 },
		"ue.sh": { content: UE_SH, mode: 0o755 },
		"itch.sh": { content: ITCH_SH, mode: 0o755 },
		"xwl.sh": { content: XWL_SH, mode: 0o755 },
	},
	commands: ["cat README", XWL_PREP, "./play.sh"],
} satisfies TerminalApp;
