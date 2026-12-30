#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#
# Downloads the third-party programs of MANIFEST.md, pinned by sha256, and
# unpacks each into its own directory, vendor/wine-tests/apps/NAME:
#   fetch.sh [NAME...]
# They are other people's programs: run them under Wine only, with
# OTHER=1 host.sh (as another user, who cannot write to your files; the network
# stays reachable), and do not publish the demos marked "no licence text" in
# the manifest.
set -euo pipefail
cd "$(dirname "$0")"
root=$(cd ../../.. && pwd)
downloads=$root/vendor/downloads
apps=$root/vendor/wine-tests/apps
. ./toolchain.sh
want=" ${*:-all} "

app() {   # app NAME SUBDIR SHA256 FILE URL [-j] [unzip's file patterns...]
    local name=$1 sub=$2 sha=$3 file=$4 url=$5
    shift 5
    local opts=-qo
    if [ "${1:-}" = -j ]; then opts=-qoj; shift; fi   # without directories
    case $want in *" all "*|*" $name "*) ;; *) return 0 ;; esac
    fetch "$sha" "$file" "$url"
    mkdir -p "$apps/$name/$sub"
    unzip $opts "$downloads/$file" "$@" -d "$apps/$name/$sub"
    echo "$name/$sub"
}

app chocolate-doom i686 240909f7d161dbc71793dc79bb3e43100bf6cee5a2e3fcf8d1b2451fc47ff1ee chocolate-doom-3.1.0-win32.zip \
    https://github.com/chocolate-doom/chocolate-doom/releases/download/chocolate-doom-3.1.0/chocolate-doom-3.1.0-win32.zip
app chocolate-doom x86_64 58c34c61ae954493fce5ff01fd553898240a0de25658aa97b43ac9510c49581f chocolate-doom-3.1.1-win64.zip \
    https://github.com/chocolate-doom/chocolate-doom/releases/download/chocolate-doom-3.1.1/chocolate-doom-3.1.1-win64.zip
app chocolate-doom data 3f9b264f3e3ce503b4fb7f6bdcb1f419d93c7b546f4df3e874dd878db9688f59 freedoom-0.13.0.zip \
    https://github.com/freedoom/freedoom/releases/download/v0.13.0/freedoom-0.13.0.zip -j '*/freedoom1.wad' '*/COPYING.txt'
app fteqw i686 f661a1960b243bfd736e862fbde5e075b4366232427be2da964762ce4625b77e fteqw-win32-c781d13.zip \
    https://github.com/fte-team/fteqw/releases/download/2025-09-27/fteqw-win32-c781d13.zip fteqw.exe
app fteqw x86_64 7da75f5f6a64ee8f988507bccb0081d58e119947b3132d583273840c19cc3fa9 fteqw-win64-c781d13.zip \
    https://github.com/fte-team/fteqw/releases/download/2025-09-27/fteqw-win64-c781d13.zip fteqw64.exe
app fteqw data 428e736b2f01d953e09a08c60bee975bdc4a0ac2219e97fa095c8af41754da83 librequake-0.09-beta-lite.zip \
    https://github.com/lavenderdotpet/LibreQuake/releases/download/v0.09-beta/lite.zip -x '*/music/*' '*/branding/*'
app irrlicht . effb7beed3985099ce2315a959c639b4973aac8210f61e354475a84105944f3d irrlicht-1.8.5.zip \
    https://downloads.sourceforge.net/irrlicht/irrlicht-1.8.5.zip 'irrlicht-1.8.5/bin/Win32-VisualStudio/*' 'irrlicht-1.8.5/media/*' '*/readme.txt'
app fr08 i686 12a3a2099555c31f7235aea409ede4b648b1f4e98b5cdc00fad002f084c543cc fr08_final.zip \
    https://files.scene.org/get/demos/groups/farb-rausch/fr08_final.zip
app kkrieger i686 0de0b9abafd78cf7f57fb264c7136ace52b2653f5c675574d0f10eda0a654c9f kkrieger-beta.zip \
    https://files.scene.org/get/demos/groups/farb-rausch/kkrieger-beta.zip
app debris i686 7cb0ffda6588166ed857bb18cba6329892563e55c63278848969751095cb7eed fr-041_debris.zip \
    https://files.scene.org/get/parties/2007/breakpoint07/demo/fr-041_debris.zip
app chaostheory i686 b338ee63997fa59aaf9f3a2a7e70d0c49bf80d1a61c28001735fb646573e2956 cns_ct.zip \
    'https://conspiracy.hu/get/21/cns!ct.zip'
app elevated i686 2a650b0b0f7ae16362d5edf0ea0610a156c2e773b70c7362a5e5a5f976fafabe rgba_tbc_elevated_2016.zip \
    https://files.scene.org/get/parties/2009/breakpoint09/in4k/rgba_tbc_elevated_2016.zip
app fermi i686 507d459a785bd526a655894ff18e6d0152d20c33b31a215e1f9de2c9b51c9746 hg_fermi-paradox-20161105.zip \
    https://files.scene.org/get/parties/2016/revision16/pc_64k_intro/hg_fermi-paradox-20161105.zip -x '*.png'
