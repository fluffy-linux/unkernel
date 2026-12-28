// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A WASI program that imports the Linux module (unkernel-linux.h) and not the
// process module: a child it was started with, a pipe, a message, and WASI's
// paths from "/". Run and judged by test/wasi-binfmt.ts.
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include "unkernel-linux.h"

// arm64 system call numbers.
enum { NR_getcwd = 17, NR_pipe2 = 59, NR_kill = 129, NR_getpid = 172, NR_socketpair = 199, NR_wait4 = 260 };

static int fails;
static void want(const char *what, int64_t got, int64_t expect)
{
	if (got == expect)
		return;
	fails++;
	printf("%s: %lld, want %lld\n", what, (long long)got, (long long)expect);
}

int main(void)
{
	char cwd[256] = "", line[64], buf[8];
	int p[2], s[2], status = -1;

	want("has wait4", ul_has_syscall(NR_wait4, 0), 1);
	// The shell that exec'd this program had started it: it ends while this waits.
	want("a child", ul_call(NR_wait4, ul_imm(-1), ul_out(&status, 4), ul_imm(0), ul_imm(0)) > 0, 1);
	want("its exit status", status, 7 << 8);
	want("no other", ul_call(NR_wait4, ul_imm(-1), ul_out(&status, 4), ul_imm(0), ul_imm(0)), -10 /* ECHILD */);
	want("kill 0", ul_call(NR_kill, ul_imm(ul_syscall(NR_getpid, 0, 0)), ul_imm(0)), 0);
	want("pipe2", ul_call(NR_pipe2, ul_out(p, 8), ul_imm(02000000)), 0);
	want("write", write(p[1], "ab", 2), 2);
	want("read", read(p[0], buf, 8), 2);
	want("socketpair", ul_call(NR_socketpair, ul_imm(1), ul_imm(1), ul_imm(0), ul_out(s, 8)), 0);
	struct ul_iovec iov[] = { { "a ", 2 }, { "message", 7 } }, in = { line, sizeof(line) };
	want("sendmsg", ul_sendmsg(s[0], &(struct ul_msghdr){ .iov = iov, .iovlen = 2 }, 0), 9);
	want("recvmsg", ul_recvmsg(s[1], &(struct ul_msghdr){ .iov = &in, .iovlen = 1 }, 0) == 9 && !memcmp(line, "a message", 9), 1);
	want("a sleep", poll(0, 0, 20), 0);
	want("getcwd", ul_call(NR_getcwd, ul_out(cwd, sizeof(cwd)), ul_imm(sizeof(cwd))), strlen(cwd) + 1);
	for (int i = 0; i < 2; i++) {
		if (i)
			want("libc chdir", chdir(cwd), 0);
		FILE *f = fopen("etc/hostname", "r");
		printf("%s", f && fgets(line, sizeof(line), f) ? line : "none\n");
		if (f)
			fclose(f);
	}
	if (!fails)
		printf("alone ok\n");
	return fails != 0;
}
