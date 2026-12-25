// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest program (static aarch64) for test/wasm-programs.ts, to run beside
// one that computes:
//   latency N US    sleep US microseconds N times; print how late it woke, in
//                   microseconds: median, 99th percentile, maximum
//   latency hog     compute, as arm64 code, to compare with
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static int cmp(const void *a, const void *b)
{
	long x = *(const long *)a, y = *(const long *)b;

	return x < y ? -1 : x > y;
}

int main(int argc, char **argv)
{
	long *late;
	int n;

	if (argc > 1 && !strcmp(argv[1], "hog"))
		for (volatile unsigned x = 0;; x++)
			;
	if (argc < 3)
		return 2;
	n = atoi(argv[1]);
	late = calloc(n, sizeof(*late));
	for (int i = 0; i < n; i++) {
		struct timespec t = { 0, atol(argv[2]) * 1000 }, a, b;

		clock_gettime(CLOCK_MONOTONIC, &a);
		nanosleep(&t, NULL);
		clock_gettime(CLOCK_MONOTONIC, &b);
		late[i] = (b.tv_sec - a.tv_sec) * 1000000 + (b.tv_nsec - a.tv_nsec) / 1000 - atol(argv[2]);
	}
	qsort(late, n, sizeof(*late), cmp);
	printf("%ld %ld %ld\n", late[n / 2], late[n - 1 - n / 100], late[n - 1]);
	return 0;
}
