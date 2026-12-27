// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* fork + execve: of itself (needs binfmt for .wasm) with "self", else of /bin/echo and /bin/sh */
#include "t.h"
#include <sys/wait.h>
extern char **environ;
int main(int argc, char **argv) {
	int p[2], st; char b[64] = {0};
	if (argc > 1 && !strcmp(argv[1], "child")) { printf("in child: %s\n", getenv("K")); return 7; }
	char *ev[] = {"K=v", 0};
	CHECK(pipe2(p, O_CLOEXEC) == 0);
	pid_t k = fork();
	CHECK(k >= 0);
	if (!k) {
		dup2(p[1], 1);
		char *av[] = {"sh", "-c", "/bin/echo \"$K $1\"; exit 5", "sh", "two words", 0};
		execve("/bin/sh", av, ev);
		_exit(127);
	}
	close(p[1]);
	CHECK(read(p[0], b, 63) == 12 && !strcmp(b, "v two words\n") && read(p[0], b, 63) == 0);
	CHECK(waitpid(k, &st, 0) == k && WIFEXITED(st) && WEXITSTATUS(st) == 5);
	STEP("fork+execve /bin/sh ok");
	char *none[] = {"x", 0};
	CHECK(execve("/no/such/file", none, ev) == -1 && errno == ENOENT);
	if (argc > 1 && !strcmp(argv[1], "self")) {
		k = fork();
		CHECK(k >= 0);
		if (!k) { char *av[] = {argv[0], "child", 0}; execve(argv[2], av, ev); _exit(127); }
		CHECK(waitpid(k, &st, 0) == k && WIFEXITED(st) && WEXITSTATUS(st) == 7);
		STEP("fork+execve of itself ok");
	}
	PASS("forkexec");
}
