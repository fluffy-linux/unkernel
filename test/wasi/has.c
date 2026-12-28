// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What the portable modules (posix-proc.h, posix-fs.h, posix-tty.h) say of
// themselves: `has`, and functions that no host has, which are ENOSYS; with an
// argument, what each of the three modules' `has` says of that name. With OTHER, a function of another module that is none
// ("MODULE"), and whether "/" is at 3. Run and judged by test/wasi-binfmt.ts.
// The `yes` and `no` names in main() are this host's answers: of the
// functions and constants all are 1 here, and "sigaction.fault",
// "setrlimit.self", "exec.isolated", "path.unconfined", "lock.deadlock",
// "lock.woken" and "open.setctty" are what each host has them to be. The names in
// `none` are 0 on every host, and so is a function of another module.
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include "posix-fs.h"
#include "posix-proc.h"
#include "posix-tty.h"

#ifdef OTHER
#include <wasi/api.h>
__attribute__((import_module(OTHER), import_name("no_such_function"))) int32_t none(int32_t);
int main(void)
{
	__wasi_prestat_t pre;
	printf("%d, 3 is%s /\n", none(1), __wasi_fd_prestat_get(3, &pre) || pre.tag ? " not" : "");
	return 0;
}
#else

PP_IMPORT("no_such_function") int32_t pp_none(uint64_t a, const char *b, double c, uint32_t *out);
PP_IMPORT("toString") int32_t pp_to_string(void);
PF_IMPORT("no_such_function") int32_t pf_none(int32_t fd, uint64_t a, float b);
PT_IMPORT("no_such_function") int32_t pt_none(void);

typedef int32_t has_fn(const char *name, uint32_t *has);

static int fails;
static void want(const char *what, int64_t got, int64_t expect)
{
	if (got == expect)
		return;
	fails++;
	printf("%s: %lld, want %lld\n", what, (long long)got, (long long)expect);
}
static void ask(has_fn *f, const char *name, uint32_t expect)
{
	uint32_t has = 7;

	want(name, f(name, &has), 0);
	want(name, has, expect);
}

int main(int argc, char **argv)
{
	if (argc > 1) {
		has_fn *const f[] = { pp_has, pf_has, pt_has };
		for (int i = 0; i < 3; i++) {
			uint32_t has = 7;
			int e = f[i](argv[1], &has);
			printf("%d %u%s", e, has, i < 2 ? ", " : "\n");
		}
		return 0;
	}
	static struct { has_fn *f; const char *yes[10], *no[8]; } m[] = {
		{ pp_has, { "has", "exec", "limit", "PP_SPAWN_SETUMASK", "PP_BLOCKING", "exec.isolated", "PP_SPAWN_SETCTTY", "PP_NOCTTY" }, { "sigaction.fault", "setrlimit.self", "stat", "PF_CREATE" } },
		{ pf_has, { "has", "stat", "lock", "getlock", "PF_LOCK_OFD", "PF_TIME_OMIT", "path.unconfined" }, { "lock.deadlock", "lock.woken", "spawn", "PP_OPEN" } },
		{ pt_has, { "has", "getattr", "PT_IXANY", "PT_FLUSH_IN", "openpt", "PT_FFDLY", "open.setctty" }, { "stat", "PF_CREATE" } },
	};
	// Every module that has functions for a program, asked of any of the three; "wasi" is the test's to ask, as it depends on how this host runs.
	static const char *const modules[] = { "posix_proc_v0", "posix_fs_v0", "posix_tty_v0", "wasi_snapshot_preview1", "wasi_unstable", "unkernel_linux_v0" };
	static const char *const none[] = { "", "no_such_function", "toString", "pp_exec", "exec ", "EXEC", "PP_IMPORT", "syscall", "posix_none_v9", "posix_proc_v9", "posix_proc", "posix_proc_v0.exec", "env", "memory", "thread-spawn", "fd_read", "wasi_snapshot_preview2", "wasi_snapshot_preview1.fd_read" };
	static char longest[70000];
	uint32_t out = 7;

	want("no function of the process module", pp_none(~0ull, "x", 1.5, &out), ENOSYS);
	want("again", pp_none(0, 0, 0, 0), ENOSYS);
	want("nothing was done", out, 7);
	want("one that only JavaScript has", pp_to_string(), ENOSYS);
	want("nor of the file module", pf_none(-1, 1, 2), ENOSYS);
	want("nor of the terminal module", pt_none(), ENOSYS);
	memset(longest, 'x', sizeof(longest) - 1);
	for (int i = 0; i < 3; i++) {
		has_fn *f = m[i].f;
		for (int j = 0; j < 10 && m[i].yes[j]; j++)
			ask(f, m[i].yes[j], 1);
		for (int j = 0; j < 8 && m[i].no[j]; j++)
			ask(f, m[i].no[j], 0);
		for (unsigned j = 0; j < sizeof(modules) / sizeof(*modules); j++)
			ask(f, modules[j], 1);
		for (unsigned j = 0; j < sizeof(none) / sizeof(*none); j++)
			ask(f, none[j], 0);
		ask(f, longest, 0);
		want("a NULL name", f(0, &out), EFAULT);
		want("a name outside the memory", f((const char *)0xfffffff0u, &out), EFAULT);
		want("a NULL answer", f("has", 0), EFAULT);
		want("not written", out, 7);
	}
	// One of two signals taken with sigwait: sigtake finds the other at once (here it may answer without a look at the guest, as sigfd is not imported).
	struct pp_start_info info;
	struct pp_siginfo si;
	uint64_t taken = 0;
	uint32_t n;
	want("start_info", pp_start_info(&info, sizeof(info), &n), 0);
	want("catch", pp_sigaction(40, PP_SIG_CATCH) | pp_sigaction(41, PP_SIG_CATCH), 0);
	for (int i = 0; i < 20; i++) {
		want("two signals", pp_kill(info.pid, 40) | pp_kill(info.pid, 41), 0);
		want("one of them", pp_sigwait(PP_SIG_ALL, 0, &si, sizeof(si), &n) || si.signal != 40, 0);
		want("the other", pp_sigtake(PP_SIG_ALL, &taken) || taken != PP_SIGBIT(41), 0);
	}
	if (!fails)
		puts("has ok");
	return fails != 0;
}
#endif
