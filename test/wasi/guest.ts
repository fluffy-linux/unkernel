// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Shell functions for the guest side of the tests of programs whose system
// calls the kernel does (test/wasm-programs*.ts), to put before a command:
//
//   started PID...   wait until each runs as a WebAssembly program. Its carrier
//                    has "/" or the cwd at descriptor 3 only once it holds its
//                    own ones, from 512 on, which the kernel closes when it
//                    enters the program (KWPROG_IOC_RUN)
//   waits PID...     ... and is in a system call (a program that computes
//                    sleeps too, its process: the call's number is -1 then)
//   stopped PID      ... is stopped by a signal
//   got FILE         wait until there is something in FILE, and print it
//
// After 20 s they say so on stdout, for the check to fail, and return 1.
export const STARTED = `
	started() {
		local p f n
		for p; do
			n=0
			while :; do
				if [ -d /proc/$p/fd/3 ]; then
					for f in /proc/$p/fd/5[0-9][0-9]; do break; done
					[ ! -e "$f" ] && [ -d /proc/$p/fd/3 ] && break
				fi
				[ $((n+=1)) -lt 2000 ] || { echo "$p did not start"; return 1; }
				sleep 0.01
			done
		done
	}
	waits() {
		local p n
		for p; do
			started $p || return 1
			n=0
			until grep -q '^[0-9]' /proc/$p/syscall; do
				[ $((n+=1)) -lt 2000 ] || { echo "$p does not wait"; return 1; }
				sleep 0.01
			done
		done
	}
	stopped() {
		local n=0
		until grep -q '^State:.T' /proc/$1/status; do
			[ $((n+=1)) -lt 2000 ] || { echo "$1 does not stop"; return 1; }
			sleep 0.01
		done
	}
	got() {
		local n=0
		until [ -s $1 ]; do
			[ $((n+=1)) -lt 2000 ] || { echo "nothing in $1"; return 1; }
			sleep 0.01
		done
		cat $1
	}
`;

/** What the guest has: processes, free memory (KiB), and the objects of each size that the kernel allocated. */
export interface GuestLeft { procs: number; freeKiB: number; objects: Map<string, number> }
/**
 * The guest's processes, without the kernel's workers, which come and go; its free memory, with the pages on
 * the CPUs' own lists, which hold up to 150 MiB for a while and which MemAvailable leaves out; and its slabs.
 */
export const LEFT = "echo 3 > /proc/sys/vm/drop_caches; sleep 0.5; cat /proc/[0-9]*/comm 2> /dev/null | grep -vc '^kworker/'; cat /proc/meminfo /proc/zoneinfo | awk '/^MemFree/ { n += $2 } / count:/ { n += $2 * 4 } END { print n }'; awk '/^kmalloc-/ { print $1, $2 }' /proc/slabinfo";
export function guestLeft(stdout: string): GuestLeft {
	const [procs, free, ...slabs] = stdout.trim().split("\n");
	if (!slabs.length) throw new Error(`no /proc/slabinfo: ${stdout}`);
	return { procs: Number(procs), freeKiB: Number(free), objects: new Map(slabs.map((l) => l.split(" ")).map(([name, n]) => [name!, Number(n)])) };
}
/** Of the size that grew most: how many objects, and which. After N programs that each left one: N. */
export function grown(a: GuestLeft, b: GuestLeft): { n: number; name: string } {
	return [...b.objects].map(([name, n]) => ({ name, n: n - (a.objects.get(name) ?? 0) })).reduce((x, y) => (y.n > x.n ? y : x));
}
