// SPDX-License-Identifier: GPL-2.0-or-later
// Guest side of test/progs.test.ts: init (PID 1), static aarch64 musl, built by the test. Each argument
// is a line to run: a number, the user and group that runs it, and a program with its arguments. It
// says for each "run: NUMBER: WHAT IT WROTE (its status)" and how long it took, then powers off.
// "SOURCE:PROGRAM" is the program from a file system of its own that was mounted from SOURCE (mounted()).
//
// All run on CPU 0, one after the other, so that the memory of one is there for the next. The root
// file system is made read-only first, as a distribution's packages are; /tmp stays writable, with
// what the test put into /home.
#define _GNU_SOURCE
#include <fcntl.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/reboot.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

static void copy(const char *from, const char *to)
{
	char buf[4096];
	int in = open(from, O_RDONLY), out = open(to, O_WRONLY | O_CREAT | O_TRUNC, 0755);
	ssize_t n;

	while ((n = read(in, buf, sizeof buf)) > 0)
		if (write(out, buf, n) != n)
			break;
	close(in);
	close(out);
}

static void put(const char *file, const char *text)
{
	int fd = open(file, O_WRONLY);

	if (write(fd, text, strlen(text)) < 0)
		perror(file);
	close(fd);
}

// Root's is of a kind that nobody else can mount, and read-only, as a distribution's images are; a user
// makes namespaces first, in which they can mount a tmpfs, and say what they like of its source.
static const char *mounted(const char *source, const char *program)
{
	int user = getuid();
	char map[32];

	if (user) {
		snprintf(map, sizeof map, "0 %d 1", user);
		prctl(PR_SET_DUMPABLE, 1); // after setuid() its files in /proc are root's
		if (unshare(CLONE_NEWUSER | CLONE_NEWNS))
			perror("unshare");
		put("/proc/self/uid_map", map);
		put("/proc/self/setgroups", "deny");
		put("/proc/self/gid_map", map);
	}
	if (mount(source, "/mnt", user ? "tmpfs" : "devtmpfs", 0, NULL))
		perror("mount");
	copy(program, "/mnt/program");
	if (!user && mount(NULL, "/mnt", NULL, MS_REMOUNT | MS_RDONLY, NULL))
		perror("read-only");
	return "/mnt/program";
}

static long now(void) // ms
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000 + t.tv_nsec / 1000000;
}

static void run(int number, char *line)
{
	long start = now();
	char *argv[16], said[512], *file;
	int ends[2], status, n = 0;
	size_t have = 0;
	ssize_t got;
	pid_t pid;

	for (char *word = strtok(line, " "); word && n < 15; word = strtok(NULL, " "))
		argv[n++] = word;
	argv[n] = NULL;
	if (n < 2 || pipe(ends))
		return;
	pid = fork();
	if (!pid) {
		dup2(ends[1], 1);
		close(ends[0]);
		close(ends[1]);
		if (setgid(atoi(argv[0])) || setuid(atoi(argv[0])))
			_exit(99);
		file = strchr(argv[1], ':');
		if (file) {
			*file = 0;
			argv[1] = (char *)mounted(argv[1], file + 1);
		}
		execv(argv[1], argv + 1);
		perror(argv[1]);
		_exit(98);
	}
	close(ends[1]);
	while (have < sizeof said - 1 && (got = read(ends[0], said + have, sizeof said - 1 - have)) > 0)
		have += got;
	said[have] = 0;
	said[strcspn(said, "\n")] = 0;
	close(ends[0]);
	waitpid(pid, &status, 0);
	if (WIFSIGNALED(status))
		printf("run: %d: %s (signal %d)\n", number, said, WTERMSIG(status));
	else
		printf("run: %d: %s (%d)\n", number, said, WEXITSTATUS(status));
	printf("run: %d took %ld ms\n", number, now() - start);
}

int main(int argc, char **argv)
{
	cpu_set_t one;

	setvbuf(stdout, NULL, _IONBF, 0);
	CPU_ZERO(&one);
	CPU_SET(0, &one);
	sched_setaffinity(0, sizeof one, &one);
	mount("proc", "/proc", "proc", 0, NULL);
	mount("tmpfs", "/tmp", "tmpfs", 0, "mode=1777");
	copy("/home/thief", "/tmp/thief");
	copy("/home/forks", "/tmp/forks");
	if (mount(NULL, "/", NULL, MS_REMOUNT | MS_RDONLY, NULL))
		perror("run: read-only root");
	/* A file that has just changed could do so again: the kernel keeps nothing of it. */
	printf("run: waits\n");
	sleep(3);
	for (int i = 1; i < argc; i++)
		run(i, argv[i]);
	printf("run: done\n");
	reboot(RB_POWER_OFF);
	return 0;
}
