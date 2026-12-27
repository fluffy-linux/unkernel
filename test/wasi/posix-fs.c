// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The file module (posix-fs.h) from a WASI program that imports nothing else
// but WASI: one check per mode (argv[1]), run and judged by
// test/wasi-binfmt.ts.
//   posix-fs.wasm stat PATH...   what `stat -c "$FMT"` prints of each (the link itself)
//   posix-fs.wasm birth PATH...  what `stat -c "%n %W"` prints of each
//   posix-fs.wasm paths          started in /tmp/w/pf/sub, with the files the test made there
//   posix-fs.wasm modes          as root, in /tmp/w/pf, a pipe on stdin
//   posix-fs.wasm user           another user, with root's files in /tmp/w/pf
//   posix-fs.wasm real PATH      a real user who may not read PATH, an effective one who may
//   posix-fs.wasm statvfs PATH   what `stat -f` prints of its file system
//   posix-fs.wasm types          "PATH TYPE" lines on stdin: the file system of each has that name
//   posix-fs.wasm open           with umask 022 in the empty /tmp/w/pf
//   posix-fs.wasm locks PID      in /tmp/w/pf, with the FIFOs `go` and `held`, and beside it, as process PID,
//   posix-fs.wasm hold           what does as `locks` tells it, with locks of its own on /tmp/w/pf/f
//   posix-fs.wasm lock PATH      a lock, or why not
//   posix-fs.wasm refused        pointers, flags and descriptors that do not fit, one at a time and together
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <wasi/api.h>
#include "posix-fs.h"

#define D "/tmp/w/pf"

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

/* The mode of a name, or minus the errno. */
static int64_t mode_of(int32_t dir, const char *path, uint32_t flags)
{
	struct pf_stat st;
	int e = pf_stat(dir, path, flags, &st);

	return e ? -e : (int64_t)st.mode;
}
static uint64_t ino_of(int32_t dir, const char *path, uint32_t flags)
{
	struct pf_stat st;

	return pf_stat(dir, path, flags, &st) ? 0 : st.ino;
}
static void owner(const char *what, const char *path, uint32_t uid, uint32_t gid)
{
	struct pf_stat st = { 0 };

	want(what, pf_stat(PF_CWD, path, PF_NOFOLLOW, &st), 0);
	want(what, st.uid, uid);
	want(what, st.gid, gid);
}
static int make(const char *path)
{
	int fd = open(path, O_CREAT | O_EXCL | O_RDWR, 0666);

	want(path, fd >= 0, 1);
	return fd;
}

static int do_stat(int n, char **paths, int birth)
{
	for (int i = 0; i < n; i++) {
		struct pf_stat st;
		int e = pf_stat(PF_CWD, paths[i], PF_NOFOLLOW, &st);

		if (e) {
			printf("%s: %s\n", paths[i], strerror(e));
			return 1;
		}
		if (birth) {
			printf("%s %lld\n", paths[i], st.birthtim / 1000000000);
			continue;
		}
		printf("%s %llu %llu %x %llu %u %u %x %x %llu %llu %u %lld %lld %lld\n", paths[i], st.dev, st.ino, st.mode, st.nlink, st.uid, st.gid,
			st.rdev_major, st.rdev_minor, st.size, st.blocks, st.blksize, st.atim / 1000000000, st.mtim / 1000000000, st.ctim / 1000000000);
	}
	return 0;
}

/* The inode of what opens, or minus the errno. */
static int64_t opened(int32_t dir, const char *path, uint32_t flags)
{
	struct pf_stat st;
	int32_t fd = -7;
	int e = pf_open(dir, path, flags, 0600, &fd);

	if (e) {
		want("no descriptor written", fd, -7);
		return -e;
	}
	want("fstat", pf_fstat(fd, &st), 0);
	want("close", close(fd), 0);
	return st.ino;
}

