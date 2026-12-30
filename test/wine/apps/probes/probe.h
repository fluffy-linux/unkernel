// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The frame of the feature probes: named tests, each printed as
//   PROGRAM: PASS|FAIL|SKIP NAME [detail]
// SKIP: the device says it lacks the feature. Exit code 0 when none failed.
#pragma once
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <initializer_list>

namespace probe {

struct Test {
    const char *name;
    void (*fn)();
    Test *next;
    static inline Test *first, **tail = &first;
    Test(const char *n, void (*f)()) : name(n), fn(f), next(nullptr) {
        *tail = this;
        tail = &next;
    }
};
#define TEST(n)                                 \
    static void test_##n();                     \
    static probe::Test reg_##n(#n, test_##n);   \
    static void test_##n()

inline const char *program;
inline int state;   // 0 passed, 1 failed, 2 skipped
inline char detail[512];

inline void set(int s, const char *fmt, va_list ap) {
    if (state == 1) return;   // the first failure counts
    state = s;
    vsnprintf(detail, sizeof detail, fmt, ap);
}
inline void bad(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    set(1, fmt, ap);
    va_end(ap);
}
inline void skip(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    set(2, fmt, ap);
    va_end(ap);
}
inline void note(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    printf("%s: ", program);
    vprintf(fmt, ap);
    printf("\n");
    va_end(ap);
    fflush(stdout);
}
// Leave the test when a call fails.
#define HR(expr)                                                       \
    do {                                                               \
        HRESULT hr_ = (expr);                                          \
        if (FAILED(hr_)) {                                             \
            probe::bad("%s: 0x%08lx", #expr, (unsigned long)hr_);      \
            return;                                                    \
        }                                                              \
    } while (0)

inline bool near_color(uint32_t a, uint32_t b, int tol = 3) {
    for (int s = 0; s < 32; s += 8)
        if (abs(int(a >> s & 255) - int(b >> s & 255)) > tol) return false;
    return true;
}

inline LONG CALLBACK crashed(EXCEPTION_POINTERS *e) {
    DWORD c = e->ExceptionRecord->ExceptionCode;
    if (c != EXCEPTION_ACCESS_VIOLATION && c != EXCEPTION_ILLEGAL_INSTRUCTION && c != EXCEPTION_STACK_OVERFLOW) return EXCEPTION_CONTINUE_SEARCH;
    printf("%s: CRASH 0x%08lx at %p\n", program, (unsigned long)c, e->ExceptionRecord->ExceptionAddress);
    fflush(stdout);
    return EXCEPTION_CONTINUE_SEARCH;
}

// init(): the device; each test runs after a reset of it by `before`.
inline int run(int argc, char **argv, const char *name, bool (*init)(), void (*before)()) {
    program = name;
    const char *only = nullptr;
    bool isolate = false, list = false;
    for (int i = 1; i < argc; i++) {
        if (!strcmp(argv[i], "--only") && i + 1 < argc) only = argv[++i];
        else if (!strcmp(argv[i], "--isolate")) isolate = true;
        else if (!strcmp(argv[i], "--list")) list = true;
        else {
            printf("usage: %s [--only NAME[,NAME...]] [--isolate: a process per test] [--list]\n", name);
            return 2;
        }
    }
    int count[3] = {}, crashes = 0;
    char failed[2048] = "";
    if (!isolate && !list) {
        AddVectoredExceptionHandler(0, crashed);
        if (!init()) {
            note("FAIL %s", detail);
            return 1;
        }
    }
    for (Test *t = Test::first; t; t = t->next) {
        if (only) {
            char hay[1024], needle[128];
            snprintf(hay, sizeof hay, ",%s,", only);
            snprintf(needle, sizeof needle, ",%s,", t->name);
            if (!strstr(hay, needle)) continue;
        }
        if (list) {
            printf("%s\n", t->name);
            continue;
        }
        if (isolate) {
            char self[MAX_PATH], cmd[MAX_PATH + 200];
            GetModuleFileNameA(nullptr, self, sizeof self);
            snprintf(cmd, sizeof cmd, "\"%s\" --only %s", self, t->name);
            STARTUPINFOA si = {};
            si.cb = sizeof si;
            PROCESS_INFORMATION pi;
            DWORD code = 99;
            if (CreateProcessA(nullptr, cmd, nullptr, nullptr, TRUE, 0, nullptr, nullptr, &si, &pi)) {
                if (WaitForSingleObject(pi.hProcess, 300000)) TerminateProcess(pi.hProcess, 98);
                GetExitCodeProcess(pi.hProcess, &code);
            }
            state = code != 0;
            if (code > 1) {
                note("FAIL %s: exit code 0x%lx", t->name, (unsigned long)code);
                crashes++;
            }
        } else {
            state = 0;
            detail[0] = 0;
            before();
            t->fn();
            note("%s %s%s%s", state == 0 ? "PASS" : state == 1 ? "FAIL" : "SKIP", t->name, detail[0] ? ": " : "", detail);
        }
        count[state]++;
        if (state == 1 && strlen(failed) + strlen(t->name) + 2 < sizeof failed) {
            strcat(failed, " ");
            strcat(failed, t->name);
        }
    }
    if (list) return 0;
    if (!isolate || crashes || count[1])
        note("summary: %d passed, %d failed, %d skipped%s%s", count[0], count[1], count[2], count[1] ? "; failed:" : "", failed);
    else
        note("summary: %d without a failure", count[0]);
    return count[1] != 0;
}

}   // namespace probe
