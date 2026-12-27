// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest program (aarch64) for test/wasm-programs-stress.ts:
//   mapped FILE OTHER CMD        with FILE mapped shared and written to, run
//                                CMD, store OTHER's bytes (as many) in FILE
//                                through the mapping, run CMD again
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	int fd = open(argv[1], O_RDWR), other = open(argv[2], O_RDONLY);
	struct stat st;
	volatile char *m;
	char *o;

	if (argc < 4 || fd < 0 || other < 0 || fstat(fd, &st))
		return 2;
	m = mmap(0, st.st_size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	o = mmap(0, st.st_size, PROT_READ, MAP_PRIVATE, other, 0);
	if (m == MAP_FAILED || o == MAP_FAILED)
		return 2;
	/* The first store to a page sets the file's times, later ones do not. */
	for (long i = 0; i < st.st_size; i += 4096)
		m[i] = m[i];
	sleep(3);
	system(argv[3]);
	memcpy((char *)m, o, st.st_size);
	return system(argv[3]);
}
