// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The terminal module (posix-tty.h) from a WASI program that imports nothing
// else but WASI: one check per mode (argv[1]), run and judged by
// test/wasi-binfmt.ts, on a terminal of test/wasi/pty.c but for `notty`.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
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
static int64_t now_ms(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000ll + t.tv_nsec / 1000000;
}
static struct pt_termios get(int fd)
{
	struct pt_termios t;

	memset(&t, 0xaa, sizeof(t));
	want("getattr", pt_getattr(fd, &t), 0);
	return t;
}
static void same(const char *what, struct pt_termios a, struct pt_termios b)
{
	want(what, memcmp(&a, &b, sizeof(a)), 0);
}

/* stty's names, by the word of struct pt_termios and the bits. */
#define FL(w, name, bit) { #name, w, bit }
static const struct { const char *name; int word; uint32_t bit; } flags[] = {
	FL(0, ignbrk, PT_IGNBRK), FL(0, brkint, PT_BRKINT), FL(0, ignpar, PT_IGNPAR), FL(0, parmrk, PT_PARMRK), FL(0, inpck, PT_INPCK),
	FL(0, istrip, PT_ISTRIP), FL(0, inlcr, PT_INLCR), FL(0, igncr, PT_IGNCR), FL(0, icrnl, PT_ICRNL), FL(0, ixon, PT_IXON),
	FL(0, ixany, PT_IXANY), FL(0, ixoff, PT_IXOFF),
	FL(1, opost, PT_OPOST), FL(1, onlcr, PT_ONLCR), FL(1, ocrnl, PT_OCRNL), FL(1, onocr, PT_ONOCR), FL(1, onlret, PT_ONLRET),
	FL(2, cstopb, PT_CSTOPB), FL(2, cread, PT_CREAD), FL(2, parenb, PT_PARENB), FL(2, parodd, PT_PARODD), FL(2, hupcl, PT_HUPCL), FL(2, clocal, PT_CLOCAL),
	FL(3, isig, PT_ISIG), FL(3, icanon, PT_ICANON), FL(3, echo, PT_ECHO), FL(3, echoe, PT_ECHOE), FL(3, echok, PT_ECHOK), FL(3, echonl, PT_ECHONL),
	FL(3, noflsh, PT_NOFLSH), FL(3, tostop, PT_TOSTOP), FL(3, iexten, PT_IEXTEN),
};
#define N(a) (sizeof(a) / sizeof((a)[0]))
static const struct { const char *name; int i; } chars[] = {
	{ "intr", PT_VINTR }, { "quit", PT_VQUIT }, { "erase", PT_VERASE }, { "kill", PT_VKILL }, { "eof", PT_VEOF },
	{ "eol", PT_VEOL }, { "start", PT_VSTART }, { "stop", PT_VSTOP }, { "susp", PT_VSUSP },
};

/* The settings in stty -a's words, one a line. */
static int do_show(void)
{
	struct pt_termios t = get(0);
	uint32_t *w = &t.iflag;

	printf("speed %u baud;\n", t.ospeed);
	for (size_t i = 0; i < N(chars); i++) {
		int c = t.cc[chars[i].i];

		if (c == PT_VDISABLE)
			printf("%s = <undef>;\n", chars[i].name);
		else if (c < 32 || c == 127)
			printf("%s = ^%c;\n", chars[i].name, c ^ 64);
		else
			printf("%s = %c;\n", chars[i].name, c);
	}
	if (!(t.lflag & PT_ICANON))
		printf("min = %d;\ntime = %d;\n", t.cc[PT_VMIN], t.cc[PT_VTIME]);
	for (size_t i = 0; i < N(flags); i++)
		printf("%s%s\n", w[flags[i].word] & flags[i].bit ? "" : "-", flags[i].name);
	printf("cs%u\ntab%u\n", 5 + (t.cflag & PT_CSIZE) / PT_CS6, (t.oflag & PT_TABDLY) / PT_TAB1);
	return fails;
}

