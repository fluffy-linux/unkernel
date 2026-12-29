// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Files, mappings, directories, overlapped I/O, pipes, a child process and
// the registry.
#include <windows.h>
#include <stdio.h>
#include <string.h>

static int failures;
static void check(const char *what, int ok)
{
    printf("files: %-22s %s\n", what, ok ? "ok" : "FAIL");
    if (!ok) printf("files:   last error %lu\n", GetLastError());
    fflush(stdout);
    failures += !ok;
}

int main(int argc, char **argv)
{
    if (argc > 1 && !strcmp(argv[1], "child")) {
        char b[64];
        DWORD n;
        ReadFile(GetStdHandle(STD_INPUT_HANDLE), b, sizeof b, &n, NULL);
        WriteFile(GetStdHandle(STD_OUTPUT_HANDLE), b, n, &n, NULL);
        return 42;
    }
    char dir[MAX_PATH], path[MAX_PATH + 32], other[MAX_PATH + 32];
    static char buf[1 << 20], back[1 << 20];
    DWORD n;
    GetTempPathA(sizeof dir - 16, dir);
    sprintf(dir + strlen(dir), "kwf%lu", GetCurrentProcessId());
    check("create directory", CreateDirectoryA(dir, NULL));
    sprintf(path, "%s\\a.bin", dir);
    sprintf(other, "%s\\B.bin", dir);
    for (unsigned i = 0; i < sizeof buf; i++) buf[i] = (char)(i * 31 + (i >> 9));
    HANDLE f = CreateFileA(path, GENERIC_READ | GENERIC_WRITE, 0, NULL, CREATE_ALWAYS, 0, NULL);
    check("write", f != INVALID_HANDLE_VALUE && WriteFile(f, buf, sizeof buf, &n, NULL) && n == sizeof buf);
    SetFilePointer(f, 0, NULL, FILE_BEGIN);
    check("read", ReadFile(f, back, sizeof back, &n, NULL) && n == sizeof back && !memcmp(buf, back, n));
    HANDLE m = CreateFileMappingA(f, NULL, PAGE_READWRITE, 0, 0, NULL);
    char *p = m ? MapViewOfFile(m, FILE_MAP_WRITE, 0, 65536, 65536) : NULL;
    check("map", p && !memcmp(p, buf + 65536, 65536));
    if (p) {
        memcpy(p, "mapped", 6);
        FlushViewOfFile(p, 0);
        UnmapViewOfFile(p);
    }
    CloseHandle(m);
    SetFilePointer(f, 65536, NULL, FILE_BEGIN);
    check("write through map", ReadFile(f, back, 6, &n, NULL) && !memcmp(back, "mapped", 6));
    CloseHandle(f);
    check("rename", MoveFileA(path, other));
    sprintf(path, "%s\\b.BIN", dir);
    check("case-insensitive name", GetFileAttributesA(path) != INVALID_FILE_ATTRIBUTES);
    WIN32_FIND_DATAA fd;
    sprintf(path, "%s\\*.bin", dir);
    HANDLE ff = FindFirstFileA(path, &fd);
    check("find", ff != INVALID_HANDLE_VALUE && !strcmp(fd.cFileName, "B.bin") && fd.nFileSizeLow == sizeof buf);
    FindClose(ff);
    f = CreateFileA(other, GENERIC_READ, 0, NULL, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, NULL);
    OVERLAPPED ov = {0};
    ov.Offset = 4096;
    ov.hEvent = CreateEventA(NULL, TRUE, FALSE, NULL);
    BOOL ok = ReadFile(f, back, 4096, NULL, &ov) || GetLastError() == ERROR_IO_PENDING;
    check("overlapped read", ok && GetOverlappedResult(f, &ov, &n, TRUE) && n == 4096 && !memcmp(back, buf + 4096, 4096));
    CloseHandle(f);
    check("delete", DeleteFileA(other) && RemoveDirectoryA(dir));

    HANDLE in_r, in_w, out_r, out_w;
    SECURITY_ATTRIBUTES sa = {sizeof sa, NULL, TRUE};
    CreatePipe(&in_r, &in_w, &sa, 0);
    CreatePipe(&out_r, &out_w, &sa, 0);
    SetHandleInformation(in_w, HANDLE_FLAG_INHERIT, 0);
    SetHandleInformation(out_r, HANDLE_FLAG_INHERIT, 0);
    STARTUPINFOA si = {.cb = sizeof si, .dwFlags = STARTF_USESTDHANDLES, .hStdInput = in_r, .hStdOutput = out_w, .hStdError = out_w};
    PROCESS_INFORMATION pi;
    char self[MAX_PATH], cmd[MAX_PATH + 16];
    GetModuleFileNameA(NULL, self, sizeof self);
    sprintf(cmd, "\"%s\" child", self);
    ok = CreateProcessA(NULL, cmd, NULL, NULL, TRUE, 0, NULL, NULL, &si, &pi);
    check("child process", ok);
    if (ok) {
        DWORD code = 0;
        CloseHandle(in_r);
        CloseHandle(out_w);
        WriteFile(in_w, "through a pipe", 14, &n, NULL);
        memset(back, 0, 64);
        ReadFile(out_r, back, 64, &n, NULL);
        WaitForSingleObject(pi.hProcess, 120000);
        GetExitCodeProcess(pi.hProcess, &code);
        check("pipes, exit code", n == 14 && !memcmp(back, "through a pipe", 14) && code == 42);
    }
    HKEY k;
    DWORD v = 1234, got = 0, sz = sizeof got;
    ok = !RegCreateKeyExA(HKEY_CURRENT_USER, "Software\\kwt", 0, NULL, 0, KEY_ALL_ACCESS, NULL, &k, NULL);
    ok = ok && !RegSetValueExA(k, "v", 0, REG_DWORD, (BYTE *)&v, sizeof v) && !RegQueryValueExA(k, "v", NULL, NULL, (BYTE *)&got, &sz) && got == v;
    RegCloseKey(k);
    check("registry", ok && !RegDeleteKeyA(HKEY_CURRENT_USER, "Software\\kwt"));
    printf("files: %s\n", failures ? "FAIL" : "PASS");
    return failures != 0;
}
