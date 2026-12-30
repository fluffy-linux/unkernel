// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
import { wineImage } from "../sdk.ts";
import type { AppDownload, AppFiles } from "./types.ts";
import { XWL_PACKAGES, XWL_SH } from "./xwl.ts";

/** Where the image lives in the guest, shared by the apps (relative to home), under its content's name. */
const DIR = ".local/share/kw-wine";
const FILE = wineImage ? `wine-${wineImage.sha256.slice(0, 16)}.erofs` : "";

export const WINE_PACKAGES = [
	"libstdc++6", "libx11-6", "libxext6", "libxrender1", "libxrandr2", "libxi6", "libxcursor1", "libxfixes3", "libxinerama1", "libxcomposite1",
	"libxxf86vm1", "libfreetype6", "libfontconfig1", "libgnutls30t64", "libudev1", "libwayland-client0", "libwayland-egl1", "libxkbcommon0", "libxkbregistry0",
	...XWL_PACKAGES,
];
export const WINE_GL_PACKAGES = [...WINE_PACKAGES, "libgl1", "libglx-mesa0", "libegl1", "libegl-mesa0", "libgl1-mesa-dri"];
export const WINE_VK_PACKAGES = [...WINE_PACKAGES, "libvulkan1"];

export const WINE_DOWNLOADS: AppDownload[] = wineImage ? [{
	url: new URL(wineImage.url, location.href).href,
	sha256: wineImage.sha256,
	size: wineImage.size,
	path: `~/${DIR}/${FILE}`,
	cors: true,
}] : [];

const WINE_SH = String.raw`#!/bin/bash
set -e
wsi=x11
[ "$1" != --wayland ] || { wsi=wayland; shift; }
[ "$1" != --x11 ] || shift
here=$(cd "$(dirname "$0")" && pwd)
img=$HOME/${DIR}/${FILE}
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; else SUDO=; fi
if [ ! -e /opt/wine/bin/kw-wine-env ]; then
	$SUDO mkdir -p /opt/wine
	$SUDO mount -t erofs -o ro,loop,nosuid,nodev "$img" /opt/wine
fi
export KW_WINE_VIRGL=1
. /opt/wine/bin/kw-wine-env proton-arm64
[ -d /tmp/.X11-unix ] || $SUDO install -d -m 1777 /tmp/.X11-unix
if [ $wsi = wayland ]; then unset DISPLAY; "$@"; else "$here/xwl.sh" "$@"; fi
`;
export const WINE_FILES: AppFiles = { "wine.sh": { content: WINE_SH, mode: 0o755 }, "xwl.sh": { content: XWL_SH, mode: 0o755 } };
