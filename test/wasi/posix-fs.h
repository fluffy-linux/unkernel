/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * File modes, owners, access, file systems and FIFOs for a wasm32-wasi
 * program (import module "posix_fs_v0"): what POSIX has and WASI preview 1
 * lacks. This file is the module's specification. It needs nothing from the
 * host but what POSIX says, so that any WASI runtime could provide it;
 * unkernel's serveWasiPrograms() does.
 *
 * - Conventions are preview 1's: a function returns a WASI errno (0, or the
 *   number that wasi-libc's <errno.h> has), and its result goes to a pointer,
 *   written only on success. A pointer outside the memory, or NULL, is
 *   EFAULT, before anything was done. Flags and mode bits that are not
 *   defined here are EINVAL. Structs are laid out as wasm32's.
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
 *   started in, and a child starts in. It is the same directory that
 *   posix_proc_v0's pp_start_cwd() names and that AT_FDCWD means in
 *   unkernel_linux_v0's system calls, also after one of those (chdir) changed
 *   it. wasi-libc's chdir() does not change it: that one is libc's own, which
 *   only libc's calls know.
 *
 * Symbolic links: each function here that takes a path follows one that the
 * path ends in, unless told otherwise. Two can be told, with PF_NOFOLLOW:
 * pf_stat() (then POSIX's lstat()) and pf_chown() (lchown()). pf_chmod(),
 * pf_access() and pf_statvfs() always follow. pf_mkfifo() makes a new name,
 * so a link there is EEXIST, wherever it leads. Links in the middle of a path
 * are always followed.
 *
 * v0 may still change: build a program with the header of the host's version.
 */
#ifndef POSIX_FS_H
#define POSIX_FS_H
#include <stdint.h>

#define PF_IMPORT(name) __attribute__((import_module("posix_fs_v0"), import_name(name)))

/* A `dirfd`: the working directory (above). The number is wasi-libc's AT_FDCWD. Any other negative one is EBADF. */
#define PF_CWD (-2)

/* Flags. Each function says which it takes. */
enum {
	PF_NOFOLLOW = 1,  /* the symbolic link itself, not what it leads to (wasi-libc's AT_SYMLINK_NOFOLLOW) */
	PF_EFFECTIVE = 8, /* with the effective user and group (AT_EACCESS, which is 0 in wasi-libc) */
};

struct pf_stat {
	uint64_t dev, ino;           /* the file: the same numbers as in preview 1's filestat */
	uint32_t mode;               /* its type (S_IFMT) and permission bits, with S_ISUID, S_ISGID and S_ISVTX */
	uint32_t uid, gid;
	uint32_t blksize;            /* a good size for reads and writes */
	uint64_t nlink;
	uint64_t rdev;               /* S_IFCHR, S_IFBLK: which device, a number to compare only */
	uint64_t size;               /* bytes */
	uint64_t blocks;             /* what it takes, in units of 512 bytes */
	int64_t atim, mtim, ctim;    /* ns since 1970 (negative: before it) */
	int64_t birthtim;            /* when it was made, as those; 0: unknown */
};
_Static_assert(sizeof(struct pf_stat) == 96, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, mode) == 16 && __builtin_offsetof(struct pf_stat, nlink) == 32, "layout");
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
};
_Static_assert(sizeof(struct pf_statvfs) == 72 && __builtin_offsetof(struct pf_statvfs, flags) == 64, "layout");
PF_IMPORT("statvfs") int32_t pf_statvfs(int32_t dirfd, const char *path, struct pf_statvfs *);
PF_IMPORT("fstatvfs") int32_t pf_fstatvfs(int32_t fd, struct pf_statvfs *);

/* Makes a FIFO with the permission bits `mode` (0777), less the umask. */
PF_IMPORT("mkfifo") int32_t pf_mkfifo(int32_t dirfd, const char *path, uint32_t mode);
#endif
