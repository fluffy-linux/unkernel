#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Runs one program under this machine's Wine on an X server of its own, for
# reference results:
#   host.sh RENDERER program.exe [args...]
# RENDERER: gl (wined3d on OpenGL), vk (wined3d on Vulkan), dxvk (DXVK and
# vkd3d-proton). KW_GPU: a pattern of the Vulkan driver to use (radeon, the
# default, or lvp). SHOT=f.png takes a picture of the screen after SHOT_AT
# (default 8) seconds. SECS: stop it after so long (default 180).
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
export WINEPREFIX=$base/$mode WINEDEBUG=${WINEDEBUG:--all} WINEDLLOVERRIDES='mscoree,mshtml=;winemenubuilder.exe=d'
export VK_DRIVER_FILES=${VK_DRIVER_FILES:-$(ls /usr/share/vulkan/icd.d/*"${KW_GPU:-radeon}"*.json | paste -sd:)}
mkdir -p "$base"
exec {lock}> "$base/$mode.lock"   # one at a time per prefix
flock "$lock"

if [ ! -f "$WINEPREFIX/.kw-ready" ]; then
    DISPLAY='' wineboot -i >/dev/null 2>&1
    case $mode in
    vk) wine reg add 'HKCU\Software\Wine\Direct3D' /v renderer /d vulkan /f >/dev/null ;;
    dxvk)
        fetch 18798917339c189a6b310f7f72a52fb85bbffc3b2c947b7934b5d271e522405c dxvk-3.2.1.tar.gz \
            https://github.com/doitsujin/dxvk/releases/download/v3.2.1/dxvk-3.2.1.tar.gz
        fetch 48c7bec7ce0846d045d97998a66a9d1a34bc7643ef6dae75a3cb81e810d08d9b vkd3d-proton-3.2.tar.zst \
            https://github.com/HansKristian-Work/vkd3d-proton/releases/download/v3.2/vkd3d-proton-3.2.tar.zst
        tar -xzf "$downloads/dxvk-3.2.1.tar.gz" -C "$base"
        tar --zstd -xf "$downloads/vkd3d-proton-3.2.tar.zst" -C "$base"
        cp "$base"/dxvk-3.2.1/x64/*.dll "$base"/vkd3d-proton-3.2/x64/*.dll "$WINEPREFIX/drive_c/windows/system32/"
        cp "$base"/dxvk-3.2.1/x32/*.dll "$base"/vkd3d-proton-3.2/x86/*.dll "$WINEPREFIX/drive_c/windows/syswow64/"
        for d in d3d8 d3d9 d3d10core d3d11 dxgi d3d12 d3d12core; do
            wine reg add 'HKCU\Software\Wine\DllOverrides' /v $d /d native /f >/dev/null
        done ;;
    esac
    wineserver -w
    touch "$WINEPREFIX/.kw-ready"
fi

# DISPLAY_KIND: gpu (a rootful Xwayland in a headless weston: DRI3, which RADV
# and radeonsi need) or xvfb (software only).
kind=${DISPLAY_KIND:-gpu}
pids=()
trap 'wineserver -k 2>/dev/null; kill "${pids[@]}" 2>/dev/null; true' EXIT
exec {fd}<> <(:)
if [ "$kind" = gpu ]; then
    run=$(mktemp -d)
    export XDG_RUNTIME_DIR=$run
    weston --backend=headless --renderer=gl --width=1100 --height=850 --socket=kw --no-config --idle-time=0 >"$run/weston.log" 2>&1 &
    pids+=($!)
    for _ in {1..100}; do [ -S "$run/kw" ] && break; sleep .05; done
    WAYLAND_DISPLAY=kw Xwayland -displayfd "$fd" -geometry "${SCREEN:-1024x768}" -nolisten tcp >"$run/xwayland.log" 2>&1 &
else
    Xvfb -displayfd "$fd" -screen 0 "${SCREEN:-1024x768}x24" -nolisten tcp >/dev/null 2>&1 &
fi
pids+=($!)
read -r -t 20 -u "$fd" n || { echo "host.sh: no X server" >&2; exit 125; }
export DISPLAY=:$n DXVK_LOG_LEVEL=${DXVK_LOG_LEVEL:-none} VKD3D_DEBUG=${VKD3D_DEBUG:-none}
if [ -n "${SHOT:-}" ]; then (sleep "${SHOT_AT:-8}"; import -window root "$SHOT") & fi
cd "$(dirname "$exe")"
rc=0
timeout -k 5 "${SECS:-180}" wine "$exe" "$@" || rc=$?
exit $rc
