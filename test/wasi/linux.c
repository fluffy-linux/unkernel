// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The Linux module (unkernel-linux.h) from a WASI program, with children and
// signals of the process module (posix-proc.h): one check per mode
// (argv[1]), run and judged by test/wasi-binfmt.ts. linux-alone.c imports the
// Linux module alone.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include "posix-proc.h"
#include "unkernel-linux.h"

// arm64 system call numbers.
enum {
	NR_dup3 = 24, NR_fcntl = 25, NR_ioctl = 29, NR_chdir = 49, NR_openat = 56, NR_close = 57, NR_pipe2 = 59, NR_ppoll = 73, NR_newfstatat = 79, NR_fstat = 80,
	NR_exit_group = 94, NR_ptrace = 117, NR_kill = 129, NR_rt_sigaction = 134, NR_uname = 160, NR_getcwd = 17, NR_getpid = 172, NR_getppid = 173,
	NR_getuid = 174, NR_getgid = 176, NR_socket = 198, NR_bind = 200, NR_listen = 201, NR_connect = 203, NR_getsockname = 204, NR_sendto = 206,
	NR_recvfrom = 207, NR_setsockopt = 208, NR_getsockopt = 209, NR_brk = 214, NR_munmap = 215, NR_clone = 220, NR_execve = 221,
	NR_mmap = 222, NR_mprotect = 226, NR_accept4 = 242, NR_wait4 = 260, NR_prctl = 167, NR_seccomp = 277,
};
// arm64 Linux errnos and signals (wasi-libc's differ).
enum { L_EBADF = 9, L_ECHILD = 10, L_EAGAIN = 11, L_EINTR = 4, L_E2BIG = 7, L_EFAULT = 14, L_EINVAL = 22, L_ENOSYS = 38, L_ENOPROTOOPT = 92, L_EOPNOTSUPP = 95, L_ECONNREFUSED = 111 };
enum { L_SIGUSR1 = 10 };
#define L_O_CLOEXEC 02000000
#define L_AT_FDCWD -100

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

static int64_t sys_close(int fd) { return ul_call(NR_close, ul_imm(fd)); }
static int64_t wait_for(int pid, int *status, int options)
{
	*status = -1;
	return ul_call(NR_wait4, ul_imm(pid), ul_out(status, 4), ul_imm(options), ul_imm(0));
}
static void pipe_of(int p[2]) { want("pipe2", ul_call(NR_pipe2, ul_out(p, 8), ul_imm(L_O_CLOEXEC)), 0); }

/* Run argv ($PATH), and print what it writes; its wait status. */
static int run(const char *const *argv)
{
	int p[2], status;
	char buf[4096];
	ssize_t n;

	pipe_of(p);
	struct pp_action a = { .op = PP_DUP2, .fd = 1, .arg = (uint32_t)p[1] };
	int32_t pid = -1;
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = argv[0], .argv = argv, .actions = &a, .n_actions = 1, .flags = PP_SPAWN_SEARCH }, &pid), 0);
	sys_close(p[1]);
	// The pipe is a WASI descriptor too: libc's read() is fd_read.
	while ((n = read(p[0], buf, sizeof(buf))) > 0)
		fwrite(buf, 1, n, stdout);
	want("close by WASI", close(p[0]), 0);
	want("wait4", wait_for(pid, &status, 0), pid);
	return status;
}

static struct pp_start_info info;
static void take_usr1(void)
{
	uint64_t got = 0;

	want("sigtake", pp_sigtake(PP_SIG_ALL, &got), 0);
	want("the signal", got, PP_SIGBIT(L_SIGUSR1));
}

