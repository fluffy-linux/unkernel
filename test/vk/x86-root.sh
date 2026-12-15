#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# An ext4 disk with a minimal amd64 Debian (trixie) root for x86-64 Vulkan
# programs on the x86 front end (branch x86-exp; .agents/x64.md): glibc,
# libstdc++, the Vulkan loader, vulkan-tools, libudev (SDL 2's joystick
# code crashes at SDL_Init without it), the ICD built for x86-64 glibc
# (/usr/lib/kw/libvulkan_kw.so and its manifest), a user "user" (uid 1000)
# and /usr/bin/runas (setgid/setuid 1000, then exec: Unreal Engine refuses
# root). With GAMEDIR its contents go to /game (owned by uid 1000).
# x86-game-check.mjs boots it.
#
#   test/vk/x86-root.sh [OUT.ext4] [GAMEDIR]
#
# Default OUT: $KW_BUILD/vk/x86-root.ext4. Needs curl, xz, ar, mkfs.ext4
# and zig (kernel/tools/env.sh); downloads about 20 MB from deb.debian.org.
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
. "$root/kernel/tools/env.sh"
need_zig
out="${1:-$build/vk/x86-root.ext4}"
game="${2:-}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mirror=https://deb.debian.org/debian
r="$work/root"
mkdir -p "$r" "$work/debs"
curl -fsSL "$mirror/dists/trixie/main/binary-amd64/Packages.xz" | xz -d >"$work/Packages"
# the packages and their Depends/Pre-Depends (first alternative), as pool paths
python3 -I - "$work/Packages" libc6 libgcc-s1 libstdc++6 libvulkan1 vulkan-tools libudev1 >"$work/list" <<'PY'
import re, sys
pk = {}
for blk in open(sys.argv[1], encoding="utf-8").read().split("\n\n"):
    m = re.search(r"^Package: (.+)$", blk, re.M)
    f = re.search(r"^Filename: (.+)$", blk, re.M)
    deps = [alt.split("|")[0].strip().split(" ")[0].split(":")[0]
            for d in re.finditer(r"^(?:Pre-)?Depends: (.+)$", blk, re.M) for alt in d.group(1).split(",")]
    if m and f:
        pk[m.group(1)] = (f.group(1), deps)
seen, todo = set(), sys.argv[2:]
while todo:
    p = todo.pop()
    if p in seen or p not in pk:
        continue
    seen.add(p)
    todo += pk[p][1]
print("\n".join(sorted(pk[p][0] for p in seen)))
PY
while read -r f; do
	d="$work/debs/$(basename "$f")"
	curl -fsSL -o "$d" "$mirror/$f"
	(cd "$work/debs" && ar x "$d" && tar -xf data.tar.* -C "$r" && rm -f data.tar.* control.tar.* debian-binary)
done <"$work/list"
ln -sfn usr/lib "$r/lib"
ln -sfn usr/lib64 "$r/lib64"
ln -sfn usr/bin "$r/bin"
ln -sfn usr/sbin "$r/sbin"
mkdir -p "$r"/{dev,proc,sys,tmp,run,game,home/user} "$r/usr/lib/kw" "$r/usr/share/vulkan/icd.d"
chmod 1777 "$r/tmp"
printf 'root:x:0:0:root:/root:/bin/sh\nuser:x:1000:1000:user:/home/user:/bin/sh\n' >"$r/etc/passwd"
printf 'root:x:0:\nuser:x:1000:\n' >"$r/etc/group"
# the ICD for x86-64 glibc, as vk/icd/build.sh builds the guest's
. "$root/vk/headers.sh"
vk_headers "$work/inc"
"$zig" cc -target x86_64-linux-gnu.2.36 -O2 -g0 -fPIC -fvisibility=hidden -I "$work/inc" -D_GNU_SOURCE -s \
	-shared -Wl,-soname,libvulkan_kw.so -o "$r/usr/lib/kw/libvulkan_kw.so" \
	"$root/vk/icd/icd.c" "$root/vk/icd/link.c" "$root/vk/icd/spirv.c" "$root/vk/icd/wsi.c" -lpthread -ldl -lm
cat >"$r/usr/share/vulkan/icd.d/kw_icd.json" <<JSON
{
    "file_format_version": "1.0.0",
    "ICD": {
        "library_path": "/usr/lib/kw/libvulkan_kw.so",
        "api_version": "1.0.314"
    }
}
JSON
cat >"$work/runas.c" <<'C'
#include <grp.h>
#include <stdio.h>
#include <unistd.h>
int main(int argc, char **argv) {
	if (argc < 2) return 2;
	if (setgroups(0, 0) || setgid(1000) || setuid(1000)) { perror("runas"); return 1; }
	execv(argv[1], argv + 1);
	perror("runas: exec");
	return 127;
}
C
"$zig" cc -target x86_64-linux-musl -static -Os -s -o "$r/usr/bin/runas" "$work/runas.c"
[ -n "$game" ] && cp -a "$game/." "$r/game/"
mb=$(( $(du -sm "$r" | cut -f1) * 3 / 2 + 64 ))
mkdir -p "$(dirname "$out")"
rm -f "$out.tmp"
truncate -s "${mb}M" "$out.tmp"
mkfs.ext4 -q -F -d "$r" -E root_owner=0:0 "$out.tmp"
for p in /game /home/user; do
	debugfs -w -R "set_inode_field $p uid 1000" "$out.tmp" >/dev/null 2>&1
	debugfs -w -R "set_inode_field $p gid 1000" "$out.tmp" >/dev/null 2>&1
done
mv "$out.tmp" "$out"
echo "$out: ${mb} MiB"
