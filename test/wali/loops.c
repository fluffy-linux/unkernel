// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* Handlers in loops that make no system call: in the program's thread, its others and a forked child, and siglongjmp out of one.
 * Args "nofork", "nothread": without those, and "nofork" without siglongjmp too. */
#include "t.h"
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <sys/time.h>
#include <sys/wait.h>
static volatile sig_atomic_t n;
static volatile int in;
static __thread volatile int here;
static sigjmp_buf env;
static __attribute__((noinline)) void scribble(volatile char *p, int k) { for (int i = 0; i < k; i++) p[i] = 0x55; }
static void h(int s) { volatile char a[600]; scribble(a, 600); n++; here++; }
static void jump(int s) { siglongjmp(env, 7); }
static void every(int us) { struct itimerval t = {{0, us}, {0, us}}; setitimer(ITIMER_REAL, &t, 0); }
/* A leaf with an array on its stack, which a handler must not touch */
static __attribute__((noinline)) unsigned leaf(unsigned seed, int rounds) {
	volatile unsigned a[16];
	for (int i = 0; i < 16; i++) a[i] = seed + i;
	for (int r = 0; r < rounds; r++) { unsigned k = r % 16; a[k] = a[k] * 31 + a[(k + 5) % 16]; }
	unsigned x = 0;
	for (int i = 0; i < 16; i++) x ^= a[i] * (i + 1);
	return x;
}
static void *spin(void *a) { in = 1; while (!here) ; return (void *)(long)here; }
static int no(int c, char **v, const char *w) { for (int i = 1; i < c; i++) if (!strcmp(v[i], w)) return 1; return 0; }
int main(int argc, char **argv) {
	struct sigaction sa = {.sa_handler = h};
	pthread_t t;
	void *r;
	int st;
	unsigned long k = 0;
	unsigned want = leaf(3, 3000000);
	CHECK(sigaction(SIGALRM, &sa, 0) == 0 && sigaction(SIGUSR1, &sa, 0) == 0);
	every(10000);
	while (n < 5) k++;
	CHECK(k > 0);
	STEP("five signals in an empty loop");
	n = 0;
	for (int i = 0; i < 1000 && n < 50; i++) CHECK(leaf(3, 3000000) == want);
	CHECK(n >= 50);
	every(0);
	STEP("a leaf function's stack is left alone");
	if (!no(argc, argv, "nofork")) {
		sa.sa_handler = jump;
		CHECK(sigaction(SIGUSR2, &sa, 0) == 0);
		sa.sa_handler = h;
		for (int i = 0; i < 20; i++) {
			volatile int go = 1;
			pid_t c = 0;
			if (!sigsetjmp(env, 1)) {
				pid_t me = getpid();
				if (!(c = fork())) { usleep(3000); kill(me, SIGUSR2); _exit(0); }
				while (go) ;
			}
			CHECK(waitpid(-1, &st, 0) > 0 && st == 0);
		}
		STEP("siglongjmp out of a loop, twenty times");
		pid_t c = fork();
		if (!c) { n = 0; every(5000); while (n < 3) ; _exit(4); }
		CHECK(waitpid(c, &st, 0) == c && WIFEXITED(st) && WEXITSTATUS(st) == 4);
		STEP("in a forked child");
	}
	if (!no(argc, argv, "nothread")) {
		for (int i = 0; i < 20; i++) {
			in = 0;
			CHECK(pthread_create(&t, 0, spin, 0) == 0);
			while (!in) usleep(500);
			CHECK(pthread_kill(t, SIGUSR1) == 0 && pthread_join(t, &r) == 0 && (long)r == 1 && here > 0);
		}
		STEP("in another thread");
	}
	PASS("loops");
}
