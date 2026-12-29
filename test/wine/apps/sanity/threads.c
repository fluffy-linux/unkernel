// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Threads and what they wait on: mutex, semaphore, event, critical section,
// SRW lock, condition variable, WaitOnAddress, thread pool, TLS, timers.
#include <windows.h>
#include <process.h>
#include <stdio.h>

#define N 8
#define ROUNDS 2000
static HANDLE mutex, sem, event;
static CRITICAL_SECTION cs;
static SRWLOCK srw = SRWLOCK_INIT;
static CONDITION_VARIABLE cv = CONDITION_VARIABLE_INIT;
static LONG by_mutex, by_cs, by_srw, by_atomic, released, pool_ran, futex;
static int ready;
static __thread int tls;
static int failures;

static void check(const char *what, int ok)
{
    printf("threads: %-22s %s\n", what, ok ? "ok" : "FAIL");
    fflush(stdout);
    failures += !ok;
}

static unsigned __stdcall worker(void *arg)
{
    tls = (int)(INT_PTR)arg;
    for (int i = 0; i < ROUNDS; i++) {
        if (i % 20 == 0) {
            WaitForSingleObject(mutex, INFINITE);
            by_mutex++;
            ReleaseMutex(mutex);
        }
        EnterCriticalSection(&cs);
        by_cs++;
        LeaveCriticalSection(&cs);
        AcquireSRWLockExclusive(&srw);
        by_srw++;
        ReleaseSRWLockExclusive(&srw);
        InterlockedIncrement(&by_atomic);
    }
    return tls == (int)(INT_PTR)arg;
}
static unsigned __stdcall waiter(void *arg)
{
    (void)arg;
    WaitForSingleObject(event, INFINITE);
    EnterCriticalSection(&cs);
    while (!ready) SleepConditionVariableCS(&cv, &cs, INFINITE);
    LeaveCriticalSection(&cs);
    InterlockedIncrement(&released);
    ReleaseSemaphore(sem, 1, NULL);
    LONG zero = 0;
    while (futex == 0) WaitOnAddress(&futex, &zero, sizeof zero, INFINITE);
    return 1;
}
static void CALLBACK work(PTP_CALLBACK_INSTANCE i, void *ctx, PTP_WORK w)
{
    (void)i, (void)ctx, (void)w;
    InterlockedIncrement(&pool_ran);
}

static int join(HANDLE *h)
{
    int ok = WaitForMultipleObjects(N, h, TRUE, 120000) == WAIT_OBJECT_0;
    for (int i = 0; i < N; i++) {
        DWORD code = 0;
        GetExitCodeThread(h[i], &code);
        ok &= code == 1;
        CloseHandle(h[i]);
    }
    return ok;
}

int main(void)
{
    HANDLE h[N];
    LARGE_INTEGER f, a, b;
    QueryPerformanceFrequency(&f);
    QueryPerformanceCounter(&a);
    mutex = CreateMutexA(NULL, FALSE, NULL);
    sem = CreateSemaphoreA(NULL, 0, N, NULL);
    event = CreateEventA(NULL, TRUE, FALSE, NULL);
    InitializeCriticalSection(&cs);
    for (int i = 0; i < N; i++) h[i] = (HANDLE)_beginthreadex(NULL, 0, worker, (void *)(INT_PTR)(i + 1), 0, NULL);
    check("join, exit codes, TLS", join(h));
    check("mutex", by_mutex == N * ROUNDS / 20);
    check("critical section", by_cs == N * ROUNDS);
    check("SRW lock", by_srw == N * ROUNDS);
    check("interlocked", by_atomic == N * ROUNDS);
    for (int i = 0; i < N; i++) h[i] = (HANDLE)_beginthreadex(NULL, 0, waiter, NULL, 0, NULL);
    SetEvent(event);
    Sleep(20);
    EnterCriticalSection(&cs);
    ready = 1;
    LeaveCriticalSection(&cs);
    WakeAllConditionVariable(&cv);
    int ok = 1;
    for (int i = 0; i < N; i++) ok &= WaitForSingleObject(sem, 120000) == WAIT_OBJECT_0;
    check("event, condition, sem", ok && released == N);
    InterlockedExchange(&futex, 1);
    WakeByAddressAll(&futex);
    check("WaitOnAddress", join(h));
    PTP_WORK w = CreateThreadpoolWork(work, NULL, NULL);
    for (int i = 0; i < 32; i++) SubmitThreadpoolWork(w);
    WaitForThreadpoolWorkCallbacks(w, FALSE);
    CloseThreadpoolWork(w);
    check("thread pool", pool_ran == 32);
    DWORD t = GetTickCount();
    check("wait timeout", WaitForSingleObject(CreateEventA(NULL, FALSE, FALSE, NULL), 100) == WAIT_TIMEOUT && GetTickCount() - t >= 80);
    HANDLE timer = CreateWaitableTimerA(NULL, FALSE, NULL);
    LARGE_INTEGER due = {.QuadPart = -500000};
    SetWaitableTimer(timer, &due, 0, NULL, NULL, FALSE);
    check("waitable timer", WaitForSingleObject(timer, 120000) == WAIT_OBJECT_0);
    QueryPerformanceCounter(&b);
    printf("threads: %.0f ms\n", 1000.0 * (b.QuadPart - a.QuadPart) / f.QuadPart);
    printf("threads: %s\n", failures ? "FAIL" : "PASS");
    return failures != 0;
}
