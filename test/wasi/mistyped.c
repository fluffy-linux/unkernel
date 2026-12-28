// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Imports a WASI function with another type than it has, which only the
// engine finds, when it links the program to the shim's wasm functions: the
// device refuses it after it was compiled (KWPROG_IOC_RUN), over kwwasi's
// connection, where a JavaScript function takes any arguments, it runs. Says
// "ready" and waits for the end of its stdin.
#include <stdint.h>
#include <unistd.h>

__attribute__((import_module("wasi_snapshot_preview1"), import_name("sched_yield"))) int32_t yield_with(int32_t);

int main(void)
{
	char c;

	if (yield_with(1) || write(1, "ready\n", 6) != 6)
		return 1;
	while (read(0, &c, 1) > 0)
		;
	return 0;
}
