// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/*
 * kwwasi: run a WebAssembly WASI program (wasm32-wasi, preview 1 or 0) on the
 * host's wasm engine (static aarch64 musl), /usr/lib/kw/kwwasi in the
 * base's kw layer (a link to kwbox, kwbox.c). /usr/lib/kw/rc registers it
 * with binfmt_misc for the magic "\0asm\1\0\0\0" with flag P, so the
 * kernel runs it as
 *
 *   kwwasi PATH ARGV0 [ARG...]
 *
 * for an executable .wasm file. PATH is the file name exec was given (for
 * a program found through $PATH, the shell's full path; a symlink's own
 * name, not its target). The program's argv[0] is ARGV0, except that an
 * ARGV0 without a slash (found through $PATH) becomes PATH, so a program
 * that finds its files from argv[0] (CPython's stdlib) works from $PATH,
 * and a multicall program still sees the name it was called by. The host
 * side is js/core/wasi-exec.ts. This process stays the program as far as
 * the guest can tell: it connects to the host (AF_VSOCK, CID 2, port
 * 1021), sends the module (unless the host has it already), its arguments,
 * its environment and its preopened directory, and then does every file
 * operation the program asks for itself, with its own descriptors, cwd and
 * credentials, until the host says the program exited. It exits with that
 * code. A signal that kills it (Ctrl-C, SIGKILL, SIGPIPE) closes the
 * connection, and the host terminates the program's worker at once, even
 * in the middle of a computation.
 *
 * WASI descriptors are this process's: 0, 1 and 2 are inherited, and the
 * one preopened directory, "/", is descriptor 3 (an inherited descriptor 3
 * is replaced; 4 and up stay). The connections and kwwasi's own
 * descriptors sit at 512 or above.
 *
 * Sockets are this process's too: one the program inherited (a listening
 * one, or a connection, as `nc -l -e` gives its program on 0 and 1) works
 * with preview 1's sock_accept, sock_recv, sock_send and sock_shutdown and
 * with fd_read, fd_write, fd_close, fd_fdstat_get (socket_stream or
 * socket_dgram), fd_fdstat_set_flags (O_NONBLOCK) and poll_oneoff. Preview 1
 * has no socket(), bind(), listen() or connect(), so for a program to have a
 * listening socket of its own, KWWASI_TCPLISTEN=ADDR:PORT[,ADDR:PORT...]
 * (as wasmtime's --tcplisten) opens each as a listening TCP socket at
 * descriptors 4, 5, ... in order (exit 126 when one of those is already
 * open, inherited); ADDR is a numeric IPv4 address, [IPv6] or empty (any IPv4 address). A
 * write to a socket whose peer has gone fails with EPIPE instead of raising
 * SIGPIPE (send() with MSG_NOSIGNAL): a WASI program cannot ignore a signal.
 * Writes to pipes still raise it, as for any process.
 *
 * Paths and the cwd: a WASI program has no cwd. wasi-libc (and so Rust's
 * std and CPython) keeps its own, which starts as "/", makes a relative
 * path absolute against it, strips the leading "/" and hands the rest to
 * the preopen with the longest matching name: "/etc/hostname" and
 * "etc/hostname" both reach path_open as (3, "etc/hostname"). Only where
 * chdir() is not linked does a "./x" arrive as "./x". So what the program
 * meant cannot be told, and in a cwd other than "/" (KWWASI_CWD unset or
 * "auto"), resolve() picks for each path on descriptor 3 by what exists
 * now: "/x" is absolute, ".", "./x", "../x" are the cwd's; otherwise the
 * first component goes where it exists (the cwd for a new name); where both
 * the cwd and "/" have it, where the whole path (else its parent) exists in
 * only one; still undecided, the cwd. Such a collision prints one warning
 * per run on stderr. Descriptor 3 itself (fd_readdir, fstat) is the cwd.
 * KWWASI_CWD: "auto" (as unset, no warning), "root" (undecided collisions
 * go to "/", no warning), "cwd" (no guessing: "/x" is absolute and every
 * other path is the cwd's, for a program that keeps the leading "/", as
 * Zig's std does; wasi-libc's absolute paths then miss), "off" (no cwd: descriptor 3 is "/" and every path
 * is from "/", as for a WASI runtime with only "/" preopened). A cwd this
 * process may not search gives EACCES for paths in it, as on Linux.
 *
 * Threads (wasi-threads: a module that imports wasi.thread-spawn and a
 * shared env.memory): each wasm thread has a connection of its own, served
 * by a pthread of this process, so that a thread blocked in a read of its
 * stdin holds up no other thread's calls, and they all share this process's
 * descriptors, cwd and credentials. A thread-spawn is a request on the
 * spawning thread's connection (R_SPAWN): kwwasi starts the pthread, which
 * connects anew and sends THREAD (the program's token, which MODULE gave,
 * its tid and the start argument) before R_SPAWN is answered with the tid;
 * the tid is that pthread's Linux tid (positive, unique among the program's
 * live threads, and what ps shows). EXIT comes on the program's connection
 * and ends the process, every thread with it; the host closes a thread's
 * connection when the wasm thread returned, which ends only its pthread
 * (lost()). The state of a connection (sock, rx, host_spoke) is
 * thread-local, so a program without threads pays nothing for them: no
 * locks and no other system calls.
 *
 * The Linux module: preview 1 cannot spawn, signal or make a socket, and
 * tells neither the cwd nor a pid. A program that imports
 * unkernel_linux_v0 (its C declarations: test/wasi/unkernel-linux.h) can:
 * the host sends LINUX, and then takes system calls (R_SYSCALL), new
 * processes (R_SPAWN_PROC) and signals (R_SIGACTION, R_SIGTAKE, R_SIGFD) for it.
 * None of this is there for a program that does not import it.
 *
 * - System calls run here, in this process, which is not the program's
 *   alone: it has threads, connections to the host, a heap. So there is a
 *   list of those that are done (rules[], do_syscall()); any other is
 *   ENOSYS. A list of refused ones would not do. A pointer argument crosses
 *   as bytes, and only a rule per call tells which arguments are pointers
 *   and how much the kernel reads or writes there: a call nobody described
 *   could write past its buffer into this process's heap, and the program
 *   would hang or fail later, somewhere else. Not on the list: what would
 *   act on this process instead of the program (fork, clone, execve, exit,
 *   mmap, brk, rt_sigaction, prctl, seccomp, setrlimit, and set*id, which
 *   as a bare system call changes one thread), and what WASI has (read,
 *   write, lseek...: a descriptor works in both). An ioctl or fcntl is
 *   listed by its command.
 * - An argument is a number, or a buffer that the kernel reads (in),
 *   writes (out) or both. NULL is the number 0, or with a length, a NULL
 *   buffer of that size, which the call gets as Linux's would (EFAULT, or
 *   no output where NULL is optional). A buffer may be larger than
 *   the call needs, not smaller (EFAULT), nor may an address be given as a
 *   number (EFAULT). A struct with pointers in it cannot be expressed (so
 *   no readv, sendmmsg or recvmmsg); ppoll's array has none. Nor can a
 *   socket option through which the kernel would write past the buffer, or
 *   use it after the call (SO_ZEROCOPY): ENOPROTOOPT. Buffers are at most
 *   LINUX_MAX (1 MiB) per call together, else E2BIG.
 * - sendmsg and recvmsg are functions of their own to the program, which
 *   gives them a msghdr with iovecs. The host gathers and scatters those
 *   and sends R_SYSCALL with the msghdr's parts as arguments:
 *   (fd, in name, in data, in control, flags) and (fd, out name, out data,
 *   out control, out u32 namelen, controllen, flags, then flags), a length
 *   being the buffer's. So they need no op or marshalling of their own here,
 *   and no pointer crosses. The program's `syscall` refuses both (ENOSYS).
 *   Control messages have arm64's layout and are copied one by one, those
 *   of cmsg_ok() only: SCM_RIGHTS, SCM_CREDENTIALS (sent, the kernel checks
 *   what they claim), IP_PKTINFO, IPV6_PKTINFO, and received SCM_PIDFD.
 *   Another is EINVAL to send, and left out with MSG_CTRUNC when received.
 *   SCM_RIGHTS with a descriptor of this process's own is EBADF; received
 *   descriptors are the program's as any other, close-on-exec if it asked
 *   (MSG_CMSG_CLOEXEC). Control is at most CONTROL_MAX bytes a call.
 * - Descriptors are one set: the program's WASI descriptors are this
 *   process's, number for number, so a socket from R_SYSCALL works with
 *   fd_read, fd_write and poll_oneoff, and a WASI one in a system call. This
 *   process's own (own[]) are EBADF there, for WASI's calls (with or without
 *   this module), and as a child's. Descriptors that WASI makes are close-on-exec.
 * - Paths: descriptor 3 is "/", every path on it is from "/", and KWWASI_CWD
 *   does not apply: no guess, as START told the program its cwd, against
 *   which it makes a relative path absolute (wasi-libc: chdir(cwd) first).
 *   As a WASI call's directory or a system call's, AT_FDCWD (-100) is this
 *   process's cwd, which chdir() changes, and which a child starts in.
 * - A call that blocks (accept4, connect, recvfrom, sendto, recvmsg, sendmsg,
 *   ppoll, epoll_pwait, wait4, flock, fcntl's F_SETLKW and F_OFD_SETLKW)
 *   holds up its connection, so its thread, as a WASI read does. It does
 *   not block in the kernel (but an accept4 whose connection another process
 *   takes first): each waits in wait_fds(), a poll() that also
 *   watches the connection, so that a host that ended the program ends the
 *   wait, and a caught signal. Hence a blocking sendto or MSG_WAITALL may
 *   be short, SO_RCVTIMEO and SO_SNDTIMEO are kept here for these calls
 *   (not for WASI's), and wait4 knows WNOHANG, WUNTRACED and WCONTINUED
 *   only. Opening a FIFO does block in the kernel, as WASI's path_open does.
 * - File locks: no poll() reports a lock that became free, so one that
 *   waits is tried again, after 1 ms at first and every LOCK_NS (20 ms) in
 *   the end: it may come that late, and waiters are not served in order.
 *   flock's and F_OFD_ locks belong to the open file, F_SETLK's to the
 *   process. The latter is right here too: this process is the program's
 *   alone, its threads share such locks on Linux as well, and kwwasi opens
 *   and closes no file behind the program's back (closing any descriptor of
 *   a file drops them) once it runs. But F_SETLKW finds no deadlock
 *   (EDEADLK), as the kernel never sees it wait.
 * - Signals keep their defaults (SIGTERM kills this process and so the
 *   program) until R_SIGACTION ignores or catches one. A handler cannot run
 *   in the program, whose stack is in the host's engine, in a computation or
 *   a call: a caught signal is a bit that the program takes (R_SIGTAKE) at
 *   a point of its choice. EV_SIGNAL tells the host, so that looking for one
 *   costs a computing program no request. A caught signal that is not taken
 *   yet ends one call that would wait with EINTR (WASI's too, a poll_oneoff
 *   that only sleeps too), the one that waits or the next: one that comes
 *   between the program's look and its call is not missed. Only one, so that
 *   a library that calls again after EINTR (Rust's read_exact()) goes on
 *   waiting, as on Linux, and does not spin; the bit stays until it is
 *   taken. Signals that come before that call end it together, a later one
 *   ends another. A program with an event loop, or a thread that waits for
 *   signals, polls the descriptor R_SIGFD gives instead: an eventfd that is
 *   readable while a caught signal is not taken (sig_sync()). That holds for the program's own thread; other wasm
 *   threads are not interrupted. SIGCHLD always has a handler (for wait4),
 *   so it can be caught, not ignored; the signals of a fault (SIGSEGV...)
 *   can be neither.
 * - A child (do_spawn_proc()) is posix_spawn()'s: a program cannot fork, as
 *   its memory is not here. It has this process's credentials, or the
 *   groups, gid and uid asked for, set in the child just before the exec
 *   (exec_as()): the kernel refuses there what it refuses this user, and the
 *   spawn fails with that. The cwd and the file actions come before them, so
 *   with this process's rights; the $PATH search and the exec after.
 * - This gives the program nothing that its user lacks: this process has
 *   the caller's credentials (binfmt_misc runs it without its C flag), the
 *   guest's kernel checks each call as it would the user's own program's,
 *   and no call here is made by the host. What a guest process can reach on
 *   the host (its vsock ports, its network), this one can.
 *
 * WALI (experimental; a module that imports `wali`, WebAssembly Linux
 * Interface: js/core/wasi-wali.ts): LINUX with the payload 1. The host does
 * the layouts and the memory; here WALI is the Linux module with less held
 * back (wali_mode), as such a program expects a process of its own:
 * - Descriptor 3 is the inherited one again, or closed (there is no preopen).
 * - More calls (wali_rules[]): those that WASI has in another form
 *   (getdents64, the modes of mkdirat...), prctl's by its first argument,
 *   set*id for every thread of this process, and setrlimit; a limit that
 *   this process could not live with (LIMIT_LATER) is kept until an exec.
 * - Signals: R_SIGMASK gives this thread the program's mask, which the
 *   kernel then has too. R_SIGINFO takes signals with their
 *   siginfo. EV_SIGNAL comes before the REPLY of the call during which a
 *   signal came, so that the host runs the handler before that call returns.
 *   SIGCHLD is as any other (wait4 waits in the kernel, do_wait()), and a
 *   write to a socket whose peer is gone raises SIGPIPE. A signal belongs to the thread in which the
 *   kernel ran the handler (t_pending), whose calls it ends, too.
 * - A blocking send on a stream socket sends all, read and write know the
 *   socket's timeouts, and openat (of a FIFO), sendfile, wait4 and waitid,
 *   which wait in the kernel, are ended by a signal (sys_intr()), or within
 *   WATCH_NS when the host ends the program (watch()).
 * - /proc/self/exe is the program's file to these calls (exe_for()), and
 *   /proc/PID/cmdline has its arguments (own_name()).
 * - A mapping of a file, or a shared anonymous one, is a mapping of this
 *   process too (R_MMAP...): the host copies between it and the program's
 *   memory. So it needs no descriptor, which the program could close or
 *   replace, and a forked child has it. An address here is one that R_MMAP
 *   gave the host; the program never sees it.
 * - R_FORK forks this process. The child closes its parent's connections,
 *   connects anew and sends FORK, and the host runs a copy of the program
 *   for it. R_EXEC is execve() of this process: descriptors, mask, limits and pid
 *   stay, and the connection closes with it (close-on-exec).
 *
 * Protocol (version 5): frames both ways, u32 op, u32 payload length, then
 * the payload; integers little-endian. Strings are a u32 length and bytes.
 * Requests go one at a time on each connection.
 *
 *   guest -> host  1 START    u32 version (5), u32 argc, u32 envc, u32
 *                             preopens, the module's identity, u64
 *                             CLOCK_REALTIME, u64 CLOCK_MONOTONIC (ns, read
 *                             just before START is sent), u32 pid, ppid,
 *                             uid, euid, gid, egid, then argc strings, envc
 *                             strings, preopens x (u32 fd, string name),
 *                             string cwd ("" when it cannot be told),
 *                             string ARGV0 as it was given
 *                  7 THREAD   the first frame of a wasm thread's
 *                             connection: u32 version, the program's
 *                             token (TOKEN bytes), u32 tid, u32 start
 *                             argument
 *                 10 FORK     the first frame of a forked program's
 *                             connection (R_FORK): u32 version, its
 *                             parent's token, u32 pid, u32 ppid. MODULE
 *                             then brings its own token
 *                  2 REPLY    i32 errno (Linux, 0 for success), then the
 *                             request's result
 *                  5 DATA     the next piece of the module (at most
 *                             CHUNK bytes), after MODULE asked for it
 *                  6 END      the module's identity once it was read (the
 *                             host remembers the identity only when it is
 *                             the one START gave)
 *                  9 EV_SIGNAL (empty) a signal that the program catches has
 *                             come; between requests, or before a REPLY,
 *                             on the program's own connection only (WALI:
 *                             before a REPLY on any)
 *   host -> guest  4 MODULE   u32 1: send the module (DATA until its size,
 *                             then END), 0: the host has it; then the
 *                             program's token (TOKEN bytes)
 *                  3 EXIT     u32 status, then a message for stderr
 *                             (may be empty); the guest exits with status
 *                  8 LINUX    the program imports the Linux module (empty)
 *                             or WALI (u32 1), above; before its first
 *                             request
 *                  16.. requests, one at a time, each answered by REPLY;
 *                             the ops and their layouts are the R_ values
 *                             below (wasi-program.ts has the same table)
 *
 * The module's identity is u64 size, dev, ino, mtime (ns), ctime (ns) of
 * the opened file and u64 flags: 1 (UNSETTLED) when its ctime is less than
 * SETTLE_NS before kwwasi opened it. The host keeps compiled modules by the
 * SHA-256 of their bytes and maps the settled identities it was sent to
 * those, for this machine only; so a program run again is not sent again,
 * and the module is read in CHUNK pieces, never held whole here. A
 * replacement changes the inode, an in-place rewrite the ctime, but only
 * by the file system's timestamp granularity (the initramfs's is a clock
 * tick, and a rewrite within one keeps it): so, as git does for racily
 * clean files, an identity counts only once its ctime is older than any
 * granularity (FAT's 2 s; a 9p mount's host file system's too), which also
 * covers a rewrite while kwwasi reads it. A host-side change of a file on a
 * 9p mount shows once the mount's attribute cache expires (1 s), as for
 * reading it.
 *
 * The program's realtime and monotonic clocks are this machine's: the host
 * keeps START's readings as offsets from its own monotonic clock and
 * answers clock calls itself (no request each), so they lag this side's by
 * at most START's delivery (wasi-exec.ts, programClock()), and a later
 * change of the guest's time (date -s) is not seen by a running program.
 * Its threads use the same offsets.
 *
 * stat results are u64 dev, ino, nlink, size, atime, mtime, ctime (ns),
 * then u32 mode. READDIR answers WASI dirents (u64 d_next, u64 d_ino, u32
 * d_namlen, u8 d_type, 3 bytes padding, name), cut at the asked length as
 * fd_readdir expects. Exit 0, the program's status, or 126 with
 * "kwwasi: what: error" on stderr when there is no host to run it or the
 * connection to it is lost (lost()). The host sends nothing on a
 * connection while a request is in flight there except EXIT, so a read,
 * write, accept, recv or send that may block waits for the connection too
 * (wait_ready()): a lost host ends this process even while it waits for
 * its stdin. One that cannot block (a
 * directory, a regular file on a disk, tmpfs or 9p file system, /dev/null
 * and the like: may_block()) skips that wait, as pread and pwrite always
 * did.
 *
 * Each request costs as few system calls as it can, because each is slow
 * under emulation: a frame is sent with one send() (its header is kept in
 * front of the payload) and received with one recv() when it has arrived
 * whole, into buffers kept from one request to the next (rx, out), and the
 * program's data is read and written in place there, never copied.
 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <net/if.h>
#include <netinet/in.h>
#include <poll.h>
#include <pthread.h>
#include <semaphore.h>
#include <signal.h>
#include <spawn.h>
#include <stdatomic.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/ioctl.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <ucontext.h>
#include <unistd.h>
#include <linux/vm_sockets.h>

#define KWWASI_PORT 1021
#define KWWASI_VERSION 5
#define MAX_FRAME (64u << 20)
#define CHUNK (256u << 10)
#define SETTLE_NS 2000000000ull
#define UNSETTLED 1
/* A frame's header: u32 op, u32 payload length. */
#define HDR 8
/* The program's token (MODULE), which THREAD frames carry. */
#define TOKEN 16
/* rx's size to start with (it grows to the largest frame), and the most rx and out keep between requests. */
#define RX_MIN (4u << 10)
#define KEEP (4u << 20)
/* The most argument bytes (in and out together) one R_SYSCALL or R_SPAWN_PROC carries (wasi-program.ts LINUX_MAX). */
#define LINUX_MAX (1u << 20)
/* The most control bytes a sendmsg or recvmsg has here (253 descriptors, the kernel's limit, take 1032). */
#define CONTROL_MAX 4096
/* The most groups a spawned process is given (the kernel's NGROUPS_MAX). */
#define GROUPS_MAX 65536
/* How long a wait for a file lock sleeps between two tries, at most. */
#define LOCK_NS 20000000

enum {
	OP_START = 1,
	OP_REPLY = 2,
	OP_EXIT = 3,
	OP_MODULE = 4,
	OP_DATA = 5,
	OP_END = 6,
	OP_THREAD = 7,
	OP_LINUX = 8,
	EV_SIGNAL = 9,
	OP_FORK = 10,
	R_READ = 16,      /* u32 fd, u32 len -> bytes */
	R_PREAD = 17,     /* u32 fd, u32 len, u64 off -> bytes */
	R_WRITE = 18,     /* u32 fd, bytes -> u32 n */
	R_PWRITE = 19,    /* u32 fd, u64 off, bytes -> u32 n */
	R_SEEK = 20,      /* u32 fd, u32 whence, i64 off -> u64 pos */
	R_CLOSE = 21,     /* u32 fd */
	R_FSTAT = 22,     /* u32 fd -> stat */
	R_FDSTAT = 23,    /* u32 fd -> u32 mode, u32 open flags, u32 isatty, u32 SO_TYPE (0: not a socket) */
	R_SETFL = 24,     /* u32 fd, u32 flags (O_APPEND, O_NONBLOCK; O_DSYNC, O_SYNC only as they are) */
	R_OPENAT = 25,    /* u32 dirfd, u32 flags, path -> u32 fd */
	R_STATAT = 26,    /* u32 dirfd, u32 at flags, path -> stat */
	R_READDIR = 27,   /* u32 fd, u32 len, u64 cookie -> WASI dirents */
	R_MKDIRAT = 28,   /* u32 dirfd, path */
	R_UNLINKAT = 29,  /* u32 dirfd, u32 at flags, path */
	R_RENAMEAT = 30,  /* u32 olddirfd, u32 newdirfd, string old, string new */
	R_READLINKAT = 31, /* u32 dirfd, path -> bytes */
	R_SYMLINKAT = 32, /* u32 dirfd, string target, string path */
	R_FTRUNCATE = 33, /* u32 fd, u64 size */
	R_FSYNC = 34,     /* u32 fd, u32 datasync */
	R_UTIMENS = 35,   /* u32 dirfd, u32 at flags, i64 atime, i64 mtime (ns; -1 now, -2 omit), path ("": the fd) */
	R_LINKAT = 36,    /* u32 olddirfd, u32 newdirfd, u32 at flags, string old, string new */
	R_POLL = 37,      /* i32 timeout ms, u32 n, n x (u32 fd, u32 events) -> n x u32 revents */
	R_RENUMBER = 38,  /* u32 from, u32 to */
	R_ACCEPT = 39,    /* u32 fd, u32 flags (O_NONBLOCK) -> u32 fd */
	R_RECV = 40,      /* u32 fd, u32 len, u32 WASI riflags (1 peek, 2 waitall) -> u32 WASI roflags (1 truncated), bytes */
	R_SEND = 41,      /* u32 fd, u32 WASI siflags (none), bytes -> u32 n */
	R_SHUTDOWN = 42,  /* u32 fd, u32 WASI sdflags (1 read, 2 write) */
	R_SPAWN = 43,     /* u32 start argument -> u32 tid (its THREAD came on a connection of its own) */
	R_ALLOCATE = 44,  /* u32 fd, u64 offset, u64 len (posix_fallocate: fallocate mode 0) */
	/* Only after OP_LINUX (the Linux module, linux_*() below), else ENOSYS. */
	R_SYSCALL = 45,   /* u32 nr, u32 n, n x (u32 kind, u32 len, u64 value; kind 0 with a len: a NULL buffer), the in and inout bytes -> i64 result, per out and inout u32 len, bytes */
	R_SPAWN_PROC = 46, /* a process (not R_SPAWN's thread): do_spawn_proc() -> u32 pid */
	R_SIGACTION = 47, /* u32 signal, u32 0 default, 1 ignore, 2 catch; WALI: with HOW_*, and 3 asks (do_sigaction()) */
	R_SIGTAKE = 48,   /* u64 mask -> u64 the caught signals in it that were not taken (bit n-1: signal n), u64 those left */
	R_SIGFD = 49,     /* -> u32 fd, readable while a caught signal is not taken */
	/* Only for WALI (OP_LINUX 1), else ENOSYS. */
	R_SIGMASK = 50,   /* u32 set, u64 mask (if set) -> u64 the mask before, u64 the blocked signals that wait */
	R_SIGINFO = 51,   /* u64 mask -> as R_SIGTAKE, then the siginfo (128 bytes) of each signal taken, lowest first */
	R_FORK = 52,      /* -> u32 pid (its FORK came on a connection of its own) */
	R_EXEC = 53,      /* string path, u32 argc, strings, u32 envc, strings (as R_SPAWN_PROC's); a REPLY only if it failed */
	R_MMAP = 54,      /* u32 fd, u32 PROT_*, u32 MAP_SHARED, _PRIVATE, _ANONYMOUS, u64 off, u64 len -> u64 address, u32 writable (shared, and through this descriptor) */
	R_MREMAP = 55,    /* u64 address, u64 old, u64 new len, u32 MREMAP_MAYMOVE, _DONTUNMAP -> u64 address */
	R_MUNMAP = 56,    /* u64 address, u64 len */
	R_MREAD = 57,     /* u64 address, u32 len -> bytes, up to the file's last page */
	R_MWRITE = 58,    /* u32 n, n x (u64 address, u32 len), their bytes; what is past the file's last page is left out */
	R_MSYNC = 59,     /* u64 address, u64 len, u32 MS_* */
	R_SIGWAIT = 60,   /* u64 signals, i64 timeout ns (-1: none) -> u32 signal, its siginfo (128 bytes) */
};

/* R_SIGACTION's flags for SIGCHLD (WALI): SA_NOCLDSTOP, SA_NOCLDWAIT. */
#define HOW_NOCLDSTOP 0x100
#define HOW_NOCLDWAIT 0x200

/*
 * The connection this thread serves, one request at a time: the program's
 * (main()), or one wasm thread's (wasm_thread(), thread_conn). Per thread,
 * as is what came on it (rx) and host_spoke, so a single-threaded program
 * pays nothing for threads.
 */
static __thread int sock = -1, thread_conn;
/* The program's token, from MODULE. */
static uint8_t token[TOKEN];
/* The program's "/" while its paths are resolved (resolve()), else -1; and "/" for those that go there. */
static int virt_fd = -1, root_fd = -1;
/* KWWASI_CWD: undecided collisions go to "/" ("root"); warn about the first one (unset); no guessing ("cwd"). */
static int prefer_root, warn_collision, strict_cwd;

/*
 * kwwasi's own descriptors (its connections, "/", the module, sig_ev), which
 * the program may not name (own_fd()). They start at 512, but a program
 * with that many open gets some of its own there too. WALI's are above
 * RLIMIT_NOFILE where they can (dup_high()).
 */
#define OWN_MAX 65536
static _Atomic uint8_t own[OWN_MAX];

static int own_fd(int fd)
{
	return fd >= 0 && fd < OWN_MAX && own[fd];
}

/* What to poll() for a descriptor the program names: one that is not open (POLLNVAL) for kwwasi's own. */
static int poll_fd(int fd)
{
	return own_fd(fd) ? INT32_MAX : fd;
}

/* The program imports the Linux module (OP_LINUX), or WALI (then both are set). */
static int linux_mode, wali_mode;

/* WALI: RLIMIT_NOFILE: the first number for own[]'s (the limit at the start), the limit now, and the hard one; are own[]'s above it? */
static rlim_t fd_first, fd_soft, fd_hard;
static int fd_above;

/* WALI: raise RLIMIT_NOFILE for a descriptor of kwwasi's own, or set it back; 0: it cannot be. */
static int own_room(int up)
{
	struct rlimit lim;
	int e = errno, ok;

	if (!wali_mode)
		return 0;
	if (!fd_hard && !getrlimit(RLIMIT_NOFILE, &lim)) {
		fd_first = fd_soft = lim.rlim_cur;
		fd_hard = lim.rlim_max;
	}
	ok = fd_first < fd_hard && fd_first <= 4096 && !setrlimit(RLIMIT_NOFILE, &(struct rlimit){ up ? fd_hard : fd_soft, fd_hard });
	errno = e;
	return ok;
}

/* WALI: the descriptor 3 this process was given, until the program's kind is known (-1: none). */
static int saved3 = -1;
/* WALI: the signals the program blocks in this thread (R_SIGMASK). */
static __thread uint64_t soft_mask;
/* WALI: this thread's timer (watch()), -1 until it needs one. */
static __thread int t_timer = -1;
/* WALI: what /proc/self/exe is for the program: its file, not kwwasi (exe_for()). */
static char *exe_path;
/* It started a wasm thread, or catches a signal: its connection's idle wait watches sig_ev too (idle()). */
static _Atomic int threaded, sig_on;
/* The signals the program catches, and those that came and that it has not taken (R_SIGTAKE); bit n-1 is signal n. */
static _Atomic uint64_t sig_caught, sig_pending;
/* Those of sig_pending that have ended no call yet: the next that would wait is EINTR (wait_fds()). */
static _Atomic uint64_t sig_new;
/* WALI: those of sig_pending that an EV_SIGNAL before a REPLY told of; and the last siginfo of each. */
static _Atomic uint64_t sig_told;
static siginfo_t sig_info[65];
/* WALI: as sig_pending, sig_new, sig_told and sig_info, of the signals that a wasm thread's pthread took itself. */
static __thread _Atomic uint64_t t_pending, t_new, t_told;
static __thread siginfo_t *t_info;
/* Set by on_signal() in this thread, for sys_intr(); the thread waits for a request: on_signal() announces; what do_sigwait() waits for. */
static __thread volatile int t_intr, t_idle;
static __thread uint64_t t_want;
/* An eventfd that on_signal() writes: a poll() that includes it misses no signal. */
static int sig_ev = -1;
/* The eventfd behind R_SIGFD's descriptors, once there is one: readable while sig_pending is not 0. */
static _Atomic int sig_fd = -1;
/* Held by what takes signals or makes sig_fd (any thread), never by on_signal(). */
static pthread_mutex_t sig_lock = PTHREAD_MUTEX_INITIALIZER;

static void die(const char *what)
{
	fprintf(stderr, "kwwasi: %s: %s\n", what, strerror(errno));
	exit(126);
}

/* Growable output buffer. */
struct buf {
	uint8_t *p;
	size_t len, cap;
};

/* Room for `size` bytes in all. */
static void breserve(struct buf *b, size_t size)
{
	if (size > b->cap) {
		size_t cap = b->cap ? b->cap : 256;

		while (cap < size)
			cap *= 2;
		b->p = realloc(b->p, cap);
		if (!b->p) {
			errno = ENOMEM;
			die("realloc");
		}
		b->cap = cap;
	}
}

static void *bspace(struct buf *b, size_t n)
{
	breserve(b, b->len + n);
	b->len += n;
	return b->p + b->len - n;
}

/* Drop a buffer that grew beyond KEEP (an unusually large request), so it does not stay with this process. */
static void btrim(struct buf *b)
{
	if (b->cap > KEEP) {
		free(b->p);
		*b = (struct buf){ 0 };
	}
}

static void bput(struct buf *b, const void *p, size_t n)
{
	memcpy(bspace(b, n), p, n);
}

static void bu32(struct buf *b, uint32_t v)
{
	bput(b, &v, 4); /* the guest is little-endian */
}

static void bu64(struct buf *b, uint64_t v)
{
	bput(b, &v, 8);
}

static void bstr(struct buf *b, const char *s)
{
	bu32(b, strlen(s));
	bput(b, s, strlen(s));
}

/* What came from the host: rx.p[rx_at, rx.len) is not used yet (it came with the frame before it). */
static __thread struct buf rx;
static __thread size_t rx_at;

/*
 * The connection to the host is gone (err: why, 0 for an orderly close):
 * the host ended the program (its machine stopped, or it was killed
 * there), or this machine was restored from a snapshot, which keeps no
 * running WASI program (the kernel resets every vsock connection the host
 * does not keep).
 */
static void lost(int err)
{
	/* A wasm thread's connection ends this thread only: the host closes it when that thread returned, and the program's decides the rest. */
	if (thread_conn) {
		if (t_timer >= 0)
			syscall(SYS_timer_delete, t_timer);
		if (t_info) {
			syscall(SYS_rt_sigprocmask, SIG_SETMASK, &(uint64_t){ ~0ull }, NULL, 8);
			free(t_info);
			t_info = NULL;
		}
		own[sock] = 0;
		close(sock);
		free(rx.p);
		rx = (struct buf){ 0 };
		pthread_exit(NULL);
	}
	if (err)
		fprintf(stderr, "kwwasi: lost the connection to the host (%s): the host ended the program, "
			"or the machine was restored from a snapshot, which does not keep running WASI programs\n", strerror(err));
	else
		fprintf(stderr, "kwwasi: the host closed the connection\n");
	exit(126);
}

/* Has the host sent more than the frames taken so far? */
static int rx_pending(void)
{
	return rx_at < rx.len;
}

/* Read from the host until rx holds `want` bytes, taking whatever else has come too; -1 at the connection's end (errno, 0 for an orderly close). */
static int rx_fill(size_t want)
{
	breserve(&rx, want > RX_MIN ? want : RX_MIN);
	while (rx.len < want) {
		ssize_t r = recv(sock, rx.p + rx.len, rx.cap - rx.len, 0);

		if (r < 0 && errno == EINTR)
			continue;
		if (r == 0)
			errno = 0; /* an orderly close */
		if (r <= 0)
			return -1;
		rx.len += r;
	}
	return 0;
}

/* The program ended on the host (an EXIT frame's payload): its message to stderr, its status. */
static void host_exit(const uint8_t *payload, uint32_t len)
{
	uint32_t code = 1;

	if (len >= 4)
		memcpy(&code, payload, 4);
	if (len > 4)
		fprintf(stderr, "%.*s\n", (int)(len - 4), payload + 4);
	exit(code & 0xff);
}

/* The next frame from the host: op and payload length in h, and its payload (valid until the next call). */
static void idle(void);
static void announce_before_reply(void);

static uint8_t *recv_frame(uint32_t h[2])
{
	if (rx_at == rx.len) {
		btrim(&rx);
		rx.len = rx_at = 0;
	} else if (rx_at) {
		memmove(rx.p, rx.p + rx_at, rx.len - rx_at);
		rx.len -= rx_at;
		rx_at = 0;
	}
	if (rx.len < HDR && !thread_conn && (threaded || sig_on))
		idle();
	/* A wasm thread's signals (WALI): on_signal() tells of those that come from here on. */
	if (t_info) {
		t_idle = 1;
		if (t_pending & ~soft_mask & ~t_told)
			announce_before_reply();
	}
	if (rx_fill(HDR))
		lost(errno);
	t_idle = 0;
	memcpy(h, rx.p, HDR);
	if (h[1] > MAX_FRAME) {
		fprintf(stderr, "kwwasi: oversized frame from the host\n");
		exit(126);
	}
	if (rx_fill(HDR + h[1]))
		lost(errno);
	rx_at = HDR + h[1];
	return rx.p + HDR;
}

/*
 * A send to the host failed (err). When the host ended the program while
 * a request was in flight (its worker failed), it sent EXIT and then shut
 * the connection: exit as it said. Else the connection is lost.
 */
static void send_failed(int err)
{
	for (;;) {
		ssize_t r;

		while (rx.len - rx_at >= HDR) {
			uint32_t h[2];

			memcpy(h, rx.p + rx_at, HDR);
			if (h[1] > MAX_FRAME)
				lost(err);
			if (h[1] > rx.len - rx_at - HDR)
				break;
			if (h[0] == OP_EXIT)
				host_exit(rx.p + rx_at + HDR, h[1]);
			rx_at += HDR + h[1];
		}
		breserve(&rx, rx.len + RX_MIN);
		r = recv(sock, rx.p + rx.len, rx.cap - rx.len, MSG_DONTWAIT);
		if (r < 0 && errno == EINTR)
			continue;
		if (r <= 0)
			break;
		rx.len += r;
	}
	lost(err);
}

/* Set when the host sent a frame while a request was in flight (wait_ready()): that request gets no reply. */
static __thread int host_spoke;

static void send_all(const void *p, size_t n);

/*
 * A system call that a signal ends with -EINTR also when it comes just
 * before the call, once *flag was cleared: on_signal() sets the flag, and
 * moves a thread that it finds between the look at it and the call's end
 * (also one the kernel would restart) to sys_intr_out. As libc does for
 * its cancellation points.
 */
long sys_intr(volatile int *flag, long nr, long a, long b, long c, long d, long e, long f);
extern const char sys_intr_look[], sys_intr_end[], sys_intr_out[];
__asm__(
	".text\n"
	".globl sys_intr, sys_intr_look, sys_intr_end, sys_intr_out\n"
	".type sys_intr, %function\n"
	"sys_intr:\n"
	"	mov x9, x0\n"
	"	mov x8, x1\n"
	"	mov x0, x2\n"
	"	mov x1, x3\n"
	"	mov x2, x4\n"
	"	mov x3, x5\n"
	"	mov x4, x6\n"
	"	mov x5, x7\n"
	"sys_intr_look:\n"
	"	ldr w10, [x9]\n"
	"	cbnz w10, sys_intr_out\n"
	"	svc #0\n"
	"sys_intr_end:\n"
	"	ret\n"
	"sys_intr_out:\n"
	"	mov x0, #-4\n"
	"	ret\n"
	".size sys_intr, . - sys_intr\n");

/*
 * WALI: kwwasi's own signal, one that its libc keeps for a pthread_cancel()
 * which is not used here, so no thread blocks it: watch()'s timer, or with
 * SI_LIBC one that stands for the signal in its value (do_tkill()).
 */
#define SIG_OWN 33
#define SI_LIBC (-100)

/* The kernel's struct sigaction (libc's refuses SIG_OWN), whose handler returns through sig_return. */
struct ksigaction {
	void (*handler)(int, siginfo_t *, void *);
	unsigned long flags;
	void (*restorer)(void);
	uint64_t mask;
};
#define SA_RESTORER 0x04000000
void sig_return(void);
__asm__(
	".text\n"
	".globl sig_return\n"
	".type sig_return, %function\n"
	"sig_return:\n"
	"	mov x8, #139\n"
	"	svc #0\n"
	".size sig_return, . - sig_return\n");

/* A signal the program catches, or a child's end (linux_enter()): note it, and wake whichever poll() waits. */
static void on_signal(int sig, siginfo_t *info, void *context)
{
	int e = errno;
	uint64_t one = 1, bit = 1ull << (sig - 1);

	uintptr_t pc = ((ucontext_t *)context)->uc_mcontext.pc;
	int libc = sig == SIG_OWN;

	/* WALI: a fault of this process itself, which its handler cannot mend (do_sigaction()). */
	if ((sig == SIGSEGV || sig == SIGBUS || sig == SIGILL || sig == SIGFPE || sig == SIGTRAP || sig == SIGSYS) && info->si_code > 0) {
		signal(sig, SIG_DFL);
		return;
	}
	t_intr = 1;
	if (pc >= (uintptr_t)sys_intr_look && pc < (uintptr_t)sys_intr_end)
		((ucontext_t *)context)->uc_mcontext.pc = (uintptr_t)sys_intr_out;
	if (libc) {
		if (info->si_code != SI_LIBC)
			return;
		sig = info->si_value.sival_int;
		bit = 1ull << (sig - 1);
	}
	if (t_info) {
		if (libc || (sig_caught & bit)) {
			t_info[sig] = *info;
			t_told &= ~bit;
			t_pending |= bit;
			t_new |= bit;
			if (t_idle)
				(void)!send(sock, (uint32_t[2]){ EV_SIGNAL, 0 }, HDR, MSG_NOSIGNAL);
		}
		errno = e;
		return;
	}
	if (libc || (sig_caught & bit)) {
		sig_info[sig] = *info;
		sig_told &= ~bit;
		sig_pending |= bit;
		sig_new |= bit;
		if (sig_fd >= 0)
			(void)!write(sig_fd, &one, sizeof(one));
	}
	(void)!write(sig_ev, &one, sizeof(one));
	errno = e;
}

/*
 * With sig_lock, after signals left sig_pending: sig_fd is readable only if
 * some are still there. One that comes before the read is seen after it.
 * The program shares the open file, and may have made it blocking.
 */
static void sig_sync(void)
{
	uint64_t n = 1;

	if (sig_fd < 0)
		return;
	if (!sig_pending)
		(void)!syscall(SYS_preadv2, sig_fd, &(struct iovec){ &n, sizeof(n) }, 1, -1L, -1L, RWF_NOWAIT);
	n = 1;
	if (sig_pending)
		(void)!write(sig_fd, &n, sizeof(n));
}

/* sig_ev was readable: tell the host of signals not taken yet (EV_SIGNAL), as a program that computes makes no request. */
static void announce(void)
{
	uint64_t n;

	(void)!read(sig_ev, &n, sizeof(n));
	if (sig_pending)
		send_all((uint32_t[2]){ EV_SIGNAL, 0 }, HDR);
}

/* WALI: before a REPLY, tell the host of signals that came and are not blocked (once each). */
static void announce_before_reply(void)
{
	uint64_t now = sig_pending & ~soft_mask & ~sig_told, own_now = t_pending & ~soft_mask & ~t_told;

	if (!now && !own_now)
		return;
	sig_told |= now;
	t_told |= own_now;
	send_all((uint32_t[2]){ EV_SIGNAL, 0 }, HDR);
}

/* Wait for the next request, announcing the signals that come meanwhile. */
static void idle(void)
{
	struct pollfd p[2] = { { .fd = sock, .events = POLLIN }, { .fd = sig_ev, .events = POLLIN } };

	do {
		p[0].revents = p[1].revents = 0;
		if (poll(p, 2, -1) < 0)
			continue;
		if (p[1].revents)
			announce();
	} while (!p[0].revents);
}

/* sys_intr()'s result as libc gives one. */
static long raw_errno(long r)
{
	if (r >= 0)
		return r;
	errno = -r;
	return -1;
}

static int64_t mono_ns(void)
{
	struct timespec ts;

	clock_gettime(CLOCK_MONOTONIC, &ts);
	return ts.tv_sec * 1000000000ll + ts.tv_nsec;
}

/*
 * poll() p[0, n) for `ns` (-1: for ever) together with the connection, so
 * that a program whose host went away does not keep this process waiting,
 * and on the program's own thread with sig_ev (another of WALI's: sys_intr()). p has room for two more.
 * The host sends nothing while a request is in flight, except EXIT for a
 * program that ended there. Returns how many are ready (0: the time is up),
 * or -errno: -EINTR, once, when a signal the program catches has come, is
 * not taken yet and nothing is ready; -ECANCELED when the host spoke (host_spoke: the
 * request is dropped, no reply).
 */
static int wait_fds(struct pollfd *p, int n, int64_t ns)
{
	int sig = linux_mode && !thread_conn, th = t_info != NULL;
	int64_t end = ns > 0 ? mono_ns() + ns : 0;

	p[n] = (struct pollfd){ .fd = sock, .events = POLLIN };
	if (sig)
		p[n + 1] = (struct pollfd){ .fd = sig_ev, .events = POLLIN };
	/* It came with the request (recv_frame() takes what has arrived). */
	if (rx_pending()) {
		host_spoke = 1;
		return -ECANCELED;
	}
	for (;;) {
		int pending, ms, last = !ns, k;

		t_intr = 0;
		pending = (sig && (sig_new & sig_pending & ~soft_mask)) || (th && (t_new & t_pending & ~soft_mask));
		if (t_want & (sig_pending | t_pending))
			return -EINTR;
		ms = pending || !ns ? 0 : -1;

		if (!pending && ns > 0) {
			int64_t left = end - mono_ns();

			left = left > 0 ? (left + 999999) / 1000000 : 0;
			last = left <= INT32_MAX;
			ms = last ? left : INT32_MAX;
		}
		if (th) {
			struct timespec ts = { ms / 1000, ms % 1000 * 1000000l };

			/* A look (ms 0) is not to be ended by the signal that is known. */
			k = raw_errno(sys_intr(&t_intr, SYS_ppoll, (long)p, n + 1, (long)(ms < 0 ? NULL : &ts), 0, 8, 0));
		} else {
			k = poll(p, n + 1 + sig, ms);
		}
		if (k < 0 && errno == EINTR)
			continue;
		if (k < 0)
			return -errno;
		if (!k && last)
			return 0;
		if (p[n].revents) {
			char c;
			ssize_t r = recv(sock, &c, 1, MSG_PEEK | MSG_DONTWAIT);

			if (r > 0) {
				host_spoke = 1;
				return -ECANCELED;
			}
			if (r == 0 || (errno != EAGAIN && errno != EINTR))
				lost(r < 0 ? errno : 0);
			k--;
		}
		if (sig && p[n + 1].revents) {
			announce();
			k--;
		}
		if (k > 0)
			return k;
		if (pending) {
			if (sig)
				sig_new &= soft_mask;
			t_new &= soft_mask;
			return -EINTR;
		}
	}
}

/*
 * What a read or write of a program's descriptor can do, for may_block():
 * not known yet, it cannot block, it may, or it may and the descriptor is
 * a socket (written with send(), below) or a pipe. A descriptor's file never changes,
 * so this is kept until the program closes or replaces it.
 */
enum { KIND_UNKNOWN, KIND_NEVER, KIND_MAY, KIND_SOCK, KIND_PIPE };

/*
 * Before an operation that may block for long (a read or write of a
 * blocking pipe, tty or socket), wait until fd is ready (wait_fds()).
 * Returns 0 to go on with the operation, else the errno to answer.
 */
static int64_t sock_timeout(int fd, int opt);
static int fd_kind(int fd);

static int wait_ready(int fd, short events)
{
	struct pollfd p[3] = { { .fd = fd, .events = events } };
	int fl = fcntl(fd, F_GETFL), k;

	if (fl < 0 || (fl & O_NONBLOCK))
		return 0;
	/* Not open for it (a pipe's other end): EBADF at once. */
	if ((fl & O_ACCMODE) == (events & POLLIN ? O_WRONLY : O_RDONLY))
		return 0;
	/* WALI: as the kernel would, for as long as the socket's timeout says. */
	if (wali_mode && fd_kind(fd) == KIND_SOCK) {
		k = wait_fds(p, 1, sock_timeout(fd, events & POLLIN ? SO_RCVTIMEO : SO_SNDTIMEO));
		if (!k)
			return EAGAIN;
	} else {
		k = wait_fds(p, 1, -1);
	}
	return k == -EINTR || k == -ECANCELED ? -k : 0;
}

#define KINDS 512 /* kwwasi's own descriptors are at 512 and above */
static uint8_t kind[KINDS];

static void forget_kind(int fd)
{
	if (fd >= 0 && fd < KINDS)
		kind[fd] = KIND_UNKNOWN;
}

/*
 * Can a read or write of fd block for long, so that wait_ready() must
 * watch the connection meanwhile? Not for a directory, /dev/null, zero,
 * full or urandom, or a regular file on a file system whose files are
 * always ready (poll() reports them so at once, which is all wait_ready()
 * would see); a regular file elsewhere (procfs's kmsg, tracefs's
 * trace_pipe, FUSE) may, as may pipes, ttys, sockets and other devices.
 */
static int fd_kind(int fd)
{
	struct stat st;
	struct statfs fs;
	int k = KIND_MAY;

	if (fd >= 0 && fd < KINDS && kind[fd])
		return kind[fd];
	if (fstat(fd, &st) < 0)
		return KIND_MAY; /* wait_ready() and the operation report it */
	if (S_ISSOCK(st.st_mode)) {
		k = KIND_SOCK;
	} else if (S_ISFIFO(st.st_mode)) {
		k = KIND_PIPE;
	} else if (S_ISDIR(st.st_mode)) {
		k = KIND_NEVER;
	} else if (S_ISCHR(st.st_mode)) {
		/* drivers/char/mem.c: 3 null, 5 zero, 7 full, 9 urandom (not 8 random, 11 kmsg) */
		unsigned int mi = minor(st.st_rdev);

		if (major(st.st_rdev) == 1 && (mi == 3 || mi == 5 || mi == 7 || mi == 9))
			k = KIND_NEVER;
	} else if (S_ISREG(st.st_mode) && fstatfs(fd, &fs) == 0) {
		switch ((unsigned long)fs.f_type) {
		case 0x01021994: /* tmpfs */
		case 0x858458f6: /* ramfs (the initramfs) */
		case 0x0000ef53: /* ext2, ext3, ext4 */
		case 0x794c7630: /* overlayfs */
		case 0x01021997: /* 9p */
		case 0x73717368: /* squashfs */
		case 0xe0f5e1e2: /* erofs */
		case 0x00004d44: /* vfat */
		case 0x9123683e: /* btrfs */
		case 0x58465342: /* xfs */
			k = KIND_NEVER;
			break;
		}
	}
	if (fd >= 0 && fd < KINDS)
		kind[fd] = k;
	return k;
}

static int may_block(int fd)
{
	return fd_kind(fd) != KIND_NEVER;
}

static void send_all(const void *p, size_t n)
{
	const uint8_t *c = p;

	while (n) {
		ssize_t w = send(sock, c, n, MSG_NOSIGNAL);

		if (w < 0 && errno == EINTR)
			continue;
		if (w <= 0)
			send_failed(w < 0 ? errno : 0);
		c += w;
		n -= w;
	}
}

/* Start a frame in b: room for its header, which send_frame() fills in. */
static void bframe(struct buf *b)
{
	b->len = 0;
	bspace(b, HDR);
}

/* Send the frame begun in b with bframe(), header and payload with one send(). */
static void send_frame(uint32_t op, struct buf *b)
{
	uint32_t h[2] = { op, b->len - HDR };

	memcpy(b->p, h, HDR);
	send_all(b->p, b->len);
}

/* A request's payload, read front to back. */
struct req {
	const uint8_t *p, *end;
	int bad;
};

static uint32_t ru32(struct req *r)
{
	uint32_t v = 0;

	if (r->end - r->p < 4) {
		r->bad = 1;
		return 0;
	}
	memcpy(&v, r->p, 4);
	r->p += 4;
	return v;
}

static uint64_t ru64(struct req *r)
{
	uint64_t v = 0;

	if (r->end - r->p < 8) {
		r->bad = 1;
		return 0;
	}
	memcpy(&v, r->p, 8);
	r->p += 8;
	return v;
}

/* A string as a NUL-terminated copy (freed with the request). */
static char *rstr(struct req *r, char **owned)
{
	uint32_t n = ru32(r);
	char *s;

	if (r->bad || (size_t)(r->end - r->p) < n) {
		r->bad = 1;
		return "";
	}
	s = malloc(n + 1);
	memcpy(s, r->p, n);
	s[n] = 0;
	r->p += n;
	for (int i = 0; i < 2; i++)
		if (!owned[i]) {
			owned[i] = s;
			break;
		}
	return s;
}

/* The rest of the payload as a NUL-terminated path. */
static char *rrest(struct req *r, char **owned)
{
	size_t n = r->end - r->p;
	char *s = malloc(n + 1);

	memcpy(s, r->p, n);
	s[n] = 0;
	r->p = r->end;
	for (int i = 0; i < 2; i++)
		if (!owned[i]) {
			owned[i] = s;
			break;
		}
	return s;
}

static void put_stat(struct buf *b, const struct stat *st)
{
	bu64(b, st->st_dev);
	bu64(b, st->st_ino);
	bu64(b, st->st_nlink);
	bu64(b, st->st_size);
	bu64(b, (uint64_t)st->st_atim.tv_sec * 1000000000u + st->st_atim.tv_nsec);
	bu64(b, (uint64_t)st->st_mtim.tv_sec * 1000000000u + st->st_mtim.tv_nsec);
	bu64(b, (uint64_t)st->st_ctim.tv_sec * 1000000000u + st->st_ctim.tv_nsec);
	bu32(b, st->st_mode);
}

/*
 * Open flags cross the connection with their asm-generic values, whatever
 * the guest's architecture uses (arm64 has its own O_DIRECTORY and
 * O_NOFOLLOW). The access mode is the low two bits everywhere.
 */
static const struct { int wire, flag; } open_flags[] = {
	{ 0x40, O_CREAT }, { 0x80, O_EXCL }, { 0x200, O_TRUNC }, { 0x400, O_APPEND },
	{ 0x800, O_NONBLOCK }, { 0x1000, O_DSYNC }, { 0x101000, O_SYNC },
	{ 0x10000, O_DIRECTORY }, { 0x20000, O_NOFOLLOW },
};

static int flags_from_wire(int wire)
{
	int fl = wire & O_ACCMODE;

	for (size_t i = 0; i < sizeof(open_flags) / sizeof(*open_flags); i++)
		if ((wire & open_flags[i].wire) == open_flags[i].wire)
			fl |= open_flags[i].flag;
	return fl;
}

static int flags_to_wire(int fl)
{
	int wire = fl & O_ACCMODE;

	for (size_t i = 0; i < sizeof(open_flags) / sizeof(*open_flags); i++)
		if ((fl & open_flags[i].flag) == open_flags[i].flag)
			wire |= open_flags[i].wire;
	return wire;
}

static uint8_t wasi_type(unsigned char d_type)
{
	switch (d_type) {
	case DT_BLK: return 1;
	case DT_CHR: return 2;
	case DT_DIR: return 3;
	case DT_REG: return 4;
	case DT_SOCK: return 6;
	case DT_LNK: return 7;
	default: return 0;
	}
}

struct linux_dirent64 {
	uint64_t d_ino;
	int64_t d_off;
	unsigned short d_reclen;
	unsigned char d_type;
	char d_name[];
};

/* fd_readdir: entries from `cookie` on, as WASI dirents, cut at `len`. */
#define RAW 32768
static int do_readdir(int fd, uint32_t len, uint64_t cookie, struct buf *out)
{
	static __thread char *raw;
	size_t start = out->len;

	if (!raw && !(raw = malloc(RAW)))
		return ENOMEM;

	if (lseek(fd, cookie, SEEK_SET) < 0)
		return errno;
	while (out->len - start < len) {
		long n = syscall(SYS_getdents64, fd, raw, RAW);

		if (n < 0)
			return errno;
		if (n == 0)
			break;
		for (long at = 0; at < n && out->len - start < len;) {
			struct linux_dirent64 *d = (void *)(raw + at);
			size_t nl = strlen(d->d_name), room = len - (out->len - start);
			uint8_t ent[24] = { 0 };
			uint64_t next = d->d_off;
			uint32_t nl32 = nl;

			memcpy(ent, &next, 8);
			memcpy(ent + 8, &d->d_ino, 8);
			memcpy(ent + 16, &nl32, 4);
			ent[20] = wasi_type(d->d_type);
			bput(out, ent, room < 24 ? room : 24);
			room = len - (out->len - start);
			bput(out, d->d_name, room < nl ? room : nl);
			at += d->d_reclen;
		}
	}
	return 0;
}

static struct timespec ts_of(int64_t ns)
{
	if (ns == -1)
		return (struct timespec){ .tv_nsec = UTIME_NOW };
	if (ns == -2)
		return (struct timespec){ .tv_nsec = UTIME_OMIT };
	return (struct timespec){ .tv_sec = ns / 1000000000, .tv_nsec = ns % 1000000000 };
}

/* The module's identity (see the top). */
static void put_identity(struct buf *b, const struct stat *st, uint64_t flags)
{
	bu64(b, st->st_size);
	bu64(b, st->st_dev);
	bu64(b, st->st_ino);
	bu64(b, (uint64_t)st->st_mtim.tv_sec * 1000000000u + st->st_mtim.tv_nsec);
	bu64(b, (uint64_t)st->st_ctim.tv_sec * 1000000000u + st->st_ctim.tv_nsec);
	bu64(b, flags);
}

/* MODULE asked for the module (fd, `size` bytes as START said): DATA pieces, then END. */
static void send_module(int fd, const char *path, uint64_t size)
{
	static uint8_t piece[HDR + CHUNK];
	struct buf end = { 0 };
	struct stat st;

	for (uint64_t at = 0; at < size;) {
		size_t want = size - at < CHUNK ? size - at : CHUNK;
		ssize_t n = pread(fd, piece + HDR, want, at);
		uint32_t h[2] = { OP_DATA, n };

		if (n < 0 && errno == EINTR)
			continue;
		if (n <= 0) {
			if (!n)
				errno = ESTALE; /* shorter than when it was opened */
			die(path);
		}
		memcpy(piece, h, HDR);
		send_all(piece, HDR + n);
		at += n;
	}
	if (fstat(fd, &st) < 0)
		die(path);
	bframe(&end);
	put_identity(&end, &st, 0);
	send_frame(OP_END, &end);
	free(end.p);
}

/* Does the first n bytes of path name something under dirfd (not following a last symlink)? */
static int exists(int dirfd, const char *path, size_t n)
{
	char p[4096];
	struct stat st;

	if (n >= sizeof(p))
		return 0;
	memcpy(p, path, n);
	p[n] = 0;
	return fstatat(dirfd, n ? p : ".", &st, AT_SYMLINK_NOFOLLOW) == 0;
}

/*
 * The directory a path on dirfd is resolved from (see the top): dirfd
 * itself, or for the program's "/" (virt_fd), AT_FDCWD or root_fd.
 * `creating`: the path names a new entry (O_CREAT, mkdir, a link's or
 * rename's new name).
 */
static int resolve(int dirfd, const char *path, int creating)
{
	size_t x, n, d;
	int c, r, use;

	if (dirfd != virt_fd || virt_fd < 0)
		return dirfd;
	if (path[0] == '/')
		return root_fd;
	if (strict_cwd || !path[0] || !strcmp(path, ".") || !strcmp(path, "..") || !strncmp(path, "./", 2) || !strncmp(path, "../", 3))
		return AT_FDCWD;
	x = strcspn(path, "/");
	c = exists(AT_FDCWD, path, x);
	r = exists(root_fd, path, x);
	if (!c && !r)
		return AT_FDCWD;
	n = strlen(path);
	while (n > x && path[n - 1] == '/')
		n--;
	if (c != r) {
		use = c ? AT_FDCWD : root_fd;
		/* Only a new entry named like one in "/" ("mkdir lib") may have meant the cwd. */
		if (!creating || c || n > x)
			return use;
	} else {
		/* Both have it: where the whole path, else its parent, exists in only one. */
		int fc = exists(AT_FDCWD, path, n), fr = exists(root_fd, path, n);

		if (fc == fr && !fc) {
			for (d = n; d > x && path[d - 1] != '/'; d--)
				;
			while (d > x && path[d - 1] == '/')
				d--;
			fc = exists(AT_FDCWD, path, d);
			fr = exists(root_fd, path, d);
		}
		use = fc != fr ? (fc ? AT_FDCWD : root_fd) : prefer_root ? root_fd : AT_FDCWD;
	}
	if (warn_collision) {
		warn_collision = 0;
		fprintf(stderr, "kwwasi: warning: \"%s\" may mean ./%s or /%s (a WASI program cannot say which); used %s%s. "
			"KWWASI_CWD=auto, root, cwd or off chooses and silences this\n", path, path, path, use == AT_FDCWD ? "./" : "/", path);
	}
	return use;
}

static int spawn_thread(uint32_t arg, int *tid);
static int high(int fd, int at);
static int dup_high(int fd, int at);
static void mod_gone(void);

/*
 * The Linux module (the top): R_SYSCALL's system calls, by arm64 number.
 * An argument is a number (KIND_IMM) or a buffer whose bytes cross the
 * connection (in, out, both), which becomes a pointer here; `struct sarg`
 * says for each call what each argument must be, so that no call reads or
 * writes memory of this process beyond the program's own bytes.
 */
enum { KIND_IMM, KIND_IN, KIND_OUT, KIND_INOUT };

enum {
	T_INT,   /* a number */
	T_FD,    /* a descriptor (not one of kwwasi's own) */
	T_NULL,  /* a pointer this side takes as NULL only */
	T_STR,   /* a NUL-terminated string */
	T_FIXED, /* `n` bytes (a struct) */
	T_COUNT, /* as many elements of `n` bytes as argument `k` says */
	T_LEN,   /* a socklen_t, the size of the buffer before it (T_SOCK), updated */
	T_SOCK,  /* as many bytes as the T_LEN that is argument `k` says */
	T_ANY,   /* any number of bytes: the call is told how many (do_msg()) */
};

struct sarg {
	uint8_t t, dir, k;
	uint16_t n;
};

#define I { T_INT, 0, 0, 0 }
#define F { T_FD, 0, 0, 0 }
#define NUL { T_NULL, 0, 0, 0 }
#define S { T_STR, KIND_IN, 0, 0 }
#define IN(n) { T_FIXED, KIND_IN, 0, n }
#define OUT(n) { T_FIXED, KIND_OUT, 0, n }
#define INOUT(n) { T_FIXED, KIND_INOUT, 0, n }
#define INN(k, n) { T_COUNT, KIND_IN, k, n }
#define OUTN(k, n) { T_COUNT, KIND_OUT, k, n }
#define INOUTN(k, n) { T_COUNT, KIND_INOUT, k, n }
#define SOCKN(k) { T_SOCK, KIND_OUT, k, 0 }
#define LEN { T_LEN, KIND_INOUT, 0, 4 }
#define INANY { T_ANY, KIND_IN, 0, 0 }
#define OUTANY { T_ANY, KIND_OUT, 0, 0 }

#define ANY 0xffffffffu

/* `cmd`: for this second argument only (ioctl, fcntl). `count`: its result counts the elements of a T_COUNT output that it wrote. */
static const struct syscall_rule {
	uint16_t nr;
	uint8_t nargs, count;
	uint32_t cmd;
	struct sarg a[6];
} rules[] = {
	/* This process. */
	{ SYS_getpid, 0, 0, ANY, { I } },
	{ SYS_getppid, 0, 0, ANY, { I } },
	{ SYS_gettid, 0, 0, ANY, { I } },
	{ SYS_getuid, 0, 0, ANY, { I } },
	{ SYS_geteuid, 0, 0, ANY, { I } },
	{ SYS_getgid, 0, 0, ANY, { I } },
	{ SYS_getegid, 0, 0, ANY, { I } },
	{ SYS_getgroups, 2, 1, ANY, { I, OUTN(0, 4) } },
	{ SYS_setpgid, 2, 0, ANY, { I, I } },
	{ SYS_getpgid, 1, 0, ANY, { I } },
	{ SYS_getsid, 1, 0, ANY, { I } },
	{ SYS_setsid, 0, 0, ANY, { I } },
	{ SYS_umask, 1, 0, ANY, { I } },
	{ SYS_getpriority, 2, 0, ANY, { I, I } },
	{ SYS_setpriority, 3, 0, ANY, { I, I, I } },
	{ SYS_getrusage, 2, 0, ANY, { I, OUT(144) } },
	{ SYS_prlimit64, 4, 0, ANY, { I, I, NUL, OUT(16) } }, /* reads only: this process needs its own limits */
	{ SYS_times, 1, 0, ANY, { OUT(32) } },
	{ SYS_getcwd, 2, 1, ANY, { OUTN(1, 1), I } },
	{ SYS_chdir, 1, 0, ANY, { S } },
	{ SYS_fchdir, 1, 0, ANY, { F } },
	/* Others. */
	{ SYS_kill, 2, 0, ANY, { I, I } },
	{ SYS_wait4, 4, 0, ANY, { I, OUT(4), I, OUT(144) } },
	{ SYS_pidfd_open, 2, 0, ANY, { I, I } },
	{ SYS_pidfd_send_signal, 4, 0, ANY, { F, I, NUL, I } },
	/* The system. */
	{ SYS_uname, 1, 0, ANY, { OUT(390) } },
	{ SYS_sysinfo, 1, 0, ANY, { OUT(112) } },
	{ SYS_sched_getaffinity, 3, 1, ANY, { I, I, OUTN(1, 1) } },
	/* Descriptors. */
	{ SYS_close, 1, 0, ANY, { F } },
	{ SYS_dup, 1, 0, ANY, { F } },
	{ SYS_dup3, 3, 0, ANY, { F, F, I } },
	{ SYS_pipe2, 2, 0, ANY, { OUT(8), I } },
	{ SYS_ppoll, 5, 0, ANY, { INOUTN(1, 8), I, IN(16), NUL, I } },
	{ SYS_fcntl, 3, 0, F_DUPFD, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_DUPFD_CLOEXEC, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_GETFD, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_SETFD, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_GETFL, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_SETFL, { F, I, I } },
	/* struct flock is arm64's: i16 type, whence, 4 bytes, i64 start, len, i32 pid, 4 bytes. */
	{ SYS_fcntl, 3, 0, F_GETLK, { F, I, INOUT(32) } },
	{ SYS_fcntl, 3, 0, F_SETLK, { F, I, IN(32) } },
	{ SYS_fcntl, 3, 0, F_SETLKW, { F, I, IN(32) } },
	{ SYS_fcntl, 3, 0, F_OFD_GETLK, { F, I, INOUT(32) } },
	{ SYS_fcntl, 3, 0, F_OFD_SETLK, { F, I, IN(32) } },
	{ SYS_fcntl, 3, 0, F_OFD_SETLKW, { F, I, IN(32) } },
	{ SYS_flock, 2, 0, ANY, { F, I } },
	/* struct epoll_event is arm64's, not packed: u32 events, 4 bytes, u64 data. */
	{ SYS_epoll_create1, 1, 0, ANY, { I } },
	{ SYS_epoll_ctl, 4, 0, ANY, { F, I, F, IN(16) } },
	{ SYS_epoll_pwait, 6, 1, ANY, { F, OUTN(2, 16), I, I, NUL, I } },
	{ SYS_eventfd2, 2, 0, ANY, { I, I } },
	/* struct itimerspec: i64 interval s, ns, value s, ns. */
	{ SYS_timerfd_create, 2, 0, ANY, { I, I } },
	{ SYS_timerfd_settime, 4, 0, ANY, { F, I, IN(32), OUT(32) } },
	{ SYS_timerfd_gettime, 2, 0, ANY, { F, OUT(32) } },
	{ SYS_ioctl, 3, 0, TCGETS, { F, I, OUT(36) } },
	{ SYS_ioctl, 3, 0, TCSETS, { F, I, IN(36) } },
	{ SYS_ioctl, 3, 0, TCSETSW, { F, I, IN(36) } },
	{ SYS_ioctl, 3, 0, TCSETSF, { F, I, IN(36) } },
	{ SYS_ioctl, 3, 0, TCSBRK, { F, I, I } },
	{ SYS_ioctl, 3, 0, TCFLSH, { F, I, I } },
	{ SYS_ioctl, 3, 0, TIOCGWINSZ, { F, I, OUT(8) } },
	{ SYS_ioctl, 3, 0, TIOCSWINSZ, { F, I, IN(8) } },
	{ SYS_ioctl, 3, 0, TIOCGPGRP, { F, I, OUT(4) } },
	{ SYS_ioctl, 3, 0, TIOCSPGRP, { F, I, IN(4) } },
	{ SYS_ioctl, 3, 0, TIOCSCTTY, { F, I, I } },
	{ SYS_ioctl, 3, 0, TIOCGPTN, { F, I, OUT(4) } },
	{ SYS_ioctl, 3, 0, TIOCSPTLCK, { F, I, IN(4) } },
	{ SYS_ioctl, 3, 0, FIONREAD, { F, I, OUT(4) } },
	{ SYS_ioctl, 3, 0, FIONBIO, { F, I, IN(4) } },
	{ SYS_ioctl, 3, 0, SIOCGIFINDEX, { F, I, INOUT(40) } },
	/* Files, where WASI has no call or says less (st_mode, modes, a FIFO, the cwd). */
	{ SYS_openat, 4, 0, ANY, { F, S, I, I } },
	{ SYS_fstat, 2, 0, ANY, { F, OUT(128) } },
	{ SYS_newfstatat, 4, 0, ANY, { F, S, OUT(128), I } },
	{ SYS_statx, 5, 0, ANY, { F, S, I, I, OUT(256) } },
	{ SYS_statfs, 2, 0, ANY, { S, OUT(120) } },
	{ SYS_fstatfs, 2, 0, ANY, { F, OUT(120) } },
	{ SYS_faccessat, 3, 0, ANY, { F, S, I } },
	{ SYS_faccessat2, 4, 0, ANY, { F, S, I, I } },
	{ SYS_fchmod, 2, 0, ANY, { F, I } },
	{ SYS_fchmodat, 3, 0, ANY, { F, S, I } },
	{ SYS_fchown, 3, 0, ANY, { F, I, I } },
	{ SYS_fchownat, 5, 0, ANY, { F, S, I, I, I } },
	{ SYS_mknodat, 4, 0, ANY, { F, S, I, I } },
	{ SYS_inotify_init1, 1, 0, ANY, { I } },
	{ SYS_inotify_add_watch, 3, 0, ANY, { F, S, I } },
	{ SYS_inotify_rm_watch, 2, 0, ANY, { F, I } },
	/* Sockets. */
	{ SYS_socket, 3, 0, ANY, { I, I, I } },
	{ SYS_socketpair, 4, 0, ANY, { I, I, I, OUT(8) } },
	{ SYS_bind, 3, 0, ANY, { F, INN(2, 1), I } },
	{ SYS_listen, 2, 0, ANY, { F, I } },
	{ SYS_accept4, 4, 0, ANY, { F, SOCKN(2), LEN, I } },
	{ SYS_connect, 3, 0, ANY, { F, INN(2, 1), I } },
	{ SYS_getsockname, 3, 0, ANY, { F, SOCKN(2), LEN } },
	{ SYS_getpeername, 3, 0, ANY, { F, SOCKN(2), LEN } },
	{ SYS_sendto, 6, 0, ANY, { F, INN(2, 1), I, I, INN(5, 1), I } },
	{ SYS_recvfrom, 6, 1, ANY, { F, OUTN(2, 1), I, I, SOCKN(5), LEN } },
	/* The msghdr's parts, not a msghdr (the top). */
	{ SYS_sendmsg, 5, 0, ANY, { F, INANY, INANY, INANY, I } },
	{ SYS_recvmsg, 6, 0, ANY, { F, OUTANY, OUTANY, OUTANY, OUT(12), I } },
	{ SYS_setsockopt, 5, 0, ANY, { F, I, I, INN(4, 1), I } },
	{ SYS_getsockopt, 5, 0, ANY, { F, I, I, SOCKN(4), LEN } },
	{ SYS_shutdown, 2, 0, ANY, { F, I } },
};

/*
 * Those only WALI has (wali_mode), searched before rules[]. prctl's `cmd` is
 * its first argument. The set*id ones, prlimit64 and prctl are done by
 * do_syscall() itself.
 */
static const struct syscall_rule wali_rules[] = {
	{ SYS_getdents64, 3, 1, ANY, { F, OUTN(2, 1), I } },
	{ SYS_mkdirat, 3, 0, ANY, { F, S, I } },
	{ SYS_unlinkat, 3, 0, ANY, { F, S, I } },
	{ SYS_renameat2, 5, 0, ANY, { F, S, F, S, I } },
	{ SYS_linkat, 5, 0, ANY, { F, S, F, S, I } },
	{ SYS_symlinkat, 3, 0, ANY, { S, F, S } },
	{ SYS_readlinkat, 4, 1, ANY, { F, S, OUTN(3, 1), I } },
	{ SYS_utimensat, 4, 0, ANY, { F, S, IN(32), I } },
	{ SYS_truncate, 2, 0, ANY, { S, I } },
	{ SYS_fallocate, 4, 0, ANY, { F, I, I, I } },
	{ SYS_fadvise64, 4, 0, ANY, { F, I, I, I } },
	{ SYS_sync, 0, 0, ANY, { I } },
	{ SYS_chroot, 1, 0, ANY, { S } },
	{ SYS_memfd_create, 2, 0, ANY, { S, I } },
	{ SYS_sendfile, 4, 0, ANY, { F, F, INOUT(8), I } },
	{ SYS_signalfd4, 4, 0, ANY, { F, IN(8), I, I } },
	{ SYS_waitid, 5, 0, ANY, { I, I, OUT(128), I, OUT(144) } },
	{ SYS_getitimer, 2, 0, ANY, { I, OUT(32) } },
	{ SYS_setitimer, 3, 0, ANY, { I, IN(32), OUT(32) } },
	{ SYS_tkill, 2, 0, ANY, { I, I } },
	{ SYS_tgkill, 3, 0, ANY, { I, I, I } },
	{ SYS_prlimit64, 4, 0, ANY, { I, I, IN(16), OUT(16) } },
	{ SYS_setuid, 1, 0, ANY, { I } },
	{ SYS_setgid, 1, 0, ANY, { I } },
	{ SYS_setreuid, 2, 0, ANY, { I, I } },
	{ SYS_setregid, 2, 0, ANY, { I, I } },
	{ SYS_setresuid, 3, 0, ANY, { I, I, I } },
	{ SYS_setresgid, 3, 0, ANY, { I, I, I } },
	{ SYS_setgroups, 2, 0, ANY, { I, INN(0, 4) } },
	{ SYS_getxattr, 4, 1, ANY, { S, S, OUTN(3, 1), I } },
	{ SYS_fgetxattr, 4, 1, ANY, { F, S, OUTN(3, 1), I } },
	{ SYS_setxattr, 5, 0, ANY, { S, S, INN(3, 1), I, I } },
	{ SYS_fsetxattr, 5, 0, ANY, { F, S, INN(3, 1), I, I } },
	{ SYS_listxattr, 3, 1, ANY, { S, OUTN(2, 1), I } },
	{ SYS_flistxattr, 3, 1, ANY, { F, OUTN(2, 1), I } },
	{ SYS_prctl, 5, 0, PR_SET_NAME, { I, IN(16), I, I, I } },
	{ SYS_prctl, 5, 0, PR_GET_NAME, { I, OUT(16), I, I, I } },
	{ SYS_prctl, 5, 0, PR_SET_PDEATHSIG, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_GET_DUMPABLE, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_SET_DUMPABLE, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_GET_KEEPCAPS, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_SET_KEEPCAPS, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_CAPBSET_READ, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_SET_NO_NEW_PRIVS, { I, I, I, I, I } },
	{ SYS_prctl, 5, 0, PR_GET_NO_NEW_PRIVS, { I, I, I, I, I } },
	{ SYS_fcntl, 3, 0, F_GETOWN, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_SETOWN, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_GETSIG, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_SETSIG, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_GETOWN_EX, { F, I, OUT(8) } },
	{ SYS_fcntl, 3, 0, F_SETOWN_EX, { F, I, IN(8) } },
	{ SYS_fcntl, 3, 0, F_GETPIPE_SZ, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_SETPIPE_SZ, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_ADD_SEALS, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_GET_SEALS, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_GETLEASE, { F, I, I } },
	{ SYS_fcntl, 3, 0, F_SETLEASE, { F, I, I } },
	{ SYS_ioctl, 3, 0, TIOCNOTTY, { F, I, I } },
	{ SYS_ioctl, 3, 0, TIOCGSID, { F, I, OUT(4) } },
	{ SYS_ioctl, 3, 0, TIOCOUTQ, { F, I, OUT(4) } },
	{ SYS_ioctl, 3, 0, TIOCEXCL, { F, I, I } },
	{ SYS_ioctl, 3, 0, TIOCNXCL, { F, I, I } },
	{ SYS_ioctl, 3, 0, TIOCSTI, { F, I, IN(1) } },
	{ SYS_ioctl, 3, 0, TIOCPKT, { F, I, IN(4) } },
	{ SYS_ioctl, 3, 0, TCXONC, { F, I, I } },
	{ SYS_ioctl, 3, 0, FIOCLEX, { F, I, I } },
	{ SYS_ioctl, 3, 0, FIONCLEX, { F, I, I } },
	{ SYS_ioctl, 3, 0, FIOASYNC, { F, I, IN(4) } },
	{ SYS_ioctl, 3, 0, SIOCGIFFLAGS, { F, I, INOUT(40) } },
	{ SYS_ioctl, 3, 0, SIOCGIFADDR, { F, I, INOUT(40) } },
	{ SYS_ioctl, 3, 0, SIOCGIFNETMASK, { F, I, INOUT(40) } },
	{ SYS_ioctl, 3, 0, SIOCGIFBRDADDR, { F, I, INOUT(40) } },
	{ SYS_ioctl, 3, 0, SIOCGIFHWADDR, { F, I, INOUT(40) } },
	{ SYS_ioctl, 3, 0, SIOCGIFMTU, { F, I, INOUT(40) } },
	{ SYS_ioctl, 3, 0, SIOCGIFNAME, { F, I, INOUT(40) } },
};

#undef I
#undef F
#undef NUL
#undef S
#undef IN
#undef OUT
#undef INOUT
#undef INN
#undef OUTN
#undef INOUTN
#undef SOCKN
#undef LEN
#undef INANY
#undef OUTANY

/* WALI: /proc/self/exe is the program's file; other paths are as they are. */
static const char *exe_for(const char *path)
{
	char own_exe[40];

	if (!wali_mode || !exe_path || !path || strncmp(path, "/proc/", 6))
		return path;
	snprintf(own_exe, sizeof(own_exe), "/proc/%d/exe", getpid());
	return strcmp(path, "/proc/self/exe") && strcmp(path, "/proc/thread-self/exe") && strcmp(path, own_exe) ? path : exe_path;
}

static const struct syscall_rule *rule_for(uint32_t nr, uint32_t first, uint32_t cmd)
{
	if (wali_mode)
		for (size_t i = 0; i < sizeof(wali_rules) / sizeof(*wali_rules); i++)
			if (wali_rules[i].nr == nr && (wali_rules[i].cmd == ANY || wali_rules[i].cmd == (nr == SYS_prctl ? first : cmd)))
				return &wali_rules[i];
	for (size_t i = 0; i < sizeof(rules) / sizeof(*rules); i++)
		if (rules[i].nr == nr && (rules[i].cmd == ANY || rules[i].cmd == cmd))
			return &rules[i];
	return NULL;
}

/* A socket's SO_RCVTIMEO or SO_SNDTIMEO (ns, -1 for none), which wait_fds() waits for in the kernel's place. */
static int64_t sock_timeout(int fd, int opt)
{
	struct timeval tv = { 0 };
	socklen_t n = sizeof(tv);

	if (getsockopt(fd, SOL_SOCKET, opt, &tv, &n) < 0 || (!tv.tv_sec && !tv.tv_usec))
		return -1;
	return tv.tv_sec > INT32_MAX ? -1 : tv.tv_sec * 1000000000ll + tv.tv_usec * 1000ll;
}

/* When a call that begins to wait now has to end for that timeout (mono_ns()), 0 for never. */
static int64_t sock_end(int fd, int opt)
{
	int64_t ns = sock_timeout(fd, opt);

	return ns < 0 ? 0 : mono_ns() + ns;
}

/*
 * Wait for a blocking socket: 0 to try again, else the call's -errno
 * (`late` once it is `end`, sock_end()'s). `blind`: for what poll() does
 * not tell, a Unix socket's receiver whose queue is full; try again in
 * 10 ms.
 */
static long sock_wait(int fd, short events, int64_t end, int late, int blind)
{
	struct pollfd p[3] = { { .fd = fd, .events = events } };
	int64_t left = end ? end - mono_ns() : -1;
	int nap = blind && (!end || left > 10000000), k;

	if (end && left <= 0)
		return -late;
	k = wait_fds(p, !blind, nap ? 10000000 : left);
	return k > 0 || (!k && nap) ? 0 : k ? k : -late;
}

static int blocking(int fd)
{
	int fl = fcntl(fd, F_GETFL);

	return fl >= 0 && !(fl & O_NONBLOCK);
}

/* Does accept() wait on it? On any other descriptor it fails at once. */
static int listening(int fd)
{
	int on = 0;
	socklen_t n = sizeof(on);

	return !getsockopt(fd, SOL_SOCKET, SO_ACCEPTCONN, &on, &n) && on;
}

static int is_tcp(int fd)
{
	int proto = 0;
	socklen_t n = sizeof(proto);

	return !getsockopt(fd, SOL_SOCKET, SO_PROTOCOL, &proto, &n) && proto == IPPROTO_TCP;
}

/* A system call's result as the kernel gives it (-errno). */
static long raw(long r)
{
	return r < 0 ? -errno : r;
}

/* A blocking connect() that waits in wait_fds(): the connection goes on after an EINTR, as Linux's does. */
static long do_connect(int fd, const void *addr, socklen_t n)
{
	int fl = fcntl(fd, F_GETFL), err = 0;
	socklen_t en = sizeof(err);
	int64_t end = 0;
	long r;

	if (fl < 0 || (fl & O_NONBLOCK))
		return raw(connect(fd, addr, n));
	for (int first = 1;; first = 0) {
		fcntl(fd, F_SETFL, fl | O_NONBLOCK);
		r = raw(connect(fd, addr, n));
		fcntl(fd, F_SETFL, fl);
		if (r != -EAGAIN)
			break;
		/* A Unix socket whose backlog is full. */
		if (first)
			end = sock_end(fd, SO_SNDTIMEO);
		r = sock_wait(fd, 0, end, EAGAIN, 1);
		if (r)
			return r;
	}
	/* EALREADY: begun by a call that a signal or its timeout ended. */
	if (r != -EINPROGRESS && r != -EALREADY)
		return r;
	r = sock_wait(fd, POLLOUT, sock_end(fd, SO_SNDTIMEO), -r, 0);
	if (r)
		return r;
	if (getsockopt(fd, SOL_SOCKET, SO_ERROR, &err, &en) < 0)
		return -errno;
	/* A blocking connect() that fails leaves the socket ready for another; this one, begun as a nonblocking one, would fail the next too. */
	if (err)
		connect(fd, &(struct sockaddr){ .sa_family = AF_UNSPEC }, sizeof(struct sockaddr));
	return -err;
}

/*
 * wait4() that waits in wait_fds(): a child's end writes sig_ev (SIGCHLD),
 * which the program's own thread watches; others look again every 20 ms.
 */
static long do_wait4(pid_t pid, int *status, int options, void *usage)
{
	if (options & ~(WNOHANG | WUNTRACED | WCONTINUED))
		return -EINVAL;
	for (;;) {
		/* sig_ev also as a descriptor of the call's own, so that its event ends the wait. */
		struct pollfd p[3] = { { .fd = sig_ev, .events = POLLIN } };
		long r = raw(syscall(SYS_wait4, pid, status, options | WNOHANG, usage));
		int k;

		if (r || (options & WNOHANG))
			return r;
		k = thread_conn ? wait_fds(p, 0, 20000000) : wait_fds(p, 1, -1);
		if (k < 0)
			return k;
	}
}

/* epoll_pwait() that waits in wait_fds() for the epoll descriptor, which is readable while an event is ready. */
static long do_epoll_pwait(int ep, void *events, int max, int ms)
{
	int64_t end = ms > 0 ? mono_ns() + ms * 1000000ll : 0;

	for (;;) {
		struct pollfd p[3] = { { .fd = ep, .events = POLLIN } };
		int64_t left = -1;
		long r = raw(syscall(SYS_epoll_pwait, ep, events, max, 0, NULL, 0));
		int k;

		if (r || !ms)
			return r;
		if (ms > 0 && (left = end - mono_ns()) <= 0)
			return 0;
		k = wait_fds(p, 1, left);
		if (k <= 0)
			return k;
		/* Ready, unless another thread takes the event first. */
	}
}

/*
 * WALI: while a call waits in the kernel (sys_intr()), a timer ends it with
 * -EINTR every WATCH_NS, so that the thread looks whether the host is still
 * there, which wait_fds() does for the others.
 */
#define WATCH_NS 100000000l
static void watch(int on)
{
	struct itimerspec t = { { 0, on ? WATCH_NS : 0 }, { 0, on ? WATCH_NS : 0 } };

	if (t_timer < 0) {
		struct {
			uint64_t value;
			int signo, notify, tid, pad[11];
		} ev = { 0, SIG_OWN, 4 /* SIGEV_THREAD_ID */, gettid(), { 0 } };

		if (syscall(SYS_timer_create, CLOCK_MONOTONIC, &ev, &t_timer) < 0) {
			t_timer = -1;
			return;
		}
	}
	syscall(SYS_timer_settime, t_timer, 0, &t, NULL);
}

/* WALI: before a call waits in the kernel: -EINTR, once, for a signal as wait_fds() has it (which with no time to wait tells of none), -ECANCELED, or 0. */
static int look(void)
{
	struct pollfd p[2];
	int k = wait_fds(p, 0, 0);

	if (k)
		return k;
	if (!(!thread_conn && (sig_new & sig_pending & ~soft_mask)) && !(t_new & t_pending & ~soft_mask))
		return 0;
	if (!thread_conn)
		sig_new &= soft_mask;
	t_new &= soft_mask;
	return -EINTR;
}

/* WALI: a call that waits in the kernel: -EINTR, once, for a signal as wait_fds() has it, also one that came before the call. */
static long wait_call(long nr, long a, long b, long c, long d)
{
	long r;

	watch(1);
	do {
		r = look();
		if (r < 0)
			break;
		r = sys_intr(&t_intr, nr, a, b, c, d, 0, 0);
	} while (r == -EINTR);
	watch(0);
	return r;
}

/* WALI's wait4() and waitid(), which wait in the kernel. A child that has ended comes before a signal. */
static long do_wait(long nr, const uint64_t v[])
{
	int id = nr == SYS_waitid, k = 0, on = 0;
	siginfo_t none, *info = id && v[2] ? (siginfo_t *)(uintptr_t)v[2] : &none;
	long a[5] = { v[0], v[1], id ? (long)info : (long)v[2], v[3], id ? (long)v[4] : 0 }, options = v[2 + id], r;

	for (;;) {
		info->si_pid = 0;
		a[2 + id] = options | WNOHANG;
		r = raw(syscall(nr, a[0], a[1], a[2], a[3], a[4]));
		if (r || (options & WNOHANG) || (id && info->si_pid))
			break;
		if (k < 0) {
			r = k;
			break;
		}
		if (!on)
			watch(on = 1);
		k = look();
		if (k < 0)
			continue;
		a[2 + id] = options;
		r = sys_intr(&t_intr, nr, a[0], a[1], a[2], a[3], a[4], 0);
		if (r != -EINTR)
			break;
	}
	if (on)
		watch(0);
	return r;
}

/* WALI's openat(): that of a FIFO waits for its other end, and is ended by a signal. */
static long do_openat(int dir, const char *path, int flags, int mode)
{
	struct stat st;

	if ((flags & (O_NONBLOCK | O_PATH)) || fstatat(dir, path, &st, 0) < 0 || !S_ISFIFO(st.st_mode))
		return raw(syscall(SYS_openat, dir, path, flags, mode));
	return wait_call(SYS_openat, dir, (long)path, flags, mode);
}

/* WALI's sendfile(): all of it on a blocking descriptor, though the timer (watch()) ends the call. */
static long do_sendfile(int to, int from, void *off, size_t n)
{
	long done = 0, r;

	do {
		r = wait_call(SYS_sendfile, to, from, (long)off, n - done);
		if (r > 0)
			done += r;
	} while (r > 0 && t_intr && (size_t)done < n && blocking(to));
	return done ? done : r;
}

/*
 * WALI's write() to a pipe or socket: what fits at once, and on a blocking
 * one the rest as room comes (wait_fds()), until a signal or the socket's
 * timeout. -EOPNOTSUPP: a FIFO opened by its name knows no RWF_NOWAIT.
 */
static long do_write(int fd, const uint8_t *data, size_t n)
{
	int64_t end = 0;
	size_t done = 0;
	long r;

	for (int waited = 0;; waited = 1) {
		struct iovec v = { (void *)(data + done), n - done };

		r = raw(syscall(SYS_pwritev2, fd, &v, 1, -1L, -1L, RWF_NOWAIT));
		if (r > 0)
			done += r;
		if (done == n || (r < 0 && r != -EAGAIN) || !r || !blocking(fd))
			break;
		if (!waited && fd_kind(fd) == KIND_SOCK)
			end = sock_end(fd, SO_SNDTIMEO);
		r = sock_wait(fd, POLLOUT, end, EAGAIN, waited && r < 0);
		if (r)
			break;
	}
	return done ? (long)done : r;
}

/* WALI: did a blocking send of `n` bytes that did `r` leave some for another? Linux's sends all on a stream socket. */
static int send_more(int fd, long r, size_t n)
{
	int type = 0;
	socklen_t tl = sizeof(type);

	return wali_mode && r > 0 && (size_t)r < n && !getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &tl) && type == SOCK_STREAM;
}

