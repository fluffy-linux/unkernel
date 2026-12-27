// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* fork + wait4: exit status, separate memory, shared fds, signal death, WNOHANG, rusage */
#include "t.h"
#include <signal.h>
#include <sys/resource.h>
#include <sys/wait.h>
int main(void) {
	int p[2], st, x = 1; char b[16];
	CHECK(pipe(p) == 0);
	pid_t parent = getpid(), k = fork();
	CHECK(k >= 0);
	if (!k) {
		x = 2;
		int ok = getppid() == parent && getpid() != parent && x == 2;
		write(p[1], ok ? "child" : "wrong", 5);
		_exit(42);
	}
	CHECK(read(p[0], b, 5) == 5 && !memcmp(b, "child", 5));
	struct rusage ru;
	CHECK(wait4(k, &st, 0, &ru) == k && WIFEXITED(st) && WEXITSTATUS(st) == 42 && x == 1);
	STEP("fork, exit status, copied memory ok");
	k = fork();
	CHECK(k >= 0);
	if (!k) for (;;) pause();
	CHECK(waitpid(k, &st, WNOHANG) == 0 && kill(k, SIGKILL) == 0 && waitpid(-1, &st, 0) == k && WIFSIGNALED(st) && WTERMSIG(st) == SIGKILL);
	CHECK(waitpid(-1, &st, 0) == -1 && errno == ECHILD);
	STEP("kill and reap ok");
	PASS("fork");
}
