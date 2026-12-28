// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Loads modules through /dev/kwprog, no two alike, and never runs one:
//   load N MIB   N of MIB MiB each; says how many were taken, and the error of
//                the next one, and holds them until its stdin ends
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <unistd.h>

/* The kernel's include/uapi/linux/kwprog.h. */
struct kwprog_load {
	int32_t fd;
	uint32_t flags;
	uint64_t window;
	uint32_t window_len, id;
};
#define KWPROG_IOC_LOAD _IOWR(0xBC, 0x00, struct kwprog_load)

/* An empty _start and a memory. */
static const unsigned char module[] = { 0, 'a', 's', 'm', 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1,
	7, 19, 2, 6, 'm', 'e', 'm', 'o', 'r', 'y', 2, 0, 6, '_', 's', 't', 'a', 'r', 't', 0, 0, 10, 4, 1, 2, 0, 11 };

int main(int argc, char **argv)
{
	int n = atoi(argv[1]), i;
	size_t pad = (strtoul(argv[2], 0, 10) << 20) + 64;
	/* A custom section, named "x", its size in five bytes. */
	unsigned char *b = calloc(1, 6 + pad), c;
	struct rlimit l;

	getrlimit(RLIMIT_NOFILE, &l);
	l.rlim_cur = l.rlim_max;
	setrlimit(RLIMIT_NOFILE, &l);
	for (i = 0; i < 5; i++)
		b[1 + i] = (pad >> 7 * i & 127) | (i < 4 ? 128 : 0);
	b[6] = 1;
	b[7] = 'x';
	errno = 0;
	for (i = 0; i < n; i++) {
		int dev = open("/dev/kwprog", O_RDWR), fd = memfd_create("m", 0);
		struct kwprog_load a = { .fd = fd };

		memcpy(b + 8, &i, sizeof(i));
		if (dev < 0 || fd < 0 || write(fd, module, sizeof(module)) != sizeof(module) || write(fd, b, 6 + pad) != (ssize_t)(6 + pad) || ioctl(dev, KWPROG_IOC_LOAD, &a))
			break;
		munmap((void *)(uintptr_t)a.window, a.window_len);
		close(fd);
	}
	printf("%d: %s\n", i, strerror(errno));
	fflush(stdout);
	while (read(0, &c, 1) > 0)
		;
	return 0;
}