/* Where paths lead, in D, which has a directory `sub`; the working directory is `sub`, and "/tmp/w/pf/sub/f" is there. */
static int do_paths(void)
{
	struct pf_stat a, b;
	__wasi_filestat_t w;
	char longer[5000];
	int dir = open(D, O_RDONLY | O_DIRECTORY), file = open(D "/sub/f", O_RDONLY);
	uint64_t f;

	want("a directory", dir > 3 && file > 3, 1);
	want("absolute", pf_stat(PF_CWD, D "/sub/f", 0, &a), 0);
	f = a.ino;
	want("a file", S_ISREG(a.mode), 1);
	want("... whatever dirfd is", ino_of(-1, D "/sub/f", 0) == f && ino_of(99, D "/sub/f", 0) == f && ino_of(file, D "/sub/f", 0) == f, 1);
	want("from the working directory", ino_of(PF_CWD, "f", 0), f);
	want("its parent", ino_of(PF_CWD, "../sub/f", 0), f);
	want("from a descriptor", ino_of(dir, "sub/f", 0), f);
	want("from the preopen", ino_of(3, "tmp/w/pf/sub/f", 0), f);
	want("not from another place", mode_of(dir, "f", 0), -ENOENT);
	want("nor the preopen", mode_of(3, "f", 0), -ENOENT);
	want("libc's chdir", chdir("/etc"), 0);
	want("... does not move it", ino_of(PF_CWD, "f", 0), f);
	want("... nor a descriptor", ino_of(dir, "sub/f", 0), f);
	// The same file, by the same numbers, as preview 1's.
	want("path_filestat_get", __wasi_path_filestat_get(dir, 0, "sub/f", &w), 0);
	want("dev", a.dev, w.dev);
	want("ino", a.ino, w.ino);
	want("nlink", a.nlink, w.nlink);
	want("size", a.size, w.size);
	want("mtim", a.mtim, w.mtim);
	want("ctim", a.ctim, w.ctim);
	want("fstat", pf_fstat(file, &b), 0);
	want("... the same", memcmp(&a, &b, sizeof(a)), 0);
	want("fstat of the directory", pf_fstat(dir, &b) || b.ino != ino_of(PF_CWD, "..", 0), 0);

	want("a dirfd that is a file", mode_of(file, "f", 0), -ENOTDIR);
	want("a file on the way", mode_of(PF_CWD, "f/x", 0), -ENOTDIR);
	want("an empty path", mode_of(PF_CWD, "", 0), -ENOENT);
	want("... in a directory", mode_of(dir, "", 0), -ENOENT);
	memset(longer, '/', sizeof(longer));
	memcpy(longer + 4095 - strlen(D "/sub/f"), D "/sub/f", sizeof(D "/sub/f"));
	want("4095 bytes", ino_of(PF_CWD, longer, 0), f);
	memset(longer, '/', sizeof(longer) - 1);
	longer[4096] = 0;
	want("4096 bytes", mode_of(PF_CWD, longer, 0), -ENAMETOOLONG);

	// Links: `link` to f, `broken` to nothing, `loop` to itself.
	want("a link followed", ino_of(PF_CWD, "link", 0), f);
	want("... itself", S_ISLNK(mode_of(PF_CWD, "link", PF_NOFOLLOW)), 1);
	want("... from a descriptor", S_ISLNK(mode_of(dir, "sub/link", PF_NOFOLLOW)), 1);
	want("... on the way, always followed", ino_of(PF_CWD, "../dirlink/f", PF_NOFOLLOW), f);
	want("a broken one", mode_of(PF_CWD, "broken", 0), -ENOENT);
	want("... itself", S_ISLNK(mode_of(PF_CWD, "broken", PF_NOFOLLOW)), 1);
	want("access follows", pf_access(PF_CWD, "broken", F_OK, 0), ENOENT);
	want("a loop", mode_of(PF_CWD, "loop", 0), -ELOOP);

	// The same places for the other calls.
	want("chmod in a directory", pf_chmod(dir, "sub/link", 0640), 0);
	want("... followed the link", mode_of(PF_CWD, "f", 0), S_IFREG | 0640);
	want("chmod in the working directory", pf_chmod(PF_CWD, "f", 0604), 0);
	want("... from the preopen", mode_of(3, "tmp/w/pf/sub/f", 0), S_IFREG | 0604);
	want("access", pf_access(dir, "sub/f", R_OK, 0), 0);
	want("access of none", pf_access(dir, "f", F_OK, 0), ENOENT);
	want("mkfifo in a directory", pf_mkfifo(dir, "p1", 0600), 0);
	want("mkfifo in the working directory", pf_mkfifo(PF_CWD, "p2", 0600), 0);
	want("... where they are", S_ISFIFO(mode_of(PF_CWD, "../p1", 0)) && S_ISFIFO(mode_of(dir, "sub/p2", 0)), 1);
	want("mkfifo at a broken link", pf_mkfifo(PF_CWD, "broken", 0600), EEXIST);
	want("mkfifo in no directory", pf_mkfifo(dir, "none/p", 0600), ENOENT);
	want("mkdir in a directory", pf_mkdir(dir, "d1", 0700), 0);
	want("mkdir in the working directory", pf_mkdir(PF_CWD, "d2", 0700), 0);
	want("mkdir from the preopen", pf_mkdir(3, "tmp/w/pf/d3", 0700), 0);
	want("... where they are", S_ISDIR(mode_of(PF_CWD, "../d1", 0)) && S_ISDIR(mode_of(dir, "sub/d2", 0)) && S_ISDIR(mode_of(dir, "d3", 0)), 1);
	want("mkdir at a broken link", pf_mkdir(PF_CWD, "broken", 0700), EEXIST);
	want("mkdir in no directory", pf_mkdir(dir, "none/d", 0700), ENOENT);
	want("mkdir in a file", pf_mkdir(file, "d", 0700), ENOTDIR);
	// open: the same places, and the last component's link.
	want("open in a directory", opened(dir, "sub/f", PF_READ), f);
	want("open in the working directory", opened(PF_CWD, "link", PF_READ), f);
	want("open from the preopen", opened(3, "tmp/w/pf/sub/f", PF_READ | PF_NOFOLLOW), f);
	want("open, absolute", opened(-1, D "/sub/f", PF_WRITE), f);
	want("open without following", opened(PF_CWD, "link", PF_READ | PF_NOFOLLOW), -ELOOP);
	want("... one to nothing", opened(PF_CWD, "broken", PF_READ), -ENOENT);
	want("... EXCL", opened(PF_CWD, "broken", PF_WRITE | PF_CREATE | PF_EXCL), -EEXIST);
	want("... on the way", opened(dir, "dirlink/f", PF_READ | PF_NOFOLLOW), f);
	want("open a directory", opened(dir, "sub", PF_READ | PF_DIRECTORY), ino_of(PF_CWD, ".", 0));
	want("... through a link", opened(dir, "dirlink", PF_READ | PF_DIRECTORY), ino_of(PF_CWD, ".", 0));
	want("... that is a file", opened(PF_CWD, "f", PF_READ | PF_DIRECTORY), -ENOTDIR);
	want("... to write", opened(dir, "sub", PF_WRITE), -EISDIR);
	want("open in a file", opened(file, "f", PF_READ), -ENOTDIR);
	want("open none", opened(dir, "f", PF_READ), -ENOENT);
	want("4096 bytes", opened(PF_CWD, longer, PF_READ), -ENAMETOOLONG);
	want("mkdir, 4096 bytes", pf_mkdir(PF_CWD, longer, 0700), ENAMETOOLONG);
	return done("paths");
}

