// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Experimental: check of WALI programs (Linux programs compiled to wasm32
// for the WebAssembly Linux Interface; js/core/wasi-wali.ts) run by the
// guest, as test/wasi-binfmt.ts does for WASI ones. The programs are the C
// files in test/wali/; each prints a line per step and "PASS name".
//
//   WALI_CC=cmd node test/wali.ts [--messages]     build them, then run
//   WALI_BIN=dir node test/wali.ts [--messages]    run dir's *.wasm
//   --messages     requests as messages and JSPI, not through a
//                  SharedArrayBuffer (no threads there)
//   ZIG, UNKERNEL_TEST_KERNEL, UNKERNEL_TEST_DISTRO_DIR as for wasi-binfmt.ts
//   WASM_OPT=path  Binaryen's (default: from PATH), for fork, setjmp and
//                  longjmp; without it those checks are skipped
//
// WALI_CC is a C compiler command for WALI's target, called with `-O1 -o
// OUT.wasm FILE.c` (high.c: with -Wl,--max-memory=4294967296 too). With WALI's sources (github.com/Wasm-Thin-Kernel-Interfaces/WALI,
// `git submodule update --init wali-musl`) and an upstream LLVM 23 (its
// target is wasm32-unknown-linux-muslwali; `toolchains/gen_toolchains.py`,
// `make compiler SLIM=1`, `make libc`), it is a script of
//   . $WALI/toolchains/wali.sh
//   exec $WALI_CC $WALI_COMMON_CFLAGS $WALI_COMMON_LDFLAGS --no-wasm-opt "$@"
// (--no-wasm-opt: clang would run wasm-opt, which sees no caller for signal
// handlers, as WALI's modules do not export their table, and removes them).
//
// WALI_BIN may also have WALI's precompiled programs (its
// examples/precompiled) in precompiled/, and lua.wasm: those checks are
// skipped where one is missing.
// Exit 0 when every check passes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createKernel, nodeFs, serveWasiPrograms } from "../js/node.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const messages = process.argv.includes("--messages");
const kernel = process.env.UNKERNEL_TEST_KERNEL ? path.resolve(process.env.UNKERNEL_TEST_KERNEL) : undefined;
const distro = path.join(path.resolve(process.env.UNKERNEL_TEST_DISTRO_DIR ?? path.join(root, "vendor/build/distro")), "alpine.erofs");
const { WALI_CC, WALI_BIN } = process.env;
if (!existsSync(distro) || !(WALI_CC || WALI_BIN)) {
	console.log(existsSync(distro) ? "FAIL: set WALI_CC or WALI_BIN (this file's top)" : `FAIL: no ${distro} (kernel/build.sh distro alpine)`);
	process.exit(1);
}
const dir = mkdtempSync(path.join(tmpdir(), "kwwali-"));
execFileSync(process.env.ZIG ?? "zig", ["cc", "-target", "aarch64-linux-musl", "-mcpu=generic", "-static", "-O2", "-s", "-o", path.join(dir, "kwwasi"), path.join(root, "guest/src/kwwasi.c")]);
const sources = path.join(root, "test/wali");
for (const f of readdirSync(sources).filter((f) => f.endsWith(".c"))) {
	const out = f.replace(/c$/, "wasm");
	if (WALI_CC) execFileSync(WALI_CC, ["-O1", ...(f === "high.c" ? ["-Wl,--max-memory=4294967296"] : []), "-o", path.join(dir, out), path.join(sources, f)]);
	else if (existsSync(path.join(WALI_BIN!, out))) copyFileSync(path.join(WALI_BIN!, out), path.join(dir, out));
}
for (const f of ["lua.wasm", "precompiled/bash/bash.wasm", "precompiled/sqlite/sqlite3.wasm", "precompiled/sqlite/chinook.db", "precompiled/vim.wasm", "precompiled/memcached.wasm"])
	if (WALI_BIN && existsSync(path.join(WALI_BIN, f))) copyFileSync(path.join(WALI_BIN, f), path.join(dir, path.basename(f)));

const wasmOpt = process.env.WASM_OPT ?? "wasm-opt";
let unwinds = true;
try {
	execFileSync(wasmOpt, ["--version"], { stdio: "ignore" });
} catch {
	unwinds = false;
	console.log(`     no ${wasmOpt}: fork, setjmp and longjmp are not checked`);
}
// (Not --all-features: Binaryen 134 then writes imports in a form V8 does not read.)
const FEATURES = ["--enable-threads", "--enable-bulk-memory", "--enable-mutable-globals", "--enable-sign-ext", "--enable-nontrapping-float-to-int", "--enable-simd", "--enable-multivalue", "--enable-reference-types"];
let n = 0;
function asyncify(module: Uint8Array, imports: string[]): Uint8Array {
	const f = path.join(dir, `async${n++}`);
	writeFileSync(f, module);
	execFileSync(wasmOpt, [...FEATURES, "--asyncify", `--pass-arg=asyncify-imports@${imports.join(",")}`, "-o", `${f}.out`, f], { stdio: ["ignore", "ignore", "inherit"] });
	return new Uint8Array(readFileSync(`${f}.out`));
}

