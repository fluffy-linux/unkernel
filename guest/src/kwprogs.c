// SPDX-License-Identifier: MIT
/*
 * kwprogs [-j THREADS] [-m MB] [-c COMMAND] [-1] ROOT: makes the programs of
 * packages ready before anybody starts them, and says how far it is.
 *
 * For guests whose programs are WebAssembly modules (the kernel's
 * binfmt_wasm.c). The browser compiles a module when a program is first
 * started, and before that the whole file has to be read and unpacked: a
 * desktop, whose programs share a hundred files, waits a second for it. This
 * does it as soon as a package is there: at boot for those that are installed,
 * and later for each that is added. With a host that keeps the modules from
 * visit to visit (js/web/prog-store.ts), all but the new ones are there at once,
 * and nothing is read.
 *
 * ROOT is a directory of packages, each a mount of its own (ROOT/NAME): so a
 * package is told by its mount's source, and what is new by a look at
 * /proc/self/mountinfo, which poll() waits for. In each package these are looked
 * at: bin, sbin, lib and libexec, whole, but for iconv's modules (gconv),
 * whichever files may be executed or are named *.so*. What is no module, the
 * kernel says. All of it when nothing else wants a processor. Newest packages first, as they are what somebody waits for; and
 * no more than MB megabytes of files (400), because a ready module takes memory
 * in the browser.
 *
 * Progress goes to COMMAND, if that takes longer than a moment: it is started
 * then, reads lines "DONE TOTAL" (bytes), and sees the end of its input when
 * all is done.
 *
 * -1: once, not for ever.
 */
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <fts.h>
#include <poll.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define NR_INSTANCE 1000		/* instance (fd, -1): make the module ready */
#define MOMENT 300			/* ms: so long nobody hears of it */
#define THREADS 8

extern char **environ;

struct package { char *source, *path; bool there; };
static struct package *packages;
static size_t packages_count;

struct file { char *path; long long bytes; };
static struct file *files;
static size_t files_count;
static atomic_size_t next;
static atomic_llong done;
static atomic_int working;

static void *grow(void *list, size_t count, size_t size)
{
	if (count & (count - 1))
		return list;
	list = realloc(list, (count ? 2 * count : 1) * size);
	if (!list) {
		perror("kwprogs");
		exit(1);
	}
	return list;
}

