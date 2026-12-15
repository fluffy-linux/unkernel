// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Unreal Engine games from itch.io on guest Vulkan (Debian), what the game
// apps (games/islandscene.ts, games/chronoleap.ts) share: two scripts and
// the packages they start with. Unreal Engine on Linux has no OpenGL
// renderer, so guest Vulkan (kwvk, .agents/vk.md) is its only GPU; its
// window is SDL 2's (static in the game), on the page's Wayland desktop or
// on X through xwl.sh (xwl.ts).
//
// - itch.sh fetches a free game once into the app's directory: a POST to the
//   game page's /file/<upload id> answers with a signed link valid for 60 s
//   (no account, the same request the page's Download button makes), which
//   curl follows. The guest downloads it over the page's network: neither
//   itch.io nor its storage (Cloudflare R2) sends CORS headers for the page.
//   The archive is checked against its pinned size and SHA-256 and deleted
//   once unpacked; one already in ~/Downloads (a file dropped on the page) is
//   taken instead, and when the download fails the script says how to do
//   that.
// - ue.sh runs the game, as the session's user (Unreal Engine refuses root).
//   An aarch64 game runs as it is, on the base's ICD. An x86-64 one
//   (.agents/x64.md) needs amd64 libraries from multiarch (`dpkg
//   --add-architecture amd64`, as kw-binfmt does) and runs one of two ways
//   (KW_X86): on the kernel's x86 front end (a kernel from branch x86-exp),
//   with binfmt_misc's box64 entry off while it runs, the amd64 Vulkan
//   loader and the x86-64 ICD the Debian image carries in /usr/lib/kw/x86_64
//   (named with VK_DRIVER_FILES); or on box64, which wraps libvulkan, so the
//   arm64 loader and the base's ICD serve it. auto takes the front end where
//   the kernel has it (probed by running the amd64 dynamic loader with the
//   box64 entry off) and the image has that ICD, else box64. A Debian image
//   built before the x86-64 ICD makes auto fall back to box64.
import { XWL_PACKAGES } from "./xwl.ts";

/** The arm64 packages a game app installs: the Vulkan loader, the libraries SDL and the engine open (box64 wraps them for an x86-64 game), unzip. */
export const UE_PACKAGES = ["libvulkan1", "libudev1", "libwayland-client0", "libwayland-cursor0", "libwayland-egl1", "libxkbcommon0", "unzip", "curl"];

/** The libraries SDL 2's X11 driver opens. */
const X_LIBS = ["libx11-6", "libx11-xcb1", "libxext6", "libxcursor1", "libxinerama1", "libxi6", "libxrandr2", "libxss1", "libxxf86vm1"];

/** For a game whose SDL has no Wayland driver (WSI=x11 always): add these to UE_PACKAGES. */
export const UE_X11_PACKAGES = [...XWL_PACKAGES, ...X_LIBS];

// dpkg-query's format, kept out of the templates below.
const STATUS = "${db:Status-Status}";

