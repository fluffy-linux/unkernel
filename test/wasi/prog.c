// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A wasm32-wasi test program for kwprog (test/wasm-programs.ts):
//   prog.wasm bench stat N PATH   N stat()s: prints ns per call
//   prog.wasm bench write N       N one-byte write()s to stdout; ns per call on stderr
//   prog.wasm bench clock N       N clock_gettime()s
//   prog.wasm bench poll N        N kw_prog.poll()s
//   prog.wasm spin MS             compute for MS ms, polling
//   prog.wasm hog N               compute for N rounds of 2^20 steps without polling
//   prog.wasm oob|div|trap        trap that way
//   prog.wasm deep [stat PATH | write | exit N]   recurse without end, with that
//                                 call at each level (exit: at level N)
//   prog.wasm grow                write() from memory above 4 MiB, after a memory.grow
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

__attribute__((import_module("kw_prog"), import_name("poll"))) void kw_prog_poll(void);

static double now(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1e9 + t.tv_nsec;
}

static volatile uint32_t sink;

static void compute(long rounds)
{
	uint32_t x = 1;

	for (long i = 0; i < rounds; i++) {
		x ^= x << 13;
		x ^= x >> 17;
		x ^= x << 5;
	}
	sink = x;
}

static const char *deep_path;
static long deep_exit = -1;
static int deep_write;

__attribute__((noinline)) static int deep(long n)
{
	volatile char pad[32];
	struct stat st;

	pad[n & 31] = n;
	if (deep_path && stat(deep_path, &st))
		return 1;
	if (deep_write && write(1, "x", 1) != 1)
		return 1;
	if (n == deep_exit)
		_Exit(7);
	return deep(n + 1) + pad[n & 31];
}

int main(int argc, char **argv)
{
	const char *cmd = argc > 1 ? argv[1] : "";

	if (!strcmp(cmd, "bench") && argc > 3) {
		long n = atol(argv[3]);
		struct stat st;
		double t;

		// The first rounds run in the engine's baseline code.
		for (int pass = 0; pass < 2; pass++) {
			t = now();
			for (long i = 0; i < n; i++) {
				if (!strcmp(argv[2], "stat") ? stat(argv[4], &st) :
				    !strcmp(argv[2], "write") ? write(1, "x", 1) != 1 :
				    !strcmp(argv[2], "clock") ? now() < 0 : (kw_prog_poll(), 0))
					return 1;
			}
			t = now() - t;
		}
		fprintf(stderr, "%.0f ns\n", t / n);
		return 0;
	}
	if ((!strcmp(cmd, "spin") || !strcmp(cmd, "hog")) && argc > 2) {
		double end = now() + atof(argv[2]) * 1e6;

		if (*cmd == 's') {
			while (now() < end)
				compute(10000), kw_prog_poll();
		} else {
			for (long r = 0; r < atof(argv[2]); r++)
				compute(1 << 20);
		}
		return 0;
	}
	if (!strcmp(cmd, "oob"))
		return *(volatile int *)0x7ffffff0;
	if (!strcmp(cmd, "div"))
		return argc / (int)(sink * 2);
	if (!strcmp(cmd, "trap"))
		__builtin_trap();
	if (!strcmp(cmd, "deep")) {
		if (argc > 3 && !strcmp(argv[2], "stat"))
			deep_path = argv[3];
		else if (argc > 3)
			deep_exit = atol(argv[3]);
		else
			deep_write = argc > 2;
		return deep(0);
	}
	if (!strcmp(cmd, "grow")) {
		size_t n = 8 << 20;
		char *big = malloc(n);

		memset(big, 'g', n);
		for (size_t at = 0; at < n;) {
			ssize_t w = write(1, big + at, n - at);

			if (w <= 0)
				return 1;
			at += w;
		}
		return 0;
	}
	return 2;
}
