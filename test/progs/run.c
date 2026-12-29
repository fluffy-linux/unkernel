// SPDX-License-Identifier: GPL-2.0-or-later
// Guest side of test/progs.test.ts: init (PID 1), static aarch64 musl, built by the test. Each argument
// is a line to run: a number, the user and group that runs it, and a program with its arguments. It
// says for each "run: NUMBER: WHAT IT WROTE (its status)" and how long it took, then powers off.
// "SOURCE:PROGRAM" is the program from a file system of its own that was mounted from SOURCE (mounted()).
// Lines that begin with "&" run beside the next one that doesn't, and are killed after that; with "&1" on CPU 1.
// "ro DIR" and "rw DIR" change how the file system there is mounted. "wait N" waits N seconds, once
// each program that runs beside it has written something, and leaves those alone. "join" waits for
// their ends. "die N" ends this program itself, on CPU N, at which the kernel panics. As no init it
// executes the program that its arguments name.
//
// All others run on CPU 0, one after the other, so that the memory of one is there for the next. The root
// file system is made read-only first, as a distribution's packages are; /tmp stays writable, with
// what the test put into /home, and so does /dev, which is of a kind that only root can mount, with one of it.
#define _GNU_SOURCE
#include <dirent.h>
#include <fcntl.h>
#include <sched.h>
#include <signal.h>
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

struct program { int number, says; long start; pid_t pid; };

static struct program start(int number, char *line)
{
	struct program p = { .number = number, .start = now() };
	int ends[2], n = 0, other = line[0] == '&' && line[1] == '1';
	char *argv[16], *file;
	cpu_set_t cpu;

	for (char *word = strtok(line + 2 * other, " &"); word && n < 15; word = strtok(NULL, " "))
		argv[n++] = word;
	argv[n] = NULL;
	if (n < 2 || pipe2(ends, O_CLOEXEC))
		exit(1);
	p.pid = fork();
	if (!p.pid) {
		dup2(ends[1], 1);
		CPU_ZERO(&cpu);
		CPU_SET(other, &cpu);
		if (sched_setaffinity(0, sizeof cpu, &cpu))
			perror("sched_setaffinity");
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
	p.says = ends[0];
	return p;
}

static void end(struct program p)
{
	char said[512];
	size_t have = 0;
	ssize_t got;
	int status;

	while (have < sizeof said - 1 && (got = read(p.says, said + have, sizeof said - 1 - have)) > 0)
		have += got;
	said[have] = 0;
	said[strcspn(said, "\n")] = 0;
	close(p.says);
	waitpid(p.pid, &status, 0);
	if (WIFSIGNALED(status))
		printf("run: %d: %s (signal %d)\n", p.number, said, WTERMSIG(status));
	else
		printf("run: %d: %s (%d)\n", p.number, said, WEXITSTATUS(status));
	printf("run: %d took %ld ms\n", p.number, now() - p.start);
}

int main(int argc, char **argv)
{
	struct program beside[16];
	int count = 0;
	struct dirent *e;
	char from[300], to[300];
	cpu_set_t one;
	DIR *home;

	if (getpid() != 1) {
		execv(argv[1], argv + 1);
		perror(argv[1]);
		return 98;
	}
	setvbuf(stdout, NULL, _IONBF, 0);
	CPU_ZERO(&one);
	CPU_SET(0, &one);
	sched_setaffinity(0, sizeof one, &one);
	mount("proc", "/proc", "proc", 0, NULL);
	mount("tmpfs", "/tmp", "tmpfs", 0, "mode=1777");
	for (home = opendir("/home"); (e = readdir(home)); ) {
		if (e->d_name[0] == '.')
			continue;
		snprintf(from, sizeof from, "/home/%s", e->d_name);
		snprintf(to, sizeof to, "/tmp/%s", e->d_name);
		copy(from, to);
		if (!strcmp(e->d_name, "large") && truncate(to, 65 << 20))
			perror(to);
	}
	closedir(home);
	mount("devtmpfs", "/dev", "devtmpfs", 0, NULL);
	copy("/home/counts", "/dev/counts");
	if (mount(NULL, "/", NULL, MS_REMOUNT | MS_RDONLY, NULL))
		perror("run: read-only root");
	/* A file that has just changed could do so again: the kernel keeps nothing of it. */
	printf("run: waits\n");
	sleep(3);
	for (int i = 1; i < argc; i++) {
		if (argv[i][0] == 'r') {
			if (mount(NULL, argv[i] + 3, NULL, MS_REMOUNT | (argv[i][1] == 'o' ? MS_RDONLY : 0), NULL))
				perror(argv[i]);
			printf("run: %d: \n", i);
			continue;
		}
		if (argv[i][0] == 'w') {
			for (int j = 0; j < count; j++)
				if (read(beside[j].says, from, 1) < 1)
					perror(argv[i]);
			printf("run: %d: \n", i);
			sleep(atoi(argv[i] + 5));
			continue;
		}
		if (argv[i][0] == 'j') {
			while (count)
				end(beside[--count]);
			printf("run: %d: \n", i);
			continue;
		}
		if (argv[i][0] == 'd') {
			CPU_ZERO(&one);
			CPU_SET(atoi(argv[i] + 4), &one);
			sched_setaffinity(0, sizeof one, &one);
			printf("run: %d: \n", i);
			return 1;
		}
		if (argv[i][0] == '&' && count < 16) {
			beside[count++] = start(i, argv[i]);
			continue;
		}
		end(start(i, argv[i]));
		for (; count; end(beside[count]))
			kill(beside[--count].pid, SIGKILL);
	}
	printf("run: done\n");
	reboot(RB_POWER_OFF);
	return 0;
}
