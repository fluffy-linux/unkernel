// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Calls with paths whose first component is in "/", in the cwd, in both or in
// neither, which changes all the time: what a program that the kernel serves
// guesses (prog-shim.wat, $guess) is often wrong.
//   paths.wasm N SEED   N calls, one line each: the call and its result. The
//                       names are pq0 to pq3, pqab, pqcd, pqef and pqgh, pq0/a, ...,
//                       so in "/" only those. The last four have one hash,
//                       so what one of them was is what is guessed of another
// Run twice from the same state, over kwwasi's connection and without it, the
// output and what is left are the same (test/wasm-programs.ts).
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/api.h>

static uint32_t seed;

static uint32_t pick(uint32_t n)
{
	seed = seed * 1103515245 + 12345;
	return (seed >> 16) % n;
}

/* A path on descriptor 3; one in eight is explicitly the cwd's. */
static const char *name(char *b)
{
	static const char *const tails[] = { "", "", "", "/", "/a", "/a", "/b", "/a/b", "//a/", "/.." };

	static const char *const names[] = { "0", "1", "2", "3", "ab", "cd", "ef", "gh" };
	const char *dir = pick(8) ? "" : "./", *first = names[pick(8)];

	sprintf(b, "%spq%s%s", dir, first, tails[pick(10)]);
	return b;
}

int main(int argc, char **argv)
{
	int n = argc > 1 ? atoi(argv[1]) : 0;
	__wasi_filestat_t st;
	__wasi_size_t got;
	__wasi_fd_t fd;
	char p[64], q[64], b[64];

	seed = argc > 2 ? strtoul(argv[2], 0, 10) : 1;
	for (int i = 0; i < n; i++) {
		unsigned what = pick(12);
		int e, x = -1;

		name(p);
		name(q);
		switch (what) {
		case 0: case 1:
			e = __wasi_path_filestat_get(3, pick(2), p, &st);
			x = e ? -1 : st.filetype;
			break;
		case 2: case 3:
			e = __wasi_path_create_directory(3, p);
			break;
		case 4: case 5:
			e = __wasi_path_open(3, 0, p, __WASI_OFLAGS_CREAT, __WASI_RIGHTS_FD_WRITE | __WASI_RIGHTS_FD_READ, 0, 0, &fd);
			if (!e) {
				__wasi_ciovec_t v = { (const uint8_t *)p, strlen(p) };

				x = __wasi_fd_write(fd, &v, 1, &got);
				__wasi_fd_close(fd);
			}
			break;
		case 6:
			e = __wasi_path_unlink_file(3, p);
			break;
		case 7:
			e = __wasi_path_remove_directory(3, p);
			break;
		case 8:
			e = __wasi_path_rename(3, p, 3, q);
			break;
		case 9:
			e = __wasi_path_link(3, 0, p, 3, q);
			break;
		case 10:
			e = __wasi_path_symlink(p, 3, q);
			break;
		default:
			e = __wasi_path_readlink(3, p, (uint8_t *)b, sizeof(b), &got);
			x = e ? -1 : (int)got;
		}
		printf("%u %s %s: %d %d\n", what, p, q, e, x);
	}
	return 0;
}