/* set WORD...: stty's flags, cs5 to cs8, a speed, or "o" and one of the output alone. */
static int do_set(char **argv)
{
	struct pt_termios t = get(0);
	uint32_t *w = &t.iflag;

	for (; *argv; argv++) {
		int off = **argv == '-';
		size_t i = 0;

		if (**argv >= '0' && **argv <= '9') {
			t.ispeed = t.ospeed = strtoul(*argv, 0, 10);
			continue;
		}
		if (**argv == 'o' && (*argv)[1] >= '0' && (*argv)[1] <= '9') {
			t.ospeed = strtoul(*argv + 1, 0, 10);
			continue;
		}
		if (!strncmp(*argv, "cs", 2) && (*argv)[2] >= '5' && (*argv)[2] <= '8') {
			t.cflag = (t.cflag & ~PT_CSIZE) | ((*argv)[2] - '5') * PT_CS6;
			continue;
		}
		while (i < N(flags) && strcmp(flags[i].name, *argv + off))
			i++;
		if (i == N(flags))
			return 2;
		w[flags[i].word] = off ? w[flags[i].word] & ~flags[i].bit : w[flags[i].word] | flags[i].bit;
	}
	want("setattr", pt_setattr(0, PT_NOW, &t), 0);
	same("as set", get(0), t);
	return fails;
}

/* Each flag of words [from, to) alone, there and back, but for those that the terminal keeps (`fixed` of cflag). */
static void flip(int fd, int from, int to, uint32_t fixed)
{
	const struct pt_termios t0 = get(fd);

	for (size_t i = 0; i < N(flags); i++) {
		struct pt_termios t = t0;

		if (flags[i].word < from || flags[i].word >= to || (flags[i].word == 2 && (flags[i].bit & fixed)))
			continue;
		(&t.iflag)[flags[i].word] ^= flags[i].bit;
		want(flags[i].name, pt_setattr(fd, PT_NOW, &t), 0);
		same(flags[i].name, get(fd), t);
	}
	want("back", pt_setattr(fd, PT_NOW, &t0), 0);
	same("as before", get(fd), t0);
}

/* What a terminal can have: every flag, character and speed. */
static int do_settings(void)
{
	const struct pt_termios t0 = get(0);
	struct pt_termios t;
	static const uint32_t speeds[] = { 0, 50, 75, 110, 134, 150, 200, 300, 600, 1200, 1800, 2400, 4800, 9600, 19200, 38400, 57600, 115200, 921600, 4000000 };

	flip(0, 0, 4, PT_CREAD | PT_PARENB); // a pseudoterminal has CS8 and CREAD, and no parity
	t = t0;
	t.cflag = (t.cflag & ~PT_CSIZE) | PT_CS7 | PT_PARENB;
	t.lflag ^= PT_NOFLSH;
	want("some of the changes", pt_setattr(0, PT_NOW, &t), 0);
	t.cflag = t0.cflag;
	same("some of the changes", get(0), t);
	for (int i = 0; i < PT_NCCS; i++) {
		if (i == 7)
			continue;
		t = t0;
		t.cc[i] = 'A' + i;
		want("setattr cc", pt_setattr(0, PT_NOW, &t), 0);
		same("cc", get(0), t);
	}
	for (int i = 0; i < 4; i++) {
		t = t0;
		t.oflag = (t.oflag & ~PT_TABDLY) | i * PT_TAB1;
		want("setattr tabs", pt_setattr(0, PT_NOW, &t), 0);
		same("tabs", get(0), t);
	}
	for (size_t i = 0; i < N(speeds); i++) {
		t = t0;
		t.ispeed = t.ospeed = speeds[i];
		want("setattr speed", pt_setattr(0, PT_NOW, &t), 0);
		same("speed", get(0), t);
	}
	want("back", pt_setattr(0, PT_NOW, &t0), 0);
	t = t0;
	t.ospeed = 9600;
	t.ispeed = PT_SPEED_OTHER;
	want("ispeed stays", pt_setattr(0, PT_NOW, &t), 0);
	want("ispeed stayed", get(0).ispeed, t0.ispeed);
	// Two speeds; 0: the input's is the output's; PT_SPEED_OTHER: stays.
	t = t0;
	t.ospeed = 9600;
	t.ispeed = 1200;
	want("two speeds", pt_setattr(0, PT_NOW, &t), 0);
	same("two speeds", get(0), t);
	t.ispeed = PT_SPEED_OTHER;
	t.ospeed = 4800;
	want("ispeed stays", pt_setattr(0, PT_NOW, &t), 0);
	want("ispeed stayed", get(0).ispeed, 1200);
	want("ospeed", get(0).ospeed, 4800);
	t.ispeed = 0;
	t.ospeed = PT_SPEED_OTHER;
	want("ospeed stays", pt_setattr(0, PT_NOW, &t), 0);
	want("ispeed is ospeed", get(0).ispeed, 4800);
	want("ospeed stayed", get(0).ospeed, 4800);
	for (uint32_t when = PT_NOW; when <= PT_FLUSH; when++) {
		t = t0;
		t.lflag ^= PT_ECHO;
		want("when", pt_setattr(0, when, &t), 0);
		same("when", get(0), t);
		want("when, back", pt_setattr(0, when, &t0), 0);
	}
	same("as before", get(0), t0);
	return done("settings");
}

