/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * File modes, owners, access, file systems, FIFOs, locks and paths from the
 * working directory for a wasm32-wasi program (import module "posix_fs_v0"):
 * what POSIX has and WASI preview 1 lacks. This file is the module's
 * specification. It needs nothing from the host but what POSIX says, so that
 * any WASI runtime could provide it; unkernel's serveWasiPrograms() does. What
 * "unkernel:" precedes is said of that host only.
 *
 * - Conventions are preview 1's: a function returns a WASI errno (0, or the
 *   number that wasi-libc's <errno.h> has), and its result goes to a pointer,
 *   written only on success. Structs are laid out as wasm32's.
 * - A host that provides this module gives a program every function that it
 *   imports from it. One that the host does not have, or has never heard of,
 *   returns ENOSYS and does nothing: such a program runs, and can do without.
 *   pf_has() tells before a call.
 * - So does every function of a module like this one that the host does not
 *   have at all: one whose name is posix_NAME_vN (NAME of a-z, 0-9 and _, N a
 *   number). A program can import one that it can do without, and ask first with
 *   pf_has("posix_NAME_vN"). It changes nothing else for the program. This goes for
 *   functions; what else a program imports there may keep it from starting.
 * - A result struct that may get more fields is passed with its size
 *   (sizeof(the struct)): the host writes the fields that it knows and that fit,
 *   makes the rest of the given size 0, and reports in `known` how many bytes it
 *   knows. Fields are only ever added at the end. So a field whose end is
 *   beyond `known` is 0 because the host does not have it. A size that cuts a
 *   field in two leaves that one undefined; with size 0 the struct may be NULL.
 * - A struct that the program fills in is passed with its size too. Bytes
 *   beyond those that the host knows must be 0, else EINVAL: the program asks
 *   for what this host cannot do. Those that a program of an older header does
 *   not have count as 0, which in a field that is added means what was done
 *   before it was there. A size below that of the struct in this first version
 *   is EINVAL.
 * - No struct has padding without a name. A field called `zero` is 0, also in a
 *   struct that the program fills in (else EINVAL), and stays that for ever: what
 *   is added later goes elsewhere. So fill the whole of a struct, as
 *   `= { ... }` does.
 * - Errors are looked for in this order. First the pointers, each of them:
 *   one that is NULL where that is not said to mean something, or to something
 *   that is not all in the memory, is EFAULT (a buffer of length 0 may be NULL);
 *   a path's is when the memory ends before its NUL and before
 *   PF_PATH_MAX (pf_pathconf()) bytes of it. Then flags, mode bits, commands and other values that are
 *   not defined here: EINVAL. Nothing was done yet. Then the call's own, in
 *   no order: a descriptor that is not open, a path that is too long, no
 *   such file.
 * - Descriptors are WASI's: the same numbers, in one set. One that is not
 *   open is EBADF.
 * - Modes are those of wasi-libc's <sys/stat.h>: S_IFMT and the S_IF* types
 *   (S_IFIFO and S_IFSOCK too), S_ISUID, S_ISGID, S_ISVTX and the permission
 *   bits. pf_access()'s are its <unistd.h>'s: R_OK, W_OK, X_OK, F_OK.
 * - What the program may do is what its host lets it: EPERM, EACCES.
 *
 * Paths end with a NUL and take at most PF_PATH_MAX bytes with it, a name in
 * them at most PF_NAME_MAX (ENAMETOOLONG; pf_pathconf() tells both). An empty
 * one is ENOENT. Each comes with a `dirfd`:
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
 * So a path is the host's name for the file, not one inside of a directory
 * that was preopened: "/" is the host's root for this program, whatever is
 * preopened, and ".." may lead anywhere. A runtime that confines a program to
 * what it preopened has to decide about that. It may provide this module and
 * refuse: a call with a path that leads out of what the program was given, or
 * with PF_CWD where there is no working directory, is ENOTCAPABLE (76), as is
 * a call on a descriptor without the right that it needs. That comes after
 * EFAULT and EINVAL and before the call's own errors, whether there is such a
 * file or not, and nothing was done. What such a runtime may not do is to find
 * another file than the one named: "/x" is never the "x" of a preopened
 * directory that has another name than "/". EACCES and EPERM are for what the
 * host's own rules forbid. pf_has() of "path.unconfined" tells whether a host
 * never refuses so. unkernel: it confines nothing; the program can reach what
 * its user can.
 *
 * WASI's own paths: importing this module (or posix_proc_v0) also settles what
 * preview 1's path_* calls mean, in all of the program. With the descriptor of
 * a directory preopened as "/", a path is from the host's root and nothing
 * else: "etc/x" is "/etc/x", whatever the working directory is and has, and
 * the descriptor itself is the root (fd_readdir). So an absolute path less its
 * leading "/", which is what wasi-libc passes, reaches the same file as the
 * whole path does here. The host may not guess that a working directory was
 * meant (unkernel: it does for a program that imports neither, as that one
 * cannot know its own). wasi-libc makes a relative path absolute with its own
 * chdir(); call that with pp_getcwd()'s, or pass such a path here with PF_CWD.
 *
 * The preopened directory is at the lowest descriptor from 3 on that the
 * program did not inherit open. Those below it are what they were in its
 * parent. For them fd_prestat_get succeeds with a type that is not a directory's
 * (1, where that is 0), and fd_prestat_dir_name with a name of their own, "fd:3"
 * and so on: the start_info of posix_proc_v0 says why, and names the
 * directory's descriptor too. So find it as wasi-libc does: fd_prestat_get from 3
 * on, past other types, until one is EBADF.
 *
 * Symbolic links: each function here that takes a path follows one that the
 * path ends in, unless told otherwise. Those with `flags` that take
 * PF_NOFOLLOW can be told: pf_stat() (then POSIX's lstat()), pf_chown()
 * (lchown()), pf_utimens() and pf_link(); pf_open() with it refuses a link.
 * What makes a new name (pf_mkfifo(), pf_mkdir(), pf_symlink(), pf_link()'s
 * second path) finds a link there to be EEXIST, wherever it leads, and
 * pf_unlink(), pf_rename() and pf_readlink() are always about the link itself.
 * Links in the middle of a path are always followed.
 *
 * Not here, as WASI has it: fsync() and fdatasync() (fd_sync, fd_datasync),
 * ftruncate(), reading a directory. Nor sync(), which is about the host's
 * other files: POSIX lets it return before anything is written, and a host
 * writes by itself. Nor device nodes: POSIX's mknod() is portable for FIFOs
 * only, which pf_mkfifo() makes, and what a device's number means is each
 * host's own affair.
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
 * - a constant's name in this header, as "PF_LOCK_OFD": the host takes it, or
 *   gives it, where the header says so;
 * - a property, as "lock.deadlock": what some hosts do and others do not. They
 *   are "path.unconfined" (no path is refused with ENOTCAPABLE, above),
 *   "lock.deadlock" (PF_LOCK_WAIT is EDEADLK for a wait that would never end,
 *   but with PF_LOCK_OFD), "lock.woken" (one that waits has the lock as soon as it is free) and
 *   "open.interrupted" (a caught signal ends pf_open()'s wait for a FIFO's
 *   other end). unkernel has the first only.
 * - an import module's name, as "posix_proc_v0" or "wasi_snapshot_preview1":
 *   the host gives a program functions of that module. This goes for every
 *   module that it has, this one, WASI's and any other of its own alike, but not
 *   for one whose functions would all be ENOSYS because the host lacks it
 *   (above): what a module that is there answers is not looked at. "wasi", whose
 *   thread-spawn is wasi-threads', is 1 only where the host can start threads.
 *   unkernel: so are "wasi_unstable", "unkernel_linux_v0" and what its embedder
 *   adds (serveWasiPrograms()'s `imports`) 1, and "env", which has a memory and no
 *   function, is 0; "wasi" is 0 where requests are messages (no
 *   SharedArrayBuffer).
 * 0 also for a name that the host has never heard of. 1 is not a promise that
 * a call succeeds. The answers do not change while the program runs.
 *
 * ENOSYS: the host is older than this function. Ask nothing then, and assume
 * the base set: the functions stat, fstat, chmod, fchmod, chown, fchown,
 * access, umask, statvfs, fstatvfs, mkfifo, mkdir, open, lock and getlock, with
 * the constants PF_CWD, PF_KEEP, PF_READ to PF_EFFECTIVE, PF_RDONLY, PF_NOSUID,
 * PF_LOCK_WAIT and PF_RDLCK to PF_UNLCK, but no property. Everything
 * else, now and later, is outside of it.
 */
PF_IMPORT("has") int32_t pf_has(const char *name, uint32_t *has);

/* A `dirfd`: the working directory (above). The number is wasi-libc's AT_FDCWD. Any other negative one is EBADF. */
#define PF_CWD (-2)

/*
 * Flags. Each function says which it takes. They are one set, not wasi-libc's
 * O_* and AT_*, whose numbers overlap; those that pf_open() takes are
 * posix_proc_v0's PP_OPEN's too, by the names PP_READ to PP_NOCTTY.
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
	PF_DSYNC = 1024,    /* a write returns once its data is stored, and what is needed to read it again (O_DSYNC) */
	PF_SYNC = 2048,     /* ... and all else of the file, such as its times (O_SYNC); PF_DSYNC beside it adds nothing */
	PF_NOCTTY = 4096,   /* a terminal does not become the program's controlling one */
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
	int64_t atim, mtim, ctim;    /* ns since 1970 (negative: before it); the nearest that fits, for years before 1678 or after 2262 */
	int64_t birthtim;            /* when it was made, as those; 0: unknown */
};
_Static_assert(sizeof(struct pf_stat) == 96, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, mode) == 16 && __builtin_offsetof(struct pf_stat, nlink) == 32, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, rdev_major) == 40 && __builtin_offsetof(struct pf_stat, size) == 48, "layout");
_Static_assert(__builtin_offsetof(struct pf_stat, atim) == 64 && __builtin_offsetof(struct pf_stat, birthtim) == 88, "layout");
/* `flags`: 0 or PF_NOFOLLOW. */
PF_IMPORT("stat") int32_t pf_stat(int32_t dirfd, const char *path, uint32_t flags, struct pf_stat *, uint32_t size, uint32_t *known);
PF_IMPORT("fstat") int32_t pf_fstat(int32_t fd, struct pf_stat *, uint32_t size, uint32_t *known);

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

