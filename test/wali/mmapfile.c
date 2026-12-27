// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* file-backed mmap: private read, MAP_SHARED write + msync, offset, visibility */
#include "t.h"
#include <sys/mman.h>
int main(void) {
	char path[] = "/tmp/wali-mm-XXXXXX", b[8] = {0};
	int fd = mkstemp(path);
	CHECK(fd >= 0 && ftruncate(fd, 3 * 65536) == 0 && pwrite(fd, "page0", 5, 0) == 5 && pwrite(fd, "page1", 5, 4096) == 5 && pwrite(fd, "end", 3, 131072) == 3);
	char *p = mmap(0, 8192, PROT_READ, MAP_PRIVATE, fd, 0);
	CHECK(p != MAP_FAILED && !memcmp(p, "page0", 5) && !memcmp(p + 4096, "page1", 5) && p[100] == 0);
	STEP("private read ok");
	char *o = mmap(0, 4096, PROT_READ, MAP_PRIVATE, fd, 4096);
	CHECK(o != MAP_FAILED && !memcmp(o, "page1", 5));
	CHECK(munmap(o, 4096) == 0);
	STEP("offset ok");
	char *w = mmap(0, 8192, PROT_READ | PROT_WRITE, MAP_PRIVATE, fd, 0);
	CHECK(w != MAP_FAILED);
	w[0] = 'X';
	CHECK(pread(fd, b, 5, 0) == 5 && !memcmp(b, "page0", 5) && munmap(w, 8192) == 0);
	STEP("private write stays private");
	char *s = mmap(0, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	CHECK(s != MAP_FAILED);
	memcpy(s, "SHARE", 5);
	CHECK(msync(s, 8192, MS_SYNC) == 0 && pread(fd, b, 5, 0) == 5 && !memcmp(b, "SHARE", 5));
	STEP("shared write + msync reaches the file");
	memcpy(s + 4096, "UNMAP", 5);
	CHECK(munmap(s, 8192) == 0 && pread(fd, b, 5, 4096) == 5 && !memcmp(b, "UNMAP", 5));
	STEP("shared write + munmap reaches the file");
	s = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
	CHECK(s != MAP_FAILED && pwrite(fd, "LIVE!", 5, 0) == 5);
	STEP("pwrite visible through MAP_SHARED without remap: %s", !memcmp(s, "LIVE!", 5) ? "yes" : "no");
	errno = 0;
	CHECK(mmap(0, 4096, PROT_READ, MAP_PRIVATE, 999, 0) == MAP_FAILED);
	STEP("mmap of a bad fd: %s", errno == EBADF ? "EBADF" : strerror(errno)); /* iwasm: EPERM (returns -1) */
	unlink(path);
	PASS("mmapfile");
}