/* A serial port: a terminal with a line, which keeps every size of a byte, parity and number of stop bits. */
static int do_uart(void)
{
	const struct pt_termios t0 = get(0);
	static const uint32_t parity[] = { 0, PT_PARENB, PT_PARENB | PT_PARODD };

	for (uint32_t size = PT_CS5; size <= PT_CS8; size += PT_CS6)
		for (int p = 0; p < 3; p++)
			for (uint32_t stop = 0; stop <= PT_CSTOPB; stop += PT_CSTOPB) {
				struct pt_termios t = t0;

				t.cflag = (t.cflag & ~(PT_CSIZE | PT_PARENB | PT_PARODD | PT_CSTOPB)) | size | parity[p] | stop;
				want("setattr", pt_setattr(0, PT_NOW, &t), 0);
				same("the line", get(0), t);
			}
	want("back", pt_setattr(0, PT_NOW, &t0), 0);
	same("as before", get(0), t0);
	return done("uart");
}

/* A terminal that is no pseudoterminal (the guest's console), which keeps some flags of its line too. */
static int do_line(void)
{
	flip(0, 2, 3, PT_CSTOPB | PT_PARENB | PT_PARODD);
	want("drain", pt_drain(0), 0);
	want("sendbreak", pt_sendbreak(0, 0), 0);
	return done("line");
}

static void type(const char *text)
{
	printf("type %s\n", text);
	fflush(stdout);
}
/* Waits until there is input. */
static void typed(void)
{
	want("typed", poll(&(struct pollfd){ .fd = 0, .events = POLLIN }, 1, 5000), 1);
}

/* Raw mode: bytes as they are typed, VMIN and VTIME, and out of it again. */
static int do_raw(void)
{
	const struct pt_termios t0 = get(0);
	struct pt_termios t = t0;
	char buf[16] = { 0 };

	t.iflag &= ~(PT_BRKINT | PT_ICRNL | PT_INPCK | PT_ISTRIP | PT_IXON);
	t.lflag &= ~(PT_ECHO | PT_ICANON | PT_ISIG | PT_IEXTEN);
	t.cc[PT_VMIN] = 1;
	t.cc[PT_VTIME] = 0;
	want("raw", pt_setattr(0, PT_FLUSH, &t), 0);
	same("raw", get(0), t);
	type("^C^M"); // no signal, no NL, no line to end
	int n = 0;
	while (n < 2) {
		ssize_t r = read(0, buf + n, sizeof(buf) - n);
		if (r <= 0)
			break;
		n += r;
	}
	want("two bytes", n, 2);
	want("^C", buf[0], 3);
	want("CR", buf[1], 13);
	// Three bytes at least.
	t.cc[PT_VMIN] = 3;
	want("min 3", pt_setattr(0, PT_NOW, &t), 0);
	type("abc");
	want("read of three", read(0, buf, sizeof(buf)), 3);
	want("abc", memcmp(buf, "abc", 3), 0);
	want("cooked", pt_setattr(0, PT_NOW, &t0), 0);
	same("as before", get(0), t0);
	return done("raw");
}