/* As root, in D, which has a file `old` of 100 s before 1970. */
static int do_modes(void)
{
	uint32_t old = 0;
	struct pf_stat st;
	int fd;

	want("umask", pf_umask(0, &old), 0);
	want("the shell's", old, 022);
	close(make(D "/open"));
	want("umask 0", mode_of(PF_CWD, D "/open", 0), S_IFREG | 0666);
	want("umask", pf_umask(0137, &old) || old, 0);
	fd = make(D "/f");
	want("a file after umask", mode_of(PF_CWD, D "/f", 0), S_IFREG | 0640);
	want("mkdir", mkdir(D "/dir", 0777), 0);
	want("a directory after umask", mode_of(PF_CWD, D "/dir", 0), S_IFDIR | 0640);
	want("mkfifo", pf_mkfifo(PF_CWD, D "/p", 0777), 0);
	want("a FIFO after umask", mode_of(PF_CWD, D "/p", 0), S_IFIFO | 0640);
	want("mkfifo again", pf_mkfifo(PF_CWD, D "/p", 0777), EEXIST);
	want("pf_mkdir", pf_mkdir(PF_CWD, D "/dir2", 0777), 0);
	want("a directory after umask", mode_of(PF_CWD, D "/dir2", 0), S_IFDIR | 0640);
	want("pf_mkdir again", pf_mkdir(PF_CWD, D "/dir2", 0777), EEXIST);
	want("umask", pf_umask(022, &old), 0);
	want("the one before", old, 0137);
	want("pf_mkdir 0711", pf_mkdir(PF_CWD, D "/dir3", 0711), 0);
	want("its mode", mode_of(PF_CWD, D "/dir3", 0), S_IFDIR | 0711);

	want("chmod does not regard it", pf_chmod(PF_CWD, D "/f", 0777), 0);
	want("0777", mode_of(PF_CWD, D "/f", 0), S_IFREG | 0777);
	want("chmod 07755", pf_chmod(PF_CWD, D "/f", S_ISUID | S_ISGID | S_ISVTX | 0755), 0);
	want("07755", mode_of(PF_CWD, D "/f", 0), S_IFREG | 07755);
	want("fchmod", pf_fchmod(fd, 0), 0);
	want("0", mode_of(PF_CWD, D "/f", 0), S_IFREG);
	want("chmod of none", pf_chmod(PF_CWD, D "/none", 0600), ENOENT);
	want("root reads all", pf_access(PF_CWD, D "/f", R_OK | W_OK, 0), 0);
	want("... but executes nothing", pf_access(PF_CWD, D "/f", X_OK, PF_EFFECTIVE), EACCES);

	want("symlink", symlink("f", D "/l"), 0);
	want("chown follows", pf_chown(PF_CWD, D "/l", 1000, 1001, 0), 0);
	owner("the file", D "/f", 1000, 1001);
	owner("not the link", D "/l", 0, 0);
	want("lchown", pf_chown(PF_CWD, D "/l", 7, 8, PF_NOFOLLOW), 0);
	owner("the link", D "/l", 7, 8);
	owner("not the file", D "/f", 1000, 1001);
	want("the user only", pf_chown(PF_CWD, D "/f", 4000000000, PF_KEEP, 0), 0);
	owner("a large id", D "/f", 4000000000, 1001);
	want("the group only", pf_fchown(fd, PF_KEEP, 5), 0);
	owner("the user kept", D "/f", 4000000000, 5);
	want("neither", pf_fchown(fd, PF_KEEP, PF_KEEP), 0);
	owner("both kept", D "/f", 4000000000, 5);

	// Times: made now, and set by WASI to before 1970.
	want("write", write(fd, "12345", 5), 5);
	want("fstat", pf_fstat(fd, &st), 0);
	want("size", st.size, 5);
	want("made before it was changed", st.birthtim > 0 && st.birthtim <= st.ctim, 1);
	want("utimens", __wasi_fd_filestat_set_times(fd, 1500000000123456789, 1, __WASI_FSTFLAGS_ATIM | __WASI_FSTFLAGS_MTIM), 0);
	want("fstat", pf_fstat(fd, &st), 0);
	want("atim", st.atim, 1500000000123456789);
	want("mtim", st.mtim, 1);
	want("before 1970", pf_stat(PF_CWD, D "/old", 0, &st), 0);
	want("its mtim", st.mtim, -100ll * 1000000000);

	want("/dev/null", pf_stat(PF_CWD, "/dev/null", 0, &st), 0);
	want("a device", S_ISCHR(st.mode) && st.rdev_major == 1 && st.rdev_minor == 3, 1);
	want("a pipe on stdin", pf_fstat(0, &st), 0);
	want("... is a FIFO", S_ISFIFO(st.mode), 1);
	return done("modes");
}

/* As another user: D/f is root's 0600, D/open 0644, D/priv a 0700 directory with x in it. */
static int do_user(void)
{
	uint32_t old;
	int fd = open(D "/open", O_RDONLY);

	want("stat needs no right to the file", mode_of(PF_CWD, D "/f", 0), S_IFREG | 0600);
	want("... but to the directory", mode_of(PF_CWD, D "/priv/x", 0), -EACCES);
	want("access r", pf_access(PF_CWD, D "/f", R_OK, 0), EACCES);
	want("access f", pf_access(PF_CWD, D "/f", F_OK, 0), 0);
	want("access r", pf_access(PF_CWD, D "/open", R_OK, 0), 0);
	want("access rw", pf_access(PF_CWD, D "/open", R_OK | W_OK, PF_EFFECTIVE), EACCES);
	want("chmod", pf_chmod(PF_CWD, D "/open", 0666), EPERM);
	want("fchmod", pf_fchmod(fd, 0666), EPERM);
	want("chown", pf_chown(PF_CWD, D "/open", 65534, PF_KEEP, 0), EPERM);
	want("fchown", pf_fchown(fd, 65534, PF_KEEP), EPERM);
	want("mkfifo", pf_mkfifo(PF_CWD, D "/p", 0600), EACCES);
	want("mkdir", pf_mkdir(PF_CWD, D "/p", 0700), EACCES);
	want("open", opened(PF_CWD, D "/f", PF_READ), -EACCES);
	want("open to write", opened(PF_CWD, D "/open", PF_READ | PF_WRITE), -EACCES);
	want("open a new one", opened(PF_CWD, D "/p", PF_WRITE | PF_CREATE), -EACCES);
	want("statvfs of a file it may not read", pf_statvfs(open(D, O_RDONLY | O_DIRECTORY), "f", &(struct pf_statvfs){ 0 }), 0);
	want("statvfs in priv", pf_statvfs(PF_CWD, D "/priv/x", &(struct pf_statvfs){ 0 }), EACCES);
	// Its own.
	want("umask", pf_umask(077, &old), 0);
	fd = make("/tmp/w/pfu/mine");
	want("its mode", mode_of(PF_CWD, "/tmp/w/pfu/mine", 0), S_IFREG | 0600);
	owner("its owner", "/tmp/w/pfu/mine", 65534, 65534);
	want("chmod", pf_fchmod(fd, 0400), 0);
	want("access w", pf_access(PF_CWD, "/tmp/w/pfu/mine", W_OK, 0), EACCES);
	want("chown to itself", pf_fchown(fd, 65534, 65534), 0);
	want("giving it away", pf_fchown(fd, 0, PF_KEEP), EPERM);
	return done("user");
}

