// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// What download.ts (whole files) and picked.ts (parts of archives) share:
// the browser cache they keep what they fetched in, and the hash that says
// what a copy there is worth.

export const CACHE_NAME = "kw-files-v1";

const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** SHA-256 as hex, or null where crypto.subtle is missing (no secure context). */
export async function sha256(bytes: Uint8Array): Promise<string | null> {
	if (typeof crypto === "undefined" || !crypto.subtle) return null;
	return hex(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
}
