/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * Processes, signals, pipes, dup, exec, limits and the working directory for a
 * wasm32-wasi program (import module "posix_proc_v0"): what POSIX has and WASI preview 1 lacks. This file is the
 * module's specification. It needs nothing from the host but what POSIX says,
 * so that any WASI runtime could provide it; unkernel's serveWasiPrograms()
 * does.
 *
 * - Conventions are preview 1's: a function returns a WASI errno (0, or the
 *   number that wasi-libc's <errno.h> has), and its result goes to a pointer,
 *   written only on success. Structs are laid out as wasm32's.
 * - A host that provides this module gives a program every function that it
 *   imports from it. One that the host does not have, or has never heard of,
 *   returns ENOSYS and does nothing: such a program runs, and can do without.
 *   pp_has() tells before a call.
 * - So does every function of a module like this one that the host does not
 *   have at all: one whose name is posix_NAME_vN (NAME of a-z, 0-9 and _, N a
 *   number). A program can import one that it can do without, and ask first with
 *   pp_has("posix_NAME_vN"). It changes nothing else for the program. This goes for
 *   functions; what else a program imports there may keep it from starting.
 * - A result struct that may get more fields is passed with its size
 *   (sizeof(the struct)): the host writes the fields that it knows and that fit,
 *   makes the rest of the given size 0, and reports in `known` how many bytes it
 *   knows. Fields are only ever added at the end. So a field whose end is
 *   beyond `known` is 0 because the host does not have it. A size that cuts a
 *   field in two leaves that one undefined; with size 0 the struct may be NULL.
 * - pp_spawn's struct, which the host reads, has no size. A new field goes at
 *   its end and comes with a new flag, without which the host does not look at
 *   it; to a host that does not know them the flag is EINVAL. An element of an
 *   array (struct pp_action) never changes its size: a new op uses the fields
 *   there are. Any other struct that the program fills in would have a size, by
 *   posix_fs_v0's rule for those.
 * - No struct has padding without a name. A field called `zero` is 0, also in a
 *   struct that the program fills in (else EINVAL), and stays that for ever: what
 *   is added later goes elsewhere. So fill the whole of a struct, as
 *   `= { ... }` does.
 * - Errors have one order. First, a bad pointer is EFAULT: NULL where it is
 *   not said to mean something, or an object, string or array that is not
 *   all in the memory (of a path, the first PP_LIMIT_PATH bytes). A buffer with
 *   a length is bad if any of that length is outside; with length 0 it may be
 *   NULL. Then a flag or value that is not defined here is EINVAL. Then come the
 *   call's own errors. Nothing was done in the first two cases.
 * - Descriptors are WASI's: the same numbers, in one set.
 * - Signal numbers are those of wasi-libc's <signal.h> (SIGCHLD is 17), not
 *   of preview 1's `signal` type (16). In a mask, bit n-1 is signal n.
 * - What the program may do to other processes is what its host lets it: EPERM.
 * - Paths here are the host's, as the process that looks them up would name them
 *   (pp_spawn(): the new one), not relative to a preopened directory. A host that
 *   confines the program refuses one that leads outside with ENOTCAPABLE, as
 *   posix_fs_v0 says. A program that imports this module and
 *   has "/" preopened finds WASI's paths there from "/", whatever its working
 *   directory: it applies that itself (pp_start_cwd(), then wasi-libc's
 *   chdir()).
 * - The working directory is the process's, for all its threads, and one:
 *   the directory that pp_chdir() and pp_fchdir() set, pp_getcwd() names, a
 *   child or pp_exec()'s program starts in, and their relative `cwd` is from. It
 *   is also posix_fs_v0's PF_CWD. The one that wasi-libc's chdir() sets is
 *   another, libc's own, which only libc's calls know.
 * - What is said of unkernel is that host's way, not the module's: another may
 *   do better, and a program that is to run elsewhere does not count on it.
 *
 * There is no fork(): the host cannot copy a running wasm program. What it is
 * used for is done otherwise:
 * - fork() and exec: pp_spawn(). What the child would do between the two is in
 *   the struct: descriptors, directory, umask, ids, groups, signals, session.
 * - A copy that goes on in the same program (a shell's subshell, a server's
 *   worker): pp_spawn() of the program's own file (pp_start_exe()), which is told
 *   its part through arguments, the environment or a pipe; or a thread.
 * - A daemon: pp_spawn() with PP_SPAWN_SETSID of the program itself, and exit.
 *
 * What a C library builds from this module and WASI, so that it is not here:
 * - getpid(), getppid(): pp_start_info() (the parent may have changed since).
 * - sigaction()'s old action, signal(): from what it set itself, and
 *   `sigignored` at the start. Its handlers it calls after an EINTR, or where
 *   it looks, for what pp_sigwait() or pp_sigtake() gives.
 * - sigwait(), sigwaitinfo(), sigtimedwait(), sigsuspend(), pause():
 *   pp_sigwait(), of signals that are caught and not blocked.
 * - times(): pp_getrusage() twice and the monotonic clock.
 * - alarm(), setitimer(ITIMER_REAL): pp_alarm(). timer_create() with SIGEV_SIGNAL:
 *   its own list of timers, over pp_alarm().
 * - killpg(), wait(), waitpid(), nice(), getpgrp(), seteuid(), setreuid(),
 *   popen(), system(): the functions here with other arguments, in turn.
 * - getlogin(), getpwuid(), getgrnam(): $LOGNAME, the ids here and the host's
 *   files, as /etc/passwd. ctermid(): "/dev/tty", where the host has that.
 *
 * v0 may still change: build a program with the header of the host's version.
 */
