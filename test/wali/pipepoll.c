// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* pipe2 poll ppoll select dup2 fcntl readv writev */
#include "t.h"
#include <poll.h>
#include <sys/select.h>
#include <sys/uio.h>
int main(void) {
	int p[2]; char a[4] = {0}, b[8] = {0};
	CHECK(pipe2(p, O_CLOEXEC) == 0 && (fcntl(p[0], F_GETFD) & FD_CLOEXEC));
	struct pollfd pf[2] = {{p[0], POLLIN}, {p[1], POLLOUT}};
	CHECK(poll(pf, 2, 0) == 1 && pf[0].revents == 0 && pf[1].revents == POLLOUT);
	CHECK(poll(pf, 1, 50) == 0);
	STEP("poll timeout ok");
	struct iovec w[2] = {{"abc", 3}, {"defgh", 5}}, r[2] = {{a, 3}, {b, 8}};
	CHECK(writev(p[1], w, 2) == 8);
	CHECK(poll(pf, 1, -1) == 1 && pf[0].revents == POLLIN);
	CHECK(readv(p[0], r, 2) == 8 && !strcmp(a, "abc") && !strcmp(b, "defgh"));
	STEP("readv/writev ok");
	CHECK(fcntl(p[0], F_SETFL, O_NONBLOCK) == 0 && (fcntl(p[0], F_GETFL) & O_NONBLOCK));
	CHECK(read(p[0], a, 1) == -1 && errno == EAGAIN);
	fd_set s; FD_ZERO(&s); FD_SET(p[0], &s);
	struct timeval tv = {0, 1000};
	CHECK(select(p[0] + 1, &s, 0, 0, &tv) == 0 && !FD_ISSET(p[0], &s));
	CHECK(dup2(p[1], 100) == 100 && write(100, "z", 1) == 1);
	FD_SET(p[0], &s);
	CHECK(select(p[0] + 1, &s, 0, 0, 0) == 1 && FD_ISSET(p[0], &s) && read(p[0], a, 1) == 1 && a[0] == 'z');
	STEP("select/dup2 ok");
	close(p[1]); close(100);
	struct timespec ts = {1, 0};
	CHECK(ppoll(pf, 1, &ts, 0) == 1 && pf[0].revents == POLLHUP && read(p[0], a, 1) == 0);
	PASS("pipepoll");
}