/* Input that was not read: what drops it, and what does not. */
static int do_flush(void)
{
	const struct pt_termios t0 = get(0);
	struct pt_termios t = t0;
	char buf[16];

	t.lflag &= ~(PT_ECHO | PT_ICANON);
	t.cc[PT_VMIN] = 1;
	t.cc[PT_VTIME] = 0;
	want("raw", pt_setattr(0, PT_NOW, &t), 0);
	want("O_NONBLOCK", fcntl(0, F_SETFL, fcntl(0, F_GETFL) | O_NONBLOCK), 0);
	for (int how = 0; how < 6; how++) {
		int drops = how == PT_FLUSH_IN || how == PT_FLUSH_BOTH || how == 5;

		type("x");
		typed();
		if (how < 3)
			want("flush", pt_flush(0, how), 0);
		else
			want("setattr", pt_setattr(0, how - 3, &t), 0); // PT_NOW, PT_DRAIN, PT_FLUSH
		errno = 0;
		want("read", read(0, buf, sizeof(buf)), drops ? -1 : 1);
		want("errno", errno, drops ? EAGAIN : 0);
	}
	fcntl(0, F_SETFL, fcntl(0, F_GETFL) & ~O_NONBLOCK);
	want("drain", pt_drain(1), 0);
	want("sendbreak", pt_sendbreak(1, 0), 0);
	want("cooked", pt_setattr(0, PT_NOW, &t0), 0);
	return done("flush");
}

/* size: the window's; size ROWS COLS XPIXEL YPIXEL: sets it. */
static int do_size(char **argv, int argc)
{
	struct pt_winsize w = { 9, 9, 9, 9 };

	if (argc == 4) {
		w = (struct pt_winsize){ atoi(argv[0]), atoi(argv[1]), atoi(argv[2]), atoi(argv[3]) };
		want("setwinsize", pt_setwinsize(0, &w), 0);
		memset(&w, 9, sizeof(w));
	}
	want("getwinsize", pt_getwinsize(0, &w), 0);
	printf("%u %u %u %u\n", w.rows, w.cols, w.xpixel, w.ypixel);
	return fails;
}

/* `e`: what every call gives for `fd`. Results are left as they were. */
static void refused(const char *what, int fd, int e)
{
	struct pt_termios t = { .cflag = PT_CS8 };
	struct pt_winsize w = { 7, 7, 7, 7 };
	int32_t pgrp = 7;

	printf("%s\n", what);
	want("getattr", pt_getattr(fd, &t), e);
	want("nothing written", t.cflag, PT_CS8);
	want("setattr", pt_setattr(fd, PT_NOW, &t), e);
	want("getwinsize", pt_getwinsize(fd, &w), e);
	want("setwinsize", pt_setwinsize(fd, &w), e);
	want("nothing written", w.rows == 7 && w.ypixel == 7, 1);
	want("getpgrp", pt_getpgrp(fd, &pgrp), e);
	want("nothing written", pgrp, 7);
	want("setpgrp", pt_setpgrp(fd, 1), e);
	want("drain", pt_drain(fd), e);
	want("flush", pt_flush(fd, PT_FLUSH_BOTH), e);
	want("sendbreak", pt_sendbreak(fd, 0), e);
	char name[4] = "abc";
	uint32_t size = 7;
	want("ttyname", pt_ttyname(fd, name, sizeof(name), &size), e);
	want("nothing written", size == 7 && !strcmp(name, "abc"), 1);
}