/*
 * Sets when the file was last read and written, in ns since 1970, as
 * utimensat() and futimens(): preview 1's calls have no time before 1970.
 * PF_TIME_NOW is the time now, PF_TIME_OMIT leaves one as it is. A time is cut
 * to what the file system keeps. With PF_TIME_OMIT twice nothing is done, and
 * POSIX leaves it to the host whether what is wrong with the path or the
 * descriptor is told then, as ENOENT or EBADF (unkernel: neither is looked at).
 * `flags`: 0 or PF_NOFOLLOW.
 */
#define PF_TIME_NOW INT64_MIN
#define PF_TIME_OMIT (INT64_MIN + 1)
PF_IMPORT("utimens") int32_t pf_utimens(int32_t dirfd, const char *path, int64_t atim, int64_t mtim, uint32_t flags);
PF_IMPORT("futimens") int32_t pf_futimens(int32_t fd, int64_t atim, int64_t mtim);

/*
 * Makes the file `size` bytes long, as truncate(): what is beyond that is
 * gone, what is new is 0. EINVAL for less than 0, or what is no regular file;
 * EISDIR. No descriptor of it is opened and closed, so record locks stay.
 * EFBIG, and the file is as it was, for a `size` that makes it longer than
 * - the process's file size limit (posix_proc_v0's PP_RLIMIT_FSIZE, or an
 *   inherited one): then SIGXFSZ comes too, as for a write;
 * - its file system can have a file: then no signal comes. (POSIX has EINVAL
 *   for this as well; here it is EFBIG only.) What is not beyond that is done,
 *   however large: what is new need not take any space. unkernel: the most is the file
 *   system's own, on tmpfs INT64_MAX.
 * Both hold for preview 1's fd_filestat_set_size (ftruncate()) and fd_allocate
 * (which a file system may lack: ENOTSUP) as well.
 */
