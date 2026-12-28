// SPDX-License-Identifier: MIT
// A spare worker of a machine (spare.ts). Its first message brings a port to
// the kernel's worker. By that comes first the URL of a script, a module,
// and then what the script takes for its worker's own messages; what it
// posts goes there too. `null` ends the worker.

const scope = globalThis as unknown as {
	onmessage: ((e: MessageEvent<MessagePort>) => void) | null;
	postMessage: MessagePort["postMessage"];
	dispatchEvent(e: Event): boolean;
	close(): void;
};
scope.onmessage = ({ data: port }) => {
	scope.onmessage = null;
	scope.postMessage = port.postMessage.bind(port) as MessagePort["postMessage"];
	let script: Promise<unknown> | undefined;
	port.onmessage = ({ data }) => {
		if (data === null) scope.close();
		// (Thrown outside of the promise: the page hears of errors, but not of rejections.)
		else if (!script) script = import(/* @vite-ignore */ data as string).catch((e: unknown) => setTimeout(() => { throw e; }));
		else void script.then(() => scope.dispatchEvent(new MessageEvent("message", { data })));
	};
};
