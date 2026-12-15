// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// DDNet on Vulkan: the Teeworlds mod's client (Debian's ddnet 19.1, arm64)
// with its Vulkan backend, on guest Vulkan in a window on the page (SDL 2
// on Wayland, sdlwl.ts). Debian's package ships no compiled Vulkan shaders
// (data/shader/vulkan), so its client would fall back to OpenGL; play.sh
// takes the 38 SPIR-V modules once from DDNet's own 19.1 x86-64 release
// (ddnet.org, https only and no CORS headers, so the guest fetches it: 42 MiB,
// pinned SHA-256; SPIR-V is the same on every CPU) into ./shader/vulkan,
// where the client looks ($CURRENTDIR). With them its menu drew on kwvk
// (.agents/vk.md, Unsupported and open: 2026-11-28, test/vk/unkernel-check.mjs
// on SwiftShader, no errors). As the Teeworlds app does, it runs a server on
// the guest's loopback (no UDP on the page's network) and joins it.
// Untried on the page.
import type { TerminalApp } from "../types.ts";
import { SDL_WL, SDL_WL_PACKAGES } from "../sdlwl.ts";

const VER = "19.1";
const URL = `https://ddnet.org/downloads/DDNet-${VER}-linux_x86_64.tar.xz`;
const SHA256 = "722ff724f6cad9ec132e611d9e08d8790d14e1ac8963a44f9e933e28cfddfaaf";

const PLAY = `#!/bin/sh
# DDNet with its Vulkan backend, on a server on this guest's loopback (the
# page's network has no UDP); the server stops with the client. Written by
# the unkernel launcher (web/src/apps/games/ddnet.ts).
set -e
cd "$(dirname "$0")"
if [ ! -e shader/vulkan/.ok ]; then
	echo "Fetching DDNet ${VER}'s Vulkan shaders from its x86-64 release (42 MiB)"
	curl -fL --retry 3 -o ddnet.tar.xz ${URL}
	echo "${SHA256}  ddnet.tar.xz" | sha256sum -c -
	mkdir -p shader/vulkan
	tar -xJf ddnet.tar.xz -C shader/vulkan --strip-components=4 --wildcards '*/data/shader/vulkan/*.spv'
	rm -f ddnet.tar.xz
	touch shader/vulkan/.ok
fi
/usr/games/DDNet-Server "sv_register 0" "sv_name unkernel" >server.log 2>&1 &
server=$!
trap 'kill $server 2>/dev/null' EXIT
sleep 1
${SDL_WL} /usr/games/DDNet "gfx_backend Vulkan" "gfx_fullscreen 0" "gfx_screen_width 1280" "gfx_screen_height 720" "connect localhost:8303" "$@"
`;

export default {
	id: "ddnet",
	title: "DDNet (Vulkan)",
	desc: "The Teeworlds mod's client on its Vulkan backend, rendered on this browser's WebGPU (guest Vulkan), on a local server",
	// A tee (as Teeworlds') in a ring of speed (crafted).
	icon: { svg: '<path fill-rule="evenodd" d="M12 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm-1.3 4.3a1.3 1.8 0 1 0 0 3.6 1.3 1.8 0 0 0 0-3.6Zm3.9 0a1.3 1.8 0 1 0 0 3.6 1.3 1.8 0 0 0 0-3.6Z"/><ellipse cx="8.5" cy="20.2" rx="2.8" ry="1.4"/><ellipse cx="15.5" cy="20.2" rx="2.8" ry="1.4"/><path d="M1.5 9h3M1 12h2.5M1.5 15h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>' },
	colors: ["#ac162c", "#0c4a6e"],
	needs: { net: true, wayland: true, vk: true },
	packages: { debian: ["ddnet", "ddnet-server", "libvulkan1", "curl", "xz-utils", ...SDL_WL_PACKAGES] },
	waylandIds: ["DDNet"],
	files: {
		"play.sh": { content: PLAY, mode: 0o755 },
		README: "DDNet with its Vulkan backend: its Vulkan runs on this browser's WebGPU (guest Vulkan).\n" +
			"Its online servers need UDP, which the page's network does not carry: ./play.sh runs a\n" +
			"server here (server.log) and joins it. The first start fetches the Vulkan shaders\n" +
			"(42 MiB: DDNet's release; Debian's package has none).\n" +
			"A/D move, Space jumps, the mouse aims and fires, the right button hooks, Esc is the menu.\n" +
			"  ./play.sh \"gfx_backend OpenGL\"   the OpenGL backend (guest GL) to compare\n",
	},
	commands: ["cat README", "./play.sh"],
} satisfies TerminalApp;