static int do_real(const char *path)
{
	want("the real user", pf_access(PF_CWD, path, R_OK, 0), EACCES);
	want("the effective one", pf_access(PF_CWD, path, R_OK, PF_EFFECTIVE), 0);
	return done("real");
}

static int do_statvfs(const char *path)
{
	struct pf_statvfs a, b, c;
	int fd = open(path, O_RDONLY), root = 3;
	int32_t next = open("/", O_RDONLY | O_DIRECTORY);

	want("statvfs", pf_statvfs(PF_CWD, path, &a), 0);
	want("fstatvfs", pf_fstatvfs(fd, &b), 0);
	want("in a directory", pf_statvfs(root, path[1] ? path + 1 : ".", &c), 0);
	want("the same", memcmp(&a, &b, sizeof(a)) || memcmp(&a, &c, sizeof(a)), 0);
	close(next);
	want("no descriptor left open", open("/", O_RDONLY | O_DIRECTORY), next);
	want("favail", a.favail <= a.ffree, 1);
	printf("%u %u %llu %llu %llu %llu %u%s%s\n", a.bsize, a.frsize, a.blocks, a.bfree, a.bavail, a.files, a.namemax,
		a.flags & PF_RDONLY ? " ro" : "", a.flags & PF_NOSUID ? " nosuid" : "");
	return fails;
}

/* The name of each file system: what /proc/mounts has. */
static int do_types(void)
{
	char path[256], type[64];
	int n = 0;

	while (scanf("%255s %63s", path, type) == 2) {
		struct pf_statvfs v;

		memset(&v, 0x55, sizeof(v));
		want(path, pf_statvfs(PF_CWD, path, &v), 0);
		if (memchr(v.type, 0, sizeof(v.type)) && !strcmp(v.type, type)) {
			// NULs to the end.
			for (size_t i = strlen(type); i < sizeof(v.type); i++)
				want("after the name", v.type[i], 0);
			n++;
		} else {
			fails++;
			printf("%s: \"%.16s\", want \"%s\"\n", path, v.type, type);
		}
	}
	return n > 5 ? done("types") : 1;
}

static int32_t open_(const char *path, uint32_t flags, uint32_t mode)
{
	int32_t fd = -1;

	want(path, pf_open(PF_CWD, path, flags, mode, &fd), 0);
	return fd;
}
/* Is `fd` closed for what a child runs? As the guest tells it (O_CLOEXEC, 02000000, in its flags). */
static int cloexec(int32_t fd)
{
	char path[64], line[256];
	unsigned flags = 0;
	FILE *f;

	snprintf(path, sizeof(path), "/proc/self/fdinfo/%d", fd);
	if (!(f = fopen(path, "r")))
		return -1;
	while (fgets(line, sizeof(line), f))
		sscanf(line, "flags: %o", &flags);
	fclose(f);
	return (flags & 02000000) != 0;
}