/** The script (an app file, mode 0o755): `./itch.sh GAME UPLOAD SHA256 SIZE FILE INNER DIR MIB`. */
export const ITCH_SH = String.raw`#!/bin/sh
# itch.sh GAME UPLOAD SHA256 SIZE FILE INNER DIR MIB: a free game from
# itch.io, unpacked into DIR once (DIR/.unpacked marks it done). GAME is
# AUTHOR.itch.io/SLUG, UPLOAD the id of the upload on its page, FILE the
# archive's name there (a zip), SHA256 and SIZE its pinned checksum and
# length, INNER the directory in the archive that becomes DIR, MIB the space
# it takes unpacked. The archive is ~/Downloads/FILE when that is the right
# file (dropped on the page), else it comes from itch.io: a POST to the
# game's /file/UPLOAD answers with a link valid for 60 s. Written by the
# unkernel launcher (web/src/apps/ue.ts).
set -e
[ $# = 8 ] || { echo "usage: $0 GAME UPLOAD SHA256 SIZE FILE INNER DIR MIB" >&2; exit 2; }
game=$1 upload=$2 sha=$3 size=$4 file=$5 inner=$6 dir=$7 mib=$8
[ ! -e "$dir/.unpacked" ] || exit 0
die() { echo "$*" >&2; exit 1; }
manual() {
	echo "$*" >&2
	echo "You can download it yourself: open https://$game in your browser, download" >&2
	echo "\"$file\" and drop it onto this page (it goes to ~/Downloads), then start the app again." >&2
	exit 1
}
ok() { [ "$(stat -c %s "$1" 2>/dev/null)" = "$size" ] && echo "$sha  $1" | sha256sum -c --status; }
freemib() { df -Pk . | awk 'NR == 2 { print int($4 / 1024) }'; }
zip=
for f in "$HOME/Downloads/$file" "./$file"; do
	[ -e "$f" ] || continue
	echo "Checking $f"
	if ok "$f"; then zip=$f; break; fi
	echo "$f is not the expected file (its size or SHA-256 differ): left alone" >&2
done
need=$((mib + 64))
[ -n "$zip" ] || need=$((need + size / 1048576))
have=$(freemib)
[ "$have" -ge "$need" ] || die "The game needs $need MiB on the disk, $have MiB are free (Settings: Disk size)."
if [ -z "$zip" ]; then
	part=./$file.part
	echo "Downloading $file ($((size / 1048576)) MiB) from https://$game"
	tries=0
	while [ "$(stat -c %s "$part" 2>/dev/null || echo 0)" != "$size" ]; do
		tries=$((tries + 1))
		[ $tries -le 5 ] || manual "The download failed 5 times."
		[ $tries = 1 ] || sleep 3
		json=$(curl -fsS -X POST "https://$game/file/$upload") || continue
		url=$(printf '%s\n' "$json" | sed -n 's/^{"url":"\([^"]*\)".*/\1/p' | sed 's|\\/|/|g')
		[ -n "$url" ] || manual "itch.io gave no download link for upload $upload: $json"
		curl -fL --retry 2 -C - -o "$part" "$url" || true
	done
	echo "Checking the download"
	ok "$part" || { rm -f "$part"; die "$file: wrong SHA-256 (deleted). Start the app again to download it again."; }
	mv "$part" "./$file"
	zip=./$file
fi
echo "Unpacking $file (about $mib MiB)"
rm -rf "$dir.tmp"
mkdir -p "$dir.tmp"
unzip -q "$zip" "$inner/*" -d "$dir.tmp"
rm -rf "$dir"
mv "$dir.tmp/$inner" "$dir"
rm -rf "$dir.tmp"
touch "$dir/.unpacked"
if [ "$zip" = "./$file" ]; then rm -f "$zip"; else echo "$zip can be deleted now."; fi
echo "Unpacked into $dir"
`;

