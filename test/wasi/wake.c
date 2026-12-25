// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// How long a process waits for the CPU beside others
// (test/wasm-programs-stress.ts): sleeps 1 ms at a time for MS ms, or until
// process PID is gone, and prints how much later than that it woke, at the
// 99th percentile and at worst, in microseconds, and how often it did.
//
//   wake MS [PID]
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>

static long now(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000000 + t.tv_nsec / 1000;
}

static int cmp(const void *a, const void *b)
{
	return (*(const int *)a > *(const int *)b) - (*(const int *)a < *(const int *)b);
}

int main(int argc, char **argv)
{
	static int late[200000];
	long end = now() + atol(argv[1]) * 1000;
	int n = 0, pid = argc > 2 ? atoi(argv[2]) : 0;

	while (n < 200000 && now() < end && !(pid && kill(pid, 0) && errno == ESRCH)) {
		long t = now();

		nanosleep(&(struct timespec){ .tv_nsec = 1000000 }, 0);
		late[n++] = now() - t - 1000;
	}
	qsort(late, n, sizeof(*late), cmp);
	printf("%d %d %d\n", n ? late[n * 99 / 100] : 0, n ? late[n - 1] : 0, n);
	return 0;
}
