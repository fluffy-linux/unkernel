// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* TCP and UDP on 127.0.0.1: bind listen accept4 connect getsockname sendto recvfrom setsockopt, nonblocking connect */
#include "t.h"
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <poll.h>
#include <sys/socket.h>
int main(void) {
	int s = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0), one = 1, e; char b[64];
	struct sockaddr_in a = {.sin_family = AF_INET, .sin_addr.s_addr = htonl(INADDR_LOOPBACK)}, pa;
	socklen_t l = sizeof a;
	CHECK(s >= 0 && setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one) == 0);
	CHECK(bind(s, (void *)&a, sizeof a) == 0 && listen(s, 8) == 0 && getsockname(s, (void *)&a, &l) == 0 && l == 16 && a.sin_port);
	int c = socket(AF_INET, SOCK_STREAM | SOCK_NONBLOCK, 0);
	int r = connect(c, (void *)&a, sizeof a);
	CHECK(r == 0 || errno == EINPROGRESS);
	struct pollfd p = {c, POLLOUT};
	l = sizeof e;
	CHECK(poll(&p, 1, 2000) == 1 && getsockopt(c, SOL_SOCKET, SO_ERROR, &e, &l) == 0 && e == 0);
	l = sizeof pa;
	int x = accept4(s, (void *)&pa, &l, SOCK_CLOEXEC);
	CHECK(x >= 0 && pa.sin_family == AF_INET && pa.sin_addr.s_addr == htonl(INADDR_LOOPBACK));
	CHECK(fcntl(c, F_SETFL, 0) == 0 && setsockopt(c, IPPROTO_TCP, TCP_NODELAY, &one, sizeof one) == 0);
	CHECK(send(c, "ping", 4, 0) == 4 && recv(x, b, 64, 0) == 4 && send(x, "pong!", 5, 0) == 5 && recv(c, b, 5, MSG_WAITALL) == 5 && !memcmp(b, "pong!", 5));
	close(c);
	CHECK(recv(x, b, 64, 0) == 0);
	STEP("tcp ok");
	int u = socket(AF_INET, SOCK_DGRAM, 0), v = socket(AF_INET, SOCK_DGRAM, 0);
	a.sin_port = 0;
	CHECK(bind(u, (void *)&a, sizeof a) == 0 && (l = sizeof a, getsockname(u, (void *)&a, &l)) == 0);
	CHECK(sendto(v, "dgram", 5, 0, (void *)&a, sizeof a) == 5);
	l = sizeof pa;
	CHECK(recvfrom(u, b, 64, 0, (void *)&pa, &l) == 5 && l == 16);
	STEP("udp ok");
	int bad = socket(AF_INET, SOCK_STREAM, 0);
	a.sin_port = htons(1);
	CHECK(connect(bad, (void *)&a, sizeof a) == -1 && errno == ECONNREFUSED);
	PASS("socktcp");
}
