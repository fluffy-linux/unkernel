/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * The Linux module of unkernel's WASI programs (import module
 * "unkernel_linux_v0"): the guest's system calls, processes and signals,
 * for a wasm32-wasi program that serveWasiPrograms() runs. The design and
 * its limits are at the top of guest/src/kwwasi.c. Errors are negative
 * Linux errnos; numbers, flags and structs are arm64 Linux's (64-bit), not
 * wasi-libc's. Descriptors are WASI's: the same numbers in both.
 * v0 may still change: build a program with the header of the unkernel
 * version that runs it.
 */
#ifndef UNKERNEL_LINUX_H
#define UNKERNEL_LINUX_H
#include <stdint.h>

#define UL_IMPORT(name) __attribute__((import_module("unkernel_linux_v0"), import_name(name)))

/* An argument: a number, or a buffer the kernel reads, writes or both. A NULL buffer (whatever its size) is NULL to the call too. */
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

/*
 * sendmsg() and recvmsg(), which are not in ul_syscall() (211 and 212 are
 * -ENOSYS there), as their msghdr has pointers. It is laid out as
 * wasi-libc's struct msghdr and iovec, but `flags` and what `control` holds
 * are arm64 Linux's. They return the bytes sent or received; recvmsg also
 * sets namelen (unless name is NULL), controllen and flags. All buffers of
 * a message are at most 1 MiB together (E2BIG), 12 bytes less for recvmsg,
 * and there are at most 1024 iovecs (EMSGSIZE).
 *
 * In `control`, each message is a struct ul_cmsg, its data and padding to a
 * multiple of 8. Those that cross are SCM_RIGHTS, SCM_CREDENTIALS,
 * IP_PKTINFO and IPV6_PKTINFO, and received SCM_PIDFD: another one is
 * -EINVAL to send, and left out, with MSG_CTRUNC (8) in flags, when
 * received. Received descriptors are WASI's too; MSG_CMSG_CLOEXEC
 * (0x40000000) keeps them from a spawned process, as of a program's own.
 */
struct ul_iovec {
	void *base;
	uint32_t len;
};
struct ul_msghdr {
	void *name; /* a socket address, or NULL */
	uint32_t namelen;
	const struct ul_iovec *iov;
	uint32_t iovlen;
	void *control; /* or NULL */
	uint32_t controllen;
	uint32_t flags; /* recvmsg's result; sendmsg does not read it */
};
_Static_assert(sizeof(struct ul_iovec) == 8 && sizeof(struct ul_msghdr) == 28, "layout");
UL_IMPORT("sendmsg") int32_t ul_sendmsg(int32_t fd, const struct ul_msghdr *, uint32_t flags);
UL_IMPORT("recvmsg") int32_t ul_recvmsg(int32_t fd, struct ul_msghdr *, uint32_t flags);
struct ul_cmsg {
	uint64_t len; /* of this header and the data, without the padding */
	int32_t level, type;
};
#define UL_CMSG_SPACE(n) (sizeof(struct ul_cmsg) + (((n) + 7) & ~7u))

/* epoll_ctl's and epoll_pwait's struct: arm64's, 16 bytes with 4 of padding (x86-64's is packed, 12). */
struct ul_epoll_event {
	uint32_t events, pad;
	uint64_t data;
};
/* timerfd_settime's and timerfd_gettime's: every field 64 bits (wasi-libc's tv_nsec has 32). */
struct ul_itimerspec {
	int64_t interval_sec, interval_nsec, value_sec, value_nsec;
};
/* fcntl's F_GETLK, F_SETLK, F_SETLKW (5, 6, 7) and F_OFD_GETLK, F_OFD_SETLK, F_OFD_SETLKW (36, 37, 38). */
struct ul_flock {
	int16_t type, whence; /* type 0 read, 1 write, 2 unlock */
	int32_t pad;
	int64_t start, len;
	int32_t pid, pad2; /* pid: 0 for F_OFD_* */
};
_Static_assert(sizeof(struct ul_cmsg) == 16 && sizeof(struct ul_epoll_event) == 16 && sizeof(struct ul_itimerspec) == 32 && sizeof(struct ul_flock) == 32, "layout");

/* A new process: its pid, or why it could not start (an exec's error too). */
enum { UL_SPAWN_PATH = 1, UL_SPAWN_SETSID = 2, UL_SPAWN_SETPGROUP = 4, UL_SPAWN_SETUID = 16, UL_SPAWN_SETGID = 32, UL_SPAWN_SETGROUPS = 64 };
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
	/*
	 * Read only with their flags, each setgroups(), setgid() and setuid() in
	 * the new process, in this order, after the actions and before the $PATH
	 * search; one the kernel refuses fails the spawn. Nothing is implied: a
	 * uid alone leaves it this program's gid and groups.
	 */
	uint32_t uid, gid;
	const uint32_t *groups; /* with n_groups 0: no supplementary groups */
	uint32_t n_groups;
};
_Static_assert(sizeof(struct ul_spawn) == 64 && sizeof(struct ul_action) == 20, "layout");
UL_IMPORT("spawn") int32_t ul_spawn(const struct ul_spawn *);

/*
 * What a signal does. A caught one is noted until ul_sigtake() takes it. It
 * also ends one call that would wait with EINTR (4; that of wasi-libc's
 * errno is another), the one that waits or the next. Later calls wait again,
 * so look for signals after an EINTR.
 */
enum { UL_SIG_DFL, UL_SIG_IGN, UL_SIG_CATCH };
#define UL_SIGBIT(n) (1ull << ((n) - 1))
#define UL_SIG_ALL (~0ull)
UL_IMPORT("sigaction") int32_t ul_sigaction(uint32_t signal, uint32_t how);
/* Takes the caught signals in `mask` (UL_SIGBIT()s, or UL_SIG_ALL) and returns them; the others stay. */
UL_IMPORT("sigtake") uint64_t ul_sigtake(uint64_t mask);
/*
 * A new descriptor that is readable while any caught signal is not taken,
 * for poll() or epoll in any thread. Only ul_sigtake() makes it unreadable:
 * do not read or write it. Close-on-exec; close it as any other.
 */
UL_IMPORT("sigfd") int32_t ul_sigfd(void);

/*
 * Who the program was at its start. Later versions add fields at the end:
 * pass sizeof(struct ul_start_info). Fields that the host does not know are
 * 0. Returns the size that it knows.
 */
struct ul_start_info {
	uint32_t pid, ppid, uid, euid, gid, egid;
};
UL_IMPORT("start_info") int32_t ul_start_info(struct ul_start_info *, uint32_t size);
/* Its working directory then ("" if unknown). Returns the size with the NUL; nothing is written if that is more than `len`. */
UL_IMPORT("start_cwd") int32_t ul_start_cwd(char *buf, uint32_t len);
#endif