#ifndef POSIX_PROC_H
#define POSIX_PROC_H
#include <stdint.h>

#define PP_IMPORT(name) __attribute__((import_module("posix_proc_v0"), import_name(name)))

/*
 * Does the host have `name`? `has` gets 1 or 0. A name is
 * - a function's import name, as "spawn";
 * - a constant's name in this header, as "PP_SPAWN_SETUMASK": the host takes it,
 *   or gives it, where the header says so;
 * - a property, as "exec.isolated": what some hosts do and others do not. They
 *   are "exec.isolated" (no thread sees anything of an exec before it is done,
 *   pp_exec()), "setrlimit.self" (every limit acts on this program too,
 *   pp_setrlimit()) and "sigaction.fault" (the signals of a fault, as SIGSEGV, can
 *   be caught or ignored, pp_sigaction()). unkernel has the first only.
 * - an import module's name, as "posix_tty_v0" or "wasi_snapshot_preview1":
 *   the host gives a program functions of that module. This goes for every
 *   module that it has, this one, WASI's and any other of its own alike, but not
 *   for one whose functions would all be ENOSYS because the host lacks it
 *   (above): what a module that is there answers is not looked at. "wasi", whose
 *   thread-spawn is wasi-threads', is 1 only where the host can start threads.
 *   unkernel: so are "wasi_unstable", "unkernel_linux_v0" and what its embedder
 *   adds (serveWasiPrograms()'s `imports`) 1, and "env", which has a memory and no
 *   function, is 0; "wasi" is 0 where requests are messages (no
 *   SharedArrayBuffer).
 * 0 also for a name that the host has never heard of, so it may be one of a
 * later header. 1 is not a promise that a call succeeds. The answers do not
 * change while the program runs. Fields of result structs are not asked for
 * here (`known` tells), nor limits (pp_limit()).
 *
 * ENOSYS: the host is older than this function. Ask nothing then, and assume
 * the base set: the functions start_info, start_cwd, start_exe, getids, setuid,
 * setgid, setresuid, setresgid, getgroups, setgroups, uname, setsid, setpgid,
 * getpgid, getsid, spawn, exec, wait, kill, sigaction, sigmask, sigtake, sigfd,
 * pipe, dup and dup2, with the constants that this header lists for them, except
 * PP_SPAWN_SETCTTY, PP_SPAWN_FOREGROUND and, of PP_OPEN's flags, PP_DIRECTORY to
 * PP_NOCTTY (PP_NONBLOCK is of the set for pp_pipe()), but no property.
 * Everything else, now and later, is outside of it.
 */
PP_IMPORT("has") int32_t pp_has(const char *name, uint32_t *has);
/*
 * The host's limits, which this module does not set: `value` gets one,
 * UINT64_MAX where there is none or the host cannot tell. EINVAL for a `which`
 * that the host does not know. Those of the process are pp_getrlimit()'s.
 */