/* Both modules speak of one process, one set of descriptors and one state of signals. */
static int do_both(void)
{
	char cwd[4096] = "", cwd0[4096];
	uint32_t n = 0;
	int32_t p[2], fd;
	int64_t len = ul_call(NR_getcwd, ul_out(cwd, sizeof(cwd)), ul_imm(sizeof(cwd)));

	want("start_cwd", pp_start_cwd(cwd0, sizeof(cwd0), &n), 0);
	want("getcwd's length", len, n);
	want("cwd", strcmp(cwd, cwd0), 0);
	want("pid", info.pid, ul_syscall(NR_getpid, 0, 0));
	want("ppid", info.ppid, ul_syscall(NR_getppid, 0, 0));
	want("uid", info.uid, ul_syscall(NR_getuid, 0, 0));
	want("gid", info.gid, ul_syscall(NR_getgid, 0, 0));
	want("pipe", pp_pipe(p, 0), 0);
	want("sendto a pipe", ul_call(NR_sendto, ul_imm(p[1]), ul_in("x", 1), ul_imm(1), ul_imm(0), ul_imm(0), ul_imm(0)), -88 /* ENOTSOCK */);
	want("close-on-exec", ul_call(NR_fcntl, ul_imm(p[0]), ul_imm(1 /* F_GETFD */), ul_imm(0)), 1);
	want("dup", pp_dup(p[0], 0, &fd), 0);
	want("a copy, too", ul_call(NR_fcntl, ul_imm(fd), ul_imm(1), ul_imm(0)), 1);
	want("close", sys_close(p[0]), 0);
	want("closed", pp_dup(p[0], 0, &fd), EBADF);
	// What this module opens is a child's, and an exec's, unless it is close-on-exec.
	int kept = ul_call(NR_openat, ul_imm(L_AT_FDCWD), ul_str("/etc/hostname"), ul_imm(0), ul_imm(0)), ours = ul_call(NR_openat, ul_imm(L_AT_FDCWD), ul_str("/etc/hostname"), ul_imm(0x80000 /* O_CLOEXEC */), ul_imm(0));
	char cmd[128];
	snprintf(cmd, sizeof(cmd), "[ -e /proc/$$/fd/%d ] && [ ! -e /proc/$$/fd/%d ] && echo both ok", kept, ours);
	const char *sh[] = { "sh", "-c", cmd, 0 };
	struct pp_spawn sp = { .path = "/bin/sh", .argv = sh };
	struct pp_status st;
	int32_t pid;
	want("open", kept > 3 && ours > 3, 1);
	want("spawn", pp_spawn(&sp, &pid), 0);
	want("the child", pp_wait(pid, 0, &st, sizeof(st), &(uint32_t){ 0 }) || st.value, 0);
	want("catch SIGUSR1", pp_sigaction(L_SIGUSR1, PP_SIG_CATCH), 0);
	want("kill", ul_call(NR_kill, ul_imm(info.pid), ul_imm(L_SIGUSR1)), 0);
	want("a wait", ul_call(NR_ppoll, ul_imm(0), ul_imm(0), ul_imm(0), ul_imm(0), ul_imm(8)), -L_EINTR);
	take_usr1();
	if (fails)
		return done("both");
	fflush(stdout);
	return pp_exec(&sp);
}

struct sockaddr4 {
	uint16_t family, port;
	uint8_t addr[4], zero[8];
};
static struct sockaddr4 local(int port) { return (struct sockaddr4){ 2, (uint16_t)(port >> 8 | port << 8), { 127, 0, 0, 1 }, { 0 } }; }

