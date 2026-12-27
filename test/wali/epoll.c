// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* epoll_create1 epoll_ctl epoll_pwait (packed 12-byte epoll_event), eventfd */
#include "t.h"
#include <sys/epoll.h>
#include <sys/eventfd.h>
int main(void) {
	int ep = epoll_create1(EPOLL_CLOEXEC), a = eventfd(3, EFD_NONBLOCK), b = eventfd(0, EFD_SEMAPHORE), p[2];
	uint64_t v;
	CHECK(ep >= 0 && a >= 0 && b >= 0 && pipe(p) == 0);
	STEP("sizeof epoll_event %zu", sizeof(struct epoll_event));
	struct epoll_event e = {.events = EPOLLIN, .data.u64 = 0x1122334455667788ULL}, out[4];
	CHECK(epoll_ctl(ep, EPOLL_CTL_ADD, a, &e) == 0);
	e.data.u64 = 0xaabbccddeeff0011ULL;
	CHECK(epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &e) == 0);
	CHECK(epoll_wait(ep, out, 4, -1) == 1 && out[0].events == EPOLLIN && out[0].data.u64 == 0x1122334455667788ULL);
	CHECK(read(a, &v, 8) == 8 && v == 3 && read(a, &v, 8) == -1 && errno == EAGAIN);
	CHECK(epoll_wait(ep, out, 4, 20) == 0);
	STEP("timeout ok");
	v = 1;
	CHECK(write(a, &v, 8) == 8 && write(p[1], "x", 1) == 1 && epoll_wait(ep, out, 4, 1000) == 2);
	CHECK((out[0].data.u64 ^ out[1].data.u64) == (0x1122334455667788ULL ^ 0xaabbccddeeff0011ULL));
	STEP("two events ok");
	CHECK(epoll_ctl(ep, EPOLL_CTL_DEL, a, 0) == 0);
	e.events = EPOLLIN | EPOLLET;
	CHECK(epoll_ctl(ep, EPOLL_CTL_MOD, p[0], &e) == 0 && epoll_wait(ep, out, 4, 0) == 1 && epoll_wait(ep, out, 4, 0) == 0);
	STEP("edge trigger ok");
	CHECK(epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &e) == -1 && errno == EEXIST);
	PASS("epoll");
}