enum {
	PP_LIMIT_PATH = 0,     /* the longest path, in bytes with its NUL. A longer one is ENAMETOOLONG */
	PP_LIMIT_ARGS = 1,     /* what the strings of pp_spawn() or pp_exec() may take together, in bytes with their NULs; pointers, actions and groups take of it too. More is E2BIG */
	PP_LIMIT_GROUPS = 2,   /* supplementary groups */
	PP_LIMIT_SIGRTMIN = 3, /* the lowest and the highest real-time signal, those that are queued (pp_sigqueue()). From 32 up to the lowest are none (pp_sigaction()). */
	PP_LIMIT_SIGRTMAX = 4, /* No signal has a higher number. A host without them: 0 and 0 */
	PP_LIMIT_SIGQUEUE = 5, /* how many real-time signals that came are kept until they are taken */
};
PP_IMPORT("limit") int32_t pp_limit(uint32_t which, uint64_t *value);

/*
 * Who the program was at its start.
 */
struct pp_start_info {
	uint32_t pid, ppid, uid, euid, gid, egid;
	uint64_t sigmask, sigignored; /* the signals it inherited blocked (they still are: pp_sigmask()), and ignored (pp_sigaction()) */
	/*
	 * The descriptor of its first preopened directory, or -1. That is the
	 * lowest from 3 on that the program did not inherit open: those below it
	 * are what they were in its parent. So that who looks for preopens from 3 on
	 * gets past them, fd_prestat_get succeeds for each, with a type that is not
	 * a directory's (1), and with the length of a name that fd_prestat_dir_name
	 * then gives: "fd:3" for 3, and so on, no two the same. An error from
	 * either, or one name twice, ends the search of some (wasi-libc's looks at
	 * the type and skips it, the one of zig's std at the names alone).
	 */
	int32_t preopen;
	uint32_t zero;
};
_Static_assert(sizeof(struct pp_start_info) == 48 && __builtin_offsetof(struct pp_start_info, sigmask) == 24 && __builtin_offsetof(struct pp_start_info, zero) == 44, "layout");
PP_IMPORT("start_info") int32_t pp_start_info(struct pp_start_info *, uint32_t size, uint32_t *known);
/*
 * Its working directory then, and the file that it was started from (the
 * wasm module, not what runs it): absolute paths, "" if unknown. The file's
 * is the name it was started by, so perhaps a symbolic link's, and is not
 * looked up again if the file moves. `size` gets the length with the NUL, also
 * with ERANGE: more than `len`, and `buf` was not written. argv[0] is another
 * thing: what the parent chose to pass (struct pp_spawn).
 */
PP_IMPORT("start_cwd") int32_t pp_start_cwd(char *buf, uint32_t len, uint32_t *size);
PP_IMPORT("start_exe") int32_t pp_start_exe(char *buf, uint32_t len, uint32_t *size);

/*
 * The working directory (above) now. A relative `path` is from the one before.
 * It does not change where WASI's paths are looked up, nor wasi-libc's: who has
 * both sets both. pp_getcwd() is as pp_start_cwd(), with ENOENT for a directory
 * that has no path any more, as it was removed.
 */
PP_IMPORT("chdir") int32_t pp_chdir(const char *path);
PP_IMPORT("fchdir") int32_t pp_fchdir(int32_t fd);
PP_IMPORT("getcwd") int32_t pp_getcwd(char *buf, uint32_t len, uint32_t *size);

/* Its real, effective and saved user and group ids now. */
struct pp_ids {
	uint32_t uid, euid, suid, gid, egid, sgid;
};
_Static_assert(sizeof(struct pp_ids) == 24, "layout");
PP_IMPORT("getids") int32_t pp_getids(struct pp_ids *, uint32_t size, uint32_t *known);
/*
 * Sets them, for the whole process with all its threads, or none: EPERM for
 * what the host does not let it. setuid and setgid are POSIX's: all three ids
 * for a program with the privilege, else the effective one alone. setresuid and
 * setresgid set each, without privilege only to one of the three that it has
 * now; PP_KEEP leaves one as it is. seteuid(e) is setresuid(PP_KEEP, e,
 * PP_KEEP), and setreuid() follows from these and pp_getids(). To drop
 * privileges, first the groups, then the gid, then the uid.
 */
#define PP_KEEP 0xffffffffu
PP_IMPORT("setuid") int32_t pp_setuid(uint32_t uid);
PP_IMPORT("setgid") int32_t pp_setgid(uint32_t gid);
PP_IMPORT("setresuid") int32_t pp_setresuid(uint32_t real, uint32_t effective, uint32_t saved);
PP_IMPORT("setresgid") int32_t pp_setresgid(uint32_t real, uint32_t effective, uint32_t saved);
/*
 * Its supplementary groups now, in no order; whether its gid is one of them
 * is the host's. `count` gets how many there are, also with ERANGE: more than
 * `n`, and `buf` was not written.
 */
