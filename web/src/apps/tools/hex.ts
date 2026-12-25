// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Hex: local voice dictation (anomalyco/hex, Rust), its window on the page's
// Wayland desktop and its speech model on this browser's WebGPU through guest
// Vulkan (the base's ICD, .agents/vk.md) or on the guest's CPU (Debian).
//
// Nothing of Hex is in the page or in Debian. hex.sh installs Hex's own arm64
// Debian package on its first run (the version and SHA-256 below are this
// app's pin): the launcher's installer first puts in its Depends and the
// Recommends that help paste (wl-clipboard, wtype, xdg-utils), but not
// mesa-vulkan-drivers, whose ICDs would compete with kwvk; then the script
// fetches the package (47 MiB, 115 MiB installed) and installs it with
// apt-get. The guest downloads it over the page's network: github.com and
// release-assets.githubusercontent.com send no CORS headers, so the page
// cannot fetch it (download.ts). The page's mirror is asked first, as Zed's
// script does (it has no copy of Hex's releases yet, a quick 404). Then
// `hex model install` fetches the default model, Parakeet Unified English
// 0.6B Q8_0 (698 MiB, from Hugging Face; it writes the checksum receipt a
// copied file would lack). The script checks the free space first: about
// 900 MiB in all.
//
// Hex is one process per user, which owns the microphone and the model and
// outlives its window (the window's close leaves it running; `hex quit`, or
// Quit Hex in its sidebar, ends it). The guest has no systemd user manager,
// so `hex app` becomes Hex itself: hex.sh starts it in its own session (log
// hex.log), waits until it answers, and opens the window with `hex app` when
// one already runs. The window's app id (anomaly.hex) ends in this app's id.
// Its ggml engine picks the GPU or the CPU itself (`transcription_device`
// auto: it times both and remembers a slow GPU), and the window needs Vulkan
// even when inference is on the CPU, so the app needs the Vulkan option.
//
// The guest has no D-Bus session, so no GlobalShortcuts portal: Hex warns
// and nothing records on a key. wland has no virtual keyboard protocol
// either, so wtype cannot type a transcript into another app. So the app's
// terminal is not only Hex's log (as Zed's is) but a menu that drives it:
// Enter starts a dictation and Enter again ends it with `hex dictation stop
// --print`, which prints the text instead of pasting it (Hex's History keeps
// it too); a file dropped on the terminal (drop.ts pastes its quoted path) or
// a typed path is transcribed with `hex transcribe`. The menu's q quits Hex;
// Ctrl-D leaves it running. On the first start hex.sh turns on "Turn off the
// mic when not dictating" (release_microphone_while_idle, once, so a later
// change in the window stays): by default Hex keeps the microphone open, and
// the browser would ask for it and show it in use as soon as Hex starts.
//
// Dictation needs the page's microphone (Settings, Display and sound:
// Microphone, which needs Sound); file transcription does not. CPU-only it
// is slow here: an 11 s clip took about 85 s on 4 guest CPUs (2026-12-10).
// `hex dictation stop --print` waits at most 60 s ("Hex didn't answer"), so
// for a dictation longer than about 7 s the menu then waits for its text in
// Hex's History (`hex history --since`), where Hex puts it when done.
import type { TerminalApp } from "../types.ts";

const VER = "3.7.0";
const DEB = `https://github.com/anomalyco/hex/releases/download/v${VER}/hex-${VER}-linux-arm64.deb`;
const DEB_MIRROR = `http://mirror.unkernel.dev/github/anomalyco/hex/releases/download/v${VER}/hex-${VER}-linux-arm64.deb`;
const DEB_SHA256 = "b9dec115c6f049f0b098bdeb367d3d67b16335e4e8a783b8979360a91859343c";