/* flock() or fcntl()'s locks, `cmd` one that does not wait: with `wait`, tried until it is had (the top). */
static long do_lock(long nr, int fd, int cmd, void *arg, int wait)
{
	for (int64_t ns = 1000000;; ns = ns * 2 < LOCK_NS ? ns * 2 : LOCK_NS) {
		struct pollfd p[2];
		long r = raw(syscall(nr, fd, cmd, arg));
		int k;

		if (r != -EAGAIN || !wait)
			return r;
		k = wait_fds(p, 0, ns);
		if (k < 0)
			return k;
	}
}

/* A control message as arm64's kernel has it: this, then the data, then up to 7 bytes to a multiple of 8. */
struct cmsg {
	uint64_t len; /* with this header */
	int32_t level, type;
};
#ifndef SCM_PIDFD
#define SCM_PIDFD 4
#endif

/* May a control message with `n` bytes of data cross (the top)? */
static int cmsg_ok(const struct cmsg *c, size_t n, int send)
{
	if (c->level == SOL_SOCKET)
		return c->type == SCM_RIGHTS ? n % 4 == 0 : c->type == SCM_CREDENTIALS ? n == 12 : c->type == SCM_PIDFD && !send;
	return (c->level == IPPROTO_IP && c->type == IP_PKTINFO && n == 12) || (c->level == IPPROTO_IPV6 && c->type == IPV6_PKTINFO && n == 20);
}

