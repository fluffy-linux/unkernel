#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Runs one program under this machine's Wine on an X server of its own, for
# reference results:
#   host.sh RENDERER program.exe [args...]
# RENDERER: gl (wined3d on OpenGL), vk (wined3d on Vulkan), dxvk (DXVK and
# vkd3d-proton), kwvk (DXVK 1.10.3 on guest Vulkan's native ICD: 64-bit only,
# vk/icd/build.sh native first, and test/vk/relay.mjs running where KWVK_LINK
# says, tcp:127.0.0.1:10210 by default; no guest, so it is quick). Environment:
#   KW_GPU        a pattern of the Vulkan driver to use: radeon (default), lvp;
#                 VK_DRIVER_FILES, when set, wins
#   DISPLAY_KIND  gpu: a rootful Xwayland in a headless weston, with the DRI3
#                 that RADV and radeonsi need (default); xvfb: software only
#   SHOT=f.png    take a picture of the screen after SHOT_AT (8) seconds
#   SECS          stop it after so long (180)
#   OTHER=1       for downloaded programs: as the user kwtest, on a copy, so it
#                 cannot write to anything of yours (it still has the network,
#                 and reads what every user can read). TOP: the directory to
#                 copy, when it is not the program's own.
#   APPENV        NAME=VALUE... for the program
#   AUDIO=1       a null sound card (pipewire), for demos that crash without
#   KEYS          keys to press (xdotool) after KEYS_AT (5) seconds
# Needs: wine without the wine-dxvk packages, weston, Xwayland, ImageMagick,
# xdotool; pipewire, wireplumber and pactl for AUDIO.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
. "$here/toolchain.sh"

# Fedora's wine-dxvk package replaces the 64-bit d3d*.dll and dxgi.dll: with it
# gl and vk would test DXVK.
if [[ "$(readlink -f /usr/lib64/wine-wow64/wine/x86_64-windows/dxgi.dll)" = *dxvk* ]]; then
    echo "host.sh: remove the wine-dxvk packages first" >&2
    exit 125
fi

mode=$1 exe=$(realpath "$2")
shift 2
base=$root/vendor/build/wine-apps/host
mkdir -p "$base"
if [ -n "${OTHER:-}" ]; then
    id kwtest >/dev/null 2>&1 || sudo useradd -r -M -d /var/tmp/kwtest -s /usr/sbin/nologin kwtest
    prefixes=/var/tmp/kwtest
    sudo install -d -o kwtest -g kwtest -m 700 $prefixes
    as=(sudo -u kwtest)
else
    prefixes=$base
    as=()
fi
prefix=$prefixes/$mode
exec {lock}> "$base/${OTHER:+other-}$mode.lock"   # one at a time per prefix
flock "$lock"

if [ "$mode" = kwvk ]; then
    icds=$root/vendor/build/vk/native/kw_icd.json
    export KWVK_LINK=${KWVK_LINK:-tcp:127.0.0.1:10210}
    DISPLAY_KIND=${DISPLAY_KIND:-xvfb}