const HEX_SH = String.raw`#!/bin/sh
# Hex, local voice dictation, with its window on the page. Written by the
# unkernel launcher's Hex app.
#   ./hex.sh            start Hex and open its window, then a menu that drives it
#   ./hex.sh FILE...    print the text of audio files (WAV, MP3, FLAC, Ogg, M4A...)
# The first run installs Hex ${VER} (its Debian package) and its default model
# (Parakeet Unified English 0.6B, 698 MiB): about 900 MiB of disk.
URL=${DEB}
MURL=${DEB_MIRROR}
SHA=${DEB_SHA256}
HERE=$(cd "$(dirname "$0")" && pwd)
LOG=$HERE/hex.log
B='\033[1m' D='\033[90m' C='\033[36m' R='\033[31m' N='\033[0m'
die() { printf "$R%s$N\n" "$*" >&2; exit 1; }
if [ "$(id -u)" != 0 ] && command -v sudo >/dev/null 2>&1; then SUDO=sudo; else SUDO=; fi
freemib() { df -Pk "$HOME" | awk 'NR == 2 { print int($4 / 1024) }'; }
running() { hex status >/dev/null 2>&1; }

if ! command -v hex >/dev/null 2>&1; then
	free=$(freemib)
	[ "$free" -ge 950 ] || die "Hex and its model need 950 MiB on the disk, $free MiB free (Settings: Disk size)."
	printf "$B%s$N\n" "Fetching Hex ${VER} (arm64 Debian package: 47 MiB, 115 MiB installed) from GitHub"
	deb=$HERE/hex-${VER}-linux-arm64.deb
	# The page's mirror first (plain HTTP, answered by the page's fetch()), then GitHub.
	curl -fsL -o "$deb" "$MURL" 2>/dev/null || curl -fL# -o "$deb" "$URL" || { rm -f "$deb"; die "Hex: the download failed"; }
	echo "$SHA  $deb" | sha256sum -c --quiet || { rm -f "$deb"; die "Hex: wrong SHA-256, deleted"; }
	echo "Installing it (apt-get; a minute or more here)..."
	$SUDO env DEBIAN_FRONTEND=noninteractive apt-get install -y -q -o DPkg::Lock::Timeout=600 \
		--no-install-recommends "$deb" </dev/null || die "Hex: apt-get failed"
	rm -f "$deb"
fi

# The model, before Hex starts: with Hex running, model install downloads in
# the background instead of here.
if ! running && ! hex model status 2>/dev/null | grep -q '^installed'; then
	free=$(freemib)
	[ "$free" -ge 750 ] || die "Hex's model needs 750 MiB on the disk, $free MiB free (Settings: Disk size)."
	printf "$B%s$N\n" "Fetching Hex's speech model (Parakeet Unified English 0.6B, 698 MiB) from Hugging Face"
	hex model install || die "Hex: the model was not installed; ./hex.sh tries again"
fi

transcribe() {
	if [ ! -f "$1" ]; then
		printf "$R%s$N\n" "No such file: $1"
		return 1
	fi
	printf "$D%s$N\n" "Transcribing $1 (on the CPU here about 8 s per second of audio; Ctrl-C stops)..."
	t=$(date +%s)
	hex transcribe "$1"
	s=$?
	case $s in
	0) printf "$D%s$N\n" "($(($(date +%s) - t)) s)" ;;
	4) echo "No speech heard." ;;
	130) ;;
	*) printf "$R%s$N\n" "hex transcribe failed; its log: hex logs" ;;
	esac
	return $s
}

if [ $# -gt 0 ]; then
	trap : INT
	rc=0
	for f; do transcribe "$f" || rc=1; done
	exit $rc
fi

if running; then
	# Hex runs already (its window closed, or started elsewhere): show the window.
	hex app >/dev/null 2>&1
else
	printf "$B%s$N\n" "Starting Hex, its window on the page (log: $LOG)"
	# Its own session: Hex outlives this terminal, as it outlives its window.
	setsid -f sh -c 'echo $$ >"$0"; exec hex app' "$HERE/hex.pid" >>"$LOG" 2>&1 </dev/null
	i=0
	until running; do
		sleep 1
		i=$((i + 1))
		if ! kill -0 "$(cat "$HERE/hex.pid" 2>/dev/null)" 2>/dev/null; then
			tail -n 15 "$LOG"
			die "Hex exited; its log: $LOG"
		fi
		[ "$i" -lt 300 ] || die "Hex did not answer in 5 minutes; its log: $LOG"
	done
	# Once: the microphone only while dictating, so the browser does not take
	# it as soon as Hex starts.
	if [ ! -e "$HERE/.mic-idle" ]; then
		hex settings set release_microphone_while_idle on >/dev/null && touch "$HERE/.mic-idle"
	fi
fi

# The text of the newest dictation since $1 (Unix seconds), without its header
# line; empty while there is none.
newest() {
	hex history --since "$1" --limit 1 2>/dev/null | awk 'NR == 1 && / · / { next } /^No history matches\.$/ || /^More matches;/ { exit } { print }'
}

dictate() {
	t=$(date +%s)
	hex dictation start || return
	printf "$C%s$N" "Listening: speak, then press Enter. "
	if ! read -r _; then
		echo
		hex dictation cancel >/dev/null 2>&1
		return
	fi
	s=$(date +%s)
	printf "$D%s$N\n" "Transcribing $((s - t)) s of speech (on the CPU here about 8 s per second)..."
	hex dictation stop --print 2>/dev/null
	case $? in
	0) printf "$D%s$N\n" "($(($(date +%s) - s)) s)"; return ;;
	4) echo "No speech heard. The browser asks for the microphone the first time: until it is allowed the guest hears silence."; return ;;
	esac
	# stop --print gives up after 60 s, but Hex goes on transcribing and
	# keeps the text in its History: wait for it there.
	printf "$D%s$N" "Still transcribing (Ctrl-C stops waiting; the text still goes to hex history)"
	waiting=1
	trap 'waiting=' INT
	while [ -n "$waiting" ]; do
		text=$(newest "$t")
		if [ -n "$text" ]; then
			printf "\n%s\n$D%s$N\n" "$text" "($(($(date +%s) - s)) s)"
			break
		fi
		printf "$D.$N"
		sleep 3
	done
	trap : INT
	[ -n "$waiting" ] || echo
}

mic=
[ -e /dev/snd/pcmC0D0c ] || mic=" (this boot has no microphone: Settings, Display and sound)"
menu() {
	printf "\n$B%s$N\n" "Hex is running. No shortcut works here (the guest has no desktop portal): dictate from this terminal."
	printf "  $B%-5s$N %s\n" \
		Enter "dictate: speak, then Enter again; the text is printed here$mic" \
		FILE "drop an audio file on this terminal (or type its path), then Enter: its text" \
		w "open Hex's window" \
		q "quit Hex"
	printf "$D%s$N\n" "Ctrl-D leaves Hex running; in any terminal: hex dictation start|stop --print, hex transcribe FILE, hex quit."
	printf "$D%s$N\n" "Speech engine: hex settings set transcription_device auto|gpu|cpu (auto times WebGPU against the CPU)."
}

trap : INT
menu
while printf "$C%s$N " "hex>" && read -r line; do
	case $line in
	"") dictate ;;
	q | Q) hex quit && exit 0 ;;
	w | W) hex app >/dev/null 2>&1 ;;
	h | "?") menu ;;
	*)
		# A typed path, or paths as the page pastes them (quoted, space-separated).
		if [ -f "$line" ]; then set -- "$line"; else eval "set -- $line" 2>/dev/null || set -- "$line"; fi
		for f; do transcribe "$f"; done
		;;
	esac
done
echo
`;

