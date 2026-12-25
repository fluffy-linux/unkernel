// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A wasm32-wasi test program for kwprog (test/wasm-programs.ts): computes
// without a system call and prints what came out, for what the rewriter
// (js/core/prog-preempt.ts) costs and that it changes nothing.
//
//   compute.wasm [NAME [ROUNDS]]     one of the kernels below, or all; the ms of
//                                    the last of three passes on stderr
//   compute.wasm forever             for (;;)
//   compute.wasm recurse             the same without a loop, by calls alone
//   compute.wasm fill|copy MB N      N memory.fills or memory.copys of MB MiB
#include <math.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

static uint32_t seed = 1;
static uint32_t rnd(void)
{
	seed ^= seed << 13;
	seed ^= seed >> 17;
	return seed ^= seed << 5;
}

/* A loop of a few instructions: the worst there is. */
static uint32_t tight(int rounds)
{
	uint32_t x = 1;

	for (int i = 0; i < rounds * 20000000; i++) {
		x ^= x << 13;
		x ^= x >> 17;
		x ^= x << 5;
	}
	return x;
}

/* One byte at a time, not made a memory.fill. */
static uint32_t bytes(int rounds)
{
	static unsigned char buf[65536];
	uint32_t sum = 0;

	for (int r = 0; r < rounds * 200; r++) {
		for (int i = 0; i < 65536; i++)
			buf[i] = buf[i] * 3 + r;
		sum += buf[r & 65535];
	}
	return sum;
}

__attribute__((noinline)) static uint32_t fib(uint32_t n)
{
	return n < 2 ? n : fib(n - 1) + fib(n - 2);
}
static uint32_t calls(int rounds)
{
	uint32_t x = 0;

	for (int r = 0; r < rounds; r++)
		x += fib(31 + (x & 1));
	return x;
}

static uint32_t k256[64];
static uint32_t sha(int rounds)
{
	uint32_t h[8] = { 1, 2, 3, 4, 5, 6, 7, 8 }, w[64];

	for (int i = 0; i < 64; i++)
		k256[i] = rnd();
	for (int r = 0; r < rounds * 100000; r++) {
		uint32_t s[8];

		for (int i = 0; i < 16; i++)
			w[i] = r * i;
		for (int i = 16; i < 64; i++) {
			uint32_t a = w[i - 15], b = w[i - 2];

			w[i] = w[i - 16] + w[i - 7] + ((a >> 7 | a << 25) ^ (a >> 18 | a << 14) ^ a >> 3) +
			       ((b >> 17 | b << 15) ^ (b >> 19 | b << 13) ^ b >> 10);
		}
		memcpy(s, h, sizeof(s));
		for (int i = 0; i < 64; i++) {
			uint32_t e = s[4], a = s[0];
			uint32_t t1 = s[7] + ((e >> 6 | e << 26) ^ (e >> 11 | e << 21) ^ (e >> 25 | e << 7)) + ((e & s[5]) ^ (~e & s[6])) + k256[i] + w[i];
			uint32_t t2 = ((a >> 2 | a << 30) ^ (a >> 13 | a << 19) ^ (a >> 22 | a << 10)) + ((a & s[1]) ^ (a & s[2]) ^ (s[1] & s[2]));

			memmove(s + 1, s, 28);
			s[4] += t1;
			s[0] = t1 + t2;
		}
		for (int i = 0; i < 8; i++)
			h[i] += s[i];
	}
	return h[0] ^ h[7];
}

#define N 160
static double ma[N][N], mb[N][N], mc[N][N];
static uint32_t matmul(int rounds)
{
	for (int i = 0; i < N * N; i++)
		ma[0][i] = rnd() % 100, mb[0][i] = rnd() % 100;
	for (int r = 0; r < rounds * 10; r++)
		for (int i = 0; i < N; i++)
			for (int j = 0; j < N; j++) {
				double s = 0;

				for (int k = 0; k < N; k++)
					s += ma[i][k] * mb[k][j];
				mc[i][j] = s + r;
			}
	return (uint32_t)mc[7][9];
}

static uint32_t mandel(int rounds)
{
	uint32_t n = 0;

	for (int y = 0; y < 200 * rounds; y++)
		for (int x = 0; x < 400; x++) {
			double cr = x / 200.0 - 1.5, ci = (y % 200) / 100.0 - 1, a = 0, b = 0;
			int i = 0;

			for (; i < 200 && a * a + b * b < 4; i++) {
				double t = a * a - b * b + cr;

				b = 2 * a * b + ci;
				a = t;
			}
			n += i;
		}
	return n;
}

