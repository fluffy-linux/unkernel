// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A terminal for test/wasi/posix-tty.c and posix-tty-jobs.c (aarch64,
// test/wasi-binfmt.ts):
//   pty CMD   run sh -c CMD on a new pseudoterminal of 24 x 80, its
//             controlling one, and exit as it did
// What it writes there goes to stdout, except that a line "type TEXT" has
// TEXT typed on the terminal instead (^X: a control character).
#include <errno.h>
#include <pty.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv)
{
	struct winsize ws = { .ws_row = 24, .ws_col = 80 };
	char line[4096], c;
	int fd, status;
	size_t n = 0;
	pid_t pid;

	if (argc != 2 || (pid = forkpty(&fd, NULL, NULL, &ws)) < 0)
		return 2;
	if (!pid) {
		execl("/bin/sh", "sh", "-c", argv[1], NULL);
		_exit(127);
	}
	// EIO: nobody has the terminal open any more.
	while (read(fd, &c, 1) == 1) {
		if (c == '\r')
			continue;
		line[n++] = c;
		if (c != '\n' && n < sizeof(line))
			continue;
		if (n > 5 && !memcmp(line, "type ", 5)) {
			for (size_t i = 5; i < n - 1; i++) {
				c = line[i] == '^' ? line[++i] & 31 : line[i];
				if (write(fd, &c, 1) != 1)
					return 3;
			}
		} else {
			fwrite(line, 1, n, stdout);
			fflush(stdout);
		}
		n = 0;
	}
	fwrite(line, 1, n, stdout);
	waitpid(pid, &status, 0);
	return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
