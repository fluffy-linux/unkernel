// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The Linux module (unkernel-linux.h) from a WASI program: one check per
// mode (argv[1]), run and judged by test/wasi-binfmt.ts.
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <wasi/api.h>
#include "unkernel-linux.h"

// arm64 system call numbers.
enum {
	NR_dup3 = 24, NR_ioctl = 29, NR_chdir = 49, NR_openat = 56, NR_close = 57, NR_pipe2 = 59, NR_ppoll = 73, NR_newfstatat = 79, NR_fstat = 80,
	NR_exit_group = 94, NR_ptrace = 117, NR_kill = 129, NR_rt_sigaction = 134, NR_uname = 160, NR_getcwd = 17, NR_getpid = 172, NR_getppid = 173,
	NR_getuid = 174, NR_getgid = 176, NR_socket = 198, NR_bind = 200, NR_listen = 201, NR_connect = 203, NR_getsockname = 204, NR_sendto = 206,
	NR_recvfrom = 207, NR_setsockopt = 208, NR_getsockopt = 209, NR_brk = 214, NR_munmap = 215, NR_clone = 220, NR_execve = 221,
	NR_mmap = 222, NR_mprotect = 226, NR_accept4 = 242, NR_wait4 = 260, NR_prctl = 167, NR_seccomp = 277,
};
// arm64 Linux errnos and signals (wasi-libc's differ).
enum { L_EBADF = 9, L_ECHILD = 10, L_EAGAIN = 11, L_EINTR = 4, L_ENOENT = 2, L_E2BIG = 7, L_EFAULT = 14, L_EINVAL = 22, L_ENOSYS = 38, L_ENOPROTOOPT = 92, L_EOPNOTSUPP = 95, L_ECONNREFUSED = 111 };
enum { L_SIGINT = 2, L_SIGKILL = 9, L_SIGUSR1 = 10, L_SIGSEGV = 11, L_SIGPIPE = 13, L_SIGCHLD = 17 };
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

/* Run argv ($PATH) with `in` (or -1) as its stdin, and print what it writes; its wait status. */
static int run(const char *const *argv, struct ul_spawn sp, int in)
{
	int p[2], status;
	char buf[4096];
	ssize_t n;
	struct ul_action a[2] = { { .op = UL_DUP2, .fd = 1, .arg = 0 }, { .op = UL_DUP2, .fd = 0, .arg = (uint32_t)in } };

	pipe_of(p);
	a[0].arg = p[1];
	sp.path = argv[0];
	sp.argv = argv;
	sp.flags |= UL_SPAWN_PATH;
	if (!sp.actions) {
		sp.actions = a;
		sp.n_actions = in < 0 ? 1 : 2;
	}
	int pid = ul_spawn(&sp);
	sys_close(p[1]);
	if (pid < 0) {
		sys_close(p[0]);
		return pid;
	}
	// The pipe is a WASI descriptor too: libc's read() is fd_read.
	while ((n = read(p[0], buf, sizeof(buf))) > 0)
		fwrite(buf, 1, n, stdout);
	want("close by WASI", close(p[0]), 0);
	want("wait4", wait_for(pid, &status, 0), pid);
	return status;
}

static struct ul_start_info info;
static char cwd0[4096]; // the cwd at the start

static int do_info(void)
{
	char cwd[4096] = "";
	int64_t n = ul_call(NR_getcwd, ul_out(cwd, sizeof(cwd)), ul_imm(sizeof(cwd)));

	want("getcwd's length", n, strlen(cwd) + 1);
	want("cwd", strcmp(cwd, cwd0), 0);
	want("pid", info.pid, ul_syscall(NR_getpid, 0, 0));
	want("ppid", info.ppid, ul_syscall(NR_getppid, 0, 0));
	want("uid", info.uid, ul_syscall(NR_getuid, 0, 0));
	want("gid", info.gid, ul_syscall(NR_getgid, 0, 0));
	printf("%u %u %u %u %s\n", info.pid, info.ppid, info.uid, info.gid, cwd0);
	return fails;
}

