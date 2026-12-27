// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* openat read write pread pwrite lseek fstat stat getdents64 rename unlink ftruncate mkdir symlink getcwd */
#include "t.h"
#include <dirent.h>
#include <sys/stat.h>
int main(void) {
	char dir[] = "/tmp/wali-io-XXXXXX", b[64] = {0}, p[128];
	CHECK(mkdtemp(dir));
	CHECK(chdir(dir) == 0 && getcwd(p, sizeof p) && !strcmp(p, dir));
	int d = open(".", O_RDONLY | O_DIRECTORY);
	CHECK(d >= 0);
	int fd = openat(d, "a", O_RDWR | O_CREAT | O_EXCL, 0640);
	CHECK(fd >= 0);
	CHECK(open("a", O_CREAT | O_EXCL | O_RDWR, 0600) == -1 && errno == EEXIST);
	CHECK(write(fd, "hello world", 11) == 11);
	CHECK(lseek(fd, 6, SEEK_SET) == 6 && read(fd, b, sizeof b) == 5 && !strcmp(b, "world"));
	CHECK(pwrite(fd, "J", 1, 0) == 1 && pread(fd, b, 5, 0) == 5 && !memcmp(b, "Jello", 5));
	/* past 4 GiB: 64-bit offsets */
	off_t big = 5LL << 30;
	CHECK(lseek(fd, big, SEEK_SET) == big && lseek(fd, 0, SEEK_CUR) == big);
	CHECK(pwrite(fd, "x", 1, big) == 1);
	struct stat st;
	CHECK(fstat(fd, &st) == 0 && st.st_size == big + 1);
	CHECK(ftruncate(fd, 11) == 0);
	CHECK(fstat(fd, &st) == 0 && st.st_size == 11 && S_ISREG(st.st_mode) && (st.st_mode & 0777) == 0640 && st.st_nlink == 1);
	CHECK(st.st_uid == getuid() && st.st_mtim.tv_sec > 1600000000);
	STEP("offsets and fstat ok");
	CHECK(rename("a", "b") == 0 && stat("a", &st) == -1 && errno == ENOENT);
	CHECK(mkdir("sub", 0755) == 0 && symlink("b", "ln") == 0);
	CHECK(lstat("ln", &st) == 0 && S_ISLNK(st.st_mode));
	CHECK(readlink("ln", b, sizeof b) == 1 && b[0] == 'b');
	int n = 0, dirs = 0, links = 0, files = 0;
	close(d);
	CHECK((d = open(".", O_RDONLY | O_DIRECTORY)) >= 0); /* btrfs lists only what existed at open */
	DIR *dp = fdopendir(d);
	CHECK(dp);
	for (struct dirent *e; (e = readdir(dp)); n++) {
		CHECK(e->d_ino);
		if (!strcmp(e->d_name, "sub")) dirs += e->d_type == DT_DIR;
		if (!strcmp(e->d_name, "ln")) links += e->d_type == DT_LNK;
		if (!strcmp(e->d_name, "b")) files += e->d_type == DT_REG;
	}
	closedir(dp);
	STEP("readdir: %d entries, sub %d ln %d b %d", n, dirs, links, files);
	CHECK(n == 5 && dirs == 1 && links == 1 && files == 1);
	/* a directory larger than one getdents buffer */
	CHECK(chdir("sub") == 0);
	for (int i = 0; i < 300; i++) { snprintf(p, sizeof p, "file-with-a-longish-name-%03d", i); int f = open(p, O_CREAT | O_WRONLY, 0600); CHECK(f >= 0); close(f); }
	CHECK((dp = opendir(".")));
	for (n = 0; readdir(dp); n++) ;
	closedir(dp);
	CHECK(n == 302);
	for (int i = 0; i < 300; i++) { snprintf(p, sizeof p, "file-with-a-longish-name-%03d", i); CHECK(unlink(p) == 0); }
	CHECK(chdir("..") == 0);
	STEP("getdents64 over several buffers ok");
	FILE *f = fopen("b", "a+");
	CHECK(f && fprintf(f, " %d", 42) == 3 && fseek(f, 0, SEEK_SET) == 0);
	CHECK(fgets(b, sizeof b, f) && !strcmp(b, "Jello world 42"));
	fclose(f);
	CHECK(unlink("b") == 0 && unlink("ln") == 0 && rmdir("sub") == 0);
	close(fd);
	CHECK(read(fd, b, 1) == -1 && errno == EBADF);
	CHECK(rmdir(dir) == 0);
	PASS("fileio");
}
