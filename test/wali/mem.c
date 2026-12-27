// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* brk, malloc/realloc/free stress, anonymous mmap/munmap/mremap/mprotect, reuse of freed ranges */
#include "t.h"
#include <sys/mman.h>
int main(void) {
	enum { N = 400 };
	static unsigned char *p[N]; static size_t sz[N];
	unsigned s = 12345;
	for (int i = 0; i < 40000; i++) {
		s = s * 1103515245 + 12345;
		int k = (s >> 16) % N;
		size_t n = 1 + (s >> 8) % ((s & 0x70000000) ? 2000 : 300000);
		if (p[k]) for (size_t j = 0; j < sz[k]; j += 997) CHECK(p[k][j] == (unsigned char)(k + j));
		p[k] = (s & 1) ? realloc(p[k], n) : (free(p[k]), malloc(n));
		CHECK(p[k]);
		sz[k] = n;
		for (size_t j = 0; j < n; j += 997) p[k][j] = k + j;
	}
	for (int i = 0; i < N; i++) free(p[i]);
	STEP("malloc stress ok");
	size_t L = 1 << 20;
	unsigned char *m = mmap(0, L, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	CHECK(m != MAP_FAILED && ((unsigned long)m & 4095) == 0);
	for (size_t j = 0; j < L; j += 4096) { CHECK(m[j] == 0); m[j] = 7; }
	CHECK(mprotect(m, 4096, PROT_READ) == 0 && mprotect(m, 4096, PROT_READ | PROT_WRITE) == 0);
	unsigned char *g = mremap(m, L, 2 * L, MREMAP_MAYMOVE);
	CHECK(g != MAP_FAILED && g[0] == 7 && g[L - 4096] == 7 && g[L] == 0);
	CHECK(munmap(g, 2 * L) == 0);
	STEP("anonymous mmap/mremap ok");
	/* 200 rounds of 16 MiB: fails if munmap never returns address space (2 GiB max memory) or if pages come back dirty */
	for (int i = 0; i < 200; i++) {
		size_t B = 16 << 20;
		m = mmap(0, B, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
		CHECK(m != MAP_FAILED);
		for (size_t j = 0; j < B; j += 65536) { CHECK(m[j] == 0); m[j] = 1; }
		CHECK(munmap(m, B) == 0);
	}
	STEP("mmap/munmap reuse ok");
	void *volatile huge = malloc((size_t)-1 / 2);
	CHECK(huge == 0 && errno == ENOMEM);
	PASS("mem");
}
