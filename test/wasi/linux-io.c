// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The Linux module's messages with descriptors, epoll, eventfd, timerfd,
// file locks and other users' processes (unkernel-linux.h), from a WASI
// program: one check per mode (argv[1]), run and judged by
// test/wasi-binfmt.ts, as linux.c.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include "unkernel-linux.h"

// arm64 system call numbers.
enum {
	NR_eventfd2 = 19, NR_epoll_create1 = 20, NR_epoll_ctl = 21, NR_epoll_pwait = 22, NR_fcntl = 25, NR_flock = 32, NR_close = 57, NR_pipe2 = 59,
	NR_timerfd_create = 85, NR_timerfd_settime = 86, NR_timerfd_gettime = 87, NR_kill = 129, NR_getpid = 172, NR_getuid = 174, NR_socket = 198,
	NR_socketpair = 199, NR_bind = 200, NR_listen = 201, NR_connect = 203, NR_getsockname = 204, NR_setsockopt = 208, NR_sendmsg = 211, NR_recvmsg = 212, NR_accept4 = 242, NR_wait4 = 260,
};
// arm64 Linux errnos, flags and signals (wasi-libc's differ).
enum { L_EPERM = 1, L_ENOENT = 2, L_EINTR = 4, L_E2BIG = 7, L_EBADF = 9, L_EAGAIN = 11, L_EACCES = 13, L_EFAULT = 14, L_EEXIST = 17, L_EINVAL = 22, L_ENOSYS = 38, L_EMSGSIZE = 90, L_ENOBUFS = 105 };
enum { L_SIGUSR1 = 10, L_SIGUSR2 = 12 };
#define L_CLOEXEC 02000000
#define L_NONBLOCK 04000
enum { AF_UNIX_ = 1, AF_INET_ = 2, STREAM = 1, DGRAM = 2, SOL_SOCKET_ = 1, SCM_RIGHTS_ = 1, SCM_CREDENTIALS_ = 2, SCM_PIDFD_ = 4 };
enum { L_CTRUNC = 8, L_TRUNC = 0x20, L_DONTWAIT = 0x40, L_ZEROCOPY = 0x4000000, L_CMSG_CLOEXEC = 0x40000000 };
enum { EPIN = 1, EPOUT = 4, EPHUP = 0x10, EPONESHOT = 1 << 30 };
enum { ADD = 1, DEL = 2, MOD = 3 };
enum { SH = 1, EX = 2, NB = 4, UN = 8 };
enum { GETLK = 5, SETLK, SETLKW, OFD_GETLK = 36, OFD_SETLK, OFD_SETLKW };

static int fails;
static void want(const char *what, int64_t got, int64_t expect)
{
	if (got == expect)
		return;
	fails++;
	printf("%s: %lld, want %lld\n", what, (long long)got, (long long)expect);
}
static int done(const char *what)
{
	if (!fails)
		printf("%s ok\n", what);
	return fails != 0;
}
static int64_t now_ms(void)
{
	struct timespec t;
	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000ll + t.tv_nsec / 1000000;
}

static void sys_close(int fd) { want("close", ul_call(NR_close, ul_imm(fd)), 0); }
static void pair(int type, int p[2]) { want("socketpair", ul_call(NR_socketpair, ul_imm(AF_UNIX_), ul_imm(type | L_CLOEXEC), ul_imm(0), ul_out(p, 8)), 0); }

/* sendmsg() of `data` with `n` bytes of control. */
static int64_t send_raw(int fd, const char *data, void *control, uint32_t n, int flags)
{
	return ul_sendmsg(fd, &(struct ul_msghdr){ .iov = &(struct ul_iovec){ (void *)data, strlen(data) }, .iovlen = 1, .control = control, .controllen = n }, flags);
}
/* sendmsg() of `data` with one control message (none: type 0). */
static int64_t send_with(int fd, const char *data, int level, int type, const void *c, uint32_t n, int flags)
{
	_Alignas(8) uint8_t ctl[2048] = { 0 };
	struct ul_cmsg h = { sizeof(h) + n, level, type };

	memcpy(ctl, &h, sizeof(h));
	memcpy(ctl + sizeof(h), c, n);
	return send_raw(fd, data, type ? ctl : 0, type ? UL_CMSG_SPACE(n) : 0, flags);
}
static struct ul_msghdr msg;
static _Alignas(8) uint8_t control[8192];
/* recvmsg() into buf (its string) and control. */
static int64_t recv_with(int fd, char *buf, uint32_t size, uint32_t cn, int flags)
{
	msg = (struct ul_msghdr){ .iov = &(struct ul_iovec){ buf, size - 1 }, .iovlen = 1, .control = cn ? control : 0, .controllen = cn, .flags = ~0u };
	memset(control, 0xee, sizeof(control));
	int64_t n = ul_recvmsg(fd, &msg, flags);
	buf[n > 0 ? (n < size ? n : size - 1) : 0] = 0;
	return n;
}
static struct ul_cmsg head(void)
{
	struct ul_cmsg h;
	memcpy(&h, control, sizeof(h));
	return h;
}
static int fd_at(int i)
{
	int fd;
	memcpy(&fd, control + 16 + 4 * i, 4);
	return fd;
}

