// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// TLB flushes beside a WebAssembly program (test/wasm-programs-smp.ts),
// aarch64:
//   storm map MS      two threads for MS ms, on two CPUs if there are: one maps
//                     another page in the same place, protects and unmaps
//                     pages; the other reads what was mapped there last. A
//                     page older than that is a lost flush: exit 1. Prints the
//                     longest that one round took, in ms.
//   storm poke PID N  N flushes of PID's address space (its clear_refs, and
//                     MADV_PAGEOUT of its data); prints how long they took, in ms
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#define PAGES 64
#define PAGE 4096

static double now(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1e3 + t.tv_nsec / 1e6;
}

static char *at;
static atomic_long generation;	/* the page mapped last is this % PAGES */
static atomic_int done, lost;

static void *reader(void *arg)
{
	(void)arg;
	while (!done) {
		long g = generation;
		uint32_t page = *(volatile uint32_t *)at;
		long after = generation + 1;	/* mapped, but not told yet */

		if (after - g < PAGES && (page - g % PAGES + PAGES) % PAGES > after - g)
			lost++;
	}
	return NULL;
}

static int map(double ms)
{
	double end = now() + ms, worst = 0;
	int fd = memfd_create("storm", 0);
	pthread_t t;
	long rounds = 0;

	if (fd < 0 || ftruncate(fd, PAGES * PAGE))
		return 2;
	for (uint32_t i = 0; i < PAGES; i++)
		if (pwrite(fd, &i, sizeof(i), i * PAGE) != sizeof(i))
			return 2;
	at = mmap(NULL, PAGE, PROT_READ, MAP_SHARED, fd, 0);
	if (at == MAP_FAILED || pthread_create(&t, NULL, reader, NULL))
		return 2;
	while (now() < end) {
		double t0 = now(), t1;
		long g = generation + 1;
		char *p;

		if (mmap(at, PAGE, PROT_READ, MAP_SHARED | MAP_FIXED, fd, g % PAGES * PAGE) == MAP_FAILED)
			return 2;
		generation = g;
		p = mmap(NULL, 16 * PAGE, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
		if (p == MAP_FAILED)
			return 2;
		for (int i = 0; i < 16; i++) {
			if (p[i * PAGE])
				lost++;	/* not a new page */
			p[i * PAGE] = 1;
		}
		if (mprotect(p, 16 * PAGE, PROT_READ) || munmap(p, 16 * PAGE))
			return 2;
		t1 = now() - t0;
		if (t1 > worst)
			worst = t1;
		rounds++;
	}
	done = 1;
	pthread_join(t, NULL);
	fprintf(stderr, "%ld rounds, %d lost\n", rounds, (int)lost);
	printf("%.0f\n", worst);
	return lost != 0;
}

static int poke(const char *pid, int n)
{
	char path[64], line[256];
	struct iovec data = { 0 };
	double t0;
	int refs, pidfd;
	FILE *maps;

	snprintf(path, sizeof(path), "/proc/%s/maps", pid);
	maps = fopen(path, "r");
	while (maps && fgets(line, sizeof(line), maps)) {
		unsigned long a, b;
		char mode[8];

		if (sscanf(line, "%lx-%lx %7s", &a, &b, mode) == 3 && !strncmp(mode, "rw-p", 4)) {
			data.iov_base = (void *)a;
			data.iov_len = b - a;
			break;
		}
	}
	snprintf(path, sizeof(path), "/proc/%s/clear_refs", pid);
	refs = open(path, O_WRONLY);
	pidfd = syscall(SYS_pidfd_open, atoi(pid), 0);
	if (!data.iov_len || pidfd < 0) {
		perror("storm poke");
		return 2;
	}
	t0 = now();
	for (int i = 0; i < n; i++) {
		if (refs >= 0 && write(refs, "4", 1) != 1)
			return 2;
		if (syscall(SYS_process_madvise, pidfd, &data, 1, 21 /* MADV_PAGEOUT */, 0) < 0) {
			perror("process_madvise");
			return 2;
		}
	}
	printf("%.0f\n", now() - t0);
	return 0;
}

int main(int argc, char **argv)
{
	if (argc == 3 && !strcmp(argv[1], "map"))
		return map(atof(argv[2]));
	if (argc == 4 && !strcmp(argv[1], "poke"))
		return poke(argv[2], atoi(argv[3]));
	return 2;
}
