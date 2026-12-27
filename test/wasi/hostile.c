// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A wasm32-wasi test program for kwprog (test/wasm-programs.ts) that calls
// WASI with arguments no C library would pass. Run it in a scratch directory
// with stdin, stdout as /dev/null for "fuzz".
//   hostile.wasm edge          pointers and lengths at and beyond the end of
//                              memory, for every call: prints what did not
//                              answer as expected, then "edge ok"
//   hostile.wasm fuzz SEED N   N random calls with random arguments, some
//                              valid: ends by itself, whatever they answer
//   hostile.wasm max           memory.grow to the maximum, each page written,
//                              and calls with buffers at its end
//   hostile.wasm loop WHAT     for ever, a call whose work grows with its
//                              input and that ends without a system call:
//                              env, iov, path, name2, link1, link2 or clock
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

typedef uint32_t u32;
typedef uint64_t u64;
#define W(name) __attribute__((import_module("wasi_snapshot_preview1"), import_name(#name))) u32 name
W(args_get)(u32, u32);
W(args_sizes_get)(u32, u32);
W(environ_get)(u32, u32);
W(environ_sizes_get)(u32, u32);
W(clock_res_get)(u32, u32);
W(clock_time_get)(u32, u64, u32);
W(fd_advise)(u32, u64, u64, u32);
W(fd_allocate)(u32, u64, u64);
W(fd_close)(u32);
W(fd_datasync)(u32);
W(fd_fdstat_get)(u32, u32);
W(fd_fdstat_set_flags)(u32, u32);
W(fd_filestat_get)(u32, u32);
W(fd_filestat_set_size)(u32, u64);
W(fd_filestat_set_times)(u32, u64, u64, u32);
W(fd_pread)(u32, u32, u32, u64, u32);
W(fd_prestat_get)(u32, u32);
W(fd_prestat_dir_name)(u32, u32, u32);
W(fd_pwrite)(u32, u32, u32, u64, u32);
W(fd_read)(u32, u32, u32, u32);
W(fd_readdir)(u32, u32, u32, u64, u32);
W(fd_renumber)(u32, u32);
W(fd_seek)(u32, u64, u32, u32);
W(fd_sync)(u32);
W(fd_tell)(u32, u32);
W(fd_write)(u32, u32, u32, u32);
W(path_create_directory)(u32, u32, u32);
W(path_filestat_get)(u32, u32, u32, u32, u32);
W(path_filestat_set_times)(u32, u32, u32, u32, u64, u64, u32);
W(path_link)(u32, u32, u32, u32, u32, u32, u32);
W(path_open)(u32, u32, u32, u32, u32, u64, u64, u32, u32);
W(path_readlink)(u32, u32, u32, u32, u32, u32);
W(path_remove_directory)(u32, u32, u32);
W(path_rename)(u32, u32, u32, u32, u32, u32);
W(path_symlink)(u32, u32, u32, u32, u32);
W(path_unlink_file)(u32, u32, u32);
W(poll_oneoff)(u32, u32, u32, u32);
W(random_get)(u32, u32);
W(sched_yield)(void);
W(sock_accept)(u32, u32, u32);
W(sock_recv)(u32, u32, u32, u32, u32, u32);
W(sock_send)(u32, u32, u32, u32, u32);
W(sock_shutdown)(u32, u32);

enum { BADF = 8, FAULT = 21, INVAL = 28, NAMETOOLONG = 37 };

static int bad;
static void want(const char *what, u32 got, u32 expected)
{
	if (got != expected) {
		printf("%s: %u, not %u\n", what, got, expected);
		bad++;
	}
}
#define P(x) ((u32)(uintptr_t)(x))
#define FAULTS(call) want(#call, call, FAULT)

static u32 out[16], iov[2 * 1100];
static char buf[8192], name[5000];
static union { u64 align; unsigned char b[48 * 2]; } sub;

static u32 one(u32 ptr, u32 len)
{
	iov[0] = ptr;
	iov[1] = len;
	return P(iov);
}