const logs: string[] = [];
const vm = await createKernel({ kernel, distro, log: () => {}, mounts: { "/mnt/kw": { fs: nodeFs(dir), readOnly: true } } });
const wasi = serveWasiPrograms(vm.vsock!, { log: (m) => logs.push(m), sharedMemory: !messages, wali: { debug: true, asyncify: unwinds ? asyncify : undefined } });
console.log(`     requests ${wasi.shared ? "through a SharedArrayBuffer" : "as messages (JSPI)"}`);
const sh = (cmd: string, input?: string) => vm.exec("sh", ["-c", cmd], { input, user: "root" });
let failed = 0;
async function check(name: string, cmd: string, want: { stdout?: string | RegExp; stderr?: RegExp; code?: number; log?: RegExp }, needs: string[] = [], input?: string) {
	const missing = needs.find((f) => !existsSync(path.join(dir, f)));
	if (missing) return console.log(`skip ${name}: no ${missing}`);
	const from = logs.length;
	const r = await Promise.race([sh(cmd, input), new Promise<undefined>((f) => setTimeout(f, 60_000))]);
	try {
		assert.ok(r, "timed out");
		if (typeof want.stdout === "string") assert.equal(r.stdout, want.stdout);
		else if (want.stdout) assert.match(r.stdout, want.stdout);
		if (want.stderr) assert.match(r.stderr, want.stderr);
		assert.equal(r.exitCode, want.code ?? 0);
		if (want.log) assert.match(logs.slice(from).join("\n"), want.log);
		console.log(`ok   ${name}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${name}: ${(e as Error).message}\n  stdout: ${JSON.stringify(r?.stdout)}\n  stderr: ${JSON.stringify(r?.stderr)}\n  log: ${logs.slice(from).join(" | ")}`);
	}
}
/** A program of test/wali/: its last line, and no FAIL. */
const pass = (name: string, args = "", code = 0) => check(`${name}${args && ` ${args}`}`, `cd /root/w && ./${name}.wasm ${args}`, { stdout: new RegExp(`^(?![^]*FAIL)[^]*PASS ${name}\n$`), code }, [`${name}.wasm`]);

