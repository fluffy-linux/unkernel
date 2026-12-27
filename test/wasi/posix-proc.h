/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * Processes, signals, pipes, dup and exec for a wasm32-wasi program (import module
 * "posix_proc_v0"): what POSIX has and WASI preview 1 lacks. This file is the
 * module's specification. It needs nothing from the host but what POSIX says,
 * so that any WASI runtime could provide it; unkernel's serveWasiPrograms()
 * does.
 *
 * - Conventions are preview 1's: a function returns a WASI errno (0, or the
 *   number that wasi-libc's <errno.h> has), and its result goes to a pointer,
 *   written only on success. A pointer outside the memory, or NULL, is
 *   EFAULT, before anything was done. Flags that are not defined here are
 *   EINVAL. Structs are laid out as wasm32's.
 * - Descriptors are WASI's: the same numbers, in one set.
 * - Signal numbers are those of wasi-libc's <signal.h> (SIGCHLD is 17), not
 *   of preview 1's `signal` type (16). In a mask, bit n-1 is signal n.
 * - What the program may do to other processes is what its host lets it: EPERM.
 * - Paths here are the host's, as the new process itself would name them, not
 *   relative to a preopened directory. A program that imports this module and
 *   has "/" preopened finds WASI's paths there from "/", whatever its working
 *   directory: it applies that itself (pp_start_cwd(), then wasi-libc's
 *   chdir()).
 *
 * v0 may still change: build a program with the header of the host's version.
 */
#ifndef POSIX_PROC_H
#define POSIX_PROC_H
#include <stdint.h>

#define PP_IMPORT(name) __attribute__((import_module("posix_proc_v0"), import_name(name)))

/*
 * Who the program was at its start. Later versions add fields at the end:
 * pass sizeof(struct pp_start_info). Fields that the host does not know are
 * 0. `known` gets the size of those it knows.
 */
struct pp_start_info {
	uint32_t pid, ppid, uid, euid, gid, egid;
};
_Static_assert(sizeof(struct pp_start_info) == 24, "layout");
PP_IMPORT("start_info") int32_t pp_start_info(struct pp_start_info *, uint32_t size, uint32_t *known);
/*
 * Its working directory then, an absolute path ("" if unknown). `size` gets
 * the length with the NUL, also with ERANGE: more than `len`, and `buf` was
 * not written (it may be NULL then).
 */
PP_IMPORT("start_cwd") int32_t pp_start_cwd(char *buf, uint32_t len, uint32_t *size);
/*
 * Its supplementary groups now, in no order; whether its gid is one of them
 * is the host's. `count` gets how many there are, also with ERANGE: more than
 * `n`, and `buf` was not written (it may be NULL then, and when there are none).
 */
PP_IMPORT("getgroups") int32_t pp_getgroups(uint32_t *buf, uint32_t n, uint32_t *count);
/*
 * The system that it runs on, as uname(): `machine` is what the system's own
 * programs are built for, not wasm. Each ends with a NUL, cut to fit; what
 * follows that is 0.
 */
struct pp_utsname {
	char sysname[256], nodename[256], release[256], version[256], machine[256];
};
_Static_assert(sizeof(struct pp_utsname) == 1280, "layout");
PP_IMPORT("uname") int32_t pp_uname(struct pp_utsname *);

/*
 * Sessions and process groups, of this program or its children: as POSIX's
 * functions, a `pid` of 0 is this program, and a `pgid` of 0 is the process's
 * own pid. EPERM for a new session when this program leads a process group;
 * EACCES for the group of a child, which runs its program once pp_spawn()
 * returned: use PP_SPAWN_SETPGROUP.
 */
PP_IMPORT("setsid") int32_t pp_setsid(int32_t *sid);
PP_IMPORT("setpgid") int32_t pp_setpgid(int32_t pid, int32_t pgid);
PP_IMPORT("getpgid") int32_t pp_getpgid(int32_t pid, int32_t *pgid);
PP_IMPORT("getsid") int32_t pp_getsid(int32_t pid, int32_t *sid);