static int edge(void)
{
	u32 end = __builtin_wasm_memory_size(0) << 16;
	/* Just beyond, across the end, and addresses that wrap with their length. */
	const u32 ends[] = { end - 1, end, 0xfffffff0u, 0xffffffffu };
	int f, d;
	u64 all = ~0ull >> 34;

	want("open", path_open(3, 0, P("./f"), 3, 1, all, all, 0, P(&f)), 0);
	want("open .", path_open(3, 0, P("."), 1, 2, all, all, 0, P(&d)), 0);
	strcpy(name, "./f");
	for (unsigned i = 0; i < 4; i++) {
		u32 e = ends[i];

		FAULTS(args_sizes_get(e, P(out)));
		FAULTS(args_sizes_get(P(out), e));
		FAULTS(args_get(e, P(buf)));
		FAULTS(args_get(P(buf), e));
		FAULTS(environ_sizes_get(e, P(out)));
		FAULTS(clock_res_get(0, e));
		FAULTS(clock_time_get(0, 0, e));
		FAULTS(fd_fdstat_get(f, e));
		FAULTS(fd_filestat_get(f, e));
		FAULTS(fd_prestat_get(3, e));
		if (e != end - 1)
			FAULTS(fd_prestat_dir_name(3, e, 1));
		FAULTS(fd_read(f, e, 1, P(out)));
		FAULTS(fd_read(f, one(e, 16), 1, P(out)));
		FAULTS(fd_read(f, one(P(buf), 0xffffffffu), 1, P(out)));
		FAULTS(fd_read(f, one(P(buf), 16), 1, e));
		FAULTS(fd_pread(f, one(e, 16), 1, 0, P(out)));
		FAULTS(fd_write(f, e, 1, P(out)));
		FAULTS(fd_write(f, one(e, 16), 1, P(out)));
		FAULTS(fd_write(f, one(P(buf), 0xffffffffu), 1, P(out)));
		FAULTS(fd_write(f, one(P(buf), 16), 1, e));
		FAULTS(fd_pwrite(f, one(e, 16), 1, 0, P(out)));
		FAULTS(fd_readdir(d, e, 64, 0, P(out)));
		FAULTS(fd_readdir(d, P(buf), 0xffffffffu, 0, P(out)));
		FAULTS(fd_readdir(d, P(buf), 64, 0, e));
		FAULTS(fd_seek(f, 0, 0, e));
		FAULTS(fd_tell(f, e));
		FAULTS(path_create_directory(d, e, 3));
		FAULTS(path_filestat_get(d, 0, e, 3, P(buf)));
		FAULTS(path_filestat_get(d, 0, P(name), 3, e));
		FAULTS(path_filestat_set_times(d, 0, e, 3, 0, 0, 0));
		FAULTS(path_link(d, 0, e, 3, d, P(name), 3));
		FAULTS(path_link(d, 0, P(name), 3, d, e, 3));
		FAULTS(path_open(d, 0, e, 3, 0, 2, 2, 0, P(out)));
		FAULTS(path_open(d, 0, P(name), 3, 0, 2, 2, 0, e));
		FAULTS(path_readlink(d, e, 3, P(buf), 64, P(out)));
		FAULTS(path_readlink(d, P(name), 3, e, 64, P(out)));
		FAULTS(path_readlink(d, P(name), 3, P(buf), 64, e));
		FAULTS(path_remove_directory(d, e, 3));
		FAULTS(path_rename(d, e, 3, d, P(name), 3));
		FAULTS(path_rename(d, P(name), 3, d, e, 3));
		FAULTS(path_symlink(e, 3, d, P(name), 3));
		FAULTS(path_symlink(P(name), 3, d, e, 3));
		FAULTS(path_unlink_file(d, e, 3));
		FAULTS(poll_oneoff(e, P(buf), 1, P(out)));
		FAULTS(poll_oneoff(P(&sub), e, 1, P(out)));
		FAULTS(poll_oneoff(P(&sub), P(buf), 1, e));
		FAULTS(random_get(e, 64));
		FAULTS(random_get(P(buf), 0xffffffffu));
		FAULTS(sock_accept(f, 0, e));
		FAULTS(sock_recv(f, one(e, 16), 1, 0, P(out), P(buf)));
		FAULTS(sock_recv(f, one(P(buf), 16), 1, 0, e, P(buf)));
		FAULTS(sock_send(f, one(e, 16), 1, 0, P(out)));
	}
	/* The second of two buffers. */
	one(P(buf), 1);
	iov[2] = end - 8;
	iov[3] = 9;
	want("fd_write, 2nd buffer", fd_write(f, P(iov), 2, P(out)), FAULT);
	want("fd_read, 2nd buffer", fd_read(f, P(iov), 2, P(out)), FAULT);
	iov[3] = 8;
	want("fd_write, to the end", fd_write(f, P(iov), 2, P(out)), 0);
	want("... its length", out[0], 9);
	want("too many buffers", fd_write(f, P(iov), 0xffffffffu, P(out)), INVAL);
	want("1025 buffers", fd_write(f, P(iov), 1025, P(out)), INVAL);
	memset(iov, 0, sizeof(iov));
	want("1024 empty buffers", fd_write(f, P(iov), 1024, P(out)), 0);
	want("no buffers", fd_read(f, P(iov), 0, P(out)), 0);

	/* Paths. */
	memset(name, 'a', sizeof(name));
	want("4096 bytes", path_filestat_get(d, 0, P(name), 4096, P(buf)), NAMETOOLONG);
	want("2^32 - 1 bytes", path_filestat_get(d, 0, P(name), 0xffffffffu, P(buf)), NAMETOOLONG);
	want("4095 bytes, one name", path_filestat_get(d, 0, P(name), 4095, P(buf)), NAMETOOLONG);
	for (int i = 0; i < 5000; i += 2)
		memcpy(name + i, "./", 2);
	want("4095 bytes of ./", path_filestat_get(d, 0, P(name), 4095, P(buf)), 0);
	want("the same, twice", path_rename(d, P(name), 4095, d, P(name), 4095), 10 /* EBUSY */);
	want("a NUL inside", path_filestat_get(d, 0, P("./f\0x"), 5, P(buf)), INVAL);
	want("no bytes", path_filestat_get(d, 0, P(name), 0, P(buf)), 44 /* ENOENT */);
	memset(buf, 7, sizeof(buf));
	want("no NUL: the bytes after it are not read", path_filestat_get(d, 0, P("./fx"), 3, P(buf)), 0);

	want("fd -100 is not the cwd", path_filestat_get((u32)-100, 0, P("."), 1, P(buf)), BADF);
	want("fd -100 (fstat)", fd_filestat_get((u32)-100, P(buf)), BADF);
	want("fd 2^31", fd_close(0x80000000u), BADF);
	want("nothing to wait for", poll_oneoff(P(&sub), P(buf), 0, P(out)), INVAL);
	want("too many to wait for", poll_oneoff(0, 0, 0xffffffffu, P(out)), INVAL);
	want("whence 3", fd_seek(f, 0, 3, P(out)), INVAL);
	want("random_get of nothing", random_get(P(buf), 0), 0);
	want("readdir into nothing", fd_readdir(d, P(buf), 0, 0, P(out)), 0);
	want("... its length", out[0], 0);
	/* A buffer over its own iovec: whatever it reads, it ends. */
	want("rewind", fd_seek(f, 0, 0, P(out)), 0);
	one(P(iov), 9);
	iov[2] = P(iov);
	iov[3] = 8;
	fd_read(f, P(iov), 2, P(out));
	want("unlink", path_unlink_file(d, P("./f"), 3), 0);
	if (!bad)
		printf("edge ok\n");
	return !!bad;
}