PF_IMPORT("truncate") int32_t pf_truncate(int32_t dirfd, const char *path, int64_t size);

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
PF_IMPORT("statvfs") int32_t pf_statvfs(int32_t dirfd, const char *path, struct pf_statvfs *, uint32_t size, uint32_t *known);
PF_IMPORT("fstatvfs") int32_t pf_fstatvfs(int32_t fd, struct pf_statvfs *, uint32_t size, uint32_t *known);

/*
 * As pathconf() and fpathconf(): a limit of the host for that file or
 * directory, or for what is in it. `value` gets -1 if there is none, or none
 * that the host knows. A `name` that the host does not know is EINVAL.
 */
enum {
	PF_NAME_MAX = 0,         /* bytes of a file name (without a NUL) */
	PF_PATH_MAX = 1,         /* bytes of a path with its NUL: what this module takes, 256 or more */
	PF_LINK_MAX = 2,         /* names (hard links) of one file */
	PF_PIPE_BUF = 3,         /* bytes that one write to a FIFO or pipe keeps together: 512 or more */
	PF_CHOWN_RESTRICTED = 4, /* 1: only who has the privilege may give files away; 0: their owner may */
};
PF_IMPORT("pathconf") int32_t pf_pathconf(int32_t dirfd, const char *path, uint32_t name, int64_t *value);
PF_IMPORT("fpathconf") int32_t pf_fpathconf(int32_t fd, uint32_t name, int64_t *value);

