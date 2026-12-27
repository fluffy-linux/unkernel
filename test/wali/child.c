// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* SIGCHLD for whoever waits for it (sigwait and poll in a thread, a signalfd), wait4 and waitid with it blocked, SA_NOCLDSTOP and SA_NOCLDWAIT. "nothread": no threads; "many N": N forks, one after the other, of a program with 8 MiB in use; "end fifo|wait": a thread ends the program while the first waits */
#include "t.h"
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <sys/signalfd.h>
#include <sys/wait.h>
#include <sys/stat.h>
#include <time.h>
static volatile int n;
static volatile pthread_t who;
static void h(int s) { n++; who = pthread_self(); }
static int child(int us, int code) { int f = fork(); if (!f) { if (us) usleep(us); _exit(code); } return f; }
static long ms(void) { struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t); return t.tv_sec * 1000 + t.tv_nsec / 1000000; }
static void *waiter(void *a) { int s = 0; sigset_t m; sigemptyset(&m); sigaddset(&m, SIGCHLD); sigwait(&m, &s); return (void *)(long)s; }
static void *poller(void *a) { sigset_t m; sigemptyset(&m); sigaddset(&m, SIGCHLD); pthread_sigmask(SIG_UNBLOCK, &m, 0); long r = poll(0, 0, 3000); return (void *)(r < 0 ? (long)errno : 0L); }
static void *ender(void *a) { usleep(50000); exit(5); }
int main(int argc, char **argv) {
	sigset_t c, o;
	siginfo_t si = {0};
	struct signalfd_siginfo ss;
	int st, f, g;
	pthread_t t;
	void *r;
	if (argc > 2 && !strcmp(argv[1], "many")) {
		char *big = malloc(8 << 20);
		memset(big, 1, 8 << 20);
		for (int i = 0; i < atoi(argv[2]); i++) CHECK((f = child(0, i & 63)) > 0 && waitpid(f, &st, 0) == f && WEXITSTATUS(st) == (i & 63) && big[i] == 1);
		PASS("child");
	}
	if (argc > 2 && !strcmp(argv[1], "end")) {
		mkfifo("/tmp/wali-cf", 0600);
		CHECK((f = child(3000000, 0)) > 0 && pthread_create(&t, 0, ender, 0) == 0);
		if (!strcmp(argv[2], "fifo")) open("/tmp/wali-cf", O_RDONLY);
		else waitpid(f, &st, 0);
		CHECK(0);
	}
	sigemptyset(&c);
	sigaddset(&c, SIGCHLD);
	CHECK(sigprocmask(SIG_BLOCK, &c, &o) == 0);
	CHECK((f = child(50000, 3)) > 0 && waitpid(f, &st, 0) == f && WEXITSTATUS(st) == 3);
	/* One that has ended already leaves the signal pending: the next wait still waits. */
	CHECK((f = child(150000, 4)) > 0 && (g = child(0, 5)) > 0 && waitpid(f, &st, 0) == f && WEXITSTATUS(st) == 4);
	CHECK(waitid(P_PID, g, &si, WEXITED | WNOWAIT) == 0 && si.si_pid == g && si.si_code == CLD_EXITED && si.si_status == 5 && waitpid(-1, &st, 0) == g);
	CHECK(waitpid(-1, &st, 0) == -1 && errno == ECHILD);
	CHECK((f = child(100000, 0)) > 0 && waitid(P_ALL, 0, &si, WEXITED | WNOHANG) == 0 && si.si_pid == 0 && waitid(P_ALL, 0, &si, WEXITED) == 0 && si.si_pid == f);
	STEP("wait4, waitid with SIGCHLD blocked");
	CHECK((f = signalfd(-1, &c, SFD_CLOEXEC)) >= 0);
	sigtimedwait(&c, &si, &(struct timespec){0, 0});
	CHECK((g = child(20000, 6)) > 0 && poll(&(struct pollfd){f, POLLIN}, 1, 2000) == 1 && read(f, &ss, sizeof(ss)) == sizeof(ss));
	CHECK(ss.ssi_signo == SIGCHLD && (int)ss.ssi_pid == g && ss.ssi_status == 6 && waitpid(g, 0, 0) == g);
	STEP("signalfd");
	struct sigaction sa = {.sa_handler = h, .sa_flags = SA_NOCLDSTOP};
	CHECK(sigaction(SIGCHLD, &sa, 0) == 0 && sigprocmask(SIG_SETMASK, &o, 0) == 0);
	CHECK((f = child(3000000, 0)) > 0 && kill(f, SIGSTOP) == 0 && waitpid(f, &st, WUNTRACED) == f && WIFSTOPPED(st) && n == 0);
	CHECK(kill(f, SIGCONT) == 0 && waitpid(f, &st, WCONTINUED) == f && WIFCONTINUED(st) && n == 0 && kill(f, SIGKILL) == 0 && waitpid(f, &st, 0) == f && WTERMSIG(st) == SIGKILL && n == 1);
	/* Another child's end: without SA_RESTART the wait ends. */
	CHECK((f = child(300000, 0)) > 0 && (g = child(50000, 0)) > 0 && waitpid(f, &st, 0) == -1 && errno == EINTR && n == 2 && waitpid(f, &st, 0) == f && waitpid(g, &st, 0) == g);
	STEP("SA_NOCLDSTOP, EINTR");
	sa.sa_handler = SIG_DFL;
	sa.sa_flags = SA_NOCLDWAIT;
	CHECK(sigaction(SIGCHLD, &sa, 0) == 0 && child(20000, 0) > 0 && waitpid(-1, &st, 0) == -1 && errno == ECHILD);
	CHECK(signal(SIGCHLD, SIG_IGN) == SIG_DFL && child(20000, 0) > 0 && waitpid(-1, &st, 0) == -1 && errno == ECHILD);
	signal(SIGCHLD, SIG_DFL);
	STEP("SA_NOCLDWAIT, SIG_IGN");
	if (argc > 1) PASS("child");
	CHECK(sigprocmask(SIG_BLOCK, &c, 0) == 0);
	for (int i = 0; i < 20; i++) {
		CHECK(pthread_create(&t, 0, waiter, 0) == 0);
		usleep(i * 1000);
		CHECK((f = child(0, 0)) > 0 && pthread_join(t, &r) == 0 && r == (void *)(long)SIGCHLD && waitpid(f, 0, 0) == f);
	}
	sa.sa_handler = h;
	sa.sa_flags = 0;
	n = 0;
	CHECK(sigaction(SIGCHLD, &sa, 0) == 0 && pthread_create(&t, 0, poller, 0) == 0 && usleep(100000) == 0);
	long at = ms();
	CHECK((f = child(0, 0)) > 0 && pthread_join(t, &r) == 0 && r == (void *)(long)EINTR && n == 1 && pthread_equal(who, t) && ms() - at < 2000 && waitpid(f, 0, 0) == f);
	STEP("sigwait and poll in a thread");
	PASS("child");
}
