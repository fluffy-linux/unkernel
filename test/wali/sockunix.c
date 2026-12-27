// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* AF_UNIX: socketpair, sendmsg/recvmsg with SCM_RIGHTS, SO_PEERCRED, named stream socket, dgram pair */
#include "t.h"
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/uio.h>
int main(void) {
	int sv[2], p[2]; char b[16] = {0};
	CHECK(socketpair(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0, sv) == 0 && pipe(p) == 0);
	union { char buf[CMSG_SPACE(sizeof(int))]; struct cmsghdr a; } u = {0};
	struct iovec iov[2] = {{"fd", 2}, {"!!", 2}};
	struct msghdr m = {.msg_iov = iov, .msg_iovlen = 2, .msg_control = u.buf, .msg_controllen = sizeof u.buf};
	struct cmsghdr *c = CMSG_FIRSTHDR(&m);
	c->cmsg_level = SOL_SOCKET; c->cmsg_type = SCM_RIGHTS; c->cmsg_len = CMSG_LEN(sizeof(int));
	memcpy(CMSG_DATA(c), &p[1], sizeof(int));
	CHECK(sendmsg(sv[0], &m, MSG_NOSIGNAL) == 4);
	memset(&u, 0, sizeof u);
	struct iovec riov = {b, sizeof b};
	struct msghdr r = {.msg_iov = &riov, .msg_iovlen = 1, .msg_control = u.buf, .msg_controllen = sizeof u.buf};
	CHECK(recvmsg(sv[1], &r, MSG_CMSG_CLOEXEC) == 4 && !memcmp(b, "fd!!", 4) && !(r.msg_flags & MSG_CTRUNC));
	c = CMSG_FIRSTHDR(&r);
	CHECK(c && c->cmsg_type == SCM_RIGHTS && c->cmsg_len == CMSG_LEN(sizeof(int)) && !CMSG_NXTHDR(&r, c));
	int nfd; memcpy(&nfd, CMSG_DATA(c), sizeof nfd);
	CHECK(nfd != p[1] && (fcntl(nfd, F_GETFD) & FD_CLOEXEC) && write(nfd, "via", 3) == 3 && read(p[0], b, 3) == 3 && !memcmp(b, "via", 3));
	STEP("SCM_RIGHTS ok");
	struct ucred cr; socklen_t l = sizeof cr;
	CHECK(getsockopt(sv[0], SOL_SOCKET, SO_PEERCRED, &cr, &l) == 0 && l == 12 && cr.pid == getpid() && cr.uid == getuid());
	STEP("SO_PEERCRED ok");
	struct sockaddr_un a = {AF_UNIX}, pa;
	snprintf(a.sun_path, sizeof a.sun_path, "/tmp/wali-%d.sock", getpid());
	int s = socket(AF_UNIX, SOCK_STREAM, 0), k = socket(AF_UNIX, SOCK_STREAM, 0);
	CHECK(s >= 0 && bind(s, (void *)&a, sizeof a) == 0 && listen(s, 4) == 0 && connect(k, (void *)&a, sizeof a) == 0);
	l = sizeof pa;
	int x = accept(s, 0, 0);
	CHECK(x >= 0 && getpeername(k, (void *)&pa, &l) == 0 && !strcmp(pa.sun_path, a.sun_path));
	CHECK(send(k, "hi", 2, 0) == 2 && recv(x, b, 16, 0) == 2 && shutdown(k, SHUT_WR) == 0 && recv(x, b, 16, 0) == 0);
	unlink(a.sun_path);
	STEP("named socket ok");
	int dg[2];
	CHECK(socketpair(AF_UNIX, SOCK_DGRAM, 0, dg) == 0 && send(dg[0], "12345678", 8, 0) == 8);
	riov.iov_len = 4; r.msg_control = 0; r.msg_controllen = 0;
	CHECK(recvmsg(dg[1], &r, 0) == 4 && (r.msg_flags & MSG_TRUNC));
	PASS("sockunix");
}
