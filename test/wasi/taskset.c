// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// taskset(1), which Alpine's image lacks, for test/wasm-programs-smp.ts (aarch64):
//   taskset -c LIST CMD [ARG...]    run CMD on the CPUs of LIST (N or N-M)
//   taskset -cp LIST PID            set PID's
//   taskset -cp PID                 print PID's
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	int of_pid = argc > 2 && !strcmp(argv[1], "-cp"), pid = of_pid ? atoi(argv[argc - 1]) : 0, a, b;
	cpu_set_t set;

	if (argc < 3)
		return 2;
	if (of_pid && argc == 3) {
		if (sched_getaffinity(pid, sizeof(set), &set))
			return perror("taskset"), 1;
		for (a = 0; a < CPU_SETSIZE; a++)
			if (CPU_ISSET(a, &set))
				printf("%d ", a);
		puts("");
		return 0;
	}
	a = b = atoi(argv[2]);
	if (strchr(argv[2], '-'))
		b = atoi(strchr(argv[2], '-') + 1);
	CPU_ZERO(&set);
	for (; a <= b; a++)
		CPU_SET(a, &set);
	if (sched_setaffinity(pid, sizeof(set), &set))
		return perror("taskset"), 1;
	if (of_pid)
		return 0;
	execvp(argv[3], argv + 3);
	perror(argv[3]);
	return 127;
}
