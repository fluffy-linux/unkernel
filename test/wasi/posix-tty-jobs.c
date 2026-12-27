// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The terminal module (posix-tty.h) with the process module's children and
// signals (posix-proc.h): SIGWINCH, job control, what waits for output, controlling
// terminals and a program on a pseudoterminal of this one's, one check per mode
// (argv[1]), run and judged by test/wasi-binfmt.ts, on a terminal of
// test/wasi/pty.c, or for `drain` a serial port. posix-tty.c is without the process module.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#define _WASI_EMULATED_SIGNAL // its numbers only
#include <signal.h>
#include "posix-proc.h"
#include "posix-tty.h"

static int fails;
static uint32_t known;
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

	want(what, pp_wait(pid, PP_WAIT_STOPPED, &st, sizeof(st), &(uint32_t){ 0 }), 0);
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
	want("setwinsize", pt_setwinsize(0, &(struct pt_winsize){ 30, 100, 0, 0 }, sizeof(struct pt_winsize)), 0);
	want("noticed", poll(&(struct pollfd){ .fd = fd, .events = POLLIN }, 1, 5000), 1);
	want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
	want("taken", taken, PP_SIGBIT(SIGWINCH));
	want("the same size", pt_setwinsize(0, &(struct pt_winsize){ 30, 100, 0, 0 }, sizeof(struct pt_winsize)), 0);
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
	want("getwinsize", pt_getwinsize(0, &w, sizeof(w), &known), 0);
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

	want("getattr", pt_getattr(0, &t, sizeof(t), &known), 0);
	// A WASI program in the background is stopped as it sets the terminal, and goes on in the foreground.
	int32_t pid = job("exec /root/work/posix-tty.wasm set noflsh");
	ends("stopped by SIGTTOU", pid, PP_STOPPED, SIGTTOU);
	want("setpgrp to the job", pt_setpgrp(0, pid), 0);
	want("the foreground", foreground(), pid);
	want("continue", pp_kill(-pid, SIGCONT), 0);
	ends("the job", pid, PP_EXITED, 0);
	// This program is in the background now: SIGTTOU caught is EINTR, ignored the call is done.
	want("catch", pp_sigaction(SIGTTOU, PP_SIG_CATCH), 0);
	want("setattr in the background", pt_setattr(0, PT_NOW, &t, sizeof(t)), EINTR);
	want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
	want("taken", taken, PP_SIGBIT(SIGTTOU));
	want("setpgrp in the background", pt_setpgrp(0, own), EINTR);
	want("drain in the background", pt_drain(0), EINTR);
	want("flush in the background", pt_flush(0, PT_FLUSH_IN), EINTR);
	want("ignore", pp_sigaction(SIGTTOU, PP_SIG_IGN), 0);
	want("setpgrp back", pt_setpgrp(0, own), 0);
	want("the foreground", foreground(), own);
	struct pt_termios t1;
	want("getattr", pt_getattr(0, &t1, sizeof(t1), &known), 0);
	want("what the job set", t1.lflag, t.lflag | PT_NOFLSH);
	want("setattr", pt_setattr(0, PT_NOW, &t, sizeof(t)), 0);
	return done("jobs");
}

/* The line "x" as if typed, so that there is input; it is echoed. */
static void type_line(void)
{
	printf("type x^J\n");
	fflush(stdout);
	want("typed", poll(&(struct pollfd){ .fd = 0, .events = POLLIN }, 1, 5000), 1);
}
static void interrupted(const char *what, ssize_t n, int sig)
{
	int e = errno;
	uint64_t taken = 0;

	want(what, n, -1);
	want(what, e, EINTR);
	want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
	want("taken", taken, PP_SIGBIT(sig));
}