static int do_msg(void)
{
	int s[2], p[2], one = 1;
	char buf[64], got[64];

	pair(STREAM, s);
	want("pipe2", ul_call(NR_pipe2, ul_out(p, 8), ul_imm(L_CLOEXEC)), 0);
	// Two descriptors, which are WASI's on arrival.
	want("send two descriptors", send_with(s[0], "two", SOL_SOCKET_, SCM_RIGHTS_, p, 8, 0), 3);
	want("receive them", recv_with(s[1], buf, sizeof(buf), 256, L_CMSG_CLOEXEC), 3);
	want("the data", strcmp(buf, "two"), 0);
	want("the rest of the msghdr", msg.controllen == 24 && !(msg.flags & (L_CTRUNC | L_TRUNC)), 1);
	want("SCM_RIGHTS", head().len == 24 && head().level == SOL_SOCKET_ && head().type == SCM_RIGHTS_, 1);
	want("bytes after it are not touched", control[24], 0xee);
	int r = fd_at(0), w = fd_at(1);
	want("new descriptors", r > 3 && w > 3 && r != p[0] && w != p[1], 1);
	want("close-on-exec as asked", ul_call(NR_fcntl, ul_imm(r), ul_imm(1), ul_imm(0)), 1);
	want("fd_write to a received one", write(w, "through", 7), 7);
	want("fd_read from the pipe", read(p[0], got, sizeof(got)), 7);
	want("fd_close", close(r) | close(w), 0);
	// Room for one of two: the other is dropped by the kernel, and said so.
	want("send two again", send_with(s[0], "x", SOL_SOCKET_, SCM_RIGHTS_, p, 8, 0), 1);
	want("receive with room for one", recv_with(s[1], buf, sizeof(buf), 20, 0), 1);
	want("MSG_CTRUNC", msg.flags & L_CTRUNC, L_CTRUNC);
	want("one came", msg.controllen == 20 && head().len == 20, 1);
	want("inherited by a child unless asked", ul_call(NR_fcntl, ul_imm(fd_at(0)), ul_imm(1), ul_imm(0)), 0);
	sys_close(fd_at(0));
	want("send one", send_with(s[0], "y", SOL_SOCKET_, SCM_RIGHTS_, p, 4, 0), 1);
	want("receive without room", recv_with(s[1], buf, sizeof(buf), 0, 0), 1);
	want("MSG_CTRUNC", msg.flags & L_CTRUNC, L_CTRUNC);
	want("no control", msg.controllen, 0);
	want("send without control", send_with(s[0], "plain", 0, 0, 0, 0, 0), 5);
	want("receive it", recv_with(s[1], buf, sizeof(buf), 256, 0), 5);
	want("no control", msg.controllen, 0);
	// The kernel checks the credentials that are sent, and gives the sender's.
	int32_t cred[3] = { (int32_t)ul_syscall(NR_getpid, 0, 0), (int32_t)ul_syscall(NR_getuid, 0, 0), 0 };
	want("SO_PASSCRED", ul_call(NR_setsockopt, ul_imm(s[1]), ul_imm(SOL_SOCKET_), ul_imm(16), ul_in(&one, 4), ul_imm(4)), 0);
	want("send credentials", send_with(s[0], "c", SOL_SOCKET_, SCM_CREDENTIALS_, cred, 12, 0), 1);
	want("receive them", recv_with(s[1], buf, sizeof(buf), 256, 0), 1);
	want("SCM_CREDENTIALS", head().type == SCM_CREDENTIALS_ && head().len == 28 && !memcmp(control + 16, cred, 12), 1);
	want("SO_PASSPIDFD", ul_call(NR_setsockopt, ul_imm(s[1]), ul_imm(SOL_SOCKET_), ul_imm(76), ul_in(&one, 4), ul_imm(4)), 0);
	want("send", send_with(s[0], "p", 0, 0, 0, 0, 0), 1);
	want("receive a pidfd too", recv_with(s[1], buf, sizeof(buf), 256, 0), 1);
	want("SCM_PIDFD", msg.controllen == 56 && control[32 + 12] == SCM_PIDFD_, 1);
	int pidfd;
	memcpy(&pidfd, control + 48, 4);
	want("a descriptor", close(pidfd), 0);
	sys_close(s[0]);
	want("the peer's end", recv_with(s[1], buf, sizeof(buf), 0, 0), 0);
	want("EPIPE, no SIGPIPE", send_with(s[1], "x", 0, 0, 0, 0, 0), -32);
	sys_close(s[1]);

	// UDP: the names, a cut datagram, IP_PKTINFO, and a control message that does not cross.
	struct { uint16_t family, port; uint8_t addr[4], zero[8]; } a = { AF_INET_, 0, { 127, 0, 0, 1 }, { 0 } }, from = { 0 };
	uint32_t alen = sizeof(a);
	int u = ul_call(NR_socket, ul_imm(AF_INET_), ul_imm(DGRAM), ul_imm(0));
	want("bind", ul_call(NR_bind, ul_imm(u), ul_in(&a, 16), ul_imm(16)), 0);
	want("getsockname", ul_call(NR_getsockname, ul_imm(u), ul_out(&a, 16), ul_inout(&alen, 4)), 0);
	want("IP_PKTINFO", ul_call(NR_setsockopt, ul_imm(u), ul_imm(0), ul_imm(8), ul_in(&one, 4), ul_imm(4)), 0);
	want("SO_TIMESTAMP", ul_call(NR_setsockopt, ul_imm(u), ul_imm(SOL_SOCKET_), ul_imm(29), ul_in(&one, 4), ul_imm(4)), 0);
	struct { struct ul_cmsg h; int32_t ifindex; uint8_t src[4], dst[4], pad[4]; } info = { { 28, 0, 8 }, 0, { 127, 0, 0, 1 }, { 0 }, { 0 } };
	want("sendmsg to a name with IP_PKTINFO", ul_sendmsg(u, &(struct ul_msghdr){ &a, 16, (struct ul_iovec[]){ { "data", 4 }, { 0, 0 }, { "gram", 4 } }, 3, &info, 32 }, 0), 8);
	memset(buf, '#', sizeof(buf));
	msg = (struct ul_msghdr){ &from, 16, &(struct ul_iovec){ buf, 4 }, 1, control, 256 };
	want("MSG_TRUNC: its whole length", ul_recvmsg(u, &msg, L_TRUNC), 8);
	want("cut to the buffer", memcmp(buf, "data#", 5), 0);
	want("msg_name", msg.namelen == 16 && from.port == a.port && !memcmp(from.addr, a.addr, 4), 1);
	want("a timestamp is left out, and said so", (msg.flags & (L_CTRUNC | L_TRUNC)) == (L_CTRUNC | L_TRUNC), 1);
	want("IP_PKTINFO alone", msg.controllen == 32 && head().len == 28 && head().level == 0 && head().type == 8 && control[16 + 8] == 127, 1);
	// A name longer than its buffer: cut to it, with its whole length.
	want("send to a name", ul_sendmsg(u, &(struct ul_msghdr){ .name = &a, .namelen = 16, .iov = &(struct ul_iovec){ "n", 1 }, .iovlen = 1 }, 0), 1);
	memset(&from, '#', sizeof(from));
	msg = (struct ul_msghdr){ .name = &from, .namelen = 4, .iov = &(struct ul_iovec){ buf, 4 }, .iovlen = 1 };
	want("receive with room for some of it", ul_recvmsg(u, &msg, 0), 1);
	want("its length", msg.namelen, 16);
	want("cut", from.port == a.port && from.addr[0] == '#', 1);
	sys_close(u);

	// TCP: MSG_TRUNC drops bytes and writes none; urgent data is not waited for.
	int l = ul_call(NR_socket, ul_imm(AF_INET_), ul_imm(STREAM), ul_imm(0)), t = ul_call(NR_socket, ul_imm(AF_INET_), ul_imm(STREAM), ul_imm(0));
	a.port = 0;
	alen = 16;
	want("bind", ul_call(NR_bind, ul_imm(l), ul_in(&a, 16), ul_imm(16)) | ul_call(NR_listen, ul_imm(l), ul_imm(1)), 0);
	want("getsockname", ul_call(NR_getsockname, ul_imm(l), ul_out(&a, 16), ul_inout(&alen, 4)), 0);
	want("connect", ul_call(NR_connect, ul_imm(t), ul_in(&a, 16), ul_imm(16)), 0);
	int c = ul_call(NR_accept4, ul_imm(l), ul_imm(0), ul_imm(0), ul_imm(0));
	want("no urgent data", recv_with(c, buf, sizeof(buf), 0, 1 /* MSG_OOB */), -L_EINVAL);
	want("send", send_with(t, "dropkept", 0, 0, 0, 0, 0), 8);
	memset(buf, '#', sizeof(buf));
	want("drop four", ul_recvmsg(c, &(struct ul_msghdr){ .iov = &(struct ul_iovec){ buf, 4 }, .iovlen = 1 }, L_TRUNC), 4);
	want("the buffer is not touched", memcmp(buf, "#####", 5), 0);
	want("the rest", recv_with(c, buf, sizeof(buf), 0, 0) == 4 && !strcmp(buf, "kept"), 1);
	sys_close(c);
	sys_close(t);
	sys_close(l);

	// Refused.
	pair(DGRAM, s);
	int own[3] = { p[0], 0, p[1] }, kept = 0;
	for (int fd = 512; fd < 640; fd++) {
		own[1] = fd;
		kept += send_with(s[0], "z", SOL_SOCKET_, SCM_RIGHTS_, own, 12, L_DONTWAIT) == -L_EBADF;
	}
	want("every fd from 512 on is EBADF, kwwasi's or none", kept, 128);
	want("nothing was sent", recv_with(s[1], buf, sizeof(buf), 256, L_DONTWAIT), -L_EAGAIN);
	want("a closed one", send_with(s[0], "z", SOL_SOCKET_, SCM_RIGHTS_, (int[]){ 99 }, 4, 0), -L_EBADF);
	want("another type (SO_MARK)", send_with(s[0], "z", SOL_SOCKET_, 36, &one, 4, 0), -L_EINVAL);
	want("half a descriptor", send_with(s[0], "z", SOL_SOCKET_, SCM_RIGHTS_, p, 6, 0), -L_EINVAL);
	int many[254];
	for (int i = 0; i < 254; i++)
		many[i] = p[0];
	want("254 descriptors", send_with(s[0], "z", SOL_SOCKET_, SCM_RIGHTS_, many, sizeof(many), 0), -L_EINVAL);
	want("too much control", send_raw(s[0], "z", control, 4097, 0), -L_ENOBUFS);
	struct ul_cmsg bad[2] = { { 40, 1, 1 }, { 0, 0, 0 } };
	want("a length beyond its end", send_raw(s[0], "z", bad, 32, 0), -L_EINVAL);
	bad[0].len = ~0ull;
	want("a length that wraps", send_raw(s[0], "z", bad, 32, 0), -L_EINVAL);
	bad[0].len = 8;
	want("a length below the header's", send_raw(s[0], "z", bad, 32, 0), -L_EINVAL);
	want("a header cut short", send_raw(s[0], "z", bad, 12, 0), -L_EINVAL);
	want("MSG_ZEROCOPY, ignored as without SO_ZEROCOPY", send_with(s[0], "z", 0, 0, 0, 0, L_ZEROCOPY), 1);
	want("its data", recv_with(s[1], buf, sizeof(buf), 0, 0) == 1 && buf[0] == 'z', 1);
	want("the error queue is not waited for", recv_with(s[1], buf, sizeof(buf), 0, 0x2000), -L_EAGAIN);
	// The msghdr and its iovecs: pieces in order, none, and what is not in memory, refused before a message is taken.
	char p1[4] = "###", p2[4] = "###", p3[4] = "###";
	struct ul_iovec out[] = { { "ab", 2 }, { "", 0 }, { "cdef", 4 } }, in[] = { { p1, 1 }, { 0, 0 }, { p2, 3 }, { p3, 3 } };
	want("send three pieces", ul_sendmsg(s[0], &(struct ul_msghdr){ .iov = out, .iovlen = 3 }, 0), 6);
	msg = (struct ul_msghdr){ .namelen = 77, .iov = in, .iovlen = 4 };
	in[3].base = (void *)0xfffffff0;
	want("receive into an address outside", ul_recvmsg(s[1], &msg, L_DONTWAIT), -L_EFAULT);
	in[3].base = 0;
	want("... into NULL", ul_recvmsg(s[1], &msg, L_DONTWAIT), -L_EFAULT);
	in[3].base = p3;
	want("receive into four", ul_recvmsg(s[1], &msg, L_DONTWAIT), 6);
	want("spread", !memcmp(p1, "a##", 4) && !memcmp(p2, "bcd", 4) && !memcmp(p3, "ef#", 4), 1);
	want("namelen is left without a name", msg.namelen, 77);
	want("send no pieces", ul_sendmsg(s[0], &(struct ul_msghdr){ 0 }, 0), 0);
	want("receive the empty datagram", recv_with(s[1], buf, sizeof(buf), 0, L_DONTWAIT), 0);
	static struct ul_iovec lots[1025];
	for (int i = 0; i < 1025; i++)
		lots[i] = (struct ul_iovec){ "i", i < 1024 };
	want("1025 pieces", ul_sendmsg(s[0], &(struct ul_msghdr){ .iov = lots, .iovlen = 1025 }, 0), -L_EMSGSIZE);
	want("1024 pieces", ul_sendmsg(s[0], &(struct ul_msghdr){ .iov = lots, .iovlen = 1024 }, 0), 1024);
	want("receive some of them", recv_with(s[1], buf, 5, 0, L_DONTWAIT) == 4 && !strcmp(buf, "iiii") && (msg.flags & L_TRUNC), 1);
	static char big[1 << 20];
	want("more than 1 MiB", ul_sendmsg(s[0], &(struct ul_msghdr){ .iov = (struct ul_iovec[]){ { big, sizeof(big) }, { "x", 1 } }, .iovlen = 2 }, 0), -L_E2BIG);
	want("pieces at NULL", ul_sendmsg(s[0], &(struct ul_msghdr){ .iovlen = 1 }, 0), -L_EFAULT);
	want("control at NULL", ul_sendmsg(s[0], &(struct ul_msghdr){ .controllen = 16 }, 0), -L_EFAULT);
	want("a negative namelen", ul_sendmsg(s[0], &(struct ul_msghdr){ .name = buf, .namelen = ~0u }, 0), -L_EINVAL);
	want("no msghdr", ul_sendmsg(s[0], 0, 0) == -L_EFAULT && ul_recvmsg(s[1], 0, 0) == -L_EFAULT, 1);
	want("sendmsg as a system call", ul_call(NR_sendmsg, ul_imm(s[0]), ul_imm(0x10000), ul_imm(0)), -L_ENOSYS);
	want("recvmsg as a system call", ul_call(NR_recvmsg, ul_imm(s[1]), ul_imm(0x10000), ul_imm(0)), -L_ENOSYS);
	want("nothing is left", recv_with(s[1], buf, sizeof(buf), 0, L_DONTWAIT), -L_EAGAIN);
	want("not a socket", send_with(p[1], "z", 0, 0, 0, 0, 0), -88 /* ENOTSOCK */);
	return done("msg");
}