static int do_spawn(void)
{
	const char *uname[] = { "uname", "-m", 0 };
	want("uname -m", run(uname, (struct ul_spawn){ 0 }, -1), 0);
	const char *env[] = { "KW_A=1", "KW_B=two words", 0 }, *sh[] = { "sh", "-c", "echo $KW_A,$KW_B,$HOME; pwd; exit 3", 0 };
	want("env, cwd, exit status", run(sh, (struct ul_spawn){ .envp = env, .cwd = "/usr/lib" }, -1), 3 << 8);
	// It inherits this program's environment, and none of its descriptors: not a file it opened, nor its "/" (3).
	int f = open("/etc/hostname", O_RDONLY);
	const char *fds[] = { "sh", "-c", "echo $KW_INHERITED; cd /proc/self/fd && echo *", 0 };
	want("a file is open", f > 3, 1);
	want("descriptors", run(fds, (struct ul_spawn){ 0 }, -1), 0);
	// stdin from a pipe this program writes.
	int in[2];
	pipe_of(in);
	want("write", write(in[1], "through cat\n", 12), 12);
	sys_close(in[1]);
	const char *cat[] = { "cat", 0 };
	want("cat", run(cat, (struct ul_spawn){ 0 }, in[0]), 0);
	sys_close(in[0]);
	// Actions in order, relative to the child's cwd: open, dup2 onto itself (which clears close-on-exec), close.
	struct ul_action acts[] = { { UL_OPEN, 5, 01 | 0100 | 01000, 0600, "spawn.out" }, { UL_DUP2, 1, 5, 0, 0 }, { UL_DUP2, (uint32_t)f, (uint32_t)f, 0, 0 }, { UL_CLOSE, 5, 0, 0, 0 } };
	char cmd[128];
	snprintf(cmd, sizeof(cmd), "[ -e /proc/self/fd/%d ] && [ ! -e /proc/self/fd/5 ] && echo to a file", f);
	const char *sh2[] = { "sh", "-c", cmd, 0 };
	want("open, dup2, close", run(sh2, (struct ul_spawn){ .actions = acts, .n_actions = 4, .cwd = "/tmp/w" }, -1), 0);
	const char *show[] = { "cat", "/tmp/w/spawn.out", 0 };
	want("its file", run(show, (struct ul_spawn){ 0 }, -1), 0);
	// A session of its own: its pid is its sid (stat's field 6).
	const char *sid[] = { "sh", "-c", "set -- $(cat /proc/$$/stat); [ $1 = $6 ] && echo own session", 0 };
	want("setsid", run(sid, (struct ul_spawn){ .flags = UL_SPAWN_SETSID }, -1), 0);
	// This module again, in the guest: a WASI child.
	const char *self[] = { "/root/work/hello.wasm", "child", 0 };
	want("a WASI child", run(self, (struct ul_spawn){ 0 }, -1) >> 8, 42);
	const char *none[] = { "no-such-program", 0 };
	want("no such program", run(none, (struct ul_spawn){ 0 }, -1), -L_ENOENT);
	want("no such cwd", run(uname, (struct ul_spawn){ .cwd = "/nope" }, -1), -L_ENOENT);
	int status;
	want("and left no child", wait_for(-1, &status, 0), -L_ECHILD);
	struct ul_spawn bad = { .path = (const char *)0x7ffffff0, .argv = uname };
	want("a path outside the memory", ul_spawn(&bad), -L_EFAULT);
	close(f);
	return done("spawn");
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

/* The preopen is "/" itself; a cwd is the program's to apply (wasi-libc's chdir()), or openat's AT_FDCWD. */
static int do_cwd(void)
{
	char cwd[256] = "", line[64];
	const char *names[] = { "/etc/hostname", "etc/hostname" };

	for (int i = 0; i < 4; i++) {
		if (i == 2)
			want("libc chdir", chdir(cwd0), 0);
		FILE *f = fopen(names[i & 1], "r");
		printf("%s: %s", names[i & 1], f && fgets(line, sizeof(line), f) ? line : "none\n");
		if (f)
			fclose(f);
	}
	want("chdir", ul_call(NR_chdir, ul_str("/tmp/w/half")), 0);
	want("getcwd", ul_call(NR_getcwd, ul_out(cwd, sizeof(cwd)), ul_imm(sizeof(cwd))), 12);
	want("the new cwd", strcmp(cwd, "/tmp/w/half"), 0);
	int fd = ul_call(NR_openat, ul_imm(L_AT_FDCWD), ul_str("etc/other"), ul_imm(L_O_CLOEXEC), ul_imm(0));
	want("a file relative to it", fd > 3, 1);
	close(fd);
	const char *pwd[] = { "pwd", 0 };
	want("a child's cwd", run(pwd, (struct ul_spawn){ 0 }, -1), 0);
	return done("cwd");
}

static int64_t now_ms(void);
static uint64_t bit(int sig) { return 1ull << (sig - 1); }

static int do_signal(const char *mode)
{
	uint64_t got;
	int status, p[2];
	char c;

	want("SIGKILL cannot be caught", ul_sigaction(L_SIGKILL, UL_SIG_CATCH), -L_EINVAL);
	want("nor SIGSEGV here", ul_sigaction(L_SIGSEGV, UL_SIG_CATCH), -L_EINVAL);
	want("catch SIGUSR1", ul_sigaction(L_SIGUSR1, UL_SIG_CATCH), 0);
	want("none yet", ul_sigtake(UL_SIG_ALL), 0);
	pipe_of(p);
	printf("ready %d\n", info.pid);
	fflush(stdout);
	if (!strcmp(mode, "compute")) {
		// Seen at the poll point while it computes, with no other call.
		volatile uint32_t x = 1;
		do
			for (int i = 0; i < 100000; i++)
				x = x * 1664525 + 1013904223;
		while (!(got = ul_sigtake(UL_SIG_ALL)));
		want("the signal", got, bit(L_SIGUSR1));
	} else {
		int64_t r = 0;
		if (!strcmp(mode, "read"))
			r = read(p[0], &c, 1) < 0 ? -errno : 0, r = r == -EINTR ? -L_EINTR : r;
		else if (!strcmp(mode, "poll"))
			r = ul_call(NR_ppoll, ul_inout((&(struct pollfd){ 0 }), 0), ul_imm(0), ul_imm(0), ul_imm(0), ul_imm(8));
		else if (!strcmp(mode, "sleep")) {
			// poll_oneoff with a clock alone (libc's nanosleep() reports its EINTR as ENOTSUP).
			r = poll(0, 0, 30000) < 0 && errno == EINTR ? -L_EINTR : 0;
		} else if (!strcmp(mode, "wait")) {
			const char *nap[] = { "sleep", "30", 0 };
			struct ul_spawn sp = { .path = "sleep", .argv = nap, .flags = UL_SPAWN_PATH };
			int pid = ul_spawn(&sp);
			r = wait_for(pid, &status, 0);
			want("kill", ul_call(NR_kill, ul_imm(pid), ul_imm(L_SIGKILL)), 0);
			// Not taken yet: a call whose answer is there goes on, one that would wait does not.
			int64_t w;
			while ((w = wait_for(pid, &status, 1)) == 0)
				;
			want("reaped", w == pid && status == L_SIGKILL, 1);
		}
		want("the blocked call", r, -L_EINTR);
		// One call only: those after it wait, as a library's that calls again does, and the signal can still be taken.
		int64_t t = now_ms();
		want("then a call waits", poll(0, 0, 200), 0);
		want("its time", now_ms() - t >= 195, 1);
		// Another signal, not taken either, ends another call.
		want("kill itself", ul_call(NR_kill, ul_imm(info.pid), ul_imm(L_SIGUSR1)), 0);
		want("the next call", read(p[0], &c, 1) < 0 && errno == EINTR, 1);
		want("and only that", poll(0, 0, 50), 0);
		// Those outside the mask stay, and are still found.
		want("another signal", ul_sigtake(~bit(L_SIGUSR1)), 0);
		want("the signal", ul_sigtake(bit(L_SIGUSR1)), bit(L_SIGUSR1));
		// One left by the mask that ended no call yet ends the next.
		want("kill itself", ul_call(NR_kill, ul_imm(info.pid), ul_imm(L_SIGUSR1)), 0);
		want("another signal", ul_sigtake(~bit(L_SIGUSR1)), 0);
		want("the next call", read(p[0], &c, 1) < 0 && errno == EINTR, 1);
		want("the signal", ul_sigtake(UL_SIG_ALL), bit(L_SIGUSR1));
		// Taken before any call would wait: none is ended.
		want("kill itself again", ul_call(NR_kill, ul_imm(info.pid), ul_imm(L_SIGUSR1)), 0);
		while (!ul_sigtake(UL_SIG_ALL))
			;
		want("a call after it is taken", poll(0, 0, 50), 0);
	}
	want("taken once", ul_sigtake(UL_SIG_ALL), 0);
	// Its own signal; then ignored; a child's end; a write to a closed pipe.
	want("kill itself", ul_call(NR_kill, ul_imm(info.pid), ul_imm(L_SIGUSR1)), 0);
	while (!(got = ul_sigtake(UL_SIG_ALL)))
		;
	want("its own signal", got, bit(L_SIGUSR1));
	want("ignore SIGUSR1", ul_sigaction(L_SIGUSR1, UL_SIG_IGN), 0);
	want("kill itself, ignored", ul_call(NR_kill, ul_imm(info.pid), ul_imm(L_SIGUSR1)), 0);
	want("catch SIGCHLD", ul_sigaction(L_SIGCHLD, UL_SIG_CATCH), 0);
	const char *t[] = { "true", 0 };
	struct ul_spawn sp = { .path = "true", .argv = t, .flags = UL_SPAWN_PATH };
	int pid = ul_spawn(&sp);
	while (!(got = ul_sigtake(UL_SIG_ALL)))
		;
	want("SIGCHLD", got, bit(L_SIGCHLD));
	want("its child", wait_for(pid, &status, 0), pid);
	want("ignore SIGPIPE", ul_sigaction(L_SIGPIPE, UL_SIG_IGN), 0);
	sys_close(p[0]);
	want("EPIPE", write(p[1], "x", 1) < 0 && errno == EPIPE, 1);
	return done(mode);
}

/* Its own SIGUSR1, a while from now, from a child that wait_for(-1) reaps. */
static void signal_soon(void)
{
	const char *sh[] = { "sh", "-c", "sleep 0.4; kill -USR1 $PPID", 0 };
	struct ul_spawn sp = { .path = "sh", .argv = sh, .flags = UL_SPAWN_PATH };

	want("spawn", ul_spawn(&sp) > 0, 1);
}

static int64_t now_ms(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000ll + t.tv_nsec / 1000000;
}

/* A child that starts with SIGCHLD blocked (it runs the mode "reap"): its wait4() ends all the same. */
static int do_blocked(void)
{
	const char *self[] = { "/root/work/linux.wasm", "reap", 0 };

	want("wait4 with SIGCHLD blocked", run(self, (struct ul_spawn){ .sigmask = bit(L_SIGCHLD) }, -1), 0);
	return done("blocked");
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
	want("catch SIGUSR1", ul_sigaction(L_SIGUSR1, UL_SIG_CATCH), 0);
	signal_soon();
	want("a connect that a signal ends", ul_call(NR_connect, ul_imm(s), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_EINTR);
	want("the signal", ul_sigtake(UL_SIG_ALL), bit(L_SIGUSR1));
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
	want("catch SIGUSR1", ul_sigaction(L_SIGUSR1, UL_SIG_CATCH), 0);
	signal_soon();
	want("a send that a signal ends", ul_call(NR_sendto, ul_imm(s), ul_in("x", 1), ul_imm(1), ul_imm(0), ul_in(&a, sizeof(a)), ul_imm(sizeof(a))), -L_EINTR);
	want("the signal", ul_sigtake(UL_SIG_ALL), bit(L_SIGUSR1));
	want("wait4", wait_for(-1, &status, 0) > 0, 1);
	const char *sh[] = { "sh", "-c", "sleep 0.3; dd bs=64 count=1 of=/dev/null 2>/dev/null", 0 };
	struct ul_action in = { .op = UL_DUP2, .fd = 0, .arg = (uint32_t)r };
	struct ul_spawn sp = { .path = "sh", .argv = sh, .flags = UL_SPAWN_PATH, .actions = &in, .n_actions = 1 };
	want("a reader", ul_spawn(&sp) > 0, 1);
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
	want("a child without it", run(sh, (struct ul_spawn){ 0 }, -1), 0);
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

/* poll_oneoff for longer than poll()'s int of milliseconds: 50 ms more than 2^32 of them. */
static int do_longsleep(void)
{
	__wasi_subscription_t sub = { .u = { .tag = __WASI_EVENTTYPE_CLOCK } };
	__wasi_event_t ev;
	__wasi_size_t n;

	sub.u.u.clock.id = __WASI_CLOCKID_MONOTONIC;
	sub.u.u.clock.timeout = ((1ull << 32) + 50) * 1000000;
	want("catch SIGUSR1", ul_sigaction(L_SIGUSR1, UL_SIG_CATCH), 0);
	signal_soon();
	want("a sleep of 49 days", __wasi_poll_oneoff(&sub, &ev, 1, &n), __WASI_ERRNO_INTR);
	want("the signal", ul_sigtake(UL_SIG_ALL), bit(L_SIGUSR1));
	return done("longsleep");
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
		want("a call that is not done", ul_syscall(no[i], 6, six), -L_ENOSYS);
	want("an ioctl that is not done", ul_call(NR_ioctl, ul_imm(0), ul_imm(0x5412 /* TIOCSTI */), ul_in("x", 1)), -L_ENOSYS);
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
	want("a NULL start_info", ul_start_info(0, sizeof(info)), -L_EFAULT);
	want("start_info's size", ul_start_info(0, 0), sizeof(info));
	// A shorter struct gets its part; what a longer one has beyond this host's is 0.
	uint32_t more[8];
	memset(more, 0xff, sizeof(more));
	want("a short start_info", ul_start_info((void *)more, 4), sizeof(info));
	want("its part alone", more[0] == info.pid && more[1] == ~0u, 1);
	want("a long start_info", ul_start_info((void *)more, sizeof(more)), sizeof(info));
	want("0 after what is known", more[5] == info.egid && !more[6] && !more[7], 1);
	char few[2] = "#";
	want("start_cwd's size", ul_start_cwd(0, 0), strlen(cwd0) + 1);
	want("start_cwd without room", ul_start_cwd(few, 1) == (int)strlen(cwd0) + 1 && few[0] == '#', 1);
	want("a NULL start_cwd", ul_start_cwd(0, 4096), -L_EFAULT);
	const char *t[] = { "true", 0 };
	want("a NULL program", ul_spawn(&(struct ul_spawn){ .argv = t }), -L_EFAULT);
	want("a NULL spawn", ul_spawn((const struct ul_spawn *)null), -L_EFAULT);
	int child = ul_spawn(&(struct ul_spawn){ .path = "true", .argv = t, .flags = UL_SPAWN_PATH });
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

	want("start_info", ul_start_info(&info, sizeof(info)), sizeof(info));
	want("start_cwd", ul_start_cwd(cwd0, sizeof(cwd0)), strlen(cwd0) + 1);
	if (!strcmp(mode, "info"))
		return do_info();
	if (!strcmp(mode, "spawn"))
		return do_spawn();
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
	if (!strcmp(mode, "blocked"))
		return do_blocked();
	if (!strcmp(mode, "reap")) {
		const char *nap[] = { "sleep", "0.3", 0 };
		struct ul_spawn sp = { .path = "sleep", .argv = nap, .flags = UL_SPAWN_PATH };
		int status, pid = ul_spawn(&sp);
		return wait_for(pid, &status, 0) != pid || status;
	}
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
	if (!strcmp(mode, "longsleep"))
		return do_longsleep();
	if (!strcmp(mode, "cred")) {
		// As another user: the guest's kernel refuses what it refuses any process of that user.
		want("root's file", ul_call(NR_openat, ul_imm(L_AT_FDCWD), ul_str("/etc/shadow"), ul_imm(0), ul_imm(0)), -13 /* EACCES */);
		want("root's process", ul_call(NR_kill, ul_imm(1), ul_imm(0)), -1 /* EPERM */);
		want("a raw socket", ul_call(NR_socket, ul_imm(2), ul_imm(3), ul_imm(1)), -1);
		return done("cred");
	}
	if (!strcmp(mode, "waitany")) {
		// Blocks until killed: its child outlives it.
		const char *nap[] = { "sleep", "5", 0 };
		struct ul_spawn sp = { .path = "sleep", .argv = nap, .flags = UL_SPAWN_PATH };
		int status;
		ul_spawn(&sp);
		return wait_for(-1, &status, 0) < 0;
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
	return do_signal(mode);
}