/* A program in the background that reads the terminal, or writes to one with TOSTOP. */
static int do_background(void)
{
	int32_t own = foreground(), pid = job("sleep 30");
	struct pt_termios t0, t;
	char c = 0;

	want("getattr", pt_getattr(0, &t0, sizeof(t0), &known), 0);
	want("ignore SIGTTOU", pp_sigaction(SIGTTOU, PP_SIG_IGN), 0);
	want("catch SIGTTIN", pp_sigaction(SIGTTIN, PP_SIG_CATCH), 0);
	want("setpgrp to the job", pt_setpgrp(0, pid), 0);
	for (int i = 0; i < 4; i++) { // without input, then with some
		interrupted("read in the background", read(0, &c, 1), SIGTTIN);
		if (i == 1)
			type_line();
	}
	want("ignore SIGTTIN", pp_sigaction(SIGTTIN, PP_SIG_IGN), 0);
	want("read, SIGTTIN ignored", read(0, &c, 1), -1);
	want("read, SIGTTIN ignored", errno, EIO);
	t = t0;
	t.lflag |= PT_TOSTOP;
	want("tostop", pt_setattr(0, PT_NOW, &t, sizeof(t)), 0);
	want("catch SIGTTOU", pp_sigaction(SIGTTOU, PP_SIG_CATCH), 0);
	for (int i = 0; i < 3; i++)
		interrupted("write in the background", write(1, "nothing\n", 8), SIGTTOU);
	want("ignore SIGTTOU", pp_sigaction(SIGTTOU, PP_SIG_IGN), 0);
	want("write, SIGTTOU ignored", write(1, "", 0), 0);
	want("setattr back", pt_setattr(0, PT_NOW, &t0, sizeof(t0)), 0);
	want("setpgrp back", pt_setpgrp(0, own), 0);
	want("the input is still there", read(0, &c, 1), 1);
	want("x", c, 'x');
	want("kill", pp_kill(pid, SIGKILL), 0);
	ends("the job", pid, PP_KILLED, SIGKILL);
	return done("background");
}

/* sh -c CMD, in this group and with this stdin. */
static int32_t helper(const char *cmd)
{
	const char *argv[] = { "sh", "-c", cmd, 0 };
	int32_t pid = -1;

	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "sh", .argv = argv, .flags = PP_SPAWN_SEARCH }, &pid), 0);
	return pid;
}
static int64_t now_ms(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000ll + t.tv_nsec / 1000000;
}

/* A serial port whose output is stopped: what waits until it is sent does, and what ends that. */
static int do_drain(void)
{
	static const char *const calls[] = { "drain", "sendbreak", "setattr, drain", "setattr, flush" };
	struct pt_termios t;
	uint64_t taken;

	want("getattr", pt_getattr(0, &t, sizeof(t), &known), 0);
	want("catch", pp_sigaction(SIGUSR1, PP_SIG_CATCH), 0);
	for (int i = 0; i < 4; i++) {
		int64_t at = now_ms();
		int32_t off = helper("/root/work/pty flow off"), child, on, r;

		ends("flow off", off, PP_EXITED, 0);
		want("write", write(0, "x", 1), 1);
		// Children that end meanwhile, whose SIGCHLD is not caught: nothing. A caught signal ends a drain, or is noted.
		at = now_ms();
		child = helper("sleep 0.2");
		on = helper(i < 2 ? "sleep 0.6; exec /root/work/pty flow on" : "sleep 0.3; kill -USR1 $PPID; sleep 0.3; exec /root/work/pty flow on");
		r = i == 0 ? pt_drain(0) : i == 1 ? pt_sendbreak(0, 0) : pt_setattr(0, i == 2 ? PT_DRAIN : PT_FLUSH, &t, sizeof(t));
		want(calls[i], r, 0);
		want("... waited", now_ms() - at >= 550, 1);
		ends("a child", child, PP_EXITED, 0);
		ends("flow on", on, PP_EXITED, 0);
		taken = 0;
		want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
		want("taken", taken, i < 2 ? 0 : PP_SIGBIT(SIGUSR1));
	}
	for (int i = 0; i < 2; i++) {
		int32_t off = helper("/root/work/pty flow off"), child;

		ends("flow off", off, PP_EXITED, 0);
		want("write", write(0, "x", 1), 1);
		child = helper("while kill -USR1 $PPID; do sleep 0.1; done"); // one may come before the call
		want(calls[i], i == 0 ? pt_drain(0) : pt_sendbreak(0, 0), EINTR);
		want("kill", pp_kill(child, SIGKILL), 0);
		struct pp_status st;
		while (pp_wait(child, 0, &st, sizeof(st), &(uint32_t){ 0 }) == EINTR)
			;
		taken = 0;
		want("sigtake", pp_sigtake(PP_SIG_ALL, &taken), 0);
		want("taken", taken, PP_SIGBIT(SIGUSR1));
		ends("flow on", helper("/root/work/pty flow on"), PP_EXITED, 0);
	}
	want("drain", pt_drain(0), 0);
	return done("drain");
}