try {
	const setup = await sh(`set -e
		install -m 755 /mnt/kw/kwwasi /usr/lib/kw/kwwasi
		d=/proc/sys/fs/binfmt_misc
		[ -e $d/wasi ] || printf '%s\\n' ':wasi:M::\\x00asm\\x01\\x00\\x00\\x00::/usr/lib/kw/kwwasi:P' > $d/register || :
		mkdir -p /root/w && cp /mnt/kw/*.wasm /root/w/ && chmod 755 /root/w/*.wasm
		cat /proc/sys/fs/binfmt_misc/wasi`);
	assert.match(setup.stdout, /interpreter \/usr\/lib\/kw\/kwwasi/, setup.stderr);

	// T1: arguments, the environment, files, pipes, time, ttys.
	await check("argv, env, stderr", "cd /root/w && WALI_T=1 ./hello.wasm a 'b c'", { stdout: "hello from wali\nargc 3\nargv[1] = [a]\nargv[2] = [b c]\nWALI_T=1\nPASS hello\n", stderr: /^to stderr/ }, ["hello.wasm"]);
	await check("exit status", "cd /root/w && ./hello.wasm exit 9", { code: 9 }, ["hello.wasm"]);
	await check("found in PATH, piped", "PATH=/root/w:$PATH hello.wasm | tail -n 1", { stdout: "PASS hello\n" }, ["hello.wasm"]);
	for (const t of ["fileio", "pipepoll", "clock", "tty"]) await pass(t);
	await pass("unkimport", "call");
	// T2: memory. T3: sockets and descriptors that wait.
	for (const t of ["mem", "high", "mmapfile", "socktcp", "sockunix", "epoll", "timerfd"]) await pass(t);
	// Mappings of files and between processes; calls that wait in the kernel, whole sends, sigwait.
	await pass("shared", unwinds ? "" : "nofork");
	if (unwinds) await pass("waits");
	// T4: threads.
	if (messages) await check("threads: refused on this path", "/root/w/threads.wasm", { stdout: /pthread_create.*errno 11 /, code: 1, log: /threads need SharedArrayBuffer/ }, ["threads.wasm"]);
	else {
		for (const t of ["threads", "memrace"]) await pass(t);
		if (unwinds) await pass("thrsig");
	}
	// T5: signals. T6: processes.
	if (!messages) await pass("loops", unwinds ? "" : "nofork");
	await pass("siginfo");
	await pass("process");
	await check("a signal's default action", "/root/w/siginfo.wasm die; echo $?", { stdout: /143\n$/ }, ["siginfo.wasm"]);
	await pass("more", [messages && "nothread", !unwinds && "nofork nojmp"].filter(Boolean).join(" "));
	await check("an unknown call is logged", "/root/w/more.wasm nofork nojmp", { log: /SYS_io_uring_setup is not implemented/ }, ["more.wasm"]);
	if (unwinds) {
		for (const t of ["signals", "setjmp", "fork"]) await pass(t);
		await pass("child", messages ? "nothread" : "");
		if (!messages) {
			// Its child goes on for 3 s.
			for (const how of ["fifo", "wait"]) await check(`a thread ends the program: ${how}`, `s=$(date +%s%N); /root/w/child.wasm end ${how}; r=$?; [ $(($(date +%s%N) - s)) -lt 2000000000 ] && exit $r`, { stdout: "", code: 5 }, ["child.wasm"]);
			// Each child has a copy of 8 MiB, which is used again: 400 of them would be more than 3 GiB.
			const rss = process.memoryUsage.rss();
			await pass("child", "many 400");
			const grew = Math.round((process.memoryUsage.rss() - rss) / (1 << 20));
			if (grew < 1024) console.log("ok   forked programs' memory is used again");
			else (failed++, console.log(`FAIL forked programs' memory is used again: ${grew} MiB more`));
		}
		await check("fork and execve", "cd /root/w && ./forkexec.wasm self ./forkexec.wasm", { stdout: /^(?![^]*FAIL)[^]*itself ok\nPASS forkexec\n$/ }, ["forkexec.wasm"]);
	}

	// Real programs. bash.wasm traps (an indirect call of another type) at the end of -c and of $(...), in WALI's own engine too.
	await check("lua", "cd /root/w && ./lua.wasm -", { stdout: "Lua 5.4\t42\n" }, ["lua.wasm"], "print(_VERSION, #('x'):rep(42))");
	if (unwinds) {
		await check("bash: pipes, jobs, status", "/root/w/bash.wasm /dev/stdin", { stdout: "jello\n3\n7 0\nbg\n" }, ["bash.wasm"],
			"echo hello | tr h j\nfor i in 1 2 3; do echo $i; done | wc -l\n(exit 7); a=$?; /bin/true; echo $a $?\n{ sleep 0.05; echo bg; } & wait\n");
	}
	await check("sqlite3", "cp /mnt/kw/chinook.db /tmp/c.db && cd /root/w && ./sqlite3.wasm /tmp/c.db 'create table t(a); insert into t values (42);' && ./sqlite3.wasm /tmp/c.db 'select a, (select count(*) from albums) from t;'",
		{ stdout: "42|347\n" }, ["sqlite3.wasm", "chinook.db"]);
	await check("sqlite3: a connection that stays open sees another process's commits (WAL)", `cd /root/w; d=/tmp/w.db; ./sqlite3.wasm $d 'pragma journal_mode=wal; create table t(a);' > /dev/null
		(for i in 1 2 3; do echo 'select count(*) from t;'; sleep 0.6; done; echo .quit) | ./sqlite3.wasm $d &
		(sleep 0.3; for i in 1 2; do echo "insert into t values($i);"; sleep 0.6; done; echo .quit) | ./sqlite3.wasm $d; wait`, { stdout: "0\n1\n2\n" }, ["sqlite3.wasm"]);
	await check("vim", "echo abc > /tmp/v && /root/w/vim.wasm -u NONE -es -c s/b/X/ -c wq /tmp/v && cat /tmp/v", { stdout: "aXc\n" }, ["vim.wasm"]);
	if (!messages) {
		await check("memcached (threads, epoll)", "/root/w/memcached.wasm -u root -p 11222 > /dev/null & sleep 1; printf 'set a 0 0 3\\r\\nxyz\\r\\nget a\\r\\nquit\\r\\n' | nc 127.0.0.1 11222; kill $!; wait",
			{ stdout: "STORED\r\nVALUE a 0 3\r\nxyz\r\nEND\r\n" }, ["memcached.wasm"]);
	}
	const t = performance.now();
	while (wasi.stats.running || wasi.stats.threads || wasi.stats.workers !== wasi.stats.idle) {
		assert.ok(performance.now() - t < 5000, `programs left: ${JSON.stringify(wasi.stats)}`);
		await new Promise((r) => setTimeout(r, 5));
	}
	console.log("ok   no program or worker left");
} finally {
	await vm.stop();
	rmSync(dir, { recursive: true, force: true });
}
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
