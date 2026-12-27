/* SPDX-License-Identifier: MIT */
/* Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> */
/*
 * Terminal control for a wasm32-wasi program (import module
 * "posix_tty_v0"): what POSIX has in <termios.h> and WASI preview 1 lacks but
 * for isatty(). This file is the module's specification. It needs nothing
 * from the host but what POSIX says, so that any WASI runtime could provide
 * it; unkernel's serveWasiPrograms() does.
 *
 * - Conventions are preview 1's: a function returns a WASI errno (0, or the
 *   number that wasi-libc's <errno.h> has), and its result goes to a pointer,
 *   written only on success. Structs are laid out as wasm32's.
 * - A host that provides this module gives a program every function that it
 *   imports from it. One that the host does not have, or has never heard of,
 *   returns ENOSYS and does nothing: such a program runs, and can do without.
 *   pt_has() tells before a call.
 * - Errors are looked for in this order. First the pointers, each of them:
 *   one that is NULL, or to something that is not all in the memory, is
 *   EFAULT. Then flags, bits and values that are not defined here: EINVAL.
 *   Nothing was done yet. Then the call's own.
 * - Descriptors are WASI's: the same numbers, in one set. One that is not
 *   open is EBADF, one that is no terminal ENOTTY.
 * - The numbers of flags and indices are this file's, not those of the
 *   <termios.h> of the host or another C library.
 * - Job control is POSIX's. A program in a background process group of its
 *   controlling terminal that calls pt_setattr(), pt_setpgrp(), pt_drain(),
 *   pt_flush() or pt_sendbreak() gets SIGTTOU, which stops it by default;
 *   once it goes on, so does the call. Where SIGTTOU is ignored the call is
 *   done, where it is caught (posix_proc_v0's pp_sigaction()) it is EINTR,
 *   and in an orphaned group EIO (pt_setpgrp(): ENOTTY). WASI's calls are
 *   part of it: a write from the background is as these where the terminal
 *   has PT_TOSTOP, else it is done; a read gets SIGTTIN in the same way, and
 *   is EIO where that is ignored.
 * - A changed window size arrives as SIGWINCH (28 in wasi-libc's
 *   <signal.h>), ignored by default: catch it with posix_proc_v0's
 *   pp_sigaction(), then ask with pt_getwinsize().
 * - WASI's paths, in a program that imports this module and has "/"
 *   preopened, are from "/", whatever its working directory, as with
 *   posix_proc_v0 (posix-proc.h), whose pp_start_cwd() tells that directory.
 *
 * v0 may still change: build a program with the header of the host's version.
 */
#ifndef POSIX_TTY_H
#define POSIX_TTY_H
#include <stdint.h>

#define PT_IMPORT(name) __attribute__((import_module("posix_tty_v0"), import_name(name)))

/*
 * Does the host have `name`? `has` gets 1 or 0. A name is
 * - a function's import name, as "getattr";
 * - a constant's name in this header, as "PT_IXANY": the host takes it, or
 *   gives it, where the header says so;
 * - a property, with a dot in its name: what some hosts do and others do not.
 *   There are none in this module yet.
 * 0 also for a name that the host has never heard of. 1 is not a promise that
 * a call succeeds, or that every terminal has the flag. The answers do not
 * change while the program runs.
 *
 * ENOSYS: the host is older than this function. Ask nothing then, and assume
 * the base set: the functions getattr, setattr, getwinsize, setwinsize,
 * getpgrp, setpgrp, drain, flush, sendbreak and ttyname, with PT_IGNBRK to
 * PT_IXOFF, PT_OPOST to PT_TAB3, PT_CSIZE to PT_CLOCAL, PT_ISIG to PT_IEXTEN,
 * PT_VINTR to PT_NCCS, PT_VDISABLE, PT_SPEED_OTHER, and what setattr and flush
 * take (PT_NOW, PT_DRAIN, PT_FLUSH, PT_FLUSH_IN, PT_FLUSH_OUT, PT_FLUSH_BOTH).
 * Everything else, now and later, is outside of it.
 */
PT_IMPORT("has") int32_t pt_has(const char *name, uint32_t *has);

/* iflag: input */
enum {
	PT_IGNBRK = 0x1, PT_BRKINT = 0x2, PT_IGNPAR = 0x4, PT_PARMRK = 0x8, PT_INPCK = 0x10, PT_ISTRIP = 0x20,
	PT_INLCR = 0x40, PT_IGNCR = 0x80, PT_ICRNL = 0x100, PT_IXON = 0x400, PT_IXANY = 0x800, PT_IXOFF = 0x1000,
};
/* oflag: output. PT_TABDLY is a mask: PT_TAB3 turns tabs into spaces, PT_TAB1 and PT_TAB2 are delays. */
enum {
	PT_OPOST = 0x1, PT_ONLCR = 0x4, PT_OCRNL = 0x8, PT_ONOCR = 0x10, PT_ONLRET = 0x20,
	PT_TABDLY = 0x1800, PT_TAB0 = 0, PT_TAB1 = 0x800, PT_TAB2 = 0x1000, PT_TAB3 = 0x1800,
};
/* cflag: the line. PT_CSIZE is a mask: the bits of a byte. */
enum {
	PT_CSIZE = 0x30, PT_CS5 = 0, PT_CS6 = 0x10, PT_CS7 = 0x20, PT_CS8 = 0x30,
	PT_CSTOPB = 0x40, PT_CREAD = 0x80, PT_PARENB = 0x100, PT_PARODD = 0x200, PT_HUPCL = 0x400, PT_CLOCAL = 0x800,
};
/* lflag: lines, echo and signals */
enum {
	PT_ISIG = 0x1, PT_ICANON = 0x2, PT_ECHO = 0x8, PT_ECHOE = 0x10, PT_ECHOK = 0x20, PT_ECHONL = 0x40,
	PT_NOFLSH = 0x80, PT_TOSTOP = 0x100, PT_IEXTEN = 0x8000,
};
/* cc: the characters, but for PT_VMIN (bytes) and PT_VTIME (tenths of a second). cc[7] is none of them: 0. */
enum {
	PT_VINTR = 0, PT_VQUIT = 1, PT_VERASE = 2, PT_VKILL = 3, PT_VEOF = 4, PT_VTIME = 5, PT_VMIN = 6,
	PT_VSTART = 8, PT_VSTOP = 9, PT_VSUSP = 10, PT_VEOL = 11, PT_NCCS = 12,
};
#define PT_VDISABLE 0 /* a character that is this has no function */
/*
 * Speeds are in baud. An output speed of 0 hangs up, an input speed of 0 is
 * the output speed. pt_getattr() gives PT_SPEED_OTHER for a speed that the
 * host cannot name, and pt_setattr() with it leaves that speed as it is. The
 * host has at least POSIX's (50, 75, 110, 134, 150, 200, 300, 600, 1200,
 * 1800, 2400, 4800, 9600, 19200, 38400); one that it has not is EINVAL.
 */
