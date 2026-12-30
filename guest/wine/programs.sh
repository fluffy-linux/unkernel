#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# The Windows programs of the page's Wine apps (web/src/apps/wine.ts), built
# from source with the pinned llvm-mingw (84 MB to download, once):
# vendor/build/wine/wine-programs.bin, which the page's build takes from there
# (web/scripts/kernel.ts) and the page unpacks beside Wine as /opt/wine/apps:
#   apps/{arm64,x64,x86}/   test/wine/apps/'s sanity and d3d programs
#   apps/x64/imgui-dx11.exe Dear ImGui's Direct3D 11 example (MIT)
#   guest/wine/programs.sh
# A tar.gz, not named so: some servers send a .gz as a file that the browser
# is to unpack. The same bytes for the same sources and tools (gzip's own
# version can tell).
set -euo pipefail
. "$(dirname "$0")/../../kernel/tools/env.sh"
apps=$root/test/wine/apps out=$build/wine/wine-programs.bin
ONLY="sanity d3d" "$apps/build.sh"
ONLY=directx11 "$apps/build-apps.sh" x86_64

mkdir -p "$build/wine"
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
find "$work/apps" -name '*.exe' -exec chmod 755 {} +
chmod 755 "$work/apps" "$work"/apps/*/ && chmod 644 "$work/apps/LICENSE.imgui"
tar -C "$work" --format=ustar --sort=name --mtime=@1798243200 --owner=0 --group=0 --numeric-owner -cf - apps | gzip -9n >"$work/out"
mv "$work/out" "$out"
echo "[wine-programs] $out: $(stat -c %s "$out") bytes, $(sha256sum "$out" | cut -c1-16)"
