// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* SA_SIGINFO handler: siginfo fields. "usr2": SIGUSR2 (iwasm blocks SIGUSR1); "die": default action of SIGTERM kills */
#include "t.h"
#include <signal.h>
static volatile sig_atomic_t got, pid_ok;
static void hi(int s, siginfo_t *i, void *u) { got = i ? i->si_signo : -1; pid_ok = i && i->si_pid == getpid(); }
int main(int argc, char **argv) {
	int U = SIGUSR1;
	if (argc > 1 && !strcmp(argv[1], "usr2")) U = SIGUSR2;
	else if (argc > 1) { kill(getpid(), SIGTERM); STEP("survived SIGTERM"); return 1; }
	struct sigaction sa = {.sa_sigaction = hi, .sa_flags = SA_SIGINFO};
	CHECK(sigaction(U, &sa, 0) == 0 && kill(getpid(), U) == 0);
	CHECK(got == U && pid_ok);
	PASS("siginfo");
}
