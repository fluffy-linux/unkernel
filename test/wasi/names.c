// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// WASI functions that no host has, named as what every JavaScript object has: ENOSYS (52).
#include <stdint.h>
#include <stdio.h>

#define IMPORT(name) __attribute__((import_module("wasi_snapshot_preview1"), import_name(name)))
IMPORT("toString") int32_t to_string(void);
IMPORT("constructor") int32_t constructor(int32_t);
IMPORT("__proto__") int32_t proto(void);
IMPORT("no_such_call") int32_t no_such_call(void);

int main(void)
{
	printf("%d %d %d %d\n", to_string(), constructor(7), proto(), no_such_call());
	return 0;
}