/*
 * The control messages in `from` (n bytes), those that may cross, one after
 * the other in `to`, which has room for n: how many bytes, or -errno. One
 * that may not is an error to send, else left out and noted in *flags.
 */
static long copy_control(uint8_t *to, const uint8_t *from, size_t n, int send, int *flags)
{
	size_t out = 0;

	for (size_t at = 0; at < n;) {
		struct cmsg c;
		size_t room = n - at, size;

		if (room < sizeof(c)) {
			if (send)
				return -EINVAL;
			break;
		}
		memcpy(&c, from + at, sizeof(c));
		if (c.len < sizeof(c) || c.len > room) {
			if (send)
				return -EINVAL;
			break;
		}
		size = (c.len + 7) & ~7ull;
		if (size > room)
			size = room; /* the last one's padding may be missing */
		if (cmsg_ok(&c, c.len - sizeof(c), send)) {
			for (size_t i = sizeof(c); send && c.type == SCM_RIGHTS && c.level == SOL_SOCKET && i < c.len; i += 4) {
				int fd;

				memcpy(&fd, from + at + i, 4);
				if (own_fd(fd))
					return -EBADF;
			}
			memmove(to + out, from + at, size);
			out += size;
		} else if (send) {
			return -EINVAL;
		} else {
			*flags |= MSG_CTRUNC;
		}
		at += size;
	}
	return out;
}