else
    icds=${VK_DRIVER_FILES:-$(ls /usr/share/vulkan/icd.d/*"${KW_GPU:-radeon}"*.json | paste -sd:)}
fi
w() {   # a command in the prefix, as the right user
    "${as[@]}" env HOME="$prefixes" XDG_RUNTIME_DIR="$prefixes" WINEPREFIX="$prefix" WINEDEBUG="${WINEDEBUG:--all}" \
        WINEDLLOVERRIDES='mscoree,mshtml=;winemenubuilder.exe=d' VK_DRIVER_FILES="$icds" DISPLAY="${DISPLAY-}" \
        DXVK_LOG_LEVEL="${DXVK_LOG_LEVEL:-none}" VKD3D_DEBUG="${VKD3D_DEBUG:-none}" "$@" {lock}>&-
}

if ! "${as[@]}" test -f "$prefix/.kw-ready"; then
    DISPLAY='' w wineboot -i >/dev/null 2>&1
    case $mode in
    vk) DISPLAY='' w wine reg add 'HKCU\Software\Wine\Direct3D' /v renderer /d vulkan /f >/dev/null ;;
    kwvk)
        fetch 8d1a3c912761b450c879f98478ae64f6f6639e40ce6848170a0f6b8596fd53c6 dxvk-1.10.3.tar.gz \
            https://github.com/doitsujin/dxvk/releases/download/v1.10.3/dxvk-1.10.3.tar.gz
        tar -xzf "$downloads/dxvk-1.10.3.tar.gz" -C "$base"
        for d in d3d9 d3d10 d3d10_1 d3d10core d3d11 dxgi; do
            "${as[@]}" cp "$base/dxvk-1.10.3/x64/$d.dll" "$prefix/drive_c/windows/system32/"
            DISPLAY='' w wine reg add 'HKCU\Software\Wine\DllOverrides' /v $d /d native /f >/dev/null
        done ;;
    dxvk)
        fetch 18798917339c189a6b310f7f72a52fb85bbffc3b2c947b7934b5d271e522405c dxvk-3.2.1.tar.gz \
            https://github.com/doitsujin/dxvk/releases/download/v3.2.1/dxvk-3.2.1.tar.gz
        fetch 48c7bec7ce0846d045d97998a66a9d1a34bc7643ef6dae75a3cb81e810d08d9b vkd3d-proton-3.2.tar.zst \
            https://github.com/HansKristian-Work/vkd3d-proton/releases/download/v3.2/vkd3d-proton-3.2.tar.zst
        tar -xzf "$downloads/dxvk-3.2.1.tar.gz" -C "$base"
        tar --zstd -xf "$downloads/vkd3d-proton-3.2.tar.zst" -C "$base"
        "${as[@]}" cp "$base"/dxvk-3.2.1/x64/*.dll "$base"/vkd3d-proton-3.2/x64/*.dll "$prefix/drive_c/windows/system32/"
        "${as[@]}" cp "$base"/dxvk-3.2.1/x32/*.dll "$base"/vkd3d-proton-3.2/x86/*.dll "$prefix/drive_c/windows/syswow64/"
        for d in d3d8 d3d9 d3d10core d3d11 dxgi d3d12 d3d12core; do
            DISPLAY='' w wine reg add 'HKCU\Software\Wine\DllOverrides' /v $d /d native /f >/dev/null
        done ;;
    esac
    DISPLAY='' w wineserver -w
    "${as[@]}" touch "$prefix/.kw-ready"
fi

pids=()
trap 'w wineserver -k 2>/dev/null; kill "${pids[@]}" 2>/dev/null; true' EXIT
exec {fd}<> <(:)
if [ "${DISPLAY_KIND:-gpu}" = gpu ]; then
    run=$(mktemp -d)
    XDG_RUNTIME_DIR=$run weston --backend=headless --renderer=gl --width=1300 --height=1050 --socket=kw --no-config --idle-time=0 >"$run/weston.log" 2>&1 {lock}>&- &
    pids+=($!)
    for _ in {1..100}; do [ -S "$run/kw" ] && break; sleep .05; done
    XDG_RUNTIME_DIR=$run WAYLAND_DISPLAY=kw Xwayland -displayfd "$fd" -geometry "${SCREEN:-1024x768}" -nolisten tcp ${OTHER:+-ac} >"$run/xwayland.log" 2>&1 {lock}>&- &
else
    Xvfb -displayfd "$fd" -screen 0 "${SCREEN:-1024x768}x24" -nolisten tcp ${OTHER:+-ac} >/dev/null 2>&1 {lock}>&- &
fi
pids+=($!)
# This machine has no sound card, and some demos crash without one: a null sink.
if [ -n "${AUDIO:-}" ] && command -v pipewire-pulse >/dev/null; then
    "${as[@]}" mkdir -p "$prefixes/pulse"
    for d in pipewire wireplumber pipewire-pulse; do
        "${as[@]}" env HOME="$prefixes" XDG_RUNTIME_DIR="$prefixes" DISPLAY= "$d" >/dev/null 2>&1 {lock}>&- &
        pids+=($!)
        sleep .5
    done
    "${as[@]}" env HOME="$prefixes" XDG_RUNTIME_DIR="$prefixes" pactl load-module module-null-sink sink_name=kwnull >/dev/null || true
fi
read -r -t 20 -u "$fd" n || { echo "host.sh: no X server" >&2; exit 125; }
export DISPLAY=:$n
if [ -n "${SHOT:-}" ]; then (sleep "${SHOT_AT:-8}"; import -window root "$SHOT") {lock}>&- & fi

if [ -n "${KEYS:-}" ]; then (sleep "${KEYS_AT:-5}"; xdotool key $KEYS) {lock}>&- & fi

if [ -n "${OTHER:-}" ]; then
    top=$(realpath "${TOP:-$(dirname "$exe")}")
    copy=$prefixes/run
    sudo rm -rf "$copy"
    sudo cp -r "$top" "$copy"
    sudo chown -R kwtest:kwtest "$copy"
    exe=$copy/${exe#"$top"/}
    dir=$(dirname "$exe")
else
    dir=$(dirname "$exe")
fi
rc=0
# shellcheck disable=SC2086
w env ${APPENV:-} timeout -k 5 "${SECS:-180}" sh -c 'cd "$1" && shift && exec wine "$@"' sh "$dir" "$exe" "$@" || rc=$?
exit $rc
