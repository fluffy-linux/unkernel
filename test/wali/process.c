// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* What a program sees of its process: a socket's timeouts for read, write, readv and writev, every descriptor number, RLIMIT_NOFILE, /proc/self/exe and cmdline. "again": what it runs itself as through /proc/self/exe ("noexec": not) */
#include "t.h"
#include <signal.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/uio.h>
#include <time.h>
static long ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000 + t.tv_nsec / 1000000; }
static volatile int n;
static void h(int s) { n++; }
static int late(long t) { t = ms() - t; return t >= 190 && t < 3000; }
int main(int argc, char **argv) {
	static char b[1 << 20], name[4096];
	struct timeval tv = {0, 200000};
	struct iovec v[2] = {{b, 1}, {b + 1, sizeof(b) - 1}};
	struct rlimit l;
	int s[2], p[2], k, fd;
	long t, r;
	if (argc > 1 && !strcmp(argv[1], "again")) {
		CHECK(argc == 3 && !strcmp(argv[2], "x y"));
		STEP("again");
		PASS("process");
	}
	CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, s) == 0 && setsockopt(s[0], SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) == 0 && setsockopt(s[0], SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) == 0);
	t = ms();
	CHECK(read(s[0], b, 1) == -1 && errno == EAGAIN && late(t));
	t = ms();
	CHECK(readv(s[0], v, 2) == -1 && errno == EAGAIN && late(t));
	t = ms();
	CHECK((r = write(s[0], b, sizeof(b))) > 0 && r < (long)sizeof(b) && late(t));
	t = ms();
	CHECK(writev(s[0], v, 2) == -1 && errno == EAGAIN && late(t));
	CHECK(read(s[1], b, 100) == 100);
	STEP("SO_RCVTIMEO, SO_SNDTIMEO");
	/* A write that a pipe takes in part, until a handler ends it: what was written. */
	struct sigaction sa = {.sa_handler = h};
	CHECK(pipe(p) == 0 && sigaction(SIGALRM, &sa, 0) == 0 && setitimer(ITIMER_REAL, &(struct itimerval){{0, 0}, {0, 100000}}, 0) == 0);
	CHECK((r = write(p[1], b, sizeof(b))) == 65536 && n == 1);
	CHECK(setitimer(ITIMER_REAL, &(struct itimerval){{0, 0}, {0, 100000}}, 0) == 0 && write(p[1], b, sizeof(b)) == -1 && errno == EINTR && n == 2);
	STEP("write to a full pipe: EINTR");
	close(p[0]);
	close(p[1]);
	CHECK(getrlimit(RLIMIT_NOFILE, &l) == 0);
	for (k = 10; k < (int)l.rlim_cur; k++) CHECK(dup2(1, k) == k && close(k) == 0);
	CHECK(dup2(1, k) == -1 && errno == EBADF);
	l.rlim_cur = 32;
	CHECK(setrlimit(RLIMIT_NOFILE, &l) == 0 && getrlimit(RLIMIT_NOFILE, &l) == 0 && l.rlim_cur == 32);
	for (k = 0; (fd = dup(1)) >= 0; k = fd) ;
	CHECK(errno == EMFILE && k == 31);
	for (; k > 10; k--) close(k);
	STEP("descriptors up to RLIMIT_NOFILE");
	CHECK((k = readlink("/proc/self/exe", name, sizeof(name) - 1)) > 0 && strrchr(argv[0], '/') && !strcmp(strrchr(name, '/'), strrchr(argv[0], '/')) && readlink("/proc/self/exe", b, 3) == 3);
	CHECK((fd = open("/proc/self/exe", O_RDONLY)) >= 0 && read(fd, b, 4) == 4 && !memcmp(b, "\0asm", 4) && close(fd) == 0);
	CHECK((fd = open("/proc/self/cmdline", O_RDONLY)) >= 0 && (r = read(fd, b, sizeof(b))) > 0);
	for (k = 0, t = 0; k < argc; k++) { CHECK(!strcmp(b + t, argv[k])); t += strlen(argv[k]) + 1; }
	CHECK(t == r);
	STEP("/proc/self/exe and cmdline");
	if (argc > 1) PASS("process");
	fflush(stdout);
	execv("/proc/self/exe", (char *[]){"me", "again", "x y", 0});
	CHECK(0);
}
