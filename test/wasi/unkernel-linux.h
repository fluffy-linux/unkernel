/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * The Linux module of unkernel's WASI programs (import module
 * "unkernel_linux_v0"): system calls, for a wasm32-wasi program whose host
 * is a Linux kernel. Numbers, flags, structs and errnos are those of Linux's
 * 64-bit generic ABI (arm64's), not wasi-libc's; errors are negative.
 * Which calls there are, and why not others, is in guest/src/kwwasi.c.
 *
 * Processes and signals are a module of their own, posix-proc.h, and file
 * modes and owners another, posix-fs.h, which need no Linux. A program may
 * import any of them, and they share one set of
 * descriptors (WASI's: the same numbers) and one state of signals: one that
 * is caught there ends a call that waits here with -EINTR (-4). WASI's paths
 * are from "/" with this module as with those, whatever the working
 * directory, which is AT_FDCWD (-100) in the calls here (posix-proc.h's
 * pp_chdir() and the chdir system call set the same one).
 *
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
/* 1 if ul_syscall() does call `nr`, else 0. `cmd` is the command for ioctl and fcntl, which are done by command; other calls ignore it. */
UL_IMPORT("has_syscall") int32_t ul_has_syscall(uint32_t nr, uint32_t cmd);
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
 * (0x40000000) keeps them from a child.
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
#endif