static struct ul_spawn self(const char *const *argv) { return (struct ul_spawn){ .path = argv[0], .argv = argv }; }
static int reap(int pid)
{
	int status = -1;
	want("spawned", pid > 0, 1);
	want("wait4", ul_call(NR_wait4, ul_imm(pid), ul_out(&status, 4), ul_imm(0), ul_imm(0)), pid);
	return status;
}

/* A descriptor handed to another process (this module again) over a socket it inherited. */
static int do_pass(const char *me)
{
	int s[2];
	pair(STREAM, s);
	struct ul_action act = { .op = UL_DUP2, .fd = 5, .arg = (uint32_t)s[1] };
	struct ul_spawn sp = self((const char *[]){ me, "take", 0 });
	sp.actions = &act;
	sp.n_actions = 1;
	fflush(stdout);
	int pid = ul_spawn(&sp), f = open("/etc/hostname", O_RDONLY);
	want("send", send_with(s[0], "f", SOL_SOCKET_, SCM_RIGHTS_, &f, 4, 0), 1);
	want("its status", reap(pid), 0);
	return done("pass");
}
static int do_take(void)
{
	char buf[64];
	want("receive", recv_with(5, buf, sizeof(buf), 64, 0), 1);
	ssize_t n = read(fd_at(0), buf, sizeof(buf));
	printf("%.*s", (int)(n > 0 ? n : 0), buf);
	return fails;
}

