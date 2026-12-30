#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Builds the smoke test's PE programs with Zig's mingw-w64 into
# $KW_BUILD/wine/pe/{i386,x86_64,aarch64}/.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/../../../kernel/tools/env.sh"
need_zig
for a in x86:i386 x86_64:x86_64 aarch64:aarch64; do
	o="$build/wine/pe/${a#*:}"
	mkdir -p "$o"
	for p in kwhello kwwindow kwd3d; do
		"$zig" cc -target "${a%:*}-windows-gnu" -O2 -s -w -o "$o/$p.exe" "$here/$p.c" -lgdi32 -luser32 -luuid
	done
done
ls -l "$build"/wine/pe/*/*.exe
