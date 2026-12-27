// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* imports a syscall WALI does not list and calls it only when asked */
#include "t.h"
#include <sys/inotify.h>
int main(int argc, char **argv) {
	if (argc > 1) { int r = inotify_init1(0); STEP("inotify_init1 %s", r >= 0 ? "ok" : strerror(errno)); }
	PASS("unkimport");
}