/* Descriptors that are no terminal: stdin is a pipe. */
static int do_notty(void)
{
	refused("a pipe", 0, ENOTTY);
	refused("a file", open("/etc/hostname", O_RDONLY), ENOTTY);
	refused("a directory", 3, ENOTTY);
	refused("/dev/null", open("/dev/null", O_RDWR), ENOTTY);
	refused("/dev/urandom", open("/dev/urandom", O_RDONLY), ENOTTY);
	refused("closed", 99, EBADF);
	refused("negative", -1, EBADF);
	refused("the host's own", 512, EBADF);
	return done("notty");
}

/* Pointers and values that do not fit, and nothing done for them. */
static int do_refused(void)
{
	const struct pt_termios t0 = get(0);
	struct pt_termios t = t0;
	struct pt_winsize w0, w;
	int32_t pgrp;
	size_t end = __builtin_wasm_memory_size(0) * 65536;
	char name[64];
	uint32_t size;

	want("getwinsize", pt_getwinsize(0, &w0), 0);
	// The end of the memory less 4: a pgrp fits there, the others do not.
	for (int i = 0; i < 3; i++) {
		void *p = i == 0 ? 0 : (void *)(i == 1 ? end - 3 : 0xfffffffc);

		want("getattr", pt_getattr(0, p), EFAULT);
		want("setattr", pt_setattr(0, PT_NOW, p), EFAULT);
		want("EFAULT comes first", pt_setattr(99, 77, p), EFAULT);
		want("getwinsize", pt_getwinsize(0, p), EFAULT);
		want("setwinsize", pt_setwinsize(0, p), EFAULT);
		want("getpgrp", pt_getpgrp(0, p), EFAULT);
		// EFAULT before EBADF too, and for either pointer.
		want("getattr, a closed fd", pt_getattr(99, p), EFAULT);
		want("getwinsize, a closed fd", pt_getwinsize(99, p), EFAULT);
		want("setwinsize, a closed fd", pt_setwinsize(99, p), EFAULT);
		want("getpgrp, a closed fd", pt_getpgrp(99, p), EFAULT);
		want("ttyname", pt_ttyname(99, p, 5, &size), EFAULT);
		want("ttyname's size", pt_ttyname(99, name, sizeof(name), p), EFAULT);
		want("... both", pt_ttyname(99, p, 5, p), EFAULT);
	}
	want("flush: EINVAL before EBADF", pt_flush(99, 3), EINVAL);
	want("sendbreak: EINVAL before EBADF", pt_sendbreak(99, 1), EINVAL);
	want("setpgrp: EINVAL before EBADF", pt_setpgrp(99, -1), EINVAL);
	want("getattr, cut", pt_getattr(0, (void *)(end - 35)), EFAULT);
	want("getpgrp at the end", pt_getpgrp(0, (void *)(end - 4)), 0);
	t.lflag ^= PT_ECHO;
	want("when 3", pt_setattr(0, 3, &t), EINVAL);
	want("when -1", pt_setattr(0, -1, &t), EINVAL);
	want("EINVAL before the descriptor", pt_setattr(99, 3, &t), EINVAL);
	// Every bit that is not the header's.
	uint32_t all[4] = { 0, PT_TABDLY, PT_CSIZE, 0 }, *word = &t.iflag;
	for (size_t i = 0; i < N(flags); i++)
		all[flags[i].word] |= flags[i].bit;
	for (int i = 0; i < 128; i++) {
		if (all[i / 32] >> i % 32 & 1)
			continue;
		word[i / 32] ^= 1u << i % 32;
		if (pt_setattr(0, PT_NOW, &t) != EINVAL)
			want("an undefined bit is EINVAL", i, -1);
		word[i / 32] ^= 1u << i % 32;
	}
	t.cc[7] = 1;
	want("cc[7]", pt_setattr(0, PT_NOW, &t), EINVAL);
	t.cc[7] = 0;
	t.ospeed = 12345;
	want("no such speed", pt_setattr(0, PT_NOW, &t), EINVAL);
	t.ospeed = t0.ospeed;
	t.ispeed = 1;
	want("no such input speed", pt_setattr(0, PT_NOW, &t), EINVAL);
	same("nothing was set", get(0), t0);
	want("flush 3", pt_flush(0, 3), EINVAL);
	want("flush -1", pt_flush(0, -1), EINVAL);
	want("sendbreak 1", pt_sendbreak(0, 1), EINVAL);
	want("getwinsize", pt_getwinsize(0, &w), 0);
	want("the size as before", memcmp(&w, &w0, sizeof(w)), 0);
	want("setpgrp -1", pt_setpgrp(0, -1), EINVAL);
	want("setpgrp 0", pt_setpgrp(0, 0), EPERM);
	want("setpgrp of another session", pt_setpgrp(0, 1), EPERM);
	want("setpgrp of none", pt_setpgrp(0, 0x3ffffff), EPERM);
	want("getpgrp", pt_getpgrp(0, &pgrp), 0);
	want("setpgrp to the same", pt_setpgrp(0, pgrp), 0);
	return done("refused");
}

