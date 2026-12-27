/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * File modes, owners, access, file systems, FIFOs and record locks for a
 * wasm32-wasi program (import module "posix_fs_v0"): what POSIX has and WASI
 * preview 1 lacks. This file is the module's specification. It needs nothing
 * from the host but what POSIX says, so that any WASI runtime could provide
 * it; unkernel's serveWasiPrograms() does.
 *
 * - Conventions are preview 1's: a function returns a WASI errno (0, or the
 *   number that wasi-libc's <errno.h> has), and its result goes to a pointer,
 *   written only on success. Structs are laid out as wasm32's.
 * - A host that provides this module gives a program every function that it
 *   imports from it. One that the host does not have, or has never heard of,
 *   returns ENOSYS and does nothing: such a program runs, and can do without.
 *   pf_has() tells before a call.
 * - Errors are looked for in this order. First the pointers, each of them:
 *   one that is NULL, or to something that is not all in the memory, is
 *   EFAULT; a path's is when the memory ends before its NUL and before 4096
 *   bytes of it. Then flags, mode bits, commands and other values that are
 *   not defined here: EINVAL. Nothing was done yet. Then the call's own, in
 *   no order: a descriptor that is not open, a path that is too long, no
 *   such file.
 * - Descriptors are WASI's: the same numbers, in one set. One that is not
 *   open, or that is the host's own, is EBADF.
 * - Modes are those of wasi-libc's <sys/stat.h>: S_IFMT and the S_IF* types
 *   (S_IFIFO and S_IFSOCK too), S_ISUID, S_ISGID, S_ISVTX and the permission
 *   bits. pf_access()'s are its <unistd.h>'s: R_OK, W_OK, X_OK, F_OK.
 * - What the program may do is what its host lets it: EPERM, EACCES.
 *
 * Paths end with a NUL and are at most 4095 bytes long (ENAMETOOLONG). An
 * empty one is ENOENT. Each comes with a `dirfd`:
 * - A path that starts with "/" is from the root directory, and `dirfd` is
 *   not looked at.
 * - Any other is from the directory that `dirfd` is open on (ENOTDIR if it is
 *   none), as in preview 1's path_* calls with that descriptor: with a
 *   preopened directory and the path that wasi-libc makes for it, both reach
 *   the same file. ".." may lead out of the directory.
 * - PF_CWD as `dirfd` is the process's working directory: the one it was
 *   started in, until posix_proc_v0's pp_chdir() or pp_fchdir() sets another.
 *   That module says what else goes by it. wasi-libc's chdir() does not change
 *   it: that one is libc's own, which only libc's calls know.
 *   unkernel: AT_FDCWD in unkernel_linux_v0's system calls is the same one.
 *
 * Symbolic links: each function here that takes a path follows one that the
 * path ends in, unless told otherwise. Three can be told, with PF_NOFOLLOW:
 * pf_stat() (then POSIX's lstat()) and pf_chown() (lchown()); pf_open() with
 * it refuses a link. pf_chmod(), pf_access() and pf_statvfs() always follow.
 * pf_mkfifo() and pf_mkdir() make a new name, so a link there is EEXIST,
 * wherever it leads. Links in the middle of a path are always followed.
 *
 * v0 may still change: build a program with the header of the host's version.
 */
#ifndef POSIX_FS_H
#define POSIX_FS_H
#include <stdint.h>

#define PF_IMPORT(name) __attribute__((import_module("posix_fs_v0"), import_name(name)))

/*
 * Does the host have `name`? `has` gets 1 or 0. A name is
 * - a function's import name, as "stat";
 * - a constant's name in this header, as "PF_SETLKW": the host takes it, or
 *   gives it, where the header says so;
 * - a property, as "lock.deadlock": what some hosts do and others do not. They
 *   are "lock.deadlock" (PF_SETLKW is EDEADLK for a wait that would never end),
 *   "lock.woken" (one that waits has the lock as soon as it is free) and
 *   "open.interrupted" (a caught signal ends pf_open()'s wait for a FIFO's
 *   other end). unkernel has none of them.
 * 0 also for a name that the host has never heard of. 1 is not a promise that
 * a call succeeds. The answers do not change while the program runs.
 *
 * ENOSYS: the host is older than this function. Ask nothing then, and assume
 * the base set: the functions stat, fstat, chmod, fchmod, chown, fchown,
 * access, umask, statvfs, fstatvfs, mkfifo, mkdir, open and lock, with the
 * constants PF_CWD, PF_KEEP, PF_READ to PF_EFFECTIVE, PF_RDONLY, PF_NOSUID,
 * PF_GETLK to PF_SETLKW and PF_RDLCK to PF_UNLCK, but no property. Everything
 * else, now and later, is outside of it.
 */
PF_IMPORT("has") int32_t pf_has(const char *name, uint32_t *has);

/* A `dirfd`: the working directory (above). The number is wasi-libc's AT_FDCWD. Any other negative one is EBADF. */
#define PF_CWD (-2)

/*
 * Flags. Each function says which it takes. They are one set, not wasi-libc's
 * O_* and AT_*, whose numbers overlap; the first six are those of
 * posix_proc_v0's PP_OPEN.
 */
enum {
	PF_READ = 1,
	PF_WRITE = 2,
	PF_CREATE = 4,      /* make the file if there is none */
	PF_EXCL = 8,        /* with PF_CREATE: EEXIST if there is one, or a symbolic link */
	PF_TRUNC = 16,      /* with PF_WRITE: empty it */
	PF_APPEND = 32,     /* each write goes to its end */
	PF_DIRECTORY = 64,  /* ENOTDIR if it is no directory */
	PF_NOFOLLOW = 128,  /* a symbolic link itself, not what it leads to */
	PF_NONBLOCK = 256,  /* neither the opening nor reads and writes wait: EAGAIN */
	PF_EFFECTIVE = 512, /* with the effective user and group */
};

struct pf_stat {
	uint64_t dev, ino;           /* the file: the same numbers as in preview 1's filestat, to compare only */
	uint32_t mode;               /* its type (S_IFMT) and permission bits, with S_ISUID, S_ISGID and S_ISVTX */
	uint32_t uid, gid;
	uint32_t blksize;            /* a good size for reads and writes */
	uint64_t nlink;
	uint32_t rdev_major;         /* S_IFCHR, S_IFBLK: which device, as `ls -l` shows it; else 0, 0. */
	uint32_t rdev_minor;         /* Of a host whose devices have one number: 0 and that */
	uint64_t size;               /* bytes */
	uint64_t blocks;             /* what it takes, in units of 512 bytes */
	int64_t atim, mtim, ctim;    /* ns since 1970 (negative: before it) */
	int64_t birthtim;            /* when it was made, as those; 0: unknown */
};
_Static_assert(sizeof(struct pf_stat) == 96, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, mode) == 16 && __builtin_offsetof(struct pf_stat, nlink) == 32, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, rdev_major) == 40 && __builtin_offsetof(struct pf_stat, size) == 48, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, atim) == 64 && __builtin_offsetof(struct pf_stat, birthtim) == 88, "layout");
/* `flags`: 0 or PF_NOFOLLOW. */
PF_IMPORT("stat") int32_t pf_stat(int32_t dirfd, const char *path, uint32_t flags, struct pf_stat *);
PF_IMPORT("fstat") int32_t pf_fstat(int32_t fd, struct pf_stat *);

