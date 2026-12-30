#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# The Windows programs of the page's Wine apps (web/src/apps/wine.ts), built
# from source with the pinned llvm-mingw, which the page unpacks beside Wine
# as /opt/wine/apps:
#   apps/{arm64,x64,x86}/   test/wine/apps/'s sanity and d3d programs
#   apps/x64/imgui-dx11.exe Dear ImGui's Direct3D 11 example (MIT)
#
#   guest/wine/programs.sh [OUT]    default vendor/build/wine/wine-programs.bin
#
# The page's build and its dev server run this (web/scripts/kernel.ts). With
# OUT there and made of these sources (OUT.key) it does nothing. Else it wants
# an x86-64 Linux with bash, curl, tar, gzip and xz (or bsdtar), and the
# internet the first time: 87 MB, all from github.com, into vendor/downloads,
# and the toolchain, 620 MB, into vendor/toolchain.
# A tar.gz, not named so: some servers send a .gz as a file that the browser
# is to unpack. The same bytes for the same sources and tools (tar's and gzip's
# versions can tell; the programs are the same).
set -euo pipefail
. "$(dirname "$0")/../../kernel/tools/env.sh"
apps=$root/test/wine/apps out=$(realpath -m "${1:-$build/wine/wine-programs.bin}")
key=$(cd "$root" && shopt -s globstar nullglob && LC_ALL=C && for f in guest/wine/programs.sh test/wine/apps/{build,build-apps,toolchain}.sh \
	test/wine/apps/{common,sanity,d3d,shaders/bytecode}/**; do [ ! -f "$f" ] || sha256sum "$f"; done | sha256sum | cut -d' ' -f1)
fresh() { [ -f "$out" ] && [ "$(cat "$out.key" 2>/dev/null)" = "$key" ]; }
if fresh; then exit 0; fi
case "$(uname -sm)" in "Linux x86_64") ;; *) echo "the pinned llvm-mingw is for x86-64 Linux, this is $(uname -sm)" >&2; exit 1 ;; esac
mkdir -p "$(dirname "$out")" "$vendor/downloads" "$build/wine"
# One at a time: a dev server and a page build may start together.
if command -v flock >/dev/null; then
	exec 9>"$build/wine/programs.lock"
	flock 9
	if fresh; then exit 0; fi
fi
ONLY="sanity d3d" "$apps/build.sh"
ONLY=directx11 "$apps/build-apps.sh" x86_64

work=$(mktemp -d "$build/wine/programs.XXXXXX")
trap 'rm -rf "$work"' EXIT
for a in aarch64:arm64 x86_64:x64 i686:x86; do
	mkdir -p "$work/apps/${a#*:}"
	# The sources' names, not what else an earlier build left there.
	for f in "$apps"/sanity/*.c* "$apps"/d3d/*.cpp; do
		n=$(basename "${f%.*}") g=$(basename "$(dirname "$f")")
		cp "$vendor/wine-tests/$g/${a%:*}/$n.exe" "$work/apps/${a#*:}/"
	done
	cp "$vendor/wine-tests/d3d/${a%:*}/cube10.exe" "$work/apps/${a#*:}/" # cube11.cpp's other
done
cp "$vendor/wine-tests/apps/imgui/x86_64/imgui-dx11.exe" "$work/apps/x64/"
tar -xzOf "$vendor/downloads/imgui-1.93.1.tar.gz" imgui-1.93.1/LICENSE.txt >"$work/apps/LICENSE.imgui"
chmod 755 "$work"/apps/*/*.exe
chmod 755 "$work/apps" "$work"/apps/*/ && chmod 644 "$work/apps/LICENSE.imgui"
tar -C "$work" --format=ustar --sort=name --mtime=@1798243200 --owner=0 --group=0 --numeric-owner -cf - apps | gzip -9n >"$work/out"
mv "$work/out" "$out" && echo "$key" >"$out.key"
echo "[wine-programs] $out: $(stat -c %s "$out") bytes, $(sha256sum "$out" | cut -c1-16)"
