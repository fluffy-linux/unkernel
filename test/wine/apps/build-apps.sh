#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Builds other projects' small demos from pinned sources, for i686, x86_64 and
# aarch64: Dear ImGui's Win32 examples (MIT) and vkd3d's Direct3D 12 demos
# (LGPL-2.1-or-later; gears.c MIT), into vendor/wine-tests/apps.
#   build-apps.sh [ARCH...]
# ONLY=directx11 (or another example's name) in the environment: that ImGui
# example and no vkd3d. Reproducible, as build.sh.
# The ImGui examples gain one thing: with KW_FRAMES=N in the environment they
# leave after N frames, printing their rate.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../../.. && pwd)
. ./toolchain.sh
work=$root/vendor/build/wine-apps
apps=$root/vendor/wine-tests/apps
mkdir -p "$work"
fetch ab054563b427b32d3096a1bd975813d355aaabecfeb537f13cfda9d1dedfe2af imgui-1.93.1.tar.gz \
    https://github.com/ocornut/imgui/archive/refs/tags/v1.93.1.tar.gz
[ -n "${ONLY:-}" ] || fetch bc61cb9e84d5045cbcaffbdd707940d399d8bf62874663dfe5809a0bfb87e9b6 vkd3d-1.17.tar.xz \
    https://dl.winehq.org/vkd3d/source/vkd3d-1.17.tar.xz
im=$work/imgui-1.93.1 vk=$work/vkd3d-1.17
[ -d "$im" ] || tar -xf "$downloads/imgui-1.93.1.tar.gz" -C "$work"
[ -n "${ONLY:-}" ] || [ -d "$vk" ] || tar -xf "$downloads/vkd3d-1.17.tar.xz" -C "$work"

for arch in "${@:-i686 x86_64 aarch64}"; do for arch in $arch; do
    cxx="$llvm/bin/$arch-w64-mingw32-clang++ -O2 -s -static -Wl,--no-insert-timestamp -ffile-prefix-map=$root/= -w"
    mkdir -p "$apps/imgui/$arch"
    for ex in 'directx9 dx9 -ld3d9' 'directx10 dx10 -ld3d10 -ldxgi -ld3dcompiler' 'directx11 dx11 -ld3d11 -ldxgi -ld3dcompiler' \
        'directx12 dx12 -ld3d12 -ldxgi -ld3dcompiler' 'opengl3 opengl3 -lopengl32'; do
        read -r dir backend libs <<<"$ex"
        [ "${ONLY:-$dir}" = "$dir" ] || continue
        src=$work/imgui-main-$dir.cpp
        sed -e 's|100, 100, (int)(1280 . main_scale), (int)(800 . main_scale)|20, 20, 960, 680|' -e 's|while (!done)|for (int kw_n = 0; !done \&\& kw_more(kw_n); kw_n++)|' -e '1i\
#include <windows.h>\
#include <stdio.h>\
#include <stdlib.h>\
static bool kw_more(int n) {\
    static const char *e = getenv("KW_FRAMES");\
    static int max = e ? atoi(e) : 0;\
    static ULONGLONG start = GetTickCount64();\
    if (!max || n < max) return true;\
    double s = (GetTickCount64() - start) / 1000.0;\
    printf("imgui: %d frames in %.2f s, fps %.1f\\nimgui: PASS\\n", n, s, n / (s > 0 ? s : 1));\
    return false;\
}' "$im/examples/example_win32_$dir/main.cpp" > "$src"
        # shellcheck disable=SC2086
        $cxx -std=c++20 -DUNICODE -D_UNICODE -I"$im" -I"$im/backends" -o "$apps/imgui/$arch/imgui-$backend.exe" "$src" "$im"/imgui*.cpp \
            "$im/backends/imgui_impl_win32.cpp" "$im/backends/imgui_impl_$backend.cpp" $libs -ldwmapi -lgdi32 -limm32 -lole32
    done
    [ -z "${ONLY:-}" ] || continue
    cc="$llvm/bin/$arch-w64-mingw32-clang -O2 -s -static -w -std=gnu17 -municode -Wl,--no-insert-timestamp -ffile-prefix-map=$root/= -DVKD3D_CROSSTEST -D_WIN32_WINNT=0x0601"
    mkdir -p "$apps/vkd3d-demos/$arch"
    for d in gears teapot triangle; do
        $cc -I"$vk/demos" -Wa,-I"$vk/demos" -I"$vk/include" -o "$apps/vkd3d-demos/$arch/vkd3d-$d.exe" "$vk/demos/$d.c" -ld3d12 -ldxgi -ldxguid -ld3dcompiler -lgdi32 -luser32
    done
    echo "$arch: ok"
done; done
