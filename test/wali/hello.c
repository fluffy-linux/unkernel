// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* write, exit status, argv, environ. args: a "b c"; env: WALI_T=1 */
#include "t.h"
int main(int argc, char **argv) {
	CHECK(write(1, "hello from wali\n", 16) == 16);
	STEP("argc %d", argc);
	for (int i = 1; i < argc; i++) STEP("argv[%d] = [%s]", i, argv[i]);
	const char *e = getenv("WALI_T");
	STEP("WALI_T=%s", e ? e : "(unset)");
	CHECK(setenv("X", "y", 1) == 0 && !strcmp(getenv("X"), "y"));
	fprintf(stderr, "to stderr\n");
	if (argc > 1 && !strcmp(argv[1], "exit")) exit(atoi(argv[2]));
	PASS("hello");
}
