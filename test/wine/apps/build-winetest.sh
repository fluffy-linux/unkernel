#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Builds the Direct3D conformance tests of Wine 11.0 (LGPL-2.1-or-later) as
# Windows programs, into vendor/wine-tests/probes/ARCH/winetest. winehq.org
# has no prebuilt ones for a release. Needs flex, bison, and a host gcc.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
. "$here/toolchain.sh"

commit=db11d0fe6a169c457e23d007e20404643d067aa8   # wine-11.0
src=$root/vendor/src/wine-tests-src
build=$root/vendor/build/wine-apps/wine-build
if [ ! -d "$src/.git" ]; then
    git clone -q --depth 1 --branch wine-11.0 https://gitlab.winehq.org/wine/wine.git "$src"
fi
[ "$(git -C "$src" rev-parse HEAD)" = $commit ] || { echo "$src is not at $commit" >&2; exit 1; }

export PATH=$llvm/bin:$PATH
mkdir -p "$build"
cd "$build"
[ -f Makefile ] || "$src/configure" -q --enable-archs=i386,x86_64,aarch64 --without-x --without-freetype \
    --without-wayland --without-vulkan --without-opengl --disable-winetest
for pair in i386:i686 x86_64:x86_64 aarch64:aarch64; do
    a=${pair%:*} out=$root/vendor/wine-tests/probes/${pair#*:}/winetest
    mkdir -p "$out"
    tests=(d3d8 d3d9 d3d10core d3d11 d3d12 ddraw dxgi d3dcompiler_43 d3dcompiler_47)
    for d in "${tests[@]}"; do
        make -s -j"$(nproc)" "dlls/$d/tests/$a-windows/${d}_test.exe"
        llvm-strip -o "$out/${d}_test.exe" "dlls/$d/tests/$a-windows/${d}_test.exe"
    done
    echo "${pair#*:}: ok"
done
