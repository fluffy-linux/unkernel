// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* setjmp/longjmp, nested, out of deep calls; sigsetjmp/siglongjmp */
#include "t.h"
#include <setjmp.h>
static jmp_buf a, b; static sigjmp_buf s;
__attribute__((noinline)) static void deep(int n) { char pad[64]; memset(pad, n, 64); if (!n) longjmp(a, 7); deep(n - 1); pad[0]++; }
int main(void) {
	volatile int rounds = 0;
	int r = setjmp(a);
	if (!r) deep(50);
	CHECK(r == 7);
	STEP("longjmp from depth ok");
	r = setjmp(b);
	if (r < 1000) { rounds++; longjmp(b, r + 1); }
	CHECK(rounds == 1000 && r == 1000);
	STEP("loop ok");
	if (!setjmp(a)) { if (!setjmp(b)) longjmp(b, 1); longjmp(a, 1); }
	CHECK(setjmp(a) == 0);
	STEP("nested ok");
#ifndef NO_SIGJMP
	r = sigsetjmp(s, 1);
	if (!r) siglongjmp(s, 3);
	CHECK(r == 3);
	STEP("sigsetjmp ok");
#endif
	PASS("setjmp");
}
