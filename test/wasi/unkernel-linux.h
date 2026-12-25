/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * The Linux module of unkernel's WASI programs (import module
 * "unkernel_linux_v1"): the guest's system calls, processes and signals,
 * for a wasm32-wasi program that serveWasiPrograms() runs. The design and
 * its limits are at the top of guest/src/kwwasi.c. Errors are negative
 * Linux errnos; numbers, flags and structs are arm64 Linux's (64-bit), not
 * wasi-libc's. Descriptors are WASI's: the same numbers in both.
 */
#ifndef UNKERNEL_LINUX_H
#define UNKERNEL_LINUX_H
#include <stdint.h>

#define UL_IMPORT(name) __attribute__((import_module("unkernel_linux_v1"), import_name(name)))

/* An argument: a number, or a buffer the kernel reads, writes or both. A NULL pointer is the number 0. */
enum { UL_IMM, UL_IN, UL_OUT, UL_INOUT };
struct ul_arg {
	uint32_t kind, len;
	uint64_t value; /* the number, or the buffer's address */
};
#define ul_imm(v) ((struct ul_arg){ UL_IMM, 0, (uint64_t)(int64_t)(v) })
#define ul_in(p, n) ((struct ul_arg){ UL_IN, (uint32_t)(n), (uint32_t)(uintptr_t)(p) })
#define ul_out(p, n) ((struct ul_arg){ UL_OUT, (uint32_t)(n), (uint32_t)(uintptr_t)(p) })
#define ul_inout(p, n) ((struct ul_arg){ UL_INOUT, (uint32_t)(n), (uint32_t)(uintptr_t)(p) })
#define ul_str(s) ul_in(s, __builtin_strlen(s) + 1)

/* One system call: -ENOSYS when it is not one of those kwwasi does. */
UL_IMPORT("syscall") int64_t ul_syscall(uint32_t nr, uint32_t n, const struct ul_arg *args);
#define ul_call(nr, ...) \
	ul_syscall(nr, sizeof((struct ul_arg[]){ __VA_ARGS__ }) / sizeof(struct ul_arg), (struct ul_arg[]){ __VA_ARGS__ })

/* A new process: its pid, or why it could not start (an exec's error too). */
enum { UL_SPAWN_PATH = 1, UL_SPAWN_SETSID = 2, UL_SPAWN_SETPGROUP = 4 };
enum { UL_DUP2 = 1, UL_CLOSE = 2, UL_OPEN = 3 };
struct ul_action {
	uint32_t op, fd;
	uint32_t arg; /* UL_DUP2: the descriptor to put at fd; UL_OPEN: open flags */
	uint32_t mode;
	const char *path;
};
struct ul_spawn {
	const char *path;
	const char *const *argv, *const *envp; /* envp NULL: this program's environment as it started */
	const char *cwd;                       /* NULL: this program's */
	const struct ul_action *actions;
	uint32_t n_actions, flags, pgroup;
	uint64_t sigmask, sigdefault; /* bit n-1: signal n; blocked in it, and reset from ignored */
};
_Static_assert(sizeof(struct ul_spawn) == 48 && sizeof(struct ul_action) == 20, "layout");
UL_IMPORT("spawn") int32_t ul_spawn(const struct ul_spawn *);

/* What a signal does, and the caught ones since the last call (bit n-1: signal n). */
enum { UL_SIG_DFL, UL_SIG_IGN, UL_SIG_CATCH };
UL_IMPORT("sigaction") int32_t ul_sigaction(uint32_t signal, uint32_t how);
UL_IMPORT("sigtake") uint64_t ul_sigtake(void);

/* Who and where the program was at its start; returns the size of it all. */
struct ul_start_info {
	uint32_t pid, ppid, uid, euid, gid, egid;
	char cwd[4096];
};
UL_IMPORT("start_info") int32_t ul_start_info(struct ul_start_info *, uint32_t len);
#endif