PP_IMPORT("getgroups") int32_t pp_getgroups(uint32_t *buf, uint32_t n, uint32_t *count);
/* Sets them, by the rules of the ids above. EINVAL for more than the host has room for. */
PP_IMPORT("setgroups") int32_t pp_setgroups(const uint32_t *groups, uint32_t n);
/*
 * The system that it runs on, as uname(): `machine` is the name of the
 * hardware's architecture that the host reports. Each ends with a NUL, cut to
 * fit; what follows that is 0.
 */
struct pp_utsname {
	char sysname[256], nodename[256], release[256], version[256], machine[256];
};
_Static_assert(sizeof(struct pp_utsname) == 1280, "layout");
PP_IMPORT("uname") int32_t pp_uname(struct pp_utsname *, uint32_t size, uint32_t *known);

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
 * In this order, it gets its session or process group and its signals, sets
 * its umask, changes to `cwd`, does the actions, takes its terminal, then its
 * groups, gid and uid, and runs `path`. So a relative `cwd` is from this
 * program's working directory, and a relative `path` or action's path from the
 * new process's `cwd`. Its limits and nice value are this program's (pp_setrlimit(),
 * pp_setpriority()).
 *
 * It has this program's descriptors 0, 1 and 2, those that this program
 * inherited itself, and what the actions put there. What this program opened
 * through WASI or this module is not passed on, unless it was put at 0, 1 or
 * 2 (pp_dup2(), fd_renumber): use PP_DUP2, onto the same number to keep that.
 * One that it opened through another module is passed on if it was opened to
 * be inherited, as that module says.
 *
 * E2BIG: the strings and actions are more than the host takes (PP_LIMIT_ARGS). It may stop
 * there, without a look at the strings after that.
 */
enum {
	PP_SPAWN_SEARCH = 1,     /* a `path` without a slash is looked up in this program's $PATH, as it started */
	PP_SPAWN_SETSID = 2,     /* a session of its own */
	PP_SPAWN_SETPGROUP = 4,  /* the process group `pgroup`; 0: one of its own */
	PP_SPAWN_SETUID = 8,     /* `uid` */
	PP_SPAWN_SETGID = 16,    /* `gid` */
	PP_SPAWN_SETGROUPS = 32, /* `groups` */
	/*
	 * As PP_SPAWN_SEARCH, but in the $PATH of the new process's environment,
	 * as an execvp() there would. With both flags, this one counts.
	 */
	PP_SPAWN_SEARCH_ENV = 64,
	PP_SPAWN_SETUMASK = 128, /* `umask` */
	/*
	 * The terminal `tty` becomes the controlling one of the new session, and the
	 * new process's group its foreground one. EINVAL without PP_SPAWN_SETSID;
	 * ENOTTY for no terminal, EPERM for one that is another session's, or if an
	 * action's PP_OPEN gave the session another (PP_NOCTTY).
	 */
	PP_SPAWN_SETCTTY = 256,
	/*
	 * The new process's group becomes the foreground one of `tty`, its
	 * controlling terminal (ENOTTY for another), before the program runs, as a
	 * shell's job needs it: with PP_SPAWN_SETPGROUP. This program may be in the
	 * background: no signal comes of it. If the spawn fails, the group that was
	 * there is back.
	 */
	PP_SPAWN_FOREGROUND = 512,
};
/*
 * The two that search, where there is no $PATH, look in the host's default path
 * (as confstr(_CS_PATH) has it). With either, also for a `path` with a slash, a
 * file that may be executed but is no program that the host knows (ENOEXEC
 * without them) is a script: the host's shell runs it, with the file's path and
 * then argv[1] and up as its arguments.
 */