/*
 * sendmsg() and recvmsg() of the name, data and control in p[1..3] (n their
 * sizes), waiting as sendto() does. A recvmsg() leaves in n what it wrote
 * of each, and the rest of the msghdr in `res`: u32 namelen, controllen, flags.
 */
static long do_msg(int fd, uint8_t *const p[], uint32_t n[], uint8_t *res, unsigned int flags)
{
	int send = !res, once = (flags & (send ? MSG_DONTWAIT : MSG_DONTWAIT | MSG_ERRQUEUE | MSG_OOB)) || !blocking(fd);
	int64_t end = 0;
	_Alignas(8) uint8_t control[CONTROL_MAX];
	struct iovec iov = { p[2], n[2] }; /* NULL with a size is the kernel's EFAULT */
	struct msghdr m;
	int proto = 0;
	socklen_t pl = sizeof(proto);
	long r, cn = 0, done = 0;

	if (send) {
		if (!p[3] && n[3])
			return -EFAULT;
		if (p[3] && n[3] > sizeof(control))
			return -ENOBUFS;
		if (p[3] && (cn = copy_control(control, p[3], n[3], 1, NULL)) < 0)
			return cn;
		flags = (flags | (wali_mode ? 0 : MSG_NOSIGNAL)) & ~MSG_ZEROCOPY; /* as sendto() */
	} else if (p[3]) {
		cn = n[3] < sizeof(control) ? n[3] : sizeof(control);
		memset(control, 0, cn); /* what the kernel leaves out (padding) */
	}
	for (int first = 1;; first = 0) {
		m = (struct msghdr){ .msg_name = p[1], .msg_namelen = p[1] ? n[1] : 0, .msg_iov = &iov, .msg_iovlen = 1,
			.msg_control = cn ? control : NULL, .msg_controllen = cn };
		r = raw(syscall(send ? SYS_sendmsg : SYS_recvmsg, fd, &m, flags | MSG_DONTWAIT));
		if (send && !once && send_more(fd, r, iov.iov_len)) {
			done += r;
			iov.iov_base = (uint8_t *)iov.iov_base + r;
			iov.iov_len -= r;
			cn = 0; /* the control went with the first */
			flags |= MSG_NOSIGNAL; /* what was sent is the result, also when the peer goes now */
			continue;
		}
		if (r != -EAGAIN || once)
			break;
		if (first)
			end = sock_end(fd, send ? SO_SNDTIMEO : SO_RCVTIMEO);
		r = sock_wait(fd, send ? POLLOUT : POLLIN, end, EAGAIN, send && !first);
		if (r)
			break;
	}
	if (send && done)
		return done + (r > 0 ? r : 0);
	if (r < 0 || send)
		return r;
	cn = copy_control(control, control, m.msg_controllen, 0, &m.msg_flags);
	if (p[3])
		memcpy(p[3], control, cn);
	memcpy(res, (uint32_t[3]){ m.msg_namelen, cn, m.msg_flags }, 12);
	n[1] = m.msg_namelen;
	n[2] = r; /* more than the buffer for a datagram cut with MSG_TRUNC (do_syscall() bounds it) */
	n[3] = cn;
	if ((flags & MSG_TRUNC) && !getsockopt(fd, SOL_SOCKET, SO_PROTOCOL, &proto, &pl) && proto == IPPROTO_TCP)
		n[2] = 0; /* TCP counts the bytes it drops, and writes none */
	return r;
}

