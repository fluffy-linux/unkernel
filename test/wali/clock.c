// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* clock_gettime clock_getres gettimeofday nanosleep clock_nanosleep */
#include "t.h"
#include <time.h>
#include <sys/time.h>
static double now(clockid_t c) { struct timespec t; CHECK(clock_gettime(c, &t) == 0); return t.tv_sec + t.tv_nsec / 1e9; }
int main(void) {
	struct timespec r, d = {0, 30000000}, rem;
	struct timeval tv;
	double real = now(CLOCK_REALTIME);
	CHECK(real > 1.7e9 && gettimeofday(&tv, 0) == 0 && tv.tv_sec - real < 2 && tv.tv_usec < 1000000);
	CHECK(clock_getres(CLOCK_MONOTONIC, &r) == 0 && r.tv_sec == 0 && r.tv_nsec > 0);
	double a = now(CLOCK_MONOTONIC);
	CHECK(nanosleep(&d, &rem) == 0);
	double b = now(CLOCK_MONOTONIC);
	CHECK(b - a >= 0.03 && b - a < 5);
	STEP("nanosleep ok");
	struct timespec abs;
	clock_gettime(CLOCK_MONOTONIC, &abs);
	abs.tv_nsec += 30000000; if (abs.tv_nsec >= 1000000000) { abs.tv_nsec -= 1000000000; abs.tv_sec++; }
	CHECK(clock_nanosleep(CLOCK_MONOTONIC, TIMER_ABSTIME, &abs, 0) == 0);
	CHECK(now(CLOCK_MONOTONIC) >= abs.tv_sec + abs.tv_nsec / 1e9);
	STEP("absolute sleep ok");
	d.tv_nsec = 2000000000;
	CHECK(nanosleep(&d, 0) == -1 && errno == EINVAL);
	CHECK(clock_gettime(12345, &r) == -1 && errno == EINVAL);
	struct tm tm; time_t t0 = 86400 * 365LL * 80; /* past 2038 */
	CHECK(sizeof t0 == 8 && gmtime_r(&t0, &tm) && tm.tm_year == 149);
	PASS("clock");
}
