// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// smoke.mjs's console program: prints its pointer size, runs a thread with
// TLS, a file round trip, and faults once through a vectored handler
// (signals to Windows exceptions).
#include <stdio.h>
#include <string.h>
#include <windows.h>
static __declspec(thread) int tls = 5;
static volatile LONG faults;
static void *page;
static LONG CALLBACK veh(EXCEPTION_POINTERS *e)
{
	DWORD old;
	if (e->ExceptionRecord->ExceptionCode != EXCEPTION_ACCESS_VIOLATION || e->ExceptionRecord->ExceptionInformation[1] != (ULONG_PTR)page)
		return EXCEPTION_CONTINUE_SEARCH;
	InterlockedIncrement(&faults);
	VirtualProtect(page, 4096, PAGE_READWRITE, &old);
	return EXCEPTION_CONTINUE_EXECUTION;
}
static DWORD WINAPI thread(void *arg) { return ++tls + (DWORD)(ULONG_PTR)arg; }
int main(void)
{
	DWORD code = 0, n = 0;
	char path[MAX_PATH], buf[16] = "";
	HANDLE t = CreateThread(0, 0, thread, (void *)10, 0, 0), f;
	WaitForSingleObject(t, INFINITE);
	GetExitCodeThread(t, &code);
	AddVectoredExceptionHandler(1, veh);
	page = VirtualAlloc(0, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_NOACCESS);
	*(volatile int *)page = 7;
	GetTempPathA(sizeof path, path);
	strcat(path, "kwhello.txt");
	f = CreateFileA(path, GENERIC_READ | GENERIC_WRITE, 0, 0, CREATE_ALWAYS, FILE_FLAG_DELETE_ON_CLOSE, 0);
	WriteFile(f, "file ok", 7, &n, 0);
	SetFilePointer(f, 0, 0, FILE_BEGIN);
	ReadFile(f, buf, 15, &n, 0);
	CloseHandle(f);
	printf("kwhello: %d-bit, thread %lu, faults %ld, %s\n", (int)sizeof(void *) * 8, code, faults, buf);
	return code == 16 && faults == 1 && !strcmp(buf, "file ok") ? 0 : 1;
}