/*
 * WALI's limits that this process must not have itself (its memory, and its
 * descriptors unless fd_above): kept, reported back, and set just before an exec.
 */
#define LIMITS 16
static struct rlimit limit_later[LIMITS];
static uint32_t limit_set;
#define LIMIT_LATER (1u << RLIMIT_AS | 1u << RLIMIT_DATA | 1u << RLIMIT_STACK | 1u << RLIMIT_NOFILE | 1u << RLIMIT_NPROC)

static long do_prlimit(pid_t pid, int res, const void *new, void *old)
{
	struct rlimit cur, want;
	int own_limit = (!pid || pid == getpid()) && res >= 0 && res < LIMITS && (LIMIT_LATER & (1u << res));

	if (!own_limit)
		return raw(syscall(SYS_prlimit64, pid, res, new, old));
	if (limit_set & (1u << res))
		cur = limit_later[res];
	else if (getrlimit(res, &cur) < 0)
		return -errno;
	else if (res == RLIMIT_NOFILE && fd_above)
		cur.rlim_cur = fd_soft; /* not another thread's own_room() */
	if (new) {
		memcpy(&want, new, sizeof(want));
		if (want.rlim_cur > want.rlim_max)
			return -EINVAL;
		if (want.rlim_max > cur.rlim_max && geteuid())
			return -EPERM;
		limit_later[res] = want;
		limit_set |= 1u << res;
		/* Descriptors: at once, as far as the hard limit here goes. */
		if (res == RLIMIT_NOFILE && fd_above) {
			fd_soft = want.rlim_cur < fd_hard ? want.rlim_cur : fd_hard;
			own_room(0);
		}
	}
	if (old)
		memcpy(old, &cur, sizeof(cur));
	return 0;
}

/*
 * WALI's tkill() and tgkill(). The program's libc has 32 to 34 for itself (34
 * has every thread do a set*id), as this one's has: they go as a SIG_OWN
 * with SI_LIBC.
 */
static long do_tkill(uint32_t nr, const uint64_t v[])
{
	int group = nr == SYS_tgkill, tid = (int)v[group], sig = (int)v[group + 1];
	siginfo_t info = { .si_signo = SIG_OWN, .si_code = SI_LIBC };

	if (sig < 32 || sig > 34)
		return raw(syscall(nr, v[0], v[1], v[2]));
	if (group && (int)v[0] != getpid())
		return -EPERM;
	info.si_value.sival_int = sig;
	return raw(syscall(SYS_rt_tgsigqueueinfo, getpid(), tid, SIG_OWN, &info));
}

/* set*id and setgroups for WALI: libc's, which every thread of this process does. */
static long do_setid(uint32_t nr, const uint64_t v[])
{
	switch (nr) {
	case SYS_setuid: return raw(setuid(v[0]));
	case SYS_setgid: return raw(setgid(v[0]));
	case SYS_setreuid: return raw(setreuid(v[0], v[1]));
	case SYS_setregid: return raw(setregid(v[0], v[1]));
	case SYS_setresuid: return raw(setresuid(v[0], v[1], v[2]));
	case SYS_setresgid: return raw(setresgid(v[0], v[1], v[2]));
	default: return raw(setgroups(v[0], (const gid_t *)(uintptr_t)v[1]));
	}
}