/* A listener of its own that a guest process connects to; the connection through WASI's calls. */
static int do_serve(const char *ready, int port)
{
	int one = 1, s = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0)), c;
	struct sockaddr4 a = local(port), peer = { 0 };
	uint32_t alen = sizeof(peer);
	char buf[64];

	want("SO_REUSEADDR", ul_call(NR_setsockopt, ul_imm(s), ul_imm(1), ul_imm(2), ul_in(&one, 4), ul_imm(4)), 0);
	want("bind", ul_call(NR_bind, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("listen", ul_call(NR_listen, ul_imm(s), ul_imm(8)), 0);
	close(open(ready, O_CREAT | O_WRONLY, 0666));
	struct pollfd p = { .fd = s, .events = POLLIN };
	want("poll_oneoff on the listener", poll(&p, 1, 10000), 1);
	c = ul_call(NR_accept4, ul_imm(s), ul_out(&peer, sizeof(peer)), ul_inout(&alen, 4), ul_imm(0));
	want("the peer's address", alen == 16 && !memcmp(peer.addr, a.addr, 4), 1);
	ssize_t n = read(c, buf, sizeof(buf));
	printf("got %.*s\n", (int)n, buf);
	want("write", write(c, "from wasm: ", 11), 11);
	want("sendto", ul_call(NR_sendto, ul_imm(c), ul_in(buf, n), ul_imm(n), ul_imm(0), ul_imm(0), ul_imm(0)), n);
	close(c);
	close(s);
	return done("serve");
}

/* The other way round, and the calls that block: timeouts, a refusal, a nonblocking socket. */
static int do_client(int port)
{
	struct sockaddr4 a = local(port);
	int s = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0));
	char buf[64];
	int64_t tv[2] = { 0, 100000 }; // 100 ms
	struct timespec t0, t1;

	want("connect", ul_call(NR_connect, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("SO_RCVTIMEO", ul_call(NR_setsockopt, ul_imm(s), ul_imm(1), ul_imm(20), ul_in(tv, 16), ul_imm(16)), 0);
	int64_t n = ul_call(NR_recvfrom, ul_imm(s), ul_out(buf, sizeof(buf)), ul_imm(sizeof(buf)), ul_imm(0), ul_imm(0), ul_imm(0));
	printf("got %.*s\n", n > 0 ? (int)n : 0, buf);
	clock_gettime(CLOCK_MONOTONIC, &t0);
	n = ul_call(NR_recvfrom, ul_imm(s), ul_out(buf, sizeof(buf)), ul_imm(sizeof(buf)), ul_imm(0), ul_imm(0), ul_imm(0));
	clock_gettime(CLOCK_MONOTONIC, &t1);
	int64_t ms = (t1.tv_sec - t0.tv_sec) * 1000 + (t1.tv_nsec - t0.tv_nsec) / 1000000;
	want("a receive that times out", n, -L_EAGAIN);
	want("after its time", ms >= 95 && ms < 1000, 1);
	int err = -1;
	uint32_t el = 4;
	want("SO_ERROR", ul_call(NR_getsockopt, ul_imm(s), ul_imm(1), ul_imm(4), ul_out(&err, 4), ul_inout(&el, 4)), 0);
	want("... is", err, 0);
	close(s);
	a = local(1); // nobody listens there
	s = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0));
	want("a refused connect", ul_call(NR_connect, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_ECONNREFUSED);
	close(s);
	return done("client");
}

static int do_fstat(void)
{
	uint8_t st[128];
	uint32_t mode;

	want("fstat", ul_call(NR_fstat, ul_imm(0), ul_out(st, 128)), 0);
	memcpy(&mode, st + 16, 4);
	printf("stdin: %s\n", (mode & 0170000) == 0010000 ? "fifo" : (mode & 0170000) == 0100000 ? "file" : (mode & 0170000) == 0020000 ? "chr" : "other");
	return fails;
}

/* chdir() moves AT_FDCWD and what a child starts in, not WASI's paths. */
static int do_cwd(void)
{
	char cwd[256] = "", line[64];

	want("chdir", ul_call(NR_chdir, ul_str("/tmp/w/half")), 0);
	want("getcwd", ul_call(NR_getcwd, ul_out(cwd, sizeof(cwd)), ul_imm(sizeof(cwd))), 12);
	want("the new cwd", strcmp(cwd, "/tmp/w/half"), 0);
	int fd = ul_call(NR_openat, ul_imm(L_AT_FDCWD), ul_str("etc/other"), ul_imm(L_O_CLOEXEC), ul_imm(0));
	want("a file relative to it", fd > 3, 1);
	close(fd);
	FILE *f = fopen("etc/hostname", "r");
	printf("etc/hostname: %s", f && fgets(line, sizeof(line), f) ? line : "none\n");
	const char *pwd[] = { "pwd", 0 };
	want("a child's cwd", run(pwd), 0);
	return done("cwd");
}