static int cmp(const void *a, const void *b)
{
	uint32_t x = *(const uint32_t *)a, y = *(const uint32_t *)b;

	return x < y ? -1 : x > y;
}
static uint32_t sort(int rounds)
{
	static uint32_t v[200000];
	uint32_t x = 0;

	for (int r = 0; r < rounds; r++) {
		for (int i = 0; i < 200000; i++)
			v[i] = rnd();
		qsort(v, 200000, 4, cmp);
		x ^= v[1000];
	}
	return x;
}

/* Strings, a hash table, malloc: short loops in functions called often. */
struct node { struct node *next; char *key; int n; };
static uint32_t words(int rounds)
{
	uint32_t total = 0;

	for (int r = 0; r < rounds; r++) {
		static struct node *tab[4096];

		for (int i = 0; i < 300000; i++) {
			char key[32];
			uint32_t v = rnd() % 20000, h = 5381;
			int len = 0;
			struct node *n;

			do
				key[len++] = 'a' + v % 26;
			while (v /= 26);
			key[len] = 0;
			for (char *p = key; *p; p++)
				h = h * 33 + *p;
			for (n = tab[h % 4096]; n && strcmp(n->key, key); n = n->next)
				;
			if (!n) {
				n = malloc(sizeof(*n));
				n->key = strdup(key);
				n->n = 0;
				n->next = tab[h % 4096];
				tab[h % 4096] = n;
			}
			total += ++n->n;
		}
		for (int i = 0; i < 4096; i++)
			for (struct node *n = tab[i], *next; n; n = next)
				next = n->next, free(n->key), free(n);
		memset(tab, 0, sizeof(tab));
	}
	return total;
}

/* Cache misses: much time for few instructions. */
static uint32_t chase(int rounds)
{
	enum { LEN = 1 << 22 };
	static uint32_t *v;
	uint32_t at = 0;

	if (!v) {
		v = malloc(LEN * 4);
		for (uint32_t i = 0; i < LEN; i++)
			v[i] = i;
		for (uint32_t i = LEN - 1; i; i--) { /* one cycle */
			uint32_t j = rnd() % i, t = v[i];

			v[i] = v[j];
			v[j] = t;
		}
	}
	for (int i = 0; i < rounds * 1000000; i++)
		at = v[at];
	return at;
}

static const struct { const char *name; uint32_t (*run)(int); int rounds; } all[] = {
	{ "tight", tight, 5 }, { "bytes", bytes, 10 }, { "calls", calls, 8 }, { "sha", sha, 2 }, { "matmul", matmul, 3 },
	{ "mandel", mandel, 5 }, { "sort", sort, 5 }, { "words", words, 3 }, { "chase", chase, 5 },
};

/* 2^n calls. */
__attribute__((noinline)) static uint32_t recurse(uint32_t n, uint32_t x)
{
	return n ? recurse(n - 1, recurse(n - 1, x + n)) : x * 31;
}

int main(int argc, char **argv)
{
	const char *name = argc > 1 ? argv[1] : "";

	if (!strcmp(name, "forever"))
		for (volatile uint32_t x = 0;; x++)
			;
	if (!strcmp(name, "recurse"))
		return recurse(200, 1);
	if (argc > 3 && (!strcmp(name, "fill") || !strcmp(name, "copy"))) {
		size_t n = atol(argv[2]) << 20;
		char *buf = malloc(n + 100);
		uint32_t sum = 0;

		if (!buf)
			return 1;
		for (int i = 0; i < atoi(argv[3]); i++) {
			if (*name == 'f') {
				memset(buf, i, n);
			} else {
				buf[i % n] = i;
				memmove(buf + (i & 1 ? 100 : 0), buf + (i & 1 ? 0 : 100), n);
			}
			sum = sum * 31 + buf[n / 2] + buf[n - 1];
		}
		printf("%s %u\n", name, sum);
		return 0;
	}
	for (size_t i = 0; i < sizeof(all) / sizeof(*all); i++) {
		uint32_t r = 0;
		double ms = 0;

		if (*name && strcmp(name, all[i].name))
			continue;
		seed = 1;
		/* The first rounds run in the engine's baseline code. */
		for (int pass = 0; pass < 3; pass++) {
			struct timespec a, b;

			clock_gettime(CLOCK_MONOTONIC, &a);
			r = r * 31 + all[i].run(argc > 2 ? atoi(argv[2]) : all[i].rounds);
			clock_gettime(CLOCK_MONOTONIC, &b);
			ms = (b.tv_sec - a.tv_sec) * 1e3 + (b.tv_nsec - a.tv_nsec) / 1e6;
		}
		printf("%s %u\n", all[i].name, r);
		fprintf(stderr, "%s %.1f\n", all[i].name, ms);
	}
	return 0;
}
