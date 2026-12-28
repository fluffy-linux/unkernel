// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest program (x86-64 and i386) for test/wasm-programs.ts: x86 processes
// and WebAssembly programs.
//   x86 ioctl MODULE       load and run MODULE through /dev/kwprog: prints how
//                          each ioctl fails
//   x86 exec FILE ARG...   execute FILE with ARG...
//   x86 filter FILE ARG... the same under a seccomp filter: arm64's write() to
//                          standard output fails
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <unistd.h>

/* The kernel's include/uapi/linux/kwprog.h; the same layout on i386. */
struct kwprog_load { int32_t fd; uint32_t flags; uint64_t window; uint32_t window_len, id; };
struct kwprog_run { uint32_t id, flags, reserved[6]; };
#define KWPROG_IOC_LOAD _IOWR(0xBC, 0x00, struct kwprog_load)
#define KWPROG_IOC_RUN _IOWR(0xBC, 0x01, struct kwprog_run)

static int refused(const char *module)
{
	struct kwprog_load load = { .fd = open(module, O_RDONLY) };
	struct kwprog_run run = { .id = 1 };
	int dev = open("/dev/kwprog", O_RDWR | O_CLOEXEC);

	if (load.fd < 0 || dev < 0) {
		perror("open");
		return 1;
	}
	printf("LOAD: %s\n", ioctl(dev, KWPROG_IOC_LOAD, &load) ? strerror(errno) : "ok");
	printf("RUN: %s\n", ioctl(dev, KWPROG_IOC_RUN, &run) ? strerror(errno) : "ok");
	return 0;
}

static int filter(void)
{
	struct sock_filter f[] = {
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_AARCH64, 0, 5),
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 64, 0, 3),
		BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
		BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 1, 0, 1),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EIO),
		BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
	};
	struct sock_fprog p = { sizeof(f) / sizeof(*f), f };

	return prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) || prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &p);
}

int main(int argc, char **argv)
{
	if (argc == 3 && !strcmp(argv[1], "ioctl"))
		return refused(argv[2]);
	if (argc < 3)
		return 2;
	if (!strcmp(argv[1], "filter") && filter()) {
		perror("seccomp");
		return 1;
	}
	execv(argv[2], argv + 2);
	perror("exec");
	return 127;
}
