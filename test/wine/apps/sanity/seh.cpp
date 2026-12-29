// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Exceptions: vectored handlers, frame-based SEH (on i686 a hand-made fs:[0]
// record, elsewhere __try), C++ exceptions, guard pages and write watches.
#include <windows.h>
#include <math.h>
#include <setjmp.h>
#include <stdio.h>
#include <stdexcept>
#include <string>

static int failures;
static void check(const char *what, bool ok) {
    printf("seh: %-26s %s\n", what, ok ? "ok" : "FAIL");
    fflush(stdout);
    failures += !ok;
}

static volatile DWORD seen;
static volatile ULONG_PTR seen_address;
static char *page;

static LONG CALLBACK vectored(EXCEPTION_POINTERS *e) {
    DWORD c = e->ExceptionRecord->ExceptionCode;
    if (c == EXCEPTION_ACCESS_VIOLATION && page && e->ExceptionRecord->ExceptionInformation[1] - (ULONG_PTR)page < 4096) {
        DWORD old;
        seen = c;
        seen_address = e->ExceptionRecord->ExceptionInformation[1];
        VirtualProtect(page, 4096, PAGE_READWRITE, &old);   // and run the store again
        return EXCEPTION_CONTINUE_EXECUTION;
    }
    if (c == EXCEPTION_GUARD_PAGE || c == 0xe0001234) {
        seen = c;
        return EXCEPTION_CONTINUE_EXECUTION;
    }
    return EXCEPTION_CONTINUE_SEARCH;
}

#ifdef __i386__
struct Frame {
    void *prev;
    void *handler;
    jmp_buf jb;
};
static EXCEPTION_DISPOSITION __cdecl frame_handler(EXCEPTION_RECORD *r, void *frame, CONTEXT *, void *) {
    if (r->ExceptionFlags & 6) return ExceptionContinueSearch;   // unwinding
    seen = r->ExceptionCode;
    longjmp(((Frame *)frame)->jb, 1);
}
template <typename Fn>
static DWORD guarded(Fn fn) {
    Frame f;
    seen = 0;
    f.handler = (void *)frame_handler;
    asm volatile("movl %%fs:0, %0" : "=r"(f.prev));
    if (!setjmp(f.jb)) {
        asm volatile("movl %0, %%fs:0" : : "r"(&f) : "memory");
        fn();
    }
    asm volatile("movl %0, %%fs:0" : : "r"(f.prev) : "memory");
    return seen;
}
#else
template <typename Fn>
static __attribute__((noinline)) DWORD guarded(Fn fn) {
    DWORD code = 0;
    __try {
        fn();
    } __except (code = GetExceptionCode(), EXCEPTION_EXECUTE_HANDLER) {
        return code;
    }
    return code;
}
#endif

static __attribute__((noinline)) void read_null() { (void)*(volatile int *)16; }
static __attribute__((noinline)) void raise_own() { RaiseException(0xe0005678, 0, 0, nullptr); }

static int destroyed;
struct Local {
    ~Local() { destroyed++; }
};
static __attribute__((noinline)) int thrower(int depth) {
    Local l;
    if (!depth) throw std::runtime_error("deep");
    return thrower(depth - 1) + 1;
}

int main() {
    void *h = AddVectoredExceptionHandler(1, vectored);
    page = (char *)VirtualAlloc(nullptr, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_READONLY);
    ((volatile char *)page)[100] = 7;
    check("vectored: fix and resume", seen == EXCEPTION_ACCESS_VIOLATION && seen_address == (ULONG_PTR)page + 100 && page[100] == 7);
    char *g = (char *)VirtualAlloc(nullptr, 4096, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE | PAGE_GUARD);
    seen = 0;
    ((volatile char *)g)[8] = 1;
    check("guard page", seen == (DWORD)EXCEPTION_GUARD_PAGE && g[8] == 1);
    seen = 0;
    RaiseException(0xe0001234, 0, 0, nullptr);
    check("RaiseException, continued", seen == 0xe0001234);
    check("frame: access violation", guarded(read_null) == (DWORD)EXCEPTION_ACCESS_VIOLATION);
    check("frame: raised", guarded(raise_own) == 0xe0005678);
    check("frame: breakpoint", guarded([] { DebugBreak(); }) == (DWORD)EXCEPTION_BREAKPOINT);
#ifndef __aarch64__
    check("frame: divide by zero", guarded([] {
              volatile int z = 0, o = 1;
              asm volatile("cltd; idivl %1" : "+a"(*const_cast<int *>(&o)) : "r"(z) : "edx", "cc");
          }) == (DWORD)EXCEPTION_INT_DIVIDE_BY_ZERO);
#endif
    check("frame: illegal instruction", guarded([] {
#ifdef __aarch64__
              asm volatile(".inst 0x00000000");
#else
              asm volatile("ud2");
#endif
          }) == (DWORD)EXCEPTION_ILLEGAL_INSTRUCTION);
    std::string what;
    try {
        thrower(20);
    } catch (const std::exception &e) {
        what = e.what();
    }
    check("C++ throw and unwind", what == "deep" && destroyed == 21);
    int n = 0;
    for (int i = 0; i < 1000; i++) {
        try {
            throw i;
        } catch (int v) {
            n += v == i;
        }
    }
    check("1000 C++ exceptions", n == 1000);
    char *w = (char *)VirtualAlloc(nullptr, 65536, MEM_COMMIT | MEM_RESERVE | MEM_WRITE_WATCH, PAGE_READWRITE);
    void *hit[16];
    ULONG_PTR nh = 16;
    ULONG gran;
    if (w) w[4096 * 3] = 1;
    check("write watch", w && !GetWriteWatch(0, w, 65536, hit, &nh, &gran) && nh == 1 && hit[0] == w + 4096 * 3);
    RemoveVectoredExceptionHandler(h);
    printf("seh: %s\n", failures ? "FAIL" : "PASS");
    return failures != 0;
}