/*
 * A new process, as posix_spawn() starts one: its pid, or why it could not
 * start, a program that is not there or may not run included (ENOENT,
 * EACCES), and then there is no process.
 *
 * In this order, it gets its session or process group and signals, changes to
 * `cwd`, does the actions, takes its groups, gid and uid, and runs `path`. So
 * a relative `cwd` is from the directory this program started in, and a
 * relative `path` or action's path from the new process's `cwd`.
 *
 * It has this program's descriptors 0, 1 and 2, those that this program
 * inherited itself, and what the actions put there. What this program opened,
 * in any way, is not passed on, unless it was put at 0, 1 or 2 (pp_dup2(),
 * fd_renumber): use PP_DUP2, onto the same number to keep that.
 */
enum {
	PP_SPAWN_SEARCH = 1,     /* a `path` without a slash is looked up in this program's $PATH, as it started */
	PP_SPAWN_SETSID = 2,     /* a session of its own */
	PP_SPAWN_SETPGROUP = 4,  /* the process group `pgroup`; 0: one of its own */
	PP_SPAWN_SETUID = 8,     /* `uid` */
	PP_SPAWN_SETGID = 16,    /* `gid` */
	PP_SPAWN_SETGROUPS = 32, /* `groups` */
	/*
	 * As PP_SPAWN_SEARCH, but in the $PATH of `envp`, as an execvp() in the
	 * new process with that environment would; in this program's if `envp` is
	 * NULL or has none. With both flags, this one counts.
	 */
	PP_SPAWN_SEARCH_ENV = 64,
};
enum {
	PP_DUP2 = 1,  /* descriptor `arg` at `fd` */
	PP_CLOSE = 2, /* closes `fd` */
	PP_OPEN = 3,  /* `path` at `fd`, with the flags `arg`, and `mode` (permission bits, less the umask) for a new file */
};
/* PP_OPEN's flags: PP_READ, PP_WRITE or both, and any of the others. */
enum { PP_READ = 1, PP_WRITE = 2, PP_CREATE = 4, PP_EXCL = 8, PP_TRUNC = 16, PP_APPEND = 32 };
struct pp_action {
	uint32_t op, fd, arg, mode;
	const char *path;
};
struct pp_spawn {
	const char *path;
	const char *const *argv, *const *envp; /* each ends with NULL; envp NULL: this program's environment as it started */
	const char *cwd;                       /* NULL: this program's */
	const struct pp_action *actions;       /* done in order */
	uint32_t n_actions, flags, pgroup;
	uint64_t sigmask, sigdefault; /* signals blocked in it, and those set to their default there though ignored here */
	/*
	 * Read only with their flags. Nothing is implied: a uid alone leaves it
	 * this program's gid and groups. One that the host refuses fails the spawn.
	 */
	uint32_t uid, gid;
	const uint32_t *groups; /* with n_groups 0: no supplementary groups */
	uint32_t n_groups;
};
_Static_assert(sizeof(struct pp_action) == 20 && sizeof(struct pp_spawn) == 64, "layout");
_Static_assert(__builtin_offsetof(struct pp_spawn, sigmask) == 32 && __builtin_offsetof(struct pp_spawn, uid) == 48, "layout");
PP_IMPORT("spawn") int32_t pp_spawn(const struct pp_spawn *, int32_t *pid);