static int64_t ep_ctl(int ep, int op, int fd, uint32_t events, uint64_t data)
{
	struct ul_epoll_event e = { events, 0, data };
	return ul_call(NR_epoll_ctl, ul_imm(ep), ul_imm(op), ul_imm(fd), op == DEL ? ul_imm(0) : ul_in(&e, 16));
}
static int64_t ep_wait(int ep, struct ul_epoll_event *e, int max, int ms)
{
	return ul_call(NR_epoll_pwait, ul_imm(ep), ul_out(e, max * 16), ul_imm(max), ul_imm(ms), ul_imm(0), ul_imm(8));
}

static int do_epoll(void)
{
	struct ul_epoll_event e[8] = { 0 };
	int p[2], ep = ul_call(NR_epoll_create1, ul_imm(L_CLOEXEC));
	uint64_t one = 1;
	char c;

	want("epoll_create1", ep > 3, 1);
	want("pipe2", ul_call(NR_pipe2, ul_out(p, 8), ul_imm(L_CLOEXEC)), 0);
	want("add", ep_ctl(ep, ADD, p[0], EPIN, 0x1122334455667788), 0);
	want("nothing yet", ep_wait(ep, e, 8, 0), 0);
	int64_t t = now_ms();
	want("until the time is up", ep_wait(ep, e, 8, 100), 0);
	t = now_ms() - t;
	want("after its time", t >= 98 && t < 1000, 1);
	int ev = ul_call(NR_eventfd2, ul_imm(1), ul_imm(L_CLOEXEC | L_NONBLOCK));
	want("add an eventfd", ep_ctl(ep, ADD, ev, EPIN | EPOUT, 2), 0);
	want("write", write(p[1], "x", 1), 1);
	want("two are ready", ep_wait(ep, e, 8, -1), 2);
	int k = e[0].data == 2;
	want("events and data", e[k].events == EPIN && e[k].data == 0x1122334455667788 && e[!k].events == (EPIN | EPOUT) && e[!k].data == 2, 1);
	e[1].data = 77;
	want("one at a time", ep_wait(ep, e, 1, -1), 1);
	want("no more is written", e[1].data, 77);
	want("modify", ep_ctl(ep, MOD, ev, 0, 2) | ep_ctl(ep, MOD, p[0], EPIN | EPONESHOT, 5), 0);
	want("once", ep_wait(ep, e, 8, 1000), 1);
	want("its new data", e[0].data, 5);
	want("not again", ep_wait(ep, e, 8, 20), 0);
	want("re-armed", ep_ctl(ep, MOD, p[0], EPIN, 6), 0);
	struct pollfd pf = { .fd = ep, .events = POLLIN };
	want("the epoll descriptor in poll_oneoff", poll(&pf, 1, 1000), 1);
	want("read", read(p[0], &c, 1), 1);
	// A child's write ends the wait.
	const char *argv[] = { "sh", "-c", "sleep 0.3; echo", 0 };
	struct ul_action act = { .op = UL_DUP2, .fd = 1, .arg = (uint32_t)p[1] };
	struct ul_spawn sp = { .path = "sh", .argv = argv, .flags = UL_SPAWN_PATH, .actions = &act, .n_actions = 1 };
	int pid = ul_spawn(&sp);
	want("a child writes", ep_wait(ep, e, 8, -1), 1);
	want("it", reap(pid), 0);
	want("delete", ep_ctl(ep, DEL, p[0], 0, 0), 0);
	want("gone", ep_wait(ep, e, 8, 0), 0);
	// Refused.
	want("deleted twice", ep_ctl(ep, DEL, p[0], 0, 0), -L_ENOENT);
	want("added twice", ep_ctl(ep, ADD, ev, EPIN, 0), -L_EEXIST);
	want("itself", ep_ctl(ep, ADD, ep, EPIN, 0), -L_EINVAL);
	int own = 0;
	for (int fd = 512; fd < 640; fd++)
		own += ep_ctl(ep, ADD, fd, EPIN, 0) == -L_EBADF;
	want("every fd from 512 on is EBADF, kwwasi's or none", own, 128);
	want("on another descriptor", ep_wait(p[0], e, 8, 0), -L_EINVAL);
	want("no events", ep_wait(ep, e, 0, 0), -L_EINVAL);
	want("more events than room", ul_call(NR_epoll_pwait, ul_imm(ep), ul_out(e, 16), ul_imm(2), ul_imm(0), ul_imm(0), ul_imm(8)), -L_EFAULT);
	want("-1 events", ul_call(NR_epoll_pwait, ul_imm(ep), ul_out(e, 16), ul_imm(-1), ul_imm(0), ul_imm(0), ul_imm(8)), -L_EFAULT);
	want("a signal mask", ul_call(NR_epoll_pwait, ul_imm(ep), ul_out(e, 16), ul_imm(1), ul_imm(0), ul_in(&one, 8), ul_imm(8)), -L_EINVAL);
	want("a packed event", ul_call(NR_epoll_ctl, ul_imm(ep), ul_imm(MOD), ul_imm(ev), ul_in(e, 12)), -L_EFAULT);
	return done("epoll");
}