/* R_SYSCALL. The reply has only what the call wrote; a call that fails replies with its errno alone. */
static int do_syscall(struct req *r, struct buf *out)
{
	uint32_t nr = ru32(r), n = ru32(r), kind[6], len[6];
	uint64_t v[6] = { 0 }, total = 0;
	uint32_t msgn[6]; /* do_msg()'s sizes */
	size_t base = out->len, off[6], at;
	const struct syscall_rule *rule;
	uint8_t *p[6] = { 0 };
	long ret;
	int fd;

	if (r->bad || n > 6)
		return EINVAL;
	for (uint32_t i = 0; i < n; i++) {
		kind[i] = ru32(r);
		len[i] = ru32(r);
		v[i] = ru64(r);
		/* A number with a length is a NULL buffer of that size. */
		if (kind[i] > KIND_INOUT || (kind[i] == KIND_IMM && len[i] && v[i]))
			return EINVAL;
		total += len[i];
	}
	if (r->bad)
		return EINVAL;
	if (total > LINUX_MAX)
		return E2BIG;
	rule = rule_for(nr, v[0], v[1]);
	if (!rule)
		return ENOSYS;
	if (n != rule->nargs)
		return EINVAL;

	/* Where each buffer is: an in one in the request, one with output in the reply, at its full size for now. */
	at = base + 8;
	for (uint32_t i = 0; i < n; i++)
		if (kind[i] & KIND_OUT) {
			off[i] = at + 4;
			at += 4 + len[i];
		}
	bspace(out, at - base);
	memset(out->p + base, 0, 8);
	for (uint32_t i = 0; i < n; i++) {
		if (kind[i] == KIND_IMM)
			continue;
		if (kind[i] & KIND_OUT)
			p[i] = out->p + off[i];
		if (kind[i] & KIND_IN) {
			if ((size_t)(r->end - r->p) < len[i])
				return EINVAL;
			if (p[i])
				memcpy(p[i], r->p, len[i]);
			else
				p[i] = (uint8_t *)r->p;
			r->p += len[i];
		} else if ((!rule->count || rule->a[i].t != T_COUNT) && rule->a[i].t != T_ANY) {
			memset(p[i], 0, len[i]);
		}
	}

	for (uint32_t i = 0; i < n; i++) {
		const struct sarg *a = &rule->a[i];
		uint64_t need = 0;

		if (a->t == T_INT || a->t == T_FD) {
			if (kind[i] != KIND_IMM || len[i])
				return EINVAL;
			if (a->t == T_FD && own_fd((int)v[i]))
				return EBADF;
			continue;
		}
		if (kind[i] == KIND_IMM) {
			/* A pointer: only NULL can be given as a number. */
			if (v[i])
				return EFAULT;
			continue;
		}
		if (a->t == T_NULL || (kind[i] & a->dir) != a->dir)
			return EINVAL;
		switch (a->t) {
		case T_STR:
			if (!memchr(p[i], 0, len[i]))
				return EFAULT;
			break;
		case T_COUNT:
			if (v[a->k] > LINUX_MAX)
				return EFAULT;
			need = v[a->k] * a->n;
			break;
		case T_ANY:
			break;
		case T_SOCK:
			if (p[a->k] && len[a->k] >= 4) {
				uint32_t sl;

				memcpy(&sl, p[a->k], 4);
				need = sl;
			}
			break;
		default:
			need = a->n;
		}
		if (need > len[i])
			return EFAULT;
	}
	for (uint32_t i = 0; i < n; i++)
		if (p[i])
			v[i] = (uintptr_t)p[i];

	fd = (int)v[0];
	memcpy(msgn, len, sizeof(msgn));
	switch (wali_mode ? nr : 0) {
	case SYS_newfstatat:
	case SYS_statx:
		if ((int)v[nr == SYS_statx ? 2 : 3] & AT_SYMLINK_NOFOLLOW)
			break;
		/* fallthrough */
	case SYS_openat:
	case SYS_faccessat:
	case SYS_faccessat2:
		v[1] = (uintptr_t)exe_for((char *)p[1]);
		break;
	}
	switch (nr) {
	case SYS_readlinkat: {
		const char *exe = exe_for((char *)p[1]);

		if (exe == (char *)p[1] || !p[2] || !v[3]) {
			ret = raw(syscall(nr, v[0], v[1], v[2], v[3]));
		} else {
			ret = strlen(exe) < v[3] ? strlen(exe) : v[3];
			memcpy(p[2], exe, ret);
		}
		break;
	}
	case SYS_wait4:
		if (wali_mode)
			ret = do_wait(nr, v);
		else
			ret = do_wait4(fd, (int *)p[1], (int)v[2], p[3]);
		break;
	case SYS_waitid:
		ret = do_wait(nr, v);
		break;
	case SYS_ppoll: {
		struct timespec ts = { 0 };
		struct pollfd *pf;
		int64_t ns = -1;

		if (p[2]) {
			memcpy(&ts, p[2], sizeof(ts));
			if (ts.tv_sec < 0 || ts.tv_nsec < 0 || ts.tv_nsec >= 1000000000)
				return EINVAL;
			if (ts.tv_sec < INT32_MAX)
				ns = ts.tv_sec * 1000000000ll + ts.tv_nsec;
		}
		if (v[1] && !p[0])
			return EFAULT;
		pf = calloc(v[1] + 2, sizeof(*pf)); /* and wait_fds()'s two */
		if (!pf)
			return ENOMEM;
		if (v[1])
			memcpy(pf, p[0], v[1] * sizeof(*pf));
		for (uint64_t i = 0; i < v[1]; i++) {
			pf[i].fd = poll_fd(pf[i].fd);
			pf[i].revents = 0;
		}
		ret = wait_fds(pf, v[1], ns);
		for (uint64_t i = 0; i < v[1]; i++)
			memcpy(p[0] + i * sizeof(*pf) + offsetof(struct pollfd, revents), &pf[i].revents, sizeof(pf[i].revents));
		free(pf);
		break;
	}
	case SYS_epoll_pwait:
		ret = do_epoll_pwait(fd, p[1], (int)v[2], (int)v[3]);
		break;
	case SYS_flock:
		ret = do_lock(nr, fd, (int)v[1] | LOCK_NB, NULL, !(v[1] & LOCK_NB));
		break;
	case SYS_fcntl: {
		int cmd = (int)v[1], wait = cmd == F_SETLKW || cmd == F_OFD_SETLKW;

		ret = do_lock(nr, fd, cmd == F_SETLKW ? F_SETLK : cmd == F_OFD_SETLKW ? F_OFD_SETLK : cmd, (void *)(uintptr_t)v[2], wait);
		break;
	}
	case SYS_openat:
		ret = wali_mode ? do_openat(fd, (char *)(uintptr_t)v[1], (int)v[2], (int)v[3]) : raw(syscall(nr, v[0], v[1], v[2], v[3]));
		break;
	case SYS_sendfile:
		ret = do_sendfile(fd, (int)v[1], p[2], v[3]);
		break;
	case SYS_setuid:
	case SYS_setgid:
	case SYS_setreuid:
	case SYS_setregid:
	case SYS_setresuid:
	case SYS_setresgid:
	case SYS_setgroups:
		ret = do_setid(nr, v);
		break;
	case SYS_tkill:
	case SYS_tgkill:
		ret = do_tkill(nr, v);
		break;
	case SYS_prlimit64:
		ret = do_prlimit(fd, (int)v[1], p[2], p[3]);
		break;
	case SYS_sendmsg:
		ret = do_msg(fd, p, msgn, NULL, v[4]);
		break;
	case SYS_recvmsg:
		if (!p[4])
			return EFAULT;
		ret = do_msg(fd, p, msgn, p[4], v[5]);
		break;
	case SYS_connect:
		ret = do_connect(fd, p[1], v[2]);
		break;
	case SYS_accept4:
		ret = 0;
		if (blocking(fd) && listening(fd))
			ret = sock_wait(fd, POLLIN, sock_end(fd, SO_RCVTIMEO), EAGAIN, 0);
		if (!ret)
			ret = raw(syscall(SYS_accept4, fd, v[1], v[2], v[3]));
		break;
	case SYS_sendto:
		if (!wali_mode)
			v[3] |= MSG_NOSIGNAL; /* EPIPE, not SIGPIPE, as for WASI's writes to a socket */
		v[3] &= ~(uint64_t)MSG_ZEROCOPY; /* on a socket inherited with SO_ZEROCOPY: see SYS_setsockopt */
		/* fallthrough */
	case SYS_recvfrom: {
		int send = nr == SYS_sendto;
		/* The error queue and urgent data are not waited for, on a blocking socket either. */
		int once = (v[3] & (send ? MSG_DONTWAIT : MSG_DONTWAIT | MSG_ERRQUEUE | MSG_OOB)) || !blocking(fd);
		int64_t end = 0;
		long done = 0;

		for (int first = 1;; first = 0) {
			ret = raw(syscall(nr, fd, v[1], v[2], v[3] | MSG_DONTWAIT, v[4], v[5]));
			if (send && !once && send_more(fd, ret, v[2])) {
				done += ret;
				v[1] += ret;
				v[2] -= ret;
				v[3] |= MSG_NOSIGNAL; /* as do_msg() */
				continue;
			}
			if (ret != -EAGAIN || once)
				break;
			if (first)
				end = sock_end(fd, send ? SO_SNDTIMEO : SO_RCVTIMEO);
			ret = sock_wait(fd, send ? POLLOUT : POLLIN, end, EAGAIN, send && !first);
			if (ret)
				break;
		}
		if (done)
			ret = done + (ret > 0 ? ret : 0);
		/* TCP drops the bytes that MSG_TRUNC counts, and writes none. */
		if (!send && (v[3] & MSG_TRUNC) && is_tcp(fd))
			v[2] = 0;
		break;
	}
	case SYS_setsockopt:
		/* The kernel would send from the request's buffer (rx) after this call, when it holds another request. */
		if ((int)v[1] == SOL_SOCKET && (int)v[2] == SO_ZEROCOPY)
			return ENOPROTOOPT;
		ret = raw(syscall(nr, v[0], v[1], v[2], v[3], v[4]));
		break;
	case SYS_getsockopt:
		/*
		 * Those whose output optlen does not bound, so that it could go past
		 * the buffer: TCP_ZEROCOPY_RECEIVE's struct holds addresses that the
		 * kernel writes to, SO_GET_FILTER's optlen counts instructions of 8
		 * bytes, and IP_MSFILTER and MCAST_MSFILTER (IPv6's too) write as many
		 * sources as their struct says.
		 */
		if (((int)v[1] == IPPROTO_TCP && (int)v[2] == 35) || ((int)v[1] == SOL_SOCKET && (int)v[2] == SO_GET_FILTER) ||
			((int)v[1] == IPPROTO_IP && ((int)v[2] == IP_MSFILTER || (int)v[2] == MCAST_MSFILTER)) ||
			((int)v[1] == IPPROTO_IPV6 && (int)v[2] == MCAST_MSFILTER))
			return ENOPROTOOPT;
		/* fallthrough */
	default:
		ret = raw(syscall(nr, v[0], v[1], v[2], v[3], v[4], v[5]));
	}
	if (nr == SYS_close || nr == SYS_dup3)
		forget_kind((int)v[nr == SYS_dup3]);
	if (ret < 0)
		return -ret;

	/* What was written, one buffer after the other. */
	memcpy(out->p + base, &(int64_t){ ret }, 8);
	at = base + 8;
	for (uint32_t i = 0; i < n; i++) {
		const struct sarg *a = &rule->a[i];
		uint32_t used;

		if (!(kind[i] & KIND_OUT))
			continue;
		used = a->t == T_FIXED || a->t == T_LEN ? a->n : len[i];
		if (a->t == T_ANY && msgn[i] < used)
			used = msgn[i];
		if (a->t == T_COUNT && rule->count) {
			/* The result can be more than was asked for (MSG_TRUNC, getgroups(0)): then only that was written. */
			uint64_t wrote = (uint64_t)ret < v[a->k] ? (uint64_t)ret : v[a->k];

			if (wrote * a->n < used)
				used = wrote * a->n;
		}
		if (a->t == T_SOCK && p[a->k]) {
			uint32_t sl;

			memcpy(&sl, p[a->k], 4);
			if (sl < used)
				used = sl;
		}
		/* The first is in its place already, and memmove() would still copy all of it (recvfrom's data). */
		if (at + 4 != off[i])
			memmove(out->p + at + 4, out->p + off[i], used);
		memcpy(out->p + at, &used, 4);
		at += 4 + used;
	}
	out->len = at;
	return 0;
}

/* A string of R_SPAWN_PROC: u32 length and bytes, the last a NUL, used in place. */
static char *rcstr(struct req *r)
{
	uint32_t n = ru32(r);
	char *s = (char *)r->p;

	if (r->bad || !n || (size_t)(r->end - r->p) < n || s[n - 1]) {
		r->bad = 1;
		return "";
	}
	r->p += n;
	return s;
}

/* Who a spawned process is to be, for exec_as(): R_SPAWN_PROC's flags, and the ids they name. */
enum { SP_PATH = 1, SP_SETSID = 2, SP_SETPGROUP = 4, SP_INHERIT_ENV = 8, SP_SETUID = 16, SP_SETGID = 32, SP_SETGROUPS = 64 };
#define SP_IDS (SP_SETUID | SP_SETGID | SP_SETGROUPS)
struct ids {
	uint32_t flags, uid, gid, n;
	const uint8_t *groups;
};
static __thread const struct ids *child_ids;

/*
 * The exec of posix_spawn()'s child, for one that gets other ids: musl
 * calls the attribute's __fn in execve()'s place (its posix_spawnp() is made
 * so), last in the child, and reports the error it returns as an exec's.
 * The child shares this memory (CLONE_VM) while this thread waits, thread-local
 * variables too; hence system calls, as libc's setuid() would have every
 * thread of this process do it. The kernel marks this memory undumpable at
 * the change of ids, so that nobody with the new ones can ptrace the child
 * while it shares it; that stays with this process.
 */
static int exec_as(const char *path, char *const argv[], char *const envp[])
{
	const struct ids *c = child_ids;

	if ((c->flags & SP_SETGROUPS) && syscall(SYS_setgroups, c->n, c->groups))
		return -1;
	if ((c->flags & SP_SETGID) && syscall(SYS_setgid, c->gid))
		return -1;
	if ((c->flags & SP_SETUID) && syscall(SYS_setuid, c->uid))
		return -1;
	return c->flags & SP_PATH ? execvpe(path, argv, envp) : execve(path, argv, envp);
}

/*
 * R_SPAWN_PROC: u32 flags (1: look the path up in $PATH, 2: a session of
 * its own, 4: set its process group, 8: this process's environment, 16, 32,
 * 64: set its uid, gid, supplementary groups), u32
 * pgroup, u64 signal mask, u64 signals set to their default, string path,
 * string cwd ("": this process's), u32 argc, strings, u32 envc, strings,
 * u32 n, then n file actions in order, each u32 op, u32 fd, u32 arg, u32
 * mode, string path (1 dup2: `arg` onto fd, 2 close fd, 3 open path at fd
 * with the flags `arg`), and with any of the flags 16, 32 and 64 u32 uid,
 * u32 gid, u32 n, n x u32 group. The cwd comes first, so an action's path is
 * relative to it; the ids last (exec_as()). -> u32 pid; an exec that failed is the errno here, and
 * leaves no child.
 */
static int do_spawn_proc(struct req *r, struct buf *out)
{
	extern char **environ;
	uint32_t flags = ru32(r), pgroup = ru32(r), n;
	uint64_t mask = ru64(r), dfl = ru64(r);
	char *path = rcstr(r), *cwd = rcstr(r), **vec[2] = { 0 };
	posix_spawn_file_actions_t fa;
	posix_spawnattr_t at;
	struct ids ids = { 0 };
	sigset_t set;
	short fl = POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF;
	pid_t pid = 0;
	int e = 0;

	if (r->bad || r->end - r->p > LINUX_MAX)
		return r->bad ? EINVAL : E2BIG;
	for (int i = 0; i < 2; i++) {
		n = ru32(r);
		if (r->bad || n > (size_t)(r->end - r->p) / 4) {
			free(vec[0]);
			return EINVAL;
		}
		vec[i] = calloc(n + 1, sizeof(char *));
		if (!vec[i]) {
			free(vec[0]);
			return ENOMEM;
		}
		for (uint32_t j = 0; j < n; j++)
			vec[i][j] = rcstr(r);
	}
	posix_spawn_file_actions_init(&fa);
	posix_spawnattr_init(&at);
	if (*cwd)
		e = posix_spawn_file_actions_addchdir_np(&fa, cwd);
	n = ru32(r);
	for (uint32_t i = 0; !e && !r->bad && i < n; i++) {
		uint32_t op = ru32(r), fd = ru32(r), arg = ru32(r), mode = ru32(r);
		char *file = rcstr(r);

		if (r->bad)
			break;
		if (op == 1)
			e = own_fd(arg) ? EBADF : posix_spawn_file_actions_adddup2(&fa, arg, fd);
		else if (op == 2)
			e = posix_spawn_file_actions_addclose(&fa, fd);
		else if (op == 3)
			e = posix_spawn_file_actions_addopen(&fa, fd, file, arg, mode);
		else
			e = EINVAL;
	}
	if (flags & ~(15u | SP_IDS))
		e = EINVAL;
	if (!e && !r->bad && (flags & SP_IDS)) {
		ids.flags = flags;
		ids.uid = ru32(r);
		ids.gid = ru32(r);
		ids.n = ru32(r);
		ids.groups = r->p;
		if (ids.n > GROUPS_MAX || ids.n * 4ull > (size_t)(r->end - r->p))
			e = EINVAL;
		child_ids = &ids;
		at.__fn = (void *)exec_as;
	}
	if (flags & SP_SETSID)
		fl |= POSIX_SPAWN_SETSID;
	if (flags & SP_SETPGROUP)
		fl |= POSIX_SPAWN_SETPGROUP;
	posix_spawnattr_setflags(&at, fl);
	posix_spawnattr_setpgroup(&at, pgroup);
	/* sigset_t's first word is the kernel's mask. Handlers are reset by the exec; what this process ignores stays so unless `dfl` has it. */
	sigemptyset(&set);
	memcpy(&set, &mask, sizeof(mask));
	posix_spawnattr_setsigmask(&at, &set);
	memcpy(&set, &dfl, sizeof(dfl));
	posix_spawnattr_setsigdefault(&at, &set);
	if (!e && !r->bad)
		e = ((flags & SP_PATH) && !(flags & SP_IDS) ? posix_spawnp : posix_spawn)(&pid, path, &fa, &at, vec[0], flags & SP_INHERIT_ENV ? environ : vec[1]);
	if (!e && !r->bad)
		bu32(out, pid);
	posix_spawn_file_actions_destroy(&fa);
	posix_spawnattr_destroy(&at);
	free(vec[0]);
	free(vec[1]);
	return r->bad ? EINVAL : e;
}

/* R_SIGACTION: what a signal does: its default, nothing, or a bit that R_SIGTAKE gives. */
static int do_sigaction(uint32_t sig, uint32_t how)
{
	struct sigaction sa = { .sa_flags = SA_RESTART | SA_SIGINFO };
	int more = !wali_mode ? 0 : (how & HOW_NOCLDSTOP ? SA_NOCLDSTOP : 0) | (how & HOW_NOCLDWAIT ? SA_NOCLDWAIT : 0);
	uint64_t bit;

	if (wali_mode)
		how &= 3;
	if (!sig || sig > 64 || how > 2)
		return EINVAL;
	/* A fault here is kwwasi's, not the program's, and returning from its handler would repeat it. */
	if (!wali_mode && (sig == SIGSEGV || sig == SIGBUS || sig == SIGILL || sig == SIGFPE || sig == SIGTRAP || sig == SIGSYS))
		return EINVAL;
	bit = 1ull << (sig - 1);
	if (sig == SIGCHLD && !wali_mode) {
		/* Its handler stays (wait4() needs it), so ignoring it, with children reaped by the kernel, cannot be had. */
		if (how == 1)
			return EINVAL;
	} else if (how == 2) {
		sa.sa_sigaction = on_signal;
	} else {
		sa.sa_flags = SA_RESTART;
		sa.sa_handler = how == 1 ? SIG_IGN : SIG_DFL;
	}
	sa.sa_flags |= more;
	if (how == 2) {
		sig_caught |= bit;
		sig_on = 1;
	}
	if ((sig != SIGCHLD || wali_mode) && sigaction(sig, &sa, NULL) < 0) {
		sig_caught &= ~bit;
		return errno;
	}
	if (how != 2) {
		pthread_mutex_lock(&sig_lock);
		sig_caught &= ~bit;
		sig_pending &= ~bit;
		sig_sync();
		pthread_mutex_unlock(&sig_lock);
	}
	return 0;
}

/* R_SIGTAKE: the caught signals in `mask`; the others stay, in `left`. */
static uint64_t do_sigtake(uint64_t mask, uint64_t *left)
{
	uint64_t old;

	pthread_mutex_lock(&sig_lock);
	/* In this order: a signal that comes in between still ends a call, unless it is taken here. */
	sig_new &= ~mask;
	old = atomic_fetch_and(&sig_pending, ~mask);
	sig_sync();
	pthread_mutex_unlock(&sig_lock);
	*left = old & ~mask;
	return old & mask;
}

/*
 * R_SIGFD: a new descriptor of sig_fd. on_signal() writes to kwwasi's own,
 * so the program may close its one, whose number then is another file's.
 */
static int do_sigfd(int *fd)
{
	int e = 0;

	pthread_mutex_lock(&sig_lock);
	if (sig_fd < 0) {
		int ev = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK), hi = ev < 0 ? -1 : dup_high(ev, 540);

		e = hi < 0 ? errno : 0;
		if (ev >= 0)
			close(ev);
		if (!e) {
			if (hi < OWN_MAX)
				own[hi] = 1;
			sig_fd = hi;
			sig_sync();
		}
	}
	if (!e && (*fd = fcntl(sig_fd, F_DUPFD_CLOEXEC, 0)) < 0)
		e = errno;
	pthread_mutex_unlock(&sig_lock);
	return e;
}

/* This process's arguments: PATH, ARGV0 and the program's after its own (main()). */
static int own_argc;
static char **own_argv;

/*
 * WALI: /proc/PID/cmdline has the program's arguments, not kwwasi's before
 * them, which its callers and ps then see. Its end moves only with
 * CAP_SYS_RESOURCE; without it empty arguments follow.
 */
static void own_name(void)
{
	char *start = own_argv[0], *last = own_argv[own_argc - 1], *end = last + strlen(last) + 1, *from = own_argv[2];
	size_t n = end - from;

	memmove(start, from, n);
	memset(start + n, 0, end - start - n);
	prctl(PR_SET_MM, PR_SET_MM_ARG_END, start + n, 0, 0);
}

/* OP_LINUX: the program imports the Linux module. Its "/" is the root, with no guess at what a path meant (KWWASI_CWD). */
static void linux_enter(int wali)
{
	struct sigaction sa = { .sa_sigaction = on_signal, .sa_flags = SA_RESTART | SA_SIGINFO };
	sigset_t chld, mask;

	linux_mode = 1;
	wali_mode = wali;
	if (wali) {
		own[sock] = own[root_fd] = 0;
		sock = high(sock, 512);
		root_fd = high(root_fd, 520);
		own[sock] = own[root_fd] = 1;
	}
	sig_ev = high(eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK), 540);
	own[sig_ev] = 1;
	virt_fd = -1;
	if (wali ? saved3 >= 0 && dup2(saved3, 3) < 0 : dup3(root_fd, 3, O_CLOEXEC) < 0)
		die("dup3");
	if (wali && saved3 < 0)
		close(3);
	forget_kind(3);
	if (wali) {
		struct ksigaction own_sa = { on_signal, SA_RESTART | SA_SIGINFO | SA_RESTORER, sig_return, 0 };

		sigprocmask(SIG_BLOCK, NULL, &mask);
		memcpy(&soft_mask, &mask, sizeof(soft_mask));
		syscall(SYS_rt_sigaction, SIG_OWN, &own_sa, NULL, 8);
		own_name();
		return;
	}
	sigaction(SIGCHLD, &sa, NULL);
	/* It may have been started with SIGCHLD blocked, and do_wait4() waits for the handler. */
	sigemptyset(&chld);
	sigaddset(&chld, SIGCHLD);
	sigprocmask(SIG_UNBLOCK, &chld, NULL);
}

/* The program's blocked signals as this thread's kernel mask: not those that musl keeps for itself (32 to 34; SIG_OWN). */
static uint64_t kernel_mask(uint64_t mask)
{
	return mask & ~(7ull << 31);
}

