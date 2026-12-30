#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Installs Wine in the Debian guest, as root (.agents/wine.md):
#
#   setup.sh [FLAVOUR...]      default: every flavour
#
#   debian-arm64    Debian's wine64 (10.0): arm64 ELF, runs arm64 PE only
#   wow64           Wine 11.0 x86-64; 32-bit PE in the new WoW64 mode
#   amd64           Wine 11.0 x86-64 with a 32-bit Wine beside it
#   i386            Wine 11.0 i386, 32-bit prefixes
#   proton-x86_64   GE-Proton 11 x86-64 with DXVK and vkd3d-proton
#   proton-arm64    GE-Proton 11 arm64; x86 PE through FEX's DLLs
#
# Upstream builds go to /opt/wine/NAME: from the file system labelled
# kwwine (opt-disk.sh) when one is attached, else each is downloaded there
# (pins.sh beside this file). The libraries they load come from apt, per
# architecture. Leaves kw-wine, kw-dxvk and kw-wine-env in /usr/local/bin.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/pins.sh"
export DEBIAN_FRONTEND=noninteractive
[ $# -gt 0 ] || set -- debian-arm64 wow64 amd64 i386 proton-x86_64 proton-arm64
say() { echo "[wine-setup] ${SECONDS}s: $*"; }

archs= names= deb=
for f; do
	case $f in
	debian-arm64) deb=1 archs+=" arm64" ;;
	wow64) archs+=" amd64" names+=" $f" ;;
	amd64) archs+=" amd64 i386" names+=" $f" ;;
	i386) archs+=" i386" names+=" $f" ;;
	proton-x86_64) archs+=" amd64 i386" names+=" $f" ;;
	proton-arm64) archs+=" arm64" names+=" $f" ;;
	*) echo "no such flavour: $f" >&2; exit 2 ;;
	esac
done
archs=$(printf '%s\n' $archs | sort -u)

# What Wine's Unix libraries link or dlopen: X11, Wayland, fonts, TLS, GL
# (Mesa's virgl) and the Vulkan loader (without mesa-vulkan-drivers: kwvk is
# the ICD); libunwind8 is not in Debian's i386 archive's needs.
libs="libc6 libgcc-s1 libstdc++6 libx11-6 libxext6 libxrender1 libxrandr2 libxi6 libxcursor1 libxfixes3
	libxinerama1 libxcomposite1 libxxf86vm1 libfreetype6 libfontconfig1 libgnutls30t64 libdbus-1-3 libudev1
	libwayland-client0 libwayland-egl1 libxkbcommon0 libxkbregistry0 libasound2t64 libusb-1.0-0 libunwind8
	libgl1 libglx-mesa0 libegl1 libegl-mesa0 libgles2 libgl1-mesa-dri libvulkan1"
want="xvfb xauth x11-utils x11-apps fonts-liberation fonts-dejavu-core vulkan-tools"
for a in $archs; do
	[ "$a" = arm64 ] || dpkg --add-architecture "$a"
	for l in $libs; do want+=" $l:$a"; done
done
[ -z "$deb" ] || want+=" wine wine64 libwine fonts-wine"
say "apt-get update ($archs)"
apt-get update -q
say "apt-get install"
apt-get install -y -q --no-install-recommends $want </dev/null
apt-get clean

# Fontconfig parses every file of conf.avail in each process that loads fonts,
# then the ones conf.d links to again: conf.d gets the files themselves and
# conf.avail none (a third of the instructions of a warm `wine cmd`).
fc=/usr/share/fontconfig/conf.avail
for f in /etc/fonts/conf.d/*.conf; do
	case $(readlink -f "$f") in "$fc"/*) cp --remove-destination "$(readlink -f "$f")" "$f" ;; esac
done
rm -f "$fc"/*.conf

mkdir -p /opt/wine
if ! mountpoint -q /opt/wine && dev=$(blkid -L kwwine 2>/dev/null); then
	mount -o ro "$dev" /opt/wine
fi
if [ -n "$names" ]; then names+=" dxvk-1 dxvk-2 dxvk-3 vkd3d-proton"; fi
set -f
ex=()
for e in $WINE_EXCLUDES; do ex+=("--exclude=$e"); done
set +f
for n in $names; do
	[ ! -d "/opt/wine/$n" ] || continue
	read -r _ sum url < <(grep "^$n " <<<"$WINE_PINS")
	say "downloading $n"
	f=/opt/wine/$(basename "$url")
	curl -fsSL -o "$f" "$url"
	echo "$sum  $f" | sha256sum -c --quiet
	mkdir "/opt/wine/$n.part"
	tar -xf "$f" -C "/opt/wine/$n.part" --strip-components=1 "${ex[@]}"
	rm "$f"
	wine_fix "$n" "/opt/wine/$n.part"
	mv "/opt/wine/$n.part" "/opt/wine/$n"
done
for t in kw-wine kw-wine-env kw-dxvk; do install -m 755 "$here/$t" /usr/local/bin/$t; done
say "done"
