// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * Shared by the WALI tests (test/wali.ts). Each test prints fixed text, "PASS <name>" last, exit 0;
 * a failed check prints FAIL with line and errno, exit 1. Same source builds natively. */
#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/types.h>
#define CHECK(c) do { if (!(c)) { int e_ = errno; \
	printf("FAIL %s:%d: %s (errno %d %s)\n", __FILE__, __LINE__, #c, e_, strerror(e_)); \
	fflush(stdout); _exit(1); } } while (0)
#define STEP(...) do { printf(__VA_ARGS__); putchar('\n'); fflush(stdout); } while (0)
/* fflush: wali-musl returns from main without exit(), so no atexit handlers and no stdio flush */
#define PASS(n) do { printf("PASS %s\n", n); fflush(stdout); return 0; } while (0)