/* R_SIGMASK. */
static int do_sigmask(int set, uint64_t mask, struct buf *out)
{
	uint64_t waiting = 0;

	bu64(out, soft_mask);
	if (set) {
		mask &= ~(1ull << (SIGKILL - 1) | 1ull << (SIGSTOP - 1));
		soft_mask = mask;
		mask = kernel_mask(mask);
		sig_told = t_told = 0;
		if (syscall(SYS_rt_sigprocmask, SIG_SETMASK, &mask, NULL, 8) < 0)
			return errno;
	}
	if (syscall(SYS_rt_sigpending, &waiting, 8) < 0)
		return errno;
	bu64(out, waiting | ((sig_pending | t_pending) & soft_mask));
	return 0;
}

/* The connections and the like that a forked child has from its parent: closed, but for "/". */
static void drop_own(void)
{
	for (int fd = 3; fd < OWN_MAX; fd++)
		if (own[fd] && fd != root_fd) {
			close(fd);
			own[fd] = 0;
		}
}

static int connect_host(void);

/*
 * R_FORK. In the child, this thread is the only one, and goes on serving
 * the connection it makes here: it replies to no request (host_spoke). The parent
 * waits until the child's FORK is sent, so that a failure is its errno.
 */
static int do_fork(struct buf *out)
{
	uint64_t all = ~0ull, mask;
	struct buf f = { 0 };
	int st[2], err = 0;
	pid_t pid, parent = getpid();
	ssize_t n;

	own_room(1);
	err = pipe2(st, O_CLOEXEC) < 0 ? errno : 0;
	own_room(0);
	if (err)
		return err;
	syscall(SYS_rt_sigprocmask, SIG_SETMASK, &all, &mask, 8);
	pid = fork();
	if (pid < 0)
		err = errno;
	if (pid) {
		close(st[1]);
		if (pid > 0) {
			while ((n = read(st[0], &err, sizeof(err))) < 0 && errno == EINTR)
				;
			if (n != sizeof(err))
				err = EAGAIN; /* it died */
			if (err)
				waitpid(pid, NULL, 0);
		}
		close(st[0]);
		syscall(SYS_rt_sigprocmask, SIG_SETMASK, &mask, NULL, 8);
		if (!err)
			bu32(out, pid);
		return err;
	}
	close(st[0]);
	drop_own();
	thread_conn = threaded = 0;
	t_timer = -1; /* timers are not inherited */
	rx.len = rx_at = 0;
	mod_gone();
	sig_pending = sig_new = sig_told = t_pending = t_new = t_told = 0;
	free(t_info);
	t_info = NULL;
	sig_fd = -1;
	own_room(1);
	sig_ev = eventfd(0, EFD_CLOEXEC | EFD_NONBLOCK);
	if (sig_ev >= 0)
		sig_ev = high(sig_ev, 540);
	sock = sig_ev < 0 ? -1 : connect_host();
	if (sock < 0) {
		err = errno;
		(void)!write(st[1], &err, sizeof(err));
		_exit(126);
	}
	own[sig_ev] = 1;
	bframe(&f);
	bu32(&f, KWWASI_VERSION);
	bput(&f, token, TOKEN);
	bu32(&f, getpid());
	bu32(&f, parent);
	send_frame(OP_FORK, &f);
	free(f.p);
	(void)!write(st[1], &err, sizeof(err));
	close(st[1]);
	syscall(SYS_rt_sigprocmask, SIG_SETMASK, &mask, NULL, 8);
	host_spoke = 1;
	return 0;
}

/* R_EXEC: returns only an errno. */
static int do_exec(struct req *r)
{
	char *path = rcstr(r), **vec[2] = { 0 };
	struct rlimit lim[LIMITS];
	int e = 0;

	for (int i = 0; i < 2 && !e; i++) {
		uint32_t n = ru32(r);

		if (r->bad || n > (size_t)(r->end - r->p) / 4)
			e = EINVAL;
		else if (!(vec[i] = calloc(n + 1, sizeof(char *))))
			e = ENOMEM;
		for (uint32_t j = 0; !e && j < n; j++)
			vec[i][j] = rcstr(r);
	}
	if (!e && !r->bad) {
		for (int i = 0; i < LIMITS; i++)
			if ((limit_set & (1u << i)) && !getrlimit(i, &lim[i]))
				setrlimit(i, &limit_later[i]);
		execve(exe_for(path), vec[0], vec[1]);
		e = errno;
		for (int i = 0; i < LIMITS; i++)
			if (limit_set & (1u << i))
				setrlimit(i, &lim[i]);
	}
	free(vec[0]);
	free(vec[1]);
	return e;
}

/*
 * R_MMAP and the others: mappings of this process for the program's
 * MAP_SHARED ones and those of files (the top). Their bytes are copied by
 * process_vm_readv() and _writev() on this process itself, which stop at a
 * page that is not there (past the file's end), where a memcpy() would be a SIGBUS.
 */
static int do_mmap(struct req *r, struct buf *out)
{
	int fd = ru32(r), prot = ru32(r), flags = ru32(r), writable = 0;
	uint64_t off = ru64(r), len = ru64(r);
	void *p = MAP_FAILED;

	if (r->bad || (flags & ~(MAP_SHARED | MAP_PRIVATE | MAP_ANONYMOUS)))
		return EINVAL;
	if (!(flags & MAP_ANONYMOUS) && own_fd(fd))
		return EBADF;
	/* Written here through the mapping if the descriptor allows it, as a later mprotect() of the program's may ask for it. */
	if (flags & MAP_SHARED) {
		p = mmap(NULL, len, PROT_READ | PROT_WRITE, flags, fd, off);
		writable = p != MAP_FAILED;
	}
	if (p == MAP_FAILED)
		p = mmap(NULL, len, flags & MAP_SHARED ? PROT_READ | (prot & PROT_WRITE) : PROT_READ, flags, fd, off);
	if (p == MAP_FAILED)
		return errno;
	bu64(out, (uintptr_t)p);
	bu32(out, writable);
	return 0;
}

/* The most pages one process_vm_readv() or _writev() is given. */
#define VM_IOVS 256

/* Copy [at, at + n) of a mapping to `to`: how many bytes, up to the first page that is not there. */
static size_t map_read(uint8_t *to, uintptr_t at, size_t n)
{
	size_t done = 0;

	while (done < n) {
		struct iovec l = { to + done, 0 }, v[VM_IOVS];
		int k = 0;
		ssize_t got;

		for (uintptr_t p = at + done; k < VM_IOVS && p < at + n; k++) {
			size_t m = 4096 - p % 4096;

			v[k] = (struct iovec){ (void *)p, m < at + n - p ? m : at + n - p };
			p += v[k].iov_len;
			l.iov_len += v[k].iov_len;
		}
		got = process_vm_readv(getpid(), &l, 1, v, k, 0);
		if (got > 0)
			done += got;
		if (got < (ssize_t)l.iov_len)
			break;
	}
	return done;
}

/* R_MWRITE. */
static int do_mwrite(struct req *r)
{
	uint32_t n = ru32(r);
	struct req runs = *r;
	const uint8_t *data;

	if (r->bad || n > (size_t)(r->end - r->p) / 12)
		return EINVAL;
	data = r->p + n * 12ull;
	while (n) {
		struct iovec l = { (void *)data, 0 }, v[VM_IOVS];
		int k = 0, i = 0;
		ssize_t got;

		for (; k < VM_IOVS && n; k++, n--) {
			v[k].iov_base = (void *)(uintptr_t)ru64(&runs);
			v[k].iov_len = ru32(&runs);
			l.iov_len += v[k].iov_len;
		}
		if (l.iov_len > (size_t)(r->end - data))
			return EINVAL;
		data += l.iov_len;
		/* A run that is not there (each is in one page) is left out, as Linux loses what is written there. */
		while (i < k) {
			got = process_vm_writev(getpid(), &l, 1, v + i, k - i, 0);
			if (got < 0 && errno != EFAULT)
				return errno;
			if (got < 0)
				got = 0;
			for (l.iov_base = (uint8_t *)l.iov_base + got; i < k && (size_t)got >= v[i].iov_len; i++) {
				got -= v[i].iov_len;
				l.iov_len -= v[i].iov_len;
			}
			if (i < k) {
				l.iov_base = (uint8_t *)l.iov_base - got + v[i].iov_len;
				l.iov_len -= v[i++].iov_len;
			}
		}
	}
	return 0;
}

/*
 * R_SIGWAIT (rt_sigtimedwait()): one of `set`, which the program blocks: the
 * kernel holds it, or this process one that came before that.
 */
static int do_sigwait(uint64_t set, int64_t ns, struct buf *out)
{
	int64_t end = ns > 0 ? mono_ns() + ns : 0;
	uint64_t ours, held = kernel_mask(set);
	struct pollfd p[3] = { { .events = POLLIN } };
	_Alignas(8) uint8_t info[128];
	int sig = 0, e = 0;

	own_room(1);
	p[0].fd = syscall(SYS_signalfd4, -1, &held, 8, O_CLOEXEC | O_NONBLOCK);
	own_room(0);
	if (p[0].fd < 0)
		return errno;
	for (;;) {
		int64_t left = -1;
		long k;

		ours = (sig_pending | t_pending) & set;
		if (ours) {
			sig = __builtin_ctzll(ours) + 1;
			ours = 1ull << (sig - 1);
			memcpy(info, t_pending & ours ? &t_info[sig] : &sig_info[sig], sizeof(info));
			t_new &= ~ours;
			if (atomic_fetch_and(&t_pending, ~ours) & ours)
				break;
			do_sigtake(ours, &ours);
			break;
		}
		sig = syscall(SYS_rt_sigtimedwait, &held, info, &(struct timespec){ 0 }, 8);
		if (sig > 0)
			break;
		if (ns >= 0 && (left = ns ? end - mono_ns() : 0) <= 0) {
			e = EAGAIN;
			break;
		}
		t_want = set;
		k = wait_fds(p, 1, left);
		t_want = 0;
		/* Ended by a signal of the set, or by another that has a handler. */
		if (k < 0 && !(k == -EINTR && ((sig_pending | t_pending) & set))) {
			e = -k;
			break;
		}
	}
	close(p[0].fd);
	if (e)
		return e;
	bu32(out, sig);
	bput(out, info, sizeof(info));
	return 0;
}

/* Does a WASI request name a descriptor of kwwasi's own? It is the first word of all but some, the second too of those with two. R_POLL has a list (poll_fd()). */
static int names_own(uint32_t op, struct req r)
{
	if (op == R_POLL || op == R_SPAWN || op >= R_SYSCALL)
		return 0;
	return own_fd(ru32(&r)) || ((op == R_RENAMEAT || op == R_LINKAT || op == R_RENUMBER) && own_fd(ru32(&r)));
}

/* One request; the result goes to `out` (after the errno word). */
static int serve(uint32_t op, struct req *r, struct buf *out)
{
	char *owned[2] = { 0 };
	int e = 0;

	if ((op >= R_SYSCALL && !linux_mode) || (op >= R_SIGMASK && !wali_mode))
		return ENOSYS;
	if (names_own(op, *r))
		return EBADF;
#define SYS(x) do { if ((x) < 0) e = errno; } while (0)
	switch (op) {
	case R_READ:
	case R_PREAD: {
		int fd = ru32(r);
		uint32_t len = ru32(r);
		uint64_t off = op == R_PREAD ? ru64(r) : 0;
		ssize_t n;

		if (r->bad)
			return EINVAL;
		if (len > MAX_FRAME / 2)
			len = MAX_FRAME / 2;
		if (op == R_READ && may_block(fd) && (e = wait_ready(fd, POLLIN)))
			return e;
		void *p = bspace(out, len);
		do
			n = op == R_PREAD ? pread(fd, p, len, off) : read(fd, p, len);
		while (n < 0 && errno == EINTR);
		out->len -= len - (n > 0 ? n : 0);
		if (n < 0)
			e = errno;
		break;
	}
	case R_WRITE:
	case R_PWRITE: {
		int fd = ru32(r);
		uint64_t off = op == R_PWRITE ? ru64(r) : 0;
		int k = op == R_WRITE && !r->bad ? fd_kind(fd) : KIND_NEVER;
		ssize_t n;

		if (r->bad)
			return EINVAL;
		if (wali_mode && (k == KIND_SOCK || k == KIND_PIPE)) {
			n = do_write(fd, r->p, r->end - r->p);
			if (n >= 0)
				bu32(out, n);
			if (n != -EOPNOTSUPP)
				return n < 0 ? -n : 0;
		}
		if (k != KIND_NEVER && (e = wait_ready(fd, POLLOUT)))
			return e;
		/* A socket whose peer went away: EPIPE, not SIGPIPE (see the top). */
		do
			n = op == R_PWRITE ? pwrite(fd, r->p, r->end - r->p, off) :
				k == KIND_SOCK ? send(fd, r->p, r->end - r->p, MSG_NOSIGNAL) : write(fd, r->p, r->end - r->p);
		while (n < 0 && errno == EINTR);
		if (n < 0)
			e = errno;
		else
			bu32(out, n);
		break;
	}
	case R_SEEK: {
		int fd = ru32(r), whence = ru32(r);
		off_t pos = lseek(fd, (int64_t)ru64(r), whence);

		if (pos < 0)
			e = errno;
		else
			bu64(out, pos);
		break;
	}
	case R_CLOSE: {
		int fd = ru32(r);

		SYS(close(fd));
		forget_kind(fd);
		if (!e && fd == virt_fd)
			virt_fd = -1;
		break;
	}
	case R_FSTAT:
	case R_FDSTAT: {
		int fd = ru32(r), fl;
		struct stat st;

		if (fstat(fd, &st) < 0 || (fl = fcntl(fd, F_GETFL)) < 0) {
			e = errno;
			break;
		}
		if (op == R_FSTAT) {
			put_stat(out, &st);
		} else {
			int type = 0;
			socklen_t tl = sizeof(type);

			if (S_ISSOCK(st.st_mode) && getsockopt(fd, SOL_SOCKET, SO_TYPE, &type, &tl) < 0)
				type = 0;
			bu32(out, st.st_mode);
			bu32(out, flags_to_wire(fl));
			bu32(out, isatty(fd));
			bu32(out, type);
		}
		break;
	}
	case R_SETFL: {
		int fd = ru32(r), fl = flags_from_wire(ru32(r)), cur = fcntl(fd, F_GETFL);

		if (cur < 0)
			e = errno;
		/* Linux cannot change O_DSYNC or O_SYNC after open (F_SETFL ignores them): another state than the descriptor's fails rather than pretend. */
		else if ((fl & (O_DSYNC | O_SYNC)) != (cur & (O_DSYNC | O_SYNC)))
			e = EOPNOTSUPP;
		else
			SYS(fcntl(fd, F_SETFL, (cur & ~(O_APPEND | O_NONBLOCK)) | (fl & (O_APPEND | O_NONBLOCK))));
		break;
	}
	case R_OPENAT: {
		int dirfd = ru32(r), fl = flags_from_wire(ru32(r)), fd;
		char *path = rrest(r, owned);

		/* Close-on-exec, which WASI cannot ask for: only R_SPAWN_PROC execs, and its child gets what the program names. */
		fd = openat(resolve(dirfd, path, fl & O_CREAT), path, fl | O_CLOEXEC, 0666);
		if (fd < 0) {
			e = errno;
		} else {
			forget_kind(fd);
			bu32(out, fd);
		}
		break;
	}
	case R_STATAT: {
		int dirfd = ru32(r), fl = ru32(r);
		char *path = rrest(r, owned);
		struct stat st;

		if (fstatat(resolve(dirfd, path, 0), path, &st, fl & AT_SYMLINK_NOFOLLOW) < 0)
			e = errno;
		else
			put_stat(out, &st);
		break;
	}
	case R_READDIR: {
		int fd = ru32(r);
		uint32_t len = ru32(r);
		uint64_t cookie = ru64(r);

		if (len > MAX_FRAME / 2)
			len = MAX_FRAME / 2;
		e = r->bad ? EINVAL : do_readdir(fd, len, cookie, out);
		break;
	}
	case R_MKDIRAT: {
		int dirfd = ru32(r);

		char *path = rrest(r, owned);

		SYS(mkdirat(resolve(dirfd, path, 1), path, 0777));
		break;
	}
	case R_UNLINKAT: {
		int dirfd = ru32(r), fl = ru32(r);

		char *path = rrest(r, owned);

		SYS(unlinkat(resolve(dirfd, path, 0), path, fl & AT_REMOVEDIR));
		break;
	}
	case R_RENAMEAT: {
		int a = ru32(r), b = ru32(r);
		char *from = rstr(r, owned), *to = rstr(r, owned);

		SYS(renameat(resolve(a, from, 0), from, resolve(b, to, 1), to));
		break;
	}
	case R_READLINKAT: {
		int dirfd = ru32(r);
		char *path = rrest(r, owned), tmp[4096];
		ssize_t n = readlinkat(resolve(dirfd, path, 0), path, tmp, sizeof(tmp));

		if (n < 0)
			e = errno;
		else
			bput(out, tmp, n);
		break;
	}
	case R_SYMLINKAT: {
		int dirfd = ru32(r);
		char *target = rstr(r, owned), *path = rstr(r, owned);

		SYS(symlinkat(target, resolve(dirfd, path, 1), path));
		break;
	}
	case R_FTRUNCATE: {
		int fd = ru32(r);

		SYS(ftruncate(fd, ru64(r)));
		break;
	}
	case R_FSYNC: {
		int fd = ru32(r);

		SYS(ru32(r) ? fdatasync(fd) : fsync(fd));
		break;
	}
	case R_UTIMENS: {
		int dirfd = ru32(r), fl = ru32(r);
		struct timespec ts[2];

		ts[0] = ts_of(ru64(r));
		ts[1] = ts_of(ru64(r));
		char *path = rrest(r, owned);

		if (*path)
			SYS(utimensat(resolve(dirfd, path, 0), path, ts, fl & AT_SYMLINK_NOFOLLOW));
		else
			SYS(futimens(dirfd, ts));
		break;
	}
	case R_LINKAT: {
		int a = ru32(r), b = ru32(r), fl = ru32(r);
		char *from = rstr(r, owned), *to = rstr(r, owned);

		SYS(linkat(resolve(a, from, 0), from, resolve(b, to, 1), to, fl & AT_SYMLINK_FOLLOW));
		break;
	}
	case R_POLL: {
		int timeout = ru32(r);
		uint32_t n = ru32(r);
		struct pollfd *p;

		if (r->bad || n > 4096)
			return EINVAL;
		p = calloc(n + 2, sizeof(*p)); /* and wait_fds()'s two */
		for (uint32_t i = 0; i < n; i++) {
			p[i].fd = poll_fd(ru32(r));
			p[i].events = ru32(r);
		}
		int k = wait_fds(p, n, timeout < 0 ? -1 : timeout * 1000000ll);

		if (k < 0)
			e = -k;
		else
			for (uint32_t i = 0; i < n; i++)
				bu32(out, p[i].revents);
		free(p);
		break;
	}
	case R_RENUMBER: {
		int from = ru32(r), to = ru32(r);

		/* As R_OPENAT's: only standard descriptors are for a spawned child. */
		if (from == to ? fcntl(from, F_GETFD) < 0 : dup3(from, to, linux_mode && to > 2 ? O_CLOEXEC : 0) < 0) {
			e = errno;
		} else if (from != to) {
			forget_kind(from);
			forget_kind(to);
			close(from);
			virt_fd = from == virt_fd ? to : to == virt_fd ? -1 : virt_fd;
		}
		break;
	}
	case R_ACCEPT: {
		int fd = ru32(r), fl = flags_from_wire(ru32(r)), nfd;

		if (r->bad)
			return EINVAL;
		if (may_block(fd) && (e = wait_ready(fd, POLLIN)))
			return e;
		do
			nfd = accept4(fd, NULL, NULL, SOCK_CLOEXEC | (fl & O_NONBLOCK ? SOCK_NONBLOCK : 0));
		while (nfd < 0 && errno == EINTR);
		if (nfd < 0) {
			e = errno;
		} else {
			forget_kind(nfd);
			bu32(out, nfd);
		}
		break;
	}
	case R_RECV: {
		int fd = ru32(r);
		uint32_t len = ru32(r), fl = ru32(r), ro = 0;
		size_t at = out->len, got = 0;

		if (r->bad)
			return EINVAL;
		if (len > MAX_FRAME / 2)
			len = MAX_FRAME / 2;
		bspace(out, 4 + len);
		/* WAITALL without PEEK goes on until len, the peer's end or an error, waiting as a read does each time. */
		for (;;) {
			struct iovec iov = { out->p + at + 4 + got, len - got };
			struct msghdr m = { .msg_iov = &iov, .msg_iovlen = 1 };
			ssize_t n;

			if (may_block(fd) && (e = wait_ready(fd, POLLIN))) {
				if (got && e == EINTR)
					e = 0; /* what came before the signal */
				break;
			}
			n = recvmsg(fd, &m, fl & 1 ? MSG_PEEK | (fl & 2 ? MSG_WAITALL : 0) : 0);
			if (n < 0 && errno == EINTR)
				continue;
			if (n < 0) {
				if (!got)
					e = errno;
				break;
			}
			got += n;
			if (m.msg_flags & MSG_TRUNC)
				ro |= 1;
			if (!n || !(fl & 2) || (fl & 1) || got >= len)
				break;
		}
		out->len = at + 4 + got;
		memcpy(out->p + at, &ro, 4);
		break;
	}
	case R_SEND: {
		int fd = ru32(r);
		ssize_t n;

		ru32(r); /* siflags: none defined */
		if (r->bad)
			return EINVAL;
		if (may_block(fd) && (e = wait_ready(fd, POLLOUT)))
			return e;
		do
			n = send(fd, r->p, r->end - r->p, MSG_NOSIGNAL);
		while (n < 0 && errno == EINTR);
		if (n < 0)
			e = errno;
		else
			bu32(out, n);
		break;
	}
	case R_SHUTDOWN: {
		int fd = ru32(r);
		uint32_t how = ru32(r);

		if (r->bad || !how || how > 3)
			return EINVAL;
		SYS(shutdown(fd, how == 1 ? SHUT_RD : how == 2 ? SHUT_WR : SHUT_RDWR));
		break;
	}
	case R_ALLOCATE: {
		int fd = ru32(r);
		int64_t off = ru64(r), len = ru64(r);

		if (r->bad)
			return EINVAL;
		/* posix_fallocate() is fallocate() mode 0 (musl's falls back to nothing; zig 0.16's returns -1, not the error). */
		SYS(fallocate(fd, 0, off, len));
		break;
	}
	case R_SPAWN: {
		uint32_t arg = ru32(r);
		int tid = 0;

		if (r->bad)
			return EINVAL;
		threaded = linux_mode;
		e = spawn_thread(arg, &tid);
		if (!e)
			bu32(out, tid);
		break;
	}
	case R_SYSCALL:
		e = do_syscall(r, out);
		break;
	case R_SPAWN_PROC:
		e = do_spawn_proc(r, out);
		break;
	case R_SIGACTION: {
		uint32_t sig = ru32(r), how = ru32(r);
		struct sigaction was;

		/* WALI: 3 only asks: is it ignored (inherited so)? */
		if (how == 3 && wali_mode && !r->bad) {
			SYS(sigaction(sig, NULL, &was));
			if (!e)
				bu32(out, was.sa_handler == SIG_IGN);
			break;
		}
		e = r->bad ? EINVAL : do_sigaction(sig, how);
		break;
	}
	case R_SIGTAKE: {
		uint64_t mask = ru64(r), left;

		if (r->bad)
			break;
		bu64(out, do_sigtake(mask, &left));
		bu64(out, left);
		break;
	}
	case R_SIGMASK: {
		uint32_t set = ru32(r);

		e = do_sigmask(set, set ? ru64(r) : 0, out);
		break;
	}
	case R_SIGINFO: {
		uint64_t mask = ru64(r), left, took, mine;

		if (r->bad)
			break;
		/* This thread's first; one that came to both stays, in `left`. */
		t_new &= ~mask;
		mine = atomic_fetch_and(&t_pending, ~mask) & mask;
		took = do_sigtake(mask & ~mine, &left);
		bu64(out, took | mine);
		bu64(out, left | t_pending);
		for (int i = 1; i <= 64; i++)
			if ((took | mine) & (1ull << (i - 1)))
				bput(out, mine & (1ull << (i - 1)) ? &t_info[i] : &sig_info[i], 128);
		break;
	}
	case R_FORK:
		e = do_fork(out);
		break;
	case R_EXEC:
		e = do_exec(r);
		break;
	case R_MMAP:
		e = do_mmap(r, out);
		break;
	case R_MREMAP: {
		uint64_t at = ru64(r), old = ru64(r), len = ru64(r);
		uint32_t flags = ru32(r);
		void *p;

		if (r->bad || (flags & ~(MREMAP_MAYMOVE | MREMAP_DONTUNMAP)))
			return EINVAL;
		p = mremap((void *)(uintptr_t)at, old, len, flags);
		if (p == MAP_FAILED)
			return errno;
		bu64(out, (uintptr_t)p);
		break;
	}
	case R_MUNMAP: {
		uint64_t at = ru64(r), len = ru64(r);

		if (!r->bad)
			SYS(munmap((void *)(uintptr_t)at, len));
		break;
	}
	case R_MREAD: {
		uint64_t at = ru64(r);
		uint32_t len = ru32(r);

		if (r->bad || len > MAX_FRAME / 2)
			return EINVAL;
		void *p = bspace(out, len);
		out->len -= len - map_read(p, at, len);
		break;
	}
	case R_MWRITE:
		return do_mwrite(r);
	case R_MSYNC: {
		uint64_t at = ru64(r), len = ru64(r);
		uint32_t flags = ru32(r);

		if (!r->bad)
			SYS(msync((void *)(uintptr_t)at, len, flags));
		break;
	}
	case R_SIGWAIT: {
		uint64_t set = ru64(r);
		int64_t ns = ru64(r);

		e = r->bad ? EINVAL : do_sigwait(set, ns, out);
		break;
	}
	case R_SIGFD: {
		int fd;

		e = do_sigfd(&fd);
		if (!e) {
			forget_kind(fd);
			bu32(out, fd);
		}
		break;
	}
	default:
		e = ENOSYS;
	}
#undef SYS
	free(owned[0]);
	free(owned[1]);
	return r->bad ? EINVAL : e;
}