enum {
	/*
	 * An `fd` greater than INT32_MAX (a negative one), or PP_DUP2's `arg`, can be
	 * no descriptor: EBADF for each of them, PP_CLOSE too, and nothing was done.
	 */
	PP_DUP2 = 1,  /* descriptor `arg` at `fd`; EBADF if `arg` is not open */
	PP_CLOSE = 2, /* closes `fd`; one that is not open, however high, is no error */
	PP_OPEN = 3,  /* `path` at `fd`, with the flags `arg`, and `mode` (permission bits, 0777, less the umask) for a new file */
	/*
	 * Clears non-blocking mode of `fd`, as a new program expects it. The mode
	 * is the open file's: this program's descriptors of it change too, unless
	 * the call fails. EBADF if it is not open.
	 */
	PP_BLOCKING = 4,
};
/*
 * PP_OPEN's flags: PP_READ, PP_WRITE or both, and any of the others. They are
 * posix_fs_v0's pf_open()'s, with the same numbers and meaning (512 is none for
 * either). EINVAL for what POSIX leaves open: PP_EXCL without PP_CREATE, PP_TRUNC
 * without PP_WRITE, PP_CREATE with PP_DIRECTORY.
 */
enum {
	PP_READ = 1,
	PP_WRITE = 2,
	PP_CREATE = 4,     /* make the file if there is none */
	PP_EXCL = 8,       /* with PP_CREATE: EEXIST if there is one, or a symbolic link */
	PP_TRUNC = 16,     /* with PP_WRITE: empty it */
	PP_APPEND = 32,    /* each write goes to its end */
	PP_DIRECTORY = 64, /* ENOTDIR if it is no directory */
	PP_NOFOLLOW = 128, /* ELOOP if the path ends in a symbolic link (with PP_DIRECTORY perhaps ENOTDIR) */
	/*
	 * Neither the opening nor reads and writes wait: a FIFO opens without its
	 * other end, but ENXIO to write one that nobody reads. PP_BLOCKING after it
	 * leaves only the opening so.
	 */
	PP_NONBLOCK = 256,
	PP_DSYNC = 1024, /* a write returns once its data is stored, and what is needed to read it again (O_DSYNC) */
	PP_SYNC = 2048,  /* ... and all else of the file, such as its times (O_SYNC); PP_DSYNC beside it adds nothing */
	/*
	 * A terminal does not become the controlling one. Without this it is the
	 * host's whether one does in a new session (PP_SPAWN_SETSID) that has none
	 * yet: posix_tty_v0's "open.setctty".
	 */
	PP_NOCTTY = 4096,
};
struct pp_action {
	uint32_t op, fd, arg, mode; /* those that the op does not name are not looked at, `path` too */
	const char *path;
};
struct pp_spawn {
	const char *path;
	/*
	 * Each ends with NULL; envp NULL: this program's environment as it started.
	 * The new program sees argv as it is, argv[0] too, which need not be the
	 * file's name (a login shell's is "-sh"): a wasm program that imports this
	 * module does, however it was started, and has pp_start_exe() for its file.
	 * unkernel: one that does not import it, and so cannot ask, sees the
	 * file's path as its argv[0] if that is the path's last part alone, as a shell
	 * passes it for a program that it found through $PATH.
	 */
	const char *const *argv, *const *envp;
	const char *cwd;                       /* NULL: this program's */
	const struct pp_action *actions;       /* done in order; NULL if there are none */
	uint32_t n_actions, flags, pgroup;
	/*
	 * The signals blocked in it, whatever this program blocks, and those set to
	 * their default there though ignored here. Others that this program
	 * ignores stay ignored, and those it catches get their default.
	 */
	uint64_t sigmask, sigdefault;
	/*
	 * Read only with their flags. Nothing is implied: a uid alone leaves it
	 * this program's gid and groups. One that the host refuses fails the spawn.
	 */
	uint32_t uid, gid;
	const uint32_t *groups; /* with n_groups 0: no supplementary groups */
	uint32_t n_groups;
	uint32_t umask; /* permission bits (0777) */
	/*
	 * PP_SPAWN_SETCTTY, PP_SPAWN_FOREGROUND: a descriptor as the actions left it,
	 * in the new process, whether the program that runs there gets it or not;
	 * EBADF if it is not open.
	 */
	uint32_t tty;
};
_Static_assert(__builtin_offsetof(struct pp_action, path) == 16 && sizeof(struct pp_action) == 20 && sizeof(struct pp_spawn) == 72, "layout");
_Static_assert(__builtin_offsetof(struct pp_spawn, sigmask) == 32 && __builtin_offsetof(struct pp_spawn, uid) == 48 && __builtin_offsetof(struct pp_spawn, umask) == 64 && __builtin_offsetof(struct pp_spawn, tty) == 68, "layout");
PP_IMPORT("spawn") int32_t pp_spawn(const struct pp_spawn *, int32_t *pid);

