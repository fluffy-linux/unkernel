// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The terminal module (posix-tty.h) with the process module's children and
// signals (posix-proc.h): SIGWINCH and job control, one check per mode
// (argv[1]), run and judged by test/wasi-binfmt.ts, on a terminal of
// test/wasi/pty.c. posix-tty.c is without the process module.
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#define _WASI_EMULATED_SIGNAL // its numbers only
#include <signal.h>
#include "posix-proc.h"
#include "posix-tty.h"

static int fails;
static void want(const char *what, int64_t got, int64_t expect)
{
	if (got == expect)
		return;
	fails++;
	printf("%s: %lld, want %lld\n", what, (long long)got, (long long)expect);
}
static int done(const char *what)
{
	if (!fails)
		printf("%s ok\n", what);
	return fails != 0;
}
static int32_t foreground(void)
{
	int32_t pgrp = -1;

	want("getpgrp", pt_getpgrp(0, &pgrp), 0);
	return pgrp;
}
/* sh -c CMD in a process group of its own. */
static int32_t job(const char *cmd)
{
	const char *argv[] = { "sh", "-c", cmd, 0 };
	int32_t pid = -1;

	fflush(stdout);
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "sh", .argv = argv, .flags = PP_SPAWN_SEARCH | PP_SPAWN_SETPGROUP }, &pid), 0);
	return pid;
}
static void ends(const char *what, int32_t pid, uint32_t state, uint32_t value)
{
	struct pp_status st = { 0 };

	want(what, pp_wait(pid, PP_WAIT_STOPPED, &st), 0);
	want(what, st.state, state);
	want(what, st.value, value);
}

/* A changed size is a SIGWINCH; the same one again is none. */
static int do_winch(void)
{
	struct pt_winsize w = { 0 };
	uint64_t taken = 0;
	int32_t fd = -1;

	want("SIGWINCH", SIGWINCH, 28);
	want("catch", pp_sigaction(SIGWINCH, PP_SIG_CATCH), 0);
	want("sigfd", pp_sigfd(&fd), 0);
	want("setwinsize", pt_setwinsize(0, &(struct pt_winsize){ 30, 100, 0, 0 }), 0);
	want("noticed", poll(&(struct pollfd){ .fd = fd, .events = POLLIN }, 1, 5000), 1);
	want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
	want("taken", taken, PP_SIGBIT(SIGWINCH));
	want("the same size", pt_setwinsize(0, &(struct pt_winsize){ 30, 100, 0, 0 }), 0);
	want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
	want("none", taken, 0);
	// Another process sets it, while this one waits for input.
	char c;
	const char *argv[] = { "sh", "-c", "sleep 0.3; stty rows 40 cols 120", 0 };
	int32_t pid = -1;
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "sh", .argv = argv, .flags = PP_SPAWN_SEARCH }, &pid), 0);
	want("read", read(0, &c, 1), -1);
	want("EINTR", errno, EINTR);
	want("sigtake", pp_sigtake(PP_SIGBIT(SIGWINCH), &taken), 0);
	want("taken", taken, PP_SIGBIT(SIGWINCH));
	want("getwinsize", pt_getwinsize(0, &w), 0);
	want("rows", w.rows, 40);
	want("cols", w.cols, 120);
	ends("stty", pid, PP_EXITED, 0);
	return done("winch");
}

/* A shell's job control: the terminal given to a job and taken back. */
static int do_jobs(void)
{
	int32_t own = foreground();
	struct pt_termios t;
	uint64_t taken = 0;

	want("getattr", pt_getattr(0, &t), 0);
	// A WASI program in the background is stopped as it sets the terminal, and goes on in the foreground.
	int32_t pid = job("exec /root/work/posix-tty.wasm set noflsh");
	ends("stopped by SIGTTOU", pid, PP_STOPPED, SIGTTOU);
	want("setpgrp to the job", pt_setpgrp(0, pid), 0);
	want("the foreground", foreground(), pid);
	want("continue", pp_kill(-pid, SIGCONT), 0);
	ends("the job", pid, PP_EXITED, 0);
	// This program is in the background now: SIGTTOU caught is EINTR, ignored the call is done.
	want("catch", pp_sigaction(SIGTTOU, PP_SIG_CATCH), 0);
	want("setattr in the background", pt_setattr(0, PT_NOW, &t), EINTR);
	want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
	want("taken", taken, PP_SIGBIT(SIGTTOU));
	want("setpgrp in the background", pt_setpgrp(0, own), EINTR);
	want("drain in the background", pt_drain(0), EINTR);
	want("flush in the background", pt_flush(0, PT_FLUSH_IN), EINTR);
	want("ignore", pp_sigaction(SIGTTOU, PP_SIG_IGN), 0);
	want("setpgrp back", pt_setpgrp(0, own), 0);
	want("the foreground", foreground(), own);
	struct pt_termios t1;
	want("getattr", pt_getattr(0, &t1), 0);
	want("what the job set", t1.lflag, t.lflag | PT_NOFLSH);
	want("setattr", pt_setattr(0, PT_NOW, &t), 0);
	return done("jobs");
}

int main(int argc, char **argv)
{
	const char *m = argc > 1 ? argv[1] : "";

	if (!strcmp(m, "winch")) return do_winch();
	if (!strcmp(m, "jobs")) return do_jobs();
	return 2;
}
