// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* Memory above 2 GiB: pointers there in calls, paths, structs and mappings. Built with --max-memory=4294967296 */
#include "t.h"
#include <sys/mman.h>
#include <sys/stat.h>
#define BIG (900u << 20)
int main(void) {
	char name[] = "/tmp/wali-high-XXXXXX", *p[3], *h, *m, c;
	int f = mkstemp(name);
	struct stat st;
	for (int i = 0; i < 3; i++) CHECK((p[i] = mmap(0, BIG, 3, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0)) != MAP_FAILED);
	h = p[2] + (800u << 20);
	CHECK((uintptr_t)h > 0x80000000u);
	strcpy(h, "high");
	strcpy(h + 1000, name);
	CHECK(write(f, h, 5) == 5 && pread(f, h + 100, 5, 0) == 5 && !strcmp(h + 100, "high") && fstat(f, (struct stat *)(h + 200)) == 0 && ((struct stat *)(h + 200))->st_size == 5 && stat(h + 1000, &st) == 0);
	STEP("calls ok");
	CHECK((m = mmap(h, 4096, 3, MAP_SHARED | MAP_FIXED, f, 0)) == h && !strcmp(m, "high"));
	m[0] = 'H';
	CHECK(munmap(p[2], BIG) == 0 && pread(f, &c, 1, 0) == 1 && c == 'H' && write(f, h, 5) == -1 && errno == EFAULT);
	STEP("mapping ok");
	unlink(name);
	PASS("high");
}
