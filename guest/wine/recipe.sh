#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# How the page makes its Wine (web/src/apps/wine.ts, .agents/wine.md, On the
# page) out of the upstream archives: web/src/apps/wine/recipe.json and id.ts,
# both in git. This makes the tree the page is to end up with, from the pinned
# archives (test/wine/pins.sh; 692 MB, into vendor/downloads/wine), and
# upstream.py describes it. Run it after any change to what is below, to a pin
# or a fix there, or to a kw-* script it takes from test/wine/:
#   guest/wine/recipe.sh
#
# The tree holds a cut-down GE-Proton for arm64 (test/wine/pins.sh; arm64 Wine,
# x86-64 and i386 programs through FEX's DLLs), without what DROP lists
# below, mostly Steam's helpers, media, browser engine and old DirectX
# helper DLLs:
#   proton-arm64/files/    Wine
#   proton-arm64/prefix/   its default prefix, the links absolute, so that a
#                          new prefix is one cp (kw-wine-env)
#   dxvk-1/                DXVK 1.10.3 (kw-dxvk)
#   bin/                   kw-wine, kw-wine-env, kw-dxvk (test/wine/)
# Our own programs for it are not here, but in programs.sh's archive.
set -euo pipefail
. "$(dirname "$0")/../../kernel/tools/env.sh"
. "$root/test/wine/pins.sh"

# Left out of both the arm64 and the i386 DLLs (names in lib/wine/ARCH-windows).
DROP='
lsteamclient.* vrclient* wineopenxr.* winsqlite3.* winedbg.* protontts.*
mshtml.* ieframe.* ieproxy.* jscript.* vbscript.* dhtmled.* msscript.*
msxml.dll msxml2.* msxml4.* msxml6.* winemidisynth.* dmsynth.* mscoree.* dxdiag*
d3dx9_2[4-9].* d3dx9_3[0-9].* d3dx9_4[0-2].* d3dx10_3?.* d3dx10_4[0-2].* d3dx11_42.*
d3dcompiler_3[3-8].* d3dcompiler_4[0-26].* xactengine* x3daudio1_[0-6].* xapofx1_[1-4].*
xaudio2_[0-6].* xaudio2_8.* xinput9_* msvcp70.* msvcr70.* msvcp71.* msvcr71.* msvcrtd.* msvcirt.*
atl80.* atl90.* atl110.* *_app.dll wmp.* wmvcore.* wmvdecod.* wmadmod.* wmasf.* winedmo.*
mfplay.* mfsrcsnk.* mfasfsrcsnk.* mfmp4srcsnk.* mfh264enc.* mfmediaengine.* mfwmaaec.*
evr.* quartz.* qcap.* qedit.* qasf.* qdvd.* amstream.* msmpeg2vdec.* msauddecmft.* l3codec* mp3dmod.* colorcnv.* resampledmo.* vidreszr.* msvproc.* msvdsp.*
ir50_32.* iccvid.* iyuv_32.* mpg4c32.* wmphoto.* sapi.* windows.media.speech.*
dplay* dpnet* dpnh* dpnlobby.* dpnsvr.* dpvoice.* dpvsetup.* dpwsockx.* dx8vb.* dsdmo.*
msado15.* msdasql.* msdaps.* oledb32.* webservices.* wpcap.* winscard.* wbem* wmi*
wiaservc.* sane.* gphoto2.* twain* sti.* inetcomm.* msoe* oleview.* iexplore.* wuap* qmgr.* bits*
amd_ags_x64.* amdxc* atiadlxx.* atidxx64.* nv* openvr_api* opencl.* localspl.* wineps.* wsnmp32.*
winebth.* windows.devices.bluetooth.* mmcndmgr.* comsvcs.* diasymreader.* dbgeng.* infosoft.*
hvsimanagementapi.* wineusb.* fxsapi.* faultrep.* icu*.dll
*16 krnl386* winevdm.* wow32.* w32skrnl.* winhlp32.* unicows.* d3drm.* dmime.* dmstyle.* dmloader.* dmcompos.* dmscript.* dmband.* dmusic*.dll dswave.*
dsquery.* objsel.* dsuiext.* adsldp* activeds.* gameux.* hhctrl.* itss.* inseng.* rsx.* opcservices.*
wldap32.* hnetcfg.* netcfgx.* prntvpt.* schedsvc.* taskschd.* mstask.* wsdapi.* mciqtz32.* appxdeployment*
'
# Unix libraries the same way.
DROP_UNIX='lsteamclient.so vrclient*.so wineopenxr.so winedmo.so protontts.so windows.media.speech.so
winepipewire.so winscard.so wpcap.so wineusb.so winebth.so opencl.so odbc32.so amd_ags_x64.so localspl.so wineps.so qcap.so netapi32.so'

say() { echo "[wine-recipe] $*"; }
work=$(mkdir -p "$build/wine" && mktemp -d "$build/wine/recipe.XXXXXX")
trap 'rm -rf "$work"' EXIT
get() { # get NAME: the pinned archive's file
	local name sum url
	read -r name sum url < <(grep "^$1 " <<<"$WINE_PINS")
	fetch_verified "$url" "$vendor/downloads/wine/$(basename "$url")" "$sum" >&2
	echo "$vendor/downloads/wine/$(basename "$url")"
}

