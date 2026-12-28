// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A guest program (aarch64) for test/wasm-programs.ts: ptrace on a
// program that kwprog runs.
//   tracer run CMD [ARG...]      trace CMD from its start (PTRACE_SYSCALL):
//                                prints its openat and exit_group stops as
//                                "name(args)", then how it ended
//   tracer attach PID            attach to PID, read its registers, step it to
//                                its next stop, detach: prints what it saw
//   tracer inject PID NR         attach, make its next system call NR (with
//                                arguments 0), detach: prints how it goes on
//   tracer exec PID              attach while it is in read(), make that an
//                                execve() of a file whose entry is the very pc
//                                the program is at, detach
//   tracer exec86 PID            the same with an x86-64 file
#include <elf.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#ifndef NT_ARM_SYSTEM_CALL
#define NT_ARM_SYSTEM_CALL 0x404
#endif

struct regs { unsigned long x[31], sp, pc, pstate; };

static void fail(const char *what)
{
	perror(what);
	exit(1);
}

static struct regs get(pid_t pid)
{
	struct regs r;
	struct iovec v = { &r, sizeof(r) };

	if (ptrace(PTRACE_GETREGSET, pid, (void *)NT_PRSTATUS, &v))
		fail("GETREGSET");
	return r;
}

static void ended(int st)
{
	if (WIFEXITED(st))
		printf("exit %d\n", WEXITSTATUS(st));
	else if (WIFSIGNALED(st))
		printf("signal %d\n", WTERMSIG(st));
	else
		printf("status %x\n", st);
}

static int run(char **argv)
{
	int st, entry = 0;
	pid_t pid = fork();

	if (!pid) {
		ptrace(PTRACE_TRACEME, 0, 0, 0);
		raise(SIGSTOP);
		execvp(argv[0], argv);
		_exit(127);
	}
	waitpid(pid, &st, 0);
	ptrace(PTRACE_SETOPTIONS, pid, 0, PTRACE_O_TRACESYSGOOD);
	for (int sig = 0;;) {
		if (ptrace(PTRACE_SYSCALL, pid, 0, sig))
			fail("SYSCALL");
		if (waitpid(pid, &st, 0) < 0)
			fail("waitpid");
		sig = 0;
		if (!WIFSTOPPED(st))
			break;
		if (WSTOPSIG(st) == (SIGTRAP | 0x80)) {
			struct regs r = get(pid);

			entry = !entry;
			if (entry && r.x[8] == 56) {
				/* The path is in the window, which the process has mapped. */
				char path[64] = "";

				for (int i = 0; i < 56; i += 8) {
					errno = 0;
					*(long *)(path + i) = ptrace(PTRACE_PEEKDATA, pid, r.x[1] + i, 0);
					if (errno || memchr(path + i, 0, 8))
						break;
				}
				printf("openat(%s)\n", path);
			} else if (entry && r.x[8] == 94) {
				printf("exit_group(%d)\n", (int)r.x[0]);
			}
		} else if (WSTOPSIG(st) == SIGTRAP) {
			entry = 0; /* execve() */
		} else {
			sig = WSTOPSIG(st);
		}
	}
	ended(st);
	return 0;
}

#define ENTRY_FILE "/tmp/entry"

/* An executable whose first instruction is at PC. */
static void entry_file(unsigned long pc, int machine)
{
	static char f[8192];
	Elf64_Ehdr *e = (void *)f;
	Elf64_Phdr *p = (void *)(e + 1);
	int fd = open(ENTRY_FILE, O_WRONLY | O_CREAT | O_TRUNC, 0755);

	memcpy(e->e_ident, ELFMAG, SELFMAG);
	e->e_ident[EI_CLASS] = ELFCLASS64;
	e->e_ident[EI_DATA] = ELFDATA2LSB;
	e->e_ident[EI_VERSION] = e->e_version = EV_CURRENT;
	e->e_type = ET_EXEC;
	e->e_machine = machine;
	e->e_entry = pc;
	e->e_phoff = e->e_ehsize = sizeof(*e);
	e->e_phentsize = sizeof(*p);
	e->e_phnum = 1;
	p->p_type = PT_LOAD;
	p->p_flags = PF_R | PF_X;
	p->p_offset = p->p_filesz = p->p_memsz = p->p_align = 4096;
	p->p_vaddr = pc & ~4095ul;
	if (fd < 0 || write(fd, f, sizeof(f)) != sizeof(f) || close(fd))
		fail(ENTRY_FILE);
}

int main(int argc, char **argv)
{
	int st;
	pid_t pid;

	setvbuf(stdout, 0, _IOLBF, 0);
	if (argc >= 3 && !strcmp(argv[1], "run"))
		return run(argv + 2);
	if (argc < 3)
		return 2;
	pid = atoi(argv[2]);
	if (ptrace(PTRACE_ATTACH, pid, 0, 0))
		fail("ATTACH");
	if (waitpid(pid, &st, __WALL) < 0)
		fail("waitpid");
	printf("attached: %s\n", WIFSTOPPED(st) && WSTOPSIG(st) == SIGSTOP ? "stopped" : "?");
	printf("in system call %ld\n", get(pid).x[8]);
	ptrace(PTRACE_SETOPTIONS, pid, 0, PTRACE_O_TRACESYSGOOD);
	if (argc == 4 && !strcmp(argv[1], "inject")) {
		int nr = atoi(argv[3]);
		struct iovec v = { &nr, sizeof(nr) };

		/* The call it was in goes on or restarts; its next entry gets NR. */
		if (ptrace(PTRACE_SYSCALL, pid, 0, 0))
			fail("SYSCALL");
		waitpid(pid, &st, __WALL);
		if (ptrace(PTRACE_SETREGSET, pid, (void *)NT_ARM_SYSTEM_CALL, &v))
			fail("SETREGSET");
		printf("injected %d\n", nr);
	}
	if (!strncmp(argv[1], "exec", 4)) {
		int nr = 221;
		struct iovec v = { &nr, sizeof(nr) }, rv;
		char path[16] = ENTRY_FILE;
		struct regs r;

		if (ptrace(PTRACE_SYSCALL, pid, 0, 0))
			fail("SYSCALL");
		waitpid(pid, &st, __WALL);
		r = get(pid);
		entry_file(r.pc, strcmp(argv[1], "exec86") ? EM_AARCH64 : EM_X86_64);
		/* read()'s buffer is in the window, and writable: the path goes there. */
		for (int i = 0; i < 16; i += 8)
			if (ptrace(PTRACE_POKEDATA, pid, r.x[1] + i, *(long *)(path + i)))
				fail("POKEDATA");
		r.x[0] = r.x[1];
		r.x[1] = r.x[2] = 0;
		rv = (struct iovec){ &r, sizeof(r) };
		if (ptrace(PTRACE_SETREGSET, pid, (void *)NT_PRSTATUS, &rv) ||
		    ptrace(PTRACE_SETREGSET, pid, (void *)NT_ARM_SYSTEM_CALL, &v))
			fail("SETREGSET");
	}
	if (ptrace(PTRACE_DETACH, pid, 0, 0))
		fail("DETACH");
	printf("detached\n");
	return 0;
}
