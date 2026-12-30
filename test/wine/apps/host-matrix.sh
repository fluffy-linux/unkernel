#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Runs our own programs under this machine's Wine and prints one line each:
#   host-matrix.sh [RENDERER...]     (gl vk dxvk; ONLY=pattern, ARCHS="i686 x86_64")
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tests=$here/../../../vendor/wine-tests
log=$(mktemp)
trap 'rm -f "$log"' EXIT
for mode in "${@:-gl vk dxvk}"; do for mode in $mode; do for arch in ${ARCHS:-i686 x86_64}; do
    while read -r group cmd; do
        [ -n "$group" ] || continue
        [[ "$group/$cmd" =~ ${ONLY:-.} ]] || continue
        read -r exe args <<<"$cmd"
        rc=0
        # shellcheck disable=SC2086
        SECS=${SECS:-60} "$here/host.sh" "$mode" "$tests/$group/$arch/$exe.exe" $args >"$log" 2>/dev/null </dev/null || rc=$?
        echo "$mode $arch $cmd: exit $rc: $(tr -d '\r' <"$log" | grep -a -E 'fps|check|FAIL|SKIP|summary|PASS$' | cut -d: -f2- | paste -sd';')"
    done <<'LIST'
sanity hello
sanity threads
sanity files
sanity seh
sanity gdi --frames 5
d3d cube8 --frames 60
d3d cube9 --frames 60
d3d cube9 --frames 60 --sm3
d3d cube9 --frames 60 --ff
d3d cube9 --frames 60 --ex
d3d cube10 --frames 60
d3d cube11 --frames 60
d3d cube11 --frames 60 --flip
d3d cube11 --frames 60 --fl 9_1
d3d cube12 --frames 60
d3d cube12 --frames 60 --dxil
d3d cubegl --frames 60
d3d cubevk --frames 60
d3d cubedd --frames 60
probes probe9
probes probe9 --only present_and_reset
probes probe11
probes probe12
probes modes
probes hlslrt
LIST
done; done; done