static long long now(void)
{
	struct timespec t;

	clock_gettime(CLOCK_MONOTONIC, &t);
	return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

/* The packages below @root that weren't there the last time are added at the list's end; those that are gone are forgotten. Where the new ones begin. */
static size_t look(const char *root)
{
	FILE *f = fopen("/proc/self/mountinfo", "re");
	size_t length = strlen(root), old = packages_count, kept = 0, first = 0;
	char *line = NULL;
	size_t room = 0;

	for (size_t i = 0; i < old; i++)
		packages[i].there = false;
	while (f && getline(&line, &room, f) > 0) {
		/* ID PARENT MAJOR:MINOR ROOT MOUNTPOINT OPTIONS [TAGS] - TYPE SOURCE OPTIONS */
		char *at = line, *source, *path = NULL;
		size_t i;

		for (i = 0; i < 5 && at; i++)
			path = strsep(&at, " ");
		source = at ? strstr(at, " - ") : NULL;
		if (!source || strncmp(path, root, length) || path[length] != '/' || strchr(path + length + 1, '/'))
			continue;
		source += 3;
		strsep(&source, " ");
		source = strsep(&source, " ");
		for (i = 0; i < packages_count; i++)
			if (!strcmp(packages[i].path, path) && !strcmp(packages[i].source, source))
				break;
		if (i == packages_count) {
			packages = grow(packages, packages_count, sizeof(*packages));
			packages[packages_count++] = (struct package){ .source = strdup(source), .path = strdup(path) };
		}
		packages[i].there = true;
	}
	free(line);
	if (f)
		fclose(f);
	for (size_t i = 0; i < packages_count; i++) {
		struct package p = packages[i];

		if (p.there) {
			first += i < old;
			packages[kept++] = p;
		} else {
			free(p.source);
			free(p.path);
		}
	}
	packages_count = kept;
	return first;
}

/* A package's programs and libraries are added to the files. */
static void walk(const char *path)
{
	static const char *const where[] = { "bin", "sbin", "lib", "libexec" };
	char dirs[4][4096], *list[5] = { 0 };
	size_t n = 0;
	FTS *t;
	FTSENT *e;

	for (int i = 0; i < 4; i++) {
		struct stat st;

		if ((size_t)snprintf(dirs[n], sizeof(dirs[n]), "%s/%s", path, where[i]) < sizeof(dirs[n]) && !lstat(dirs[n], &st) && S_ISDIR(st.st_mode)) {
			list[n] = dirs[n];
			n++;
		}
	}
	t = n ? fts_open(list, FTS_PHYSICAL | FTS_NOCHDIR, NULL) : NULL;
	while (t && (e = fts_read(t))) {
		if (e->fts_info == FTS_D && !strcmp(e->fts_name, "gconv"))
			fts_set(t, e, FTS_SKIP);
		if (e->fts_info != FTS_F || !(e->fts_statp->st_mode & 0111 || strstr(e->fts_name, ".so")))
			continue;
		files = grow(files, files_count, sizeof(*files));
		files[files_count++] = (struct file){ strdup(e->fts_path), e->fts_statp->st_size };
	}
	if (t)
		fts_close(t);
}

static void *work(void *unused)
{
	size_t i;

	while ((i = next++) < files_count) {
		int fd = open(files[i].path, O_RDONLY | O_CLOEXEC);

		/* (Scripts and other files are no modules: that is all right. So is anything else that goes wrong: who starts the program will hear of it.) */
		if (fd >= 0) {
			syscall(NR_INSTANCE, fd, -1L, 0);
			close(fd);
		}
		done += files[i].bytes;
	}
	working--;
	return unused;
}

/* COMMAND with a pipe to its input; the pipe, or -1. */
static int tell(char *command, pid_t *pid)
{
	posix_spawn_file_actions_t actions;
	char *argv[] = { command, NULL };
	int ends[2], err;

	if (!command || pipe2(ends, O_CLOEXEC))
		return -1;
	posix_spawn_file_actions_init(&actions);
	posix_spawn_file_actions_adddup2(&actions, ends[0], 0);
	err = posix_spawn(pid, command, &actions, NULL, argv, environ);
	posix_spawn_file_actions_destroy(&actions);
	close(ends[0]);
	if (!err)
		return ends[1];
	close(ends[1]);
	return -1;
}

/* All files, by @threads threads. */
static void ready(int threads, char *command)
{
	const struct timespec step = { .tv_nsec = 50000000 };
	long long begin = now(), total = 0;
	pthread_t t[THREADS];
	pid_t pid = 0;
	int to = -1, n = 0;

	next = 0;
	done = 0;
	for (size_t i = 0; i < files_count; i++)
		total += files[i].bytes;
	for (working = 0; n < threads; n++) {
		working++;
		if (pthread_create(&t[n], NULL, work, NULL)) {
			working--;
			break;
		}
	}
	if (!n) {
		working = 1;
		work(NULL);
	}
	while (working) {
		nanosleep(&step, NULL);
		if (now() - begin < MOMENT)
			continue;
		if (!pid)
			to = tell(command, &pid);
		if (to >= 0 && dprintf(to, "%lld %lld\n", (long long)done, total) < 0) {
			close(to);
			to = -1;
		}
	}
	while (n--)
		pthread_join(t[n], NULL);
	if (to >= 0) {
		dprintf(to, "%lld %lld\n", total, total);
		close(to);
	}
	if (pid > 0)
		waitpid(pid, NULL, 0);
}

/* Until the packages may have changed, and for a moment nothing more did. */
static void wait_for_change(int mounts)
{
	struct pollfd p = { .fd = mounts, .events = POLLPRI };

	for (int patience = -1; poll(&p, 1, patience) > 0; patience = 200)
		;
}

int main(int argc, char **argv)
{
	long long most = 400, budget;
	int o, threads = sysconf(_SC_NPROCESSORS_ONLN) - 1, mounts;
	char *command = NULL;
	bool once = false;

	while ((o = getopt(argc, argv, "j:m:c:1")) != -1) {
		if (o == 'j')
			threads = atoi(optarg);
		else if (o == 'm')
			most = atoll(optarg);
		else if (o == 'c')
			command = optarg;
		else if (o == '1')
			once = true;
		else
			optind = argc;
	}
	if (optind != argc - 1) {
		fprintf(stderr, "usage: kwprogs [-j THREADS] [-m MB] [-c COMMAND] [-1] ROOT\n");
		return 2;
	}
	if (threads < 1)
		threads = 1;
	if (threads > THREADS)
		threads = THREADS;
	signal(SIGPIPE, SIG_IGN);
	/* Whatever else there is to do goes first. */
	sched_setscheduler(0, SCHED_IDLE, &(struct sched_param){ 0 });
	budget = most * 1000000;
	/* (Opened before the first look, so that no change is missed.) */
	mounts = open("/proc/self/mountinfo", O_RDONLY | O_CLOEXEC);
	for (;;) {
		size_t first = look(argv[optind]);

		for (size_t i = packages_count; i-- > first; )
			walk(packages[i].path);
		for (size_t i = 0; i < files_count; i++) {
			budget -= files[i].bytes;
			if (budget < 0) {
				fprintf(stderr, "kwprogs: %lld MB are ready, the others when they are started\n", most);
				while (files_count > i)
					free(files[--files_count].path);
			}
		}
		if (files_count)
			ready(threads, command);
		while (files_count)
			free(files[--files_count].path);
		if (once || mounts < 0)
			return 0;
		/* (Not the end: whoever looks after services would start this one again.) */
		while (budget < 0)
			pause();
		wait_for_change(mounts);
	}
}
