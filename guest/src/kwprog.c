// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kwprog: run a WebAssembly WASI program (wasm32-wasi, preview 1) on this
 * process's own stack in the kernel (static aarch64 musl; experimental):
 *
 *   kwprog PATH [ARG...]
 *
 * It loads PATH through /dev/kwprog (the kernel's include/uapi/linux/
 * kwprog.h), passes it argv (PATH as argv[0]) and the environment, and
 * becomes it: the program's system calls are this process's, direct calls
 * from the program into the kernel, and its exit status or fatal signal is
 * this process's. The device exists only where the host offers it (the
 * SDK's wasmPrograms, the CLI's --wasm-programs; one CPU, no worker mode).
 *
 * This is the smallest carrier, for tests and as an example; it is in no
 * image. kwwasi.c is what runs WASI programs: with KWWASI_RUN=direct it
 * does the same, with a cwd and all its other knobs, and it falls back to a
 * worker of the host for a program that cannot run here. This one exits
 * with 126 and a message then, and its programs find every path from "/",
 * whatever the cwd: descriptors 0, 1 and 2 are inherited and 3 is "/", the
 * one preopened directory.
 *
 * A program must call kw_prog.poll() while it computes for long.
 */
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

/* include/uapi/linux/kwprog.h */
struct kwprog_load {
	int32_t fd;
	uint32_t flags;
	uint64_t window;
	uint32_t window_len;
	uint32_t id;
};
struct kwprog_args {
	uint32_t argc, argv_len, envc, env_len, cwd, reserved[3];
	char strings[];
};
#define KWPROG_SCRATCH_MIN 65536
#define KWPROG_IOC_LOAD _IOWR(0xBC, 0x00, struct kwprog_load)
#define KWPROG_IOC_RUN _IOW(0xBC, 0x01, uint32_t)

#define PREOPEN 3
/* Out of the way of the program's descriptors. */
#define OWN_FD 512

static void die(const char *what)
{
	fprintf(stderr, "kwprog: %s: %s\n", what, strerror(errno));
	exit(126);
}

static int own_fd(int fd)
{
	int high = fcntl(fd, F_DUPFD_CLOEXEC, OWN_FD);

	if (high < 0)
		die("fcntl");
	close(fd);
	return high;
}

static size_t strings_len(char **v, uint32_t *n)
{
	size_t len = 0;

	for (*n = 0; v[*n]; ++*n)
		len += strlen(v[*n]) + 1;
	return len;
}

static char *put_strings(char *to, char **v)
{
	for (; *v; v++)
		to = stpcpy(to, *v) + 1;
	return to;
}

int main(int argc, char **argv, char **envp)
{
	struct kwprog_load load = { 0 };
	struct kwprog_args *args, head = { 0 };
	int dev, fd, root;
	size_t need;

	if (argc < 2) {
		fprintf(stderr, "usage: kwprog PROGRAM.wasm [ARG...]\n");
		return 2;
	}
	argv++;
	dev = open("/dev/kwprog", O_RDWR | O_CLOEXEC);
	if (dev < 0)
		die("/dev/kwprog");
	dev = own_fd(dev);
	fd = open(argv[0], O_RDONLY | O_CLOEXEC);
	if (fd < 0)
		die(argv[0]);
	fd = own_fd(fd);

	head.argv_len = strings_len(argv, &head.argc);
	head.env_len = strings_len(envp, &head.envc);
	need = sizeof(head) + head.argv_len + head.env_len + 16 + KWPROG_SCRATCH_MIN;
	load.fd = fd;
	/* 0: the default size, when the strings leave most of that free. */
	load.window_len = need > 131072 ? need + 131072 : 0;
	if (ioctl(dev, KWPROG_IOC_LOAD, &load))
		die(argv[0]);
	close(fd);
	args = (struct kwprog_args *)(uintptr_t)load.window;
	*args = head;
	put_strings(put_strings(args->strings, argv), envp);

	root = open("/", O_RDONLY | O_DIRECTORY);
	if (root < 0)
		die("/");
	if (root != PREOPEN) {
		if (dup2(root, PREOPEN) < 0)
			die("dup2");
		if (root != PREOPEN)
			close(root);
	}
	ioctl(dev, KWPROG_IOC_RUN, &load.id);
	die(argv[0]);
}