/*
 * Runs a program in this one's place, as execve(), described as for
 * pp_spawn(): what the new process gets there, this one gets here, in the same
 * order. It returns only when that failed, with why (ENOENT, EACCES, E2BIG
 * ...), and then nothing of this process has changed; what PP_OPEN did to a
 * file stays. So PP_SPAWN_SETSID, PP_SPAWN_SETPGROUP, PP_SPAWN_SETCTTY and
 * PP_SPAWN_FOREGROUND, which others see at once, are EINVAL: call pp_setsid() or
 * pp_setpgid(), and posix_tty_v0's pt_setctty() or pt_setpgrp(), first.
 *
 * The new program is the same process: its pid, parent, children, process
 * group, session, user and groups (but those set with the flags), and its exit
 * status is what the parent gets. A pp_alarm() goes on. It has the descriptors that a child would
 * have. A caught signal that was not taken yet is lost. All this program's
 * threads end, whichever calls this. Until then or until the call fails they
 * run on, and a host may let them see `cwd`, the umask and the actions' work
 * meanwhile (unkernel does not). Nothing else runs in this program first: flush
 * stdio's buffers before.
 */
PP_IMPORT("exec") int32_t pp_exec(const struct pp_spawn *);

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
enum { PP_COREDUMP = 1 };
struct pp_status {
	int32_t pid;     /* 0: all of this is 0 */
	uint32_t state;  /* PP_EXITED ... */
	uint32_t value;  /* PP_EXITED: the exit code (0 to 255); PP_KILLED, PP_STOPPED: the signal; else 0 */
	uint32_t detail; /* PP_KILLED: PP_COREDUMP if it left a core dump; bits not defined here may be set later */
	/*
	 * The CPU time (ns) that it and the children it waited for took so far, in
	 * the program and in the system for it. unkernel: of a child that is a wasm
	 * program too, without the program's own computation (pp_getrusage()).
	 */
	uint64_t user, system;
};
_Static_assert(sizeof(struct pp_status) == 32 && __builtin_offsetof(struct pp_status, user) == 16, "layout");
PP_IMPORT("wait") int32_t pp_wait(int32_t pid, uint32_t flags, struct pp_status *, uint32_t size, uint32_t *known);
/* Sends a signal (0: none, only checks) to a process, or as kill() to a group: 0 this process's, -1 all it may, less than -1 the group -pid. */
PP_IMPORT("kill") int32_t pp_kill(int32_t pid, uint32_t signal);
/*
 * Sends a signal (0: none, only checks) and a number with it to one process, as
 * sigqueue(): EINVAL for a `pid` that is not greater than 0, EAGAIN when too many wait
 * there. Those from PP_LIMIT_SIGRTMIN to PP_LIMIT_SIGRTMAX are queued: each one
 * sent arrives, in its order. Of another signal, one that comes while the same is
 * not taken yet may be dropped with its number.
 */
PP_IMPORT("sigqueue") int32_t pp_sigqueue(int32_t pid, uint32_t signal, int32_t value);

/*
 * CPU time (ns) so far, of this process with all its threads, or of its children
 * that ended and were waited for, with theirs. unkernel: the program's
 * computation is `user`, by the same clock as WASI's
 * __WASI_CLOCKID_PROCESS_CPUTIME_ID, and the work of its calls is `system`. Of a
 * child that is a wasm program only the calls' work is known, all of it.
 */
enum { PP_RUSAGE_SELF = 0, PP_RUSAGE_CHILDREN = 1 };
struct pp_rusage {
	uint64_t user, system;
};
_Static_assert(sizeof(struct pp_rusage) == 16, "layout");
PP_IMPORT("getrusage") int32_t pp_getrusage(uint32_t who, struct pp_rusage *, uint32_t size, uint32_t *known);

