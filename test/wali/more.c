// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* What the others leave out: SA_RESTART, siglongjmp out of a handler, a mask in a handler, fork from a thread,
 * a failed execve, MAP_FIXED, an unknown system call, EFAULT for unmapped memory. "nofork", "nojmp", "nothread": without those. */
#include "t.h"
#include <pthread.h>
#include <setjmp.h>
#include <signal.h>
#include <sys/mman.h>
#include <sys/time.h>
#include <sys/wait.h>
__attribute__((import_module("wali"), import_name("SYS_io_uring_setup"))) long long io_uring_setup(int, void *);
static volatile sig_atomic_t got, masked;
static int p[2];
static sigjmp_buf env;
static void h(int s) { sigset_t m; sigprocmask(0, 0, &m); masked = sigismember(&m, s) && sigismember(&m, SIGUSR2); got = s; if (write(p[1], "r", 1) != 1) _exit(9); }
static void jump(int s) { siglongjmp(env, s); }
static void *forks(void *a) { pid_t k = fork(); if (!k) _exit(6); int st = 0; waitpid(k, &st, 0); return (void *)(long)WEXITSTATUS(st); }
static int no(int c, char **v, const char *w) { for (int i = 1; i < c; i++) if (!strcmp(v[i], w)) return 1; return 0; }
int main(int argc, char **argv) {
	struct sigaction sa = {.sa_handler = h, .sa_flags = SA_RESTART};
	struct itimerval it = {{0, 0}, {0, 20000}};
	char c = 0;
	sigset_t m;
	sigaddset(&sa.sa_mask, SIGUSR2);
	CHECK(pipe(p) == 0 && sigaction(SIGALRM, &sa, 0) == 0 && setitimer(ITIMER_REAL, &it, 0) == 0);
	CHECK(read(p[0], &c, 1) == 1 && c == 'r' && got == SIGALRM && masked);
	CHECK(sigprocmask(0, 0, &m) == 0 && !sigismember(&m, SIGALRM) && !sigismember(&m, SIGUSR2));
	STEP("SA_RESTART, sa_mask ok");
	CHECK(io_uring_setup(1, 0) == -ENOSYS);
	STEP("unknown call: ENOSYS");
	char *a = mmap(0, 65536, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
	CHECK(a != MAP_FAILED); a[4096] = 1; a[8192] = 2;
	CHECK(mmap(a + 4096, 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0) == a + 4096 && a[4096] == 0 && a[8192] == 2);
	CHECK(munmap(a + 4096, 4096) == 0 && write(p[1], a + 4096, 1) == -1 && errno == EFAULT);
	CHECK(mprotect(a, 4096, PROT_READ) == 0 && read(p[0], a, 1) == -1 && errno == EFAULT);
	STEP("MAP_FIXED, EFAULT ok");
	CHECK(execve("/no/such", (char *[]){"x", 0}, (char *[]){0}) == -1 && errno == ENOENT);
	STEP("failed execve ok");
	if (!no(argc, argv, "nojmp")) {
		sa.sa_handler = jump;
		CHECK(sigaction(SIGALRM, &sa, 0) == 0);
		int r = sigsetjmp(env, 1);
		if (!r) { setitimer(ITIMER_REAL, &it, 0); for (;;) pause(); }
		CHECK(r == SIGALRM && sigprocmask(0, 0, &m) == 0 && !sigismember(&m, SIGALRM));
		STEP("siglongjmp out of a handler ok");
	}
	if (!no(argc, argv, "nofork") && !no(argc, argv, "nothread")) {
		pthread_t t; void *r;
		CHECK(pthread_create(&t, 0, forks, 0) == 0 && pthread_join(t, &r) == 0 && (long)r == 6);
		STEP("fork from a thread ok");
	}
	PASS("more");
}