static u64 rng;
static u32 r32(void)
{
	rng ^= rng << 13;
	rng ^= rng >> 7;
	rng ^= rng << 17;
	return rng >> 16;
}
static u32 fz_end;
static char arena[1 << 16];
/* A pointer: mostly into the arena, else at an edge or anywhere. */
static u32 fp(void)
{
	switch (r32() % 8) {
	case 0: return r32();
	case 1: return fz_end - r32() % 64;
	default: return P(arena) + r32() % (sizeof(arena) - 256);
	}
}
static u32 fl(void)
{
	switch (r32() % 8) {
	case 0: return r32();
	case 1: return r32() % 600000;
	case 2: return 0;
	default: return r32() % 256;
	}
}
static u32 ffd(void)
{
	return r32() % 16 ? r32() % 12 : r32();
}
static u64 f64(void)
{
	return r32() % 4 ? r32() % 100000 : (u64)r32() << 32 | r32();
}
/* "./" and a name of a few, so that calls meet files that exist. */
static u32 path_len;
static u32 fpath(void)
{
	u32 at = P(arena) + 32768 + r32() % 1024;

	if (r32() % 8 == 0) {
		path_len = fl();
		return fp();
	}
	path_len = 3;
	memcpy((void *)(uintptr_t)at, "./", 2);
	*(char *)(uintptr_t)(at + 2) = 'a' + r32() % 6;
	return at;
}
static u32 fiov(u32 *n)
{
	u32 at = P(arena) + 40000 + (r32() % 64) * 8;

	*n = r32() % 16 ? r32() % 5 : r32();
	for (u32 i = 0; i < 4; i++) {
		((u32 *)(uintptr_t)at)[i * 2] = fp();
		((u32 *)(uintptr_t)at)[i * 2 + 1] = fl();
	}
	return r32() % 16 ? at : fp();
}

