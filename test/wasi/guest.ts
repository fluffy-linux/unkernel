// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Shell functions for the guest side of the tests of programs whose system
// calls the kernel does (test/wasm-programs*.ts), to put before a command:
//
//   started PID...   wait until each runs as a WebAssembly program. Its carrier
//                    has "/" or the cwd at descriptor 3 only once it holds its
//                    own ones, from 512 on, which the kernel closes when it
//                    enters the program (KWPROG_IOC_RUN)
//   waits PID...     ... and sleeps in a system call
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
			until grep -q '^State:.S' /proc/$p/status; do
				[ $((n+=1)) -lt 2000 ] || { echo "$p does not wait"; return 1; }
				sleep 0.01
			done
		done
	}
`;

/**
 * The guest's processes, without the kernel's workers, which come and go; and its free memory (KiB), with the pages on
 * the CPUs' own lists, which hold up to 150 MiB for a while and which MemAvailable leaves out.
 */
export const LEFT = "echo 3 > /proc/sys/vm/drop_caches; sleep 0.5; cat /proc/[0-9]*/comm 2> /dev/null | grep -vc '^kworker/'; cat /proc/meminfo /proc/zoneinfo | awk '/^MemFree/ { n += $2 } / count:/ { n += $2 * 4 } END { print n }'";