/* pf_open()'s flags and modes, and what WASI's calls do with its descriptors. */
static int do_open(void)
{
	__wasi_fdstat_t s;
	struct pf_stat st;
	char buf[16] = "";
	int32_t fd, w, next = open("/", O_RDONLY | O_DIRECTORY);

	close(next);
	fd = open_(D "/a", PF_READ | PF_WRITE | PF_CREATE | PF_EXCL, 0666);
	want("the lowest free descriptor", fd, next);
	want("close-on-exec", cloexec(fd), 1);
	want("its mode, less the umask", mode_of(PF_CWD, D "/a", 0), S_IFREG | 0644);
	want("write", write(fd, "0123456789", 10), 10);
	want("lseek", lseek(fd, 2, SEEK_SET), 2);
	want("read", read(fd, buf, 3) == 3 && !memcmp(buf, "234", 3), 1);
	want("pread", pread(fd, buf, 2, 8) == 2 && !memcmp(buf, "89", 2), 1);
	want("fd_fdstat_get", __wasi_fd_fdstat_get(fd, &s), 0);
	want("a file, no flags", s.fs_filetype == __WASI_FILETYPE_REGULAR_FILE && !s.fs_flags, 1);
	want("ftruncate", ftruncate(fd, 5), 0);
	want("fstat", pf_fstat(fd, &st) || st.size != 5, 0);
	want("EXCL, again", opened(PF_CWD, D "/a", PF_WRITE | PF_CREATE | PF_EXCL), -EEXIST);
	want("close", close(fd), 0);
	want("closed", pf_fstat(fd, &st), EBADF);

	// One that is there keeps its mode; a mode that is not needed is not looked at.
	fd = open_(D "/a", PF_WRITE | PF_CREATE | PF_APPEND, 0777);
	want("the mode as it was", mode_of(PF_CWD, D "/a", 0), S_IFREG | 0644);
	want("fd_fdstat_get", __wasi_fd_fdstat_get(fd, &s) || s.fs_flags != __WASI_FDFLAGS_APPEND, 0);
	want("append", lseek(fd, 0, SEEK_SET) == 0 && write(fd, "x", 1) == 1 && lseek(fd, 0, SEEK_CUR) == 6, 1);
	want("no right to read", read(fd, buf, 1), -1);
	close(fd);
	fd = open_(D "/a", PF_READ, 0xffffffff);
	want("no right to write", write(fd, "x", 1), -1);
	want("read", read(fd, buf, 16), 6);
	close(fd);
	close(open_(D "/a", PF_WRITE | PF_TRUNC, 0));
	want("emptied", pf_stat(PF_CWD, D "/a", 0, &st) || st.size, 0);
	// A mode that the opener itself could not open again.
	fd = open_(D "/secret", PF_READ | PF_WRITE | PF_CREATE, 0);
	want("mode 0", mode_of(PF_CWD, D "/secret", 0), S_IFREG);
	want("... and written", write(fd, "x", 1), 1);
	close(fd);
	close(open_(D "/run", PF_WRITE | PF_CREATE, 0751));
	want("0751", mode_of(PF_CWD, D "/run", 0), S_IFREG | 0751);

	// A directory's works for paths, WASI's too.
	fd = open_(D, PF_READ | PF_DIRECTORY, 0);
	want("open at it", close(openat(fd, "a", O_RDONLY)), 0);
	want("pf_stat at it", mode_of(fd, "a", 0), S_IFREG | 0644);
	close(fd);

	// A FIFO without the other end, which only PF_NONBLOCK does not wait for.
	want("mkfifo", pf_mkfifo(PF_CWD, D "/p", 0600), 0);
	want("no reader", opened(PF_CWD, D "/p", PF_WRITE | PF_NONBLOCK), -ENXIO);
	fd = open_(D "/p", PF_READ | PF_NONBLOCK, 0);
	want("fd_fdstat_get", __wasi_fd_fdstat_get(fd, &s) || s.fs_flags != __WASI_FDFLAGS_NONBLOCK, 0);
	w = open_(D "/p", PF_WRITE, 0);
	want("nothing to read", read(fd, buf, 1) < 0 && errno == EAGAIN, 1);
	want("through it", write(w, "y", 1) == 1 && read(fd, buf, 1) == 1 && buf[0] == 'y', 1);
	close(w);
	want("its end", read(fd, buf, 1), 0);
	close(fd);
	want("all closed", open("/", O_RDONLY | O_DIRECTORY), next);
	return done("open");
}

static int lock(int32_t fd, uint32_t cmd, uint32_t type, int64_t start, int64_t len)
{
	return pf_lock(fd, cmd, &(struct pf_lock){ .type = type, .start = start, .len = len });
}
#define LOCKED D "/f"
/*
 * The other process: does what the FIFO `go` has, a letter each, and answers with it.
 *   w  a lock to write bytes 10 to 29, r one to read them, u ends it, b one to write from 5000 on
 *   d  0.3 s later, makes the file 1000 bytes long, then ends it; answers before that
 *   x  as w, which another process's lock is in the way of
 *   c  opens and closes the file once more
 */
static int do_hold(void)
{
	int32_t fd, go, held;
	char c;

	go = open_(D "/go", PF_READ, 0);
	held = open_(D "/held", PF_WRITE, 0);
	fd = open_(LOCKED, PF_READ | PF_WRITE, 0);
	while (read(go, &c, 1) == 1) {
		if (c == 'd')
			write(held, &c, 1);
		switch (c) {
		case 'w': want("w", lock(fd, PF_SETLK, PF_WRLCK, 10, 20), 0); break;
		case 'x': want("x", lock(fd, PF_SETLK, PF_WRLCK, 10, 20), EAGAIN); break;
		case 'r': want("r", lock(fd, PF_SETLK, PF_RDLCK, 10, 20), 0); break;
		case 'b': want("b", lock(fd, PF_SETLK, PF_WRLCK, 5000, 0), 0); break;
		case 'd':
			usleep(300000);
			want("ftruncate", ftruncate(fd, 1000), 0);
			/* fallthrough */
		case 'u': want("u", lock(fd, PF_SETLK, PF_UNLCK, 0, 0), 0); break;
		case 'c': close(open_(LOCKED, PF_READ, 0)); break;
		}
		if (c != 'd')
			write(held, &c, 1);
	}
	return fails;
}

