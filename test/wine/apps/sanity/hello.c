// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Console output, arguments, the environment and what machine Wine says it is.
#include <windows.h>
#include <stdio.h>

int main(int argc, char **argv)
{
    static const char *arch = sizeof(void *) == 4 ? "i686"
#ifdef __aarch64__
                                                  : "aarch64";
#else
                                                  : "x86_64";
#endif
    printf("hello: %s program, %d arguments\n", arch, argc - 1);
    for (int i = 1; i < argc; i++) printf("hello: argv[%d] = \"%s\"\n", i, argv[i]);
    OSVERSIONINFOW v = {sizeof v};
    LONG(WINAPI *get)(OSVERSIONINFOW *) = (void *)GetProcAddress(GetModuleHandleA("ntdll"), "RtlGetVersion");
    if (get) get(&v);
    printf("hello: Windows %lu.%lu build %lu\n", v.dwMajorVersion, v.dwMinorVersion, v.dwBuildNumber);
    const char *(CDECL *wine)(void) = (void *)GetProcAddress(GetModuleHandleA("ntdll"), "wine_get_version");
    printf("hello: Wine %s\n", wine ? wine() : "(no: not Wine)");
    SYSTEM_INFO si;
    GetNativeSystemInfo(&si);
    printf("hello: native architecture %u, %lu processors, page size %lu\n", si.wProcessorArchitecture, si.dwNumberOfProcessors, si.dwPageSize);
    USHORT pm = 0, nm = 0;
    BOOL(WINAPI *w2)(HANDLE, USHORT *, USHORT *) = (void *)GetProcAddress(GetModuleHandleA("kernel32"), "IsWow64Process2");
    if (w2 && w2(GetCurrentProcess(), &pm, &nm)) printf("hello: process machine 0x%x, native machine 0x%x\n", pm, nm);
    MEMORYSTATUSEX ms = {sizeof ms};
    GlobalMemoryStatusEx(&ms);
    printf("hello: %llu MiB of memory, %llu free\n", ms.ullTotalPhys >> 20, ms.ullAvailPhys >> 20);
    char dir[MAX_PATH];
    GetSystemDirectoryA(dir, sizeof dir);
    printf("hello: system directory %s\n", dir);
    volatile double x = 2;
    printf("hello: sqrt(2) = %.15f, 1/3 = %.17g\n", __builtin_sqrt(x), x / 6);
    printf("hello: PASS\n");
    return 0;
}
