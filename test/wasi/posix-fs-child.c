// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The file module (posix-fs.h) with the process module's children and signals
// (posix-proc.h): what a child and an exec'd program get of pf_open()'s
// descriptors and pf_lock()'s locks, and a signal while one waits for a lock.
// One check per mode (argv[1]), run and judged by test/wasi-binfmt.ts.
// posix-fs.c is without the process module.
//   posix-fs-child.wasm child PROG   PROG is posix-fs.wasm
//   posix-fs-child.wasm exec PROG    "locked": the locks ended
//   posix-fs-child.wasm exec0 PROG   "Resource temporarily unavailable": they did not
//   posix-fs-child.wasm wait         prints "ready", then a SIGUSR1 comes
//   posix-fs-child.wasm holder       has the lock until its stdin ends
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include "posix-fs.h"
#include "posix-proc.h"

#define FILE_ "/tmp/w/childlock"
#define USR1 10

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
static int32_t open_(void)
{
	int32_t fd = -1;

	want("open", pf_open(PF_CWD, FILE_, PF_READ | PF_WRITE | PF_CREATE, 0600, &fd), 0);
	return fd;
}
static int lock(int32_t fd, uint32_t flags)
{
	return pf_lock(fd, flags, &(struct pf_lock){ .type = PF_WRLCK }, sizeof(struct pf_lock));
}
/* The exit code of sh -c CMD, with those actions. */
static int64_t sh(const char *cmd, const struct pp_action *actions, uint32_t n)
{
	const char *argv[] = { "sh", "-c", cmd, 0 };
	struct pp_status st = { 0 };
	int32_t pid = -1;

	fflush(stdout);
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "sh", .argv = argv, .flags = PP_SPAWN_SEARCH, .actions = actions, .n_actions = n }, &pid), 0);
	want("wait", pp_wait(pid, 0, &st, sizeof(st), &(uint32_t){ 0 }) || st.state != PP_EXITED, 0);
	return st.value;
}

static int do_child(const char *prog)
{
	int32_t fd = open_();
	char has[64], can[256];

	want("lock", lock(fd, 0), 0);
	snprintf(has, sizeof(has), "[ -e /proc/self/fd/%d ]", fd);
	want("not passed on", sh(has, 0, 0), 1);
	want("... unless told", sh(has, &(struct pp_action){ .op = PP_DUP2, .fd = fd, .arg = fd }, 1), 0);
	snprintf(can, sizeof(can), "[ \"$(%s lock " FILE_ ")\" = 'Resource temporarily unavailable' ]", prog);
	want("the lock is this process's", sh(can, 0, 0), 0);
	want("... still, after the children", sh(can, 0, 0), 0);
	want("... and a truncate by name", pf_truncate(PF_CWD, FILE_, 1) || pf_truncate(fd, FILE_, 0) || sh(can, 0, 0), 0);
	want("unlock", pf_lock(fd, 0, &(struct pf_lock){ .type = PF_UNLCK }, sizeof(struct pf_lock)), 0);
	// The open file's lock is a child's too, that has its descriptor: it ends with the last one.
	int32_t file = open_(), pid = -1;
	struct pp_status st;

	want("OFD", lock(file, PF_LOCK_OFD), 0);
	want("... in another's way", sh(can, 0, 0), 0);
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = "sleep", .argv = (const char *[]){ "sleep", "0.7", 0 }, .flags = PP_SPAWN_SEARCH,
		.actions = &(struct pp_action){ .op = PP_DUP2, .fd = file, .arg = file }, .n_actions = 1 }, &pid), 0);
	want("close", close(file), 0);
	want("the child has it", lock(fd, PF_LOCK_OFD), EAGAIN);
	want("... until its end", lock(fd, PF_LOCK_OFD | PF_LOCK_WAIT), 0);
	want("which came", pp_wait(pid, 0, &st, sizeof(st), &(uint32_t){ 0 }), 0);
	return done("child");
}
static int do_exec(const char *prog, int std)
{
	char cmd[256];
	const char *argv[] = { "sh", "-c", cmd, 0 };
	int32_t fd = open_();

	if (std) {
		want("dup2", pp_dup2(fd, 0), 0);
		close(fd);
		fd = 0;
	}
	want("lock", lock(fd, 0), 0);
	// The shell goes on (`:`), as the lock's process; the program is another.
	snprintf(cmd, sizeof(cmd), "%s lock " FILE_ "; :", prog);
	fflush(stdout);
	want("exec", pp_exec(&(struct pp_spawn){ .path = "sh", .argv = argv, .flags = PP_SPAWN_SEARCH }), 0);
	return 1;
}
static int do_holder(void)
{
	char c;

	if (lock(open_(), 0) || write(1, "x", 1) != 1)
		return 1;
	return read(0, &c, 1) != 0;
}
static int do_wait(const char *me)
{
	const char *argv[] = { me, "holder", 0 };
	int32_t in[2], out[2], pid = -1, fd = open_();
	uint64_t taken = 0;
	struct pp_status st;
	char c;

	want("sigaction", pp_sigaction(USR1, PP_SIG_CATCH), 0);
	want("pipes", pp_pipe(in, 0) || pp_pipe(out, 0), 0);
	const struct pp_action a[] = { { .op = PP_DUP2, .fd = 0, .arg = in[0] }, { .op = PP_DUP2, .fd = 1, .arg = out[1] } };
	want("spawn", pp_spawn(&(struct pp_spawn){ .path = me, .argv = argv, .actions = a, .n_actions = 2 }, &pid), 0);
	want("it has the lock", read(out[0], &c, 1), 1);
	struct pf_lock l = { .type = PF_RDLCK };
	uint32_t known;
	want("its lock", pf_getlock(fd, 0, &l, sizeof(l), &known) || l.pid != pid || l.start || l.len, 0);
	printf("ready\n");
	fflush(stdout);
	want("a signal ends the wait", lock(fd, PF_LOCK_WAIT), EINTR);
	want("the signal", pp_sigtake(PP_SIG_ALL, &taken) || taken != PP_SIGBIT(USR1), 0);
	want("the lock is not had", lock(fd, 0), EAGAIN);
	close(in[1]);
	want("the next wait has it", lock(fd, PF_LOCK_WAIT), 0);
	want("its end", pp_wait(pid, 0, &st, sizeof(st), &(uint32_t){ 0 }) || st.value, 0);
	return done("wait");
}

int main(int argc, char **argv)
{
	const char *mode = argc > 1 ? argv[1] : "";

	if (!strcmp(mode, "child"))
		return do_child(argv[2]);
	if (!strcmp(mode, "exec") || !strcmp(mode, "exec0"))
		return do_exec(argv[2], mode[4]);
	if (!strcmp(mode, "wait"))
		return do_wait(argv[0]);
	if (!strcmp(mode, "holder"))
		return do_holder();
	return 2;
}
