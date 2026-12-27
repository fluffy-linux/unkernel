// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* Threads that map, grow and unmap at once: no two get the same pages. "map": mremap; "heap": realloc; "fixed": MAP_FIXED over a mapping of its own */
#include "t.h"
#include <pthread.h>
#include <sys/mman.h>
#define ANON (MAP_PRIVATE | MAP_ANONYMOUS)
static int all(const unsigned char *p, size_t n, int v) { for (size_t i = 0; i < n; i += 256) if (p[i] != v) return 0; return p[n - 1] == v; }
static void *map(void *a) {
	int id = (int)(long)a;
	for (int i = 0; i < 1500; i++) {
		size_t n = 4096 * (1 + i % 5);
		unsigned char *p = mmap(0, n, 3, ANON, -1, 0), *q;
		CHECK(p != MAP_FAILED && all(p, n, 0));
		memset(p, id, n);
		q = mremap(p, n, n * 3, MREMAP_MAYMOVE);
		CHECK(q != MAP_FAILED && all(q, n, id) && all(q + n, n * 2, 0));
		memset(q, id, n * 3);
		CHECK(all(q, n * 3, id) && munmap(q, n * 3) == 0);
	}
	return 0;
}
static void *heap(void *a) {
	int id = (int)(long)a;
	unsigned char *p[16] = {0};
	size_t n[16] = {0};
	for (int i = 0; i < 6000; i++) {
		int k = (i * 7 + id) % 16;
		size_t m = n[k] ? n[k] * 2 + 1 : 1000 * (1 + i % 50);
		CHECK(!n[k] || all(p[k], n[k], id));
		if (m > 600000) { free(p[k]); p[k] = 0; n[k] = 0; continue; }
		CHECK((p[k] = realloc(p[k], m)) && (!n[k] || all(p[k], n[k], id)));
		memset(p[k], id, n[k] = m);
	}
	for (int k = 0; k < 16; k++) free(p[k]);
	return 0;
}
static void *fixed(void *a) {
	int id = (int)(long)a;
	unsigned char *p = mmap(0, 65536, 3, ANON, -1, 0);
	CHECK(p != MAP_FAILED);
	for (int i = 0; i < 1500; i++) {
		memset(p, id, 65536);
		CHECK(mmap(p + 16384, 32768, 3, ANON | MAP_FIXED, -1, 0) == p + 16384 && all(p + 16384, 32768, 0) && all(p, 16384, id) && all(p + 49152, 16384, id));
	}
	CHECK(munmap(p, 65536) == 0);
	return 0;
}
int main(void) {
	void *(*f[])(void *) = {map, heap, fixed};
	const char *name[] = {"mmap, mremap, munmap ok", "realloc ok", "MAP_FIXED ok"};
	pthread_t t[6];
	for (int k = 0; k < 3; k++) {
		for (long i = 0; i < 6; i++) CHECK((errno = pthread_create(&t[i], 0, i % 2 && k == 2 ? map : f[k], (void *)(i + 1))) == 0);
		for (int i = 0; i < 6; i++) CHECK(pthread_join(t[i], 0) == 0);
		STEP("%s", name[k]);
	}
	PASS("memrace");
}