/*
 * Runs `path` in this program's place, as execve(): it returns only when that
 * failed, with why (ENOENT, EACCES, E2BIG ...), and then nothing has changed.
 * `flags`: 0, PP_SPAWN_SEARCH or PP_SPAWN_SEARCH_ENV; `argv`, `envp` and `cwd`
 * as in struct pp_spawn, a relative `path` from `cwd` too.
 *
 * The new program is the same process: its pid, parent, children, process
 * group, session, user and groups, and its exit status is what the parent
 * gets. It has the descriptors that a child has without actions (above): to
 * pass on another, put it at 0, 1 or 2. Signals that this program ignores
 * stay ignored, those it catches get their default (one not taken yet is
 * lost), and those that were blocked when it started are blocked. All its
 * threads end, whichever calls this. Nothing else runs in it first: flush
 * stdio's buffers before.
 */
PP_IMPORT("exec") int32_t pp_exec(const char *path, const char *const *argv, const char *const *envp, const char *cwd, uint32_t flags);

/*
 * Waits for a child that ended, and forgets it: as waitpid(), `pid` is that
 * child, -1 any, 0 any in this process's group, or less than -1 any in the
 * group -pid. ECHILD when there is none; EINTR for a signal (below).
 */
enum {
	PP_WAIT_NOHANG = 1,    /* does not wait: `pid` in the status is 0 when no child has ended */
	PP_WAIT_STOPPED = 2,   /* also a child that was stopped */
	PP_WAIT_CONTINUED = 4, /* also one that goes on after that */
};
enum { PP_EXITED = 1, PP_KILLED = 2, PP_STOPPED = 3, PP_CONTINUED = 4 };
struct pp_status {
	int32_t pid;
	uint32_t state; /* PP_EXITED ...; 0 with pid 0 */
	uint32_t value; /* PP_EXITED: the exit code (0 to 255); PP_KILLED, PP_STOPPED: the signal; else 0 */
};
_Static_assert(sizeof(struct pp_status) == 12, "layout");
PP_IMPORT("wait") int32_t pp_wait(int32_t pid, uint32_t flags, struct pp_status *);
/* Sends a signal (0: none, only checks) to a process, or as kill() to a group: 0 this process's, -1 all it may, less than -1 the group -pid. */
PP_IMPORT("kill") int32_t pp_kill(int32_t pid, uint32_t signal);

/*
 * What a signal does. A caught one is noted until pp_sigtake() takes it: a
 * handler cannot run in the middle of the program. It also ends one call
 * that would wait with EINTR, the one that waits or the next, WASI's calls
 * too. Later calls wait again, so look for signals after an EINTR. In a
 * program with threads, only calls of the main one are ended.
 * EINVAL for what cannot be: SIGKILL and SIGSTOP always keep their default,
 * and a host may have others that do (unkernel: those of a fault, as
 * SIGSEGV) or that can be caught but not ignored (unkernel: SIGCHLD).
 */
enum { PP_SIG_DFL, PP_SIG_IGN, PP_SIG_CATCH };
#define PP_SIGBIT(n) (1ull << ((n) - 1))
#define PP_SIG_ALL (~0ull)
PP_IMPORT("sigaction") int32_t pp_sigaction(uint32_t signal, uint32_t how);
/* Takes the caught signals in `mask` (PP_SIGBIT()s, or PP_SIG_ALL): `taken` gets them (0: none came); the others stay. */
PP_IMPORT("sigtake") int32_t pp_sigtake(uint64_t mask, uint64_t *taken);
/*
 * A new descriptor that is readable while any caught signal is not taken,
 * for poll_oneoff in any thread. Only pp_sigtake() makes it unreadable: do
 * not read or write it. Close it as any other.
 */
PP_IMPORT("sigfd") int32_t pp_sigfd(int32_t *fd);

/* A pipe: fds[0] is its reading end, fds[1] its writing end. */
PP_IMPORT("pipe") int32_t pp_pipe(int32_t fds[2]);
/* The same open file at the lowest free descriptor, or at `to`, whose file is closed first (nothing happens when they are the same). */
PP_IMPORT("dup") int32_t pp_dup(int32_t fd, int32_t *to);
PP_IMPORT("dup2") int32_t pp_dup2(int32_t fd, int32_t to);
#endif
