// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Screenshots: xwd's dump of a depth 24 screen (32 bits a pixel, or packed
// to 24 as Debian 13's xwd does) to RGBA, and RGBA to PNG.
import { crc32, deflateSync } from "node:zlib";

export function decodeXwd(b) {
	const u = (i) => b.readUInt32BE(i * 4);
	const width = u(4), height = u(5), byteOrder = u(7), step = u(11) / 8, stride = u(12);
	if (step !== 3 && step !== 4) throw new Error(`xwd: ${step * 8} bits a pixel`);
	const start = b.length - stride * height; // the pixels come last
	const data = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++)
		for (let x = 0; x < width; x++) {
			const s = start + y * stride + x * step, d = (y * width + x) * 4;
			const v = byteOrder ? b.readUIntBE(s, step) : b.readUIntLE(s, step);
			data[d] = v >> 16, data[d + 1] = v >> 8, data[d + 2] = v, data[d + 3] = 255;
		}
	return { width, height, data };
}

export function encodePng({ width, height, data }) {
	const raw = Buffer.alloc((width * 4 + 1) * height);
	for (let y = 0; y < height; y++) raw.set(data.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
	const chunk = (type, body) => {
		const c = Buffer.alloc(body.length + 12);
		c.writeUInt32BE(body.length, 0);
		c.write(type, 4, "latin1");
		c.set(body, 8);
		c.writeUInt32BE(crc32(c.subarray(4, body.length + 8)), body.length + 8);
		return c;
	};
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0), ihdr.writeUInt32BE(height, 4), ihdr.set([8, 6, 0, 0, 0], 8);
	return Buffer.concat([Buffer.from("\x89PNG\r\n\x1a\n", "latin1"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