/* A pseudoterminal, and its name. */
static int32_t openpt(char name[64])
{
	int32_t m = -1;
	uint32_t size;

	want("openpt", pt_openpt(0, &m), 0);
	want("ptsname", pt_ptsname(m, name, 64, &size), 0);
	return m;
}

/* The controlling terminal of a new session: none, then one that it takes. On a terminal of another. */
static int do_ctty(void)
{
	char name[64], second[64];
	int32_t m = openpt(name), m2 = openpt(second), tty = open(name, O_RDWR), tty2 = open(second, O_RDWR), sid = -1, got = -1;

	want("not the leader", pt_setctty(tty), EPERM);
	want("setsid", pp_setsid(&sid), 0);
	want("the old one is gone", pt_getsid(0, &got), ENOTTY);
	want("none", pt_getsid(tty, &got), ENOTTY);
	want("one of another session", pt_setctty(0), EPERM);
	want("setctty", pt_setctty(tty), 0);
	want("again", pt_setctty(tty), 0);
	want("getsid", pt_getsid(tty, &got) || got != sid, 0);
	want("getpgrp", pt_getpgrp(tty, &got) || got != sid, 0);
	want("a second", pt_setctty(tty2), EPERM);
	want("getsid of that", pt_getsid(tty2, &got), ENOTTY);
	want("/dev/tty", (got = open("/dev/tty", O_RDWR)) > 0 && write(got, "x", 1) == 1 && read(m, name, 1) == 1 && name[0] == 'x', 1);
	close(m2);
	return done("ctty");
}

/* A terminal's program, as a terminal emulator starts one: in a session of its own, whose terminal it is. */
static int do_emulate(void)
{
	char name[64], out[512];
	const char *argv[] = { "sh", "-c", "tty; stty size; echo to tty > /dev/tty; read x; echo \"got $x\"", 0 };
	int32_t m = openpt(name), tty, pid = -1;
	struct pt_termios t;
	size_t n = 0;
	ssize_t r;

	const struct pp_action a[] = { { .op = PP_OPEN, .fd = 0, .arg = PP_READ | PP_WRITE, .path = name }, { .op = PP_DUP2, .fd = 1, .arg = 0 }, { .op = PP_DUP2, .fd = 2, .arg = 0 } };
	want("setwinsize", pt_setwinsize(m, &(struct pt_winsize){ 30, 100, 0, 0 }, sizeof(struct pt_winsize)), 0);
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "sh", .argv = argv, .actions = a, .n_actions = 3, .flags = PP_SPAWN_SEARCH | PP_SPAWN_SETSID }, &pid), 0);
	want("type", write(m, "a line\r", 7), 7);
	while (n < sizeof(out) - 1 && (r = read(m, out + n, sizeof(out) - 1 - n)) > 0)
		n += r;
	want("its end", errno, EIO);
	out[n] = 0;
	ends("sh", pid, PP_EXITED, 0);
	want("its name", strstr(out, name) != 0, 1);
	want("its size", strstr(out, "30 100\r\n") != 0, 1);
	want("/dev/tty", strstr(out, "to tty\r\n") != 0, 1);
	want("its input", strstr(out, "got a line\r\n") != 0, 1);
	if (fails)
		printf("%s\n", out);

	// A terminal whose own reads do not wait (VMIN 0, VTIME 0): its master's do.
	char cmd[128];
	tty = open(name, O_RDWR);
	want("getattr", pt_getattr(m, &t, sizeof(t), &known), 0);
	t.lflag &= ~(PT_ICANON | PT_ECHO);
	t.cc[PT_VMIN] = t.cc[PT_VTIME] = 0;
	want("setattr", pt_setattr(m, PT_NOW, &t, sizeof(t)), 0);
	want("the terminal's read", read(tty, out, 1), 0);
	snprintf(cmd, sizeof(cmd), "sleep 0.3; echo late > %s", name);
	pid = helper(cmd);
	want("the master's", read(m, out, 4) == 4 && !memcmp(out, "late", 4), 1);
	ends("echo", pid, PP_EXITED, 0);
	return done("emulate");
}

int main(int argc, char **argv)
{
	const char *m = argc > 1 ? argv[1] : "";

	if (!strcmp(m, "winch")) return do_winch();
	if (!strcmp(m, "jobs")) return do_jobs();
	if (!strcmp(m, "background")) return do_background();
	if (!strcmp(m, "drain")) return do_drain();
	if (!strcmp(m, "ctty")) return do_ctty();
	if (!strcmp(m, "emulate")) return do_emulate();
	return 2;
}
