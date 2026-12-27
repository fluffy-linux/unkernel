// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* Signals for threads, also libc's own for set*id: a handler runs in the thread that pthread_kill() names, and ends its waits; a default action ends the process. Threads in a forked child */
#include "t.h"
#include <pthread.h>
#include <signal.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
static volatile int hits, stop;
static _Atomic int in;
static __thread volatile int here;
static int p[2];
static void h(int s) { hits++; here++; }
static void *rd(void *a) { char c; in = 1; long r = read(p[0], &c, 1); return (void *)(r < 0 && errno == EINTR && here == 1 ? 1L : 0L); }
static void *zz(void *a) { in = 1; long r = nanosleep(&(struct timespec){5, 0}, 0); return (void *)(r < 0 && errno == EINTR && here == 1 ? 1L : 0L); }
static void *ff(void *a) { in = 1; long r = open("/tmp/wali-ff", O_RDONLY); return (void *)(r < 0 && errno == EINTR && here == 1 ? 1L : 0L); }
static void *spin(void *a) { in = 1; while (!stop) sched_yield(); return (void *)(long)here; }
static void *storm(void *a) { char c; long n = 0; in = 1; while (!stop) if (read(p[0], &c, 1) < 0 && errno == EINTR) n++; return (void *)n; }
static void *sleeper(void *a) { sleep(5); return 0; }
static void *add(void *a) { return (void *)((long)a + 1); }
static void *block(void *a) { char c; read(p[0], &c, 1); return (void *)(long)getuid(); }
static void *loop(void *a) { while (!stop) ; return (void *)(long)getuid(); }
static void *up(void *a) { return (void *)(long)(raise(SIGUSR1) == 0 && here == 1); }
int main(void) {
	struct sigaction sa = {.sa_handler = h};
	void *(*f[])(void *) = {rd, zz, ff}, *r;
	const char *name[] = {"read", "nanosleep", "open of a FIFO"};
	pthread_t t;
	int st;
	unlink("/tmp/wali-ff");
	CHECK(sigaction(SIGUSR1, &sa, 0) == 0 && pipe(p) == 0 && mkfifo("/tmp/wali-ff", 0600) == 0);
	CHECK(pthread_create(&t, 0, up, 0) == 0 && pthread_join(t, &r) == 0 && r && here == 0);
	STEP("raise in a thread");
	for (int i = 0; i < 3; i++) {
		in = 0;
		CHECK(pthread_create(&t, 0, f[i], 0) == 0);
		while (!in) usleep(1000);
		usleep(50000);
		CHECK(pthread_kill(t, SIGUSR1) == 0 && pthread_join(t, &r) == 0 && r && here == 0);
		STEP("%s in a thread: EINTR", name[i]);
	}
	in = 0;
	CHECK(pthread_create(&t, 0, spin, 0) == 0);
	while (!in) usleep(1000);
	CHECK(pthread_kill(t, SIGUSR1) == 0);
	for (int i = 0, n = hits; i < 1000 && hits == n; i++) usleep(1000);
	stop = 1;
	CHECK(pthread_join(t, &r) == 0 && (long)r == 1);
	STEP("a thread in a loop of calls");
	/* A signal just before the wait is not lost: the next is sent only once this one was seen. */
	stop = in = 0;
	CHECK(pthread_create(&t, 0, storm, 0) == 0);
	while (!in) usleep(1000);
	for (int i = 0; i < 500; i++) {
		int n = hits;
		CHECK(pthread_kill(t, SIGUSR1) == 0);
		for (int k = 0; k < 2000 && hits == n; k++) usleep(500);
		CHECK(hits == n + 1);
	}
	stop = 1;
	CHECK(write(p[1], "x", 1) == 1 && pthread_join(t, 0) == 0);
	STEP("500 signals, 500 handlers");
	pid_t c = fork();
	if (!c) { if (pthread_create(&t, 0, add, (void *)41)) _exit(1); pthread_join(t, &r); _exit((int)(long)r); }
	CHECK(waitpid(c, &st, 0) == c && WIFEXITED(st) && WEXITSTATUS(st) == 42);
	STEP("a thread in a forked child");
	c = fork();
	if (!c) { pthread_create(&t, 0, sleeper, 0); usleep(20000); pthread_kill(t, SIGTERM); sleep(5); _exit(1); }
	CHECK(waitpid(c, &st, 0) == c && WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM);
	STEP("a default action ends the process");
	if (getuid() == 0) {
		c = fork();
		if (!c) {
			pthread_t u;
			void *q;
			stop = 0;
			if (pipe(p) || pthread_create(&t, 0, block, 0) || pthread_create(&u, 0, loop, 0)) _exit(1);
			usleep(20000);
			if (setgid(1000) || setuid(1000) || getuid() != 1000 || getgid() != 1000 || setuid(0) != -1) _exit(2);
			stop = 1;
			if (write(p[1], "x", 1) != 1 || pthread_join(t, &r) || pthread_join(u, &q)) _exit(3);
			_exit((long)r == 1000 && (long)q == 1000 ? 5 : 4);
		}
		CHECK(waitpid(c, &st, 0) == c);
		if (st != 5 << 8) STEP("FAIL status %x", st);
	}
	STEP("setuid with threads that wait and compute");
	unlink("/tmp/wali-ff");
	PASS("thrsig");
}