export default {
	id: "hex",
	title: "Hex",
	desc: "Hex, local voice dictation, in a window on the page: speech to text on this browser's WebGPU (guest Vulkan) or the CPU, dictated or from audio files; Hex and its model (47 + 698 MiB) are fetched on first run; dictation needs the microphone",
	// Hex's mark: two nested hexagon outlines around a solid hexagonal core
	// (resources/linux/tray-symbolic.svg in github.com/anomalyco/hex).
	icon: { viewBox: "0 0 32 32", svg: '<path fill-rule="evenodd" d="M16 0.319L29.58 8.159L29.58 23.841L16 31.681L2.42 23.841L2.42 8.159ZM16 2.282L27.88 9.141L27.88 22.859L16 29.718L4.12 22.859L4.12 9.141Z"/><path fill-rule="evenodd" d="M16 5.619L24.99 10.809L24.99 21.191L16 26.381L7.01 21.191L7.01 10.809ZM16 7.582L23.29 11.791L23.29 20.209L16 24.418L8.71 20.209L8.71 11.791Z"/><path d="M16 11.3L20.07 13.65L20.07 18.35L16 20.7L11.93 18.35L11.93 13.65Z"/>' },
	colors: ["#3f3f46", "#0b0c0e"],
	needs: { net: true, wayland: true, vk: true },
	// The package's Depends (glibc's and GCC's libraries are in the image) and
	// the Recommends but mesa-vulkan-drivers.
	packages: {
		debian: ["libvulkan1", "libxkbcommon0", "libxkbcommon-x11-0", "libx11-6", "libxcb1", "libxcursor1", "libxi6", "libwayland-client0", "libasound2t64", "libssl3t64", "curl", "ca-certificates", "wl-clipboard", "wtype", "xdg-utils"],
	},
	files: { "hex.sh": { content: HEX_SH, mode: 0o755 } },
	commands: ["./hex.sh"],
} satisfies TerminalApp;