/*
 * Sets the permission bits, S_ISUID, S_ISGID and S_ISVTX to those in `mode`
 * (07777; the file type is not part of it: EINVAL).
 */
PF_IMPORT("chmod") int32_t pf_chmod(int32_t dirfd, const char *path, uint32_t mode);
PF_IMPORT("fchmod") int32_t pf_fchmod(int32_t fd, uint32_t mode);

/* Sets the owner and group; PF_KEEP leaves one as it is. `flags`: 0 or PF_NOFOLLOW. */
#define PF_KEEP UINT32_MAX /* POSIX's (uid_t)-1 */
PF_IMPORT("chown") int32_t pf_chown(int32_t dirfd, const char *path, uint32_t uid, uint32_t gid, uint32_t flags);
PF_IMPORT("fchown") int32_t pf_fchown(int32_t fd, uint32_t uid, uint32_t gid);

/*
 * May the program do all of `mode` (R_OK, W_OK, X_OK) to the file, or with
 * F_OK, is it there? 0, or why not (EACCES, EROFS, ENOENT). As POSIX's
 * access(), for the real user and group, unless `flags` is PF_EFFECTIVE.
 */
PF_IMPORT("access") int32_t pf_access(int32_t dirfd, const char *path, uint32_t mode, uint32_t flags);

/*
 * Sets the permission bits (0777) that a new file does not get, however it is
 * made (WASI's calls and these), in this program and the children it starts
 * from then on. `old` gets those before.
 */
PF_IMPORT("umask") int32_t pf_umask(uint32_t mask, uint32_t *old);

/* The file system that a file is on. What a host does not know is 0. */
enum { PF_RDONLY = 1, PF_NOSUID = 2 }; /* wasi-libc's ST_RDONLY and ST_NOSUID */
struct pf_statvfs {
	uint32_t bsize, frsize;         /* bytes: a good size for reads and writes, and the unit of the next three */
	uint64_t blocks, bfree, bavail; /* all, the free ones, and those free to an ordinary user */
	uint64_t files, ffree, favail;  /* the same of files (inodes) */
	uint64_t fsid;
	uint32_t flags;                 /* PF_RDONLY, PF_NOSUID */
	uint32_t namemax;               /* the longest file name, in bytes */
	/*
	 * Its kind, by the host's own name for it, as "tmpfs", with NULs after it
	 * (a longer one is cut to 15 bytes); "" if unknown. To show, or to compare
	 * with names of hosts that the program knows: POSIX has none, and two
	 * hosts may differ. Kinds that the host does not tell apart have one name
	 * (unkernel: ext2 and ext3 are "ext4", FAT is "vfat", all of FUSE "fuse").
	 */
	char type[16];
};
_Static_assert(sizeof(struct pf_statvfs) == 88 && __builtin_offsetof(struct pf_statvfs, flags) == 64 && __builtin_offsetof(struct pf_statvfs, type) == 72, "layout");
PF_IMPORT("statvfs") int32_t pf_statvfs(int32_t dirfd, const char *path, struct pf_statvfs *);
PF_IMPORT("fstatvfs") int32_t pf_fstatvfs(int32_t fd, struct pf_statvfs *);

