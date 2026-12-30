// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The process exits while its threads are busy: in compiled code, making and
// freeing executable memory, starting threads, sleeping. Games do. It must
// end: a timeout is the failure (Proton's FEX, .agents/wine.md).
#include <windows.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef __aarch64__
static const unsigned char ret[] = { 0xc0, 0x03, 0x5f, 0xd6 };
#else
static const unsigned char ret[] = { 0xc3 };
#endif

static DWORD WINAPI leaf(void *arg)
{
	return 0;
}

static DWORD WINAPI busy(void *arg)
{
	int kind = (int)(INT_PTR)arg % 4;
	volatile double x = 1;

	for (;;) {
		for (int i = 0; i < 2000; i++)
			x = x * 1.0001 + i;
		if (kind == 1) {
			void *p = VirtualAlloc(NULL, 65536, MEM_COMMIT | MEM_RESERVE, PAGE_EXECUTE_READWRITE);
			if (!p)
				continue;
			memcpy(p, ret, sizeof(ret));
			FlushInstructionCache(GetCurrentProcess(), p, sizeof(ret));
			((void (*)(void))p)();
			VirtualFree(p, 0, MEM_RELEASE);
		} else if (kind == 2) {
			HANDLE h = CreateThread(NULL, 0, leaf, NULL, 0, NULL);
			if (h) {
				WaitForSingleObject(h, INFINITE);
				CloseHandle(h);
			}
		} else if (kind == 3) {
			Sleep(1);
		}
	}
}

int main(void)
{
	for (int i = 0; i < 8; i++)
		if (!CreateThread(NULL, 0, busy, (void *)(INT_PTR)i, 0, NULL)) {
			printf("exit: FAIL CreateThread %lu\n", GetLastError());
			return 1;
		}
	Sleep(300);
	printf("exit: PASS\n");
	fflush(stdout);
	exit(0);
}