#define PT_SPEED_OTHER 0xffffffffu

struct pt_termios {
	uint32_t iflag, oflag, cflag, lflag;
	uint32_t ispeed, ospeed;
	uint8_t cc[PT_NCCS];
};
_Static_assert(sizeof(struct pt_termios) == 36 && __builtin_offsetof(struct pt_termios, cc) == 24, "layout");

/*
 * As tcgetattr() and tcsetattr(). A terminal can have settings that are not
 * defined here (that its input is UTF-8, say, or a character that erases a
 * word). They are the host's: pt_getattr() does not show them, and
 * pt_setattr() leaves each as the terminal has it at that moment. So what
 * pt_getattr() gave can be changed and set, and set again later to restore
 * it, and they survive that; and a struct made from nothing does not turn
 * them off.
 *
 * As tcsetattr(), pt_setattr() succeeds when it could do any of the changes
 * (a pseudoterminal may keep PT_CS8, say): pt_getattr() tells what became of
 * them. It may read the settings and write them in two steps, between which
 * another process's change can be lost.
 */
enum {
	PT_NOW = 0,   /* at once */
	PT_DRAIN = 1, /* once what was written is sent */
	PT_FLUSH = 2, /* then too, and input that was not read is dropped */
};
PT_IMPORT("getattr") int32_t pt_getattr(int32_t fd, struct pt_termios *);
PT_IMPORT("setattr") int32_t pt_setattr(int32_t fd, uint32_t when, const struct pt_termios *);

/*
 * The window's size, 0 for what is not known. Setting another sends SIGWINCH
 * to the terminal's foreground process group.
 */
struct pt_winsize {
	uint16_t rows, cols;
	uint16_t xpixel, ypixel; /* of the whole window */
};
_Static_assert(sizeof(struct pt_winsize) == 8, "layout");
PT_IMPORT("getwinsize") int32_t pt_getwinsize(int32_t fd, struct pt_winsize *);
PT_IMPORT("setwinsize") int32_t pt_setwinsize(int32_t fd, const struct pt_winsize *);

/*
 * As tcgetpgrp() and tcsetpgrp(): the foreground process group of the
 * program's controlling terminal, 0 if there is none; ENOTTY for another
 * terminal. EPERM for a group that is not in the program's session or does
 * not exist, EINVAL for a negative one. Take the terminal back from a child's
 * group with SIGTTOU ignored: the program is in the background then.
 */
PT_IMPORT("getpgrp") int32_t pt_getpgrp(int32_t fd, int32_t *pgrp);
PT_IMPORT("setpgrp") int32_t pt_setpgrp(int32_t fd, int32_t pgrp);

/*
 * As tcdrain(): waits until what was written is sent. It, pt_sendbreak() and
 * pt_setattr() with PT_DRAIN or PT_FLUSH can wait for long (for a terminal
 * whose output is stopped). A signal that is caught may end that with EINTR
 * or be noted only: look for signals after the call. One that is not caught
 * does what it does.
 */
PT_IMPORT("drain") int32_t pt_drain(int32_t fd);
/* As tcflush(): drops input that was not read, output that was not sent, or both. */
enum { PT_FLUSH_IN = 0, PT_FLUSH_OUT = 1, PT_FLUSH_BOTH = 2 };
PT_IMPORT("flush") int32_t pt_flush(int32_t fd, uint32_t which);
/*
 * As tcsendbreak(): a break of a quarter to half a second, after what was
 * written is sent; nothing on a terminal that has no line to break.
 * `duration` is 0: POSIX leaves others to the host, so they are EINVAL.
 */
PT_IMPORT("sendbreak") int32_t pt_sendbreak(int32_t fd, uint32_t duration);

/*
 * As ttyname(): an absolute path of the terminal, such as "/dev/pts/0".
 * `size` gets its length with the NUL, also with ERANGE: more than `len`, and
 * `buf` was not written. With `len` 0, to ask for the size, `buf` is not
 * looked at. ENODEV if the terminal has no name that the program could open
 * (it was removed, say).
 */
PT_IMPORT("ttyname") int32_t pt_ttyname(int32_t fd, char *buf, uint32_t len, uint32_t *size);
#endif