/*
 * The limits of the process: `soft` is the one that acts, `hard` how far soft may
 * be raised. EINVAL for a soft one above the hard one, EPERM to raise the hard one
 * without the privilege. Children and pp_exec()'s program have them too.
 * A host may be unable to hold this program itself to a limit, as what runs it has
 * needs of its own: then the limit is what pp_getrlimit() tells, and acts on
 * children and pp_exec()'s program only ("setrlimit.self"). unkernel: so are
 * all but PP_RLIMIT_CORE and PP_RLIMIT_FSIZE; and with a PP_RLIMIT_NOFILE below
 * 1024 a child that is a wasm program may not start (exit status 126). An exec that
 * failed late, for what is in the file, may leave this program itself held to
 * the hard limits.
 *
 * PP_RLIMIT_FSIZE holds for each call that writes or that makes a file longer:
 * WASI's (fd_write, fd_pwrite, fd_filestat_set_size, fd_allocate) and
 * posix_fs_v0's pf_truncate(). A write that starts below the limit ends there,
 * and is short; one that starts at it or above is refused, also inside of a
 * file that is longer already. A new length above the limit is refused if the
 * file is shorter than that; a longer file may be cut to it. What is refused is
 * EFBIG and changes nothing, and SIGXFSZ comes (PP_SI_OTHER), which ends a
 * program that neither ignores nor catches it.
 */
enum {
	PP_RLIMIT_CORE = 0,   /* bytes of a core dump */
	PP_RLIMIT_CPU = 1,    /* seconds of CPU time, then SIGXCPU */
	PP_RLIMIT_DATA = 2,   /* bytes of data */
	PP_RLIMIT_FSIZE = 3,  /* bytes of a file that is written or made longer, then SIGXFSZ, and EFBIG if that is ignored or caught */
	PP_RLIMIT_NOFILE = 4, /* the highest descriptor, plus 1 */
	PP_RLIMIT_STACK = 5,  /* bytes of the first thread's stack */
	PP_RLIMIT_AS = 6,     /* bytes of memory in all */
};
#define PP_RLIM_INFINITY (~0ull) /* none */
PP_IMPORT("getrlimit") int32_t pp_getrlimit(uint32_t which, uint64_t *soft, uint64_t *hard);
PP_IMPORT("setrlimit") int32_t pp_setrlimit(uint32_t which, uint64_t soft, uint64_t hard);

/*
 * The nice value, from -20 (served first) to 19, of a process, of a process
 * group (the lowest in it) or of a user's processes (the same); a `who` of 0 is this
 * program's. A value beyond the ends is set to the nearest. ESRCH for none
 * such, EACCES for a lower value without the privilege, EPERM for another
 * user's process. New children have this program's. unkernel: it acts on the
 * program's calls and on children, not on its own computation, and in a program with
 * threads a `who` of 0 is the calling thread alone.
 */
enum { PP_PRIO_PROCESS = 0, PP_PRIO_PGRP = 1, PP_PRIO_USER = 2 };
PP_IMPORT("getpriority") int32_t pp_getpriority(uint32_t which, uint32_t who, int32_t *nice);
PP_IMPORT("setpriority") int32_t pp_setpriority(uint32_t which, uint32_t who, int32_t nice);

/*
 * What a signal does. A caught one is noted until pp_sigtake() takes it: a
 * handler cannot run in the middle of the program. It also ends one call
 * that would wait with EINTR, the one that waits or the next, WASI's calls
 * too. Later calls wait again, so look for signals after an EINTR. In a
 * program with threads, count on this for calls of the main one alone (unkernel
 * ends no others).
 * With SIGCHLD ignored, children that end are forgotten by themselves: a
 * pp_wait() waits until there are none left, and is ECHILD.
 * EINVAL for what cannot be: SIGKILL and SIGSTOP always keep their default,
 * and a host may have others that do ("sigaction.fault"; unkernel: those of a
 * fault, as SIGSEGV, and SIGSYS). So it is on every host for the numbers from 32
 * to below PP_LIMIT_SIGRTMIN, which C libraries keep for themselves: they are no
 * signals of a program's, and have no effect in a mask. Do not send them (unkernel:
 * pp_kill() and pp_sigqueue() do, and they may end the process that gets one).
 */
enum { PP_SIG_DFL, PP_SIG_IGN, PP_SIG_CATCH };
#define PP_SIGBIT(n) (1ull << ((n) - 1))
#define PP_SIG_ALL (~0ull)
PP_IMPORT("sigaction") int32_t pp_sigaction(uint32_t signal, uint32_t how);
/*
 * Which signals are held back from this thread, as pthread_sigmask(): `old` gets
 * its mask before. A blocked signal does nothing, not its default either, and
 * is not noted, until it is unblocked in a thread. A program starts with those
 * blocked that it inherited, and a thread with its creator's. SIGKILL and
 * SIGSTOP are never blocked, without an error.
 */