static int fuzz(u64 seed, long n)
{
	u32 calls[64] = { 0 }, ok = 0;

	rng = seed * 0x9e3779b97f4a7c15ull | 1;
	fz_end = __builtin_wasm_memory_size(0) << 16;
	for (long i = 0; i < n; i++) {
		u32 c = r32() % 42, e = 0, a, b, m;
		u32 l;

		switch (c) {
		case 0: e = args_get(fp(), fp()); break;
		case 1: e = args_sizes_get(fp(), fp()); break;
		case 2: e = environ_get(fp(), fp()); break;
		case 3: e = environ_sizes_get(fp(), fp()); break;
		case 4: e = clock_res_get(r32() % 6, fp()); break;
		case 5: e = clock_time_get(r32() % 6, 0, fp()); break;
		case 6: e = fd_advise(ffd(), f64(), f64(), r32()); break;
		/* tmpfs would take the machine's memory. */
		case 7: e = fd_allocate(ffd(), r32() % 65536, r32() % 65536); break;
		case 8: l = ffd(); e = l > 2 ? fd_close(l) : 0; break;
		case 9: e = fd_datasync(ffd()); break;
		case 10: e = fd_fdstat_get(ffd(), fp()); break;
		case 11: e = fd_fdstat_set_flags(ffd(), r32() % 40); break;
		case 12: e = fd_filestat_get(ffd(), fp()); break;
		case 13: e = fd_filestat_set_size(ffd(), f64()); break;
		case 14: e = fd_filestat_set_times(ffd(), f64(), f64(), r32() % 20); break;
		case 15: a = fiov(&m); e = fd_pread(ffd(), a, m, f64(), fp()); break;
		case 16: e = fd_prestat_get(ffd(), fp()); break;
		case 17: e = fd_prestat_dir_name(ffd(), fp(), fl()); break;
		case 18: a = fiov(&m); e = fd_pwrite(ffd(), a, m, r32() % 100000, fp()); break;
		case 19: a = fiov(&m); e = fd_read(ffd(), a, m, fp()); break;
		case 20: e = fd_readdir(ffd(), fp(), fl(), r32() % 4 ? 0 : f64(), fp()); break;
		case 21: l = ffd(); e = l > 2 ? fd_renumber(ffd() | 4, l) : 0; break;
		case 22: e = fd_seek(ffd(), r32() % 100000, r32() % 4, fp()); break;
		case 23: e = fd_sync(ffd()); break;
		case 24: e = fd_tell(ffd(), fp()); break;
		case 25: a = fiov(&m); e = fd_write(ffd(), a, m, fp()); break;
		case 26: a = fpath(); e = path_create_directory(3, a, path_len); break;
		case 27: a = fpath(); e = path_filestat_get(ffd(), r32() % 3, a, path_len, fp()); break;
		case 28: a = fpath(); e = path_filestat_set_times(3, r32() % 3, a, path_len, f64(), f64(), r32() % 20); break;
		case 29: a = fpath(); l = path_len; b = fpath(); e = path_link(3, r32() % 3, a, l, 3, b, path_len); break;
		case 30: case 40: case 41: a = fpath(); e = path_open(3, r32() % 3, a, path_len, r32() % 16, f64(), 0, r32() % 32 & ~4, fp()); break;
		case 31: a = fpath(); e = path_readlink(3, a, path_len, fp(), fl(), fp()); break;
		case 32: a = fpath(); e = path_remove_directory(3, a, path_len); break;
		case 33: a = fpath(); l = path_len; b = fpath(); e = path_rename(3, a, l, 3, b, path_len); break;
		case 34: a = fpath(); l = path_len; b = fpath(); e = path_symlink(a, l, 3, b, path_len); break;
		case 35: a = fpath(); e = path_unlink_file(3, a, path_len); break;
		case 36: e = random_get(fp(), fl()); break;
		case 37: e = sched_yield(); break;
		case 38: a = fiov(&m); e = sock_recv(ffd(), a, m, r32() % 5, fp(), fp()); break;
		case 39: {
			/* Clock subscriptions of at most a few microseconds, or descriptors. */
			unsigned char *s = (unsigned char *)arena + 50000;

			for (int k = 0; k < 4; k++) {
				memset(s + k * 48, 0, 48);
				s[k * 48 + 8] = r32() % 4;
				*(u32 *)(s + k * 48 + 16) = r32() % 12;
				*(u64 *)(s + k * 48 + 24) = r32() % 5000;
			}
			s[8] = 0; /* so that it ends */
			*(u32 *)(s + 16) = 1;
			e = poll_oneoff(P(s), fp(), r32() % 8 ? r32() % 5 : r32(), fp());
			break;
		}
		}
		calls[c]++;
		ok += !e;
	}
	fprintf(stderr, "fuzz: %u of %ld calls succeeded\n", ok, n);
	return 0;
}

