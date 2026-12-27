// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* isatty, TIOCGWINSZ, TIOCGPGRP, tcgetattr/tcsetattr, FIONREAD, and a pty pair from /dev/ptmx */
#include "t.h"
#include <sys/ioctl.h>
#include <termios.h>
int main(void) {
	int p[2], n; struct termios t, o; struct winsize w = {33, 77}, g;
	CHECK(pipe(p) == 0 && !isatty(p[0]) && errno == ENOTTY && write(p[1], "abc", 3) == 3 && ioctl(p[0], FIONREAD, &n) == 0 && n == 3);
	STEP("stdin is %sa tty", isatty(0) ? "" : "not ");
	int m = posix_openpt(O_RDWR | O_NOCTTY); char name[64], b[16] = {0};
	CHECK(m >= 0 && grantpt(m) == 0 && unlockpt(m) == 0 && ptsname_r(m, name, sizeof name) == 0);
	int s = open(name, O_RDWR | O_NOCTTY);
	CHECK(s >= 0 && isatty(s) && ioctl(m, TIOCSWINSZ, &w) == 0 && ioctl(s, TIOCGWINSZ, &g) == 0 && g.ws_row == 33 && g.ws_col == 77);
	STEP("pty window size ok");
	CHECK(tcgetattr(s, &t) == 0 && (t.c_lflag & (ICANON | ECHO)) == (ICANON | ECHO) && t.c_cc[VINTR] == 3);
	o = t; cfmakeraw(&t); t.c_cc[VMIN] = 1; t.c_cc[VTIME] = 0;
	CHECK(tcsetattr(s, TCSANOW, &t) == 0 && write(m, "r\x03", 2) == 2 && read(s, b, 16) == 2 && b[1] == 3);
	CHECK(tcsetattr(s, TCSADRAIN, &o) == 0 && write(m, "ab\177c\n", 5) == 5 && read(s, b, 16) == 3 && !memcmp(b, "ac\n", 3));
	STEP("termios raw and canonical ok");
	PASS("tty");
}
