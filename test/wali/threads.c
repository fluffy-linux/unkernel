// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
/* pthread create/join, mutex, condvar, TLS, detached, main waiting in join, pipe between threads */
#include "t.h"
#include <pthread.h>
#include <semaphore.h>
static pthread_mutex_t mu = PTHREAD_MUTEX_INITIALIZER;
static pthread_cond_t cv = PTHREAD_COND_INITIALIZER;
static int counter, turn, pfd[2];
static _Thread_local int tls = 5;
static sem_t sem;
static void *inc(void *a) {
	for (int i = 0; i < 20000; i++) { pthread_mutex_lock(&mu); counter++; pthread_mutex_unlock(&mu); }
	CHECK(tls == 5); tls = (int)(long)a;
	return (void *)(long)(tls * 10);
}
static void *pong(void *a) {
	pthread_mutex_lock(&mu);
	for (int i = 0; i < 500; i++) { while (turn != 1) pthread_cond_wait(&cv, &mu); turn = 0; pthread_cond_signal(&cv); }
	pthread_mutex_unlock(&mu);
	return 0;
}
static void *rd(void *a) { char c = 0; read(pfd[0], &c, 1); return (void *)(long)c; }
static void *det(void *a) { sem_post(&sem); return 0; }
int main(void) {
	pthread_t t[3]; void *r;
	for (long i = 0; i < 3; i++) CHECK((errno = pthread_create(&t[i], 0, inc, (void *)(i + 1))) == 0);
	for (long i = 0; i < 3; i++) CHECK(pthread_join(t[i], &r) == 0 && (long)r == (i + 1) * 10);
	CHECK(counter == 60000 && tls == 5);
	STEP("mutex, join, TLS ok");
	CHECK(pthread_create(&t[0], 0, pong, 0) == 0);
	pthread_mutex_lock(&mu);
	for (int i = 0; i < 500; i++) { turn = 1; pthread_cond_signal(&cv); while (turn != 0) pthread_cond_wait(&cv, &mu); }
	pthread_mutex_unlock(&mu);
	CHECK(pthread_join(t[0], 0) == 0);
	STEP("condvar ping-pong ok");
	CHECK(pipe(pfd) == 0 && pthread_create(&t[0], 0, rd, 0) == 0);
	usleep(20000);
	CHECK(write(pfd[1], "q", 1) == 1 && pthread_join(t[0], &r) == 0 && (long)r == 'q');
	STEP("blocking read in a thread ok");
	sem_init(&sem, 0, 0);
	pthread_attr_t at; pthread_attr_init(&at); pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
	for (int i = 0; i < 20; i++) { CHECK((errno = pthread_create(&t[0], &at, det, 0)) == 0); sem_wait(&sem); usleep(1000); }
	STEP("detached threads ok");
	PASS("threads");
}