static int do_locks(int32_t pid)
{
	int32_t go = open_(D "/go", PF_WRITE, 0), held = open_(D "/held", PF_READ, 0), dir = open_(D, PF_READ | PF_DIRECTORY, 0);
	int32_t fd = open_(LOCKED, PF_READ | PF_WRITE, 0), ro = open_(LOCKED, PF_READ, 0), wo = open_(LOCKED, PF_WRITE, 0);
	struct pf_statvfs vfs;
	struct pf_stat st;
	struct pf_lock l;
	char c;

#define TELL(x) want("the other process", write(go, x, 1) == 1 && read(held, &c, 1) == 1 && c == *x, 1)
	TELL("w");
	want("before it", lock(fd, PF_SETLK, PF_WRLCK, 0, 10), 0);
	want("after it", lock(fd, PF_SETLK, PF_WRLCK, 30, 0), 0);
	want("on it", lock(fd, PF_SETLK, PF_WRLCK, 29, 1), EAGAIN);
	want("... to read", lock(fd, PF_SETLK, PF_RDLCK, 0, 11), EAGAIN);
	want("ending it", lock(fd, PF_SETLK, PF_UNLCK, 0, 0), 0);
	want("... which only its owner can", lock(fd, PF_SETLK, PF_WRLCK, 10, 20), EAGAIN);
	l = (struct pf_lock){ .type = PF_RDLCK, .whence = SEEK_CUR, .start = 7, .len = 100, .pid = -7 };
	want("lseek", lseek(fd, 5, SEEK_SET), 5);
	want("get", pf_lock(fd, PF_GETLK, &l), 0);
	want("a writer", l.type, PF_WRLCK);
	want("where", l.whence == SEEK_SET && l.start == 10 && l.len == 20, 1);
	want("whose", l.pid, pid);
	l = (struct pf_lock){ .type = PF_WRLCK, .whence = SEEK_CUR, .start = 25, .len = 100, .pid = -7 };
	want("get, none", pf_lock(fd, PF_GETLK, &l), 0);
	want("none", l.type, PF_UNLCK);
	want("the rest as it was", l.whence == SEEK_CUR && l.start == 25 && l.len == 100 && l.pid == -7, 1);
	want("a length below 0", lock(fd, PF_SETLK, PF_WRLCK, 31, -2), EAGAIN);
	want("... beside it", lock(fd, PF_SETLK, PF_WRLCK, 31, -1), 0);
	TELL("r");
	want("to read too", lock(fd, PF_SETLK, PF_RDLCK, 10, 20), 0);
	want("... not to write", lock(fd, PF_SETLK, PF_WRLCK, 10, 1), EAGAIN);
	l = (struct pf_lock){ .type = PF_WRLCK };
	want("get", pf_lock(fd, PF_GETLK, &l) || l.type != PF_RDLCK || l.start != 10 || l.pid != pid, 0);
	want("get a reader's", lock(fd, PF_GETLK, PF_RDLCK, 0, 0), 0);
	want("ending it", lock(fd, PF_SETLK, PF_UNLCK, 0, 0), 0);
	// Far beyond the end, and from the end (the file is empty).
	TELL("u");
	TELL("b");
	l = (struct pf_lock){ .type = PF_WRLCK, .whence = SEEK_END, .start = 6000, .len = 1 };
	want("get beyond the end", pf_lock(fd, PF_GETLK, &l) || l.type != PF_WRLCK || l.start != 5000 || l.len, 0);

	// A wait ends when the other process ends its lock, which it does after it changed the file's size.
	TELL("w");
	TELL("d");
	want("wait", lock(fd, PF_SETLKW, PF_WRLCK, 0, 0), 0);
	want("... for the other's end", pf_fstat(fd, &st) || st.size != 1000, 0);
	want("ending it", lock(fd, PF_SETLKW, PF_UNLCK, 0, 0), 0);

	// A closed descriptor of the file ends the locks: in the other process, and here.
	TELL("w");
	want("held", lock(fd, PF_SETLK, PF_WRLCK, 0, 0), EAGAIN);
	TELL("c");
	want("dropped with a close", lock(fd, PF_SETLK, PF_WRLCK, 0, 0), 0);
	want("get one's own", lock(ro, PF_GETLK, PF_RDLCK, 0, 0), 0);
	// What the host does with the path itself does not.
	want("statvfs", pf_statvfs(dir, "f", &vfs) || pf_statvfs(PF_CWD, LOCKED, &vfs) || pf_stat(dir, "f", 0, &st) || pf_access(dir, "f", R_OK, 0) || pf_chmod(dir, "f", 0600), 0);
	TELL("x");

	// What `fd` is open for.
	want("a reader's descriptor", lock(ro, PF_SETLK, PF_WRLCK, 0, 1), EBADF);
	want("a writer's", lock(wo, PF_SETLK, PF_RDLCK, 0, 1), EBADF);
	want("before the file", lock(fd, PF_SETLK, PF_WRLCK, -1, 1), EINVAL);
	// With the other process its locks end.
	close(ro);
	close(wo);
	want("the end", close(go), 0);
	want("of the other", read(held, &c, 1), 0);
	want("its locks too", lock(fd, PF_SETLKW, PF_WRLCK, 0, 0), 0);
	return done("locks");
}