enum { PP_SIG_BLOCK, PP_SIG_UNBLOCK, PP_SIG_SETMASK };
PP_IMPORT("sigmask") int32_t pp_sigmask(uint32_t how, uint64_t set, uint64_t *old);
/* Takes the caught signals in `mask` (PP_SIGBIT()s, or PP_SIG_ALL): `taken` gets them (0: none came); the others stay. */
PP_IMPORT("sigtake") int32_t pp_sigtake(uint64_t mask, uint64_t *taken);
/*
 * A new descriptor that is readable while any caught signal is not taken,
 * for poll_oneoff in any thread. Only taking them all (pp_sigtake(),
 * pp_sigwait()) makes it unreadable: do not read or write it. Close it as any other.
 */
PP_IMPORT("sigfd") int32_t pp_sigfd(int32_t *fd);
/*
 * Takes one caught signal in `mask` with what is known of it: the lowest
 * number first, of one number the oldest. It waits `timeout` ns for one (0:
 * not at all, PP_SIG_FOREVER: without an end), then EAGAIN. EINTR for a caught signal
 * outside of `mask`, by the rule above.
 *
 * More of a real-time signal that came stay for the next call, and pp_sigtake()
 * takes all of them at once. So does a program that needs no details use that
 * one, and this one to wait for some signals while others stay: for these
 * pp_sigfd() would be readable all the time. The host keeps as many real-time
 * signals as PP_LIMIT_SIGQUEUE says; one of a number that is there already is lost
 * beyond that. Other signals are kept once each, with the first one's details.
 * unkernel: a thread that is not the main one looks every 20 ms.
 */
enum {
	/*
	 * The system, or not known: a terminal's signals, SIGXFSZ and SIGXCPU for a
	 * limit, SIGPIPE for a write that nobody can read. A host whose kernel tells
	 * those of the last kinds as the program's own kill() gives this all the same.
	 */
	PP_SI_OTHER = 0,
	PP_SI_USER = 1,  /* pp_kill() */
	PP_SI_QUEUE = 2, /* pp_sigqueue(): `value` */
	PP_SI_TIMER = 3, /* pp_alarm() */
	PP_SI_CHILD = 4, /* a child ended, stopped or goes on: pp_wait(), until there are no more, as one SIGCHLD may stand for several */
};
struct pp_siginfo {
	uint32_t signal;
	uint32_t code; /* PP_SI_USER ...; take one that is not defined here as PP_SI_OTHER */
	int32_t pid;   /* PP_SI_USER, PP_SI_QUEUE: who sent it, PP_SI_CHILD: the child; 0: not known, and with the other codes */
	uint32_t uid;  /* ... and its real user id; 0 with a pid of 0 */
	int32_t value; /* PP_SI_QUEUE only, else 0 */
};
_Static_assert(sizeof(struct pp_siginfo) == 20, "layout");
#define PP_SIG_FOREVER (~0ull)
PP_IMPORT("sigwait") int32_t pp_sigwait(uint64_t mask, uint64_t timeout, struct pp_siginfo *, uint32_t size, uint32_t *known);
/*
 * SIGALRM to this process in `ns`, then every `interval` ns (0: once), in place
 * of the alarm there was; with `ns` 0 there is none any more. PP_ALARM_KEEP
 * leaves it as it is. `old` gets what was left of the one before (0: there was
 * none), and its interval. The time is real time. It may be rounded up
 * (unkernel: to 1 us). A child has none, pp_exec()'s program this one. Not
 * caught or ignored, SIGALRM ends the program.
 */
#define PP_ALARM_KEEP (~0ull)
PP_IMPORT("alarm") int32_t pp_alarm(uint64_t ns, uint64_t interval, uint64_t old[2]);

/*
 * A pipe: fds[0] is its reading end, fds[1] its writing end. `flags` is 0, or
 * PP_NONBLOCK (one of PP_OPEN's flags): both are non-blocking. There is no flag
 * for what children get: neither end is passed on (pp_spawn()).
 */
PP_IMPORT("pipe") int32_t pp_pipe(int32_t fds[2], uint32_t flags);
/*
 * The same open file at the lowest free descriptor from `min` on (EINVAL for a
 * negative one, or more than there may be), or at `to`, whose file is closed
 * first (nothing happens when they are the same).
 */
PP_IMPORT("dup") int32_t pp_dup(int32_t fd, int32_t min, int32_t *to);
PP_IMPORT("dup2") int32_t pp_dup2(int32_t fd, int32_t to);
#endif
