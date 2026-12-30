# SPDX-License-Identifier: MIT
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
# Pinned upstream builds of Wine and its Direct3D layers (.agents/wine.md),
# sourced by opt-disk.sh and guest/wine/recipe.sh (host) and setup.sh (guest). A line is
# NAME SHA256 URL: the archive's one top directory becomes /opt/wine/NAME.
# wow64: one 64-bit Wine that runs 32-bit PE in the new WoW64 mode; amd64:
# the classic pair of a 64-bit and a 32-bit Wine; i386: 32-bit only.
# proton-*: GE-Proton (Valve's Proton with DXVK and vkd3d-proton inside);
# the arm64 one runs x86 PE through FEX's DLLs. dxvk-1: the last DXVK for
# Vulkan 1.1; dxvk-2 and dxvk-3 want Vulkan 1.3.
WINE_PINS='
wow64 39574efa1132c3ca0d5c77dd2eddbe4a49cca0d6cc2c290ff4924493a1c40314 https://github.com/Kron4ek/Wine-Builds/releases/download/11.0/wine-11.0-amd64-wow64.tar.xz
amd64 632f2c8e9150841c26d277000e76b82c425cd4564bfb050780705b9d37b2567f https://github.com/Kron4ek/Wine-Builds/releases/download/11.0/wine-11.0-amd64.tar.xz
i386 025476351cd9c0f76a18e3b65fd9c6a9d8f70215071d179fd78e344590d39c5e https://github.com/Kron4ek/Wine-Builds/releases/download/11.0/wine-11.0-x86.tar.xz
proton-x86_64 7a5212a5ef8329daebd726afa45db6281f8e9d7d7b1f9da17db3020f8c22bff1 https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton11-20/GE-Proton11-20-x86_64.tar.gz
proton-arm64 bc8b7ad6aba1995cd80f232e90b192dba5a56321fa753f6cedcaa60e56da9cb5 https://github.com/GloriousEggroll/proton-ge-custom/releases/download/GE-Proton11-20/GE-Proton11-20-aarch64.tar.gz
dxvk-1 8d1a3c912761b450c879f98478ae64f6f6639e40ce6848170a0f6b8596fd53c6 https://github.com/doitsujin/dxvk/releases/download/v1.10.3/dxvk-1.10.3.tar.gz
dxvk-2 d85ce7c79f57ecd765aaa1b9e7007cb875e6fde9f6d331df799bce73d513ce87 https://github.com/doitsujin/dxvk/releases/download/v2.7.1/dxvk-2.7.1.tar.gz
dxvk-3 18798917339c189a6b310f7f72a52fb85bbffc3b2c947b7934b5d271e522405c https://github.com/doitsujin/dxvk/releases/download/v3.2.1/dxvk-3.2.1.tar.gz
vkd3d-proton 48c7bec7ce0846d045d97998a66a9d1a34bc7643ef6dae75a3cb81e810d08d9b https://github.com/HansKristian-Work/vkd3d-proton/releases/download/v3.2/vkd3d-proton-3.2.tar.zst
'
# What no program needs at run time (headers, manuals, FEX's and Wine's
# debug files, Steam's own helpers), left out of the disk.
WINE_EXCLUDES='*/include */share/man */share/applications *.debug *.a'

# wine_fix NAME DIR: repairs what is wrong in the unpacked build NAME.
# FEX's libarm64ecfex.dll in GE-Proton11-20 is miscompiled: the x87 handlers
# of fsin, fcos, fptan, fpatan, fyl2x and f2xm1 keep a pointer in the stack
# slot where they saved x27, the guest's RBX, so x86-64 programs lose RBX
# (.agents/wine.md). Each `str x1, [sp, #0x10]` and `ldr x8, [sp, #0x10]`
# gets the free slot at 0x58 instead: the second byte 0x0b becomes 0x2f.
# And ProcessTerm, there and in the 32-bit libwow64fex.dll, suspends every
# other thread as the process exits, with FEX's ThreadCreationMutex held: a
# thread that waits for that mutex never stops, and the program hangs. `cbnz w1, end` becomes `b end`, so Wine kills
# the threads as it does without FEX.
wine_fix() {
	[ "$1" = proton-arm64 ] || return 0
	local d="$2/files/lib/wine/aarch64-windows" f o
	if ! sha256sum -c --quiet <<-EOF; then
		a244a0ab965ac606a02372d4d6faaa315323fb158a3f7203bdee7b0ff28a36ed  $d/libarm64ecfex.dll
		dc90f72fc2b71c64a19c977a5dcec84e276965bb01a58faf1ac601837d19f7cc  $d/libwow64fex.dll
	EOF
		echo "wine_fix: not the FEX of GE-Proton11-20: does it still need these?" >&2
		return 1
	fi
	chmod u+w "$d/libarm64ecfex.dll" "$d/libwow64fex.dll"
	f="$d/libarm64ecfex.dll"
	for o in 855549 855645 855877 855977 856373 856473 856709 856809 859413 859585 859825 859929; do
		printf '\057' | dd of="$f" bs=1 seek="$o" conv=notrunc status=none
	done
	printf '\062\0\0\024' | dd of="$f" bs=1 seek=10772 conv=notrunc status=none
	printf '\062\0\0\024' | dd of="$d/libwow64fex.dll" bs=1 seek=12348 conv=notrunc status=none
}