/* Makes a FIFO with the permission bits `mode` (0777), less the umask. */
PF_IMPORT("mkfifo") int32_t pf_mkfifo(int32_t dirfd, const char *path, uint32_t mode);
/* Makes a directory in the same way; preview 1's path_create_directory has no mode. For S_ISVTX and the like, pf_chmod() after it. */
PF_IMPORT("mkdir") int32_t pf_mkdir(int32_t dirfd, const char *path, uint32_t mode);

/*
 * Opens a file as open(), for what preview 1's path_open has not: the
 * permission bits `mode` (0777, less the umask) of a new file. `fd` gets the
 * lowest free descriptor. It is as one from path_open, for all of WASI's
 * calls and in what a child gets of it: nothing (posix-proc.h).
 *
 * `flags`: PF_READ, PF_WRITE or both, and any of PF_CREATE to PF_NONBLOCK.
 * EINVAL for what POSIX leaves open: PF_EXCL without PF_CREATE, PF_TRUNC
 * without PF_WRITE, PF_CREATE with PF_DIRECTORY. `mode` is not looked at
 * without PF_CREATE.
 *
 * With PF_NOFOLLOW, a path that ends in a symbolic link is ELOOP (with
 * PF_DIRECTORY it may be ENOTDIR). A FIFO's opening waits for the other end;
 * with PF_NONBLOCK it does not, and one to write that nobody reads is ENXIO.
 * unkernel: a caught signal does not end that wait. Whether a terminal
 * becomes the program's controlling one is the host's, as with path_open
 * (unkernel: for a session's leader that has none).
 */
PF_IMPORT("open") int32_t pf_open(int32_t dirfd, const char *path, uint32_t flags, uint32_t mode, int32_t *fd);

/*
 * Record locks, as fcntl()'s F_GETLK, F_SETLK and F_SETLKW: advice between
 * processes, on ranges of a file's bytes, which need not be there. A range
 * has any number of readers' locks or one writer's.
 *
 * A lock is the process's, not the descriptor's: its own locks are never in
 * its way (a new one replaces them where they meet), its threads share them,
 * and a child has none of them. They end with PF_UNLCK, with the process, and
 * all of the process's on a file as soon as it closes any descriptor of that
 * file, also one that was not used to lock. So pp_exec() drops them, unless
 * the only descriptors of the file are at 0, 1 or 2; with file actions it
 * may drop those too.
 */
enum {
	/*
	 * What is in the way of the lock (PF_RDLCK or PF_WRLCK; `type` is EINVAL
	 * if PF_UNLCK)? If nothing, `type` gets PF_UNLCK, and the rest stays.
	 * Else the struct gets one such lock, with SEEK_SET, and in `pid` its
	 * process, or 0 or less if the host cannot tell one.
	 */
	PF_GETLK = 0,
	PF_SETLK = 1,  /* sets or ends a lock: EAGAIN if another process's is in the way */
	/*
	 * Waits until none is. EINTR for a caught signal, EDEADLK where the host
	 * sees that it would never end. unkernel: it does not, so that wait goes
	 * on; and a waiting call looks again every 20 ms at most, so it can have
	 * the lock that late, and those that wait are not served in order.
	 */
	PF_SETLKW = 2,
};
enum { PF_RDLCK = 0, PF_WRLCK = 1, PF_UNLCK = 2 };
struct pf_lock {
	uint32_t type;      /* PF_RDLCK (`fd` is open to read, else EBADF), PF_WRLCK (to write), PF_UNLCK */
	uint32_t whence;    /* what `start` is from: wasi-libc's SEEK_SET, SEEK_CUR or SEEK_END */
	int64_t start, len; /* bytes; `len` 0: to the end, however far the file grows; less than 0: those before `start` */
	int32_t pid;        /* PF_GETLK's result only */
};
_Static_assert(sizeof(struct pf_lock) == 32 && __builtin_offsetof(struct pf_lock, start) == 8 && __builtin_offsetof(struct pf_lock, pid) == 24, "layout");
PF_IMPORT("lock") int32_t pf_lock(int32_t fd, uint32_t cmd, struct pf_lock *);
#endif
