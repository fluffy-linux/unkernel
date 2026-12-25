// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest program (aarch64) for test/wasm-programs-stress.ts: ptrace on a
// program that kwprog runs.
//   tracer run CMD [ARG...]      trace CMD from its start (PTRACE_SYSCALL):
//                                prints its openat and exit_group stops as
//                                "name(args)", then how it ended
//   tracer attach PID            attach to PID, read its registers, step it to
//                                its next stop, detach: prints what it saw
//   tracer inject PID NR         attach, make its next system call NR (with
//                                arguments 0), detach: prints how it goes on
#include <elf.h>
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef NT_ARM_SYSTEM_CALL
#define NT_ARM_SYSTEM_CALL 0x404
#endif

struct regs { unsigned long x[31], sp, pc, pstate; };

static void fail(const char *what)
{
	perror(what);
	exit(1);
}

static struct regs get(pid_t pid)
{
	struct regs r;
	struct iovec v = { &r, sizeof(r) };

	if (ptrace(PTRACE_GETREGSET, pid, (void *)NT_PRSTATUS, &v))
		fail("GETREGSET");
	return r;
}

static void ended(int st)
{
	if (WIFEXITED(st))
		printf("exit %d\n", WEXITSTATUS(st));
	else if (WIFSIGNALED(st))
		printf("signal %d\n", WTERMSIG(st));
	else
		printf("status %x\n", st);
}

static int run(char **argv)
{
	int st, entry = 0;
	pid_t pid = fork();

	if (!pid) {
		ptrace(PTRACE_TRACEME, 0, 0, 0);
		raise(SIGSTOP);
		execvp(argv[0], argv);
		_exit(127);
	}
	waitpid(pid, &st, 0);
	ptrace(PTRACE_SETOPTIONS, pid, 0, PTRACE_O_TRACESYSGOOD);
	for (int sig = 0;;) {
		if (ptrace(PTRACE_SYSCALL, pid, 0, sig))
			fail("SYSCALL");
		if (waitpid(pid, &st, 0) < 0)
			fail("waitpid");
		sig = 0;
		if (!WIFSTOPPED(st))
			break;
		if (WSTOPSIG(st) == (SIGTRAP | 0x80)) {
			struct regs r = get(pid);

			entry = !entry;
			if (entry && r.x[8] == 56) {
				/* The path is in the window, which the process has mapped. */
				char path[64] = "";

				for (int i = 0; i < 56; i += 8) {
					errno = 0;
					*(long *)(path + i) = ptrace(PTRACE_PEEKDATA, pid, r.x[1] + i, 0);
					if (errno || memchr(path + i, 0, 8))
						break;
				}
				printf("openat(%s)\n", path);
			} else if (entry && r.x[8] == 94) {
				printf("exit_group(%d)\n", (int)r.x[0]);
			}
		} else if (WSTOPSIG(st) == SIGTRAP) {
			entry = 0; /* execve() */
		} else {
			sig = WSTOPSIG(st);
		}
	}
	ended(st);
	return 0;
}

int main(int argc, char **argv)
{
	int st;
	pid_t pid;

	setvbuf(stdout, 0, _IOLBF, 0);
	if (argc >= 3 && !strcmp(argv[1], "run"))
		return run(argv + 2);
	if (argc < 3)
		return 2;
	pid = atoi(argv[2]);
	if (ptrace(PTRACE_ATTACH, pid, 0, 0))
		fail("ATTACH");
	if (waitpid(pid, &st, __WALL) < 0)
		fail("waitpid");
	printf("attached: %s\n", WIFSTOPPED(st) && WSTOPSIG(st) == SIGSTOP ? "stopped" : "?");
	printf("in system call %ld\n", get(pid).x[8]);
	ptrace(PTRACE_SETOPTIONS, pid, 0, PTRACE_O_TRACESYSGOOD);
	if (argc == 4 && !strcmp(argv[1], "inject")) {
		int nr = atoi(argv[3]);
		struct iovec v = { &nr, sizeof(nr) };

		/* The call it was in goes on or restarts; its next entry gets NR. */
		if (ptrace(PTRACE_SYSCALL, pid, 0, 0))
			fail("SYSCALL");
		waitpid(pid, &st, __WALL);
		if (ptrace(PTRACE_SETREGSET, pid, (void *)NT_ARM_SYSTEM_CALL, &v))
			fail("SETREGSET");
		printf("injected %d\n", nr);
	}
	if (ptrace(PTRACE_DETACH, pid, 0, 0))
		fail("DETACH");
	printf("detached\n");
	return 0;
}