/* Makes a FIFO with the permission bits `mode` (0777), less the umask. */
PF_IMPORT("mkfifo") int32_t pf_mkfifo(int32_t dirfd, const char *path, uint32_t mode);
/* Makes a directory in the same way; preview 1's path_create_directory has no mode. For S_ISVTX and the like, pf_chmod() after it. */
PF_IMPORT("mkdir") int32_t pf_mkdir(int32_t dirfd, const char *path, uint32_t mode);

/*
 * Names, as unlinkat(), renameat(), linkat(), symlinkat() and readlinkat().
 * Preview 1 has these calls too, on a descriptor and with the paths described
 * above; they are here so that a C library can make all of POSIX's functions in
 * one way: any path as it was given, with PF_CWD or its `at` function's
 * descriptor. (What only WASI has takes a descriptor from pf_open() with
 * PF_DIRECTORY, also of PF_CWD's ".".)
 */
/* Removes a name. `flags`: 0 (EISDIR for a directory), or PF_DIRECTORY for an empty directory (ENOTDIR, ENOTEMPTY), as rmdir(). */
PF_IMPORT("unlink") int32_t pf_unlink(int32_t dirfd, const char *path, uint32_t flags);
/* Gives a file another name, whose file, if there was one, is gone in the same moment. EXDEV for another file system. */
PF_IMPORT("rename") int32_t pf_rename(int32_t from_dirfd, const char *from, int32_t to_dirfd, const char *to);
/* A further name for a file. `flags`: 0, or PF_NOFOLLOW for a symbolic link itself. */
PF_IMPORT("link") int32_t pf_link(int32_t from_dirfd, const char *from, int32_t to_dirfd, const char *to, uint32_t flags);
/* A symbolic link at `path` with the text `target`, which is not looked at. */
PF_IMPORT("symlink") int32_t pf_symlink(const char *target, int32_t dirfd, const char *path);
/*
 * A symbolic link's text, with a NUL. `size` gets its length with that, also
 * with ERANGE: more than `len`, and `buf` was not written. With `len` 0, to
 * ask for the size, `buf` may be NULL. EINVAL if it is no symbolic link.
 */
PF_IMPORT("readlink") int32_t pf_readlink(int32_t dirfd, const char *path, char *buf, uint32_t len, uint32_t *size);

/*
 * Opens a file as open(), for what preview 1's path_open has not: the
 * permission bits `mode` (0777, less the umask) of a new file. `fd` gets the
 * lowest free descriptor. It is as one from path_open, for all of WASI's
 * calls and in what a child gets of it.
 *
 * `flags`: PF_READ, PF_WRITE or both, and any of PF_CREATE to PF_NONBLOCK and
 * PF_DSYNC to PF_NOCTTY. There is none for O_CLOEXEC, as no descriptor that a
 * program opened goes to a child or through an exec by itself: an action of
 * posix_proc_v0's pp_spawn() and pp_exec() has to pass it on, or it has to be
 * put at 0, 1 or 2.
 * EINVAL for what POSIX leaves open: PF_EXCL without PF_CREATE, PF_TRUNC
 * without PF_WRITE, PF_CREATE with PF_DIRECTORY. `mode` is not looked at
 * without PF_CREATE.
 *
 * With PF_NOFOLLOW, a path that ends in a symbolic link is ELOOP (with
 * PF_DIRECTORY it may be ENOTDIR). A FIFO's opening waits for the other end;
 * with PF_NONBLOCK it does not, and one to write that nobody reads is ENXIO.
 * unkernel: a caught signal does not end that wait. Without PF_NOCTTY it is
 * the host's whether a terminal becomes the program's controlling one, as with
 * path_open (unkernel: for a session's leader that has none); posix_tty_v0's
 * pt_setctty() asks for it.
 */
