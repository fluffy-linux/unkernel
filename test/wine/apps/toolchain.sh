# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Sourced by build.sh, shaders.sh and fetch.sh with $root set: pinned
# downloads, and llvm-mingw in $llvm.
downloads=$root/vendor/downloads

fetch() {   # fetch SHA256 FILE URL: into vendor/downloads
    local f=$downloads/$2
    mkdir -p "$downloads"
    if [ ! -f "$f" ]; then
        curl -fsSL --retry 3 --connect-timeout 20 --speed-limit 1000 --speed-time 60 -o "$f.part" "$3"
        echo "$1  $f.part" | sha256sum -c --quiet - || { rm -f "$f.part"; echo "$2: wrong sha256" >&2; return 1; }
        mv "$f.part" "$f"
    else
        echo "$1  $f" | sha256sum -c --quiet -
    fi
}

llvm_name=llvm-mingw-20261215-ucrt-ubuntu-22.04-x86_64
llvm=$root/vendor/toolchain/$llvm_name
if [ ! -x "$llvm/bin/clang" ]; then
    fetch 7f4e94c4c3a22644d55d161c15c3c0cb4aae2373a83af87e460bb8c0af7058be $llvm_name.tar.xz \
        https://github.com/mstorsjo/llvm-mingw/releases/download/20261215/$llvm_name.tar.xz
    # Whole or not there. A host without xz (Vercel's build image) has bsdtar, which needs none.
    rm -rf "$llvm.part" && mkdir -p "$llvm.part"
    if command -v xz >/dev/null; then untar=tar; else untar=bsdtar; fi
    $untar -xf "$downloads/$llvm_name.tar.xz" -C "$llvm.part" --strip-components=1
    rm -rf "$llvm" && mv "$llvm.part" "$llvm"
fi
