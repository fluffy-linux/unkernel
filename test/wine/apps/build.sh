#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Builds the programs here for i686, x86_64 and aarch64 Windows with a pinned
# llvm-mingw, into vendor/wine-tests/{sanity,d3d,probes}/ARCH:
#   build.sh [ARCH...]
# ONLY="GROUP ..." in the environment: those groups only. The same sources and
# toolchain give the same bytes, anywhere and at any time.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../../.. && pwd)
. ./toolchain.sh
vk=$root/vendor/build/wine-apps/Vulkan-Headers-1.4.309
fetch 437925ada160d86ed763d29dcb9318c1bb0d024d7deaf77bc7c170b8eb6b6f10 vulkan-headers-1.4.309.tar.gz \
    https://github.com/KhronosGroup/Vulkan-Headers/archive/refs/tags/v1.4.309.tar.gz
[ -d "$vk" ] || { mkdir -p "${vk%/*}" && tar -xzf "$downloads/vulkan-headers-1.4.309.tar.gz" -C "${vk%/*}"; }
dest=$root/vendor/wine-tests

for arch in "${@:-i686 x86_64 aarch64}"; do for arch in $arch; do
    cc() {   # cc GROUP/NAME SOURCE ARGS...
        local group=${1%/*} out=$dest/${1%/*}/$arch/${1##*/}.exe src=$2
        shift 2
        [[ " ${ONLY:-$group} " == *" $group "* ]] || return 0
        mkdir -p "${out%/*}"
        local drv=clang std=-std=gnu17
        case $src in *.cpp) drv=clang++ std=-std=c++20 ;; esac
        "$llvm/bin/$arch-w64-mingw32-$drv" $std -O2 -s -static -Wl,--no-insert-timestamp -ffile-prefix-map="$root/"= -Wall -Wextra -Wno-missing-field-initializers -Wno-microsoft-exception-spec \
            -D_WIN32_WINNT=0x0a00 -DWINVER=0x0a00 -Ishaders/bytecode -I"$vk/include" -o "$out" "$src" "$@"
    }
    cc sanity/hello sanity/hello.c
    cc sanity/threads sanity/threads.c -lsynchronization
    cc sanity/files sanity/files.c
    cc sanity/x87 sanity/x87.c
    cc sanity/exit sanity/exit.c
    cc sanity/seh sanity/seh.cpp -fms-extensions
    cc sanity/gdi sanity/gdi.c -lgdi32 -luser32
    cc sanity/sound sanity/sound.c -lwinmm -ldsound -lole32 -luuid
    cc d3d/cube8 d3d/cube8.cpp
    cc d3d/cube9 d3d/cube9.cpp -ld3d9
    cc d3d/cube10 d3d/cube11.cpp -DD3D10 -ld3d10 -ldxgi
    cc d3d/cube11 d3d/cube11.cpp -ld3d11 -ldxgi
    cc d3d/cube12 d3d/cube12.cpp -ld3d12 -ldxgi
    cc d3d/cubegl d3d/cubegl.cpp -lopengl32 -lgdi32
    cc d3d/cubevk d3d/cubevk.cpp
    cc d3d/cubedd d3d/cubedd.cpp -lddraw -ldxguid
    cc probes/probe11 probes/probe11.cpp -ld3d11 -ldxgi -Wno-unused-const-variable
    cc probes/probe12 probes/probe12.cpp -ld3d12 -ldxgi -Wno-unused-const-variable
    cc probes/probe9 probes/probe9.cpp -ld3d9 -Wno-unused-const-variable
    cc probes/modes probes/modes.cpp -ld3d11 -ld3d9 -ldxgi
    cc probes/hlslrt probes/hlslrt.cpp -ld3d11 -ldxgi
    echo "$arch: ok"
done; done