/** The script (an app file, mode 0o755): `./ue.sh PROGRAM ARGS...`; the app also writes xwl.sh (xwl.ts) beside it. */
export const UE_SH = String.raw`#!/bin/sh
# ue.sh PROGRAM ARGS...: an Unreal Engine game (any SDL 2 Vulkan program) on
# guest Vulkan, its window on the page. Written by the unkernel launcher
# (web/src/apps/ue.ts).
#   WSI=wayland|x11   the window system SDL gets: Wayland (the default: the
#                     page's compositor, frames by external buffer) or X
#                     (Xwayland and xwayland-satellite through ./xwl.sh,
#                     frames read back); x11 needs no Wayland driver in SDL
#   KW_X86=auto|native|box64   for an x86-64 PROGRAM: native runs it on the
#                     kernel's x86 front end (a kernel from branch x86-exp)
#                     with amd64 libraries and the Debian image's x86-64 ICD
#                     (/usr/lib/kw/x86_64); box64 as arm64 code with the
#                     arm64 Vulkan loader and ICD; auto (the default) native
#                     where both are there, else box64
#   MEM_MIB=N         warn when the guest has less memory than this
set -e
die() { echo "$*" >&2; exit 1; }
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; else SUDO=; fi
[ "$(id -u)" != 0 ] || die "Run this as the session's user: Unreal Engine refuses root."
[ $# -ge 1 ] || die "usage: $0 PROGRAM ARGS..."
[ -n "$WAYLAND_DISPLAY" ] || die "No Wayland session: the game's window needs the page's Wayland desktop."
here=$(cd "$(dirname "$0")" && pwd)
mode=$KW_X86
[ -n "$mode" ] || mode=auto
wsi=$WSI
[ -n "$wsi" ] || wsi=wayland
case $mode in auto|native|box64) ;; *) die "KW_X86=$mode: auto, native or box64" ;; esac
case $wsi in wayland|x11) ;; *) die "WSI=$wsi: wayland or x11" ;; esac
icd=/usr/lib/kw/x86_64/kw_icd.json
bf=/proc/sys/fs/binfmt_misc/x86_64
ld=/lib64/ld-linux-x86-64.so.2

mem=$(awk '/^MemTotal/ { print int($2 / 1024) }' /proc/meminfo)
if [ -n "$MEM_MIB" ] && [ "$mem" -lt "$MEM_MIB" ]; then
	echo "The guest has $mem MiB of memory; this game wants about $MEM_MIB MiB. If it is killed or"
	echo "crashes while loading, set Memory to 3072 MiB or more in Settings (or add ?mem=3072 to the URL)."
fi
grep -q '^upper=data' /run/kw-base 2>/dev/null ||
	echo "No data disk: the game's files are in memory and gone at the next boot."

installed() { [ "$(dpkg-query -W -f='${STATUS}\n' "$@" 2>/dev/null | grep -cx installed)" = $# ]; }
get() {
	installed "$@" && return 0
	echo "Installing $*"
	{
		$SUDO apt-get install -y -q -o DPkg::Lock::Timeout=600 "$@" ||
			{ $SUDO apt-get update -q && $SUDO apt-get install -y -q -o DPkg::Lock::Timeout=600 "$@"; }
	} </dev/null
}

case $(od -An -tx1 -j18 -N1 "$1" 2>/dev/null) in
*b7) arch=arm64 ;;
*3e) arch=amd64 ;;
*) die "$1: not an aarch64 or x86-64 program" ;;
esac
if [ $wsi = x11 ]; then
	get ${UE_X11_PACKAGES.join(" ")}
	[ -d /tmp/.X11-unix ] || $SUDO install -d -m 1777 /tmp/.X11-unix
fi
how="arm64, as it is"
if [ $arch = amd64 ]; then
	libs="libc6:amd64 libgcc-s1:amd64 libstdc++6:amd64 libvulkan1:amd64 libudev1:amd64 libwayland-client0:amd64 libwayland-cursor0:amd64 libwayland-egl1:amd64 libxkbcommon0:amd64"
	[ $wsi = wayland ] || libs="$libs ${X_LIBS.map((p) => `${p}:amd64`).join(" ")}"
	if ! installed $libs; then
		# The amd64 package lists (the image has arm64's only); multiarch
		# also moves the arm64 libc6 to the amd64 one's version.
		dpkg --print-foreign-architectures | grep -qx amd64 || $SUDO dpkg --add-architecture amd64
		ls /var/lib/apt/lists/*_binary-amd64_Packages* >/dev/null 2>&1 || $SUDO apt-get update -q </dev/null
		get $libs
	fi
	binfmt() { [ ! -e $bf ] || echo "$1" | $SUDO tee $bf >/dev/null; }
	boxed() { [ -e $bf ] && grep -qx enabled $bf; }
	# Whether the kernel runs x86-64 programs itself: with the box64 entry
	# off for a moment, the amd64 dynamic loader runs, or exec fails.
	frontend() {
		on=
		if boxed; then on=1; binfmt 0; fi
		r=0
		$ld --version >/dev/null 2>&1 || r=1
		[ -z "$on" ] || binfmt 1
		return $r
	}
	if [ $mode != box64 ]; then
		# The game's interpreter: libc6:amd64 puts it in /usr/lib64.
		if [ ! -e $ld ]; then
			if [ -d /lib64 ]; then $SUDO ln -sf /usr/lib64/ld-linux-x86-64.so.2 $ld; else $SUDO ln -s usr/lib64 /lib64; fi
		fi
		if frontend; then
			if [ -e $icd ]; then
				mode=native
			elif [ $mode = native ]; then
				die "This Debian image has no x86-64 ICD ($icd): it comes with an image built from branch vk/ue5-gaps or later (kernel/build.sh distro debian). KW_X86=box64 runs the game on box64."
			else
				echo "This kernel runs x86-64 itself, but this Debian image has no x86-64 ICD ($icd): using box64."
				mode=box64
			fi
		elif [ $mode = native ]; then
			die "This kernel has no x86 front end (a kernel built from branch x86-exp has it). KW_X86=box64 runs the game on box64."
		else
			mode=box64
		fi
	fi
	if [ $mode = native ]; then
		export VK_DRIVER_FILES=$icd VK_ICD_FILENAMES=$icd
		if boxed; then
			binfmt 0
			trap 'binfmt 1' EXIT
			trap 'exit 130' INT TERM
			how="x86-64 on the kernel's x86 front end (box64's binfmt_misc entry off until it ends)"
		else
			how="x86-64 on the kernel's x86 front end"
		fi
	else
		get box64
		[ -n "$BOX64_NOBANNER" ] || export BOX64_NOBANNER=1
		[ -n "$BOX64_LOG" ] || export BOX64_LOG=0
		set -- box64 "$@"
		how="x86-64 on box64 ($(box64 --version 2>/dev/null | head -n 1))"
	fi
fi
if [ $wsi = x11 ]; then
	set -- "$here/xwl.sh" "$@"
else
	export SDL_VIDEODRIVER=wayland
	unset DISPLAY
fi
echo "Starting the game: $how, window on $wsi. Its window can take minutes to appear."
st=0
"$@" || st=$?
echo "The game ended with status $st."
exit $st
`;
