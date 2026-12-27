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
//   posix-fs.wasm refused        pointers, flags and descriptors that do not fit
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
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
		printf("%s %llu %llu %x %llu %u %u %llu %llu %u %lld %lld %lld\n", paths[i], st.dev, st.ino, st.mode, st.nlink, st.uid, st.gid,
			st.size, st.blocks, st.blksize, st.atim / 1000000000, st.mtim / 1000000000, st.ctim / 1000000000);
	}
	return 0;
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
	want("umask", pf_umask(022, &old), 0);
	want("the one before", old, 0137);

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
	want("a device", S_ISCHR(st.mode) && st.rdev == 0x103, 1);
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

static int do_refused(void)
{
	char *end = (char *)(__builtin_wasm_memory_size(0) * 65536), *volatile null = 0;
	void *out = end - 8; // the first bytes are there, the last are not
	char last[4];
	struct pf_stat st;
	struct pf_statvfs vfs;
	uint32_t old = 0;
	int file = open("/etc/hostname", O_RDONLY);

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
	memcpy(end - 4, last, 4);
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

	want("stat's flags", pf_stat(PF_CWD, "/", 2, &st), EINVAL);
	want("stat's flags", pf_stat(PF_CWD, "/", PF_NOFOLLOW | PF_EFFECTIVE, &st), EINVAL);
	want("chown's flags", pf_chown(PF_CWD, "/", PF_KEEP, PF_KEEP, 0x100), EINVAL);
	want("access's flags", pf_access(PF_CWD, "/", F_OK, PF_NOFOLLOW), EINVAL);
	want("access's mode", pf_access(PF_CWD, "/", 8, 0), EINVAL);
	want("chmod's mode", pf_chmod(PF_CWD, "/etc/hostname", S_IFREG | 0644), EINVAL);
	want("fchmod's mode", pf_fchmod(file, 010000), EINVAL);
	want("umask's mask", pf_umask(01000, &old), EINVAL);
	want("mkfifo's mode", pf_mkfifo(PF_CWD, D "/m", 01600), EINVAL);

	// Descriptors: closed ones, negative ones (PF_CWD is only a directory to start from), and the host's own, at 512 and up.
	want("dirfd -1", pf_stat(-1, "etc", 0, &st), EBADF);
	want("dirfd -100", pf_stat(-100, "etc", 0, &st), EBADF);
	want("dirfd 99", pf_statvfs(99, "etc", &vfs), EBADF);
	for (int fd = -101; fd < 640; fd = fd == -99 ? -2 : fd == -1 ? 99 : fd == 99 ? 512 : fd + 1) {
		int e[] = { pf_fstat(fd, &st), pf_fchmod(fd, 0600), pf_fchown(fd, PF_KEEP, PF_KEEP), pf_fstatvfs(fd, &vfs) };

		for (int i = 0; i < 4; i++)
			if (e[i] != EBADF)
				fails++, printf("call %d on %d: %d\n", i, fd, e[i]);
		if (fd < 512)
			continue;
		int d[] = { pf_stat(fd, "etc", 0, &st), pf_chmod(fd, "tmp/w/none", 0600), pf_chown(fd, "tmp/w/none", 0, 0, 0), pf_access(fd, "etc", F_OK, 0),
			pf_statvfs(fd, "etc", &vfs), pf_mkfifo(fd, "tmp/w/own", 0600) };
		for (int i = 0; i < 6; i++)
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
	if (!strcmp(mode, "refused"))
		return do_refused();
	return 2;
}
