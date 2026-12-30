#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# The pinned Wine builds (pins.sh) as a disk for the guest's /opt/wine, made
# on the host so that the guest neither downloads nor unpacks them: an ext4
# file system labelled kwwine. setup.sh mounts it (disk.mjs attaches it).
#
#   test/wine/opt-disk.sh [OUT.ext4]     (default $KW_BUILD/wine/wine-opt.ext4)
#
# Downloads 1.5 GB to vendor/downloads/wine once. Needs curl, xz, zstd,
# mkfs.ext4.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
. "$root/kernel/tools/env.sh"
. "$root/test/wine/pins.sh"
out="${1:-$build/wine/wine-opt.ext4}"
mkdir -p "$(dirname "$out")"
work=$(mktemp -d "$(dirname "$out")/opt.XXXXXX")
trap 'rm -rf "$work"' EXIT
ex=()
set -f
for e in $WINE_EXCLUDES; do ex+=("--exclude=$e"); done
set +f
while read -r name sum url; do
	[ -n "$name" ] || continue
	f="$vendor/downloads/wine/$(basename "$url")"
	fetch_verified "$url" "$f" "$sum"
	mkdir -p "$work/r/$name"
	tar -xf "$f" -C "$work/r/$name" --strip-components=1 "${ex[@]}"
	wine_fix "$name" "$work/r/$name"
done <<<"$WINE_PINS"
mb=$(($(du -sm --apparent-size "$work/r" | cut -f1) * 11 / 10 + 256))
truncate -s "${mb}M" "$out.tmp"
mkfs.ext4 -q -F -L kwwine -m 0 -N 60000 -d "$work/r" -E root_owner=0:0 "$out.tmp"
mv "$out.tmp" "$out"
du -sm "$work"/r/*
echo "$out: $mb MiB"