static int max(void)
{
	u32 pages = __builtin_wasm_memory_size(0), end;

	while (__builtin_wasm_memory_grow(0, 256) != -1)
		;
	while (__builtin_wasm_memory_grow(0, 1) != -1)
		;
	for (u32 i = pages, n = __builtin_wasm_memory_size(0); i < n; i++)
		*(volatile char *)(uintptr_t)(i << 16) = 1;
	pages = __builtin_wasm_memory_size(0);
	end = (pages << 16) - 16; /* of 65536 pages: the last 16 bytes below 2^32 */
	want("random_get at the end", random_get(end, 16), 0);
	want("random_get beyond the end", random_get(end, 17), FAULT);
	want("fd_filestat_get beyond the end", fd_filestat_get(3, end), FAULT);
	printf("%u pages\n", pages);
	return !!bad;
}

static u32 subs[4096][12], events[4096][8];
static int loop(const char *what)
{
	u32 n, size;

	/* The fuel (js/core/prog-preempt.ts) is what lasts for code as fast as this. */
	for (u32 i = 0; i < 100000000; i++)
		__asm__ volatile("" : "+r"(i));
	environ_sizes_get(P(&n), P(&size));
	u32 ptrs = P(malloc(n * 4 + 4)), strings = P(malloc(size + 1));
	memset(name, 'a', sizeof(name));
	for (u32 i = 0; i < 1024; i++)
		iov[2 * i] = P(buf), iov[2 * i + 1] = i == 1023 ? 0xffffffffu : 0;
	for (u32 i = 0; i < 4096; i++)
		subs[i][4] = 99; /* no such clock */
	if (!strcmp(what, "env"))
		for (;;)
			environ_get(ptrs, strings);
	if (!strcmp(what, "iov"))
		for (;;)
			fd_write(1, P(iov), 1024, P(out));
	if (!strcmp(what, "name2"))
		for (;;)
			path_rename(3, P(name), 4095, -1, P(name), 1);
	if (!strcmp(what, "link2"))
		for (;;)
			path_symlink(P(name), 4095, 3, P(name), 5000);
	if (!strcmp(what, "clock"))
		for (;;)
			poll_oneoff(P(subs), P(events), 4096, P(out));
	name[4094] = 0;
	if (!strcmp(what, "path"))
		for (;;)
			path_unlink_file(3, P(name), 4095);
	if (!strcmp(what, "link1"))
		for (;;)
			path_symlink(P(name), 4095, 3, P(name), 1);
	return 2;
}

int main(int argc, char **argv)
{
	if (argc == 3 && !strcmp(argv[1], "loop"))
		return loop(argv[2]);
	if (argc == 2 && !strcmp(argv[1], "edge"))
		return edge();
	if (argc == 4 && !strcmp(argv[1], "fuzz"))
		return fuzz(strtoull(argv[2], 0, 10), strtol(argv[3], 0, 10));
	if (argc == 2 && !strcmp(argv[1], "max"))
		return max();
	fprintf(stderr, "usage: hostile.wasm edge | fuzz SEED N | max | loop WHAT\n");
	return 2;
}