static int do_timer(void)
{
	uint64_t n = 0;
	struct pollfd p = { .events = POLLIN };
	struct ul_itimerspec t = { 0, 50000000, 0, 100000000 }, old = { 1, 1, 1, 1 };

	// An eventfd's counter, and as a semaphore.
	int ev = ul_call(NR_eventfd2, ul_imm(3), ul_imm(L_CLOEXEC | L_NONBLOCK));
	want("write 4", write(ev, &(uint64_t){ 4 }, 8), 8);
	want("read", read(ev, &n, 8), 8);
	want("3 + 4", n, 7);
	want("empty", read(ev, &n, 8) < 0 && errno == EAGAIN, 1);
	close(ev);
	ev = ul_call(NR_eventfd2, ul_imm(2), ul_imm(1));
	want("a semaphore", read(ev, &n, 8) == 8 && n == 1 && read(ev, &n, 8) == 8 && n == 1, 1);
	want("empty", (p.fd = ev, poll(&p, 1, 0)), 0);
	want("unknown flags", ul_call(NR_eventfd2, ul_imm(0), ul_imm(2)), -L_EINVAL);
	close(ev);

	int fd = ul_call(NR_timerfd_create, ul_imm(1), ul_imm(L_CLOEXEC));
	int64_t t0 = now_ms();
	want("timerfd_settime", ul_call(NR_timerfd_settime, ul_imm(fd), ul_imm(0), ul_in(&t, 32), ul_out(&old, 32)), 0);
	want("it was off", old.interval_sec | old.interval_nsec | old.value_sec | old.value_nsec, 0);
	want("timerfd_gettime", ul_call(NR_timerfd_gettime, ul_imm(fd), ul_out(&old, 32)), 0);
	want("what is left", old.interval_nsec == 50000000 && !old.value_sec && old.value_nsec > 0 && old.value_nsec <= 100000000, 1);
	want("a blocking read", read(fd, &n, 8), 8);
	int64_t ms = now_ms() - t0;
	want("after its time", n >= 1 && ms >= 98 && ms < 1000, 1);
	p.fd = fd;
	want("poll_oneoff", poll(&p, 1, 1000), 1);
	// More than 32 bits of seconds, in and out.
	t = (struct ul_itimerspec){ 0, 0, 0x200000000, 0 };
	want("a far time", ul_call(NR_timerfd_settime, ul_imm(fd), ul_imm(0), ul_in(&t, 32), ul_imm(0)), 0);
	want("read back", ul_call(NR_timerfd_gettime, ul_imm(fd), ul_out(&old, 32)), 0);
	want("in 64 bits", old.value_sec >= 0x1ffffff00 && old.value_sec <= 0x200000000, 1);
	t.value_nsec = 1000000000;
	want("a second of nanoseconds", ul_call(NR_timerfd_settime, ul_imm(fd), ul_imm(0), ul_in(&t, 32), ul_imm(0)), -L_EINVAL);
	want("no time", ul_call(NR_timerfd_settime, ul_imm(fd), ul_imm(0), ul_imm(0), ul_imm(0)), -L_EFAULT);
	want("a short struct", ul_call(NR_timerfd_settime, ul_imm(fd), ul_imm(0), ul_in(&t, 16), ul_imm(0)), -L_EFAULT);
	want("an unknown clock", ul_call(NR_timerfd_create, ul_imm(99), ul_imm(0)), -L_EINVAL);
	want("not a timer", ul_call(NR_timerfd_gettime, ul_imm(0), ul_out(&old, 32)), -L_EINVAL);
	return done("timer");
}