/* Its own SIGUSR1, a while from now, from a child that wait_for(-1) reaps. */
static void signal_soon(void)
{
	const char *sh[] = { "sh", "-c", "sleep 0.4; kill -USR1 $PPID", 0 };
	int32_t pid;

	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "/bin/sh", .argv = sh }, &pid), 0);
}

static int64_t now_ms(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000ll + t.tv_nsec / 1000000;
}

/* connect() again on the same socket: after a refusal, and after a signal, when it goes on waiting. */
static int do_reconnect(void)
{
	int one = 1, s = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0)), l, first;
	struct sockaddr4 a = local(1); // nobody listens there
	uint32_t alen = sizeof(a);
	int status;

	for (int i = 0; i < 3; i++)
		want("a refused connect, on the same socket", ul_call(NR_connect, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_ECONNREFUSED);
	// A listener whose queue one connection fills: the next one waits.
	a = local(0);
	l = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0));
	want("bind", ul_call(NR_bind, ul_imm(l), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("listen", ul_call(NR_listen, ul_imm(l), ul_imm(0)), 0);
	want("getsockname", ul_call(NR_getsockname, ul_imm(l), ul_out(&a, sizeof(a)), ul_inout(&alen, 4)), 0);
	first = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0));
	want("the first connect", ul_call(NR_connect, ul_imm(first), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("catch SIGUSR1", pp_sigaction(L_SIGUSR1, PP_SIG_CATCH), 0);
	signal_soon();
	want("a connect that a signal ends", ul_call(NR_connect, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_EINTR);
	take_usr1();
	want("accept", ul_call(NR_accept4, ul_imm(l), ul_imm(0), ul_imm(0), ul_imm(0)) > 0, 1);
	want("connect again", ul_call(NR_connect, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("write", write(s, &one, 4), 4);
	want("wait4", wait_for(-1, &status, 0) > 0, 1);
	return done("reconnect");
}

struct sockaddr_unix {
	uint16_t family;
	char path[14];
};

/* Unix sockets whose receiver's queue is full, which poll() does not tell the sender: its timeout, a signal, room again. */
static int do_unixfull(void)
{
	struct sockaddr_unix a = { 1, "\0kw-dgram" }, b = { 1, "\0kw-stream" };
	int r = ul_call(NR_socket, ul_imm(1), ul_imm(2), ul_imm(0)), s = ul_call(NR_socket, ul_imm(1), ul_imm(2), ul_imm(0)), l, c, status;
	int64_t tv[2] = { 0, 200000 }, none[2] = { 0, 0 }, n, t;

	want("bind", ul_call(NR_bind, ul_imm(r), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	while ((n = ul_call(NR_sendto, ul_imm(s), ul_in("x", 1), ul_imm(1), ul_imm(0x40 /* MSG_DONTWAIT */), ul_in(&a, sizeof(a)), ul_imm(sizeof(a)))) == 1)
		;
	want("a full queue", n, -L_EAGAIN);
	want("SO_SNDTIMEO", ul_call(NR_setsockopt, ul_imm(s), ul_imm(1), ul_imm(21), ul_in(tv, 16), ul_imm(16)), 0);
	t = now_ms();
	want("a send that times out", ul_call(NR_sendto, ul_imm(s), ul_in("x", 1), ul_imm(1), ul_imm(0), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_EAGAIN);
	t = now_ms() - t;
	want("after its time", t >= 195 && t < 1500, 1);
	want("no SO_SNDTIMEO", ul_call(NR_setsockopt, ul_imm(s), ul_imm(1), ul_imm(21), ul_in(none, 16), ul_imm(16)), 0);
	want("catch SIGUSR1", pp_sigaction(L_SIGUSR1, PP_SIG_CATCH), 0);
	signal_soon();
	want("a send that a signal ends", ul_call(NR_sendto, ul_imm(s), ul_in("x", 1), ul_imm(1), ul_imm(0), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_EINTR);
	take_usr1();
	want("wait4", wait_for(-1, &status, 0) > 0, 1);
	const char *sh[] = { "sh", "-c", "sleep 0.3; dd bs=64 count=1 of=/dev/null 2>/dev/null", 0 };
	struct pp_action in = { .op = PP_DUP2, .fd = 0, .arg = (uint32_t)r };
	int32_t pid;
	want("a reader", pp_spawn(&(struct pp_spawn){ .path = "/bin/sh", .argv = sh, .actions = &in, .n_actions = 1 }, &pid), 0);
	want("a send once there is room", ul_call(NR_sendto, ul_imm(s), ul_in("x", 1), ul_imm(1), ul_imm(0), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 1);
	want("wait4", wait_for(-1, &status, 0) > 0, 1);

	l = ul_call(NR_socket, ul_imm(1), ul_imm(1), ul_imm(0));
	want("bind", ul_call(NR_bind, ul_imm(l), ul_in(&b, sizeof(b)), ul_imm(sizeof(b))), 0);
	want("listen", ul_call(NR_listen, ul_imm(l), ul_imm(0)), 0);
	c = ul_call(NR_socket, ul_imm(1), ul_imm(1), ul_imm(0));
	want("connect", ul_call(NR_connect, ul_imm(c), ul_in(&b, sizeof(b)), ul_imm(sizeof(b))), 0);
	c = ul_call(NR_socket, ul_imm(1), ul_imm(1), ul_imm(0));
	want("SO_SNDTIMEO", ul_call(NR_setsockopt, ul_imm(c), ul_imm(1), ul_imm(21), ul_in(tv, 16), ul_imm(16)), 0);
	t = now_ms();
	want("a connect that times out", ul_call(NR_connect, ul_imm(c), ul_in(&b, sizeof(b)), ul_imm(sizeof(b))), -L_EAGAIN);
	t = now_ms() - t;
	want("after its time", t >= 195 && t < 1500, 1);
	return done("unixfull");
}

/* KWWASI_TCPLISTEN's listener (4) is this program's alone, as what it opens itself. */
static int do_tcplisten(void)
{
	const char *sh[] = { "sh", "-c", "[ ! -e /proc/self/fd/4 ]", 0 };
	uint32_t on = 0, len = 4;

	want("SO_ACCEPTCONN", ul_call(NR_getsockopt, ul_imm(4), ul_imm(1), ul_imm(30), ul_out(&on, 4), ul_inout(&len, 4)), 0);
	want("a listener", on, 1);
	want("a child without it", run(sh), 0);
	return done("tcplisten");
}

/* Calls on a blocking socket that Linux answers at once. */
static int do_atonce(void)
{
	int s = ul_call(NR_socket, ul_imm(2), ul_imm(2), ul_imm(0)), t = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0));
	char buf[64];

	want("accept on a UDP socket", ul_call(NR_accept4, ul_imm(s), ul_imm(0), ul_imm(0), ul_imm(0)), -L_EOPNOTSUPP);
	want("accept without listen", ul_call(NR_accept4, ul_imm(t), ul_imm(0), ul_imm(0), ul_imm(0)), -L_EINVAL);
	want("MSG_ERRQUEUE", ul_call(NR_recvfrom, ul_imm(s), ul_out(buf, sizeof(buf)), ul_imm(sizeof(buf)), ul_imm(0x2000), ul_imm(0), ul_imm(0)), -L_EAGAIN);
	return done("atonce");
}

/*
 * Options refused as they would reach other memory of kwwasi's: getsockopt()s
 * whose output is not sized by their optlen, zero-copy sends. And no more
 * bytes come back than were written. stdin is a socket with a filter of 64
 * instructions (sockclient's `filter`).
 */
static int do_sockopts(void)
{
	int s = ul_call(NR_socket, ul_imm(2), ul_imm(2), ul_imm(0));
	uint8_t buf[64], src[12] = { 232, 1, 1, 1, 127, 0, 0, 1, 10, 0, 0, 0 };
	uint32_t len = sizeof(buf), msf[4] = { 0, 0, 1, 10 };

	want("SO_GET_FILTER", ul_call(NR_getsockopt, ul_imm(0), ul_imm(1), ul_imm(26), ul_out(buf, sizeof(buf)), ul_inout(&len, 4)), -L_ENOPROTOOPT);
	for (int i = 1; i <= 10; i++) {
		src[11] = i;
		want("IP_ADD_SOURCE_MEMBERSHIP", ul_call(NR_setsockopt, ul_imm(s), ul_imm(0), ul_imm(39), ul_in(src, 12), ul_imm(12)), 0);
	}
	memcpy(msf, src, 8);
	len = sizeof(msf);
	want("IP_MSFILTER", ul_call(NR_getsockopt, ul_imm(s), ul_imm(0), ul_imm(41), ul_inout(msf, sizeof(msf)), ul_inout(&len, 4)), -L_ENOPROTOOPT);
	want("its length", len, sizeof(msf));
	// The kernel would send from kwwasi's buffer, which the next request overwrites.
	int one = 1;
	want("SO_ZEROCOPY", ul_call(NR_setsockopt, ul_imm(s), ul_imm(1), ul_imm(60), ul_in(&one, 4), ul_imm(4)), -L_ENOPROTOOPT);
	// MSG_TRUNC's result is the datagram's length, more than was asked for: the buffer's rest is as it was.
	struct sockaddr4 a = local(0);
	uint32_t alen = sizeof(a);
	char text[64];
	want("bind", ul_call(NR_bind, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("getsockname", ul_call(NR_getsockname, ul_imm(s), ul_out(&a, sizeof(a)), ul_inout(&alen, 4)), 0);
	want("sendto", ul_call(NR_sendto, ul_imm(s), ul_in("0123456789abcdef", 16), ul_imm(16), ul_imm(0), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 16);
	memset(text, '.', sizeof(text));
	want("MSG_TRUNC", ul_call(NR_recvfrom, ul_imm(s), ul_out(text, sizeof(text)), ul_imm(4), ul_imm(0x20), ul_imm(0), ul_imm(0)), 16);
	want("what it wrote", memcmp(text, "0123............", 16), 0);
	// On TCP the bytes are dropped: nothing is written.
	int l = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0)), c = ul_call(NR_socket, ul_imm(2), ul_imm(1), ul_imm(0));
	a = local(0);
	want("bind", ul_call(NR_bind, ul_imm(l), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	want("listen", ul_call(NR_listen, ul_imm(l), ul_imm(1)), 0);
	want("getsockname", ul_call(NR_getsockname, ul_imm(l), ul_out(&a, sizeof(a)), ul_inout(&alen, 4)), 0);
	want("connect", ul_call(NR_connect, ul_imm(c), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), 0);
	s = ul_call(NR_accept4, ul_imm(l), ul_imm(0), ul_imm(0), ul_imm(0));
	want("write", write(c, "0123456789abcdef", 16), 16);
	memset(text, '.', sizeof(text));
	want("MSG_TRUNC on TCP", ul_call(NR_recvfrom, ul_imm(s), ul_out(text, sizeof(text)), ul_imm(10), ul_imm(0x20), ul_imm(0), ul_imm(0)), 10);
	want("nothing written", memcmp(text, "................", 16), 0);
	want("and dropped", read(s, text, sizeof(text)) == 6 && !memcmp(text, "abcdef", 6), 1);
	return done("sockopts");
}

/* What is not done, and arguments that do not fit: each an error, and the program goes on. */
static int do_refused(void)
{
	static char big[(1 << 20) + 1];
	struct ul_arg six[7] = { 0 };
	const int no[] = { NR_execve, NR_clone, NR_exit_group, NR_mmap, NR_munmap, NR_mprotect, NR_brk, NR_rt_sigaction, NR_ptrace, NR_prctl, NR_seccomp,
		269 /* sendmmsg */, 435 /* clone3 */, 436 /* close_range */, 9999 };
	uint8_t st[128];
	int p[2];
	uint32_t alen = 1000;

	for (unsigned i = 0; i < sizeof(no) / sizeof(*no); i++)
		want("a call that is not done", ul_syscall(no[i], 6, six) == -L_ENOSYS && !ul_has_syscall(no[i], 0), 1);
	want("an ioctl that is not done", ul_call(NR_ioctl, ul_imm(0), ul_imm(0x5412 /* TIOCSTI */), ul_in("x", 1)), -L_ENOSYS);
	want("nor said to be", ul_has_syscall(NR_ioctl, 0x5412), 0);
	want("nor an fcntl", ul_has_syscall(NR_fcntl, 8 /* F_SETOWN */), 0);
	want("an ioctl and an fcntl that are", ul_has_syscall(NR_ioctl, 0x5413 /* TIOCGWINSZ */) + ul_has_syscall(NR_fcntl, 3 /* F_GETFL */), 2);
	want("a call that is done, whatever the command", ul_has_syscall(NR_getpid, 0) + ul_has_syscall(NR_getpid, 9999), 2);
	want("sendmsg and recvmsg are not of ul_syscall()", ul_has_syscall(211, 0) + ul_has_syscall(212, 0), 0);
	want("seven arguments", ul_syscall(NR_getpid, 7, six), -L_EINVAL);
	want("one too many", ul_syscall(NR_getpid, 1, six), -L_EINVAL);
	want("an address as a number", ul_call(NR_fstat, ul_imm(0), ul_imm(0x10000)), -L_EFAULT);
	want("a buffer for a number", ul_call(NR_close, ul_in(p, 4)), -L_EINVAL);
	want("a struct too short", ul_call(NR_fstat, ul_imm(0), ul_out(st, 127)), -L_EFAULT);
	want("an input for an output", ul_call(NR_fstat, ul_imm(0), ul_in(st, 128)), -L_EINVAL);
	want("a count beyond the buffer", ul_call(NR_getcwd, ul_out(big, 16), ul_imm(4096)), -L_EFAULT);
	want("a count of -1", ul_call(NR_recvfrom, ul_imm(0), ul_out(big, 16), ul_imm(-1), ul_imm(0), ul_imm(0), ul_imm(0)), -L_EFAULT);
	want("a socklen_t beyond the buffer", ul_call(NR_getsockname, ul_imm(0), ul_out(big, 16), ul_inout(&alen, 4)), -L_EFAULT);
	want("a path without its NUL", ul_call(NR_chdir, ul_in("/tmp", 4)), -L_EFAULT);
	want("a buffer outside the memory", ul_call(NR_uname, ul_out(0xfffffff0u, 390)), -L_EFAULT);
	// NULL, with a size or without, is NULL to the call, not address 0 of the memory.
	static char *volatile null;
	uint8_t low[256];
	int status = -1;
	memcpy(low, null, sizeof(low));
	want("a NULL struct", ul_call(NR_fstat, ul_imm(0), ul_out(null, 128)), -L_EFAULT);
	want("a NULL buffer to read into", ul_call(NR_getcwd, ul_out(null, 64), ul_imm(64)), -L_EFAULT);
	want("a NULL path", ul_call(NR_chdir, ul_in(null, 1)), -L_EFAULT);
	want("NULL for a number", ul_call(NR_close, ul_in(null, 4)), -L_EINVAL);
	const char *t[] = { "true", 0 };
	int32_t child = -1;
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "/bin/true", .argv = t }, &child), 0);
	want("wait4 with a NULL rusage", ul_call(NR_wait4, ul_imm(child), ul_out(&status, 4), ul_imm(0), ul_out(null, 144)), child);
	want("its status", status, 0);
	want("nothing written at 0", memcmp(low, null, sizeof(low)), 0);
	want("an oversized buffer", ul_call(NR_getcwd, ul_out(big, sizeof(big)), ul_imm(sizeof(big))), -L_E2BIG);
	want("the largest one", ul_call(NR_getcwd, ul_out(big, 1 << 20), ul_imm(1 << 20)) > 0, 1);
	// kwwasi's own descriptors (from 512 on) cannot be closed, replaced or handed to a child, by these calls or WASI's.
	pipe_of(p);
	int kept = 0;
	for (int fd = 512; fd < 640; fd++) {
		want("close an fd of kwwasi's", sys_close(fd), -L_EBADF);
		if (ul_call(NR_dup3, ul_imm(p[0]), ul_imm(fd), ul_imm(L_O_CLOEXEC)) == -L_EBADF)
			kept++;
		else
			sys_close(fd);
		if (close(fd) == 0)
			want("WASI's close", fd, -1);
		uint8_t raw[8] = { fd, fd >> 8, 0, 0, 1 | 4 /* POLLIN, POLLOUT */ };
		want("ppoll", ul_call(NR_ppoll, ul_inout(raw, 8), ul_imm(1), ul_imm(0), ul_imm(0), ul_imm(8)), 1);
		want("its fd, POLLNVAL", raw[0] == (fd & 255) && raw[1] == fd >> 8 && raw[6] == 0x20, 1);
	}
	want("kwwasi's descriptors", kept >= 3, 1);
	want("still served", ul_syscall(NR_getpid, 0, 0), info.pid);
	return done("refused");
}

int main(int argc, char **argv)
{
	const char *mode = argc > 1 ? argv[1] : "";

	uint32_t known;

	want("start_info", pp_start_info(&info, sizeof(info), &known), 0);
	if (!strcmp(mode, "both"))
		return do_both();
	if (!strcmp(mode, "serve"))
		return do_serve(argv[2], atoi(argv[3]));
	if (!strcmp(mode, "client"))
		return do_client(atoi(argv[2]));
	if (!strcmp(mode, "fstat"))
		return do_fstat();
	if (!strcmp(mode, "cwd"))
		return do_cwd();
	if (!strcmp(mode, "refused"))
		return do_refused();
	if (!strcmp(mode, "reconnect"))
		return do_reconnect();
	if (!strcmp(mode, "unixfull"))
		return do_unixfull();
	if (!strcmp(mode, "tcplisten"))
		return do_tcplisten();
	if (!strcmp(mode, "atonce"))
		return do_atonce();
	if (!strcmp(mode, "sockopts"))
		return do_sockopts();
	if (!strcmp(mode, "cred")) {
		// As another user: the guest's kernel refuses what it refuses any process of that user.
		want("root's file", ul_call(NR_openat, ul_imm(L_AT_FDCWD), ul_str("/etc/shadow"), ul_imm(0), ul_imm(0)), -13 /* EACCES */);
		want("root's process", ul_call(NR_kill, ul_imm(1), ul_imm(0)), -1 /* EPERM */);
		want("a raw socket", ul_call(NR_socket, ul_imm(2), ul_imm(3), ul_imm(1)), -1);
		return done("cred");
	}
	if (!strcmp(mode, "bench")) {
		int n = atoi(argv[2]);
		struct timespec t0, t1;
		for (int k = 0; k < 2; k++) {
			clock_gettime(CLOCK_MONOTONIC, &t0);
			for (int i = 0; i < n; i++)
				if (k)
					lseek(0, 0, SEEK_CUR);
				else
					ul_syscall(NR_getpid, 0, 0);
			clock_gettime(CLOCK_MONOTONIC, &t1);
			printf("%s %lld ns\n", k ? "fd_seek" : "getpid", ((t1.tv_sec - t0.tv_sec) * 1000000000ll + t1.tv_nsec - t0.tv_nsec) / n);
		}
		return 0;
	}
	return 2;
}
