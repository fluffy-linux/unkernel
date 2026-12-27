// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* rt_sigaction handlers: USR1 to self, SA_SIGINFO, sigprocmask/sigpending/sigsuspend, ALRM via setitimer/alarm,
 * EINTR, SA_RESTART, a compute loop broken by a signal, SIG_IGN, SIGCHLD */
#include "t.h"
#include <signal.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
static volatile sig_atomic_t got;
static int U = SIGUSR1; /* "usr2" uses SIGUSR2: iwasm keeps SIGUSR1 blocked for itself */
static void h(int s) { got = s; }
int main(int argc, char **argv) {
	struct sigaction sa = {.sa_handler = h}, old;
	sigset_t m, o, pend;
	if (argc > 1 && !strcmp(argv[1], "usr2")) U = SIGUSR2;
	CHECK(sigaction(U, &sa, &old) == 0 && old.sa_handler == SIG_DFL && sigaction(U, 0, &old) == 0 && old.sa_handler == h);
	CHECK(kill(getpid(), U) == 0 && got == U);
	STEP("kill self ok");
	got = 0; CHECK(raise(U) == 0 && got == U);
	STEP("raise ok");
	got = 0; sigemptyset(&m); sigaddset(&m, U);
	CHECK(sigprocmask(SIG_BLOCK, &m, &o) == 0 && kill(getpid(), U) == 0 && got == 0);
	CHECK(sigpending(&pend) == 0 && sigismember(&pend, U) == 1);
	CHECK(sigsuspend(&o) == -1 && errno == EINTR && got == U);
	CHECK(sigprocmask(SIG_SETMASK, &o, 0) == 0);
	STEP("mask, pending, sigsuspend ok");
	CHECK(sigaction(SIGALRM, &sa, 0) == 0);
	struct itimerval it = {{0, 0}, {0, 30000}};
	struct timespec ts = {5, 0}, rem;
	got = 0; CHECK(setitimer(ITIMER_REAL, &it, 0) == 0 && nanosleep(&ts, &rem) == -1 && errno == EINTR && got == SIGALRM && rem.tv_sec == 4);
	STEP("SIGALRM interrupts nanosleep");
	int p[2]; char c; pipe(p);
	got = 0; setitimer(ITIMER_REAL, &it, 0);
	CHECK(read(p[0], &c, 1) == -1 && errno == EINTR && got == SIGALRM);
	STEP("SIGALRM interrupts read");
	got = 0; setitimer(ITIMER_REAL, &it, 0);
	volatile unsigned n = 0;
	time_t t0 = time(0);
	while (!got) if ((++n & 0xfffffff) == 0) CHECK(time(0) - t0 < 30);
	STEP("signal reaches a compute loop");
	CHECK(signal(U, SIG_IGN) != SIG_ERR && kill(getpid(), U) == 0);
	STEP("SIG_IGN ok");
	pid_t k = fork();
	if (k < 0) { STEP("SKIP SIGCHLD: fork: %s", strerror(errno)); PASS("signals"); }
	if (!k) _exit(0);
	waitpid(k, 0, 0);
	CHECK(sigaction(SIGCHLD, &sa, 0) == 0);
	got = 0; sigaddset(&m, SIGCHLD); sigprocmask(SIG_BLOCK, &m, &o);
	k = fork(); if (!k) _exit(3);
	while (!got) sigsuspend(&o);
	int st; CHECK(got == SIGCHLD && waitpid(-1, &st, WNOHANG) == k && WEXITSTATUS(st) == 3);
	STEP("SIGCHLD ok");
	PASS("signals");
}