/* pgrp: the foreground group; other: the terminal is not this session's. */
static int do_pgrp(int other)
{
	int32_t pgrp = -7;
	struct pt_winsize w;

	want("getpgrp", pt_getpgrp(0, &pgrp), other ? ENOTTY : 0);
	if (!other) {
		printf("%d\n", pgrp);
		return fails;
	}
	want("nothing written", pgrp, -7);
	want("setpgrp", pt_setpgrp(0, 1), ENOTTY);
	want("getwinsize", pt_getwinsize(0, &w), 0); // it is a terminal
	get(0);
	return done("other");
}

/* A read with VTIME alone ends by itself, with nothing. */
static int do_vtime(void)
{
	const struct pt_termios t0 = get(0);
	struct pt_termios t = t0;
	char c;

	t.lflag &= ~(PT_ECHO | PT_ICANON);
	t.cc[PT_VMIN] = 0;
	t.cc[PT_VTIME] = 3;
	want("raw", pt_setattr(0, PT_NOW, &t), 0);
	int64_t at = now_ms();
	want("read", read(0, &c, 1), 0);
	at = now_ms() - at;
	printf("read ended after %lld ms\n", (long long)at);
	want("cooked", pt_setattr(0, PT_NOW, &t0), 0);
	return done("vtime");
}

/* What tty(1) prints, or the errno; the size it needs when there is less room. */
static int do_name(void)
{
	char name[256], less[256];
	uint32_t size = 0, need = 0;
	int e = pt_ttyname(0, name, sizeof(name), &size);

	if (e) {
		printf("%s\n", strerror(e));
		return fails;
	}
	want("the size", size, strlen(name) + 1);
	want("no room", pt_ttyname(0, 0, 0, &need), ERANGE);
	want("... what it needs", need, size);
	memset(less, 'x', sizeof(less));
	need = 0;
	want("one byte less", pt_ttyname(0, less, size - 1, &need), ERANGE);
	want("... what it needs", need, size);
	for (size_t i = 0; i < sizeof(less); i++)
		want("nothing written", less[i], 'x');
	want("just enough", pt_ttyname(0, less, size, &need), 0);
	want("the same", strcmp(less, name) || less[size] != 'x', 0);
	printf("%s\n", name);
	return fails;
}
int main(int argc, char **argv)
{
	const char *m = argc > 1 ? argv[1] : "";

	if (!strcmp(m, "show")) return do_show();
	if (!strcmp(m, "set")) return do_set(argv + 2);
	if (!strcmp(m, "settings")) return do_settings();
	if (!strcmp(m, "line")) return do_line();
	if (!strcmp(m, "uart")) return do_uart();
	if (!strcmp(m, "raw")) return do_raw();
	if (!strcmp(m, "vtime")) return do_vtime();
	if (!strcmp(m, "flush")) return do_flush();
	if (!strcmp(m, "size")) return do_size(argv + 2, argc - 2);
	if (!strcmp(m, "notty")) return do_notty();
	if (!strcmp(m, "name")) return do_name();
	if (!strcmp(m, "refused")) return do_refused();
	if (!strcmp(m, "pgrp")) return do_pgrp(0);
	if (!strcmp(m, "other")) return do_pgrp(1);
	return 2;
}
