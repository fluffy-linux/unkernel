// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* Mappings of files: MAP_SHARED ones write only what changed, need no descriptor and leave the file's locks; private ones as new after MADV_DONTNEED.
 * Then, but with "nofork", what a child and its parent share. (No atomic operation between them: js/core/wasi-wali.ts, Memory.) */
#include "t.h"
#include <sys/mman.h>
#include <sys/wait.h>
static char at(int f, long off) { char c = 0; pread(f, &c, 1, off); return c ? c : '0'; }
static int locked(int f) { /* by this process, as another sees it */
	int st; pid_t c = fork();
	if (!c) { struct flock l = {.l_type = F_WRLCK}; _exit(fcntl(f, F_GETLK, &l) == 0 && l.l_type != F_UNLCK); }
	return waitpid(c, &st, 0) == c && WEXITSTATUS(st) == 1;
}
static void between(int f) {
	int go[2], st; char k;
	char *p = mmap(0, 8192, 3, MAP_SHARED, f, 0);
	CHECK(p != MAP_FAILED && pipe(go) == 0);
	p[4096] = 'A';
	pid_t c = fork();
	if (!c) { close(go[1]); read(go[0], &k, 1); _exit(p[4096] == 'B' ? 5 : 6); }
	p[4096] = 'B';
	CHECK(msync(p, 8192, MS_SYNC) == 0 && at(f, 4096) == 'B' && write(go[1], "k", 1) == 1 && waitpid(c, &st, 0) == c && at(f, 4096) == 'B' && WEXITSTATUS(st) == 5);
	munmap(p, 8192);
	STEP("a child does not write back what its parent had changed, and sees what it changes");
	struct flock l = {.l_type = F_WRLCK};
	CHECK(fcntl(f, F_SETLK, &l) == 0 && (p = mmap(0, 4096, PROT_READ, MAP_SHARED, f, 0)) != MAP_FAILED && munmap(p, 4096) == 0 && locked(f));
	STEP("munmap keeps the locks");
	int *n = mmap(0, 65536, 3, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
	CHECK(n != MAP_FAILED && n[0] == 0);
	c = fork();
	if (!c) { n[0] = 42; n[9000] = 43; write(go[1], "g", 1); while (n[1] != 7) usleep(1000); n[2] = 8; _exit(0); }
	CHECK(read(go[0], &k, 1) == 1 && n[0] == 42 && n[9000] == 43);
	n[1] = 7;
	CHECK(waitpid(c, &st, 0) == c && st == 0 && n[2] == 8);
	STEP("a shared anonymous mapping: after a pipe, a sleep and wait4");
	for (int i = 0; i < 4; i++) if (!fork()) { /* each its own turn, by a lock */
		for (int k = 0; k < 50; k++) { l.l_type = F_WRLCK; fcntl(f, F_SETLKW, &l); n[3]++; l.l_type = F_UNLCK; fcntl(f, F_SETLK, &l); }
		_exit(0);
	}
	l.l_type = F_UNLCK;
	CHECK(fcntl(f, F_SETLK, &l) == 0);
	for (int i = 0; i < 4; i++) wait(0);
	CHECK(n[3] == 200);
	STEP("a counter that four processes take turns with");
	munmap(n, 65536);
}
int main(int argc, char **argv) {
	char a[] = "/tmp/wali-sm-XXXXXX", b[] = "/tmp/wali-so-XXXXXX", buf[4096], *p;
	int f = mkstemp(a), g = mkstemp(b);
	CHECK(f >= 0 && g >= 0 && ftruncate(f, 8192) == 0 && write(g, "INNOCENT", 8) == 8);
	CHECK((p = mmap(0, 8192, 3, MAP_SHARED, f, 0)) != MAP_FAILED);
	p[0] = 'x';
	CHECK(pwrite(f, "y", 1, 100) == 1 && munmap(p, 8192) == 0 && at(f, 0) == 'x' && at(f, 100) == 'y');
	STEP("only the bytes that changed are written");
	CHECK((p = mmap(0, 8192, 3, MAP_SHARED, f, 0)) != MAP_FAILED);
	p[200] = 'm';
	CHECK(pwrite(f, "n", 1, 201) == 1 && msync(p, 8192, MS_SYNC) == 0 && p[201] == 'n' && p[200] == 'm' && at(f, 200) == 'm');
	STEP("msync goes both ways");
	for (int i = 3; i < 1024; i++) if (i != g) dup2(g, i);
	p[1] = 'z';
	CHECK(munmap(p, 8192) == 0);
	for (int i = 3; i < 1024; i++) if (i != g) close(i);
	CHECK(at(g, 0) == 'I' && at(g, 1) == 'N' && (f = open(a, O_RDWR)) >= 0 && at(f, 1) == 'z');
	STEP("descriptors closed and replaced: the mapping stays the file's");
	for (int i = 0; i < 4; i++) { memset(buf, 'a' + i, 4096); CHECK(pwrite(f, buf, 4096, i * 4096L) == 4096); }
	CHECK((p = mmap(0, 16384, 3, MAP_PRIVATE, f, 0)) != MAP_FAILED);
	memset(p, 'Z', 16384);
	CHECK(madvise(p + 4096, 4096, MADV_DONTNEED) == 0 && p[4095] == 'Z' && p[4096] == 'b' && p[8191] == 'b' && p[8192] == 'Z');
	CHECK((p = mremap(p, 4096, 12288, MREMAP_MAYMOVE)) != MAP_FAILED && p[0] == 'Z' && p[4096] == 'b' && p[8192] == 'c');
	STEP("MADV_DONTNEED and mremap of a part");
	CHECK(mmap(0, 4096, 3, MAP_SHARED, open(a, O_RDONLY), 0) == MAP_FAILED && errno == EACCES);
	CHECK((p = mmap(0, 4096, PROT_READ, MAP_SHARED, f, 0)) != MAP_FAILED && mprotect(p, 4096, 3) == 0);
	p[5] = '!';
	CHECK(msync(p, 4096, MS_SYNC) == 0 && at(f, 5) == '!');
	STEP("mprotect to writable");
	if (argc < 2 || strcmp(argv[1], "nofork")) between(f);
	unlink(a);
	unlink(b);
	PASS("shared");
}