static int64_t flock_(int fd, int op) { return ul_call(NR_flock, ul_imm(fd), ul_imm(op)); }
static int64_t lk(int fd, int cmd, int type, int64_t start, int64_t len)
{
	struct ul_flock l = { .type = type, .start = start, .len = len };
	return ul_call(NR_fcntl, ul_imm(fd), ul_imm(cmd), ul_in(&l, 32));
}
static int lock_file(const char *path) { return open(path, O_RDWR | O_CREAT, 0666); }

/* Holds the first 10 bytes of argv[2] with F_SETLK for 500 ms, once said on stdout. */
static int do_hold(const char *path)
{
	int fd = lock_file(path);
	want("F_SETLK", lk(fd, SETLK, 1, 0, 10), 0);
	want("said", write(1, "h", 1), 1);
	usleep(500000);
	return fails;
}

static int do_locks(const char *me)
{
	const char *path = "/tmp/w/lock";
	int a = lock_file(path), b = lock_file(path), p[2];
	char c;

	// flock, which belongs to the open file.
	want("LOCK_EX", flock_(a, EX), 0);
	want("held", flock_(b, EX | NB), -L_EAGAIN);
	want("shared, held", flock_(b, SH | NB), -L_EAGAIN);
	want("LOCK_SH", flock_(a, SH), 0);
	want("shared", flock_(b, SH | NB), 0);
	want("LOCK_UN", flock_(a, UN) | flock_(b, UN), 0);
	want("no operation", flock_(a, 0), -L_EINVAL);
	// One that waits for another process's.
	const char *argv[] = { "flock", path, "-c", "echo; sleep 0.4", 0 };
	want("pipe2", ul_call(NR_pipe2, ul_out(p, 8), ul_imm(L_CLOEXEC)), 0);
	struct ul_action act = { .op = UL_DUP2, .fd = 1, .arg = (uint32_t)p[1] };
	struct ul_spawn sp = { .path = "flock", .argv = argv, .flags = UL_SPAWN_PATH, .actions = &act, .n_actions = 1 };
	int pid = ul_spawn(&sp);
	want("it has the lock", read(p[0], &c, 1), 1);
	want("held by it", flock_(a, EX | NB), -L_EAGAIN);
	want("wait for it", flock_(a, EX), 0);
	want("had", flock_(b, SH | NB), -L_EAGAIN);
	want("flock(1)", reap(pid), 0);
	want("LOCK_UN", flock_(a, UN), 0);
	// Open file description locks: ranges, and what is in the way.
	want("F_OFD_SETLK", lk(a, OFD_SETLK, 1, 0, 100), 0);
	want("held", lk(b, OFD_SETLK, 0, 50, 10), -L_EAGAIN);
	want("beside it", lk(b, OFD_SETLK, 1, 100, 0x100000000), 0);
	struct ul_flock l = { .type = 0, .start = 0, .len = 0 };
	want("F_OFD_GETLK", ul_call(NR_fcntl, ul_imm(b), ul_imm(OFD_GETLK), ul_inout(&l, 32)), 0);
	want("what holds it", l.type == 1 && l.start == 0 && l.len == 100 && l.pid == -1, 1);
	want("F_OFD_SETLKW, free", lk(a, OFD_SETLKW, 2, 0, 100) | lk(b, OFD_SETLKW, 1, 0, 100), 0);
	want("unlock", lk(b, OFD_SETLK, 2, 0, 0), 0);
	l = (struct ul_flock){ .type = 1, .pid = 1 };
	want("a pid in an OFD lock", ul_call(NR_fcntl, ul_imm(a), ul_imm(OFD_SETLK), ul_in(&l, 32)), -L_EINVAL);
	want("no such type", lk(a, OFD_SETLK, 9, 0, 0), -L_EINVAL);
	want("a short struct", ul_call(NR_fcntl, ul_imm(a), ul_imm(OFD_SETLK), ul_in(&l, 24)), -L_EFAULT);
	want("no struct", ul_call(NR_fcntl, ul_imm(a), ul_imm(SETLK), ul_imm(0)), -L_EFAULT);
	want("F_GETLK without its output", ul_call(NR_fcntl, ul_imm(a), ul_imm(GETLK), ul_in(&l, 32)), -L_EINVAL);
	// The process's: no conflict with itself; another process (this module again) has one.
	want("F_SETLK twice", lk(a, SETLK, 1, 0, 0) | lk(b, SETLK, 1, 0, 0), 0);
	want("unlock", lk(a, SETLK, 2, 0, 0), 0);
	sp = self((const char *[]){ me, "hold", path, 0 });
	sp.actions = &act;
	sp.n_actions = 1;
	pid = ul_spawn(&sp);
	want("it has the lock", read(p[0], &c, 1), 1);
	l = (struct ul_flock){ .type = 1 };
	want("F_GETLK", ul_call(NR_fcntl, ul_imm(a), ul_imm(GETLK), ul_inout(&l, 32)), 0);
	want("who holds it", l.type == 1 && l.len == 10 && l.pid == pid, 1);
	want("held", lk(a, SETLK, 1, 0, 0), -L_EAGAIN);
	want("beside it", lk(a, SETLK, 1, 10, 0), 0);
	want("F_SETLKW", lk(a, SETLKW, 1, 0, 0), 0);
	want("the holder", reap(pid), 0);
	for (int fd = 512; fd < 640; fd++)
		if (flock_(fd, SH | NB) != -L_EBADF || lk(fd, OFD_SETLK, 0, 0, 0) != -L_EBADF)
			want("a lock on an fd of kwwasi's", fd, -1);
	return done("locks");
}

