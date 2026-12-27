// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* timerfd_create/settime/gettime: outside WALI's 140 syscalls */
#include "t.h"
#include <sys/timerfd.h>
#include <time.h>
int main(void) {
	int t = timerfd_create(CLOCK_MONOTONIC, TFD_CLOEXEC);
	uint64_t n;
	struct itimerspec i = {{0, 5000000}, {0, 20000000}}, c;
	CHECK(t >= 0 && timerfd_settime(t, 0, &i, 0) == 0 && timerfd_gettime(t, &c) == 0 && c.it_interval.tv_nsec == 5000000);
	CHECK(read(t, &n, 8) == 8 && n >= 1);
	PASS("timerfd");
}