static int do_refused(void)
{
	char *end = (char *)(__builtin_wasm_memory_size(0) * 65536), *volatile null = 0;
	void *out = end - 8; // the first bytes are there, the last are not
	char last[4];
	struct pf_stat st;
	struct pf_statvfs vfs;
	uint32_t old = 0;
	struct pf_lock l = { .type = PF_RDLCK };
	int file = open("/etc/hostname", O_RDONLY);
	int32_t fd = -7;
	char longer[4097];

	memcpy(last, end - 4, 4);
	want("stat NULL", pf_stat(PF_CWD, null, 0, &st), EFAULT);
	want("stat beyond the memory", pf_stat(PF_CWD, end, 0, &st), EFAULT);
	memset(end - 4, 'x', 4);
	want("a path without its NUL", pf_stat(PF_CWD, end - 4, 0, &st), EFAULT);
	want("chmod", pf_chmod(PF_CWD, end - 4, 0600), EFAULT);
	want("chown", pf_chown(PF_CWD, end - 4, 0, 0, 0), EFAULT);
	want("access", pf_access(PF_CWD, end - 4, F_OK, 0), EFAULT);
	want("mkfifo", pf_mkfifo(PF_CWD, end - 4, 0600), EFAULT);
	want("statvfs", pf_statvfs(PF_CWD, end - 4, &vfs), EFAULT);
	want("mkdir", pf_mkdir(PF_CWD, end - 4, 0700), EFAULT);
	want("open", pf_open(PF_CWD, end - 4, PF_READ, 0, &fd), EFAULT);
	// Such a path comes before flags that are not defined, and those before the descriptor.
	want("stat: EFAULT first", pf_stat(99, end - 4, 1, &st), EFAULT);
	want("chmod: EFAULT first", pf_chmod(99, end - 4, 0100000), EFAULT);
	want("chown: EFAULT first", pf_chown(99, end - 4, 0, 0, 1), EFAULT);
	want("access: EFAULT first", pf_access(99, end - 4, 8, 1), EFAULT);
	want("mkfifo: EFAULT first", pf_mkfifo(99, end - 4, 07777), EFAULT);
	want("mkdir: EFAULT first", pf_mkdir(99, end - 4, 07777), EFAULT);
	want("open: EFAULT first", pf_open(99, end - 4, 0, 07777, &fd), EFAULT);
	memcpy(end - 4, last, 4);
	want("stat: ... for the result too", pf_stat(99, "x", 1, out), EFAULT);
	want("umask: ... for the result too", pf_umask(~0u, (void *)null), EFAULT);
	want("open: ... for the result too", pf_open(99, "x", 0, 0, (void *)(end - 3)), EFAULT);
	want("lock: ... for the lock", pf_lock(99, 9, (void *)(end - 31)), EFAULT);
	want("lock NULL", pf_lock(file, PF_GETLK, (void *)null), EFAULT);
	want("fstat: EFAULT before EBADF", pf_fstat(99, out), EFAULT);
	want("fstatvfs: EFAULT before EBADF", pf_fstatvfs(99, (void *)(end - 87)), EFAULT);
	want("statvfs: EFAULT before EBADF", pf_statvfs(99, "x", (void *)(end - 87)), EFAULT);
	want("stat: EINVAL before EBADF", pf_stat(99, "x", 1, &st), EINVAL);
	want("chmod: EINVAL before EBADF", pf_chmod(99, "x", 0100000), EINVAL);
	want("fchmod: EINVAL before EBADF", pf_fchmod(99, 0100000), EINVAL);
	want("chown: EINVAL before EBADF", pf_chown(99, "x", 0, 0, 1), EINVAL);
	want("access: EINVAL before EBADF", pf_access(99, "x", 8, 0), EINVAL);
	want("mkfifo: EINVAL before EBADF", pf_mkfifo(99, "x", 01000), EINVAL);
	want("mkdir: EINVAL before EBADF", pf_mkdir(99, "x", 01000), EINVAL);
	want("open: EINVAL before EBADF", pf_open(99, "x", 0, 0, &fd), EINVAL);
	want("lock: EINVAL before EBADF", pf_lock(99, 3, &l), EINVAL);
	want("lock: EBADF", pf_lock(99, PF_GETLK, &l), EBADF);
	// A path of 4096 bytes and more: too long, after EINVAL, and also when no NUL follows at all.
	memset(longer, 'x', sizeof(longer) - 1);
	longer[4096] = 0;
	want("stat: EINVAL before ENAMETOOLONG", pf_stat(PF_CWD, longer, 1, &st), EINVAL);
	want("open: EINVAL before ENAMETOOLONG", pf_open(PF_CWD, longer, 0, 0, &fd), EINVAL);
	want("mkdir: EINVAL before ENAMETOOLONG", pf_mkdir(PF_CWD, longer, 01000), EINVAL);
	want("stat: ENAMETOOLONG", pf_stat(PF_CWD, longer, 0, &st), ENAMETOOLONG);
	want("open: ENAMETOOLONG", pf_open(PF_CWD, longer, PF_READ, 0, &fd), ENAMETOOLONG);
	want("mkdir NULL", pf_mkdir(PF_CWD, null, 0700), EFAULT);
	want("open NULL", pf_open(PF_CWD, null, PF_READ, 0, &fd), EFAULT);
	want("open to NULL", pf_open(PF_CWD, "/etc/hostname", PF_READ, 0, (void *)null), EFAULT);
	want("chmod NULL", pf_chmod(PF_CWD, null, 0600), EFAULT);
	want("chown NULL", pf_chown(PF_CWD, null, 0, 0, 0), EFAULT);
	want("access NULL", pf_access(PF_CWD, null, F_OK, 0), EFAULT);
	want("mkfifo NULL", pf_mkfifo(PF_CWD, null, 0600), EFAULT);
	want("statvfs NULL", pf_statvfs(PF_CWD, null, &vfs), EFAULT);
	want("stat to NULL", pf_stat(PF_CWD, "/", 0, (void *)null), EFAULT);
	want("stat to the end", pf_stat(PF_CWD, "/", 0, out), EFAULT);
	want("fstat to NULL", pf_fstat(file, (void *)null), EFAULT);
	want("fstat to the end", pf_fstat(file, out), EFAULT);
	want("statvfs to NULL", pf_statvfs(PF_CWD, "/", (void *)null), EFAULT);
	want("fstatvfs to the end", pf_fstatvfs(file, out), EFAULT);
	want("umask to NULL", pf_umask(0777, (void *)null), EFAULT);
	want("umask beyond", pf_umask(0777, (void *)end), EFAULT);
	want("umask", pf_umask(022, &old), 0);
	want("... which those did not set", old, 022);

	want("stat's flags", pf_stat(PF_CWD, "/", PF_READ, &st), EINVAL);
	want("stat's flags", pf_stat(PF_CWD, "/", PF_NOFOLLOW | PF_EFFECTIVE, &st), EINVAL);
	want("chown's flags", pf_chown(PF_CWD, "/", PF_KEEP, PF_KEEP, 0x100), EINVAL);
	want("access's flags", pf_access(PF_CWD, "/", F_OK, PF_NOFOLLOW), EINVAL);
	want("access's mode", pf_access(PF_CWD, "/", 8, 0), EINVAL);
	want("chmod's mode", pf_chmod(PF_CWD, "/etc/hostname", S_IFREG | 0644), EINVAL);
	want("fchmod's mode", pf_fchmod(file, 010000), EINVAL);
	want("umask's mask", pf_umask(01000, &old), EINVAL);
	want("mkfifo's mode", pf_mkfifo(PF_CWD, D "/m", 01600), EINVAL);
	want("mkdir's mode", pf_mkdir(PF_CWD, "/tmp/w/m", 01777), EINVAL);
	want("mkdir's mode", pf_mkdir(PF_CWD, "/tmp/w/m", S_IFDIR | 0755), EINVAL);
	const uint32_t bad[] = { 0, PF_CREATE, PF_APPEND | PF_NONBLOCK, PF_READ | PF_EFFECTIVE, PF_READ | 1024, PF_READ | 1u << 31, PF_READ | PF_EXCL,
		PF_READ | PF_TRUNC, PF_READ | PF_CREATE | PF_TRUNC, PF_READ | PF_CREATE | PF_DIRECTORY };
	for (size_t i = 0; i < sizeof(bad) / sizeof(*bad); i++)
		if (pf_open(PF_CWD, "/tmp/w/m", bad[i], 0600, &fd) != EINVAL)
			want("open's flags", bad[i], -1);
	want("open's mode", pf_open(PF_CWD, "/tmp/w/m", PF_WRITE | PF_CREATE, 01600, &fd), EINVAL);
	want("open's mode", pf_open(PF_CWD, "/tmp/w/m", PF_WRITE | PF_CREATE, S_IFREG | 0600, &fd), EINVAL);
	want("nothing made", pf_access(PF_CWD, "/tmp/w/m", F_OK, 0), ENOENT);
	want("no descriptor written", fd, -7);
	want("lock's command", pf_lock(file, 3, &l), EINVAL);
	want("lock's command", pf_lock(file, -1, &l), EINVAL);
	want("lock's type", lock(file, PF_SETLK, 3, 0, 0), EINVAL);
	want("lock's type", lock(file, PF_SETLK, 0x10000, 0, 0), EINVAL);
	want("get's type", lock(file, PF_GETLK, PF_UNLCK, 0, 0), EINVAL);
	want("lock's whence", pf_lock(file, PF_SETLK, &(struct pf_lock){ .whence = 3 }), EINVAL);
	want("a lock on a file open to read", lock(file, PF_SETLK, PF_RDLCK, 0, 0), 0);
	want("... to write", lock(file, PF_SETLK, PF_WRLCK, 0, 0), EBADF);

	// Descriptors: closed ones, negative ones (PF_CWD is only a directory to start from), and the host's own, at 512 and up.
	want("dirfd -1", pf_stat(-1, "etc", 0, &st), EBADF);
	want("dirfd -100", pf_stat(-100, "etc", 0, &st), EBADF);
	want("dirfd 99", pf_statvfs(99, "etc", &vfs), EBADF);
	for (int fd = -101; fd < 640; fd = fd == -99 ? -2 : fd == -1 ? 99 : fd == 99 ? 512 : fd + 1) {
		int e[] = { pf_fstat(fd, &st), pf_fchmod(fd, 0600), pf_fchown(fd, PF_KEEP, PF_KEEP), pf_fstatvfs(fd, &vfs),
			pf_lock(fd, PF_GETLK, &l), lock(fd, PF_SETLK, PF_RDLCK, 0, 0) };

		for (int i = 0; i < 6; i++)
			if (e[i] != EBADF)
				fails++, printf("call %d on %d: %d\n", i, fd, e[i]);
		if (fd < 512)
			continue;
		int d[] = { pf_stat(fd, "etc", 0, &st), pf_chmod(fd, "tmp/w/none", 0600), pf_chown(fd, "tmp/w/none", 0, 0, 0), pf_access(fd, "etc", F_OK, 0),
			pf_statvfs(fd, "etc", &vfs), pf_mkfifo(fd, "tmp/w/own", 0600),
			pf_mkdir(fd, "tmp/w/own", 0700), pf_open(fd, "etc", PF_READ, 0, &file) };
		for (int i = 0; i < 8; i++)
			if (d[i] != EBADF)
				fails++, printf("path call %d on %d: %d\n", i, fd, d[i]);
	}
	// On failure nothing is written.
	memset(&st, 0x55, sizeof(st));
	memset(&vfs, 0x55, sizeof(vfs));
	want("stat of none", pf_stat(PF_CWD, "/none", 0, &st), ENOENT);
	want("statvfs of none", pf_statvfs(PF_CWD, "/none", &vfs), ENOENT);
	want("statvfs of none in a directory", pf_statvfs(3, "none", &vfs), ENOENT);
	want("nothing written", st.dev == 0x5555555555555555 && st.birthtim == 0x5555555555555555 && vfs.bsize == 0x55555555 && vfs.namemax == 0x55555555, 1);
	// Last, as it moves the memory's end.
	size_t page = __builtin_wasm_memory_grow(0, 1);
	char *more = (char *)(page * 65536);

	want("memory.grow", page != (size_t)-1, 1);
	memset(more + 65536 - 4096, 'x', 4096);
	want("4096 bytes, then the end of the memory", pf_stat(PF_CWD, more + 65536 - 4096, 0, &st), ENAMETOOLONG);
	want("4095 bytes, then the end of the memory", pf_stat(PF_CWD, more + 65536 - 4095, 0, &st), EFAULT);
	return done("refused");
}

int main(int argc, char **argv)
{
	const char *mode = argc > 1 ? argv[1] : "";

	if (!strcmp(mode, "stat"))
		return do_stat(argc - 2, argv + 2, 0);
	if (!strcmp(mode, "birth"))
		return do_stat(argc - 2, argv + 2, 1);
	if (!strcmp(mode, "paths"))
		return do_paths();
	if (!strcmp(mode, "modes"))
		return do_modes();
	if (!strcmp(mode, "user"))
		return do_user();
	if (!strcmp(mode, "real"))
		return do_real(argv[2]);
	if (!strcmp(mode, "statvfs"))
		return do_statvfs(argv[2]);
	if (!strcmp(mode, "types"))
		return do_types();
	if (!strcmp(mode, "open"))
		return do_open();
	if (!strcmp(mode, "hold"))
		return do_hold();
	if (!strcmp(mode, "locks"))
		return do_locks(atoi(argv[2]));
	if (!strcmp(mode, "lock")) {
		int e = lock(open(argv[2], O_RDWR), PF_SETLK, PF_WRLCK, 0, 0);

		return printf("%s\n", e ? strerror(e) : "locked") < 0;
	}
	if (!strcmp(mode, "refused"))
		return do_refused();
	return 2;
}