say "GE-Proton arm64"
tree=$work/tree w=$tree/proton-arm64/files
mkdir -p "$work/src" "$w/lib/wine" "$w/share"
tar -xf "$(get proton-arm64)" -C "$work/src" --strip-components=1 --wildcards \
	'*/files/bin*' '*/files/lib/wine/aarch64-*' '*/files/lib/wine/i386-windows' '*/files/share/wine/fonts' \
	'*/files/share/wine/nls' '*/files/share/wine/wine.inf' '*/files/share/wine/winmd' '*/files/share/fex-emu' '*/files/share/default_pfx_arm64' '*/LICENSE*'
wine_fix proton-arm64 "$work/src"
s=$work/src/files
mv "$s"/bin* "$w/"
mv "$s"/lib/wine/* "$w/lib/wine/"
mv "$s/share/wine" "$s/share/fex-emu" "$w/share/"
cp "$work/src"/LICENSE* "$tree/proton-arm64/"
rm -f "$w"/lib/wine/*/*.a "$w/share/wine/fonts/msyh.ttf" "$w"/bin*/xrandr
set -f
for a in aarch64-windows i386-windows; do
	for p in $DROP; do
		set +f
		rm -f "$w/lib/wine/$a"/$p
		set -f
	done
done
for p in $DROP_UNIX; do
	set +f
	rm -f "$w/lib/wine/aarch64-unix"/$p
	set -f
done
set +f

say "prefix"
pfx=$tree/proton-arm64/prefix
mv "$s/share/default_pfx_arm64" "$pfx"
rm -rf "$pfx/drive_c/windows/Microsoft.NET"
find "$pfx" -type l | while read -r l; do
	t=$(readlink "$l")
	case $t in
	*/lib/wine/*)
		f=${t##*/lib/wine/}
		if [ -e "$w/lib/wine/$f" ]; then ln -sfn "/opt/wine/proton-arm64/files/lib/wine/$f" "$l"; else rm "$l"; fi
		;;
	esac
done
# A file that Wine's own tree or system32 has too (the NLS tables) is a link.
python3 - "$w" "$pfx" <<'EOF'
import hashlib, os, sys
w, pfx = sys.argv[1:]
def files(top):
    for d, _, names in os.walk(top):
        for n in sorted(names):
            p = os.path.join(d, n)
            if not os.path.islink(p) and os.path.getsize(p) >= 1024:
                yield p, hashlib.sha256(open(p, "rb").read()).digest()
have = {h: "/opt/wine/proton-arm64/files/" + os.path.relpath(p, w) for p, h in files(w)}
wow = os.path.join(pfx, "drive_c/windows/syswow64")
sys32 = {h: p for p, h in files(os.path.join(pfx, "drive_c/windows/system32"))}
for p, h in files(pfx):
    t = have.get(h) or (os.path.relpath(sys32[h], os.path.dirname(p)) if h in sys32 and p.startswith(wow) else None)
    if t:
        os.remove(p)
        os.symlink(t, p)
EOF
# No USB or Bluetooth drivers in the image: no service for them either.
awk -v RS= -v ORS='\n\n' '!/^\[System\\\\ControlSet001\\\\Services\\\\wine(bth|usb)[\\\]]/' "$pfx/system.reg" >"$work/system.reg"
mv "$work/system.reg" "$pfx/system.reg"
mkdir -p "$pfx/dosdevices"
ln -sfn ../drive_c "$pfx/dosdevices/c:"
ln -sfn / "$pfx/dosdevices/z:"
# Every file gets this time in the image, wine.inf too, which Wine compares
# with the prefix's stamp: another one means a wineboot update at the start.
epoch=1798243200
echo $epoch >"$pfx/.update-timestamp"

say "DXVK, tools"
mkdir -p "$tree/dxvk-1" "$tree/bin"
tar -xf "$(get dxvk-1)" -C "$tree/dxvk-1" --strip-components=1
for t in kw-wine kw-wine-env kw-dxvk; do install -m 755 "$root/test/wine/$t" "$tree/bin/$t"; done
chmod -R u+w,go+rX "$tree"
du -sm --apparent-size "$tree"/*

d=$root/web/src/apps/wine
mkdir -p "$d"
pins=()
for n in proton-arm64 dxvk-1; do
	url=$(awk -v n=$n '$1 == n { print $3 }' <<<"$WINE_PINS")
	pins+=("$url=$(get $n)")
done
python3 -I "$root/guest/wine/upstream.py" "$tree" "$d/recipe.json" "$epoch" "${pins[@]}"
id=$(sed -n '1s/^{"id":"\([0-9a-f]*\)".*/\1/p' "$d/recipe.json")
bytes=$(python3 -I -c 'import json, sys; print(sum(r[1] for a in json.load(open(sys.argv[1]))["archives"] for r in a["ranges"]))' "$d/recipe.json")
printf '%s\n' '// SPDX-License-Identifier: MIT' '// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>' \
	"// recipe.json's id and size, so that the page knows them without loading the recipe (guest/wine/recipe.sh)." "export const WINE_ID = \"$id\";" "/** The bytes it downloads. */" "export const WINE_BYTES = $bytes;" >"$d/id.ts"
