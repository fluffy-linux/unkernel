// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// x87 functions keep the callee-saved registers: FEX in GE-Proton11-20 loses
// RBX in the ones it calls a C handler for (../pins.sh, wine_fix).
#include <math.h>
#include <stdio.h>

static int bad;

#if defined(__x86_64__) || defined(__i386__)
#ifdef __x86_64__
#define REGS "=b"(b), "=S"(s), "=D"(d), "=r"(r12)
#define SET "mov $0x11111111, %k0\nmov $0x22222222, %k1\nmov $0x33333333, %k2\nmov $0x44444444, %k3\n"
#else
#define REGS "=b"(b), "=S"(s), "=D"(d), "=m"(r12)
#define SET "mov $0x11111111, %k0\nmov $0x22222222, %k1\nmov $0x33333333, %k2\nmovl $0x44444444, %3\n"
#endif
#define T(name, code, want) do { \
	double x = 0.5, y = 0; unsigned b, s, d; unsigned r12; \
	__asm__ volatile(SET code "\nfstpl %4" : REGS, "=m"(y) : "m"(x) : "st", "st(1)", "st(2)", "st(3)", "cc", "memory"); \
	int ok = b == 0x11111111 && s == 0x22222222 && d == 0x33333333 && r12 == 0x44444444 && fabs(y - (want)) < 1e-12; \
	printf("%s: %s", name, ok ? "ok\n" : "FAIL"); \
	if (!ok) printf(" bx %x si %x di %x r12 %x value %.15g (want %.15g)\n", b, s, d, r12, y, (double)(want)); \
	bad |= !ok; \
} while (0)

static void run(void) {
	T("fsin", "fldl %5\nfsin", 0.479425538604203);
	T("fcos", "fldl %5\nfcos", 0.877582561890373);
	T("fptan", "fldl %5\nfptan\nfstp %%st(0)", 0.546302489843790);
	T("fpatan", "fldl %5\nfld1\nfpatan", 0.463647609000806);
	T("fyl2x", "fld1\nfldl %5\nfyl2x", -1.0);
	T("f2xm1", "fldl %5\nf2xm1", 0.414213562373095);
	T("fsqrt", "fldl %5\nfsqrt", 0.707106781186548);
}
#else
static void run(void) { puts("not an x86 program"); }
#endif

int main(void) {
	run();
	printf("x87: %s\n", bad ? "FAIL" : "PASS");
	return bad;
}
