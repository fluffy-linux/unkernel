// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* Calls that wait: a handler ends the open of a FIFO and sendfile, also when it comes just before them; sends of more than the socket holds are whole; sigwait */
#include "t.h"
#include <signal.h>
#include <sys/sendfile.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/wait.h>
#include <time.h>
#define N (3 << 20)
static volatile int n;
static void h(int s) { n++; }
/* Every 20 ms from then on: the first may come before the call that is to wait. */
static void after(int us) { struct itimerval t = {{0, us ? 20000 : 0}, {0, us}}; setitimer(ITIMER_REAL, &t, 0); }
int main(void) {
	struct sigaction sa = {.sa_handler = h};
	int p[2], s[2], f, st, sig;
	static char z[65536];
	char *big = calloc(1, N);
	unlink("/tmp/wali-fifo");
	CHECK(big && sigaction(SIGALRM, &sa, 0) == 0 && mkfifo("/tmp/wali-fifo", 0600) == 0);
	for (int i = 1; i <= 100; i++) {
		n = 0;
		after(i * 20);
		int r = open("/tmp/wali-fifo", i & 1 ? O_RDONLY : O_WRONLY);
		CHECK(r == -1 && errno == EINTR && n >= 1);
	}
	STEP("open of a FIFO: EINTR");
	CHECK((f = open("/tmp/wali-sf", O_RDWR | O_CREAT | O_TRUNC, 0600)) >= 0 && ftruncate(f, 1 << 20) == 0 && pipe(p) == 0 && write(p[1], z, 65536) == 65536);
	n = 0;
	after(50000);
	CHECK(sendfile(p[1], f, 0, 1 << 20) == -1 && errno == EINTR && n >= 1);
	after(0);
	STEP("sendfile to a full pipe: EINTR");
	pid_t c = fork();
	if (!c) { usleep(20000); f = open("/tmp/wali-fifo", O_WRONLY); _exit(write(f, "k", 1) != 1); }
	CHECK((f = open("/tmp/wali-fifo", O_RDONLY)) >= 0 && read(f, z, 1) == 1 && z[0] == 'k' && waitpid(c, &st, 0) == c && st == 0);
	STEP("a FIFO between two processes");
	for (int k = 0; k < 2; k++) {
		CHECK(socketpair(AF_UNIX, SOCK_STREAM, 0, s) == 0);
		c = fork();
		if (!c) { long got = 0, r; close(s[1]); usleep(20000); while ((r = read(s[0], z, sizeof(z))) > 0) got += r; _exit(got != N); }
		close(s[0]);
		struct iovec v[3] = {{big, 5}, {big, 2000000}, {big, N - 2000005}};
		struct msghdr m = {.msg_iov = v, .msg_iovlen = 3};
		CHECK((k ? sendmsg(s[1], &m, 0) : send(s[1], big, N, 0)) == N && close(s[1]) == 0 && waitpid(c, &st, 0) == c && st == 0);
	}
	STEP("send and sendmsg of 3 MiB are whole");
	sigset_t w, o;
	siginfo_t info;
	sigemptyset(&w);
	sigaddset(&w, SIGUSR2);
	sigaddset(&w, SIGCHLD);
	CHECK(sigprocmask(SIG_BLOCK, &w, &o) == 0 && kill(getpid(), SIGUSR2) == 0 && sigwait(&w, &sig) == 0 && sig == SIGUSR2);
	c = fork();
	if (!c) { usleep(50000); _exit(3); }
	CHECK(sigwaitinfo(&w, &info) == SIGCHLD && info.si_pid == c && waitpid(c, &st, 0) == c && WEXITSTATUS(st) == 3);
	CHECK(sigtimedwait(&w, 0, &(struct timespec){0, 20000000}) == -1 && errno == EAGAIN);
	n = 0;
	CHECK(setitimer(ITIMER_REAL, &(struct itimerval){{0, 0}, {0, 20000}}, 0) == 0);
	CHECK(sigtimedwait(&w, 0, &(struct timespec){0, 200000000}) == -1 && errno == EAGAIN && n == 1); /* libc waits on after EINTR */
	STEP("sigwait, sigwaitinfo, sigtimedwait");
	unlink("/tmp/wali-fifo");
	unlink("/tmp/wali-sf");
	PASS("waits");
}
