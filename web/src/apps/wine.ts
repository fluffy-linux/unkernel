// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Windows programs through Wine (Debian), what the Windows folder's apps
// (windows/) share (.agents/wine.md, On the page).
//
// Wine is a cut-down GE-Proton for arm64, whose Wine is arm64 code and which
// runs x86-64 and i386 programs through FEX's DLLs, with a prefix ready made,
// DXVK 1.10.3 and the test programs of test/wine/apps/ (guest/wine/build.sh
// makes it and lists what is in it). All the apps share one, in
// ~/.local/share/kw-wine, which wine.sh mounts at /opt/wine. It comes in one
// of two ways:
// - WINE_DOWNLOADS: the Wine image, one erofs file of about 97 MiB, where the
//   page's build has one (sdk.ts wineImage: a local build, or a release with
//   that asset);
// - WINE_TREE: else the same files as a directory, which the page makes
//   (../picked.ts) out of GE-Proton's and DXVK's own releases, of which it
//   downloads the parts it needs (127 of 660 MiB) through the release mirror,
//   and our programs (wine/programs.bin), by wine/recipe.json
//   (`guest/wine/build.sh recipe` makes both). About 430 MiB on the data disk.
//
// Windows come through X (the winex11 driver) by default: the relay's own
// Xwayland, which has DRI3 (guest GL without a copy), or, where a relay has
// none, xwl.sh's. WSI=wayland takes Wine's Wayland driver instead, which is
// faster for DXVK and Vulkan but draws GDI windows too small and has no GL
// for wined3d (2026-12-30; .agents/wine.md).
import { wineImage } from "../sdk.ts";
import type { AppDownload, AppFiles, AppTree } from "./types.ts";
import programsUrl from "./wine/programs.bin?url";
import { WINE_ID } from "./wine/id.ts";
import recipeUrl from "./wine/recipe.json?url";
import { XWL_PACKAGES, XWL_SH } from "./xwl.ts";

/** Where Wine lives in the guest, shared by the apps (relative to home): the image or the tree, named by its content. */
const DIR = ".local/share/kw-wine";
const FILE = wineImage ? `wine-${wineImage.sha256.slice(0, 16)}.erofs` : `wine-${WINE_ID}`;

/** GitHub's releases with CORS and Range (.agents/web.md): MIRROR/<owner>/<repo>/releases/download/<tag>/<file>. */
export const MIRROR = "https://mirror.unkernel.dev/github";

/** What Wine's Unix libraries link or open, X, and Mesa's GL (Xwayland brings most of it anyway). */
export const WINE_PACKAGES = [
	"libstdc++6", "libx11-6", "libxext6", "libxrender1", "libxrandr2", "libxi6", "libxcursor1", "libxfixes3", "libxinerama1", "libxcomposite1",
	"libxxf86vm1", "libfreetype6", "libfontconfig1", "libgnutls30t64", "libudev1", "libasound2t64", "libwayland-client0", "libwayland-egl1", "libxkbcommon0",
	"libxkbregistry0", "libgl1", "libglx-mesa0", "libegl1", "libegl-mesa0", "libgl1-mesa-dri", ...XWL_PACKAGES,
];
/** The same for an app that draws with guest Vulkan. */
export const WINE_VK_PACKAGES = [...WINE_PACKAGES, "libvulkan1"];

/** The least memory (MiB) the apps start with: at 256 Chocolate Doom is killed for want of it, at 512 all of them have 200 to spare (2026-12-30). */
export const WINE_MIN_MIB = 512;

export const WINE_DOWNLOADS: AppDownload[] = wineImage && typeof location !== "undefined" ? [{
	url: new URL(wineImage.url, location.href).href,
	sha256: wineImage.sha256,
	size: wineImage.size,
	path: `~/${DIR}/${FILE}`,
	cors: true,
}] : [];

const own = async (url: string): Promise<Response> => {
	const r = await fetch(url);
	if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
	return r;
};

export const WINE_TREE: AppTree | undefined = wineImage ? undefined : {
	name: "Wine",
	path: `~/${DIR}/${FILE}`,
	bytes: 134_674_372,
	recipe: async () => (await own(recipeUrl)).json(),
	url: (u) => u.replace("https://github.com", MIRROR),
	own: async () => new Uint8Array(await (await own(programsUrl)).arrayBuffer()),
};

