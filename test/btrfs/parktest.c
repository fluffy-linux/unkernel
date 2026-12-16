// SPDX-License-Identifier: GPL-2.0-or-later
// Guest side of test/btrfs-park.test.ts: init (PID 1) on a btrfs root,
// mounted read-write by the kernel, which the host saves and restores
// while btrfs's kernel threads (btrfs-cleaner, btrfs-transaction) run.
// Static aarch64 musl, built by the test:
//
//   zig cc -target aarch64-linux-musl -mcpu=generic -static -O2 -s -o parktest test/btrfs/parktest.c
//
// It writes /kept (fsync'd) and says "parktest: ready", then answers one
// line from the console (fd 0) at a time:
//   commit  writes /dirty without syncing it and waits until
//           btrfs-transaction has committed it on its own (the file
//           system's commit count, /sys/fs/btrfs/<fsid>/commit_stats, up
//           within 10 s; the root is mounted with commit=1):
//           "parktest: committed N" (the new count)
//   check   /kept and /dirty hold what was written: "parktest: kept"
//   done    syncs and powers off.
// A line it can't answer or a check that fails: "parktest: FAIL ...", and
// it halts.
#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <time.h>
#include <unistd.h>

static void fail(const char *what)
{
	printf("parktest: FAIL %s\n", what);
	fflush(stdout);
	sync();
	reboot(RB_HALT_SYSTEM);
	for (;;)
		pause();
}

static void put(const char *path, const char *text, int durable)
{
	int fd = open(path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
	if (fd < 0 || write(fd, text, strlen(text)) != (ssize_t)strlen(text) || (durable && fsync(fd)) || close(fd))
		fail(path);
}

static int holds(const char *path, const char *text)
{
	char buf[64] = { 0 };
	int fd = open(path, O_RDONLY);
	ssize_t n = fd < 0 ? -1 : read(fd, buf, sizeof buf - 1);
	if (fd >= 0)
		close(fd);
	return n == (ssize_t)strlen(text) && !memcmp(buf, text, n);
}

/* The root's commit count, from its directory under /sys/fs/btrfs. */
static long commits(void)
{
	static char stats[300];
	if (!stats[0]) {
		DIR *d = opendir("/sys/fs/btrfs");
		struct dirent *e;
		while (d && (e = readdir(d))) {
			snprintf(stats, sizeof stats, "/sys/fs/btrfs/%s/commit_stats", e->d_name);
			if (!access(stats, R_OK))
				break;
			stats[0] = 0;
		}
		if (d)
			closedir(d);
		if (!stats[0])
			fail("no /sys/fs/btrfs/<fsid>/commit_stats");
	}
	long n = -1;
	FILE *f = fopen(stats, "r");
	if (!f || fscanf(f, "commits %ld", &n) != 1)
		fail(stats);
	fclose(f);
	return n;
}

int main(void)
{
	char line[64];
	if (mount("proc", "/proc", "proc", 0, NULL) || mount("sysfs", "/sys", "sysfs", 0, NULL))
		fail("mount /proc and /sys");
	setvbuf(stdout, NULL, _IOLBF, 0);
	put("/kept", "kept\n", 1);
	printf("parktest: ready\n");
	while (fgets(line, sizeof line, stdin)) {
		line[strcspn(line, "\r\n")] = 0;
		if (!strcmp(line, "commit")) {
			long was = commits(), now = was;
			put("/dirty", "dirty\n", 0);
			for (int i = 0; i < 100 && now == was; i++) {
				nanosleep(&(struct timespec){ .tv_nsec = 100000000 }, NULL);
				now = commits();
			}
			if (now == was)
				fail("no commit within 10 s of a write (btrfs-transaction)");
			printf("parktest: committed %ld\n", now);
		} else if (!strcmp(line, "check")) {
			if (!holds("/kept", "kept\n") || !holds("/dirty", "dirty\n"))
				fail("/kept or /dirty lost what was written");
			printf("parktest: kept\n");
		} else if (!strcmp(line, "done")) {
			sync();
			reboot(RB_POWER_OFF);
		} else if (line[0]) {
			fail(line);
		}
	}
	fail("the console's input ended");
}