static int open_dir(const char *path)
{
	int fd = open(path, O_RDONLY | O_DIRECTORY);

	if (fd < 0)
		fd = open(path, O_PATH | O_DIRECTORY);
	return fd;
}

/*
 * A copy of fd for this process itself (close-on-exec): at `at` or above, or
 * where the limit is lower than that, among its last 16. For WALI above
 * RLIMIT_NOFILE, where the program can neither get nor name one, if the hard
 * limit has room (raised for the moment: what is open stays).
 */
static int dup_high(int fd, int at)
{
	struct rlimit lim;
	int hi = -1;

	/* Again: another thread's call may have set the limit back in between. */
	for (int i = 0; wali_mode && i < 8 && hi < 0; i++) {
		if (!own_room(1))
			break;
		hi = fcntl(fd, F_DUPFD_CLOEXEC, (int)fd_first);
		own_room(0);
	}
	if (hi >= 0)
		fd_above = 1;
	else
		hi = fcntl(fd, F_DUPFD_CLOEXEC, at);
	if (hi < 0 && errno == EINVAL && !getrlimit(RLIMIT_NOFILE, &lim))
		hi = fcntl(fd, F_DUPFD_CLOEXEC, lim.rlim_cur > 19 ? (int)lim.rlim_cur - 16 : 3);
	return hi;
}

/* Move fd to `at` or above (dup_high()); dies on failure. */
static int high(int fd, int at)
{
	int hi = fd < 0 ? -1 : dup_high(fd, at);

	if (hi < 0)
		die("fcntl");
	close(fd);
	return hi;
}

/* Descriptor 3, the program's "/", and how its paths are resolved (the top, resolve()). */
static void preopen(void)
{
	const char *mode = getenv("KWWASI_CWD");
	struct stat c, r;
	char cwd[4096];
	int fd;

	root_fd = high(open_dir("/"), 520);
	own[root_fd] = 1;
	if (mode && !strcmp(mode, "root"))
		prefer_root = 1;
	if (mode && !strcmp(mode, "cwd"))
		strict_cwd = 1;
	warn_collision = !mode || !*mode;
	if ((mode && !strcmp(mode, "off")) || (stat(".", &c) == 0 && stat("/", &r) == 0 && c.st_dev == r.st_dev && c.st_ino == r.st_ino)) {
		fd = dup(root_fd);
	} else {
		/* The cwd; one this process may not search can still be had by its path, else a stand-in. */
		fd = open_dir(".");
		if (fd < 0 && getcwd(cwd, sizeof(cwd)))
			fd = open(cwd, O_PATH | O_DIRECTORY);
		if (fd < 0)
			fd = open("/dev/null", O_RDONLY);
		virt_fd = 3;
	}
	fd = high(fd, 600);
	saved3 = dup_high(3, 560);
	if (saved3 >= 0)
		own[saved3] = 1;
	if (dup3(fd, 3, O_CLOEXEC) < 0)
		die("dup3");
	close(fd);
}

/* A listening TCP socket for "ADDR:PORT" (KWWASI_TCPLISTEN, the top); -1 with errno (EINVAL: not ADDR:PORT). */
static int listen_on(char *spec)
{
	union {
		struct sockaddr sa;
		struct sockaddr_in in;
		struct sockaddr_in6 in6;
	} a = { 0 };
	char *port = strrchr(spec, ':'), *host = spec, *end;
	socklen_t alen = sizeof(a.in);
	long pn;
	int s, one = 1;

	if (!port || !port[1])
		goto bad;
	*port++ = 0;
	pn = strtol(port, &end, 10);
	if (*end || pn < 0 || pn > 65535)
		goto bad;
	if (host[0] == '[') {
		size_t n = strlen(host);

		if (n < 2 || host[n - 1] != ']')
			goto bad;
		host[n - 1] = 0;
		a.in6.sin6_family = AF_INET6;
		a.in6.sin6_port = htons(pn);
		if (inet_pton(AF_INET6, host + 1, &a.in6.sin6_addr) != 1)
			goto bad;
		alen = sizeof(a.in6);
	} else {
		a.in.sin_family = AF_INET;
		a.in.sin_port = htons(pn);
		if (*host && inet_pton(AF_INET, host, &a.in.sin_addr) != 1)
			goto bad;
	}
	s = socket(a.sa.sa_family, SOCK_STREAM, 0);
	if (s < 0)
		return -1;
	setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
	if (bind(s, &a.sa, alen) < 0 || listen(s, 128) < 0) {
		int e = errno;

		close(s);
		errno = e;
		return -1;
	}
	return s;
bad:
	errno = EINVAL;
	return -1;
}

/* KWWASI_TCPLISTEN's sockets, at descriptors 4, 5, ... (the top). */
static void tcp_listen(void)
{
	const char *spec = getenv("KWWASI_TCPLISTEN");
	int next = 4;

	for (const char *p = spec ? spec : ""; *p;) {
		size_t n = strcspn(p, ",");
		char item[128], what[128];
		int s;

		snprintf(item, sizeof(item), "%.*s", (int)n, p);
		memcpy(what, item, sizeof(what)); /* listen_on() cuts item up */
		p += n + (p[n] == ',');
		if (!n)
			continue;
		/* kwwasi's own descriptors are at 512 and above: an open one here is inherited. */
		if (fcntl(next, F_GETFD) >= 0) {
			fprintf(stderr, "kwwasi: KWWASI_TCPLISTEN %s: descriptor %d is already open (inherited)\n", what, next);
			exit(126);
		}
		s = n < sizeof(item) ? listen_on(item) : (errno = EINVAL, -1);
		if (s < 0) {
			fprintf(stderr, "kwwasi: KWWASI_TCPLISTEN %s: %s\n", what,
				errno == EINVAL ? "not ADDR:PORT (a numeric IPv4 address, [IPv6] or none, and a port)" : strerror(errno));
			exit(126);
		}
		s = high(s, 600);
		if (dup3(s, next++, O_CLOEXEC) < 0)
			die("dup3");
		close(s);
	}
}

/* A connection to the host (vsock port KWWASI_PORT), at 512 or above (close-on-exec); -1 with errno. */
static int connect_host(void)
{
	struct sockaddr_vm addr = { .svm_family = AF_VSOCK, .svm_cid = VMADDR_CID_HOST, .svm_port = KWWASI_PORT };
	int s, hi;

	own_room(1);
	s = socket(AF_VSOCK, SOCK_STREAM | SOCK_CLOEXEC, 0);
	own_room(0);
	if (s < 0)
		return -1;
	if (connect(s, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
		int e = errno;

		close(s);
		errno = e;
		return -1;
	}
	hi = dup_high(s, 512);
	if (hi >= 0) {
		close(s);
		s = hi;
	}
	if (s < OWN_MAX)
		own[s] = 1;
	return s;
}

/* The module, kept open (above the program's descriptors) until the host has it; its path and size. */
static int mod_fd = -1;
static const char *mod_path;
static uint64_t mod_size;

/* A forked child has no module to send. */
static void mod_gone(void)
{
	mod_fd = -1;
}

/* MODULE (the program's connection): send the module if asked, and keep the program's token. */
static void module_asked(const uint8_t *payload, uint32_t len)
{
	uint32_t want = 1;

	if (len >= 4)
		memcpy(&want, payload, 4);
	if (len >= 4 + TOKEN)
		memcpy(token, payload + 4, TOKEN);
	if (mod_fd < 0)
		return;
	if (want)
		send_module(mod_fd, mod_path, mod_size);
	{
		char link[40], to[4096];
		ssize_t n;

		snprintf(link, sizeof(link), "/proc/self/fd/%d", mod_fd);
		n = readlink(link, to, sizeof(to));
		if (n > 0 && n < (ssize_t)sizeof(to))
			exe_path = strndup(to, n);
	}
	own[mod_fd] = 0;
	close(mod_fd);
	mod_fd = -1;
}

/* Serve this thread's connection: requests until EXIT, or for a wasm thread's, until it ends (lost()). */
static _Noreturn void serve_requests(void)
{
	struct buf out = { 0 }; /* kept from one reply to the next, as rx (btrim()) */

	for (;;) {
		uint32_t h[2];
		uint8_t *payload = recv_frame(h);
		struct req r;
		int e;

		if (h[0] == OP_EXIT)
			host_exit(payload, h[1]);
		if (h[0] == OP_MODULE && !thread_conn) {
			module_asked(payload, h[1]);
			continue;
		}
		if (h[0] == OP_LINUX && !thread_conn) {
			uint32_t wali = 0;

			if (h[1] >= 4)
				memcpy(&wali, payload, 4);
			linux_enter(wali == 1);
		}
		/* The program's kind is known now: WALI has its descriptor 3, for others nothing may hold it open. */
		if (saved3 >= 0) {
			own[saved3] = 0;
			close(saved3);
			saved3 = -1;
		}
		if (h[0] == OP_LINUX)
			continue;
		r = (struct req){ payload, payload + h[1], 0 };
		bframe(&out);
		bu32(&out, 0);
		e = serve(h[0], &r, &out);
		if (e)
			out.len = HDR + 4; /* the errno alone */
		memcpy(out.p + HDR, &e, 4);
		if (!host_spoke) {
			if (wali_mode)
				announce_before_reply();
			send_frame(OP_REPLY, &out);
		}
		host_spoke = 0;
		btrim(&out);
	}
}

/* R_SPAWN's handover to the new thread: its start argument, then its tid or why it failed. */
struct spawn {
	uint32_t arg;
	uint64_t mask; /* the spawner's soft_mask, inherited as the kernel's is */
	int tid, err;
	sem_t done;
};

/* A wasm thread's pthread: its own connection (THREAD), then that thread's requests. */
static void *wasm_thread(void *p)
{
	struct spawn *sp = p;
	struct buf f = { 0 };
	int s;

	thread_conn = 1;
	soft_mask = sp->mask;
	if (wali_mode && !(t_info = calloc(65, sizeof(*t_info)))) {
		sp->err = ENOMEM;
		sem_post(&sp->done);
		return NULL;
	}
	s = connect_host();
	if (s < 0) {
		sp->err = errno;
		sem_post(&sp->done);
		return NULL;
	}
	sock = s;
	sp->tid = gettid();
	bframe(&f);
	bu32(&f, KWWASI_VERSION);
	bput(&f, token, TOKEN);
	bu32(&f, sp->tid);
	bu32(&f, sp->arg);
	memcpy(f.p, (uint32_t[2]){ OP_THREAD, f.len - HDR }, HDR);
	/* Not send_all(): a failure goes to the spawner as an error. */
	for (size_t at = 0; at < f.len;) {
		ssize_t w = send(sock, f.p + at, f.len - at, MSG_NOSIGNAL);

		if (w < 0 && errno == EINTR)
			continue;
		if (w <= 0) {
			sp->err = w < 0 ? errno : EPIPE;
			own[sock] = 0;
			close(sock);
			free(f.p);
			sem_post(&sp->done);
			return NULL;
		}
		at += w;
	}
	free(f.p);
	sem_post(&sp->done); /* sp is the spawner's, gone after this */
	serve_requests();
}

/* thread-spawn (R_SPAWN): a pthread for the new wasm thread, once it has connected; its Linux tid is the wasm thread's id. */
static int spawn_thread(uint32_t arg, int *tid)
{
	struct spawn sp = { .arg = arg, .mask = soft_mask };
	pthread_attr_t a;
	pthread_t t;
	int e;

	if (sem_init(&sp.done, 0, 0))
		return errno;
	pthread_attr_init(&a);
	pthread_attr_setdetachstate(&a, PTHREAD_CREATE_DETACHED);
	pthread_attr_setstacksize(&a, 256 << 10);
	e = pthread_create(&t, &a, wasm_thread, &sp);
	pthread_attr_destroy(&a);
	if (!e) {
		while (sem_wait(&sp.done) && errno == EINTR)
			;
		e = sp.err;
		*tid = sp.tid;
	}
	sem_destroy(&sp.done);
	return e;
}

int main(int argc, char **argv)
{
	int fd;
	struct buf start = { 0 };
	extern char **environ;
	struct stat st;
	int envc = 0;
	size_t clocks;
	char cwd[4096];

	if (argc < 3) {
		fprintf(stderr, "usage: kwwasi PATH ARGV0 [ARG...] (run by binfmt_misc with flag P)\n");
		return 2;
	}
	fd = open(argv[1], O_RDONLY | O_CLOEXEC);
	if (fd < 0 || fstat(fd, &st) < 0)
		die(argv[1]);
	own_argc = argc;
	own_argv = argv;
	mod_fd = high(fd, 530);
	own[mod_fd] = 1;
	mod_path = argv[1];
	mod_size = st.st_size;

	tcp_listen();
	sock = connect_host();
	if (sock < 0)
		die("connect to the host (vsock port 1021)");

	preopen();

	while (environ && environ[envc])
		envc++;
	bframe(&start);
	bu32(&start, KWWASI_VERSION);
	bu32(&start, argc - 2);
	bu32(&start, envc);
	bu32(&start, 1); /* preopens */
	put_identity(&start, &st, 0);
	clocks = start.len;
	bspace(&start, 16); /* the clocks, read last (below) */
	bu32(&start, getpid());
	bu32(&start, getppid());
	bu32(&start, getuid());
	bu32(&start, geteuid());
	bu32(&start, getgid());
	bu32(&start, getegid());
	bstr(&start, strchr(argv[2], '/') ? argv[2] : argv[1]);
	for (int i = 3; i < argc; i++)
		bstr(&start, argv[i]);
	for (int i = 0; i < envc; i++)
		bstr(&start, environ[i]);
	bu32(&start, 3);
	bstr(&start, "/");
	bstr(&start, getcwd(cwd, sizeof(cwd)) ? cwd : "");
	bstr(&start, argv[2]);
	{
		/* As late as can be, so the host's offsets lag the guest's clocks only by the frame's delivery. */
		struct timespec rt, mt;
		uint64_t real, mono, ctime = (uint64_t)st.st_ctim.tv_sec * 1000000000u + st.st_ctim.tv_nsec, fl;

		clock_gettime(CLOCK_REALTIME, &rt);
		clock_gettime(CLOCK_MONOTONIC, &mt);
		real = (uint64_t)rt.tv_sec * 1000000000u + rt.tv_nsec;
		mono = (uint64_t)mt.tv_sec * 1000000000u + mt.tv_nsec;
		fl = ctime + SETTLE_NS <= real ? 0 : UNSETTLED;
		memcpy(start.p + clocks - 8, &fl, 8); /* the identity's flags */
		memcpy(start.p + clocks, &real, 8);
		memcpy(start.p + clocks + 8, &mono, 8);
	}
	send_frame(OP_START, &start);
	free(start.p);

	serve_requests();
}