/* Run `id` as others: as root, which may, or as a user who may not. */
static int do_ids(int root)
{
	const char *id[] = { "sh", "-c", "echo $(id -u) $(id -g) $(id -G)", 0 };
	uint32_t groups[] = { 100, 200 };
	struct ul_spawn sp = { .path = "sh", .argv = id, .flags = UL_SPAWN_PATH | 112, .uid = 1000, .gid = 1001, .groups = groups, .n_groups = 2 };
	int status;

	fflush(stdout);
	if (root) {
		want("uid, gid, groups", reap(ul_spawn(&sp)), 0);
		sp.n_groups = 0;
		want("no groups", reap(ul_spawn(&sp)), 0);
		sp.flags = UL_SPAWN_PATH | UL_SPAWN_SETGID;
		want("a gid alone", reap(ul_spawn(&sp)), 0);
		// The ids are the new user's before the exec, and the actions this program's: a file of root's, open for the child.
		const char *sh[] = { "sh", "-c", "wc -l <&5 | grep -q '[1-9]' && ! cat /etc/shadow 2>/dev/null && echo as nobody", 0 };
		struct ul_action act = { UL_OPEN, 5, 0, 0, "/etc/shadow" };
		sp = (struct ul_spawn){ .path = "sh", .argv = sh, .flags = UL_SPAWN_PATH | 112, .uid = 65534, .gid = 65534, .actions = &act, .n_actions = 1 };
		want("a file opened before", reap(ul_spawn(&sp)), 0);
		const char *priv[] = { "/tmp/w/rootonly", 0 };
		sp = (struct ul_spawn){ .path = priv[0], .argv = priv, .flags = UL_SPAWN_SETUID, .uid = 65534 };
		want("a program that only root may run", ul_spawn(&sp), -L_EACCES);
		want("uid -1", (sp.uid = -1, ul_spawn(&sp)), -L_EINVAL);
		sp.flags = UL_SPAWN_SETGROUPS;
		sp.groups = groups;
		sp.n_groups = 65537;
		want("too many groups", ul_spawn(&sp), -L_EINVAL);
		sp.n_groups = 1000;
		sp.groups = (const uint32_t *)0xfffffff0u;
		want("groups outside the memory", ul_spawn(&sp), -L_EFAULT);
		sp.flags = 8;
		want("a flag of kwwasi's own", ul_spawn(&sp), -L_EINVAL);
		want("still root here", ul_syscall(NR_getuid, 0, 0), 0);
	} else {
		uint32_t uid = ul_syscall(NR_getuid, 0, 0);
		sp.flags = UL_SPAWN_PATH | UL_SPAWN_SETUID;
		sp.uid = 0;
		want("root", ul_spawn(&sp), -L_EPERM);
		sp.uid = 1000;
		want("another user", ul_spawn(&sp), -L_EPERM);
		sp.flags = UL_SPAWN_PATH | UL_SPAWN_SETGID;
		sp.gid = 0;
		want("root's group", ul_spawn(&sp), -L_EPERM);
		sp.flags = UL_SPAWN_PATH | UL_SPAWN_SETGROUPS;
		want("groups", ul_spawn(&sp), -L_EPERM);
		sp.flags = UL_SPAWN_PATH | UL_SPAWN_SETUID;
		sp.uid = uid;
		want("its own uid", reap(ul_spawn(&sp)), 0);
	}
	want("and left no child", ul_call(NR_wait4, ul_imm(-1), ul_out(&status, 4), ul_imm(1), ul_imm(0)), -10 /* ECHILD */);
	return done("ids");
}

static int readable(int fd, int ms)
{
	struct pollfd p = { .fd = fd, .events = POLLIN };
	int r = poll(&p, 1, ms);
	return r < 0 ? -errno : r && (p.revents & POLLIN);
}
static void raise_(int sig) { want("kill itself", ul_call(NR_kill, ul_imm(ul_syscall(NR_getpid, 0, 0)), ul_imm(sig)), 0); }