PF_IMPORT("open") int32_t pf_open(int32_t dirfd, const char *path, uint32_t flags, uint32_t mode, int32_t *fd);

/*
 * Locks on ranges of a file's bytes, which need not be there, as fcntl()'s:
 * advice between processes. A range has any number of readers' locks or one
 * writer's.
 *
 * A record lock (F_SETLK) is the process's, not the descriptor's: its own
 * locks are never in its way (a new one replaces them where they meet), its
 * threads share them, and a child has none of them. They end with PF_UNLCK,
 * with the process, and all of the process's on a file as soon as it closes
 * any descriptor of that file, also one that was not used to lock. So
 * pp_exec() drops them, unless the only descriptors of the file are at 0, 1 or
 * 2; with file actions it may drop those too.
 *
 * With PF_LOCK_OFD a lock is the open file's (F_OFD_SETLK): of what one
 * pf_open() or path_open made, with all of its descriptors, those of pp_dup()
 * and those that a child or an exec was given too. It ends with PF_UNLCK or
 * the last of these descriptors, not with others of the file, and is in the
 * way of any other open file's in the same program, and of record locks.
 *
 * Locks are for regular files. Whether another kind of file has them, as a pipe or
 * a device, is the host's: EINVAL if not (unkernel: every descriptor
 * that is open to read or write as the lock's type needs, also a directory's to read).
 */
enum { PF_RDLCK = 0, PF_WRLCK = 1, PF_UNLCK = 2 };
struct pf_lock {
	uint32_t type;      /* PF_RDLCK (`fd` is open to read, else EBADF), PF_WRLCK (to write), PF_UNLCK */
	uint32_t whence;    /* what `start` is from: wasi-libc's SEEK_SET, SEEK_CUR or SEEK_END */
	int64_t start, len; /* bytes; `len` 0: to the end, however far the file grows; less than 0: those before `start` */
	int32_t pid;        /* pf_getlock()'s result; not looked at */
	uint32_t zero;
};
_Static_assert(sizeof(struct pf_lock) == 32 && __builtin_offsetof(struct pf_lock, start) == 8 && __builtin_offsetof(struct pf_lock, pid) == 24, "layout");
enum {
	/*
	 * Waits until no lock is in the way. EINTR for a caught signal, EDEADLK
	 * where the host sees that it would never end (not with PF_LOCK_OFD).
	 * unkernel: it does not, so that wait goes on; and a waiting call looks
	 * again every 20 ms at most, so it can have the lock that late, and those
	 * that wait are not served in order.
	 */
	PF_LOCK_WAIT = 1,
	PF_LOCK_OFD = 2,
};
/* Sets or ends a lock: EAGAIN if one is in the way that is not its own. `flags`: any of the two. */
PF_IMPORT("lock") int32_t pf_lock(int32_t fd, uint32_t flags, const struct pf_lock *, uint32_t size);
/*
 * What is in the way of the lock (PF_RDLCK or PF_WRLCK; PF_UNLCK is EINVAL)?
 * If nothing, `type` gets PF_UNLCK, and the rest stays. Else the struct gets
 * one such lock, with SEEK_SET, and in `pid` its process, or 0 or less if there
 * is none to tell: -1 for an open file's. The struct is filled in and a result:
 * both rules for its size hold. `flags`: 0, or PF_LOCK_OFD for one of that kind.
 */
PF_IMPORT("getlock") int32_t pf_getlock(int32_t fd, uint32_t flags, struct pf_lock *, uint32_t size, uint32_t *known);
#endif