const WINE_SH = String.raw`#!/bin/bash
# wine.sh: Windows programs with the page's Wine (GE-Proton for arm64; x86
# programs through FEX). Written by the unkernel launcher (web/src/apps/wine.ts).
#   ./wine.sh PROGRAM.exe [ARGS...]     run it (a path, or a name Wine knows: notepad)
#   ./wine.sh -a ARCH/NAME AS [ARGS...] run one of its test programs
#                                       (/opt/wine/apps) as AS.exe, copied here
#   ./wine.sh -s [PROGRAM]              a shell with wine, wineserver, ... in PATH
#   DXVK=1 ./wine.sh ...   Direct3D 9 to 11 through DXVK on guest Vulkan: its
#                          DLLs are put beside the program (else Wine's own
#                          wined3d on guest GL)
#   WINEDEBUG=err+all      Wine's errors, Direct3D's too (left out else)
#   WSI=wayland            Wine's Wayland driver instead of X: faster for DXVK
#                          and Vulkan, not for the rest; close every program
#                          of X's first (wineserver -k)
# The prefix (drive C:) is ~/.kw-wine/proton-arm64; WINEPREFIX=DIR another.
set -e
die() { echo "$*" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
img=$HOME/${DIR}/${FILE}
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; else SUDO=; fi
[ -n "$WAYLAND_DISPLAY$DISPLAY" ] || die "No Wayland session: the windows need the page's desktop."

# Wine (an image, or a directory), read-only at /opt/wine (again after a boot, or when the page has a newer one).
at=$(findmnt -no LABEL,SOURCE /opt/wine 2>/dev/null || true)
if [ -n "$at" ] && [ -e "$img" ] && [ "$(cat /run/kw-wine-image 2>/dev/null)" != "$img" ]; then
	$SUDO umount /opt/wine 2>/dev/null || echo "An older Wine is still in use: close its programs (wineserver -k) to change to the new one."
fi
if ! mountpoint -q /opt/wine; then
	[ -e "$img" ] || die "No Wine ($img): its download failed. Start the app again from the launcher."
	$SUDO mkdir -p /opt/wine
	if [ -d "$img" ]; then
		$SUDO mount --bind "$img" /opt/wine
		$SUDO mount -o remount,bind,ro,nosuid,nodev /opt/wine
	else
		$SUDO mount -t erofs -o ro,loop,nosuid,nodev "$img" /opt/wine
	fi
	echo "$img" | $SUDO tee /run/kw-wine-image >/dev/null
	for f in "$HOME/${DIR}"/wine-*; do case $f in "$img" | "$img.part") ;; *) rm -rf "$f" ;; esac; done
fi

# Guest GL is virgl; what Wine needs told about it is in kw-wine-env.
for d in /dev/dri/renderD*; do [ -e "$d" ] && export KW_WINE_VIRGL=1; done
[ -n "$KW_WINE_VIRGL$GALLIUM_DRIVER" ] || echo "Guest GL is off (Options): Direct3D on wined3d is drawn in software, slowly."
[ -e "$HOME/.kw-wine/proton-arm64" ] || echo "Making drive C: (~/.kw-wine/proton-arm64)"
# Quiet: the tiles' terminals would fill with one WebGL2 warning a frame.
[ -n "$WINEDEBUG" ] || export WINEDEBUG=-all,err+all,err-d3d,err-mountmgr,err-ntoskrnl
. /opt/wine/bin/kw-wine-env proton-arm64

shell=
case $1 in
-s) shell=1; shift ;;
-a)
	src=/opt/wine/apps/$2.exe as=$3.exe
	[ -e "$src" ] || die "no $src"
	shift 3
	mkdir -p "$here/bin"
	cmp -s "$src" "$here/bin/$as" || install -m 755 "$src" "$here/bin/$as"
	set -- "$here/bin/$as" "$@"
	;;
esac
if [ -n "$DXVK" ]; then
	[ -f "$1" ] || die "DXVK=1 needs a program's path"
	case $(od -An -tx2 -j$(($(od -An -tu4 -j60 -N4 "$1") + 4)) -N2 "$1") in
	*8664) x=x64 ;;
	*014c) x=x32 ;;
	*) die "DXVK 1.10.3 has x86-64 and i386 DLLs only" ;;
	esac
	cp -f /opt/wine/dxvk-1/$x/*.dll "$(dirname "$1")/"
	export WINEDLLOVERRIDES="$WINEDLLOVERRIDES;d3d9,d3d10core,d3d11,dxgi=n,b" DXVK_LOG_PATH=none
	[ -n "$DXVK_LOG_LEVEL" ] || export DXVK_LOG_LEVEL=error
elif [ -f "$1" ]; then # DXVK's left by such a run would be loaded before Wine's own
	for d in /opt/wine/dxvk-1/x*/*.dll; do
		f=$(dirname "$1")/$(basename "$d")
		if cmp -s "$f" "$d"; then rm -f "$f"; fi
	done
fi
if [ -n "$shell" ]; then
	[ $# = 0 ] || set -- sh -c 'wine "$@" >/dev/null 2>&1 & exec bash' sh "$@"
	[ $# != 0 ] || set -- bash
	export PS1='wine \w $ '
elif [ $# != 0 ]; then
	set -- wine "$@"
else
	die "usage: $0 PROGRAM.exe [ARGS...] (the top of this file)"
fi
if [ "$WSI" = wayland ]; then
	[ -n "$shell" ] || unset DISPLAY
	exec "$@"
elif [ -n "$DISPLAY" ] && [ -S "/tmp/.X11-unix/X$(echo "$DISPLAY" | sed 's/^[^:]*://; s/\..*//')" ]; then
	unset WAYLAND_DISPLAY
	exec "$@"
else
	[ -d /tmp/.X11-unix ] || $SUDO install -d -m 1777 /tmp/.X11-unix
	exec "$here/xwl.sh" "$@"
fi
`;

/** The scripts of a Windows app: wine.sh, and xwl.sh, which it starts X with where the session has none. */
export const WINE_FILES: AppFiles = { "wine.sh": { content: WINE_SH, mode: 0o755 }, "xwl.sh": { content: XWL_SH, mode: 0o755 } };

/** What the Direct3D cubes' READMEs end with. */
export const WINE_CUBE_README = "\nClose the window (or Esc) to stop it; its title shows the frame rate.\n" +
	"wine.sh runs any Windows program (arm64, x86-64 or 32-bit x86):\n" +
	"  ./wine.sh ~/Downloads/program.exe    a file dropped on the page\n" +
	"  ls /opt/wine/apps/*                  the programs that came with it\n" +
	"  ./wine.sh -a x64/cube11 test --frames 60    one of them, checked against a\n" +
	"                                       software renderer (PASS or FAIL)\n" +
	"wine.sh's first lines list the rest. Lines from \"ZwLoadDriver\" and\n" +
	"\"/etc/machine-id\" at the start are harmless.\n";