/* ul_sigfd(): readable while a caught signal is not taken. */
static int do_sigfd(void)
{
	const char *sh[] = { "sh", "-c", "sleep 0.3; kill -USR1 $PPID", 0 };
	struct ul_spawn sp = { .path = "/bin/sh", .argv = sh };
	uint64_t one = UL_SIGBIT(L_SIGUSR1), two = UL_SIGBIT(L_SIGUSR2);
	struct ul_epoll_event e;

	want("catch", ul_sigaction(L_SIGUSR1, UL_SIG_CATCH) | ul_sigaction(L_SIGUSR2, UL_SIG_CATCH), 0);
	// One that came before the descriptor.
	raise_(L_SIGUSR1);
	int fd = ul_sigfd();
	want("a descriptor", fd > 3 && fd < 512, 1);
	want("readable from the start", readable(fd, 0), 1);
	want("take it", ul_sigtake(UL_SIG_ALL), one);
	want("not readable", readable(fd, 0), 0);
	want("close-on-exec", ul_call(NR_fcntl, ul_imm(fd), ul_imm(1), ul_imm(0)), 1);
	// It ends a poll() and an epoll_pwait() as an event, not with EINTR, and stays until the signal is taken.
	int pid = ul_spawn(&sp);
	want("poll", readable(fd, 10000), 1);
	want("still readable", readable(fd, 0), 1);
	want("the signal", ul_sigtake(UL_SIG_ALL), one);
	want("the child", ul_call(NR_wait4, ul_imm(pid), ul_imm(0), ul_imm(0), ul_imm(0)), pid);
	int ep = ul_call(NR_epoll_create1, ul_imm(0));
	want("add", ep_ctl(ep, ADD, fd, EPIN, 7), 0);
	want("epoll, none", ep_wait(ep, &e, 1, 0), 0);
	pid = ul_spawn(&sp);
	want("epoll", ep_wait(ep, &e, 1, 10000) == 1 && e.data == 7, 1);
	want("the signal", ul_sigtake(UL_SIG_ALL), one);
	want("the child", ul_call(NR_wait4, ul_imm(pid), ul_imm(0), ul_imm(0), ul_imm(0)), pid);
	want("epoll, none again", ep_wait(ep, &e, 1, 0), 0);
	// Taken by mask: readable while one is left.
	raise_(L_SIGUSR1);
	raise_(L_SIGUSR2);
	want("take one", ul_sigtake(one), one);
	want("one is left", readable(fd, 0), 1);
	want("not the one taken", ul_sigtake(one), 0);
	want("take the other", ul_sigtake(two), two);
	want("none left", readable(fd, 0), 0);
	want("no EINTR after", poll(0, 0, 50), 0);
	// Ignored before it was taken.
	raise_(L_SIGUSR2);
	want("ignore it", ul_sigaction(L_SIGUSR2, UL_SIG_IGN), 0);
	want("not readable", readable(fd, 0), 0);
	// Made blocking by the program, taking does not wait on it.
	want("F_SETFL", ul_call(NR_fcntl, ul_imm(fd), ul_imm(4), ul_imm(0)), 0);
	want("nothing to take", ul_sigtake(UL_SIG_ALL), 0);
	// Closed: its number is another file's, which signals do not touch; a second descriptor goes on.
	int fd2 = ul_sigfd();
	want("another descriptor", fd2 > 3 && fd2 != fd, 1);
	want("close", close(fd), 0);
	want("eventfd2", ul_call(NR_eventfd2, ul_imm(0), ul_imm(L_CLOEXEC)), fd);
	raise_(L_SIGUSR1);
	want("the other file", readable(fd, 0), 0);
	want("the second", readable(fd2, 0), 1);
	want("the signal", ul_sigtake(UL_SIG_ALL), one);
	want("close", close(fd) | close(fd2) | close(ep), 0);
	raise_(L_SIGUSR1);
	want("with none open", ul_sigtake(UL_SIG_ALL), one);
	return done("sigfd");
}

/* A call that blocks until the signal another process sends (as linux.c's do_signal()). */
static int do_blocked(const char *mode)
{
	int s[2], a = lock_file("/tmp/w/lock2"), b = lock_file("/tmp/w/lock2");
	char buf[64];
	int64_t r = 0;

	want("catch SIGUSR1", ul_sigaction(L_SIGUSR1, UL_SIG_CATCH), 0);
	pair(!strcmp(mode, "sendmsg-dgram") ? DGRAM : STREAM, s);
	want("LOCK_EX", flock_(a, EX), 0);
	want("F_OFD_SETLK", lk(a, OFD_SETLK, 1, 0, 0), 0);
	printf("ready\n");
	fflush(stdout);
	if (!strcmp(mode, "recvmsg")) {
		r = recv_with(s[1], buf, sizeof(buf), 64, 0);
	} else if (!strcmp(mode, "sendmsg")) {
		while ((r = send_with(s[0], "0123456789abcdef", 0, 0, 0, 0, 0)) > 0)
			;
	} else if (!strcmp(mode, "sendmsg-dgram")) {
		// To a name, from a socket that is not connected: poll() calls it writable though the queue is full.
		struct { uint16_t family; char path[12]; } n = { AF_UNIX_, "\0kw-dgram" };
		int to = ul_call(NR_socket, ul_imm(AF_UNIX_), ul_imm(DGRAM), ul_imm(0)), from = ul_call(NR_socket, ul_imm(AF_UNIX_), ul_imm(DGRAM), ul_imm(0));
		want("bind", ul_call(NR_bind, ul_imm(to), ul_in(&n, sizeof(n)), ul_imm(sizeof(n))), 0);
		while ((r = ul_sendmsg(from, &(struct ul_msghdr){ .name = &n, .namelen = sizeof(n), .iov = &(struct ul_iovec){ "x", 1 }, .iovlen = 1 }, 0)) > 0)
			;
	} else if (!strcmp(mode, "epoll")) {
		struct ul_epoll_event e;
		int ep = ul_call(NR_epoll_create1, ul_imm(0));
		want("add", ep_ctl(ep, ADD, s[0], EPIN, 0), 0);
		r = ep_wait(ep, &e, 1, -1);
	} else if (!strcmp(mode, "timerfd")) {
		uint64_t n;
		int fd = ul_call(NR_timerfd_create, ul_imm(1), ul_imm(0));
		r = read(fd, &n, 8) < 0 && errno == EINTR ? -L_EINTR : 0;
	} else if (!strcmp(mode, "flock")) {
		r = flock_(b, EX);
	} else if (!strcmp(mode, "ofd")) {
		r = lk(b, OFD_SETLKW, 0, 0, 1);
	}
	want("the blocked call", r, -L_EINTR);
	want("the signal", ul_sigtake(UL_SIG_ALL), 1 << (L_SIGUSR1 - 1));
	return done(mode);
}

int main(int argc, char **argv)
{
	const char *mode = argc > 1 ? argv[1] : "";

	if (!strcmp(mode, "msg"))
		return do_msg();
	if (!strcmp(mode, "sigfd"))
		return do_sigfd();
	if (!strcmp(mode, "pass"))
		return do_pass(argv[0]);
	if (!strcmp(mode, "take"))
		return do_take();
	if (!strcmp(mode, "epoll-calls"))
		return do_epoll();
	if (!strcmp(mode, "timer"))
		return do_timer();
	if (!strcmp(mode, "locks"))
		return do_locks(argv[0]);
	if (!strcmp(mode, "hold"))
		return do_hold(argv[2]);
	if (!strcmp(mode, "ids"))
		return do_ids(!strcmp(argv[2], "root"));
	return do_blocked(mode);
}
