// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Browser side of test/vk/host/check.mjs: a fake kwvk client that encodes
// protocol messages directly and drives VkRenderer (js/core/vk-host.ts) on
// the page's WebGPU device, with a fake translator (hand-written WGSL) and,
// when the server provides it, the real one (vk-shader.ts) on SPIR-V.

import { VK_SUBGROUP_SIZE, VkRenderer, frame, vkDeviceDescriptor } from "/js/core/vk-host.ts";

const logs = [];
const log = (line) => {
	logs.push(line);
	fetch("/log", { method: "POST", body: line });
};

// --- fake translator: the "SPIR-V" is the text FAKE:<name> -----------------

const FAKE = {
	"tri.vert": (o) => ({
		wgsl: `struct U { scale: vec4f }
@group(0) @binding(0) var<uniform> u: U;
@vertex fn main(@location(0) pos: vec2f) -> @builtin(position) vec4f {
	var p = vec4f(pos * u.scale.xy, 0.0, 1.0);
	${o.flipY ? "p.y = -p.y;" : ""}
	return p;
}`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "uniform" }],
	}),
	"tri.frag": (o) => ({
		wgsl: `struct P { color: vec4f }
@group(${o.pushGroup}) @binding(0) var<uniform> pc: P;
@fragment fn main() -> @location(0) vec4f { return pc.color; }`,
		bindings: [],
		pushConstantSize: 16,
	}),
	"quad.vert": (o) => ({
		wgsl: `struct VO { @builtin(position) p: vec4f, @location(0) uv: vec2f }
@vertex fn main(@location(0) pos: vec3f, @location(1) uv: vec2f) -> VO {
	var o: VO;
	o.p = vec4f(pos.x, ${o.flipY ? "-" : ""}pos.y, pos.z, 1.0);
	o.uv = uv;
	return o;
}`,
		bindings: [],
	}),
	"quad.frag": () => ({
		wgsl: `@group(0) @binding(2) var t: texture_2d<f32>;
@group(0) @binding(3) var s: sampler;
@fragment fn main(@location(0) uv: vec2f) -> @location(0) vec4f { return textureSample(t, s, uv); }`,
		bindings: [
			{ set: 0, binding: 1, group: 0, wgslBinding: 2, kind: "texture", sampleType: "float", viewDimension: "2d" },
			{ set: 0, binding: 1, group: 0, wgslBinding: 3, kind: "sampler" },
		],
	}),
	"wide.comp": () => ({
		wgsl: `struct P { n: u32 }
struct B { v: array<f32> }
@group(1) @binding(0) var<uniform> p: P;
@group(0) @binding(0) var<storage, read_write> b: B;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) { if (id.x < p.n) { b.v[id.x] *= 2.0; } }`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "storage" }],
		pushConstantSize: 4,
		dispatchScale: [2, 1, 1],
	}),
	"barrier.comp": () => ({
		wgsl: `struct B { v: array<u32> }
@group(0) @binding(0) var<storage, read_write> b: B;
var<workgroup> s: array<u32, 64>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_id) id: vec3u) {
	s[id.x] = b.v[id.x];
	if (b.v[id.x] > 5u) { workgroupBarrier(); }
	b.v[id.x] = s[63u - id.x];
}`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "storage" }],
	}),
	"shared512.comp": () => {
		throw new Error("workgroup size 512x1x1 exceeds the device's limits (maxComputeWorkgroupSize 256x256x64, maxComputeInvocationsPerWorkgroup 256) and the shader uses var<workgroup>");
	},
	"arr1d.comp": () => {
		throw new Error("WGSL: texture_storage_1d_array is not a WGSL type");
	},
	// test/vk/host hostCases: a 256-byte uniform block (GZDoom binds 252 bytes of one)
	"u256.comp": () => ({
		wgsl: `struct U { v: array<vec4u, 16> }
@group(0) @binding(0) var<uniform> u: U;
@group(0) @binding(2) var<storage, read_write> o: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) i: u32) { o[i] = u.v[i / 4u][i % 4u]; }`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "uniform" }, { set: 0, binding: 1, group: 0, wgslBinding: 2, kind: "storage" }],
	}),
	// a texture and a sampler the app may leave unwritten, read into a buffer
	"tex.comp": () => ({
		wgsl: `@group(0) @binding(0) var t: texture_2d<f32>;
@group(0) @binding(2) var s: sampler;
@group(0) @binding(4) var<storage, read_write> o: array<f32>;
@compute @workgroup_size(1) fn main() { let c = textureSampleLevel(t, s, vec2f(0.5), 0.0); o[0] = c.r; o[1] = c.g; o[2] = c.b; o[3] = c.a; o[4] = 7.0; }`,
		bindings: [
			{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "texture", sampleType: "float", viewDimension: "2d" },
			{ set: 0, binding: 1, group: 0, wgslBinding: 2, kind: "sampler" },
			{ set: 0, binding: 2, group: 0, wgslBinding: 4, kind: "storage" },
		],
	}),
	// o[i] = a[i] for 64 words, a read-only
	"copyro.comp": () => ({
		wgsl: `@group(0) @binding(0) var<storage, read> a: array<u32>;
@group(0) @binding(2) var<storage, read_write> o: array<u32>;
@compute @workgroup_size(64) fn main(@builtin(local_invocation_index) i: u32) { o[i] = a[i]; }`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "read-only-storage" }, { set: 0, binding: 1, group: 0, wgslBinding: 2, kind: "storage" }],
	}),
	// position from the vertex buffer, no bindings
	"pos.vert": (o) => ({
		wgsl: `@vertex fn main(@location(0) pos: vec2f) -> @builtin(position) vec4f { return vec4f(pos.x, ${o.flipY ? "-" : ""}pos.y, 0.0, 1.0); }`,
		bindings: [],
	}),
	"red.frag": () => ({ wgsl: `@fragment fn main() -> @location(0) vec4f { return vec4f(1.0, 0.0, 0.0, 1.0); }`, bindings: [] }),
	// a fragment stage reading a storage buffer
	"sbo.frag": () => ({
		wgsl: `@group(0) @binding(0) var<storage, read> a: array<vec4f>;
@fragment fn main() -> @location(0) vec4f { return a[0]; }`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "read-only-storage" }],
	}),
	"double.comp": (o) => ({
		wgsl: `const MUL = ${o.spec?.[0] ?? 1}u;
struct B { v: array<u32> }
@group(0) @binding(0) var<storage, read_write> b: B;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) { b.v[id.x] *= MUL; }`,
		bindings: [{ set: 0, binding: 0, group: 0, wgslBinding: 0, kind: "storage" }],
	}),
};

const fakeTranslator = {
	translate(spirv, opts) {
		const text = new TextDecoder().decode(spirv);
		const f = FAKE[text.replace(/^FAKE:/, "")];
		if (!f) throw new Error(`fake translator: unknown shader ${text.slice(0, 20)}`);
		return { entryPoint: "main", ...f(opts) };
	},
};

// --- client ------------------------------------------------------------------

class Client {
	constructor(renderer) {
		this.pending = new Map();
		this.nextR = 1;
		this.buf = new Uint8Array(0);
		this.closedByHost = 0;
		// the host ended the stream: what is pending fails, as the ICD's waits do on a dead link
		this.conn = renderer.connect((bytes) => this.onBytes(bytes), () => {
			this.closedByHost++;
			for (const p of this.pending.values()) p.reject(new Error(`link closed${this.lost ? ` (lost: ${this.lost})` : ""}`));
			this.pending.clear();
		});
		this.chunky = true;
	}
	onBytes(bytes) {
		const n = new Uint8Array(this.buf.length + bytes.length);
		n.set(this.buf);
		n.set(bytes, this.buf.length);
		this.buf = n;
		while (this.buf.length >= 8) {
			const dv = new DataView(this.buf.buffer, this.buf.byteOffset);
			const total = dv.getUint32(0, true);
			const jlen = dv.getUint32(4, true);
			if (this.buf.length < 8 + total) break;
			const json = JSON.parse(new TextDecoder().decode(this.buf.subarray(8, 8 + jlen)));
			const bin = this.buf.slice(8 + ((jlen + 3) & ~3), 8 + total);
			this.buf = this.buf.slice(8 + total);
			if (json.lost) this.lost = json.lost;
			const p = this.pending.get(json.r);
			if (p) {
				this.pending.delete(json.r);
				if (json.err) p.reject(Object.assign(new Error(json.err), { result: json.result }));
				else p.resolve({ json, bin });
			}
		}
	}
	feed(bytes) {
		// arbitrary chunking: split frames into odd pieces
		if (!this.chunky) return this.conn.feed(bytes);
		for (let i = 0; i < bytes.length; ) {
			const n = 1 + ((i * 7 + bytes.length) % 13) * 37;
			this.conn.feed(bytes.subarray(i, i + n));
			i += n;
		}
	}
	post(msg, bin) {
		this.feed(frame(msg, bin));
	}
	req(msg, bin) {
		if (this.closedByHost) return Promise.reject(new Error(`link closed${this.lost ? ` (lost: ${this.lost})` : ""}`));
		const r = this.nextR++;
		return new Promise((resolve, reject) => {
			this.pending.set(r, { resolve, reject });
			this.feed(frame({ ...msg, r }, bin));
		});
	}
}

const results = [];
function check(name, ok, detail = "") {
	results.push({ name, ok: !!ok, detail });
	log(`${ok ? "ok" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
}

const u8 = (a) => new Uint8Array(a.buffer ? a.buffer : a);

async function suite(device, adapter, translator, label, shaderBytes) {
	const renderer = new VkRenderer({ device, adapter, shaders: translator, log: (l) => log(`[${label}] ${l}`) });
	const cl = new Client(renderer);
	let id = 1;
	const nid = () => id++;

	// (a) hello
	const hello = await cl.req({ op: "hello", version: 1 });
	const h = hello.json;
	check(`${label} hello`, h.version === 1 && h.limits.maxBindGroups >= 4 && (h.formats["37"] & 5) === 5 && (h.formats["44"] & 4) && (h.formats["126"] & 16) && (h.formats["106"] & 64), `adapter ${JSON.stringify(h.adapter)} formats ${Object.keys(h.formats).length}`);

	// (b) buffer round trip
	const buf = nid();
	cl.post({ op: "vkCreateBuffer", id: buf, size: 64, usage: 0x20 | 0x3 });
	const data = new Uint8Array(64).map((_, i) => i * 3 + 1);
	cl.post({ op: "writeBuffer", buffer: buf, offset: 0 }, data);
	const rb = await cl.req({ op: "readBuffer", buffer: buf, offset: 5, size: 21 });
	check(`${label} buffer round trip`, rb.bin.length === 21 && rb.bin.every((v, i) => v === data[i + 5]));

	// (c) triangle
	const W = 64, H = 64;
	const img = nid(), view = nid(), rp = nid(), fb = nid();
	cl.post({ op: "vkCreateImage", id: img, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x10 | 0x1 | 0x4 });
	cl.post({ op: "vkCreateImageView", id: view, image: img, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 } });
	cl.post({
		op: "vkCreateRenderPass", id: rp,
		pAttachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0, stencilLoadOp: 2, stencilStoreOp: 1, initialLayout: 0, finalLayout: 1000001002 }],
		pSubpasses: [{ pipelineBindPoint: 0, pColorAttachments: [{ attachment: 0, layout: 2 }], pDepthStencilAttachment: null }],
	});
	cl.post({ op: "vkCreateFramebuffer", id: fb, renderPass: rp, attachments: [view], width: W, height: H, layers: 1 });
	const vs = nid(), fs = nid(), dsl = nid(), pl = nid(), pipe = nid(), set = nid(), ubo = nid(), vbo = nid();
	cl.post({ op: "vkCreateShaderModule", id: vs }, shaderBytes("tri.vert"));
	cl.post({ op: "vkCreateShaderModule", id: fs }, shaderBytes("tri.frag"));
	cl.post({ op: "vkCreateDescriptorSetLayout", id: dsl, bindings: [{ binding: 0, descriptorType: 8, descriptorCount: 1, stageFlags: 1 }] });
	cl.post({ op: "vkCreatePipelineLayout", id: pl, setLayouts: [dsl], pushConstantRanges: [{ stageFlags: 0x10, offset: 0, size: 16 }] });
	cl.post({
		op: "vkCreateGraphicsPipelines", id: pipe, layout: pl, renderPass: rp, subpass: 0,
		stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
		vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
		inputAssemblyState: { topology: 3, primitiveRestartEnable: 0 },
		viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
		// Vulkan: (-1,-1),(1,-1),(-1,1) is clockwise in framebuffer space; cull back faces
		rasterizationState: { polygonMode: 0, cullMode: 2, frontFace: 1, lineWidth: 1 },
		multisampleState: { rasterizationSamples: 1 },
		colorBlendState: { attachments: [{ blendEnable: 0, colorWriteMask: 15 }] },
		dynamicState: { dynamicStates: [0, 1] },
	});
	cl.post({ op: "vkCreateBuffer", id: ubo, size: 512, usage: 0x10 });
	const ub = new Float32Array(128);
	ub.set([1, 1, 0, 0], 64); // scale at offset 256; offset 0 holds zeros (a degenerate triangle)
	cl.post({ op: "writeBuffer", buffer: ubo, offset: 0 }, u8(ub));
	cl.post({ op: "vkCreateBuffer", id: vbo, size: 24, usage: 0x80 });
	cl.post({ op: "writeBuffer", buffer: vbo, offset: 0 }, u8(new Float32Array([-1, -1, 1, -1, -1, 1])));
	cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: set, layout: dsl }] });
	cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: set, dstBinding: 0, dstArrayElement: 0, descriptorType: 8, bufferInfo: [{ buffer: ubo, offset: 0, range: 16 }] }], descriptorCopies: [] });
	const out = nid();
	cl.post({ op: "vkCreateBuffer", id: out, size: W * H * 4, usage: 0x2 });
	const out2 = nid();
	cl.post({ op: "vkCreateBuffer", id: out2, size: 30 * 20 * 4, usage: 0x2 });
	// a second, smaller image for a scaled blit
	const small = nid();
	cl.post({ op: "vkCreateImage", id: small, imageType: 1, format: 37, extent: { width: 32, height: 32, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x3 | 0x4 | 0x10 });
	const outSmall = nid();
	cl.post({ op: "vkCreateBuffer", id: outSmall, size: 32 * 32 * 4, usage: 0x2 });
	const red = u8(new Float32Array([1, 0, 0, 1]));
	const sub = await cl.req({
		op: "vkQueueSubmit",
		cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: H } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }], contents: 0 },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: pipe },
			{ c: "vkCmdSetViewport", firstViewport: 0, viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }] },
			{ c: "vkCmdSetScissor", firstScissor: 0, scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdPipelineBarrier" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: img, srcImageLayout: 6, dstBuffer: out, regions: [{ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: H, depth: 1 } }] },
			// unaligned rows (120 bytes): the per-row path
			{ c: "vkCmdCopyImageToBuffer", srcImage: img, srcImageLayout: 6, dstBuffer: out2, regions: [{ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 20, y: 30, z: 0 }, imageExtent: { width: 30, height: 20, depth: 1 } }] },
			{ c: "vkCmdBlitImage", srcImage: img, srcImageLayout: 6, dstImage: small, dstImageLayout: 7, regions: [{ srcSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, srcOffsets: [{ x: 0, y: 0, z: 0 }, { x: W, y: H, z: 1 }], dstSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, dstOffsets: [{ x: 0, y: 0, z: 0 }, { x: 32, y: 32, z: 1 }] }], filter: 1 },
			{ c: "vkCmdCopyImageToBuffer", srcImage: small, srcImageLayout: 6, dstBuffer: outSmall, regions: [{ bufferOffset: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 32, height: 32, depth: 1 } }] },
		],
	});
	check(`${label} submit reply`, sub.json.r > 0);
	const px = (await cl.req({ op: "readBuffer", buffer: out, offset: 0, size: W * H * 4 })).bin;
	const at = (b, w, x, y) => [...b.subarray((y * w + x) * 4, (y * w + x) * 4 + 4)].join(",");
	check(`${label} triangle top-left red`, at(px, W, 2, 2) === "255,0,0,255", at(px, W, 2, 2));
	check(`${label} triangle bottom-right clear blue`, at(px, W, 60, 60) === "0,0,255,255", at(px, W, 60, 60));
	check(`${label} triangle top-right red, centre-right blue (orientation, culling)`, at(px, W, 50, 2) === "255,0,0,255" && at(px, W, 40, 40) === "0,0,255,255", `${at(px, W, 50, 2)} / ${at(px, W, 40, 40)}`);
	const px2 = (await cl.req({ op: "readBuffer", buffer: out2, offset: 0, size: 30 * 20 * 4 })).bin;
	let rowsOk = true;
	for (let y = 0; y < 20; y++) for (let x = 0; x < 30; x++) if (at(px2, 30, x, y) !== at(px, W, 20 + x, 30 + y)) rowsOk = false;
	check(`${label} unaligned copyImageToBuffer`, rowsOk);
	const ps = (await cl.req({ op: "readBuffer", buffer: outSmall, offset: 0, size: 32 * 32 * 4 })).bin;
	check(`${label} scaled blit`, at(ps, 32, 1, 1) === "255,0,0,255" && at(ps, 32, 30, 30) === "0,0,255,255", `${at(ps, 32, 1, 1)} / ${at(ps, 32, 30, 30)}`);

	// present readback
	const pr = await cl.req({ op: "present", image: img, readback: 1 });
	check(`${label} present`, pr.json.width === W && pr.json.height === H && pr.json.stride === W * 4 && pr.bin.length === W * H * 4 && at(pr.bin, W, 2, 2) === "255,0,0,255" && at(pr.bin, W, 60, 60) === "0,0,255,255" && cl.conn.lastPresented?.image === img);

	// (d) compute: double a storage buffer (MUL is a specialization constant)
	const cs = nid(), cdsl = nid(), cpl = nid(), cpipe = nid(), cset = nid(), sbo = nid();
	cl.post({ op: "vkCreateShaderModule", id: cs }, shaderBytes("double.comp"));
	cl.post({ op: "vkCreateDescriptorSetLayout", id: cdsl, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
	cl.post({ op: "vkCreatePipelineLayout", id: cpl, setLayouts: [cdsl], pushConstantRanges: [] });
	cl.post({ op: "vkCreateComputePipelines", id: cpipe, layout: cpl, stage: { stage: 0x20, module: cs, pName: "main", pSpecializationInfo: { mapEntries: [{ constantID: 0, offset: 0, size: 4 }], data: [2, 0, 0, 0] } } });
	cl.post({ op: "vkCreateBuffer", id: sbo, size: 256, usage: 0x20 });
	const vals = new Uint32Array(64).map((_, i) => i + 1);
	cl.post({ op: "writeBuffer", buffer: sbo, offset: 0 }, u8(vals));
	cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: cset, layout: cdsl }] });
	cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: cset, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: sbo, offset: 0, range: -1 }] }] });
	cl.post({ op: "vkQueueSubmit", cmds: [
		{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: cpipe },
		{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: cpl, firstSet: 0, descriptorSets: [cset], dynamicOffsets: [] },
		{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
	] });
	await cl.req({ op: "sync" });
	const cr = new Uint32Array((await cl.req({ op: "readBuffer", buffer: sbo, offset: 0, size: 256 })).bin.buffer);
	check(`${label} compute doubles`, cr.every((v, i) => v === (i + 1) * 2), `${cr.slice(0, 4).join(",")}`);

	// (d1) consecutive binding updates: a write spilling from binding 0 into 1,
	// then a copy from (0, element 1), which is binding 1's buffer, into the
	// compute set's binding 0: the dispatch doubles that buffer, not the other
	{
		const sdsl = nid(), sset = nid(), dset = nid(), ba = nid(), bb = nid();
		cl.post({ op: "vkCreateDescriptorSetLayout", id: sdsl, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }, { binding: 1, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreateBuffer", id: ba, size: 256, usage: 0x20 });
		cl.post({ op: "vkCreateBuffer", id: bb, size: 256, usage: 0x20 });
		cl.post({ op: "writeBuffer", buffer: ba, offset: 0 }, u8(vals));
		cl.post({ op: "writeBuffer", buffer: bb, offset: 0 }, u8(vals));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: sset, layout: sdsl }, { id: dset, layout: cdsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: sset, dstBinding: 0, descriptorType: 7, descriptorCount: 2, bufferInfo: [{ buffer: ba, offset: 0, range: -1 }, { buffer: bb, offset: 0, range: -1 }] }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [], descriptorCopies: [{ srcSet: sset, srcBinding: 0, srcArrayElement: 1, dstSet: dset, dstBinding: 0, dstArrayElement: 0, descriptorCount: 1 }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: cpipe },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: cpl, firstSet: 0, descriptorSets: [dset], dynamicOffsets: [] },
			{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
		] });
		await cl.req({ op: "sync" });
		const ra = new Uint32Array((await cl.req({ op: "readBuffer", buffer: ba, offset: 0, size: 256 })).bin.buffer);
		const rb = new Uint32Array((await cl.req({ op: "readBuffer", buffer: bb, offset: 0, size: 256 })).bin.buffer);
		check(`${label} descriptor copy past a binding's end (consecutive binding updates)`, rb.every((v, i) => v === (i + 1) * 2) && ra.every((v, i) => v === i + 1), `${ra[1]} ${rb[1]}`);
	}

	// (d2) a 512-wide workgroup (ggml's) on a device allowing 256: shrunk by
	// the translator, the dispatch scaled by the host; 1000 floats doubled
	{
		const ws = nid(), wdsl = nid(), wpl = nid(), wpipe = nid(), wset = nid(), wbo = nid();
		cl.post({ op: "vkCreateShaderModule", id: ws }, shaderBytes("wide.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: wdsl, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: wpl, setLayouts: [wdsl], pushConstantRanges: [{ stageFlags: 0x20, offset: 0, size: 4 }] });
		cl.post({ op: "vkCreateComputePipelines", id: wpipe, layout: wpl, stage: { stage: 0x20, module: ws, pName: "main" } });
		cl.post({ op: "vkCreateBuffer", id: wbo, size: 4096, usage: 0x20 });
		const wv = new Float32Array(1024).map((_, i) => i + 0.5);
		cl.post({ op: "writeBuffer", buffer: wbo, offset: 0 }, u8(wv));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: wset, layout: wdsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: wset, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: wbo, offset: 0, range: -1 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: wpipe },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: wpl, firstSet: 0, descriptorSets: [wset], dynamicOffsets: [] },
			{ c: "vkCmdPushConstants", layout: wpl, stageFlags: 0x20, offset: 0, size: 4, values: [232, 3, 0, 0] },
			{ c: "vkCmdDispatch", groupCountX: 2, groupCountY: 1, groupCountZ: 1 },
		] });
		await cl.req({ op: "sync" });
		const wr = new Float32Array((await cl.req({ op: "readBuffer", buffer: wbo, offset: 0, size: 4096 })).bin.buffer);
		check(`${label} 512-wide workgroup doubles 1000 floats`, wr.every((v, i) => v === (i < 1000 ? (i + 0.5) * 2 : i + 0.5)), `${wr[0]},${wr[600]},${wr[999]},${wr[1000]}`);
	}

	// (e) depth test, indexed draws, a sampled texture uploaded with
	// copyBufferToImage, clearAttachments, sRGB BGRA present
	{
		const S = 32;
		const tex = nid(), texView = nid(), smp = nid(), stg = nid();
		cl.post({ op: "vkCreateImage", id: tex, imageType: 1, format: 37, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x2 | 0x4 });
		cl.post({ op: "vkCreateImageView", id: texView, image: tex, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 } });
		cl.post({ op: "vkCreateSampler", id: smp, magFilter: 0, minFilter: 0, mipmapMode: 0, addressModeU: 2, addressModeV: 2, addressModeW: 2, maxLod: 0.25 });
		cl.post({ op: "vkCreateBuffer", id: stg, size: 16, usage: 0x1 });
		cl.post({ op: "writeBuffer", buffer: stg, offset: 0 }, new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]));
		const col = nid(), colView = nid(), dep = nid(), depView = nid(), rp2 = nid(), fb2 = nid();
		cl.post({ op: "vkCreateImage", id: col, imageType: 1, format: 50, extent: { width: S, height: S, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: colView, image: col, viewType: 1, format: 50, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: dep, imageType: 1, format: 124, extent: { width: S, height: S, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 });
		cl.post({ op: "vkCreateImageView", id: depView, image: dep, viewType: 1, format: 124, subresourceRange: { aspectMask: 2, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: rp2,
			attachments: [
				{ format: 50, samples: 1, loadOp: 1, storeOp: 0, stencilLoadOp: 2, stencilStoreOp: 1 },
				{ format: 124, samples: 1, loadOp: 1, storeOp: 1, stencilLoadOp: 2, stencilStoreOp: 1 },
			],
			subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 3 } }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: fb2, renderPass: rp2, attachments: [colView, depView], width: S, height: S, layers: 1 });
		const qv = nid(), qf = nid(), qdsl = nid(), qpl = nid(), qp = nid(), qset = nid(), qvb = nid(), qib = nid();
		cl.post({ op: "vkCreateShaderModule", id: qv }, shaderBytes("quad.vert"));
		cl.post({ op: "vkCreateShaderModule", id: qf }, shaderBytes("quad.frag"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: qdsl, bindings: [{ binding: 1, descriptorType: 1, descriptorCount: 1, stageFlags: 0x10 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: qpl, setLayouts: [qdsl] });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: qp, layout: qpl, renderPass: rp2, subpass: 0,
			stages: [{ stage: 1, module: qv, name: "main" }, { stage: 0x10, module: qf, name: "main" }],
			vertexInputState: {
				vertexBindingDescriptions: [{ binding: 0, stride: 20, inputRate: 0 }],
				vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 106, offset: 0 }, { location: 1, binding: 0, format: 103, offset: 12 }],
			},
			inputAssemblyState: { topology: 3 },
			rasterizationState: { cullMode: 0, frontFace: 0 },
			multisampleState: { rasterizationSamples: 1 },
			depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 1 },
			colorBlendState: { attachments: [{ blendEnable: 0, colorWriteMask: 15 }] },
			dynamicState: { dynamicStates: [0, 1] },
		});
		// near quad (z 0.2) on the left half sampling texel (0,0) red; far quad (z 0.8) everywhere sampling (1,1) white
		const quad = (x0, x1, z, u) => [x0, -1, z, u, u, x1, -1, z, u, u, x1, 1, z, u, u, x0, 1, z, u, u];
		cl.post({ op: "vkCreateBuffer", id: qvb, size: 160, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: qvb, offset: 0 }, u8(new Float32Array([...quad(-1, 0, 0.2, 0.25), ...quad(-1, 1, 0.8, 0.75)])));
		cl.post({ op: "vkCreateBuffer", id: qib, size: 24, usage: 0x40 });
		cl.post({ op: "writeBuffer", buffer: qib, offset: 0 }, u8(new Uint16Array([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7])));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: qset, layout: qdsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: qset, dstBinding: 1, descriptorType: 1, imageInfo: [{ sampler: smp, imageView: texView, imageLayout: 5 }] }] });
		const outq = nid();
		cl.post({ op: "vkCreateBuffer", id: outq, size: 4 * 4, usage: 0x2 });
		const sq = await cl.req({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdCopyBufferToImage", srcBuffer: stg, dstImage: tex, dstImageLayout: 7, regions: [{ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 2, height: 2, depth: 1 } }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: tex, dstBuffer: outq, regions: [{ bufferOffset: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, layerCount: 1 }, imageOffset: { x: 1, y: 1, z: 0 }, imageExtent: { width: 1, height: 1, depth: 1 } }] },
			{ c: "vkCmdBeginRenderPass", renderPass: rp2, framebuffer: fb2, renderArea: { offset: { x: 0, y: 0 }, extent: { width: S, height: S } }, clearValues: [{ color: { float32: [0, 0, 0, 1], uint32: [0, 0, 0, 1065353216] } }, { depthStencil: { depth: 1, stencil: 0 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: qp },
			{ c: "vkCmdSetViewport", viewports: [{ x: 0, y: 0, width: S, height: S, minDepth: 0, maxDepth: 1 }] },
			{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: S, height: S } }] },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: qpl, firstSet: 0, descriptorSets: [qset] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [qvb], offsets: [0] },
			{ c: "vkCmdBindIndexBuffer", buffer: qib, offset: 0, indexType: 0 },
			{ c: "vkCmdDrawIndexed", indexCount: 6, instanceCount: 1, firstIndex: 0, vertexOffset: 0, firstInstance: 0 },
			{ c: "vkCmdDrawIndexed", indexCount: 6, instanceCount: 1, firstIndex: 6, vertexOffset: 0, firstInstance: 0 },
			{ c: "vkCmdClearAttachments", attachments: [{ aspectMask: 1, colorAttachment: 0, clearValue: { color: { float32: [0, 1, 0, 1] } } }], rects: [{ rect: { offset: { x: 28, y: 0 }, extent: { width: 4, height: 4 } }, baseArrayLayer: 0, layerCount: 1 }] },
			{ c: "vkCmdEndRenderPass" },
		] });
		check(`${label} depth scene submit`, sq.json.r > 0);
		const tq = (await cl.req({ op: "readBuffer", buffer: outq, offset: 0, size: 4 })).bin;
		check(`${label} copyBufferToImage (unaligned rows)`, [...tq].join(",") === "255,255,255,255", [...tq].join(","));
		const pq = await cl.req({ op: "present", image: col, readback: 1 });
		const b = pq.bin;
		check(`${label} depth test + texture (near red wins on the left, BGRA)`, at(b, S, 4, 16) === "0,0,255,255", at(b, S, 4, 16));
		check(`${label} far quad white on the right`, at(b, S, 24, 16) === "255,255,255,255", at(b, S, 24, 16));
		check(`${label} clearAttachments rect green`, at(b, S, 30, 1) === "0,255,0,255" && at(b, S, 26, 1) === "255,255,255,255", `${at(b, S, 30, 1)} / ${at(b, S, 26, 1)}`);
		// a depth texture sampled through a plain sampler2D: the layout is
		// refined to unfilterable-float / non-filtering at draw time
		const dt = nid(), dtView = nid(), qset2 = nid();
		cl.post({ op: "vkCreateImage", id: dt, imageType: 1, format: 126, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x4 | 0x2 });
		cl.post({ op: "vkCreateImageView", id: dtView, image: dt, viewType: 1, format: 126, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: qset2, layout: qdsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: qset2, dstBinding: 1, descriptorType: 1, imageInfo: [{ sampler: smp, imageView: dtView, imageLayout: 5 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearDepthStencilImage", image: dt, imageLayout: 7, depthStencil: { depth: 0.5, stencil: 0 }, ranges: [{ aspectMask: 2, levelCount: 1, layerCount: 1 }] },
			{ c: "vkCmdBeginRenderPass", renderPass: rp2, framebuffer: fb2, clearValues: [{ color: { float32: [0, 0, 0, 1] } }, { depthStencil: { depth: 1, stencil: 0 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: qp },
			{ c: "vkCmdSetViewport", viewports: [{ x: 0, y: 0, width: S, height: S, minDepth: 0, maxDepth: 1 }] },
			{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: S, height: S } }] },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: qpl, firstSet: 0, descriptorSets: [qset2] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [qvb], offsets: [0] },
			{ c: "vkCmdBindIndexBuffer", buffer: qib, offset: 0, indexType: 0 },
			{ c: "vkCmdDrawIndexed", indexCount: 12, instanceCount: 1, firstIndex: 0, vertexOffset: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		] });
		const pd = await cl.req({ op: "present", image: col, readback: 1 });
		const dr = pd.bin[(16 * S + 8) * 4 + 2];
		check(`${label} depth texture sampled as float (refined layout)`, dr >= 180 && dr <= 195, `R=${dr} (sRGB of 0.5 is 188)`);
		// the depth aspect of D32_SFLOAT_S8_UINT (WebGPU wants a depth-only view in depth32float)
		if (device.features.has("depth32float-stencil8")) {
			const ds = nid(), dsView = nid(), qset3 = nid();
			cl.post({ op: "vkCreateImage", id: ds, imageType: 1, format: 130, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x4 | 0x2 });
			cl.post({ op: "vkCreateImageView", id: dsView, image: ds, viewType: 1, format: 130, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
			cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: qset3, layout: qdsl }] });
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: qset3, dstBinding: 1, descriptorType: 1, imageInfo: [{ sampler: smp, imageView: dsView, imageLayout: 5 }] }] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdClearDepthStencilImage", image: ds, imageLayout: 7, depthStencil: { depth: 0.5, stencil: 0 }, ranges: [{ aspectMask: 6, levelCount: 1, layerCount: 1 }] },
				{ c: "vkCmdBeginRenderPass", renderPass: rp2, framebuffer: fb2, clearValues: [{ color: { float32: [0, 0, 0, 1] } }, { depthStencil: { depth: 1, stencil: 0 } }] },
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: qp },
				{ c: "vkCmdSetViewport", viewports: [{ x: 0, y: 0, width: S, height: S, minDepth: 0, maxDepth: 1 }] },
				{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: S, height: S } }] },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: qpl, firstSet: 0, descriptorSets: [qset3] },
				{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [qvb], offsets: [0] },
				{ c: "vkCmdBindIndexBuffer", buffer: qib, offset: 0, indexType: 0 },
				{ c: "vkCmdDrawIndexed", indexCount: 12, instanceCount: 1, firstIndex: 0, vertexOffset: 0, firstInstance: 0 },
				{ c: "vkCmdEndRenderPass" },
			] });
			const pds = await cl.req({ op: "present", image: col, readback: 1 });
			const dsr = pds.bin[(16 * S + 8) * 4 + 2];
			check(`${label} depth aspect of a depth32float-stencil8 texture sampled`, dsr >= 180 && dsr <= 195, `R=${dsr} (sRGB of 0.5 is 188)`);
		}
		// component swizzles: an R8 texture viewed as (ONE, ONE, ONE, R), GTK's alpha-only glyph case
		{
			const r8 = nid(), r8v = nid(), sset = nid();
			cl.post({ op: "vkCreateImage", id: r8, imageType: 1, format: 9, extent: { width: 1, height: 1, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x2 | 0x4 });
			cl.post({ op: "vkCreateImageView", id: r8v, image: r8, viewType: 1, format: 9, components: { r: 2, g: 2, b: 2, a: 3 }, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
			cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: sset, layout: qdsl }] });
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: sset, dstBinding: 1, descriptorType: 1, imageInfo: [{ sampler: smp, imageView: r8v, imageLayout: 5 }] }] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdClearColorImage", image: r8, color: { float32: [0.5, 0, 0, 0] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] },
				{ c: "vkCmdBeginRenderPass", renderPass: rp2, framebuffer: fb2, clearValues: [{ color: { float32: [0, 0, 0, 1] } }, { depthStencil: { depth: 1, stencil: 0 } }] },
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: qp },
				{ c: "vkCmdSetViewport", viewports: [{ x: 0, y: 0, width: S, height: S, minDepth: 0, maxDepth: 1 }] },
				{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: S, height: S } }] },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: qpl, firstSet: 0, descriptorSets: [sset] },
				{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [qvb], offsets: [0] },
				{ c: "vkCmdBindIndexBuffer", buffer: qib, offset: 0, indexType: 0 },
				{ c: "vkCmdDrawIndexed", indexCount: 12, instanceCount: 1, firstIndex: 0, vertexOffset: 0, firstInstance: 0 },
				{ c: "vkCmdEndRenderPass" },
			] });
			const pz = (await cl.req({ op: "present", image: col, readback: 1 })).bin;
			const z = [...pz.subarray((16 * S + 8) * 4, (16 * S + 8) * 4 + 4)];
			check(`${label} component swizzle (1,1,1,R) on R8`, z[0] === 255 && z[1] === 255 && z[2] === 255 && Math.abs(z[3] - 128) <= 1, z.join(","));
		}

		if (label === "spirv") {
			// a descriptor array of two combined image samplers (flattened by the translator, numbered by the host)
			const ta = nid(), tb = nid(), va = nid(), vb2 = nid(), adsl = nid(), apl = nid(), af = nid(), ap = nid(), aset = nid();
			for (const [img2, v2] of [[ta, va], [tb, vb2]]) {
				cl.post({ op: "vkCreateImage", id: img2, imageType: 1, format: 37, extent: { width: 1, height: 1, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x2 | 0x4 });
				cl.post({ op: "vkCreateImageView", id: v2, image: img2, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
			}
			cl.post({ op: "vkCreateShaderModule", id: af }, shaderBytes("arr.frag"));
			cl.post({ op: "vkCreateDescriptorSetLayout", id: adsl, bindings: [{ binding: 1, descriptorType: 1, descriptorCount: 2, stageFlags: 0x10 }] });
			cl.post({ op: "vkCreatePipelineLayout", id: apl, setLayouts: [adsl] });
			cl.post({
				op: "vkCreateGraphicsPipelines", id: ap, layout: apl, renderPass: 0, rendering: { colorAttachmentFormats: [37] },
				stages: [{ stage: 1, module: qv, name: "main" }, { stage: 0x10, module: af, name: "main" }],
				vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 20, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 106, offset: 0 }, { location: 1, binding: 0, format: 103, offset: 12 }] },
				inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
				colorBlendState: { attachments: [{ colorWriteMask: 15 }] }, dynamicState: { dynamicStates: [0, 1] },
			});
			cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: aset, layout: adsl }] });
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: aset, dstBinding: 1, dstArrayElement: 0, descriptorCount: 2, descriptorType: 1, imageInfo: [{ sampler: smp, imageView: va }, { sampler: smp, imageView: vb2 }] }] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdClearColorImage", image: ta, color: { float32: [1, 0, 0, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] },
				{ c: "vkCmdClearColorImage", image: tb, color: { float32: [0, 0, 1, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] },
				{ c: "vkCmdBeginRendering", renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: H } }, layerCount: 1, colorAttachments: [{ imageView: view, loadOp: 1, storeOp: 0, clearValue: { color: { float32: [0, 0, 0, 1] } } }] },
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: ap },
				{ c: "vkCmdSetViewport", viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }] },
				{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: apl, firstSet: 0, descriptorSets: [aset] },
				{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [qvb], offsets: [0] },
				{ c: "vkCmdBindIndexBuffer", buffer: qib, offset: 0, indexType: 0 },
				{ c: "vkCmdDrawIndexed", indexCount: 6, instanceCount: 1, firstIndex: 0, vertexOffset: 0, firstInstance: 0 },
				{ c: "vkCmdEndRendering" },
			] });
			const pa = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
			const [ar, ag, ab] = pa.subarray((32 * W + 10) * 4, (32 * W + 10) * 4 + 3);
			check(`${label} descriptor array (texs[0] / 2 + texs[1] / 2)`, Math.abs(ar - 128) <= 2 && ag === 0 && Math.abs(ab - 128) <= 2, `${ar},${ag},${ab}`);
		}
		// clearColorImage
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: small, imageLayout: 7, color: { float32: [0, 1, 0, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] }] });
		const pc = await cl.req({ op: "present", image: small, readback: 1 });
		check(`${label} clearColorImage`, at(pc.bin, 32, 5, 5) === "0,255,0,255", at(pc.bin, 32, 5, 5));
	}

	// (f) MSAA: 4x colour resolved in the render pass
	{
		const msImg = nid(), msView = nid(), rsImg = nid(), rsView = nid(), rp3 = nid(), fb3 = nid(), mp = nid();
		cl.post({ op: "vkCreateImage", id: msImg, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 4, usage: 0x10 | 0x40 });
		cl.post({ op: "vkCreateImageView", id: msView, image: msImg, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: rsImg, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: rsView, image: rsImg, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: rp3,
			attachments: [{ format: 37, samples: 4, loadOp: 1, storeOp: 0 }, { format: 37, samples: 1, loadOp: 2, storeOp: 0 }],
			subpasses: [{ colorAttachments: [{ attachment: 0 }], resolveAttachments: [{ attachment: 1 }] }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: fb3, renderPass: rp3, attachments: [msView, rsView], width: W, height: H, layers: 1 });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: mp, layout: pl, renderPass: rp3, subpass: 0,
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			rasterizationState: { cullMode: 0, frontFace: 0 },
			multisampleState: { rasterizationSamples: 4 },
			colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		});
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: rp3, framebuffer: fb3, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, {}] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: mp },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		] });
		const pm = await cl.req({ op: "present", image: rsImg, readback: 1 });
		const edge = pm.bin.subarray((32 * W + 31) * 4, (32 * W + 31) * 4 + 4);
		// partial vkCmdResolveImage: src (0,0) 16x16 into a cleared 32x32 image at (8,8)
		const pr2 = nid();
		cl.post({ op: "vkCreateImage", id: pr2, imageType: 1, format: 37, extent: { width: 32, height: 32, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x3 | 0x10 });
		const sr = { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 };
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearColorImage", image: pr2, color: { float32: [0, 1, 0, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] },
			{ c: "vkCmdResolveImage", srcImage: msImg, dstImage: pr2, regions: [{ srcSubresource: sr, srcOffset: { x: 0, y: 0, z: 0 }, dstSubresource: sr, dstOffset: { x: 8, y: 8, z: 0 }, extent: { width: 16, height: 16, depth: 1 } }] },
		] });
		const pp = await cl.req({ op: "present", image: pr2, readback: 1 });
		check(`${label} partial resolveImage`, at(pp.bin, 32, 10, 10) === "255,0,0,255" && at(pp.bin, 32, 2, 2) === "0,255,0,255" && at(pp.bin, 32, 30, 30) === "0,255,0,255", `${at(pp.bin, 32, 10, 10)} / ${at(pp.bin, 32, 2, 2)}`);
		check(`${label} MSAA resolve`, at(pm.bin, W, 2, 2) === "255,0,0,255" && at(pm.bin, W, 60, 60) === "0,0,255,255", `${at(pm.bin, W, 2, 2)} / ${at(pm.bin, W, 60, 60)} edge ${[...edge]}`);
	}

	// (h) mipmap generation: blit level 0 into level 1 of the same image
	{
		const mi = nid(), mo = nid();
		cl.post({ op: "vkCreateImage", id: mi, imageType: 1, format: 37, extent: { width: 8, height: 8, depth: 1 }, mipLevels: 2, arrayLayers: 1, samples: 1, usage: 0x1 | 0x2 | 0x4 });
		cl.post({ op: "vkCreateBuffer", id: mo, size: 64, usage: 0x2 });
		const lv = (m) => ({ aspectMask: 1, mipLevel: m, baseArrayLayer: 0, layerCount: 1 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearColorImage", image: mi, color: { float32: [1, 0, 0, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] },
			{ c: "vkCmdClearColorImage", image: mi, color: { float32: [0, 0, 1, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 1, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] },
			{ c: "vkCmdBlitImage", srcImage: mi, dstImage: mi, regions: [{ srcSubresource: lv(0), srcOffsets: [{ x: 0, y: 0, z: 0 }, { x: 8, y: 8, z: 1 }], dstSubresource: lv(1), dstOffsets: [{ x: 0, y: 0, z: 0 }, { x: 4, y: 4, z: 1 }] }], filter: 1 },
			{ c: "vkCmdCopyImageToBuffer", srcImage: mi, dstBuffer: mo, regions: [{ bufferOffset: 0, imageSubresource: lv(1), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 4, height: 4, depth: 1 } }] },
		] });
		const mb = (await cl.req({ op: "readBuffer", buffer: mo, offset: 0, size: 64 })).bin;
		check(`${label} mipmap blit`, at(mb, 4, 0, 0) === "255,0,0,255" && at(mb, 4, 3, 3) === "255,0,0,255", `${at(mb, 4, 0, 0)} / ${at(mb, 4, 3, 3)}`);
	}

	// (g) a triangle fan (emulated with a generated index buffer)
	{
		const fp = nid(), fvb = nid();
		cl.post({
			op: "vkCreateGraphicsPipelines", id: fp, layout: pl, renderPass: rp, subpass: 0,
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 5 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			rasterizationState: { cullMode: 0, frontFace: 0 },
			multisampleState: { rasterizationSamples: 1 },
			colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		});
		cl.post({ op: "vkCreateBuffer", id: fvb, size: 40, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: fvb, offset: 0 }, u8(new Float32Array([9, 9, 0, 0, 1, 0, 1, 1, 0, 1])));
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: fp },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [fvb], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			{ c: "vkCmdDraw", vertexCount: 4, instanceCount: 1, firstVertex: 1, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		] });
		const pf = await cl.req({ op: "present", image: img, readback: 1 });
		check(`${label} triangle fan`, at(pf.bin, W, 35, 51) === "255,0,0,255" && at(pf.bin, W, 10, 10) === "0,0,255,255", `${at(pf.bin, W, 35, 51)} / ${at(pf.bin, W, 10, 10)}`);
	}

	// (i) negative viewport heights (VK_KHR_maintenance1) and dynamic cull mode
	{
		const np = nid();
		cl.post({
			op: "vkCreateGraphicsPipelines", id: np, layout: pl, renderPass: rp, subpass: 0,
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 },
			// CCW front faces, back faces culled
			rasterizationState: { cullMode: 2, frontFace: 0 },
			multisampleState: { rasterizationSamples: 1 },
			colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			dynamicState: { dynamicStates: [0, 1, 1000267000] },
		});
		const frameCmds = (vp, extra = []) => [
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: np },
			{ c: "vkCmdSetViewport", viewports: [vp] },
			{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			...extra,
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		];
		// with y + height / -height the triangle is the GL-style lower-left half and counter-clockwise: drawn
		cl.post({ op: "vkQueueSubmit", cmds: frameCmds({ x: 0, y: H, width: W, height: -H, minDepth: 0, maxDepth: 1 }) });
		let f = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} negative viewport height`, at(f, W, 50, 60) === "255,0,0,255" && at(f, W, 50, 2) === "0,0,255,255" && at(f, W, 2, 30) === "255,0,0,255", `${at(f, W, 50, 60)} / ${at(f, W, 50, 2)}`);
		// a positive viewport makes it clockwise: culled
		cl.post({ op: "vkQueueSubmit", cmds: frameCmds({ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }) });
		f = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} positive viewport culls the clockwise triangle`, at(f, W, 2, 2) === "0,0,255,255", at(f, W, 2, 2));
		cl.post({ op: "vkQueueSubmit", cmds: frameCmds({ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }, [{ c: "vkCmdSetCullMode", cullMode: 0 }]) });
		f = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} vkCmdSetCullMode NONE`, at(f, W, 2, 2) === "255,0,0,255", at(f, W, 2, 2));

		// (j) a render area of the left half with LOAD_OP_CLEAR clears only that half
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, renderArea: { offset: { x: 0, y: 0 }, extent: { width: 32, height: H } }, clearValues: [{ color: { float32: [0, 1, 0, 1] } }] },
			{ c: "vkCmdEndRenderPass" },
		] });
		f = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} partial render area clear`, at(f, W, 2, 40) === "0,255,0,255" && at(f, W, 50, 2) === "255,0,0,255" && at(f, W, 60, 60) === "0,0,255,255", `${at(f, W, 2, 40)} / ${at(f, W, 50, 2)} / ${at(f, W, 60, 60)}`);

		// Vulkan 1.2 names: vkCreateRenderPass2 / vkCmdBeginRenderPass2 / vkCmdEndRenderPass2
		const rp2b = nid(), fb2b = nid();
		cl.post({ op: "vkCreateRenderPass2", id: rp2b, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2, aspectMask: 1 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: fb2b, renderPass: rp2b, attachments: [view], width: W, height: H, layers: 1 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass2", renderPass: rp2b, framebuffer: fb2b, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: H } }, clearValues: [{ color: { float32: [1, 1, 0, 1] } }], subpassBeginInfo: { contents: 0 } },
			{ c: "vkCmdEndRenderPass2", subpassEndInfo: {} },
		] });
		f = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} render pass 2`, at(f, W, 60, 60) === "255,255,0,255", at(f, W, 60, 60));

		// (l) dynamic rendering with a renderPass-less pipeline
		const dp = nid();
		cl.post({
			op: "vkCreateGraphicsPipelines", id: dp, layout: pl, renderPass: 0, subpass: 0,
			rendering: { viewMask: 0, colorAttachmentFormats: [37], depthAttachmentFormat: 0, stencilAttachmentFormat: 0 },
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 },
			rasterizationState: { cullMode: 0, frontFace: 0 },
			multisampleState: { rasterizationSamples: 1 },
			colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			dynamicState: { dynamicStates: [0, 1] },
		});
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRendering", renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: H } }, layerCount: 1, viewMask: 0,
				colorAttachments: [{ imageView: view, imageLayout: 2, resolveMode: 0, resolveImageView: 0, loadOp: 1, storeOp: 0, clearValue: { color: { float32: [0, 1, 0, 1] } } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: dp },
			{ c: "vkCmdSetViewport", viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }] },
			{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRendering" },
		] });
		f = (await cl.req({ op: "present", image: img, readback: 0 })).json;
		check(`${label} present without readback`, f.width === W && f.height === H);

		// (m) zero-copy groundwork: the image as an ImageBitmap
		const bmp = renderer.image(cl.conn, img);
		let bmpOk = "no bitmap";
		if (bmp) {
			const cv = new OffscreenCanvas(W, H);
			const g = cv.getContext("2d");
			g.drawImage(bmp, 0, 0);
			const d = g.getImageData(0, 0, W, H).data;
			bmpOk = `${at(d, W, 2, 2)} / ${at(d, W, 60, 60)}`;
		}
		check(`${label} dynamic rendering + renderer.image() bitmap`, bmpOk === "255,0,0,255 / 0,255,0,255", bmpOk);
		const st = renderer.stats;
		check(`${label} stats`, st.draws >= 5 && st.submits >= 5 && st.presents >= 5 && st.translations >= 3 && st.bytesWritten > 0 && st.bytesRead > 0 && st.pipelines > 3 && cl.conn.stats.messages > 50, JSON.stringify(st));
	}

	// (s) vkCmdUpdateBuffer between draws in one submit: each draw sees its own data
	{
		const rpL = nid(), fbL = nid();
		cl.post({ op: "vkCreateRenderPass", id: rpL, attachments: [{ format: 37, samples: 1, loadOp: 0, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: fbL, renderPass: rpL, attachments: [view], width: W, height: H, layers: 1 });
		const cmds = [{ c: "vkCmdClearColorImage", image: img, color: { float32: [0, 0, 0, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] }];
		const cols = [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1]];
		[1, 0.5, 0.25].forEach((sc, i) => {
			cmds.push(
				{ c: "vkCmdUpdateBuffer", dstBuffer: ubo, dstOffset: 256, data: [...u8(new Float32Array([sc, sc, 0, 0]))] },
				{ c: "vkCmdBeginRenderPass", renderPass: rpL, framebuffer: fbL, clearValues: [] },
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: pipe },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
				{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
				{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...u8(new Float32Array(cols[i]))] },
				{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
				{ c: "vkCmdEndRenderPass" },
			);
		});
		cl.post({ op: "vkQueueSubmit", cmds });
		const pu = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} updateBuffer between draws`, at(pu, W, 3, 3) === "255,0,0,255" && at(pu, W, 19, 19) === "0,255,0,255" && at(pu, W, 25, 25) === "0,0,255,255", `${at(pu, W, 3, 3)} / ${at(pu, W, 19, 19)} / ${at(pu, W, 25, 25)}`);
		// restore the scale the later checks use
		cl.post({ op: "writeBuffer", buffer: ubo, offset: 256 }, u8(new Float32Array([1, 1, 0, 0])));
	}

	// (t) vkCmdCopyBuffer with sizes/offsets that are not multiples of 4 changes no byte outside the range
	{
		const ca = nid(), cb2 = nid();
		cl.post({ op: "vkCreateBuffer", id: ca, size: 16, usage: 0x3 });
		cl.post({ op: "vkCreateBuffer", id: cb2, size: 16, usage: 0x3 });
		cl.post({ op: "writeBuffer", buffer: ca, offset: 0 }, new Uint8Array(16).map((_, i) => i));
		cl.post({ op: "writeBuffer", buffer: cb2, offset: 0 }, new Uint8Array(16).fill(0xee));
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdCopyBuffer", srcBuffer: ca, dstBuffer: cb2, regions: [{ srcOffset: 0, dstOffset: 4, size: 6 }, { srcOffset: 1, dstOffset: 13, size: 2 }] }] });
		const cr2 = [...(await cl.req({ op: "readBuffer", buffer: cb2, offset: 0, size: 16 })).bin];
		const want = [0xee, 0xee, 0xee, 0xee, 0, 1, 2, 3, 4, 5, 0xee, 0xee, 0xee, 1, 2, 0xee];
		check(`${label} unaligned vkCmdCopyBuffer exact`, cr2.join() === want.join(), cr2.join());
	}

	// (u) two writable storage bindings of one buffer range, one dead by a spec constant
	if (label === "spirv") {
		const dm = nid(), ddsl = nid(), dpl = nid(), dp = nid(), dset = nid(), db = nid();
		cl.post({ op: "vkCreateShaderModule", id: dm }, shaderBytes("dead.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: ddsl, bindings: [{ binding: 2, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }, { binding: 3, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: dpl, setLayouts: [ddsl] });
		cl.post({ op: "vkCreateComputePipelines", id: dp, layout: dpl, stage: { stage: 0x20, module: dm, name: "main", specializationInfo: { mapEntries: [{ constantID: 0, offset: 0, size: 4 }], data: [1, 0, 0, 0] } } });
		cl.post({ op: "vkCreateBuffer", id: db, size: 16, usage: 0x20 });
		cl.post({ op: "writeBuffer", buffer: db, offset: 0 }, new Uint8Array(16));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: dset, layout: ddsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [2, 3].map((b) => ({ dstSet: dset, dstBinding: b, descriptorType: 7, bufferInfo: [{ buffer: db, offset: 0, range: 16 }] })) });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: dp },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: dpl, firstSet: 0, descriptorSets: [dset] },
			{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
		] });
		const dv = new Uint32Array((await cl.req({ op: "readBuffer", buffer: db, offset: 0, size: 16 })).bin.buffer.slice(0, 16));
		check(`${label} dead aliased writable binding left out`, dv[0] === 9, `${dv[0]}`);
	}

	// (v) refused with its read-only buffers made read_write (an early return on
	// one's value before a barrier): made with them kept read-only, and right
	// with all three bindings in one buffer (the read-only ones copied aside)
	if (label === "spirv") {
		const em = nid(), edsl = nid(), epl = nid(), ep = nid(), eset = nid(), eb = nid();
		cl.post({ op: "vkCreateShaderModule", id: em }, shaderBytes("earlyro.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: edsl, bindings: [0, 1, 2].map((b) => ({ binding: b, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 })) });
		cl.post({ op: "vkCreatePipelineLayout", id: epl, setLayouts: [edsl] });
		const made = await cl.req({ op: "vkCreateComputePipelines", id: ep, layout: epl, stage: { stage: 0x20, module: em, name: "main" } }).then(() => "made", (e) => e.message);
		check(`${label} read-only buffers kept where read_write is refused: pipeline made`, made === "made", made);
		// c.n = 2 at 0, a.v (3 groups of 64) at 256, d.v at 1024; group 2 returns early
		const init = new Uint32Array(512);
		init[0] = 2;
		for (let i = 0; i < 192; i++) init[64 + i] = 1000 + i;
		init.fill(7, 256);
		cl.post({ op: "vkCreateBuffer", id: eb, size: 2048, usage: 0x20 });
		cl.post({ op: "writeBuffer", buffer: eb, offset: 0 }, new Uint8Array(init.buffer));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: eset, layout: edsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [[0, 0, 4], [1, 256, 768], [2, 1024, 1024]].map(([b, offset, range]) => ({ dstSet: eset, dstBinding: b, descriptorType: 7, bufferInfo: [{ buffer: eb, offset, range }] })) });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: ep },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: epl, firstSet: 0, descriptorSets: [eset] },
			{ c: "vkCmdDispatch", groupCountX: 3, groupCountY: 1, groupCountZ: 1 },
		] });
		const ev = new Uint32Array((await cl.req({ op: "readBuffer", buffer: eb, offset: 1024, size: 1024 })).bin.buffer.slice(0, 1024));
		const bad = [];
		for (let g = 0; g < 192; g++) {
			const want = g < 128 ? 1000 + (g & ~63) + 63 - (g & 63) + 1 : 7;
			if (ev[g] !== want && bad.length < 4) bad.push(`d[${g}]=${ev[g]} (want ${want})`);
		}
		check(`${label} read-only buffers kept, bound with a writable range of the same buffer`, made === "made" && !bad.length && !cl.lost, bad.join(", ") || cl.lost);
	}

	// (n) occlusion queries: query 0 around the triangle, query 1 around nothing
	{
		const qp = nid(), qb = nid();
		cl.post({ op: "vkCreateQueryPool", id: qp, queryType: 0, queryCount: 2 });
		cl.post({ op: "vkCreateBuffer", id: qb, size: 32, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdResetQueryPool", queryPool: qp, firstQuery: 0, queryCount: 2 },
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: pipe },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			{ c: "vkCmdBeginQuery", queryPool: qp, query: 0, flags: 0 },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndQuery", queryPool: qp, query: 0 },
			{ c: "vkCmdBeginQuery", queryPool: qp, query: 1, flags: 0 },
			{ c: "vkCmdEndQuery", queryPool: qp, query: 1 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyQueryPoolResults", queryPool: qp, firstQuery: 0, queryCount: 2, dstBuffer: qb, dstOffset: 0, stride: 16, flags: 1 | 4 },
		] });
		const gr = await cl.req({ op: "getQueryPoolResults", queryPool: qp, firstQuery: 0, queryCount: 2 });
		const gv = new BigUint64Array(gr.bin.buffer.slice(gr.bin.byteOffset, gr.bin.byteOffset + 16));
		const cb = new BigUint64Array((await cl.req({ op: "readBuffer", buffer: qb, offset: 0, size: 32 })).bin.buffer.slice(0, 32));
		check(`${label} occlusion queries`, gv[0] === 1n && gv[1] === 0n && gr.json.available.join() === "1,1" && cb[0] > 0n && cb[1] === 1n && cb[2] === 0n && cb[3] === 1n, `get ${gv} avail ${gr.json.available} copy ${cb}`);
	}

	// (r) Flat only on the fragment input (as glslang and vkd3d emit it): the vertex outputs follow, first vertex wins
	if (label === "spirv") {
		const fv = nid(), ff = nid(), fpl = nid(), fpp = nid();
		cl.post({ op: "vkCreateShaderModule", id: fv }, shaderBytes("flat.vert"));
		cl.post({ op: "vkCreateShaderModule", id: ff }, shaderBytes("flat.frag"));
		cl.post({ op: "vkCreatePipelineLayout", id: fpl, setLayouts: [] });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: fpp, layout: fpl, renderPass: rp, subpass: 0,
			stages: [{ stage: 1, module: fv, name: "main" }, { stage: 0x10, module: ff, name: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
		});
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: fpp },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		] });
		const pf = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
		check(`${label} flat fragment input, plain vertex output`, at(pf, W, 40, 2) === "255,0,0,255" && at(pf, W, 2, 40) === "255,0,0,255", `${at(pf, W, 40, 2)} / ${at(pf, W, 2, 40)}`);
	}

	// (q) a storage image declared without a format takes the bound view's (rgba16float)
	if (label === "spirv") {
		const si = nid(), siv = nid(), sm = nid(), sdsl = nid(), spl = nid(), sp = nid(), sset2 = nid(), sb = nid();
		cl.post({ op: "vkCreateImage", id: si, imageType: 1, format: 97, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: siv, image: si, viewType: 1, format: 97, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateShaderModule", id: sm }, shaderBytes("store.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: sdsl, bindings: [{ binding: 0, descriptorType: 3, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: spl, setLayouts: [sdsl] });
		cl.post({ op: "vkCreateComputePipelines", id: sp, layout: spl, stage: { stage: 0x20, module: sm, name: "main" } });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: sset2, layout: sdsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: sset2, dstBinding: 0, descriptorType: 3, imageInfo: [{ sampler: 0, imageView: siv, imageLayout: 1 }] }] });
		cl.post({ op: "vkCreateBuffer", id: sb, size: 256 * 2, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: sp },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: spl, firstSet: 0, descriptorSets: [sset2] },
			{ c: "vkCmdDispatch", groupCountX: 2, groupCountY: 2, groupCountZ: 1 },
			{ c: "vkCmdCopyImageToBuffer", srcImage: si, dstBuffer: sb, regions: [{ bufferOffset: 0, bufferRowLength: 0, imageSubresource: { aspectMask: 1, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 2, height: 2, depth: 1 } }] },
		] });
		const hb = new Uint16Array((await cl.req({ op: "readBuffer", buffer: sb, offset: 0, size: 32 })).bin.buffer.slice(0, 32));
		check(`${label} format-less storage image on rgba16float`, hb[0] === 0x3c00 && hb[1] === 0x3800 && hb[2] === 0 && hb[3] === 0x3c00 && hb[12] === 0x3c00, [...hb.slice(0, 4)].map((x) => x.toString(16)).join(","));
	}

	// (q2) rgba32float storage images without readonly/writeonly (DXC's RWTexture, UE 5.0): one only
	// written and one only read are made on any device and computed right; one read and written
	// needs texture-formats-tier2: made and right with it, refused naming it without
	if (label === "spirv") {
		const ims = [nid(), nid()], ivs = [nid(), nid()], sm = nid(), rwm = nid(), dsl2 = nid(), dsl1 = nid(), pl2 = nid(), pl1 = nid(), pw = nid(), prw = nid(), sa = nid(), sb2 = nid(), s1 = nid(), rb = nid();
		ims.forEach((im, k) => {
			cl.post({ op: "vkCreateImage", id: im, imageType: 1, format: 109, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 });
			cl.post({ op: "vkCreateImageView", id: ivs[k], image: im, viewType: 1, format: 109, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		});
		cl.post({ op: "vkCreateShaderModule", id: sm }, shaderBytes("rgba32f.comp"));
		cl.post({ op: "vkCreateShaderModule", id: rwm }, shaderBytes("rgba32frw.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: dsl2, bindings: [0, 1].map((binding) => ({ binding, descriptorType: 3, descriptorCount: 1, stageFlags: 0x20 })) });
		cl.post({ op: "vkCreateDescriptorSetLayout", id: dsl1, bindings: [{ binding: 0, descriptorType: 3, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: pl2, setLayouts: [dsl2] });
		cl.post({ op: "vkCreatePipelineLayout", id: pl1, setLayouts: [dsl1] });
		const made = await cl.req({ op: "vkCreateComputePipelines", id: pw, layout: pl2, stage: { stage: 0x20, module: sm, name: "main" } }).then(() => "made", (e) => e.message);
		check(`${label} rgba32float storage images only written and only read: pipeline made`, made === "made", made);
		const tier2 = device.features.has("texture-formats-tier2");
		const rw = await cl.req({ op: "vkCreateComputePipelines", id: prw, layout: pl1, stage: { stage: 0x20, module: rwm, name: "main" } }).then(() => "made", (e) => e.message);
		if (tier2) check(`${label} rgba32float storage image read and written, texture-formats-tier2: pipeline made`, rw === "made", rw);
		else check(`${label} rgba32float storage image read and written, no texture-formats-tier2: refused, named`, /img \(set 0 binding 0\) of format rgba32float is both read and written.*texture-formats-tier2/.test(rw) && !cl.closedByHost, rw);
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: sa, layout: dsl2 }, { id: sb2, layout: dsl2 }, { id: s1, layout: dsl1 }] });
		const w = (set, binding, v) => ({ dstSet: set, dstBinding: binding, descriptorType: 3, imageInfo: [{ sampler: 0, imageView: v, imageLayout: 1 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [w(sa, 0, ivs[0]), w(sa, 1, ivs[1]), w(sb2, 0, ivs[1]), w(sb2, 1, ivs[0]), w(s1, 0, ivs[1])] });
		cl.post({ op: "vkCreateBuffer", id: rb, size: 256 * 2, usage: 0x2 });
		// image 0 = (x, y, 1, 2) + image 1 (zeros); then image 1 = (x, y, 1, 2) + image 0; then, with tier2, image 1 *= 2
		const bindDispatch = (layout, set) => [
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout, firstSet: 0, descriptorSets: [set] },
			{ c: "vkCmdDispatch", groupCountX: 2, groupCountY: 2, groupCountZ: 1 },
		];
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: pw },
			...bindDispatch(pl2, sa),
			...bindDispatch(pl2, sb2),
			...(tier2 && rw === "made" ? [{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: prw }, ...bindDispatch(pl1, s1)] : []),
			{ c: "vkCmdCopyImageToBuffer", srcImage: ims[1], dstBuffer: rb, regions: [{ bufferOffset: 0, bufferRowLength: 0, imageSubresource: { aspectMask: 1, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 2, height: 2, depth: 1 } }] },
		] });
		const f = new Float32Array((await cl.req({ op: "readBuffer", buffer: rb, offset: 0, size: 64 })).bin.buffer.slice(0, 64));
		const k = tier2 && rw === "made" ? 4 : 2;
		const want = [0, 1].flatMap((y) => [0, 1].flatMap((x) => [x * k, y * k, k, 2 * k]));
		check(`${label} rgba32float storage images computed right${k === 4 ? " (and read and written with texture-formats-tier2)" : ""}`, [...f].join() === want.join(), [...f].join());
		// the same pipeline with an rgba8unorm view bound where the shader declares Rgba32f (UE 5.0
		// binds such views): a variant in the view's format, writes converted as a driver does
		const i8 = nid(), v8 = nid(), iz = nid(), vz = nid(), s8 = nid(), rb8 = nid();
		cl.post({ op: "vkCreateImage", id: i8, imageType: 1, format: 37, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: v8, image: i8, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: iz, imageType: 1, format: 109, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: vz, image: iz, viewType: 1, format: 109, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: s8, layout: dsl2 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [w(s8, 0, v8), w(s8, 1, vz)] });
		cl.post({ op: "vkCreateBuffer", id: rb8, size: 256 * 2, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: pw },
			...bindDispatch(pl2, s8),
			{ c: "vkCmdCopyImageToBuffer", srcImage: i8, dstBuffer: rb8, regions: [{ bufferOffset: 0, bufferRowLength: 0, imageSubresource: { aspectMask: 1, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 2, height: 2, depth: 1 } }] },
		] });
		// (x, y, 1, 2) clamped to unorm8, rows packed
		const got8 = [...new Uint8Array((await cl.req({ op: "readBuffer", buffer: rb8, offset: 0, size: 16 })).bin.buffer.slice(0, 16))];
		check(`${label} rgba8unorm view bound where the shader declares Rgba32f: written in the view's format`, got8.join() === "0,0,255,255,255,0,255,255,0,255,255,255,255,255,255,255", got8.join());
		// an image made without STORAGE usage bound as a storage image (UE 5.0 drops the usage for
		// formats without storage and binds them anyway): its own connection's device lost, named
		{
			const c2 = new Client(renderer);
			c2.chunky = false;
			c2.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 109, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x4 | 0x1 });
			c2.post({ op: "vkCreateImageView", id: 2, image: 1, viewType: 1, format: 109, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
			c2.post({ op: "vkCreateShaderModule", id: 3 }, shaderBytes("rgba32f.comp"));
			c2.post({ op: "vkCreateDescriptorSetLayout", id: 4, bindings: [0, 1].map((binding) => ({ binding, descriptorType: 3, descriptorCount: 1, stageFlags: 0x20 })) });
			c2.post({ op: "vkCreatePipelineLayout", id: 5, setLayouts: [4] });
			c2.post({ op: "vkCreateComputePipelines", id: 6, layout: 5, stage: { stage: 0x20, module: 3, name: "main" } });
			c2.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 7, layout: 4 }] });
			c2.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [w(7, 0, 2), w(7, 1, 2)] });
			c2.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 6 }, ...bindDispatch(5, 7)] });
			const serr = await c2.req({ op: "sync" }).then(() => "answered", (e) => e.message);
			check(`${label} an image without STORAGE usage bound as a storage image: device lost, named`, /set 0 binding 0: a view of a rgba32float image bound as a storage image.*without VK_IMAGE_USAGE_STORAGE_BIT/.test(c2.lost) && serr !== "answered", `lost ${c2.lost}`);
		}
	}

	// (q3) image atomics (UE 5.0's per-tile counters; imgatom.rs): an r32ui view of mip 1 of a
	// 16x16 image and an r32i 2D array view of layers 1-2 of a 3-layer image, used with atomics by
	// 1024 invocations on shared texels and read and written plainly; a dispatch and an indirect
	// dispatch in a row, each copying the views' texels into words and back. Mip 0 and layer 0
	// keep their texels; an rgba8unorm view bound there instead loses the device, named.
	if (label === "spirv") {
		const ci = nid(), cv = nid(), si = nid(), sv = nid(), sm = nid(), dsl = nid(), pl = nid(), pp = nid(), set = nid(), ob = nid(), ib = nid(), stg = nid(), rc = nid(), rs = nid(), r0 = nid();
		cl.post({ op: "vkCreateImage", id: ci, imageType: 1, format: 98, extent: { width: 16, height: 16, depth: 1 }, mipLevels: 2, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 | 0x2 });
		cl.post({ op: "vkCreateImageView", id: cv, image: ci, viewType: 1, format: 98, subresourceRange: { aspectMask: 1, baseMipLevel: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: si, imageType: 1, format: 99, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 3, samples: 1, usage: 0x8 | 0x1 | 0x2 });
		cl.post({ op: "vkCreateImageView", id: sv, image: si, viewType: 5, format: 99, subresourceRange: { aspectMask: 1, levelCount: 1, baseArrayLayer: 1, layerCount: 2 } });
		cl.post({ op: "vkCreateShaderModule", id: sm }, shaderBytes("imgatom.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: dsl, bindings: [3, 3, 7].map((descriptorType, binding) => ({ binding, descriptorType, descriptorCount: 1, stageFlags: 0x20 })) });
		cl.post({ op: "vkCreatePipelineLayout", id: pl, setLayouts: [dsl] });
		const made = await cl.req({ op: "vkCreateComputePipelines", id: pp, layout: pl, stage: { stage: 0x20, module: sm, name: "main" } }).then(() => "made", (e) => e.message);
		check(`${label} image atomics on r32ui and r32i storage images: pipeline made`, made === "made", made);
		cl.post({ op: "vkCreateBuffer", id: ob, size: 256, usage: 0x20 });
		cl.post({ op: "vkCreateBuffer", id: ib, size: 16, usage: 0x100 });
		cl.post({ op: "writeBuffer", buffer: ib, offset: 0 }, u8(new Uint32Array([4, 4, 1, 0])));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: set, layout: dsl }] });
		const iw = (binding, v) => ({ dstSet: set, dstBinding: binding, descriptorType: 3, imageInfo: [{ sampler: 0, imageView: v, imageLayout: 1 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [iw(0, cv), iw(1, sv), { dstSet: set, dstBinding: 2, descriptorType: 7, bufferInfo: [{ buffer: ob, offset: 0, range: 256 }] }] });
		// staging: mip 0 (16x16, 9s), mip 1 (8x8), layers 0-2 (4x4 each)
		const mip0 = new Uint32Array(256).fill(9), cnt = Array.from({ length: 64 }, (_, k) => 1000 + k * 7), sacc = Array.from({ length: 48 }, (_, k) => k * 3 - 40);
		const st = new Uint8Array(1024 + 256 + 256);
		st.set(u8(mip0), 0);
		st.set(u8(new Uint32Array(cnt)), 1024);
		st.set(u8(new Int32Array(sacc)), 1280);
		cl.post({ op: "vkCreateBuffer", id: stg, size: st.length, usage: 0x1 });
		cl.post({ op: "writeBuffer", buffer: stg, offset: 0 }, st);
		cl.post({ op: "vkCreateBuffer", id: rc, size: 256, usage: 0x2 });
		cl.post({ op: "vkCreateBuffer", id: r0, size: 1024, usage: 0x2 });
		cl.post({ op: "vkCreateBuffer", id: rs, size: 192, usage: 0x2 });
		const sub = (mipLevel, baseArrayLayer, layerCount) => ({ aspectMask: 1, mipLevel, baseArrayLayer, layerCount });
		const c0 = renderer.stats.imageWordCopies;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdCopyBufferToImage", srcBuffer: stg, dstImage: ci, dstImageLayout: 7, regions: [
				{ bufferOffset: 0, imageSubresource: sub(0, 0, 1), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 16, height: 16, depth: 1 } },
				{ bufferOffset: 1024, imageSubresource: sub(1, 0, 1), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 8, height: 8, depth: 1 } },
			] },
			{ c: "vkCmdCopyBufferToImage", srcBuffer: stg, dstImage: si, dstImageLayout: 7, regions: [{ bufferOffset: 1280, imageSubresource: sub(0, 0, 3), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 4, height: 4, depth: 1 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: pp },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: pl, firstSet: 0, descriptorSets: [set] },
			{ c: "vkCmdDispatch", groupCountX: 4, groupCountY: 4, groupCountZ: 1 },
			{ c: "vkCmdDispatchIndirect", buffer: ib, offset: 0 },
			{ c: "vkCmdCopyImageToBuffer", srcImage: ci, dstBuffer: rc, regions: [{ bufferOffset: 0, imageSubresource: sub(1, 0, 1), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 8, height: 8, depth: 1 } }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: ci, dstBuffer: r0, regions: [{ bufferOffset: 0, imageSubresource: sub(0, 0, 1), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 16, height: 16, depth: 1 } }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: si, dstBuffer: rs, regions: [{ bufferOffset: 0, imageSubresource: sub(0, 0, 3), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 4, height: 4, depth: 1 } }] },
		] });
		const gc = new Uint32Array((await cl.req({ op: "readBuffer", buffer: rc, offset: 0, size: 256 })).bin.slice().buffer);
		const g0 = new Uint32Array((await cl.req({ op: "readBuffer", buffer: r0, offset: 0, size: 1024 })).bin.slice().buffer);
		const gs = new Int32Array((await cl.req({ op: "readBuffer", buffer: rs, offset: 0, size: 192 })).bin.slice().buffer);
		const go = new Int32Array((await cl.req({ op: "readBuffer", buffer: ob, offset: 0, size: 20 })).bin.slice().buffer);
		const bad = [];
		cnt.forEach((v, k) => {
			const x = k % 8, y = k >> 3, w = y < 4 ? v + 64 * (1 + (x & 1)) : (v * 3 + 1) * 3 + 1;
			if (gc[k] !== w) bad.push(`cnt ${x},${y}: ${gc[k]} != ${w}`);
		});
		sacc.forEach((v, k) => {
			const w = k < 16 ? v : v - 64;
			if (gs[k] !== w) bad.push(`sacc ${k}: ${gs[k]} != ${w}`);
		});
		if (!g0.every((x) => x === 9)) bad.push("mip 0 changed");
		if ([...go].join() !== "8,8,4,4,2") bad.push(`sizes ${[...go]}`);
		check(`${label} image atomics: a dispatch and an indirect one, every texel of a mip-1 view and a 2D array view at layer 1, other subresources kept`, !bad.length && !cl.closedByHost, bad.slice(0, 6).join(", ") + (cl.lost ? ` lost ${cl.lost}` : ""));
		check(`${label} image atomics: each view's texels copied in and out per dispatch`, renderer.stats.imageWordCopies - c0 === 4, String(renderer.stats.imageWordCopies - c0));
		// an rgba8unorm view where the shader uses image atomics: its own connection's device lost, named
		{
			const c2 = new Client(renderer);
			c2.chunky = false;
			c2.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 37, extent: { width: 8, height: 8, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 | 0x2 });
			c2.post({ op: "vkCreateImageView", id: 2, image: 1, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
			c2.post({ op: "vkCreateImage", id: 8, imageType: 1, format: 99, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 2, samples: 1, usage: 0x8 | 0x1 | 0x2 });
			c2.post({ op: "vkCreateImageView", id: 9, image: 8, viewType: 5, format: 99, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 2 } });
			c2.post({ op: "vkCreateShaderModule", id: 3 }, shaderBytes("imgatom.comp"));
			c2.post({ op: "vkCreateDescriptorSetLayout", id: 4, bindings: [3, 3, 7].map((descriptorType, binding) => ({ binding, descriptorType, descriptorCount: 1, stageFlags: 0x20 })) });
			c2.post({ op: "vkCreatePipelineLayout", id: 5, setLayouts: [4] });
			c2.post({ op: "vkCreateComputePipelines", id: 6, layout: 5, stage: { stage: 0x20, module: 3, name: "main" } });
			c2.post({ op: "vkCreateBuffer", id: 10, size: 256, usage: 0x20 });
			c2.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 7, layout: 4 }] });
			const w2 = (binding, v) => ({ dstSet: 7, dstBinding: binding, descriptorType: 3, imageInfo: [{ sampler: 0, imageView: v, imageLayout: 1 }] });
			c2.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [w2(0, 2), w2(1, 9), { dstSet: 7, dstBinding: 2, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 0, range: 256 }] }] });
			c2.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 6 }, { c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 5, firstSet: 0, descriptorSets: [7] }, { c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 }] });
			const serr = await c2.req({ op: "sync" }).then(() => "answered", (e) => e.message);
			check(`${label} image atomics on an rgba8unorm view: device lost, named`, /image atomics on a rgba8unorm view: only r32uint, r32sint and r32float views are supported/.test(c2.lost) && serr !== "answered", `lost ${c2.lost}`);
		}
	}

	// (o) an input attachment written in subpass 0 and read in subpass 1
	if (label === "spirv") {
		const iA = nid(), iAv = nid(), iB = nid(), iBv = nid(), irp = nid(), ifb = nid(), p0 = nid(), fsv = nid(), iaf = nid(), idsl = nid(), ipl = nid(), ip = nid(), iset = nid();
		for (const [im, v2] of [[iA, iAv], [iB, iBv]]) {
			cl.post({ op: "vkCreateImage", id: im, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x80 | 0x1 });
			cl.post({ op: "vkCreateImageView", id: v2, image: im, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		}
		cl.post({
			op: "vkCreateRenderPass", id: irp,
			attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }, { format: 37, samples: 1, loadOp: 1, storeOp: 0 }],
			subpasses: [{ colorAttachments: [{ attachment: 0 }] }, { inputAttachments: [{ attachment: 0 }], colorAttachments: [{ attachment: 1 }] }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: ifb, renderPass: irp, attachments: [iAv, iBv], width: W, height: H, layers: 1 });
		const vp = { viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] } };
		cl.post({
			op: "vkCreateGraphicsPipelines", id: p0, layout: pl, renderPass: irp, subpass: 0, ...vp,
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		});
		cl.post({ op: "vkCreateShaderModule", id: fsv }, shaderBytes("fs.vert"));
		cl.post({ op: "vkCreateShaderModule", id: iaf }, shaderBytes("ia.frag"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: idsl, bindings: [{ binding: 0, descriptorType: 10, descriptorCount: 1, stageFlags: 0x10 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: ipl, setLayouts: [idsl] });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: ip, layout: ipl, renderPass: irp, subpass: 1, ...vp,
			stages: [{ stage: 1, module: fsv, pName: "main" }, { stage: 0x10, module: iaf, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		});
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: iset, layout: idsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: iset, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: iAv, imageLayout: 5 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: irp, framebuffer: ifb, clearValues: [{ color: { float32: [0, 1, 0, 1] } }, { color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: p0 },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [256] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
			{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...red] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdNextSubpass", contents: 0 },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: ip },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: ipl, firstSet: 0, descriptorSets: [iset] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		] });
		const pi = (await cl.req({ op: "present", image: iB, readback: 1 })).bin;
		check(`${label} input attachment (subpass 1 reads subpass 0, swizzled)`, at(pi, W, 2, 2) === "0,0,255,255" && at(pi, W, 60, 60) === "0,255,0,255", `${at(pi, W, 2, 2)} / ${at(pi, W, 60, 60)}`);
	}

	// errors answer with err and do not stop the loop
	let err = "";
	try {
		await cl.req({ op: "readBuffer", buffer: 9999, offset: 0, size: 4 });
	} catch (e) {
		err = e.message;
	}
	const after = await cl.req({ op: "readBuffer", buffer: buf, offset: 0, size: 4 });
	check(`${label} error reply then continue`, err.includes("9999") && after.bin.length === 4, err);

	if (label === "fake") {
		// (p) many draws per submit: per-draw descriptor set binds (dynamic offsets) and push constants
		const N = 2000;
		const cmds = [
			{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: pipe },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
		];
		for (let i = 0; i < N; i++) {
			cmds.push(
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [i & 1 ? 256 : 0] },
				{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...u8(new Float32Array([i / N, 0, 0, 1]))] },
				{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			);
		}
		cmds.push({ c: "vkCmdEndRenderPass" });
		const times = [];
		cl.chunky = false;
		for (let run = 0; run < 9; run++) {
			const e0 = renderer.stats.encodeMs;
			const p0 = renderer.stats.parseMs;
			const t0 = performance.now();
			await cl.req({ op: "vkQueueSubmit", cmds });
			times.push({ encode: renderer.stats.encodeMs - e0, parse: renderer.stats.parseMs - p0, wall: performance.now() - t0 });
		}
		const best = times.slice(1).sort((a, b) => a.encode + a.parse - b.encode - b.parse)[0];
		cl.chunky = true;
		const per1k = (best.encode * 1000) / N;
		perf = `encode ${per1k.toFixed(2)} ms, parse ${((best.parse * 1000) / N).toFixed(2)} ms per 1000 draws (wall incl. client encoding, chunked feed and GPU ${((best.wall * 1000) / N).toFixed(2)} ms)`;
		check(`${label} perf: ${perf}`, per1k < 50);
	}

	cl.post({ op: "destroy", ids: [buf, img, view, out, out2] });
	await cl.req({ op: "sync" });

	// a submit WebGPU refuses (none of it runs): the guest's device is lost,
	// the reason in a {"lost"} frame, pending requests answered with err
	cl.post({ op: "vkQueueSubmit", cmds: [
		{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: cpipe },
		{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: cpl, firstSet: 0, descriptorSets: [cset], dynamicOffsets: [] },
		{ c: "vkCmdDispatch", groupCountX: 1 << 20, groupCountY: 1, groupCountZ: 1 },
	] });
	let serr = "";
	try {
		await cl.req({ op: "sync" });
	} catch (e) {
		serr = e.message;
	}
	check(`${label} refused submit loses the device`, /vkQueueSubmit/.test(cl.lost) && /vkQueueSubmit/.test(serr) && cl.closedByHost === 1 && logs.some((l) => l.startsWith(`[${label}] kwvk: vkQueueSubmit:`)), `lost ${cl.lost} | sync ${serr} | closed ${cl.closedByHost}`);
	cl.conn.close();
	await loud(renderer, label, shaderBytes);
	await flipHint(renderer, label, shaderBytes);
	if (label === "spirv") await framebufferFetch(renderer, label, shaderBytes);
	if (label === "spirv") await layered(renderer, label, shaderBytes);
	if (label === "spirv") await storageAcrossStages(renderer, label, shaderBytes);
	if (label === "spirv") await viewFormats(renderer, label, shaderBytes);
	if (label === "spirv") await largePoints(renderer, label, shaderBytes);
	if (label === "spirv") await borderGather(renderer, label, shaderBytes);
	if (label === "spirv") await indirectBases(renderer, label, shaderBytes);
	if (label === "spirv") await attachmentless(renderer, label, shaderBytes);
	if (label === "spirv") await indirectWritable(renderer, label, shaderBytes);
	if (label === "spirv") await linearImages(renderer, label);
	if (label === "spirv") await widened(renderer, label, shaderBytes);
	if (label === "spirv") await widenedUse(renderer, label, shaderBytes);
	if (label === "spirv") await layeredPasses(renderer, label, shaderBytes);
}

// --- linear-tiling images (vk/PROTOCOL.md, Amendments, "Linear-tiling
// images"): the texels in a buffer rows rowPitch apart, kept in step with
// the texture both ways; compared by value
async function linearImages(renderer, label) {
	const cl = new Client(renderer);
	cl.chunky = false;
	const h = (await cl.req({ op: "hello", version: 1, subgroupSize: 0 })).json;
	check(`${label} linear images: caps bit 128 on rgba8uint, not on depth32float or BC1`, h.formats["41"] & 128 && !(h.formats["126"] & 128) && !(h.formats["131"] & 128), `${h.formats["41"]} ${h.formats["126"]} ${h.formats["131"]}`);
	const W = 5, H = 3;
	const texel = (seed, x, y) => [seed + x, 16 * y + 1, x * y + 2, 255 - seed];
	const tight = (seed) => Uint8Array.from({ length: W * H * 4 }, (_, i) => texel(seed, (i >> 2) % W, Math.floor((i >> 2) / W))[i & 3]);
	const region = (w, hh) => ({ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: w, height: hh, depth: 1 } });
	const sub = { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 };
	cl.post({ op: "vkCreateImage", id: 2, imageType: 1, format: 41, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x3 });
	cl.post({ op: "vkCreateBuffer", id: 3, size: W * H * 4, usage: 0x3 });
	cl.post({ op: "writeBuffer", buffer: 3, offset: 0 }, tight(10));
	let rp = "";
	try {
		const r = (await cl.req({ op: "vkCreateImage", id: 4, imageType: 1, format: 41, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 1, usage: 0x7, linearBuffer: 5 })).json;
		rp = `${r.rowPitch},${r.size}`;
	} catch (e) {
		rp = e.message;
	}
	check(`${label} linear images: a ${W}x${H} rgba8uint image has rows 256 bytes apart`, rp === "256,768", rp);
	const rows = (bin, pitch) => [...Array(H)].map((_, y) => [...bin.subarray(y * pitch, y * pitch + W * 4)].join(",")).join(" | ");
	const want = (seed, patch) => {
		const t = tight(seed);
		if (patch) for (const [x, y, sx, sy] of patch) t.set(texel(10, sx, sy), (y * W + x) * 4);
		return rows(t, W * 4);
	};
	const read = async (buf, size) => (await cl.req({ op: "readBuffer", buffer: buf, offset: 0, size })).bin;
	try {
		// the GPU writes the image (a copy): the texels reach the buffer
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdCopyBufferToImage", srcBuffer: 3, dstImage: 2, dstImageLayout: 7, regions: [region(W, H)] },
			{ c: "vkCmdCopyImage", srcImage: 2, srcImageLayout: 6, dstImage: 4, dstImageLayout: 7, regions: [{ srcSubresource: sub, srcOffset: { x: 0, y: 0, z: 0 }, dstSubresource: sub, dstOffset: { x: 0, y: 0, z: 0 }, extent: { width: W, height: H, depth: 1 } }] },
		] });
		const a = rows(await read(5, 768), 256);
		check(`${label} linear images: a copy into the image, read from its buffer at the row pitch`, a === want(10), `${a} (want ${want(10)})`);
		// the CPU writes the buffer: the texture sees it (a copy out of the image, and a partial copy into it keeps the rest)
		const b = new Uint8Array(768);
		const t = tight(40);
		for (let y = 0; y < H; y++) b.set(t.subarray(y * W * 4, (y + 1) * W * 4), y * 256);
		cl.post({ op: "writeBuffer", buffer: 5, offset: 0 }, b);
		cl.post({ op: "vkCreateBuffer", id: 6, size: W * H * 4, usage: 0x3 });
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdCopyImageToBuffer", srcImage: 4, srcImageLayout: 6, dstBuffer: 6, regions: [region(W, H)] }] });
		const c = rows(await read(6, W * H * 4), W * 4);
		check(`${label} linear images: bytes written to the buffer, copied out of the image`, c === want(40), `${c} (want ${want(40)})`);
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdCopyImage", srcImage: 2, srcImageLayout: 6, dstImage: 4, dstImageLayout: 7, regions: [{ srcSubresource: sub, srcOffset: { x: 0, y: 0, z: 0 }, dstSubresource: sub, dstOffset: { x: 1, y: 1, z: 0 }, extent: { width: 2, height: 1, depth: 1 } }] }] });
		const d = rows(await read(5, 768), 256);
		const wd = want(40, [[1, 1, 0, 0], [2, 1, 1, 0]]);
		check(`${label} linear images: a partial copy into the image keeps the bytes the CPU wrote around it`, d === wd, `${d} (want ${wd})`);
	} catch (e) {
		check(`${label} linear images: copies`, false, e.message);
	}
	let refused = "";
	try {
		await cl.req({ op: "vkCreateImage", id: 7, imageType: 1, format: 41, extent: { width: W, height: H, depth: 1 }, mipLevels: 2, arrayLayers: 1, samples: 1, tiling: 1, usage: 0x3, linearBuffer: 8 });
	} catch (e) {
		refused = `${e.result} ${e.message}`;
	}
	check(`${label} linear images: two mip levels refused with VK_ERROR_FORMAT_NOT_SUPPORTED`, refused.startsWith("-11 ") && /one level/.test(refused), refused);
	check(`${label} linear images: device not lost`, !cl.lost, cl.lost);
	cl.conn.close();
}

// --- formats kept in a wider one (js/core/vk-formats.ts widen): R8_SRGB and
// R8G8_SRGB as RGBA8, 16-bit UNORM as 32-bit floats: the app's bytes back
// after an upload with unaligned rows, sampled values, clears, and copies
// with a format of the same texel size
async function widened(renderer, label, shaderBytes) {
	const W = 5, H = 3, ROW = 7;
	const srgb = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
	const probe = new Client(renderer);
	const h = (await probe.req({ op: "hello", version: 1, subgroupSize: 0 })).json;
	probe.conn.close();
	// VkFormat, channels, bytes a channel, a format of the same texel size
	for (const [fmt, n, size, other] of [[15, 1, 1, 9], [22, 2, 1, 16], [70, 1, 2, 74], [77, 2, 2, 37], [91, 4, 2, 97]]) {
		const caps = h.formats[fmt] || 0;
		if (size === 2 && !(caps & 1)) {
			check(`${label} VkFormat ${fmt}: no image caps without WebGPU's 16-bit norm formats`, !(caps & ~64), String(caps));
			continue;
		}
		check(`${label} VkFormat ${fmt}: sampled and filtered, colour and storage only for 16-bit UNORM`, (caps & 3) === 3 && !!(caps & 4) === (size === 2) && !!(caps & 32) === (size === 2) && !(caps & 128), String(caps));
		const bpb = n * size, max = size === 2 ? 65535 : 255;
		const OFF = 3 * bpb;
		const cl = new Client(renderer);
		cl.chunky = false;
		await cl.req({ op: "hello", version: 1, subgroupSize: 0 });
		const total = OFF + ROW * bpb * H + 4;
		const src = Uint8Array.from({ length: total }, (_, i) => (i * 73 + 41) & 255);
		const sub = { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 };
		const zero = { x: 0, y: 0, z: 0 };
		const extent = { width: W, height: H, depth: 1 };
		const region = { bufferOffset: OFF, bufferRowLength: ROW, bufferImageHeight: 0, imageSubresource: sub, imageOffset: zero, imageExtent: extent };
		const image = (id, format, usage) => cl.post({ op: "vkCreateImage", id, imageType: 1, format, extent, mipLevels: 1, arrayLayers: 1, samples: 1, usage });
		const up = (dstImage) => ({ c: "vkCmdCopyBufferToImage", srcBuffer: 1, dstImage, dstImageLayout: 7, regions: [region] });
		const down = (srcImage, dstBuffer) => ({ c: "vkCmdCopyImageToBuffer", srcImage, srcImageLayout: 6, dstBuffer, regions: [region] });
		const copy = (srcImage, dstImage) => ({ c: "vkCmdCopyImage", srcImage, srcImageLayout: 6, dstImage, dstImageLayout: 7, regions: [{ srcSubresource: sub, srcOffset: zero, dstSubresource: sub, dstOffset: zero, extent }] });
		cl.post({ op: "vkCreateBuffer", id: 1, size: total, usage: 0x3 });
		cl.post({ op: "writeBuffer", buffer: 1, offset: 0 }, src);
		for (const id of [2, 3, 4, 5]) {
			cl.post({ op: "vkCreateBuffer", id, size: total, usage: 0x3 });
			cl.post({ op: "writeBuffer", buffer: id, offset: 0 }, new Uint8Array(total).fill(0xee));
		}
		cl.post({ op: "vkCreateBuffer", id: 6, size: 48, usage: 0x23 });
		image(10, fmt, 0x7);
		image(11, other, 0x3);
		image(12, fmt, 0x7);
		image(13, fmt, size === 2 ? 0x13 : 0x3); // a 16-bit one as an attachment: WebGPU's own format
		cl.post({ op: "vkCreateImageView", id: 14, image: 10, viewType: 1, format: fmt, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateSampler", id: 15, magFilter: 1, minFilter: 1, addressModeU: 2, addressModeV: 2 });
		cl.post({ op: "vkCreateShaderModule", id: 16 }, shaderBytes("texels.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 17, bindings: [{ binding: 0, descriptorType: 1, descriptorCount: 1, stageFlags: 0x20 }, { binding: 1, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 18, setLayouts: [17] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 19, layout: 17 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 19, dstBinding: 0, descriptorType: 1, imageInfo: [{ sampler: 15, imageView: 14, imageLayout: 5 }] }, { dstSet: 19, dstBinding: 1, descriptorType: 7, bufferInfo: [{ buffer: 6, offset: 0, range: -1 }] }] });
		const read = async (buffer, bytes) => (await cl.req({ op: "readBuffer", buffer, offset: 0, size: bytes })).bin.slice();
		// the texels of `from`, and 0xee between the rows
		const want = (from) => Uint8Array.from({ length: total }, (_, i) => {
			const at = i - OFF;
			return at >= 0 && Math.floor(at / (ROW * bpb)) < H && at % (ROW * bpb) < W * bpb ? from(at % bpb, i) : 0xee;
		}).join(",");
		try {
			await cl.req({ op: "vkCreateComputePipelines", id: 20, layout: 18, stage: { stage: 0x20, module: 16, pName: "main" } });
			cl.post({ op: "vkQueueSubmit", cmds: [
				up(10), down(10, 2),
				copy(10, 11), copy(11, 12), down(12, 3), // through the other format and back
				copy(10, 13), down(13, 4),
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 20 },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 18, firstSet: 0, descriptorSets: [19] },
				{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
			] });
			const same = want((_, i) => src[i]);
			const [a, b, c] = [(await read(2, total)).join(","), (await read(3, total)).join(","), (await read(4, total)).join(",")];
			check(`${label} VkFormat ${fmt}: bytes back after an upload, rows of ${ROW * bpb} bytes at ${OFF}`, a === same, `${a} (want ${same})`);
			check(`${label} VkFormat ${fmt}: copied to VkFormat ${other} and back`, b === same, b);
			check(`${label} VkFormat ${fmt}: copied to an image of the format${size === 2 ? " that can be an attachment" : ""}`, c === same, c);
			const view = new DataView(src.buffer);
			const texel = (x) => [0, 1, 2, 3].map((k) => {
				if (k >= n) return k === 3 ? 1 : 0;
				const at = OFF + x * bpb + k * size;
				return size === 2 ? view.getUint16(at, true) / max : srgb(src[at] / max);
			});
			const [t0, t1] = [texel(0), texel(1)];
			const expect = [...t0, ...t1, ...t0.map((v, k) => (v + t1[k]) / 2)];
			const got = [...new Float32Array((await read(6, 48)).buffer)];
			check(`${label} VkFormat ${fmt}: sampled, and filtered after the decode`, got.every((v, i) => Math.abs(v - expect[i]) < (size === 2 ? 1e-4 : 4e-3)), `${got.map((v) => v.toFixed(5))} (want ${expect.map((v) => v.toFixed(5))})`);
			// clears: clamped, the format's channels only
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdClearColorImage", image: 10, imageLayout: 7, color: { float32: [2, -1, 1, 0] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] },
				down(10, 5),
			] });
			const d = (await read(5, total)).join(",");
			const wd = want((k) => [255, 0, 255, 0][Math.floor(k / size)]);
			check(`${label} VkFormat ${fmt}: cleared to 2, -1, 1, 0`, d === wd, `${d} (want ${wd})`);
		} catch (e) {
			check(`${label} VkFormat ${fmt}: copies and sampling`, false, e.message);
		}
		check(`${label} VkFormat ${fmt}: device not lost`, !cl.lost, cl.lost);
		cl.conn.close();
	}
}

// --- 16-bit UNORM and sRGB formats past widened(): images WebGPU does not
// filter with linear samplers, blits, sample counts, views of other
// formats, and uploads larger than a storage binding
async function widenedUse(renderer, label, shaderBytes) {
	const sub = { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 };
	const range = { aspectMask: 1, levelCount: 1, layerCount: 1 };
	const zero = { x: 0, y: 0, z: 0 };
	const start = async (r = renderer) => {
		const cl = new Client(r);
		cl.chunky = false;
		cl.formats = (await cl.req({ op: "hello", version: 1, subgroupSize: 0 })).json.formats;
		cl.image = (id, format, w, h, usage, more = {}) => {
			cl.post({ op: "vkCreateImage", id, imageType: 1, format, extent: { width: w, height: h, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage, ...more });
			cl.post({ op: "vkCreateImageView", id: id + 1, image: id, viewType: 1, format, subresourceRange: { ...range, aspectMask: format === 126 ? 2 : 1 } });
		};
		return cl;
	};
	const region = (w, h) => ({ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: sub, imageOffset: zero, imageExtent: { width: w, height: h, depth: 1 } });
	const caps = (await start()).formats;
	const norm16 = (caps[91] & 5) === 5;

	// a linear sampler on an image WebGPU does not filter: nearest. A 16-bit
	// UNORM attachment on a GPU, depth elsewhere (one value: the layouts only)
	{
		const cl = await start();
		const fmt = norm16 ? 91 : 126;
		cl.image(10, fmt, 2, 1, norm16 ? 0x17 : 0x7);
		cl.image(12, 37, 2, 1, 0x7);
		cl.post({ op: "vkCreateBuffer", id: 1, size: 64, usage: 0x3 });
		cl.post({ op: "writeBuffer", buffer: 1, offset: 0 }, norm16 ? u8(new Uint16Array([0, 0, 0, 65535, 65535, 65535, 65535, 65535])) : new Uint8Array(16));
		cl.post({ op: "vkCreateBuffer", id: 2, size: 8, usage: 0x3 });
		cl.post({ op: "writeBuffer", buffer: 2, offset: 0 }, new Uint8Array([0, 0, 0, 255, 255, 255, 255, 255]));
		cl.post({ op: "vkCreateBuffer", id: 3, size: 48, usage: 0x23 });
		cl.post({ op: "vkCreateBuffer", id: 4, size: 48, usage: 0x23 });
		// two samplers alike: only the one that samples the 16-bit image reads as nearest
		for (const id of [15, 16]) cl.post({ op: "vkCreateSampler", id, magFilter: 1, minFilter: 1, mipmapMode: 1, addressModeU: 2, addressModeV: 2, anisotropyEnable: 1, maxAnisotropy: 8 });
		cl.post({ op: "vkCreateShaderModule", id: 20 }, shaderBytes("texels.comp"));
		cl.post({ op: "vkCreateShaderModule", id: 21 }, shaderBytes("septex.comp"));
		const layout = (id, types) => {
			cl.post({ op: "vkCreateDescriptorSetLayout", id, bindings: types.map((descriptorType, binding) => ({ binding, descriptorType, descriptorCount: 1, stageFlags: 0x20 })) });
			cl.post({ op: "vkCreatePipelineLayout", id: id + 1, setLayouts: [id] });
			cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: id + 2, layout: id }] });
		};
		layout(30, [1, 7]);
		layout(40, [2, 2, 2, 0, 0, 7]);
		const write = (dstSet, dstBinding, descriptorType, info) => ({ dstSet, dstBinding, descriptorType, ...(descriptorType === 7 ? { bufferInfo: [{ buffer: info, offset: 0, range: -1 }] } : { imageInfo: [info] }) });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
			write(32, 0, 1, { sampler: 15, imageView: 11 }), write(32, 1, 7, 3),
			write(42, 0, 2, { imageView: 11 }), write(42, 1, 2, { imageView: 13 }), write(42, 2, 2, { imageView: 13 }), write(42, 3, 0, { sampler: 15 }), write(42, 4, 0, { sampler: 16 }), write(42, 5, 7, 4),
		] });
		const vec = async (buffer) => [...new Float32Array((await cl.req({ op: "readBuffer", buffer, offset: 0, size: 48 })).bin.slice().buffer)];
		try {
			const run = (pipeline, l, set) => [
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: l, firstSet: 0, descriptorSets: [set] },
				{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
			];
			await cl.req({ op: "vkCreateComputePipelines", id: 50, layout: 31, stage: { stage: 0x20, module: 20, pName: "main" } });
			await cl.req({ op: "vkCreateComputePipelines", id: 51, layout: 41, stage: { stage: 0x20, module: 21, pName: "main" } });
			cl.post({ op: "vkQueueSubmit", cmds: [
				norm16 ? { c: "vkCmdCopyBufferToImage", srcBuffer: 1, dstImage: 10, regions: [region(2, 1)] } : { c: "vkCmdClearDepthStencilImage", image: 10, depthStencil: { depth: 1, stencil: 0 }, ranges: [{ ...range, aspectMask: 2 }] },
				{ c: "vkCmdCopyBufferToImage", srcBuffer: 2, dstImage: 12, regions: [region(2, 1)] },
				...run(50, 31, 32),
				...run(51, 41, 42),
			] });
			const [one, sep] = [await vec(3), await vec(4)];
			const whole = (v) => v === 0 || v === 1;
			check(`${label} a linear sampler on ${norm16 ? "a 16-bit UNORM attachment" : "a depth image"}, combined: nearest`, whole(one[8]) && !cl.lost, `${one.slice(8)}; lost ${cl.lost}`);
			check(`${label} the same with textures and samplers apart: nearest for the sampler's textures, linear with the other sampler`, whole(sep[0]) && whole(sep[4]) && Math.abs(sep[8] - 0.5) < 0.01 && !cl.lost, `${sep}; lost ${cl.lost}`);
		} catch (e) {
			check(`${label} linear samplers on an image WebGPU does not filter`, false, e.message);
		}
		cl.conn.close();
	}

	// views of another format: refused at their first use, named; harmless unused
	for (const [img, view, usage] of [[9, 15, 0x6], [16, 22, 0x6], [15, 13, 0x6], ...(norm16 ? [[74, 70, 0x6], [83, 77, 0x6], [91, 97, 0x6], [91, 97, 0x16]] : [])]) {
		const cl = await start();
		cl.image(10, img, 4, 4, usage);
		cl.post({ op: "vkCreateImageView", id: 12, image: 10, viewType: 1, format: view, subresourceRange: range });
		await cl.req({ op: "sync" }).catch(() => {});
		const unused = !cl.lost;
		cl.post({ op: "vkCreateSampler", id: 15 });
		cl.post({ op: "vkCreateBuffer", id: 3, size: 48, usage: 0x23 });
		cl.post({ op: "vkCreateShaderModule", id: 20 }, shaderBytes("texels.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 30, bindings: [{ binding: 0, descriptorType: 1, descriptorCount: 1, stageFlags: 0x20 }, { binding: 1, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 31, setLayouts: [30] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 32, layout: 30 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 32, dstBinding: 0, descriptorType: 1, imageInfo: [{ sampler: 15, imageView: 12 }] }, { dstSet: 32, dstBinding: 1, descriptorType: 7, bufferInfo: [{ buffer: 3, offset: 0, range: -1 }] }] });
		let err = "";
		try {
			await cl.req({ op: "vkCreateComputePipelines", id: 50, layout: 31, stage: { stage: 0x20, module: 20, pName: "main" } });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 50 },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 31, firstSet: 0, descriptorSets: [32] },
				{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
			] });
			await cl.req({ op: "sync" });
		} catch (e) {
			err = e.message;
		}
		check(`${label} a view of VkFormat ${view} of an image of VkFormat ${img} (usage ${usage}): refused at its use, named`, unused && cl.lost?.includes(`a view of VkFormat ${view} of a`), `unused ${unused}; lost ${cl.lost}; ${err}`);
		cl.conn.close();
	}

	// an upload and a readback larger than a storage binding: in parts. A
	// device whose limits are small, which refuses what is over them
	{
		const LIMIT = 4096;
		const over = [];
		const device = new Proxy(renderer.device, {
			get(t, k) {
				if (k === "limits") return new Proxy(t.limits, { get: (l, n) => (n === "maxStorageBufferBindingSize" ? LIMIT : l[n]) });
				const v = t[k];
				if (typeof v !== "function") return v;
				return (...a) => {
					if (k === "createBuffer" && a[0].usage & 128 && a[0].size > LIMIT && /widen/.test(a[0].label)) over.push(a[0].size);
					return v.apply(t, a);
				};
			},
		});
		const r2 = new VkRenderer({ device, adapter: renderer.adapter, shaders: fakeTranslator, log: (l) => logs.push(`[small] ${l}`) });
		const cl = await start(r2);
		const W = 37, H = 21, L = 3, ROW = 41;
		const bpb = 2, size = (H * L * ROW) * bpb;
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 22, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: L, samples: 1, usage: 0x7 });
		const src = Uint8Array.from({ length: size }, (_, i) => (i * 151 + (i >> 8) * 7) & 255);
		for (const id of [1, 2]) cl.post({ op: "vkCreateBuffer", id, size, usage: 0x3 });
		cl.post({ op: "writeBuffer", buffer: 1, offset: 0 }, src);
		cl.post({ op: "writeBuffer", buffer: 2, offset: 0 }, new Uint8Array(size).fill(0xee));
		const regions = [{ ...region(W, H), bufferRowLength: ROW, imageSubresource: { ...sub, layerCount: L } }];
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdCopyBufferToImage", srcBuffer: 1, dstImage: 10, regions }, { c: "vkCmdCopyImageToBuffer", srcImage: 10, dstBuffer: 2, regions }] });
		const got = await cl.req({ op: "readBuffer", buffer: 2, offset: 0, size }).then((r) => r.bin, () => new Uint8Array(size));
		const bad = got.findIndex((v, i) => v !== (i % (ROW * bpb) < W * bpb ? src[i] : 0xee));
		check(`${label} R8G8_SRGB: copies over maxStorageBufferBindingSize go in parts within it`, bad < 0 && !over.length && !cl.lost, `first wrong byte ${bad}; buffers over ${LIMIT}: ${over}; lost ${cl.lost}`);
		cl.conn.close();
	}

	if (!norm16) return;
	for (const [fmt, n] of [[70, 1], [77, 2], [91, 4]]) {
		// blits from a float image: clamped and rounded as the format's own texels, seen by a sampler (a second blit, to floats)
		for (const usage of [0x7, 0x17]) {
			const cl = await start();
			cl.image(10, 97, 4, 4, 0x3);
			cl.image(12, fmt, 8, 8, usage);
			cl.image(14, 109, 4, 4, 0x3);
			cl.post({ op: "vkCreateBuffer", id: 1, size: 256, usage: 0x3 });
			const blit = (srcImage, s, dstImage, d) => ({ c: "vkCmdBlitImage", srcImage, dstImage, filter: 0, regions: [{ srcSubresource: sub, srcOffsets: [zero, { x: s, y: s, z: 1 }], dstSubresource: sub, dstOffsets: [zero, { x: d, y: d, z: 1 }] }] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdClearColorImage", image: 10, color: { float32: [5, -1, 0.25, 1] }, ranges: [range] },
				blit(10, 4, 12, 8),
				blit(12, 8, 14, 4),
				{ c: "vkCmdCopyImageToBuffer", srcImage: 14, dstBuffer: 1, regions: [region(4, 4)] },
			] });
			const got = await cl.req({ op: "readBuffer", buffer: 1, offset: 0, size: 256 }).then((r) => [...new Float32Array(r.bin.slice().buffer)].slice(0, 4), (e) => [e.message]);
			const want = [1, 0, 16384 / 65535, 1].map((v, k) => (k < n ? v : k === 3 ? 1 : 0));
			check(`${label} VkFormat ${fmt}${usage & 0x10 ? " as an attachment" : ""}: a blit of 5, -1, 0.25, 1 is clamped and rounded`, got.length === 4 && got.every((v, k) => Math.abs(v - want[k]) < 1e-6) && !cl.lost, `${got} (want ${want}); lost ${cl.lost}`);
			cl.conn.close();
		}
		// one sample only: WebGPU resolves none
		const cl = await start();
		const err = await cl.req({ op: "vkCreateImage", id: 10, imageType: 1, format: fmt, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 4, usage: 0x10 }).then(() => undefined, (e) => e);
		check(`${label} VkFormat ${fmt}: one sample only (caps bit 256), an image of 4 refused with VK_ERROR_FORMAT_NOT_SUPPORTED`, caps[fmt] & 256 && !(caps[37] & 256) && err?.result === -11, `caps ${caps[fmt]}; ${err?.message ?? "created"}`);
		cl.conn.close();
	}
}

// --- layered render passes past layered(): a partial render area, occlusion
// queries over several layers, a multisampled one, and a vertex module with several entry points
async function layeredPasses(renderer, label, shaderBytes) {
	const W = 16, H = 16, N = 4;
	const full = { offset: { x: 0, y: 0 }, extent: { width: W, height: H } };
	const all = { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: N };
	const BLUE = "0,0,255,255", GREEN = "0,255,0,255";
	const near = (got, want) => got.split(",").every((v, i) => Math.abs(Number(v) - want[i]) <= 1);
	// image 11, render pass 6, framebuffer 13; pipelines 10 (layers 1 and up) and 9 (layer 0)
	const setup = async () => {
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateImage", id: 11, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: N, samples: 1, usage: 0x10 | 0x3 });
		cl.post({ op: "vkCreateImageView", id: 12, image: 11, viewType: 5, format: 37, subresourceRange: all });
		cl.post({ op: "vkCreateRenderPass", id: 6, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 6, attachments: [12], width: W, height: H, layers: N });
		cl.post({ op: "vkCreateBuffer", id: 14, size: W * H * 4 * N, usage: 0x2 });
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("layervs.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("layer.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 3 }, shaderBytes("layer.frag"));
		cl.post({ op: "vkCreatePipelineLayout", id: 5, setLayouts: [], pushConstantRanges: [] });
		for (const [id, module] of [[10, 1], [9, 2]])
			await cl.req({
				op: "vkCreateGraphicsPipelines", id, layout: 5, renderPass: 6, subpass: 0,
				stages: [{ stage: 1, module, pName: "main" }, { stage: 0x10, module: 3, pName: "main" }],
				vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
				viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [full] }, dynamicState: { dynamicStates: [1] },
				colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			});
		return cl;
	};
	const begin = (renderArea = full) => ({ c: "vkCmdBeginRenderPass", renderPass: 6, framebuffer: 13, renderArea, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] });
	const end = { c: "vkCmdEndRenderPass" };
	const draw = (pipeline, instanceCount) => [{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline }, { c: "vkCmdDraw", vertexCount: 3, instanceCount, firstVertex: 0, firstInstance: 0 }];
	const scissor = (r) => ({ c: "vkCmdSetScissor", firstScissor: 0, scissors: [r] });
	const down = { c: "vkCmdCopyImageToBuffer", srcImage: 11, srcImageLayout: 6, dstBuffer: 14, regions: [{ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: N }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: H, depth: 1 } }] };
	const green = { c: "vkCmdClearColorImage", image: 11, color: { float32: [0, 1, 0, 1] }, ranges: [all] };
	// each layer's texel at (x, y)
	const texels = async (cl, ...at) => {
		try {
			const o = (await cl.req({ op: "readBuffer", buffer: 14, offset: 0, size: W * H * 4 * N })).bin;
			return at.map(([x, y]) => Array.from({ length: N }, (_, l) => [...o.subarray(((l * H + y) * W + x) * 4, ((l * H + y) * W + x) * 4 + 4)].join(",")));
		} catch (e) {
			return at.map(() => [e.message]);
		}
	};
	{
		const area = { offset: { x: 4, y: 4 }, extent: { width: 8, height: 8 } };
		const cl = await setup();
		cl.post({ op: "vkQueueSubmit", cmds: [green, begin(area), scissor(area), ...draw(10, 2), end, down] });
		const [inside, edge, out] = await texels(cl, [8, 8], [11, 11], [12, 12]);
		const ok = (t) => t[0] === BLUE && near(t[1], [64, 128, 0, 255]) && near(t[2], [128, 128, 0, 255]) && t[3] === BLUE;
		check(`${label} layered render pass over a partial render area: each layer cleared inside it only`, ok(inside) && ok(edge) && out.every((v) => v === GREEN) && !cl.lost, `inside ${inside.join(" | ")}; outside ${out.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// queries over layers: one of a draw to layers 1 and 2 of 4 (its last part counts nothing), one of
		// a draw to layer 0 after it, one of nothing, one begun and ended with a layered draw between
		// fragments of layer 0, and one of a draw outside the scissor
		const cl = await setup();
		cl.post({ op: "vkCreateQueryPool", id: 30, queryType: 0, queryCount: 5 });
		cl.post({ op: "vkCreateBuffer", id: 31, size: 5 * 16, usage: 0x2 });
		const q = (query, ...cmds) => [{ c: "vkCmdBeginQuery", queryPool: 30, query, flags: 0 }, ...cmds.flat(), { c: "vkCmdEndQuery", queryPool: 30, query }];
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdResetQueryPool", queryPool: 30, firstQuery: 0, queryCount: 5 },
			begin(), scissor(full), ...q(0, draw(10, 2)), ...q(1, draw(9, 1)), ...q(2), ...q(3, draw(9, 1), draw(10, 2)),
			scissor({ offset: { x: 0, y: 0 }, extent: { width: 0, height: 0 } }), ...q(4, draw(10, 2)), end,
			{ c: "vkCmdCopyQueryPoolResults", queryPool: 30, firstQuery: 0, queryCount: 5, dstBuffer: 31, dstOffset: 0, stride: 16, flags: 1 | 4 },
			down,
		] });
		let got = "", copied = "";
		try {
			const r = await cl.req({ op: "getQueryPoolResults", queryPool: 30, firstQuery: 0, queryCount: 5 });
			got = [...new BigUint64Array(r.bin.slice().buffer)].join();
			copied = [...new BigUint64Array((await cl.req({ op: "readBuffer", buffer: 31, offset: 0, size: 80 })).bin.slice().buffer)].map((v, i) => (i & 1 ? v : v ? 1 : 0)).join();
		} catch (e) {
			got = e.message;
		}
		const [mid] = await texels(cl, [8, 8]);
		const drawn = near(mid[0], [0, 128, 0, 255]) && near(mid[1], [64, 128, 0, 255]) && near(mid[2], [128, 128, 0, 255]) && mid[3] === BLUE;
		check(`${label} occlusion queries of draws to several layers: the layers' counts added`, got === "1,1,0,1,0" && copied === "1,1,1,1,0,1,1,1,0,1" && drawn && !cl.lost, `${got}; copied ${copied}; ${mid.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// queries begun and ended outside render passes (vkd3d): over a layered pass, over two passes of
		// which the first draws, over a pass that draws nothing, over no pass, and one inside a pass after them
		const cl = await setup();
		cl.post({ op: "vkCreateQueryPool", id: 30, queryType: 0, queryCount: 5 });
		const q = (query, ...cmds) => [{ c: "vkCmdBeginQuery", queryPool: 30, query, flags: 0 }, ...cmds.flat(), { c: "vkCmdEndQuery", queryPool: 30, query }];
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdResetQueryPool", queryPool: 30, firstQuery: 0, queryCount: 5 },
			scissor(full), ...q(0, [begin(), ...draw(10, 2), end]), ...q(1, [begin(), ...draw(9, 1), end], [begin(), end]), ...q(2, [begin(), end]), ...q(3),
			begin(), ...q(4, draw(9, 1)), ...draw(10, 2), end, down,
		] });
		let got = "";
		try {
			got = [...new BigUint64Array((await cl.req({ op: "getQueryPoolResults", queryPool: 30, firstQuery: 0, queryCount: 5 })).bin.slice().buffer)].join();
		} catch (e) {
			got = e.message;
		}
		const [mid] = await texels(cl, [8, 8]);
		const drawn = near(mid[0], [0, 128, 0, 255]) && near(mid[1], [64, 128, 0, 255]) && near(mid[2], [128, 128, 0, 255]) && mid[3] === BLUE;
		check(`${label} occlusion queries begun outside render passes: every pass between begin and end counted`, got === "1,1,0,0,1" && drawn && !cl.lost, `${got}; ${mid.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// WebGPU has no multisampled array textures: the image is refused at its first use, named
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateImage", id: 11, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: N, samples: 4, usage: 0x10 });
		cl.post({ op: "vkCreateImageView", id: 12, image: 11, viewType: 5, format: 37, subresourceRange: all });
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdBeginRendering", renderArea: full, layerCount: N, colorAttachments: [{ imageView: 12, loadOp: 1, storeOp: 0 }] }, { c: "vkCmdEndRendering" }] });
		await cl.req({ op: "sync" }).catch(() => {});
		check(`${label} a 4x image of several layers: device lost at its first use, named`, /failed at its creation.*no multisampled array textures/.test(cl.lost), `lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// a second vertex entry point, "other", that writes gl_PerVertex only: it has no layer
		const src = shaderBytes("layervs.vert").slice();
		const w = [...new Uint32Array(src.buffer, 0, src.length >> 2)];
		const ops = [];
		for (let i = 5; i < w.length; i += w[i] >>> 16) ops.push([w[i] & 0xffff, i]);
		const at = (op, f = () => true) => ops.find(([o, i]) => o === op && f(i))[1];
		const position = w[at(72, (i) => w[i + 3] === 11 && w[i + 4] === 0) + 1]; // the struct of BuiltIn Position
		const pointer = w[at(32, (i) => w[i + 2] === 3 && w[i + 3] === position) + 1];
		const out = w[at(59, (i) => w[i + 1] === pointer) + 2];
		const [ep, fn] = [at(15), at(54)];
		const id = w[3];
		w[3] += 2;
		const words = [...w.slice(0, ep), (6 << 16) | 15, 0, id, 0x6568746f, 0x72, out, ...w.slice(ep), (5 << 16) | 54, w[fn + 1], id, 0, w[fn + 4], (2 << 16) | 248, id + 1, (1 << 16) | 253, (1 << 16) | 56];
		const cl = await setup();
		cl.post({ op: "vkCreateShaderModule", id: 40 }, u8(new Uint32Array(words)));
		const make = (pid, name) =>
			cl.req({
				op: "vkCreateGraphicsPipelines", id: pid, layout: 5, renderPass: 6, subpass: 0,
				stages: [{ stage: 1, module: 40, name }],
				vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
				viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [full] }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			}).then(() => "", (e) => e.message);
		const errs = [await make(41, "other"), await make(42, "main")];
		const layerOut = [41, 42].map((i) => cl.conn.objs.get(i)?.layerOut);
		check(`${label} a vertex module with two entry points: only the one that writes gl_Layer picks the layer`, errs.join("") === "" && layerOut.join() === "false,true" && !cl.lost, `errors "${errs.join('", "')}"; layerOut ${layerOut}; lost ${cl.lost}`);
		// a module without gl_Layer is searched for it once
		let reads = 0;
		const code = cl.conn.objs.get(2).code;
		const buffer = code.buffer;
		Object.defineProperty(code, "buffer", { get: () => (reads++, buffer) });
		const pipe = (pid) => cl.req({
			op: "vkCreateGraphicsPipelines", id: pid, layout: 5, renderPass: 6, subpass: 0,
			stages: [{ stage: 1, module: 2, pName: "main" }, { stage: 0x10, module: 3, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [full] }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		});
		const again = await pipe(43).then(() => "", (e) => e.message);
		check(`${label} a vertex module without gl_Layer is not searched again at the next pipeline`, again === "" && reads === 0, `${reads} reads of its SPIR-V; ${again}`);
		cl.conn.close();
	}
}

// --- indirect arguments in a buffer the same dispatch or render pass binds
// writable (one usage scope in WebGPU): read from copies
async function indirectWritable(renderer, label, shaderBytes) {
	{
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("dispind.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2] });
		const perr = await cl.req({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } }).then(() => "", (e) => e.message);
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }] });
		cl.post({ op: "vkCreateBuffer", id: 6, size: 32, usage: 0x20 | 0x100 | 0x2 | 0x1 });
		cl.post({ op: "writeBuffer", buffer: 6, offset: 0 }, u8(new Uint32Array([3, 2, 1, 0, 0, 0, 0, 0])));
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 6, offset: 0, range: -1 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [5] },
			{ c: "vkCmdDispatchIndirect", buffer: 6, offset: 0 },
			{ c: "vkCmdDispatchIndirect", buffer: 6, offset: 0 },
		] });
		let got = perr;
		try {
			if (!got) got = [...new Uint32Array((await cl.req({ op: "readBuffer", buffer: 6, offset: 0, size: 20 })).bin.slice().buffer)].join(",");
		} catch (e) {
			got = e.message;
		}
		check(`${label} indirect dispatches whose arguments the dispatch binds writable: 2 x 3x2x1 workgroups`, got === "3,2,1,0,12" && !cl.lost, `${got} (want 3,2,1,0,12); lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// an indirect draw whose record (at 16) lies in the buffer its fragment stage writes (at 0), in a pass without attachments
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("fs.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("noatt.frag"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 3, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x10 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 4, setLayouts: [3] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 3 }] });
		cl.post({ op: "vkCreateBuffer", id: 6, size: 32, usage: 0x20 | 0x100 | 0x2 | 0x1 });
		cl.post({ op: "writeBuffer", buffer: 6, offset: 0 }, u8(new Uint32Array([0, 0, 0, 0, 3, 1, 0, 0])));
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 6, offset: 0, range: -1 }] }] });
		cl.post({ op: "vkCreateRenderPass", id: 7, attachments: [], subpasses: [{ colorAttachments: [] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 8, renderPass: 7, attachments: [], width: 8, height: 4, layers: 1 });
		const perr = await cl.req({
			op: "vkCreateGraphicsPipelines", id: 9, layout: 4, renderPass: 7, subpass: 0,
			stages: [{ stage: 1, module: 1, pName: "main" }, { stage: 0x10, module: 2, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: 8, height: 4, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: 8, height: 4 } }] },
			colorBlendState: { attachments: [] },
		}).then(() => "", (e) => e.message);
		const c0 = renderer.stats.indirectCopies;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 7, framebuffer: 8, renderArea: { offset: { x: 0, y: 0 }, extent: { width: 8, height: 4 } }, clearValues: [] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 9 },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: 4, firstSet: 0, descriptorSets: [5] },
			{ c: "vkCmdDrawIndirect", buffer: 6, offset: 16, drawCount: 1, stride: 16 },
			{ c: "vkCmdEndRenderPass" },
		] });
		let got = perr;
		try {
			if (!got) got = [...new Uint32Array((await cl.req({ op: "readBuffer", buffer: 6, offset: 0, size: 12 })).bin.slice().buffer)].join(",");
		} catch (e) {
			got = e.message;
		}
		const copies = renderer.stats.indirectCopies - c0;
		check(`${label} an indirect draw whose record its fragment stage's buffer holds: drawn from a copy`, got === "32,7,3" && copies === 1 && !cl.lost, `${got} (want 32,7,3); ${copies} copies; lost ${cl.lost}`);
		cl.conn.close();
	}
}

// --- subpasses without attachments (Vulkan allows them; WebGPU wants one):
// draws that only write storage, into a scratch colour target of the
// render area's size and the pipeline's sample count
async function attachmentless(renderer, label, shaderBytes) {
	const setup = () => {
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("fs.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("noatt.frag"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 3, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x10 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 4, setLayouts: [3] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 3 }] });
		cl.post({ op: "vkCreateBuffer", id: 6, size: 16, usage: 0x20 | 0x2 | 0x1 });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 6, offset: 0, range: -1 }] }] });
		return cl;
	};
	const pipeline = (cl, id, W, H, extra) =>
		cl.req({
			op: "vkCreateGraphicsPipelines", id, layout: 4, subpass: 0,
			stages: [{ stage: 1, module: 1, pName: "main" }, { stage: 0x10, module: 2, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			colorBlendState: { attachments: [] },
			...extra,
		}).then(() => undefined, (e) => e.message);
	const count = async (cl, cmds) => {
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdFillBuffer", dstBuffer: 6, dstOffset: 0, size: 16, data: 0 }, ...cmds] });
		try {
			const b = (await cl.req({ op: "readBuffer", buffer: 6, offset: 0, size: 12 })).bin;
			return [...new Uint32Array(b.slice().buffer)].join(",");
		} catch (e) {
			return e.message;
		}
	};
	const draw = [
		{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: 4, firstSet: 0, descriptorSets: [5] },
		{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
	];
	// a render pass of no attachments, 8x4, single-sampled and with 4 samples (a fragment per pixel either way)
	for (const samples of [1, 4]) {
		const cl = setup();
		cl.post({ op: "vkCreateRenderPass", id: 7, attachments: [], subpasses: [{ colorAttachments: [] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 8, renderPass: 7, attachments: [], width: 8, height: 4, layers: 1 });
		const perr = await pipeline(cl, 9, 8, 4, { renderPass: 7, multisampleState: { rasterizationSamples: 1 } });
		const got = perr ?? (await count(cl, [
			{ c: "vkCmdBeginRenderPass", renderPass: 7, framebuffer: 8, renderArea: { offset: { x: 0, y: 0 }, extent: { width: 8, height: 4 } }, clearValues: [] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 9 },
			...draw,
			{ c: "vkCmdEndRenderPass" },
		]));
		check(`${label} render pass without attachments (8x4, ${samples} sample${samples > 1 ? "s" : ""}): the fragment stage's storage writes`, got === "32,7,3" && !cl.lost, `${got} (want 32,7,3); lost ${cl.lost}`);
		cl.conn.close();
	}
	// an empty render pass of no attachments (UE 5.0 begins and ends one)
	{
		const cl = setup();
		cl.post({ op: "vkCreateRenderPass", id: 7, attachments: [], subpasses: [{ colorAttachments: [] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 8, renderPass: 7, attachments: [], width: 160, height: 90, layers: 1 });
		const got = await count(cl, [
			{ c: "vkCmdBeginRenderPass", renderPass: 7, framebuffer: 8, renderArea: { offset: { x: 0, y: 0 }, extent: { width: 160, height: 90 } }, clearValues: [] },
			{ c: "vkCmdEndRenderPass" },
		]);
		check(`${label} empty render pass without attachments`, got === "0,0,0" && !cl.lost, `${got}; lost ${cl.lost}`);
		cl.conn.close();
	}
	// dynamic rendering of no attachments over a 6x5 render area
	{
		const cl = setup();
		const perr = await pipeline(cl, 9, 6, 5, { renderPass: 0, rendering: { viewMask: 0, colorAttachmentFormats: [], depthAttachmentFormat: 0, stencilAttachmentFormat: 0 } });
		const got = perr ?? (await count(cl, [
			{ c: "vkCmdBeginRendering", renderArea: { offset: { x: 0, y: 0 }, extent: { width: 6, height: 5 } }, layerCount: 1, viewMask: 0, colorAttachments: [] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 9 },
			...draw,
			{ c: "vkCmdEndRendering" },
		]));
		check(`${label} dynamic rendering without attachments (6x5): the fragment stage's storage writes`, got === "30,5,4" && !cl.lost, `${got} (want 30,5,4); lost ${cl.lost}`);
		cl.conn.close();
	}
	// subpass 0 clears a colour attachment, subpass 1 has none and draws
	{
		const cl = setup();
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: 8, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 7, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }, { colorAttachments: [] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 8, renderPass: 7, attachments: [11], width: 8, height: 4, layers: 1 });
		const perr = await pipeline(cl, 9, 8, 4, { renderPass: 7, subpass: 1 });
		cl.post({ op: "vkCreateBuffer", id: 12, size: 4, usage: 0x2 });
		const got = perr ?? (await count(cl, [
			{ c: "vkCmdBeginRenderPass", renderPass: 7, framebuffer: 8, renderArea: { offset: { x: 0, y: 0 }, extent: { width: 8, height: 4 } }, clearValues: [{ color: { float32: [0, 1, 0, 1] } }] },
			{ c: "vkCmdNextSubpass", contents: 0 },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 9 },
			...draw,
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 10, srcImageLayout: 6, dstBuffer: 12, regions: [{ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 7, y: 3, z: 0 }, imageExtent: { width: 1, height: 1, depth: 1 } }] },
		]));
		let px = "";
		try {
			px = [...(await cl.req({ op: "readBuffer", buffer: 12, offset: 0, size: 4 })).bin].join(",");
		} catch (e) {
			px = e.message;
		}
		check(`${label} second subpass without attachments: its storage writes, the first subpass's clear kept`, got === "32,7,3" && px === "0,255,0,255" && !cl.lost, `${got} (want 32,7,3); pixel ${px}; lost ${cl.lost}`);
		cl.conn.close();
	}
}

// --- layered rendering (js/core/vk-layer.ts): a pass-through geometry
// stage that only selects gl_Layer (Unreal Engine's WriteToSliceGS), a
// fragment stage reading gl_Layer, into a 2D array image and a 3D image
// through a layered framebuffer; other geometry stages refused, named
async function layered(renderer, label, shaderBytes) {
	const W = 16, H = 16;
	const BLUE = "0,0,255,255";
	// red: gl_Layer / 4, green 0.5 (127 or 128)
	const near = (got, want) => got.split(",").every((v, i) => Math.abs(Number(v) - want[i]) <= 1);
	const setup = () => {
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("layer.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("layer.geom"));
		cl.post({ op: "vkCreateShaderModule", id: 3 }, shaderBytes("layer.frag"));
		cl.post({ op: "vkCreateShaderModule", id: 4 }, shaderBytes("layerbad.geom"));
		cl.post({ op: "vkCreateShaderModule", id: 20 }, shaderBytes("layervs.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 21 }, shaderBytes("layerall.geom"));
		cl.post({ op: "vkCreateShaderModule", id: 22 }, shaderBytes("layerall.frag"));
		cl.post({ op: "vkCreatePipelineLayout", id: 5, setLayouts: [], pushConstantRanges: [] });
		cl.post({ op: "vkCreateRenderPass", id: 6, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
		return cl;
	};
	const pipeline = (cl, id, geom, vert = 1, frag = 3) =>
		cl.req({
			op: "vkCreateGraphicsPipelines", id, layout: 5, renderPass: 6, subpass: 0,
			stages: [{ stage: 1, module: vert, pName: "main" }, ...(geom ? [{ stage: 0x8, module: geom, pName: "main" }] : []), { stage: 0x10, module: frag, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		}).then(() => undefined, (e) => e);
	// draws `instances` triangles (layers 1 to instances) into an image of `n` layers or slices, read back
	const run = async (cl, is3D, n, geom, instances, vert, frag) => {
		const perr = await pipeline(cl, 10, geom, vert, frag);
		if (perr) return { err: perr.message };
		cl.post({ op: "vkCreateImage", id: 11, flags: is3D ? 0x20 : 0, imageType: is3D ? 2 : 1, format: 37, extent: { width: W, height: H, depth: is3D ? n : 1 }, mipLevels: 1, arrayLayers: is3D ? 1 : n, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 12, image: 11, viewType: 5, format: 37, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: n } });
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 6, attachments: [12], width: W, height: H, layers: n });
		cl.post({ op: "vkCreateBuffer", id: 14, size: W * H * 4 * n, usage: 0x2 });
		const sub = { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: is3D ? 1 : n };
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 6, framebuffer: 13, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: H } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 10 },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: instances, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 11, srcImageLayout: 6, dstBuffer: 14, regions: [{ bufferOffset: 0, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: sub, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: H, depth: is3D ? n : 1 } }] },
		] });
		try {
			const o = (await cl.req({ op: "readBuffer", buffer: 14, offset: 0, size: W * H * 4 * n })).bin;
			// the centre and a corner of each layer
			const px = (l, x, y) => [...o.subarray(((l * H + y) * W + x) * 4, ((l * H + y) * W + x) * 4 + 4)].join(",");
			return { layers: Array.from({ length: n }, (_, l) => (px(l, 8, 8) === px(l, 0, 15) ? px(l, 8, 8) : `${px(l, 8, 8)} / ${px(l, 0, 15)}`)) };
		} catch (e) {
			return { err: e.message };
		}
	};
	for (const [is3D, n, what] of [[false, 4, "2D array image of 4 layers"], [true, 4, "3D image of 4 slices (a 2D array view)"]]) {
		const cl = setup();
		const r = await run(cl, is3D, n, 2, 2);
		// layers 1 and 2 drawn (red 0.25, 0.5), 0 and 3 cleared only
		const ok = !r.err && r.layers[0] === BLUE && near(r.layers[1], [64, 128, 0, 255]) && near(r.layers[2], [128, 128, 0, 255]) && r.layers[3] === BLUE;
		check(`${label} layered rendering into a ${what}: a pass-through geometry stage picks the layer, gl_Layer read, every layer cleared`, ok && !cl.lost, `${r.err ?? r.layers.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// the vertex stage writes gl_Layer (VK_EXT_shader_viewport_index_layer)
		const cl = setup();
		const h = (await cl.req({ op: "hello", version: 1, subgroupSize: 0 })).json;
		const r = await run(cl, false, 4, 0, 2, 20);
		const ok = !r.err && r.layers[0] === BLUE && near(r.layers[1], [64, 128, 0, 255]) && near(r.layers[2], [128, 128, 0, 255]) && r.layers[3] === BLUE;
		check(`${label} layered rendering: the vertex stage picks the layer (hello's vertexLayer ${h.vertexLayer})`, ok && h.vertexLayer === 1 && !cl.lost, `${r.err ?? r.layers.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// a geometry stage that sends every triangle to layers 0 to 2, which the fragment stage reads from an output of its own
		const cl = setup();
		const r = await run(cl, false, 4, 21, 1, 1, 22);
		const ok = !r.err && near(r.layers[0], [0, 128, 0, 255]) && near(r.layers[1], [64, 128, 0, 255]) && near(r.layers[2], [128, 128, 0, 255]) && r.layers[3] === BLUE;
		check(`${label} layered rendering: a geometry stage sends each triangle to layers 0 to 2 of 4`, ok && !cl.lost, `${r.err ?? r.layers.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		// no geometry stage: every primitive goes to layer 0, where gl_Layer is 0
		const cl = setup();
		const r = await run(cl, false, 3, 0, 2);
		const ok = !r.err && near(r.layers[0], [0, 128, 0, 255]) && r.layers[1] === BLUE && r.layers[2] === BLUE;
		check(`${label} layered framebuffer without a geometry stage: drawn to layer 0 (gl_Layer 0), the others cleared`, ok && !cl.lost, `${r.err ?? r.layers.join(" | ")}; lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		const cl = setup();
		const err = await pipeline(cl, 10, 4);
		check(`${label} a geometry stage that is not a pass-through: refused, named (VK_ERROR_FEATURE_NOT_PRESENT)`, /geometry stage of shader module 4: geometry shaders are unsupported.*opcode 142/.test(err?.message) && err.result === -8, err ? `${err.message} (${err.result})` : "created");
		cl.conn.close();
	}
}

// --- storage images whose access the translator derives per stage (DXC
// marks none): one binding a vertex stage reads and the fragment stage
// writes (WebGPU has no writable storage in vertex stages: refused, named),
// and an r32float image one pipeline writes and another reads in the same
// render pass (a render pass is one usage scope in WebGPU)
async function storageAcrossStages(renderer, label, shaderBytes) {
	const W = 8, H = 8;
	const cl = new Client(renderer);
	cl.chunky = false;
	await cl.req({ op: "hello", version: 1, subgroupSize: 0 });
	cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("fs.vert"));
	cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("simg.vert"));
	cl.post({ op: "vkCreateShaderModule", id: 3 }, shaderBytes("simgw.frag"));
	cl.post({ op: "vkCreateShaderModule", id: 4 }, shaderBytes("simgr.frag"));
	cl.post({ op: "vkCreateDescriptorSetLayout", id: 5, bindings: [{ binding: 0, descriptorType: 3, descriptorCount: 1, stageFlags: 0x1 | 0x10 }] });
	cl.post({ op: "vkCreatePipelineLayout", id: 6, setLayouts: [5] });
	cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
	cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
	cl.post({ op: "vkCreateImage", id: 12, imageType: 1, format: 100, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x8 | 0x1 });
	cl.post({ op: "vkCreateImageView", id: 13, image: 12, viewType: 1, format: 100, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
	cl.post({ op: "vkCreateRenderPass", id: 14, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
	cl.post({ op: "vkCreateFramebuffer", id: 15, renderPass: 14, attachments: [11], width: W, height: H, layers: 1 });
	cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 16, layout: 5 }] });
	cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 16, dstBinding: 0, descriptorType: 3, imageInfo: [{ sampler: 0, imageView: 13, imageLayout: 1 }] }] });
	const pipeline = (id, vs, fs) =>
		cl.req({
			op: "vkCreateGraphicsPipelines", id, layout: 6, renderPass: 14, subpass: 0,
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		}).then(() => "made", (e) => e.message);
	const vsfs = await pipeline(20, 2, 3);
	check(`${label} storage image read by the vertex stage and written by the fragment stage: refused, named`, /set 0 binding 0.*vertex.*fragment/.test(vsfs) && !cl.closedByHost, vsfs);
	const pw = await pipeline(21, 1, 3);
	const pr = await pipeline(22, 1, 4);
	let got = `${pw} / ${pr}`;
	if (pw === "made" && pr === "made") {
		cl.post({ op: "vkCreateBuffer", id: 30, size: 256 * H, usage: 0x2 });
		const draw = { c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 };
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 14, framebuffer: 15, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: 6, firstSet: 0, descriptorSets: [16] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 21 }, draw,
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 22 }, draw,
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 12, dstBuffer: 30, regions: [{ bufferOffset: 0, bufferRowLength: 0, imageSubresource: { aspectMask: 1, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: H, depth: 1 } }] },
		] });
		try {
			const f = new Float32Array((await cl.req({ op: "readBuffer", buffer: 30, offset: 0, size: W * H * 4 })).bin.slice().buffer);
			got = f.every((v) => v === 0.5) ? "ok" : `image ${[...f.slice(0, 4)]}`;
		} catch (e) {
			got = e.message;
		}
	}
	check(`${label} r32float storage image written by one pipeline and read by another in one render pass`, got === "ok" && !cl.lost, `${got}; lost ${cl.lost}`);
	cl.conn.close();
}

/**
 * The hello's engineName (vk/PROTOCOL.md, Amendments, "Y flip hint"): a
 * graphics pipeline is made at creation for the orientation its app is
 * expected to draw with (wgpu-hal: negative viewport heights, with
 * dynamic viewports, as wgpu does), the other is a variant made at the
 * draw that needs it; both from the module the pipeline keeps after the
 * app destroyed it. Each engine on a connection of its own.
 */
// --- input attachments their subpass also uses as attachments: framebuffer
// fetch of a colour attachment (read from a copy per draw), UE5's mobile
// renderer's depth read in a read-only layout (a read-only depth
// attachment, no copy), a read-only depth cleared at its first use, and a
// multisampled colour fetch (refused: the device is lost, the cause named)
async function framebufferFetch(renderer, label, shaderBytes) {
	const W = 64, H = 64;
	const at = (b, x, y) => [...b.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)];
	const near = (px, want) => px.every((v, i) => Math.abs(v - want[i]) <= 1);
	const vp = { viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] } };
	const setup = async (frag, extra = {}) => {
		const cl = new Client(renderer);
		cl.chunky = false;
		await cl.req({ op: "hello", version: 1, subgroupSize: 0 });
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("fs.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes(frag));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 3, bindings: [{ binding: 0, descriptorType: 10, descriptorCount: 1, stageFlags: 0x10 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 4, setLayouts: [3] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 3 }] });
		return cl;
	};
	const pipeline = (cl, id, rp, subpass, extra = {}) =>
		cl.post({
			op: "vkCreateGraphicsPipelines", id, layout: 4, renderPass: rp, subpass, ...vp,
			stages: [{ stage: 1, module: 1, pName: "main" }, { stage: 0x10, module: 2, pName: "main" }],
			vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			...extra,
		});
	const draw = { c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 };
	const bindSet = { c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: 4, firstSet: 0, descriptorSets: [5] };

	// a colour attachment read and written by three draws: each adds (0.25, 0.125) to what the last wrote
	{
		const cl = await setup("fbfetch.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x80 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 12, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0, initialLayout: 0, finalLayout: 1 }], subpasses: [{ inputAttachments: [{ attachment: 0, layout: 1 }], colorAttachments: [{ attachment: 0, layout: 1 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 0);
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 11, imageLayout: 1 }] }] });
		const c0 = renderer.stats.feedbackCopies;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw, draw, draw,
			{ c: "vkCmdEndRenderPass" },
		] });
		let px = "no frame";
		let ok = false;
		try {
			const b = (await cl.req({ op: "present", image: 10, readback: 1 })).bin;
			px = `${at(b, 1, 1)} / ${at(b, 60, 60)}`;
			ok = near(at(b, 1, 1), [192, 96, 0, 255]) && near(at(b, 60, 60), [192, 96, 0, 255]);
		} catch (e) {
			px = e.message;
		}
		const copies = renderer.stats.feedbackCopies - c0;
		check(`${label} framebuffer fetch: 3 draws read the colour attachment they write (a copy each)`, ok && copies === 3 && !cl.lost, `${px}; ${copies} copies; lost ${cl.lost}`);
		cl.conn.close();
	}

	// UE5's mobile renderer: subpass 0 writes depth, subpass 1 reads it as an input
	// attachment with the depth attachment in DEPTH_STENCIL_READ_ONLY_OPTIMAL (its
	// pipeline enables depth writes, which the read-only attachment drops)
	for (const fmt of renderer.device.features.has("depth32float-stencil8") ? [130, 126] : [126]) {
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: fmt, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 21, image: 20, viewType: 1, format: fmt, subresourceRange: { aspectMask: fmt === 130 ? 6 : 2, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImageView", id: 22, image: 20, viewType: 1, format: fmt, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass2", id: 12,
			attachments: [
				{ format: 37, samples: 1, loadOp: 1, storeOp: 0, initialLayout: 0, finalLayout: 2 },
				{ format: fmt, samples: 1, loadOp: 1, storeOp: 1, stencilLoadOp: 1, stencilStoreOp: 1, initialLayout: 0, finalLayout: 4 },
			],
			subpasses: [
				{ colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 3, aspectMask: 0 } },
				{ inputAttachments: [{ attachment: 1, layout: 4, aspectMask: 2 }], colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 4, aspectMask: 2 } },
			],
		});
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11, 21], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 1, { depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 3, stencilTestEnable: fmt === 130 ? 1 : 0, front: { failOp: 2, passOp: 2, depthFailOp: 2, compareOp: 7, compareMask: 255, writeMask: 255, reference: 1 }, back: { failOp: 2, passOp: 2, depthFailOp: 2, compareOp: 7, compareMask: 255, writeMask: 255, reference: 1 } } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 22, imageLayout: 4 }] }] });
		const c0 = renderer.stats.feedbackCopies;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass2", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, { depthStencil: { depth: 0.5, stencil: 0 } }] },
			{ c: "vkCmdNextSubpass2", contents: 0 },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw,
			{ c: "vkCmdEndRenderPass2" },
		] });
		let px = "no frame";
		let ok = false;
		try {
			const b = (await cl.req({ op: "present", image: 10, readback: 1 })).bin;
			px = `${at(b, 1, 1)} / ${at(b, 60, 60)}`;
			ok = near(at(b, 1, 1), [128, 0, 0, 255]) || near(at(b, 1, 1), [127, 0, 0, 255]);
			ok &&= at(b, 60, 60).join() === at(b, 1, 1).join();
		} catch (e) {
			px = e.message;
		}
		const copies = renderer.stats.feedbackCopies - c0;
		check(`${label} depth input attachment in a read-only depth subpass (format ${fmt}): read without a copy`, ok && copies === 0 && !cl.lost, `${px}; ${copies} copies; lost ${cl.lost}`);
		cl.conn.close();
	}

	// a pipeline without a fragment stage (UE5's mobile depth prepass) in a subpass
	// with a colour attachment: depth 0 written, the colour (write mask 0) kept;
	// then the depth read in subpass 1
	{
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 126, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 21, image: 20, viewType: 1, format: 126, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: 12,
			attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }, { format: 126, samples: 1, loadOp: 1, storeOp: 0 }],
			subpasses: [
				{ colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 3 } },
				{ inputAttachments: [{ attachment: 1, layout: 4 }], colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 4 } },
			],
		});
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11, 21], width: W, height: H, layers: 1 });
		const ds = { depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 7 } };
		pipeline(cl, 15, 12, 0, { ...ds, stages: [{ stage: 1, module: 1, pName: "main" }], colorBlendState: { attachments: [{ colorWriteMask: 0 }] } });
		pipeline(cl, 14, 12, 1, ds);
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 21, imageLayout: 4 }] }] });
		const begin = { c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, { depthStencil: { depth: 0.5, stencil: 0 } }] };
		const px = [];
		try {
			// the prepass alone (subpass 1 draws nothing): the clear colour stays
			cl.post({ op: "vkQueueSubmit", cmds: [begin, { c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 15 }, draw, { c: "vkCmdNextSubpass", contents: 0 }, { c: "vkCmdEndRenderPass" }] });
			px.push(at((await cl.req({ op: "present", image: 10, readback: 1 })).bin, 30, 30));
			cl.post({ op: "vkQueueSubmit", cmds: [
				begin, { c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 15 }, draw,
				{ c: "vkCmdNextSubpass", contents: 0 }, { c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 }, bindSet, draw,
				{ c: "vkCmdEndRenderPass" },
			] });
			px.push(at((await cl.req({ op: "present", image: 10, readback: 1 })).bin, 30, 30));
		} catch (e) {
			px.push(e.message);
		}
		const ok = px.length === 2 && near(px[0], [0, 0, 255, 255]) && near(px[1], [0, 0, 0, 255]);
		check(`${label} depth-only pipeline (no fragment stage) in a subpass with a colour attachment: depth written, colour kept`, ok && !cl.lost, `${px.join(" / ")}; lost ${cl.lost}`);
		cl.conn.close();
	}

	// a depth attachment the subpass writes (GENERAL) read by the same draws: the
	// first reads the clear (0.5) and writes 0, the second reads that 0
	{
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 126, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 21, image: 20, viewType: 1, format: 126, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: 12,
			attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }, { format: 126, samples: 1, loadOp: 1, storeOp: 0 }],
			subpasses: [{ inputAttachments: [{ attachment: 1, layout: 1 }], colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 1 } }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11, 21], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 0, { depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 7 } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 21, imageLayout: 1 }] }] });
		const c0 = renderer.stats.feedbackCopies;
		const pass = (n) => [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, { depthStencil: { depth: 0.5, stencil: 0 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, ...Array(n).fill(draw),
			{ c: "vkCmdEndRenderPass" },
		];
		const px = [];
		try {
			for (const n of [1, 2]) {
				cl.post({ op: "vkQueueSubmit", cmds: pass(n) });
				px.push(at((await cl.req({ op: "present", image: 10, readback: 1 })).bin, 30, 30));
			}
		} catch (e) {
			px.push(e.message);
		}
		const copies = renderer.stats.feedbackCopies - c0;
		const ok = px.length === 2 && (near(px[0], [128, 0, 0, 255]) || near(px[0], [127, 0, 0, 255])) && near(px[1], [0, 0, 0, 255]);
		check(`${label} depth input attachment the subpass writes: read from a copy per draw`, ok && copies === 3 && !cl.lost, `${px.join(" / ")}; ${copies} copies; lost ${cl.lost}`);
		cl.conn.close();
	}

	// one subpass, its depth read-only from the start and cleared by the render pass
	{
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 126, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 21, image: 20, viewType: 1, format: 126, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: 12,
			attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }, { format: 126, samples: 1, loadOp: 1, storeOp: 0 }],
			subpasses: [{ inputAttachments: [{ attachment: 1, layout: 4 }], colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 4 } }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11, 21], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 0, { depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 3 } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 21, imageLayout: 4 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, { depthStencil: { depth: 0.25, stencil: 0 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw,
			{ c: "vkCmdEndRenderPass" },
		] });
		let px = "no frame";
		let ok = false;
		try {
			const b = (await cl.req({ op: "present", image: 10, readback: 1 })).bin;
			px = `${at(b, 1, 1)} / ${at(b, 60, 60)}`;
			ok = near(at(b, 1, 1), [64, 0, 0, 255]) && near(at(b, 60, 60), [64, 0, 0, 255]);
		} catch (e) {
			px = e.message;
		}
		check(`${label} read-only depth cleared at its first use, read as an input attachment`, ok && !cl.lost, `${px}; lost ${cl.lost}`);
		cl.conn.close();
	}

	// a multisampled colour attachment read through an input attachment while written: refused, the cause named
	{
		const cl = await setup("fbfetchms.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 4, usage: 0x10 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 12, attachments: [{ format: 37, samples: 4, loadOp: 1, storeOp: 0 }], subpasses: [{ inputAttachments: [{ attachment: 0, layout: 1 }], colorAttachments: [{ attachment: 0, layout: 1 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 0, { multisampleState: { rasterizationSamples: 4 } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 11, imageLayout: 1 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw,
			{ c: "vkCmdEndRenderPass" },
		] });
		const serr = await cl.req({ op: "sync" }).then(() => "answered", (e) => e.message);
		check(`${label} framebuffer fetch of a multisampled attachment: refused, device lost`, /input attachment while the subpass writes it, and it is multisampled/.test(cl.lost) && serr !== "answered", `lost ${cl.lost} | sync ${serr}`);
		cl.conn.close();
	}

	// D24S8 in DEPTH_READ_ONLY_STENCIL_ATTACHMENT_OPTIMAL: depth read as an input attachment
	// (a read-only depth aspect) while the stencil is written: a draw writes stencil 7 (no
	// colour), the next draws where the stencil is 7
	{
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 129, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 21, image: 20, viewType: 1, format: 129, subresourceRange: { aspectMask: 6, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImageView", id: 22, image: 20, viewType: 1, format: 129, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: 12,
			attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }, { format: 129, samples: 1, loadOp: 1, storeOp: 0, stencilLoadOp: 1, stencilStoreOp: 0 }],
			subpasses: [{ inputAttachments: [{ attachment: 1, layout: 1000117000, aspectMask: 2 }], colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 1000117000 } }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11, 21], width: W, height: H, layers: 1 });
		const face = (compareOp, passOp) => ({ failOp: 0, passOp, depthFailOp: 0, compareOp, compareMask: 255, writeMask: 255, reference: 7 });
		pipeline(cl, 14, 12, 0, { colorBlendState: { attachments: [{ colorWriteMask: 0 }] }, depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 7, stencilTestEnable: 1, front: face(7, 2), back: face(7, 2) } });
		pipeline(cl, 15, 12, 0, { depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 7, stencilTestEnable: 1, front: face(2, 0), back: face(2, 0) } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 22, imageLayout: 1000117000 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, { depthStencil: { depth: 0.5, stencil: 1 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw,
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 15 },
			draw,
			{ c: "vkCmdEndRenderPass" },
		] });
		let px = "no frame";
		let ok = false;
		try {
			const b = (await cl.req({ op: "present", image: 10, readback: 1 })).bin;
			px = `${at(b, 1, 1)} / ${at(b, 60, 60)}`;
			ok = (near(at(b, 1, 1), [128, 0, 0, 255]) || near(at(b, 1, 1), [127, 0, 0, 255])) && at(b, 60, 60).join() === at(b, 1, 1).join();
		} catch (e) {
			px = e.message;
		}
		check(`${label} D24S8, depth read-only and read as an input attachment, stencil written in the same pass`, ok && !cl.lost, `${px}; lost ${cl.lost}`);
		cl.conn.close();
	}

	// the stencil aspect of a D24S8 image copied to a buffer: one byte a texel (Vulkan's layout)
	{
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 129, extent: { width: 256, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x1 | 0x2 });
		cl.post({ op: "vkCreateBuffer", id: 30, size: 512, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearDepthStencilImage", image: 20, imageLayout: 7, depthStencil: { depth: 1, stencil: 5 }, ranges: [{ aspectMask: 6, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 20, dstBuffer: 30, regions: [{ bufferOffset: 0, bufferRowLength: 0, imageSubresource: { aspectMask: 4, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 256, height: 2, depth: 1 } }] },
		] });
		let got = "no reply";
		try {
			const st = (await cl.req({ op: "readBuffer", buffer: 30, offset: 0, size: 512 })).bin;
			got = st.every((v) => v === 5) ? "ok" : `${st[0]} ${st[300]}`;
		} catch (e) {
			got = e.message;
		}
		check(`${label} stencil aspect of D24S8 copied to a buffer, a byte a texel`, got === "ok" && !cl.lost, `${got}; lost ${cl.lost}`);
		cl.conn.close();
	}

	// framebuffer fetch over a partial render area (the left half): cleared once, not again when the
	// pass resumes after each copy; the right half keeps the image's earlier contents
	{
		const cl = await setup("fbfetch.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x80 | 0x1 | 0x2 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 12, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0, initialLayout: 1, finalLayout: 1 }], subpasses: [{ inputAttachments: [{ attachment: 0, layout: 1 }], colorAttachments: [{ attachment: 0, layout: 1 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 0, { viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W / 2, height: H } }] } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 11, imageLayout: 1 }] }] });
		const c0 = renderer.stats.feedbackCopies;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearColorImage", image: 10, imageLayout: 7, color: { float32: [0, 0, 1, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] },
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W / 2, height: H } }, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw, draw, draw,
			{ c: "vkCmdEndRenderPass" },
		] });
		let px = "no frame";
		let ok = false;
		try {
			const b = (await cl.req({ op: "present", image: 10, readback: 1 })).bin;
			px = `${at(b, 1, 1)} / ${at(b, 60, 60)}`;
			ok = near(at(b, 1, 1), [192, 96, 0, 255]) && near(at(b, 30, 60), [192, 96, 0, 255]) && at(b, 60, 60).join() === "0,0,255,255";
		} catch (e) {
			px = e.message;
		}
		const copies = renderer.stats.feedbackCopies - c0;
		check(`${label} framebuffer fetch over a partial render area: cleared once, 3 draws, the rest kept`, ok && copies === 3 && !cl.lost, `${px}; ${copies} copies; lost ${cl.lost}`);
		cl.conn.close();
	}

	// framebuffer fetch of a D24S8 depth attachment the subpass writes (D24_UNORM_S8_UINT,
	// depth24plus-stencil8: the most common Vulkan depth format) read by the same draws
	{
		const cl = await setup("depthin.frag");
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 129, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x20 | 0x80 });
		cl.post({ op: "vkCreateImageView", id: 21, image: 20, viewType: 1, format: 129, subresourceRange: { aspectMask: 6, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateImageView", id: 22, image: 20, viewType: 1, format: 129, subresourceRange: { aspectMask: 2, levelCount: 1, layerCount: 1 } });
		cl.post({
			op: "vkCreateRenderPass", id: 12,
			attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }, { format: 129, samples: 1, loadOp: 1, storeOp: 0, stencilLoadOp: 1, stencilStoreOp: 0 }],
			subpasses: [{ inputAttachments: [{ attachment: 1, layout: 1, aspectMask: 2 }], colorAttachments: [{ attachment: 0, layout: 2 }], depthStencilAttachment: { attachment: 1, layout: 1 } }],
		});
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11, 21], width: W, height: H, layers: 1 });
		pipeline(cl, 14, 12, 0, { depthStencilState: { depthTestEnable: 1, depthWriteEnable: 1, depthCompareOp: 7 } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 10, imageInfo: [{ sampler: 0, imageView: 22, imageLayout: 1 }] }] });
		const c0 = renderer.stats.feedbackCopies;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 1, 1] } }, { depthStencil: { depth: 0.5, stencil: 0 } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 14 },
			bindSet, draw, draw,
			{ c: "vkCmdEndRenderPass" },
		] });
		let px = "no frame";
		try {
			px = at((await cl.req({ op: "present", image: 10, readback: 1 })).bin, 30, 30).join();
		} catch (e) {
			px = e.message;
		}
		const copies = renderer.stats.feedbackCopies - c0;
		check(`${label} framebuffer fetch of a D24S8 depth attachment the subpass writes: read from a copy per draw`, near(px.split(",").map(Number), [0, 0, 0, 255]) && copies === 2 && !cl.lost, `${px}; ${copies} copies; lost ${cl.lost}`);
		cl.conn.close();
	}
}

// --- views of another format than their image's (vk-host.ts aliasTexture),
// which WebGPU has not: read and written by a dispatch, rendered to, copied to
// between two uses; a float view where the shader has an integer texture
// (zeros); a BGRA8 view where the shader declares an rgba8 storage image
async function viewFormats(renderer, label, shaderBytes) {
	const W = 4, H = 2;
	const cl = new Client(renderer);
	cl.chunky = false;
	const hello = (await cl.req({ op: "hello", version: 1, subgroupSize: 0 })).json;
	const image = (id, format, usage) => cl.post({ op: "vkCreateImage", id, imageType: 1, format, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage });
	const view = (id, img, format) => cl.post({ op: "vkCreateImageView", id, image: img, viewType: 1, format, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
	const region = { bufferOffset: 0, bufferRowLength: 0, imageSubresource: { aspectMask: 1, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: H, depth: 1 } };
	const read = async () => new Float32Array((await cl.req({ op: "readBuffer", buffer: 31, offset: 0, size: W * H * 4 })).bin.slice().buffer);
	image(10, 98, 0x7 | 0x8); // R32_UINT
	view(11, 10, 100);
	image(12, 100, 0x7 | 0x8 | 0x10); // R32_SFLOAT
	view(13, 12, 98);
	cl.post({ op: "vkCreateBuffer", id: 30, size: W * H * 4, usage: 0x3 });
	cl.post({ op: "vkCreateBuffer", id: 31, size: W * H * 4, usage: 0x3 });
	cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("viewfmt.comp"));
	cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [2, 3, 2].map((descriptorType, binding) => ({ binding, descriptorType, descriptorCount: 1, stageFlags: 0x20 })) });
	cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2] });
	cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 4, layout: 2 }] });
	cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [[11, 2], [13, 3], [11, 2]].map(([imageView, descriptorType], dstBinding) => ({ dstSet: 4, dstBinding, descriptorType, imageInfo: [{ sampler: 0, imageView, imageLayout: 1 }] })) });
	const got = [];
	try {
		await cl.req({ op: "vkCreateComputePipelines", id: 5, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } });
		const dispatch = [
			{ c: "vkCmdCopyBufferToImage", srcBuffer: 30, dstImage: 10, regions: [region] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 5 },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [4] },
			{ c: "vkCmdDispatch", groupCountX: W, groupCountY: H, groupCountZ: 1 },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 12, dstBuffer: 31, regions: [region] },
		];
		// the second round: the image changed since its other texture was made
		for (const k of [1, 10]) {
			const src = new Float32Array(W * H).map((_, i) => (i + 1) * k);
			cl.post({ op: "writeBuffer", buffer: 30, offset: 0 }, u8(src));
			cl.post({ op: "vkQueueSubmit", cmds: dispatch });
			const f = await read();
			got.push(f.every((v, i) => v === src[i] * 2) ? "ok" : [...f].join());
		}
	} catch (e) {
		got.push(e.message);
	}
	check(`${label} views of another format than the image's: R32_UINT sampled as float, R32_SFLOAT written as uint, zeros where the kind is not the shader's`, got.join() === "ok,ok" && !cl.lost, `${got.join(" / ")}; lost ${cl.lost}`);
	// rendered to through the R32_UINT view of the float image
	cl.post({ op: "vkCreateRenderPass", id: 20, attachments: [{ format: 98, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
	cl.post({ op: "vkCreateFramebuffer", id: 21, renderPass: 20, attachments: [13], width: W, height: H, layers: 1 });
	cl.post({ op: "vkQueueSubmit", cmds: [
		{ c: "vkCmdBeginRenderPass", renderPass: 20, framebuffer: 21, clearValues: [{ color: { uint32: [0x40490fdb, 0, 0, 0] } }] },
		{ c: "vkCmdEndRenderPass" },
		{ c: "vkCmdCopyImageToBuffer", srcImage: 12, dstBuffer: 31, regions: [region] },
	] });
	const drawn = await read().then((f) => [...f].join(), (e) => e.message);
	check(`${label} a view of another format than the image's as an attachment`, drawn === new Float32Array(W * H).fill(Math.PI).join() && !cl.lost, `${drawn}; lost ${cl.lost}`);
	// the shader has no format for it: rgba8unorm is its default, as where rgba8 is declared
	if (hello.formats["44"] & 32) {
		image(40, 44, 0x1 | 0x8);
		view(41, 40, 44);
		cl.post({ op: "vkCreateShaderModule", id: 42 }, shaderBytes("store.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 43, bindings: [{ binding: 0, descriptorType: 3, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 44, setLayouts: [43] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 45, layout: 43 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 45, dstBinding: 0, descriptorType: 3, imageInfo: [{ sampler: 0, imageView: 41, imageLayout: 1 }] }] });
		cl.post({ op: "vkCreateComputePipelines", id: 46, layout: 44, stage: { stage: 0x20, module: 42, pName: "main" } });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 46 },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 44, firstSet: 0, descriptorSets: [45] },
			{ c: "vkCmdDispatch", groupCountX: W, groupCountY: H, groupCountZ: 1 },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 40, dstBuffer: 31, regions: [region] },
		] });
		const px = await cl.req({ op: "readBuffer", buffer: 31, offset: 0, size: W * H * 4 }).then((r) => [...r.bin], (e) => e.message);
		check(`${label} a B8G8R8A8 storage image where the shader has rgba8`, Array.isArray(px) && [0, 127.5, 255, 255].every((v, i) => Math.abs(px[i + 28] - v) <= 1) && !cl.lost, `${px}; lost ${cl.lost}`);
	}
	cl.conn.close();
}

// --- points larger than a pixel, drawn as quads (vk-points.ts): sizes per
// vertex, gl_PointCoord from the upper left, gl_VertexIndex and
// gl_InstanceIndex with bases, a per-instance vertex buffer, both viewport
// orientations
async function largePoints(renderer, label, shaderBytes) {
	const W = 32, H = 32;
	for (const flip of [false, true]) {
		const cl = new Client(renderer);
		cl.chunky = false;
		await cl.req({ op: "hello", version: 1, subgroupSize: 0 });
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("points.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("points.frag"));
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [] });
		cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 12, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11], width: W, height: H, layers: 1 });
		const y = (px) => (flip ? -1 : 1) * (px / 16 - 1);
		cl.post({ op: "vkCreateBuffer", id: 20, size: 36, usage: 0x80 });
		// vertex 0 is not drawn; 8 pixels around (8, 8), 1 pixel at (24.5, 8.5)
		cl.post({ op: "writeBuffer", buffer: 20, offset: 0 }, u8(new Float32Array([0, 0, 32, 8 / 16 - 1, y(8), 8, 24.5 / 16 - 1, y(8.5), 0])));
		cl.post({ op: "vkCreateBuffer", id: 21, size: 12, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: 21, offset: 0 }, u8(new Float32Array([9, 0, flip ? -1 : 1])));
		cl.post({
			op: "vkCreateGraphicsPipelines", id: 4, layout: 3, renderPass: 12, subpass: 0,
			viewportState: { viewports: [flip ? { x: 0, y: H, width: W, height: -H, minDepth: 0, maxDepth: 1 } : { x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
			stages: [{ stage: 1, module: 1, pName: "main" }, { stage: 0x10, module: 2, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 12, inputRate: 0 }, { binding: 1, stride: 4, inputRate: 1 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 106, offset: 0 }, { location: 1, binding: 1, format: 100, offset: 0 }] },
			inputAssemblyState: { topology: 0 }, rasterizationState: { cullMode: 3 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
		});
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 4 },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [20, 21], offsets: [0, 0] },
			{ c: "vkCmdDraw", vertexCount: 2, instanceCount: 2, firstVertex: 1, firstInstance: 1 },
			{ c: "vkCmdEndRenderPass" },
		] });
		let got = "";
		try {
			const b = (await cl.req({ op: "present", image: 10, readback: 1 })).bin;
			const at = (x, yy) => [...b.subarray((yy * W + x) * 4, (yy * W + x) * 4 + 3)];
			// gl_PointCoord at the centre of pixel (x, y) of the point's 8
			const want = (x, yy, blue) => [(x + 0.5) * 32, (yy + 0.5) * 32, blue * 32];
			const checks = [[4, 4, want(0, 0, 5)], [11, 5, want(7, 1, 5)], [3, 8, [0, 0, 0]], [12, 8, [0, 0, 0]], [8, 12, [0, 0, 0]], [24, 8, [128, 128, 6 * 32]], [25, 8, [0, 0, 0]], [4, 27, want(0, 7, 9)], [24, 24, [128, 128, 255]]];
			const bad = checks.filter(([x, yy, w]) => at(x, yy).some((v, i) => Math.abs(v - Math.min(255, w[i])) > 2)).map(([x, yy, w]) => `${x},${yy}: ${at(x, yy)} not ${w}`);
			got = bad.join("; ") || "ok";
		} catch (e) {
			got = e.message;
		}
		check(`${label} points of a size as quads, ${flip ? "negative" : "positive"} viewport height`, got === "ok" && !cl.lost, `${got}; lost ${cl.lost}`);
		cl.conn.close();
	}
}

// --- BaseVertex, BaseInstance and DrawIndex of indirect draws: from their
// records, next to push constants changed between the draws
async function indirectBases(renderer, label, shaderBytes) {
	const W = 8, H = 2;
	const cl = new Client(renderer);
	cl.chunky = false;
	await cl.req({ op: "hello", version: 1, subgroupSize: 0 });
	cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("bases.vert"));
	cl.post({ op: "vkCreateShaderModule", id: 2 }, shaderBytes("flatcolor.frag"));
	cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [], pushConstantRanges: [{ stageFlags: 1, offset: 0, size: 4 }] });
	cl.post({ op: "vkCreateImage", id: 10, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
	cl.post({ op: "vkCreateImageView", id: 11, image: 10, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
	cl.post({ op: "vkCreateRenderPass", id: 12, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
	cl.post({ op: "vkCreateFramebuffer", id: 13, renderPass: 12, attachments: [11], width: W, height: H, layers: 1 });
	cl.post({
		op: "vkCreateGraphicsPipelines", id: 4, layout: 3, renderPass: 12, subpass: 0,
		viewportState: { viewports: [{ x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
		stages: [{ stage: 1, module: 1, pName: "main" }, { stage: 0x10, module: 2, pName: "main" }],
		vertexInputState: {}, inputAssemblyState: { topology: 3 }, rasterizationState: { cullMode: 0 }, multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
	});
	cl.post({ op: "vkCreateBuffer", id: 20, size: 128, usage: 0x100 | 0x40 });
	// two records of 2 instances and of 1 (cells 0, 1 and 2), then an indexed one at 48 (cells 0 and 1), its indices 0 to 5 at 96
	cl.post({ op: "writeBuffer", buffer: 20, offset: 0 }, u8(new Uint32Array([6, 2, 10, 20, 0, 0, 6, 1, 30, 40, 0, 0, 6, 1, 0, 50, 60, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4, 5])));
	const blue = (v) => ({ c: "vkCmdPushConstants", layout: 3, stageFlags: 1, offset: 0, size: 4, values: [...u8(new Float32Array([v]))] });
	cl.post({ op: "vkQueueSubmit", cmds: [
		{ c: "vkCmdBeginRenderPass", renderPass: 12, framebuffer: 13, clearValues: [{ color: { float32: [0, 0, 0, 1] } }] },
		{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 4 },
		{ c: "vkCmdBindIndexBuffer", buffer: 20, offset: 96, indexType: 1 },
		blue(0),
		{ c: "vkCmdDrawIndirect", buffer: 20, offset: 0, drawCount: 2, stride: 24 },
		blue(1),
		{ c: "vkCmdDrawIndexedIndirect", buffer: 20, offset: 48, drawCount: 1, stride: 20 },
		{ c: "vkCmdEndRenderPass" },
	] });
	const got = await cl.req({ op: "present", image: 10, readback: 1 }).then(({ bin }) => [1, 3, 5, 7].map((x) => [...bin.subarray(x * 4, x * 4 + 3)].join()).join(" "), (e) => e.message);
	check(`${label} BaseVertex, BaseInstance and DrawIndex of indirect draws`, got === "50,60,255 10,20,0 30,40,0 0,0,0" && !cl.lost, `${got}; lost ${cl.lost}`);
	cl.conn.close();
}

// --- textureGather with border colours (vk-sampler.ts): the texels past the
// edge are the border's, compared with the reference where the sampler compares
async function borderGather(renderer, label, shaderBytes) {
	const cl = new Client(renderer);
	cl.chunky = false;
	await cl.req({ op: "hello", version: 1, subgroupSize: 0 });
	const image = (id, format, usage, aspectMask) => {
		cl.post({ op: "vkCreateImage", id, imageType: 1, format, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage });
		cl.post({ op: "vkCreateImageView", id: id + 1, image: id, viewType: 1, format, subresourceRange: { aspectMask, levelCount: 1, layerCount: 1 } });
	};
	image(10, 37, 0x6, 1);
	image(12, 126, 0x26, 2);
	const border = { magFilter: 1, minFilter: 1, addressModeU: 3, addressModeV: 3, addressModeW: 3 };
	cl.post({ op: "vkCreateSampler", id: 14, ...border, borderColor: 1000287003, customBorderColor: [0.75, 0.5, 0, 0] });
	cl.post({ op: "vkCreateSampler", id: 15, ...border, borderColor: 4, compareEnable: 1, compareOp: 3 });
	cl.post({ op: "vkCreateBuffer", id: 16, size: 16, usage: 0x1 });
	// green: 0, 51, 102, 153 by rows
	cl.post({ op: "writeBuffer", buffer: 16, offset: 0 }, new Uint8Array([0, 0, 0, 0, 0, 51, 0, 0, 0, 102, 0, 0, 0, 153, 0, 0]));
	cl.post({ op: "vkCreateBuffer", id: 17, size: 64, usage: 0x20 });
	cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("gather.comp"));
	cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [1, 1, 7].map((descriptorType, binding) => ({ binding, descriptorType, descriptorCount: 1, stageFlags: 0x20 })) });
	cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2] });
	cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 4, layout: 2 }] });
	cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
		{ dstSet: 4, dstBinding: 0, descriptorType: 1, imageInfo: [{ sampler: 14, imageView: 11, imageLayout: 5 }] },
		{ dstSet: 4, dstBinding: 1, descriptorType: 1, imageInfo: [{ sampler: 15, imageView: 13, imageLayout: 5 }] },
		{ dstSet: 4, dstBinding: 2, descriptorType: 7, bufferInfo: [{ buffer: 17, offset: 0, range: -1 }] },
	] });
	const err = await cl.req({ op: "vkCreateComputePipelines", id: 5, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } }).then(() => "", (e) => e.message);
	cl.post({ op: "vkQueueSubmit", cmds: [
		{ c: "vkCmdCopyBufferToImage", srcBuffer: 16, dstImage: 10, regions: [{ bufferOffset: 0, imageSubresource: { aspectMask: 1, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: 2, height: 2, depth: 1 } }] },
		{ c: "vkCmdClearDepthStencilImage", image: 12, depthStencil: { depth: 0.5, stencil: 0 }, ranges: [{ aspectMask: 2, levelCount: 1, layerCount: 1 }] },
		{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 5 },
		{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [4] },
		{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
	] });
	const got = err || (await cl.req({ op: "readBuffer", buffer: 17, offset: 0, size: 64 }).then(({ bin }) => [...new Float32Array(bin.slice().buffer)].map((v) => Math.round(v * 100) / 100).join(), (e) => e.message));
	const want = "0.5,0,0.5,0.5,0.4,0.6,0.2,0,1,0,0,1,0,0.75,0.75,0";
	check(`${label} textureGather with border colours: a custom one, a comparison, an offset`, got === want && !cl.lost, `${got} (want ${want}); lost ${cl.lost}`);
	cl.conn.close();
}

async function flipHint(renderer, label, shaderBytes) {
	const W = 64, H = 64;
	const at = (b, x, y) => [...b.subarray((y * W + x) * 4, (y * W + x) * 4 + 4)].join(",");
	const up = { x: 0, y: H, width: W, height: -H, minDepth: 0, maxDepth: 1 };
	const down = { x: 0, y: 0, width: W, height: H, minDepth: 0, maxDepth: 1 };
	for (const engine of ["wgpu-hal", undefined, "vkcube"]) {
		const name = `${label} y flip hint (engine ${engine ?? "none"})`;
		const cl = new Client(renderer);
		let id = 1;
		const nid = () => id++;
		await cl.req({ op: "hello", version: 1, subgroupSize: 0, ...(engine ? { engineName: engine } : {}) });
		const img = nid(), view = nid(), rp = nid(), fb = nid(), vs = nid(), fs = nid(), dsl = nid(), pl = nid(), pipe = nid(), set = nid(), ubo = nid(), vbo = nid();
		cl.post({ op: "vkCreateImage", id: img, imageType: 1, format: 37, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x10 | 0x1 | 0x4 });
		cl.post({ op: "vkCreateImageView", id: view, image: img, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: rp, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: fb, renderPass: rp, attachments: [view], width: W, height: H, layers: 1 });
		cl.post({ op: "vkCreateShaderModule", id: vs }, shaderBytes("tri.vert"));
		cl.post({ op: "vkCreateShaderModule", id: fs }, shaderBytes("tri.frag"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: dsl, bindings: [{ binding: 0, descriptorType: 6, descriptorCount: 1, stageFlags: 1 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: pl, setLayouts: [dsl], pushConstantRanges: [{ stageFlags: 0x10, offset: 0, size: 16 }] });
		cl.post({ op: "vkCreateBuffer", id: ubo, size: 16, usage: 0x10 });
		cl.post({ op: "writeBuffer", buffer: ubo, offset: 0 }, u8(new Float32Array([1, 1, 0, 0])));
		cl.post({ op: "vkCreateBuffer", id: vbo, size: 24, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: vbo, offset: 0 }, u8(new Float32Array([-1, -1, 1, -1, -1, 1])));
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: set, layout: dsl }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: set, dstBinding: 0, dstArrayElement: 0, descriptorType: 6, bufferInfo: [{ buffer: ubo, offset: 0, range: 16 }] }], descriptorCopies: [] });
		const st = cl.conn.stats;
		const p0 = st.pipelines;
		await cl.req({
			op: "vkCreateGraphicsPipelines", id: pipe, layout: pl, renderPass: rp, subpass: 0,
			stages: [{ stage: 1, module: vs, pName: "main" }, { stage: 0x10, module: fs, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 },
			viewportState: { viewportCount: 1, scissorCount: 1 },
			rasterizationState: { cullMode: 0, frontFace: 0 },
			multisampleState: { rasterizationSamples: 1 },
			colorBlendState: { attachments: [{ colorWriteMask: 15 }] },
			dynamicState: { dynamicStates: [0, 1] },
		});
		const made = st.pipelines - p0;
		// as wgpu does: the modules go once the pipeline is made
		cl.post({ op: "destroy", ids: [vs, fs] });
		const p1 = st.pipelines, t1 = st.translations;
		const draw = async (vp) => {
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdBeginRenderPass", renderPass: rp, framebuffer: fb, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: H } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: pipe },
				{ c: "vkCmdSetViewport", viewports: [vp] },
				{ c: "vkCmdSetScissor", scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: H } }] },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: pl, firstSet: 0, descriptorSets: [set], dynamicOffsets: [] },
				{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [vbo], offsets: [0] },
				{ c: "vkCmdPushConstants", layout: pl, stageFlags: 0x10, offset: 0, size: 16, values: [...u8(new Float32Array([1, 0, 0, 1]))] },
				{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
				{ c: "vkCmdEndRenderPass" },
			] });
			const f = (await cl.req({ op: "present", image: img, readback: 1 })).bin;
			// (-1,-1),(1,-1),(-1,1): the upper-left half of the image, the lower-left one with a negative height
			const pix = `${at(f, 50, 2)} / ${at(f, 50, 60)}`;
			return { pix, ok: pix === (vp.height < 0 ? "0,0,255,255 / 255,0,0,255" : "255,0,0,255 / 0,0,255,255"), pipes: st.pipelines - p1, trans: st.translations - t1 };
		};
		const first = engine === "wgpu-hal" ? up : down;
		const a = await draw(first);
		check(`${name}: made at creation for ${first.height < 0 ? "negative" : "positive"} heights, drawn with them`, made === 1 && a.ok && a.pipes === 0 && a.trans === 0, `made ${made}; ${a.pix}; at the draw: pipelines ${a.pipes}, translations ${a.trans}`);
		const b = await draw(first === up ? down : up);
		check(`${name}: the other orientation made at its draw, modules destroyed`, b.ok && b.pipes === 1 && b.trans === 1, `${b.pix}; at the draws: pipelines ${b.pipes}, translations ${b.trans}`);
		cl.conn.close();
	}
}

/**
 * Failures the guest must see: pipelines the host cannot make answer err
 * (the ICD returns a VkResult) or "unusable"; what no reply can report
 * (an unusable pipeline bound, an object whose creation failed used in a
 * submit, a command that cannot be encoded) loses the device. Each case
 * on a connection of its own.
 */
async function loud(renderer, label, shaderBytes) {
	const computePipe = async (name, extra = {}) => {
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes(name));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
		let err;
		let reply;
		try {
			reply = await cl.req({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" }, ...extra });
		} catch (e) {
			err = e;
		}
		return { cl, err, reply };
	};
	// a barrier in non-uniform control flow: Tint's uniformity analysis refuses the WGSL
	{
		const { cl, err } = await computePipe("barrier.comp");
		check(`${label} pipeline refused: barrier in non-uniform control flow`, err && /uniform/.test(err.message) && /WGSL \d+:\d+/.test(err.message) && err.result === undefined && !cl.closedByHost, err?.message ?? "created");
		// the connection goes on: a good pipeline after it
		const ok = await cl.req({ op: "vkCreateComputePipelines", id: 5, layout: 3, stage: { stage: 0x20, module: 6, pName: "main" } }).then(() => "made", (e) => e.message);
		check(`${label} refused pipeline: the connection goes on`, /no shader 6/.test(ok) && !cl.closedByHost, ok);
		cl.conn.close();
	}
	// 512 invocations sharing memory on a 256-invocation device: no split possible
	// 512 invocations sharing memory on a 256-invocation device: the fake
	// translator refuses it; the real one runs 2 virtual invocations each
	if (renderer.device.limits.maxComputeInvocationsPerWorkgroup < 512 && label === "fake") {
		const { cl, err } = await computePipe("shared512.comp");
		check(`${label} pipeline refused: 512-wide workgroup with shared memory`, err && /workgroup size 512/.test(err.message), err?.message ?? "created");
		cl.conn.close();
	}
	if (renderer.device.limits.maxComputeInvocationsPerWorkgroup < 512 && label === "spirv") {
		const { cl, err } = await computePipe("shared512.comp");
		let sum = "no pipeline";
		if (!err) {
			cl.post({ op: "vkCreateBuffer", id: 10, size: 2048, usage: 0x20 });
			cl.post({ op: "writeBuffer", buffer: 10, offset: 0 }, new Uint8Array(new Float32Array(512).map((_, i) => i).buffer));
			cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 11, layout: 2 }] });
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 11, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 0, range: 2048 }] }] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [11] },
				{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
			] });
			sum = new Float32Array((await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: 4 })).bin.buffer.slice(0, 4))[0];
		}
		check(`${label} 512-wide workgroup with shared memory: made (virtual invocations), sum right`, !err && sum === 130816, err?.message ?? `sum ${sum}`);
		cl.conn.close();
		const neg = await computePipe("shared512fn.comp");
		check(`${label} pipeline refused: 512-wide workgroup, barrier in another function`, neg.err && /workgroup size 512.*virtual invocations: a barrier in a function/.test(neg.err.message), neg.err?.message ?? "created");
		neg.cl.conn.close();
	}
	// the subgroup size (hello): an ICD that asks nothing (older ones) reports
	// 1, 0 takes the host's, a power of two its own; compute stages get the
	// subgroup builtins as subgroups of exactly that size in local index order
	if (label === "spirv") {
		for (const [ask, want] of [[undefined, 1], [0, VK_SUBGROUP_SIZE], [8, 8], [3, VK_SUBGROUP_SIZE]]) {
			const cl = new Client(renderer);
			cl.chunky = false;
			const h = (await cl.req({ op: "hello", version: 1, ...(ask === undefined ? {} : { subgroupSize: ask }) })).json;
			cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("sgids.comp"));
			cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
			cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
			const err = await cl.req({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } }).then(() => undefined, (e) => e);
			let bad = err ? err.message : "";
			if (!err) {
				cl.post({ op: "vkCreateBuffer", id: 10, size: 512, usage: 0x20 });
				cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 11, layout: 2 }] });
				cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 11, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 0, range: 512 }] }] });
				cl.post({ op: "vkQueueSubmit", cmds: [
					{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 },
					{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [11] },
					{ c: "vkCmdDispatch", groupCountX: 2, groupCountY: 1, groupCountZ: 1 },
				] });
				const v = new Uint32Array((await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: 512 })).bin.buffer.slice(0, 512));
				const exp = (i) => want * 1000000 + Math.ceil(64 / want) * 10000 + Math.floor((i % 64) / want) * 100 + ((i % 64) % want);
				const i = v.findIndex((x, k) => x !== exp(k));
				if (i >= 0) bad = `v[${i}] ${v[i]} != ${exp(i)}`;
			}
			check(`${label} subgroup size asked ${ask}: hello says ${want}, the builtins follow it`, h.subgroupSize === want && !bad, `hello ${h.subgroupSize}; ${bad}`);
			cl.conn.close();
		}
	}
	if (label !== "fake") return;
	// a graphics pipeline with an adjacency topology: refused with VK_ERROR_FEATURE_NOT_PRESENT (-8)
	{
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateShaderModule", id: 1 }, shaderBytes("tri.vert"));
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [], pushConstantRanges: [] });
		const err = await cl.req({ op: "vkCreateGraphicsPipelines", id: 4, layout: 3, stages: [{ stage: 1, module: 1, pName: "main" }], inputAssemblyState: { topology: 8 } }).then(() => undefined, (e) => e);
		check("fake pipeline refused: adjacency topology (VK_ERROR_FEATURE_NOT_PRESENT)", err && err.result === -8 && /topology 8/.test(err.message), err ? `${err.message} (${err.result})` : "created");
		cl.conn.close();
	}
	// a 1D image of 3 layers and 2 levels (a 2D texture of height 1): one level of one layer cleared, a copy into another
	{
		const cl = new Client(renderer);
		cl.chunky = false;
		const sub = (mipLevel, baseArrayLayer) => ({ aspectMask: 1, mipLevel, baseArrayLayer, layerCount: 1 });
		const region = (bufferOffset, mip, layer, width) => ({ bufferOffset, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: sub(mip, layer), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width, height: 1, depth: 1 } });
		cl.post({ op: "vkCreateImage", id: 1, imageType: 0, format: 37, extent: { width: 8, height: 1, depth: 1 }, mipLevels: 2, arrayLayers: 3, samples: 1, usage: 0x1f });
		cl.post({ op: "vkCreateImageView", id: 2, image: 1, viewType: 4, format: 37, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 2, baseArrayLayer: 0, layerCount: 3 } });
		cl.post({ op: "vkCreateBuffer", id: 3, size: 256, usage: 0x3 });
		cl.post({ op: "writeBuffer", buffer: 3, offset: 0 }, Uint8Array.from({ length: 32 }, (_, i) => i));
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearColorImage", image: 1, color: { float32: [0, 1, 0, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 1, levelCount: 1, baseArrayLayer: 2, layerCount: 1 }] },
			{ c: "vkCmdCopyBufferToImage", srcBuffer: 3, dstImage: 1, regions: [region(0, 0, 1, 8)] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 1, dstBuffer: 3, regions: [region(64, 0, 1, 8), region(128, 1, 2, 4), region(192, 1, 1, 4)] },
		] });
		const got = await cl.req({ op: "readBuffer", buffer: 3, offset: 0, size: 256 }).then((r) => [...r.bin], (e) => e.message);
		const ok = Array.isArray(got) && got.slice(64, 96).every((v, i) => v === i) && got.slice(128, 144).every((v, i) => v === (i & 1 ? 255 : 0)) && got.slice(192, 208).every((v) => v === 0);
		check("fake 1D image: layers and levels cleared and copied apart", ok && !cl.lost, `${String(got).slice(0, 200)}; lost ${cl.lost}`);
		cl.conn.close();
	}
	// a pipeline whose failure is a resource kind WebGPU lacks (UNUSABLE): made "unusable"; binding it in a submit loses the device
	{
		const { cl, err, reply } = await computePipe("arr1d.comp");
		check("fake pipeline unusable: a resource kind WebGPU lacks", !err && /_1d_array/.test(reply?.json?.unusable), err?.message ?? JSON.stringify(reply?.json));
		const serr = await cl.req({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 }, { c: "vkCmdDispatch", groupCountX: 1 }] }).then(() => "ran", (e) => e.message);
		check("fake unusable pipeline bound: device lost", /cannot run/.test(cl.lost) && /cannot run/.test(serr) && cl.closedByHost === 1, `lost ${cl.lost} | submit ${serr}`);
	}
	// an image whose creation failed (no reply to tell): its first use in a submit loses the device, naming the cause
	{
		const cl = new Client(renderer);
		cl.chunky = false;
		const lost0 = renderer.stats.lost;
		cl.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 9999, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: 1, color: { float32: [1, 0, 0, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] }] });
		const serr = await cl.req({ op: "sync" }).then(() => "answered", (e) => e.message);
		check("fake failed creation used: device lost, the cause named", /failed at its creation \(vkCreateImage: unsupported image format 9999\)/.test(cl.lost) && serr !== "answered" && cl.closedByHost === 1 && renderer.stats.lost === lost0 + 1, `lost ${cl.lost} | sync ${serr}`);
	}
	// a request without a reply that fails (a write to no buffer): device lost
	{
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "writeBuffer", buffer: 77, offset: 0 }, new Uint8Array(8));
		const serr = await cl.req({ op: "sync" }).then(() => "answered", (e) => e.message);
		check("fake failed writeBuffer: device lost", /writeBuffer: no buffer 77/.test(cl.lost) && serr !== "answered" && cl.closedByHost === 1, `lost ${cl.lost} | sync ${serr}`);
	}
}

// --- texel buffers (vk/PROTOCOL.md, Amendments, "Texel buffers"): views of
// several formats at offsets off the storage alignment, a storage texel
// buffer written and read back, refused formats, a stage out of storage
// buffers, the hello's formats -------------------------------------------------
async function texelCases(device, adapter, translatorP, spirvUrls) {
	const fakeR = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => log(`[texel] ${l}`) });
	const fresh = (r) => {
		const cl = new Client(r);
		cl.chunky = false;
		return cl;
	};
	const sync = (cl) => cl.req({ op: "sync" }).then(() => "answered", (e) => e.message);
	const h = (await fresh(fakeR).req({ op: "hello", version: 1 })).json;
	const tb = h.texelBuffers || {};
	check("texel: hello lists texel buffer formats and maxElements", tb.formats?.[122] === 1 && tb.formats?.[9] === 3 && tb.formats?.[109] === 3 && tb.formats?.[98] === 7 && !tb.formats?.[43] && tb.maxElements >= 65536, JSON.stringify(tb).slice(0, 200));
	// a stage with every storage buffer slot taken and a texel buffer more: refused, named
	{
		const lim = h.limits.maxStorageBuffersPerShaderStage;
		const bindings = [];
		for (let b = 0; b < lim; b++) bindings.push({ set: 0, binding: b, group: 0, wgslBinding: 2 * b, kind: "storage" });
		bindings.push({ set: 0, binding: lim, group: 0, wgslBinding: 2 * lim, kind: "read-only-storage", texel: "data" }, { set: 0, binding: lim, group: 0, wgslBinding: 2 * lim + 1, kind: "uniform", texel: "params" });
		FAKE["many.comp"] = () => ({ wgsl: "@compute @workgroup_size(1) fn main() {}", bindings });
		const cl = fresh(fakeR);
		cl.post({ op: "vkCreateShaderModule", id: 1 }, new TextEncoder().encode("FAKE:many.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: bindings.filter((b) => b.texel !== "params").map((b) => ({ binding: b.binding, descriptorType: b.texel ? 4 : 7, descriptorCount: 1, stageFlags: 0x20 })) });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
		const err = await cl.req({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } }).then(() => undefined, (e) => e);
		check(`texel: a compute stage with ${lim} storage buffers and a texel buffer refused, named`, err && new RegExp(`compute stage needs ${lim + 1} storage and 1 uniform buffers, 1 texel buffers taking one of each, over the device's maxStorageBuffersPerShaderStage \\(${lim}\\)`).test(err.message) && !cl.closedByHost, err?.message ?? "created");
		cl.conn.close();
	}
	// a view of a format that is not a texel buffer format (R8G8B8A8_SRGB): its creation fails, a write of it loses the device
	{
		const cl = fresh(fakeR);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 1024, usage: 0x4 });
		cl.post({ op: "vkCreateBufferView", id: 11, buffer: 10, format: 43, offset: 0, range: -1 });
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 4, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 4, texelBufferView: [11] }] });
		const serr = await sync(cl);
		check("texel: a view of R8G8B8A8_SRGB refused, its write loses the device, named", /format 43 is not a texel buffer format/.test(cl.lost) && serr !== "answered", `lost ${cl.lost}`);
	}
	// B10G11R11_UFLOAT is a uniform texel buffer format only: as a storage texel buffer descriptor it loses the device
	{
		const cl = fresh(fakeR);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 1024, usage: 0x8 });
		cl.post({ op: "vkCreateBufferView", id: 11, buffer: 10, format: 122, offset: 0, range: -1 });
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 5, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 5, texelBufferView: [11] }] });
		const serr = await sync(cl);
		check("texel: B10G11R11_UFLOAT as a storage texel buffer loses the device, named", /format 122 is not a storage texel buffer format/.test(cl.lost) && serr !== "answered", `lost ${cl.lost}`);
	}
	if (!translatorP) {
		log("skip texel buffer runs (no translator or glslangValidator)");
		return;
	}
	const tr = await translatorP;
	const renderer = new VkRenderer({ device, adapter, shaders: tr, log: (l) => log(`[texel] ${l}`) });
	const spv = {};
	for (const name of ["tbfetch.comp", "tbstore.comp"]) spv[name] = new Uint8Array(await (await fetch(spirvUrls[name])).arrayBuffer());
	const f2h = (v) => {
		const u = new Uint32Array(new Float32Array([v]).buffer)[0];
		return v === 0 ? 0 : ((u >>> 16) & 0x8000) | ((((u >>> 23) & 255) - 112) << 10) | ((u >>> 13) & 1023);
	};
	const h2f = (h) => {
		const e = (h >> 10) & 31, m = h & 1023;
		const v = e === 0 ? m * 2 ** -24 : (1 + m / 1024) * 2 ** (e - 15);
		return h & 0x8000 ? -v : v;
	};
	// fetches: one buffer, views of several formats at offsets that are multiples of 16 but not of 256
	{
		const cl = fresh(renderer);
		cl.post({ op: "vkCreateShaderModule", id: 1 }, spv["tbfetch.comp"]);
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [0, 1, 2, 3].map((b) => ({ binding: b, descriptorType: b < 3 ? 4 : 7, descriptorCount: 1, stageFlags: 0x20 })) });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
		const perr = await cl.req({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } }).then(() => undefined, (e) => e.message);
		check("texel: a pipeline fetching three texel buffers is made", !perr, perr);
		const bytes = new Uint8Array(8192).map((_, j) => (j * 37 + 11) & 255);
		const dv = new DataView(bytes.buffer);
		const halves = [1.5, -2.25, 0.125, 1000, -0.5, 3, 7.75, -64, 0.25, 2, 12, -1, 5, 6, 0.75, 9];
		halves.forEach((v, j) => dv.setUint16(4496 + 2 * j, f2h(v), true));
		for (let j = 0; j < 24; j++) dv.setFloat32(16 + 4 * j, j * 1.25 - 7, true);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 8192, usage: 0x4 });
		cl.post({ op: "writeBuffer", buffer: 10, offset: 0 }, bytes);
		cl.post({ op: "vkCreateBuffer", id: 11, size: 400, usage: 0x20 });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }] });
		const u8at = (o) => bytes[o], s8at = (o) => (bytes[o] << 24) >> 24;
		// [float view, int view, uint view]: [format, offset, range, expected element k (count from the range)]
		const runs = [
			[[9, 4096 + 400, 6, (o, k) => [u8at(o + k) / 255, 0, 0, 1]], [42, 272, 32, (o, k) => [0, 1, 2, 3].map((c) => s8at(o + 4 * k + c))], [74, 16, 10, (o, k) => [dv.getUint16(o + 2 * k, true), 0, 0, 1]]],
			[[83, 4496, 32, (o, k) => [h2f(dv.getUint16(o + 4 * k, true)), h2f(dv.getUint16(o + 4 * k + 2, true)), 0, 1]], [75, 4112, 14, (o, k) => [dv.getInt16(o + 2 * k, true), 0, 0, 1]], [104, 16, 96, (o, k) => [0, 1, 2].map((c) => dv.getUint32(o + 12 * k + 4 * c, true)).concat(1)]],
			[[106, 16, 96, (o, k) => [0, 1, 2].map((c) => dv.getFloat32(o + 12 * k + 4 * c, true)).concat(1)], [99, 8000, -1, (o, k) => [dv.getInt32(o + 4 * k, true), 0, 0, 1]], [41, 4352, 20, (o, k) => [0, 1, 2, 3].map((c) => bytes[o + 4 * k + c])]],
			[[44, 256, 32, (o, k) => [2, 1, 0, 3].map((c) => bytes[o + 4 * k + c] / 255)], [14, 4097 + 15, 5, (o, k) => [s8at(o + k), 0, 0, 1]], [98, 8176, -1, (o, k) => [dv.getUint32(o + 4 * k, true), 0, 0, 1]]],
		];
		const SIZE = { 9: 1, 42: 4, 74: 2, 83: 4, 75: 2, 104: 12, 106: 12, 99: 4, 41: 4, 44: 4, 14: 1, 98: 4 };
		let id = 20;
		const bad = [];
		for (const views of runs) {
			const ids = views.map(([fmt, offset, range]) => {
				cl.post({ op: "vkCreateBufferView", id: id, buffer: 10, format: fmt, offset, range });
				return id++;
			});
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
				{ dstSet: 5, dstBinding: 0, descriptorType: 4, descriptorCount: 3, texelBufferView: ids },
				{ dstSet: 5, dstBinding: 3, descriptorType: 7, bufferInfo: [{ buffer: 11, offset: 0, range: -1 }] },
			] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [5], dynamicOffsets: [] },
				{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
			] });
			const got = await cl.req({ op: "readBuffer", buffer: 11, offset: 0, size: 400 }).then((r) => r.bin, (e) => (bad.push(e.message), undefined));
			if (!got) break;
			const gv = new DataView(got.buffer, got.byteOffset, got.length);
			views.forEach(([fmt, offset, range, want], slot) => {
				const count = Math.floor((range === -1 ? 8192 - offset : range) / SIZE[fmt]);
				const n = gv.getInt32(384 + 4 * slot, true);
				if (n !== count) bad.push(`format ${fmt}: size ${n} != ${count}`);
				for (let k = 0; k < 8; k++) {
					const w = k < count ? want(offset, k) : [0, 0, 0, 0];
					for (let c = 0; c < 4; c++) {
						const at = slot * 128 + k * 16 + c * 4;
						const g = slot === 0 ? gv.getFloat32(at, true) : slot === 1 ? gv.getInt32(at, true) : gv.getUint32(at, true);
						const ok = slot === 0 ? Math.abs(g - w[c]) <= 1e-6 * Math.max(1, Math.abs(w[c])) : g === w[c];
						if (!ok && bad.length < 6) bad.push(`format ${fmt} at ${offset} element ${k}.${c}: ${g} != ${w[c]}`);
					}
				}
			});
		}
		check("texel: fetches of 12 formats at offsets off the storage alignment (4496, 272, 4112, 8176, ...), sizes, zeros past the count", !bad.length && !cl.closedByHost, `${bad.join(", ")} | lost ${cl.lost}`);
		cl.conn.close();
	}
	// a storage texel buffer written by compute (RGBA32F, then RGBA8 at an offset off the alignment), read back; the bytes around the view kept
	{
		const cl = fresh(renderer);
		cl.post({ op: "vkCreateShaderModule", id: 1 }, spv["tbstore.comp"]);
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 4, descriptorCount: 1, stageFlags: 0x20 }, { binding: 1, descriptorType: 5, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
		const perr = await cl.req({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } }).then(() => undefined, (e) => e.message);
		const src = new Float32Array(32).map((_, j) => j / 64 - 0.125);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 128, usage: 0x4 });
		cl.post({ op: "writeBuffer", buffer: 10, offset: 0 }, u8(src));
		cl.post({ op: "vkCreateBufferView", id: 11, buffer: 10, format: 109, offset: 0, range: -1 });
		cl.post({ op: "vkCreateBuffer", id: 12, size: 4400, usage: 0x8 });
		cl.post({ op: "writeBuffer", buffer: 12, offset: 0 }, new Uint8Array(4400).fill(0xee));
		cl.post({ op: "vkCreateBufferView", id: 13, buffer: 12, format: 109, offset: 48, range: 128 });
		cl.post({ op: "vkCreateBufferView", id: 14, buffer: 12, format: 37, offset: 4112, range: 32 });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }] });
		const bad = [];
		for (const [view, fmt, off] of [[13, 109, 48], [14, 37, 4112]]) {
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 0, descriptorType: 4, texelBufferView: [11] }, { dstSet: 5, dstBinding: 1, descriptorType: 5, texelBufferView: [view] }] });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 },
				{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [5], dynamicOffsets: [] },
				{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
			] });
			const got = await cl.req({ op: "readBuffer", buffer: 12, offset: 0, size: 4400 }).then((r) => r.bin, (e) => (bad.push(e.message), undefined));
			if (!got) break;
			const gv = new DataView(got.buffer, got.byteOffset, got.length);
			const end = off + (fmt === 109 ? 128 : 32);
			for (let j = 0; j < 4400 && bad.length < 6; j++) {
				if (j >= 48 && j < 176 && fmt === 37) continue; // the first run's
				if (j >= off && j < end) continue;
				if (got[j] !== 0xee) bad.push(`byte ${j} outside the view written: ${got[j]}`);
			}
			for (let j = 0; j < (fmt === 109 ? 32 : 32) && bad.length < 6; j++) {
				const w = src[j] * 2 + 1;
				const g = fmt === 109 ? gv.getFloat32(off + 4 * j, true) : got[off + j];
				const want = fmt === 109 ? w : Math.round(Math.min(1, Math.max(0, w)) * 255);
				if (Math.abs(g - want) > 1e-6) bad.push(`format ${fmt} component ${j}: ${g} != ${want}`);
			}
		}
		check("texel: a storage texel buffer written by compute (RGBA32F at 48, RGBA8 at 4112) and read back, nothing around it written", !perr && !bad.length && !cl.closedByHost, `${perr || ""} ${bad.join(", ")} | lost ${cl.lost}`);
		cl.conn.close();
	}
}

// --- host rules: uniform sizes, compressed copies, unwritten bindings,
// multi-draw indirect, misaligned storage offsets ------------------------------

async function hostCases(device, adapter) {
	// every format the hello gives storage (CAP_STORAGE) makes a texture with STORAGE_BINDING
	// (texture-formats-tier1's on a device with it)
	{
		const { formatTable, vkFormat } = await import("/js/core/vk-formats.ts");
		const bad = [];
		let n = 0;
		for (const [vk, caps] of Object.entries(formatTable(device.features))) {
			if (!(caps & 32)) continue;
			n++;
			device.pushErrorScope("validation");
			device.createTexture({ size: [4, 4], format: vkFormat(Number(vk)).tex, usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING }).destroy();
			const e = await device.popErrorScope();
			if (e) bad.push(`${vk} ${vkFormat(Number(vk)).tex}: ${e.message.split("\n")[0]}`);
		}
		check(`storage formats: ${n} made with STORAGE_BINDING${device.features.has("texture-formats-tier1") ? " (texture-formats-tier1)" : ""}`, n > 0 && !bad.length, bad.join("; "));
	}
	const renderer = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => log(`[rules] ${l}`) });
	const fake = (name) => new TextEncoder().encode(`FAKE:${name}`);
	const words = (bin) => new Uint32Array(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.length));
	const fresh = () => {
		const cl = new Client(renderer);
		cl.chunky = false;
		return cl;
	};
	const sync = (cl) => cl.req({ op: "sync" }).then(() => "answered", (e) => e.message);
	// one compute pipeline over set 0 (descriptor types as given), its set and a dispatch
	const compute = (cl, shader, types, extra = {}) => {
		cl.post({ op: "vkCreateShaderModule", id: 1 }, fake(shader));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: types.map((t, i) => ({ binding: i, descriptorType: t, descriptorCount: 1, stageFlags: 0x20, ...(extra[i] || {}) })) });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
		cl.post({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main" } });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }] });
	};
	const dispatch = (cl, set = 5) => cl.post({ op: "vkQueueSubmit", cmds: [
		{ c: "vkCmdBindPipeline", pipelineBindPoint: 1, pipeline: 4 },
		{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 1, layout: 3, firstSet: 0, descriptorSets: [set], dynamicOffsets: [] },
		{ c: "vkCmdDispatch", groupCountX: 1, groupCountY: 1, groupCountZ: 1 },
	] });
	const h = (await fresh().req({ op: "hello", version: 1 })).json;
	log(`[rules] adapter features: ${[...adapter.features].filter((f) => f.startsWith("texture-compression")).join(" ")}; minStorageBufferOffsetAlignment ${h.limits.minStorageBufferOffsetAlignment}, minUniformBufferOffsetAlignment ${h.limits.minUniformBufferOffsetAlignment}`);

	// #4: a 252-byte uniform buffer bound with range 252 (GZDoom) and whole,
	// read by a shader whose block is 256 bytes: the binding grows to 256
	// within the buffer's GPU buffer; reads, writes and readback keep 252
	{
		const cl = fresh();
		compute(cl, "u256.comp", [6, 7]);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 252, usage: 0x10 | 0x2 });
		cl.post({ op: "vkCreateBuffer", id: 11, size: 256, usage: 0x20 });
		const vals = new Uint32Array(63).map((_, i) => 1000 + i);
		cl.post({ op: "writeBuffer", buffer: 10, offset: 0 }, u8(vals));
		const res = [];
		for (const range of [252, -1]) {
			cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
				{ dstSet: 5, dstBinding: 0, descriptorType: 6, bufferInfo: [{ buffer: 10, offset: 0, range }] },
				{ dstSet: 5, dstBinding: 1, descriptorType: 7, bufferInfo: [{ buffer: 11, offset: 0, range: -1 }] },
			] });
			dispatch(cl);
			const o = words((await cl.req({ op: "readBuffer", buffer: 11, offset: 0, size: 256 })).bin);
			res.push(o.slice(0, 63).every((v, i) => v === 1000 + i) && o[63] === 0 ? "ok" : `${o[0]},${o[62]},${o[63]}`);
		}
		const rb = await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: -1 });
		check("uniform binding of 252 bytes read by a 256-byte block (range 252 and whole)", res.join() === "ok,ok" && rb.bin.length === 252 && !cl.closedByHost, `${res.join(" ")}; readback ${rb.bin.length} bytes; lost ${cl.lost}`);
		cl.post({ op: "writeBuffer", buffer: 10, offset: 252 }, new Uint8Array(4));
		const past = await sync(cl);
		check("uniform buffer: a write past its Vulkan size into the padding is refused: device lost", /write past the end \(252\+4 > 252\)/.test(cl.lost) && past !== "answered", `lost ${cl.lost}`);
	}
	// a uniform range that 16-byte steps do not bring up to the block (200 of 256) is still refused: device lost
	{
		const cl = fresh();
		compute(cl, "u256.comp", [6, 7]);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 512, usage: 0x10 });
		cl.post({ op: "vkCreateBuffer", id: 11, size: 256, usage: 0x20 });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
			{ dstSet: 5, dstBinding: 0, descriptorType: 6, bufferInfo: [{ buffer: 10, offset: 0, range: 200 }] },
			{ dstSet: 5, dstBinding: 1, descriptorType: 7, bufferInfo: [{ buffer: 11, offset: 0, range: -1 }] },
		] });
		dispatch(cl);
		const serr = await sync(cl);
		check("uniform range 200 for a 256-byte block: device lost", /too small|bound with size 208/.test(cl.lost) && serr !== "answered", `lost ${cl.lost}`);
	}

	// #6: block-compressed copies that end mid-block at a level's edge,
	// both directions, and between images (same format, and BC1 to and
	// from R32G32_UINT: the same 8 bytes a block)
	if (adapter.features.has("texture-compression-bc")) {
		const cl = fresh();
		// BC1 8x8, 4 levels (8, 4, 2, 1)
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 133, extent: { width: 8, height: 8, depth: 1 }, mipLevels: 4, arrayLayers: 1, samples: 1, usage: 0x1 | 0x2 | 0x4 });
		cl.post({ op: "vkCreateImage", id: 21, imageType: 1, format: 133, extent: { width: 8, height: 8, depth: 1 }, mipLevels: 4, arrayLayers: 1, samples: 1, usage: 0x1 | 0x2 | 0x4 });
		cl.post({ op: "vkCreateImage", id: 22, imageType: 1, format: 101, extent: { width: 2, height: 2, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x1 | 0x2 });
		cl.post({ op: "vkCreateBuffer", id: 30, size: 256, usage: 0x1 | 0x2 });
		cl.post({ op: "vkCreateBuffer", id: 31, size: 256, usage: 0x1 | 0x2 });
		const blocks = new Uint8Array(256).map((_, i) => (i * 37 + 11) & 255);
		cl.post({ op: "writeBuffer", buffer: 30, offset: 0 }, blocks);
		const sub = (mip) => ({ aspectMask: 1, mipLevel: mip, baseArrayLayer: 0, layerCount: 1 });
		const reg = (off, mip, w, hh) => ({ bufferOffset: off, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: sub(mip), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: w, height: hh, depth: 1 } });
		cl.post({ op: "vkQueueSubmit", cmds: [
			// level 2 (2x2) and level 3 (1x1): one block each, from bytes 0 and 8
			{ c: "vkCmdCopyBufferToImage", srcBuffer: 30, dstImage: 20, dstImageLayout: 7, regions: [reg(0, 2, 2, 2), reg(8, 3, 1, 1)] },
			// and back into another buffer at 16 and 24
			{ c: "vkCmdCopyImageToBuffer", srcImage: 20, srcImageLayout: 6, dstBuffer: 31, regions: [reg(16, 2, 2, 2), reg(24, 3, 1, 1)] },
			// level 2 to the other BC1 image's level 2 (extent 2x2), then out at 32
			{ c: "vkCmdCopyImage", srcImage: 20, srcImageLayout: 6, dstImage: 21, dstImageLayout: 7, regions: [{ srcSubresource: sub(2), srcOffset: { x: 0, y: 0, z: 0 }, dstSubresource: sub(2), dstOffset: { x: 0, y: 0, z: 0 }, extent: { width: 2, height: 2, depth: 1 } }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 21, srcImageLayout: 6, dstBuffer: 31, regions: [reg(32, 2, 2, 2)] },
		] });
		const o = (await cl.req({ op: "readBuffer", buffer: 31, offset: 0, size: 40 })).bin;
		const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
		check("BC1 levels 2x2 and 1x1: buffer to image and back, and image to image (extents mid-block)", same(o.subarray(16, 24), blocks.subarray(0, 8)) && same(o.subarray(24, 32), blocks.subarray(8, 16)) && same(o.subarray(32, 40), blocks.subarray(0, 8)) && !cl.closedByHost, `lost ${cl.lost}; ${[...o.subarray(16, 40)].join(",")}`);
		// BC1 level 0 (8x8: 2x2 blocks) into R32G32_UINT 2x2 and back into BC1 level 1 (4x4: one block)
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdCopyBufferToImage", srcBuffer: 30, dstImage: 20, dstImageLayout: 7, regions: [reg(64, 0, 8, 8)] },
			{ c: "vkCmdCopyImage", srcImage: 20, srcImageLayout: 6, dstImage: 22, dstImageLayout: 7, regions: [{ srcSubresource: sub(0), srcOffset: { x: 0, y: 0, z: 0 }, dstSubresource: sub(0), dstOffset: { x: 0, y: 0, z: 0 }, extent: { width: 8, height: 8, depth: 1 } }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 22, srcImageLayout: 6, dstBuffer: 31, regions: [{ ...reg(64, 0, 2, 2), imageSubresource: sub(0) }] },
			{ c: "vkCmdCopyImage", srcImage: 22, srcImageLayout: 6, dstImage: 21, dstImageLayout: 7, regions: [{ srcSubresource: sub(0), srcOffset: { x: 1, y: 1, z: 0 }, dstSubresource: sub(1), dstOffset: { x: 0, y: 0, z: 0 }, extent: { width: 1, height: 1, depth: 1 } }] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 21, srcImageLayout: 6, dstBuffer: 31, regions: [reg(96, 1, 4, 4)] },
		] });
		const o2 = (await cl.req({ op: "readBuffer", buffer: 31, offset: 64, size: 40 })).bin;
		check("BC1 to R32G32_UINT and back (size-compatible formats through a buffer)", same(o2.subarray(0, 32), blocks.subarray(64, 96)) && same(o2.subarray(32, 40), blocks.subarray(88, 96)) && !cl.closedByHost, `lost ${cl.lost}; ${[...o2].join(",")}`);
		// a copy extent past the level (8x8 into level 1, 4x4): device lost, named
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdCopyBufferToImage", srcBuffer: 30, dstImage: 20, dstImageLayout: 7, regions: [reg(0, 1, 8, 8)] }] });
		const serr = await sync(cl);
		check("BC1 copy extent past the level: device lost", /copy extent 8x8x1 out of range/.test(cl.lost) && serr !== "answered", `lost ${cl.lost}`);
	} else check("BC copies: skipped (no texture-compression-bc)", true);
	if (adapter.features.has("texture-compression-astc")) {
		// ASTC 6x6 (format 165) 24x24, levels 24, 12, 6, 3: level 3 is half a block
		const cl = fresh();
		cl.post({ op: "vkCreateImage", id: 20, imageType: 1, format: 165, extent: { width: 24, height: 24, depth: 1 }, mipLevels: 4, arrayLayers: 1, samples: 1, usage: 0x1 | 0x2 | 0x4 });
		cl.post({ op: "vkCreateBuffer", id: 30, size: 64, usage: 0x1 | 0x2 });
		const blk = new Uint8Array(64).map((_, i) => (i * 53 + 5) & 255);
		cl.post({ op: "writeBuffer", buffer: 30, offset: 0 }, blk);
		const r = (off, w) => ({ bufferOffset: off, imageSubresource: { aspectMask: 1, mipLevel: 3, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: w, height: w, depth: 1 } });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdCopyBufferToImage", srcBuffer: 30, dstImage: 20, dstImageLayout: 7, regions: [r(0, 3)] },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 20, srcImageLayout: 6, dstBuffer: 30, regions: [r(32, 3)] },
		] });
		const o = (await cl.req({ op: "readBuffer", buffer: 30, offset: 32, size: 16 })).bin;
		check("ASTC 6x6 level 3x3: buffer to image and back", o.every((v, i) => v === blk[i]) && !cl.closedByHost, `lost ${cl.lost}`);
	} else check("ASTC copies: skipped (no texture-compression-astc)", true);

	// #3: a texture and a sampler left unwritten get placeholders (logged
	// once, the shader reads zeros); a sampler binding with immutable
	// samplers needs no write
	{
		const cl = fresh();
		compute(cl, "tex.comp", [2, 0, 7]);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 64, usage: 0x20 });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 5, dstBinding: 2, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 0, range: -1 }] }] });
		const before = logs.length;
		dispatch(cl);
		dispatch(cl);
		const o = new Float32Array(words((await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: 20 })).bin).buffer);
		const lines = logs.slice(before).filter((l) => /^\[rules\] kwvk:.*not written/.test(l));
		check("unwritten texture and sampler: placeholders bound, zeros read, logged once", [...o].join() === "0,0,0,0,7" && lines.length === 1 && /set binding 0 not written: a placeholder texture/.test(lines[0]) && !cl.closedByHost, `${[...o].join()} | ${lines.join(" / ")} | lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		const cl = fresh();
		cl.post({ op: "vkCreateSampler", id: 40, magFilter: 0, minFilter: 0 });
		compute(cl, "tex.comp", [2, 0, 7], { 1: { immutableSamplers: [40] } });
		cl.post({ op: "vkCreateBuffer", id: 10, size: 64, usage: 0x20 });
		cl.post({ op: "vkCreateImage", id: 41, imageType: 1, format: 37, extent: { width: 1, height: 1, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x4 | 0x2 });
		cl.post({ op: "vkCreateImageView", id: 42, image: 41, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
			{ dstSet: 5, dstBinding: 0, descriptorType: 2, imageInfo: [{ imageView: 42, imageLayout: 5 }] },
			{ dstSet: 5, dstBinding: 2, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 0, range: -1 }] },
		] });
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: 41, color: { float32: [1, 0, 0, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] }] });
		const before = logs.length;
		dispatch(cl);
		const o = new Float32Array(words((await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: 20 })).bin).buffer);
		const lines = logs.slice(before).filter((l) => /^\[rules\] kwvk:/.test(l));
		check("immutable sampler unwritten: the layout's sampler bound, the texture read, nothing logged", [...o].join() === "1,0,0,1,7" && !lines.length && !cl.closedByHost, `${[...o].join()} | ${lines.join(" / ")} | lost ${cl.lost}`);
		cl.conn.close();
	}

	// #1: vkCmdDrawIndirect / vkCmdDrawIndexedIndirect with drawCount > 1 and
	// a stride larger than the record: each record drawn, the bytes between
	// records never read; a drawCount past the buffer's end draws its whole records
	{
		const cl = fresh();
		const W = 64;
		cl.post({ op: "vkCreateImage", id: 50, imageType: 1, format: 37, extent: { width: W, height: W, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 51, image: 50, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 52, pAttachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0, stencilLoadOp: 2, stencilStoreOp: 1, initialLayout: 0, finalLayout: 6 }], pSubpasses: [{ pipelineBindPoint: 0, pColorAttachments: [{ attachment: 0, layout: 2 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 53, renderPass: 52, attachments: [51], width: W, height: W, layers: 1 });
		cl.post({ op: "vkCreateShaderModule", id: 54 }, fake("pos.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 55 }, fake("red.frag"));
		cl.post({ op: "vkCreatePipelineLayout", id: 56, setLayouts: [], pushConstantRanges: [] });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: 57, layout: 56, renderPass: 52, subpass: 0,
			stages: [{ stage: 1, module: 54, pName: "main" }, { stage: 0x10, module: 55, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 }, rasterizationState: { polygonMode: 0, cullMode: 0, frontFace: 0, lineWidth: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: W, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: W } }] },
			multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ blendEnable: 0, colorWriteMask: 15 }] },
		});
		// six small triangles, one around each of six cells (8 px from the centre of cell k at x = 8 + 10k... in clip space)
		const cells = [0, 1, 2, 3, 4, 5].map((k) => [-0.9 + k * 0.3, 0]);
		const tri = (cx, cy) => [cx - 0.1, cy - 0.1, cx + 0.1, cy - 0.1, cx, cy + 0.1];
		cl.post({ op: "vkCreateBuffer", id: 58, size: 6 * 24, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: 58, offset: 0 }, u8(new Float32Array(cells.flatMap(([x, y]) => tri(x, y)))));
		cl.post({ op: "vkCreateBuffer", id: 59, size: 64, usage: 0x40 });
		cl.post({ op: "writeBuffer", buffer: 59, offset: 0 }, u8(new Uint32Array(16).map((_, i) => i)));
		// non-indexed: records {3, 1, 3k, 0} for k = 0, 1, 2 at stride 32; the gap holds {3, 1, 15, 0} (cell 5), never to be drawn
		const ind = new Uint32Array(64);
		for (let k = 0; k < 3; k++) ind.set([3, 1, 3 * k, 0, 3, 1, 15, 0], 8 * k);
		// indexed at 112: records {3, 1, 9, 0, 0} and {3, 1, 12, 0, 0} at stride 28; the gap's two words would shift a packed read
		ind.set([3, 1, 9, 0, 0, 7, 7, 3, 1, 12, 0, 0], 28);
		cl.post({ op: "vkCreateBuffer", id: 60, size: 256, usage: 0x100 });
		cl.post({ op: "writeBuffer", buffer: 60, offset: 0 }, u8(ind));
		cl.post({ op: "vkCreateBuffer", id: 61, size: W * W * 4, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 52, framebuffer: 53, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: W } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 57 },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [58], offsets: [0] },
			{ c: "vkCmdBindIndexBuffer", buffer: 59, offset: 0, indexType: 1 },
			{ c: "vkCmdDrawIndirect", buffer: 60, offset: 0, drawCount: 3, stride: 32 },
			{ c: "vkCmdDrawIndexedIndirect", buffer: 60, offset: 112, drawCount: 2, stride: 28 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 50, srcImageLayout: 6, dstBuffer: 61, regions: [{ bufferOffset: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: W, depth: 1 } }] },
		] });
		const px = (await cl.req({ op: "readBuffer", buffer: 61, offset: 0, size: W * W * 4 })).bin;
		const red = cells.map(([x]) => px[(32 * W + Math.round((x + 1) * 32)) * 4] === 255 ? 1 : 0).join("");
		check("multi-draw indirect: drawCount 3 at stride 32, indexed drawCount 2 at stride 28", red === "111110" && !cl.closedByHost, `cells drawn ${red} (want 111110) | lost ${cl.lost}`);
		// drawCount 5 on a buffer with 3 whole records at stride 32 and 4 bytes of a fourth: 3 drawn, nothing refused
		cl.post({ op: "vkCreateBuffer", id: 62, size: 100, usage: 0x100 });
		cl.post({ op: "writeBuffer", buffer: 62, offset: 0 }, u8(ind.slice(0, 25)));
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 52, framebuffer: 53, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: W } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 57 },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [58], offsets: [0] },
			{ c: "vkCmdDrawIndirect", buffer: 62, offset: 0, drawCount: 5, stride: 32 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 50, srcImageLayout: 6, dstBuffer: 61, regions: [{ bufferOffset: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: W, depth: 1 } }] },
		] });
		const px2 = (await cl.req({ op: "readBuffer", buffer: 61, offset: 0, size: W * W * 4 })).bin;
		const red2 = cells.map(([x]) => px2[(32 * W + Math.round((x + 1) * 32)) * 4] === 255 ? 1 : 0).join("");
		check("multi-draw indirect: drawCount past the buffer's end draws its whole records", red2 === "111000" && !cl.closedByHost, `cells drawn ${red2} (want 111000) | lost ${cl.lost}`);
		// indexed triangle fans with primitive restart (uint16, firstIndex 1): two
		// quads [0,1,2,3] and [4,5,6,7] rewritten as lists before the pass; as
		// plain lists each quad would be half drawn
		cl.post({
			op: "vkCreateGraphicsPipelines", id: 80, layout: 56, renderPass: 52, subpass: 0,
			stages: [{ stage: 1, module: 54, pName: "main" }, { stage: 0x10, module: 55, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 5, primitiveRestartEnable: 1 }, rasterizationState: { polygonMode: 0, cullMode: 0, frontFace: 0, lineWidth: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: W, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: W } }] },
			multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ blendEnable: 0, colorWriteMask: 15 }] },
		});
		const quad = (x0, x1) => [x0, -0.5, x1, -0.5, x1, 0.5, x0, 0.5];
		cl.post({ op: "vkCreateBuffer", id: 81, size: 64, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: 81, offset: 0 }, u8(new Float32Array([...quad(-0.9, -0.1), ...quad(0.1, 0.9)])));
		cl.post({ op: "vkCreateBuffer", id: 82, size: 20, usage: 0x40 });
		cl.post({ op: "writeBuffer", buffer: 82, offset: 0 }, u8(new Uint16Array([99, 0, 1, 2, 3, 0xffff, 4, 5, 6, 7])));
		const before = logs.length;
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 52, framebuffer: 53, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: W } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 80 },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [81], offsets: [0] },
			{ c: "vkCmdBindIndexBuffer", buffer: 82, offset: 0, indexType: 0 },
			{ c: "vkCmdDrawIndexed", indexCount: 9, instanceCount: 1, firstIndex: 1, vertexOffset: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 50, srcImageLayout: 6, dstBuffer: 61, regions: [{ bufferOffset: 0, imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: W, height: W, depth: 1 } }] },
		] });
		const px3 = (await cl.req({ op: "readBuffer", buffer: 61, offset: 0, size: W * W * 4 })).bin;
		const at3 = (x, y) => (px3[(Math.floor((1 - y) * 32) * W + Math.floor((x + 1) * 32)) * 4] === 255 ? 1 : 0);
		const corners = [-0.5, 0.5].map((cx) => [at3(cx - 0.3, -0.35), at3(cx + 0.3, -0.35), at3(cx + 0.3, 0.35), at3(cx - 0.3, 0.35)].join("")).join(" ") + ` outside ${at3(0, 0)}${at3(-0.5, 0.8)}`;
		const fanLogs = logs.slice(before).filter((l) => /^\[rules\] kwvk:.*fan/.test(l));
		check("indexed triangle fans with primitive restart drawn as their triangles", corners === "1111 1111 outside 00" && !fanLogs.length && !cl.closedByHost, `${corners} (want 1111 1111 outside 00) | ${fanLogs.join(" / ")} | lost ${cl.lost}`);
		// a misaligned storage binding in a draw: device lost, named (a render pass cannot copy it aside)
		cl.post({ op: "vkCreateShaderModule", id: 70 }, fake("sbo.frag"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 71, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x10 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 72, setLayouts: [71], pushConstantRanges: [] });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: 73, layout: 72, renderPass: 52, subpass: 0,
			stages: [{ stage: 1, module: 54, pName: "main" }, { stage: 0x10, module: 70, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 }, rasterizationState: { polygonMode: 0, cullMode: 0, frontFace: 0, lineWidth: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: W, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: W } }] },
			multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ blendEnable: 0, colorWriteMask: 15 }] },
		});
		cl.post({ op: "vkCreateBuffer", id: 74, size: 8192, usage: 0x20 });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 75, layout: 71 }] });
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [{ dstSet: 75, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 74, offset: 4480, range: 256 }] }] });
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdBeginRenderPass", renderPass: 52, framebuffer: 53, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: W } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 73 },
			{ c: "vkCmdBindDescriptorSets", pipelineBindPoint: 0, layout: 72, firstSet: 0, descriptorSets: [75], dynamicOffsets: [] },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [58], offsets: [0] },
			{ c: "vkCmdDraw", vertexCount: 3, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
		] });
		const serr = await sync(cl);
		check("storage binding at offset 4480 in a draw: device lost, named", /at offset 4480, not a multiple of minStorageBufferOffsetAlignment \(256\)/.test(cl.lost) && serr !== "answered", `lost ${cl.lost}`);
	}

	// storage bindings at offsets WebGPU refuses (4480: ggml-vulkan's matmul
	// views; 4482: off a word boundary) in a dispatch: bound as scratch
	// copies, the writable one copied back; the bytes around stay
	{
		const cl = fresh();
		cl.post({ op: "vkCreateShaderModule", id: 1 }, fake("double.comp"));
		cl.post({ op: "vkCreateDescriptorSetLayout", id: 2, bindings: [{ binding: 0, descriptorType: 7, descriptorCount: 1, stageFlags: 0x20 }] });
		cl.post({ op: "vkCreatePipelineLayout", id: 3, setLayouts: [2], pushConstantRanges: [] });
		cl.post({ op: "vkCreateComputePipelines", id: 4, layout: 3, stage: { stage: 0x20, module: 1, pName: "main", pSpecializationInfo: { mapEntries: [{ constantID: 0, offset: 0, size: 4 }], data: [3, 0, 0, 0] } } });
		cl.post({ op: "vkAllocateDescriptorSets", sets: [{ id: 5, layout: 2 }, { id: 6, layout: 2 }] });
		const N = 8192;
		const init = new Uint8Array(N).map((_, i) => (i * 29 + 3) & 255);
		cl.post({ op: "vkCreateBuffer", id: 10, size: N, usage: 0x20 });
		cl.post({ op: "writeBuffer", buffer: 10, offset: 0 }, init);
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
			{ dstSet: 5, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 4480, range: 256 }] },
			{ dstSet: 6, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 6146, range: 256 }] },
		] });
		dispatch(cl, 5);
		dispatch(cl, 6);
		const got = (await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: N })).bin;
		// expected: 64 little-endian words at 4480 and at 6146 tripled
		const want = init.slice();
		const dv = new DataView(want.buffer);
		for (const base of [4480, 6146]) for (let i = 0; i < 64; i++) dv.setUint32(base + 4 * i, Math.imul(dv.getUint32(base + 4 * i, true), 3) >>> 0, true);
		const bad = want.findIndex((v, i) => v !== got[i]);
		check("storage bindings at offsets 4480 and 6146 in dispatches: scratch copies, written back exactly", bad < 0 && !cl.closedByHost, bad < 0 ? "" : `byte ${bad}: ${got[bad]} != ${want[bad]} | lost ${cl.lost}`);
		cl.conn.close();
	}
	{
		const cl = fresh();
		compute(cl, "copyro.comp", [7, 7]);
		cl.post({ op: "vkCreateBuffer", id: 10, size: 8192, usage: 0x20 });
		cl.post({ op: "vkCreateBuffer", id: 11, size: 256, usage: 0x20 });
		const init = new Uint32Array(2048).map((_, i) => i * 7 + 1);
		cl.post({ op: "writeBuffer", buffer: 10, offset: 0 }, u8(init));
		cl.post({ op: "vkUpdateDescriptorSets", descriptorWrites: [
			{ dstSet: 5, dstBinding: 0, descriptorType: 7, bufferInfo: [{ buffer: 10, offset: 4480, range: 256 }] },
			{ dstSet: 5, dstBinding: 1, descriptorType: 7, bufferInfo: [{ buffer: 11, offset: 0, range: -1 }] },
		] });
		dispatch(cl);
		const o = words((await cl.req({ op: "readBuffer", buffer: 11, offset: 0, size: 256 })).bin);
		check("read-only storage binding at offset 4480 in a dispatch", o.every((v, i) => v === init[1120 + i]) && !cl.closedByHost, `${o[0]} ${o[63]} | lost ${cl.lost}`);
		cl.conn.close();
	}
}

let perf = "";
let large = "";

// --- robustness: lifecycle, malformed input, device loss --------------------

async function robustness(device, adapter) {
	const renderer = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => logs.push(`[robust] ${l}`) });
	let escaped = 0;
	const onErr = () => escaped++;
	addEventListener("error", onErr);
	addEventListener("unhandledrejection", onErr);

	// 200 connections that allocate, some closed mid-frame without waiting
	for (let i = 0; i < 200; i++) {
		const cl = new Client(renderer);
		cl.chunky = false;
		cl.post({ op: "vkCreateBuffer", id: 1, size: 4096, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: 1, offset: 0 }, new Uint8Array(4096));
		cl.post({ op: "vkCreateImage", id: 2, imageType: 1, format: 44, extent: { width: 64, height: 64, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 });
		cl.post({ op: "vkCreateImageView", id: 3, image: 2, viewType: 1, format: 44, subresourceRange: { aspectMask: 1, levelCount: 1, layerCount: 1 } });
		cl.post({ op: "vkCreateQueryPool", id: 4, queryType: 0, queryCount: 4 });
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: 2, color: { float32: [1, 0, 0, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] }] });
		if (i % 2) await cl.req({ op: "present", image: 2, readback: 1 });
		else cl.post({ op: "present", image: 2, readback: 1, r: 99 });
		cl.conn.close();
	}
	await device.queue.onSubmittedWorkDone();
	await new Promise((r) => setTimeout(r, 300));
	let st = renderer.stats;
	check("lifecycle: 200 connections leave nothing alive", st.liveGpu === 0 && st.liveObjects === 0, `liveGpu ${st.liveGpu} liveObjects ${st.liveObjects}`);

	// large buffers: a 64 MiB writeBuffer fed in 64 KiB chunks, read back whole
	{
		const cl = new Client(renderer);
		cl.chunky = false;
		const N = 64 << 20;
		cl.post({ op: "vkCreateBuffer", id: 1, size: N, usage: 0x20 | 0x3 });
		const data = new Uint8Array(N);
		const w32 = new Uint32Array(data.buffer);
		for (let i = 0; i < w32.length; i += 1024) w32[i] = i * 2654435761;
		w32[w32.length - 1] = 0xdeadbeef;
		const f = frame({ op: "writeBuffer", buffer: 1, offset: 0 }, data);
		const t0 = performance.now();
		for (let i = 0; i < f.length; i += 65536) cl.conn.feed(f.subarray(i, i + 65536));
		await cl.req({ op: "sync" });
		const t1 = performance.now();
		const rb = await cl.req({ op: "readBuffer", buffer: 1, offset: 0, size: N });
		const t2 = performance.now();
		const r32 = new Uint32Array(rb.bin.buffer, rb.bin.byteOffset, rb.bin.length >> 2);
		let ok = rb.bin.length === N && r32[r32.length - 1] === 0xdeadbeef;
		for (let i = 0; ok && i < r32.length; i += 1024) ok = r32[i] === w32[i];
		const mb = (ms) => ((N / (1 << 20)) / (ms / 1000)).toFixed(0);
		large = `write ${(t1 - t0).toFixed(0)} ms (${mb(t1 - t0)} MiB/s), read ${(t2 - t1).toFixed(0)} ms (${mb(t2 - t1)} MiB/s)`;
		check(`64 MiB writeBuffer/readBuffer: ${large}`, ok);
		cl.conn.close();
	}

	// malformed input
	let rnd = 12345;
	const rand = () => ((rnd = (rnd * 1103515245 + 12345) >>> 0) / 2 ** 32);
	const pick = (a) => a[Math.floor(rand() * a.length)];
	const ops = ["hello", "sync", "destroy", "vkCreateBuffer", "writeBuffer", "readBuffer", "vkCreateImage", "vkCreateImageView", "vkCreateSampler", "vkCreateShaderModule", "vkCreateDescriptorSetLayout", "vkCreatePipelineLayout", "vkAllocateDescriptorSets", "vkUpdateDescriptorSets", "vkCreateRenderPass", "vkCreateFramebuffer", "vkCreateGraphicsPipelines", "vkCreateComputePipelines", "vkQueueSubmit", "present", "vkCreateQueryPool", "getQueryPoolResults", "vkResetQueryPool", "nonsense", "__proto__", "constructor", "toString"];
	const cmdNames = ["vkCmdDraw", "vkCmdDrawIndexed", "vkCmdBeginRenderPass", "vkCmdEndRenderPass", "vkCmdCopyBuffer", "vkCmdCopyBufferToImage", "vkCmdBlitImage", "vkCmdFillBuffer", "vkCmdUpdateBuffer", "vkCmdPushConstants", "vkCmdBindPipeline", "vkCmdBindDescriptorSets", "vkCmdDrawIndirect", "vkCmdClearColorImage", "vkCmdBeginRendering", "vkCmdBeginQuery", "vkCmdCopyQueryPoolResults", "vkCmdResolveImage", "vkCmdSetViewport", "vkCmdDispatch", "bogus"];
	const keys = ["id", "size", "usage", "buffer", "offset", "image", "format", "extent", "width", "height", "depth", "mipLevels", "arrayLayers", "samples", "layout", "sets", "bindings", "regions", "cmds", "r", "ids", "queryPool", "queryCount", "firstQuery", "vertexCount", "drawCount", "stride", "data", "values", "stages", "module", "renderPass", "framebuffer", "attachments", "subpasses", "imageView", "colorAttachments", "dstBuffer", "srcBuffer", "dstImage", "srcImage", "imageExtent", "layerCount", "levelCount", "ranges", "readback"];
	const val = (depth) => {
		const t = rand();
		if (depth > 3 || t < 0.35) return pick([0, 1, 2, 3, -1, 7, 255, 4096, 65536, 2 ** 31, 2 ** 32 - 1, 2 ** 53, -(2 ** 40), 1e300, 0.5, NaN]);
		if (t < 0.45) return pick(["", "x", "vkCmdDraw", "__proto__", "9".repeat(50)]);
		if (t < 0.5) return pick([null, true, false]);
		if (t < 0.75) return Array.from({ length: Math.floor(rand() * 6) }, () => (rand() < 0.5 ? val(depth + 1) : obj(depth + 1)));
		return obj(depth + 1);
	};
	const obj = (depth) => {
		const o = {};
		for (let i = 0, n = Math.floor(rand() * 6); i < n; i++) o[pick(keys)] = val(depth);
		if (rand() < 0.3) o.c = pick(cmdNames);
		return o;
	};
	// a malformed message the host cannot answer (no "r") loses the device:
	// the connection is ended (with a {"lost"} frame) and the fuzzer makes a new one
	let fz = new Client(renderer);
	let losses = 0;
	let lostFrames = 0;
	for (let i = 0; i < 3000; i++) {
		if (i % 25 === 0) await new Promise((r) => setTimeout(r, 0)); // let the host run what was fed
		if (fz.closedByHost) {
			losses++;
			if (fz.lost) lostFrames++;
			fz = new Client(renderer);
		}
		const m = obj(0);
		m.op = pick(ops);
		if (m.op === "vkQueueSubmit") m.cmds = Array.from({ length: Math.floor(rand() * 8) }, () => ({ ...obj(1), c: pick(cmdNames) }));
		if (rand() < 0.5) m.id = 1 + Math.floor(rand() * 20);
		if (rand() < 0.3) m.r = 100000 + i;
		const bin = rand() < 0.2 ? new Uint8Array(Math.floor(rand() * 64) * 4) : undefined;
		fz.conn.feed(frame(m, bin));
	}
	// a frame whose JSON is not JSON, a jsonLen past the frame, then a sane request
	const bad = new Uint8Array(16);
	new DataView(bad.buffer).setUint32(0, 8, true);
	new DataView(bad.buffer).setUint32(4, 4, true);
	bad.set([0x7b, 0x7b, 0x7b, 0x7b], 8);
	fz = new Client(renderer);
	fz.conn.feed(bad);
	await new Promise((r) => setTimeout(r, 100));
	const badJsonLost = fz.closedByHost === 1 && /bad JSON/.test(fz.lost);
	let alive = false;
	try {
		const fresh = new Client(renderer);
		await Promise.race([fresh.req({ op: "hello", version: 1 }), new Promise((_, j) => setTimeout(() => j(new Error("no reply")), 20000))]);
		alive = true;
		fresh.conn.close();
	} catch (e) {
		logs.push(`[robust] ${e.message}`);
	}
	check("fuzz: 3000 random messages: each connection the host ended said why, a new one answers", alive && losses > 0 && lostFrames === losses && badJsonLost, `alive ${alive} losses ${losses} with reason ${lostFrames} bad JSON lost ${badJsonLost}`);
	// absurd frame length: the host ends the stream instead of buffering 4 GiB
	fz = new Client(renderer);
	const huge = new Uint8Array(8);
	new DataView(huge.buffer).setUint32(0, 0xfffffff0, true);
	fz.conn.feed(huge);
	check("fuzz: absurd frame length closes the stream", fz.closedByHost === 1);
	await device.queue.onSubmittedWorkDone();
	await new Promise((r) => setTimeout(r, 300));
	st = renderer.stats;
	check("fuzz: no escaped exceptions, nothing left alive", escaped === 0 && st.liveGpu === 0 && st.liveObjects === 0, `escaped ${escaped} liveGpu ${st.liveGpu} liveObjects ${st.liveObjects} errors ${st.errors}`);
	removeEventListener("error", onErr);
	removeEventListener("unhandledrejection", onErr);
}

// External present (vk/PROTOCOL.md, Amendments, "External present"): the
// hello's token, exportImages, present without pixels, and renderer.external()
// resolving (token << 32 | export id) to the image's picture, with every way
// a ref must come out null.
async function externalPresent(device, adapter) {
	const renderer = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => logs.push(`[ext] ${l}`) });
	const cl = new Client(renderer);
	const h = (await cl.req({ op: "hello", version: 1 })).json;
	const token = h.external?.token;
	check("external: hello carries a token", Number.isInteger(token) && token > 0 && token <= 0xffffffff, JSON.stringify(h.external));
	const other = new Client(renderer);
	const t2 = (await other.req({ op: "hello", version: 1 })).json.external?.token;
	check("external: tokens differ per connection", t2 && t2 !== token, `${token} ${t2}`);
	const W = 8, H = 6, AR24 = 0x34325241, XR24 = 0x34325258, AB24 = 0x34324241;
	const image = (id) => cl.post({ op: "vkCreateImage", id, imageType: 1, format: 44 /* B8G8R8A8_UNORM */, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x10 | 0x1 | 0x2 });
	image(1);
	image(2);
	image(3);
	const ids = (await cl.req({ op: "exportImages", images: [1, 2] })).json.ids;
	const again = (await cl.req({ op: "exportImages", images: [2] })).json.ids;
	check("external: export ids", JSON.stringify(ids) === "[1,2]" && JSON.stringify(again) === "[2]", `${JSON.stringify(ids)} ${JSON.stringify(again)}`);
	// premultiplied: R 0.5, G 0.25, B 0, A 0.5 (straight 255,128,0 at alpha 128)
	cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: 1, color: { float32: [0.5, 0.25, 0, 0.5] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] }] });
	const before = renderer.stats.bytesRead;
	const pr = await cl.req({ op: "present", image: 1, readback: 0, external: 1 });
	const id = (lo, tok = token) => (BigInt(tok) << 32n) | BigInt(lo);
	const px = (bmp) => {
		if (!bmp) return "null";
		const cv = new OffscreenCanvas(W, H), g = cv.getContext("2d");
		g.drawImage(bmp, 0, 0);
		bmp.close();
		return Array.from(g.getImageData(3, 3, 1, 1).data).join(",");
	};
	const near = (s, want) => s !== "null" && s.split(",").every((v, i) => Math.abs(Number(v) - want[i]) <= 3);
	const a = px(renderer.external({ id: id(ids[0]), width: W, height: H, format: AR24, flags: 0 }));
	const x = px(renderer.external({ id: id(ids[0]), width: W, height: H, format: XR24, flags: 0 }));
	check("external: present replies without pixels", pr.json.width === W && pr.json.height === H && !pr.bin.length && renderer.stats.bytesRead === before && renderer.stats.externalPresents === 1, JSON.stringify(pr.json));
	check("external: ARGB8888 resolves premultiplied", near(a, [255, 128, 0, 128]), a);
	check("external: XRGB8888 resolves opaque", near(x, [128, 64, 0, 255]), x);
	const nulls = {
		"a wrong token": renderer.external({ id: id(ids[0], token ^ 1), width: W, height: H, format: AR24, flags: 0 }),
		"the other connection's token": renderer.external({ id: id(ids[0], t2), width: W, height: H, format: AR24, flags: 0 }),
		"an unknown export id": renderer.external({ id: id(99), width: W, height: H, format: AR24, flags: 0 }),
		"a wrong size": renderer.external({ id: id(ids[0]), width: W + 1, height: H, format: AR24, flags: 0 }),
		"a wrong byte order": renderer.external({ id: id(ids[0]), width: W, height: H, format: AB24, flags: 0 }),
		"y_invert": renderer.external({ id: id(ids[0]), width: W, height: H, format: AR24, flags: 1 }),
		"an image never presented": renderer.external({ id: id(ids[1]), width: W, height: H, format: AR24, flags: 0 }),
		"a number id": renderer.external({ id: Number(id(ids[0])), width: W, height: H, format: AR24, flags: 0 }),
	};
	// pictures closed unused (what a compositor that skips a frame does), at a window's size
	cl.post({ op: "vkCreateImage", id: 9, imageType: 1, format: 44, extent: { width: 500, height: 500, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x10 | 0x1 | 0x2 });
	const big = (await cl.req({ op: "exportImages", images: [9] })).json.ids[0];
	for (let i = 0; i < 4; i++) {
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: 9, color: { float32: [0, 0, 1, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, layerCount: 1 }] }] });
		await cl.req({ op: "present", image: 9, readback: 0, external: 1 });
		renderer.external({ id: id(big), width: 500, height: 500, format: XR24, flags: 0 })?.close();
	}
	await cl.req({ op: "sync" });
	await new Promise((r) => setTimeout(r, 300));
	check("external: pictures closed unused keep the device", !renderer.isLost, `lost ${renderer.isLost}`);
	const notNull = Object.entries(nulls).filter(([, v]) => v !== null).map(([k]) => k);
	check("external: refs that are not the image's resolve to null", !notNull.length, notNull.join(", "));
	let unexported = "";
	await cl.req({ op: "present", image: 3, readback: 0, external: 1 }).catch((e) => (unexported = e.message));
	check("external: present of an unexported image fails", /not exported/.test(unexported), unexported);
	// destroyed: null; its export id is never given again
	cl.post({ op: "destroy", ids: [1] });
	cl.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 44, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x10 | 0x1 | 0x2 });
	const ids2 = (await cl.req({ op: "exportImages", images: [1] })).json.ids;
	await cl.req({ op: "present", image: 1, readback: 0, external: 1 });
	const gone = renderer.external({ id: id(ids[0]), width: W, height: H, format: AR24, flags: 0 });
	check("external: a destroyed image's id resolves to null, ids are not reused", gone === null && ids2[0] === big + 1, `${gone} new id ${ids2[0]}`);
	cl.conn.close();
	const closed = renderer.external({ id: id(ids2[0]), width: W, height: H, format: AR24, flags: 0 });
	check("external: a closed connection's ids resolve to null", closed === null && renderer.stats.externalImages === 6, `${closed} images ${renderer.stats.externalImages}`);
	other.conn.close();
	// a renderer told not to offer it (the SDK's canvas probe failed): no token, exportImages refused
	const off = new VkRenderer({ device, adapter, shaders: fakeTranslator, external: false, log: (l) => logs.push(`[ext-off] ${l}`) });
	const co = new Client(off);
	const ho = (await co.req({ op: "hello", version: 1 })).json;
	co.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 44, extent: { width: W, height: H, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, tiling: 0, usage: 0x10 | 0x1 | 0x2 });
	let refused = "";
	await co.req({ op: "exportImages", images: [1] }).catch((e) => (refused = e.message));
	check("external: not offered: no token, exports refused", !ho.external && /not offered/.test(refused), `${JSON.stringify(ho.external)} ${refused}`);
	co.conn.close();
}

/**
 * Timestamp queries as ggml-vulkan's GGML_VK_PERF_LOGGER uses them: a host
 * reset, timestamps spread over several submits, one vkGetQueryPoolResults.
 * WebGPU resolves timestamps to nanoseconds when they are resolved, and a
 * backend's conversion may change between resolves (Dawn on Metal refines
 * its tick period as it runs): emulated here by each resolve adding a
 * smaller offset. Also a sample the backend did not write (it reads 0), and
 * whether a timestamp sits in an empty pass (stage-boundary backends may not
 * sample those).
 */
async function timestamps(device, adapter) {
	if (!device.features.has("timestamp-query")) return log("skip timestamps (the device has no timestamp-query)");
	const renderer = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => log(`[ts] ${l}`) });
	const cl = new Client(renderer);
	await cl.req({ op: "hello", version: 1 });
	const E = GPUCommandEncoder.prototype, D = GPUDevice.prototype, P = GPUComputePassEncoder.prototype;
	const orig = { resolve: E.resolveQuerySet, begin: E.beginComputePass, createBuffer: D.createBuffer, dispatch: P.dispatchWorkgroups, end: P.end };
	const shift = device.createComputePipeline({
		layout: "auto",
		compute: {
			entryPoint: "main",
			module: device.createShaderModule({ code: `
@group(0) @binding(0) var<storage, read_write> v: array<u32>;
@group(0) @binding(1) var<uniform> p: vec4u;
@compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id: vec3u) {
	if (id.x < p.y) { let i = p.x / 4u + id.x * 2u + 1u; v[i] = v[i] + p.z; }
}` }),
		},
	});
	let resolves = 0, drop = -1, tsPasses = 0, emptyTs = 0;
	const passes = new WeakMap();
	D.createBuffer = function (desc) {
		// resolve targets also writable by the shift above
		return orig.createBuffer.call(this, desc.usage & 512 ? { ...desc, usage: desc.usage | 128 | 8 } : desc);
	};
	E.resolveQuerySet = function (set, first, n, dst, off) {
		orig.resolve.call(this, set, first, n, dst, off);
		const u = orig.createBuffer.call(device, { size: 16, usage: 64 | 8 });
		device.queue.writeBuffer(u, 0, new Uint32Array([off, n, 100 - ++resolves, 0]));
		const pass = orig.begin.call(this, {});
		pass.setPipeline(shift);
		pass.setBindGroup(0, device.createBindGroup({ layout: shift.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: dst } }, { binding: 1, resource: { buffer: u } }] }));
		orig.dispatch.call(pass, Math.ceil(n / 64));
		orig.end.call(pass);
		if (drop >= first && drop < first + n) this.clearBuffer(dst, off + (drop - first) * 8, 8);
	};
	E.beginComputePass = function (desc) {
		const pass = orig.begin.call(this, desc);
		if (desc?.timestampWrites) {
			passes.set(pass, 0);
			tsPasses++;
		}
		return pass;
	};
	P.dispatchWorkgroups = function (...a) {
		if (passes.has(this)) passes.set(this, passes.get(this) + 1);
		return orig.dispatch.apply(this, a);
	};
	P.end = function () {
		if (passes.get(this) === 0) emptyTs++;
		return orig.end.call(this);
	};
	try {
		const qp = 1, fb = 2;
		const ts = (q) => ({ c: "vkCmdWriteTimestamp", pipelineStage: 1, queryPool: qp, query: q });
		const fill = { c: "vkCmdFillBuffer", dstBuffer: fb, dstOffset: 0, size: 4096, data: 7 };
		const values = (r) => [...new BigUint64Array(r.bin.buffer.slice(r.bin.byteOffset, r.bin.byteOffset + r.bin.length))];
		cl.post({ op: "vkCreateQueryPool", id: qp, queryType: 2, queryCount: 8 });
		cl.post({ op: "vkCreateBuffer", id: fb, size: 4096, usage: 0x2 });
		// three submits, as ggml splits a graph, then one read
		cl.post({ op: "vkResetQueryPool", queryPool: qp, firstQuery: 0, queryCount: 8 });
		cl.post({ op: "vkQueueSubmit", cmds: [ts(0), fill, ts(1)] });
		cl.post({ op: "vkQueueSubmit", cmds: [fill, ts(2), fill, ts(3)] });
		cl.post({ op: "vkQueueSubmit", cmds: [ts(4)] });
		const r = await cl.req({ op: "getQueryPoolResults", queryPool: qp, firstQuery: 0, queryCount: 5 });
		const v = values(r);
		const d = v.slice(1).map((x, i) => x - v[i]);
		check("timestamps over three submits: monotonic, in nanoseconds", r.json.available.join() === "1,1,1,1,1" && v[0] > 0n && d.every((x) => x >= 0n && x < 1_000_000_000n), `deltas ${d.join(" ")} ns, available ${r.json.available}`);
		check("timestamps not in empty passes", tsPasses >= 5 && emptyTs === 0, `${emptyTs} of ${tsPasses} timestamp passes empty`);
		// a sample the backend did not write reads 0: never earlier than the one before it
		drop = 1;
		cl.post({ op: "vkResetQueryPool", queryPool: qp, firstQuery: 0, queryCount: 8 });
		cl.post({ op: "vkQueueSubmit", cmds: [ts(0), fill, ts(1), fill, ts(2)] });
		const v2 = values(await cl.req({ op: "getQueryPoolResults", queryPool: qp, firstQuery: 0, queryCount: 3 }));
		check("timestamps: an unwritten sample repeats the previous one", v2[0] > 0n && v2[1] === v2[0] && v2[2] >= v2[1], `${v2.join(" ")}`);
	} finally {
		Object.assign(E, { resolveQuerySet: orig.resolve, beginComputePass: orig.begin });
		Object.assign(P, { dispatchWorkgroups: orig.dispatch, end: orig.end });
		D.createBuffer = orig.createBuffer;
		cl.conn.close();
	}
}

// 3D images rendered and cleared by slice (a 2D view of a slice as an
// attachment, vkCmdClearColorImage on every slice of each level), and
// B10G11R11_UFLOAT as a render target as far as the device's caps say
async function imageCases(device, adapter) {
	const fake = (name) => new TextEncoder().encode(`FAKE:${name}`);
	const fresh = (renderer) => {
		const cl = new Client(renderer);
		cl.chunky = false;
		return cl;
	};
	const renderer = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => log(`[image] ${l}`) });
	const W = 8, D = 4;
	const sub = (mip, layer = 0) => ({ aspectMask: 1, mipLevel: mip, baseArrayLayer: layer, layerCount: 1 });
	const region = (off, mip, w, h, d) => ({ bufferOffset: off, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: sub(mip), imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: w, height: h, depth: d } });
	const rgba = (o, i) => [o[i * 4], o[i * 4 + 1], o[i * 4 + 2], o[i * 4 + 3]].join(",");
	const RED = "255,0,0,255", GREEN = "0,255,0,255", BLUE = "0,0,255,255";
	{
		const cl = fresh(renderer);
		// RGBA8 8x8x4, two levels (8x8x4, 4x4x2), 2D_ARRAY_COMPATIBLE
		cl.post({ op: "vkCreateImage", id: 1, flags: 0x20, imageType: 2, format: 37, extent: { width: W, height: W, depth: D }, mipLevels: 2, arrayLayers: 1, samples: 1, usage: 0x10 | 0x1 | 0x2 });
		cl.post({ op: "vkCreateImageView", id: 2, image: 1, viewType: 1, format: 37, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 2, layerCount: 1 } });
		cl.post({ op: "vkCreateRenderPass", id: 3, attachments: [{ format: 37, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
		cl.post({ op: "vkCreateFramebuffer", id: 4, renderPass: 3, attachments: [2], width: W, height: W, layers: 1 });
		cl.post({ op: "vkCreateShaderModule", id: 5 }, fake("pos.vert"));
		cl.post({ op: "vkCreateShaderModule", id: 6 }, fake("red.frag"));
		cl.post({ op: "vkCreatePipelineLayout", id: 7, setLayouts: [], pushConstantRanges: [] });
		cl.post({
			op: "vkCreateGraphicsPipelines", id: 8, layout: 7, renderPass: 3, subpass: 0,
			stages: [{ stage: 1, module: 5, pName: "main" }, { stage: 0x10, module: 6, pName: "main" }],
			vertexInputState: { vertexBindingDescriptions: [{ binding: 0, stride: 8, inputRate: 0 }], vertexAttributeDescriptions: [{ location: 0, binding: 0, format: 103, offset: 0 }] },
			inputAssemblyState: { topology: 3 }, rasterizationState: { polygonMode: 0, cullMode: 0, frontFace: 0, lineWidth: 1 },
			viewportState: { viewports: [{ x: 0, y: 0, width: W, height: W, minDepth: 0, maxDepth: 1 }], scissors: [{ offset: { x: 0, y: 0 }, extent: { width: W, height: W } }] },
			multisampleState: { rasterizationSamples: 1 }, colorBlendState: { attachments: [{ blendEnable: 0, colorWriteMask: 15 }] },
		});
		// the left half of the slice: x in [-1, 0]
		cl.post({ op: "vkCreateBuffer", id: 9, size: 48, usage: 0x80 });
		cl.post({ op: "writeBuffer", buffer: 9, offset: 0 }, u8(new Float32Array([-1, -1, 0, -1, -1, 1, 0, -1, 0, 1, -1, 1])));
		const lvl0 = W * W * D * 4, lvl1 = 4 * 4 * 2 * 4;
		cl.post({ op: "vkCreateBuffer", id: 10, size: lvl0 + lvl1, usage: 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [
			// every slice of both levels green
			{ c: "vkCmdClearColorImage", image: 1, imageLayout: 7, color: { float32: [0, 1, 0, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 0, levelCount: -1, baseArrayLayer: 0, layerCount: -1 }] },
			// slice 2 of level 0: cleared blue by the render pass, its left half drawn red
			{ c: "vkCmdBeginRenderPass", renderPass: 3, framebuffer: 4, renderArea: { offset: { x: 0, y: 0 }, extent: { width: W, height: W } }, clearValues: [{ color: { float32: [0, 0, 1, 1] } }] },
			{ c: "vkCmdBindPipeline", pipelineBindPoint: 0, pipeline: 8 },
			{ c: "vkCmdBindVertexBuffers", firstBinding: 0, buffers: [9], offsets: [0] },
			{ c: "vkCmdDraw", vertexCount: 6, instanceCount: 1, firstVertex: 0, firstInstance: 0 },
			{ c: "vkCmdEndRenderPass" },
			{ c: "vkCmdCopyImageToBuffer", srcImage: 1, srcImageLayout: 6, dstBuffer: 10, regions: [region(0, 0, W, W, D), region(lvl0, 1, 4, 4, 2)] },
		] });
		const o = (await cl.req({ op: "readBuffer", buffer: 10, offset: 0, size: lvl0 + lvl1 })).bin;
		const bad = [];
		for (let z = 0; z < D; z++)
			for (let y = 0; y < W; y++)
				for (let x = 0; x < W; x++) {
					const want = z !== 2 ? GREEN : x < W / 2 ? RED : BLUE;
					const got = rgba(o, (z * W + y) * W + x);
					if (got !== want && bad.length < 6) bad.push(`level 0 slice ${z} (${x},${y}) ${got} != ${want}`);
				}
		for (let i = 0; i < 4 * 4 * 2; i++) if (rgba(o, lvl0 / 4 + i) !== GREEN && bad.length < 8) bad.push(`level 1 texel ${i} ${rgba(o, lvl0 / 4 + i)}`);
		check("3D image: every slice of both levels cleared, slice 2 cleared and drawn through a 2D view, the others untouched", !bad.length && !cl.closedByHost, `${bad.join("; ")}; lost ${cl.lost}`);
		cl.conn.close();
	}

	// B10G11R11_UFLOAT (122): R 1.0, G 0.5 (11-bit floats: 5-bit exponent, bias 15), B 0.25 (10-bit)
	const packed = (0x3c0 | (0x380 << 11) | (0x1a0 << 22)) >>> 0;
	const rg11 = async (r, label) => {
		const cl = fresh(r);
		const caps = (await cl.req({ op: "hello", version: 1 })).json.formats["122"] ?? 0;
		const want = r.device.features.has("rg11b10ufloat-renderable");
		const res = { caps };
		if (caps & 4) {
			// a render target: vkCmdClearColorImage, and a render pass that clears it
			cl.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 122, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 2, samples: 1, usage: 0x10 | 0x4 | 0x1 | 0x2 });
			cl.post({ op: "vkCreateImageView", id: 2, image: 1, viewType: 1, format: 122, subresourceRange: { aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 1, layerCount: 1 } });
			cl.post({ op: "vkCreateRenderPass", id: 3, attachments: [{ format: 122, samples: 1, loadOp: 1, storeOp: 0 }], subpasses: [{ colorAttachments: [{ attachment: 0, layout: 2 }] }] });
			cl.post({ op: "vkCreateFramebuffer", id: 4, renderPass: 3, attachments: [2], width: 4, height: 4, layers: 1 });
			cl.post({ op: "vkCreateBuffer", id: 5, size: 128, usage: 0x2 });
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdClearColorImage", image: 1, imageLayout: 7, color: { float32: [1, 0.5, 0.25, 1] }, ranges: [{ aspectMask: 1, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] },
				{ c: "vkCmdBeginRenderPass", renderPass: 3, framebuffer: 4, renderArea: { offset: { x: 0, y: 0 }, extent: { width: 4, height: 4 } }, clearValues: [{ color: { float32: [0.25, 1, 0.5, 1] } }] },
				{ c: "vkCmdEndRenderPass" },
				{ c: "vkCmdCopyImageToBuffer", srcImage: 1, srcImageLayout: 6, dstBuffer: 5, regions: [{ ...region(0, 0, 4, 4, 1), imageSubresource: { aspectMask: 1, mipLevel: 0, baseArrayLayer: 0, layerCount: 2 } }] },
			] });
			const o = new Uint32Array((await cl.req({ op: "readBuffer", buffer: 5, offset: 0, size: 128 })).bin.slice().buffer);
			// layer 1: R 0.25, G 1.0, B 0.5
			const second = (0x340 | (0x3c0 << 11) | (0x1c0 << 22)) >>> 0;
			res.ok = o.slice(0, 16).every((v) => v === packed) && o.slice(16).every((v) => v === second);
			res.got = `${o[0].toString(16)} ${o[16].toString(16)}`;
		} else {
			// not renderable here: a sampled image whose contents go through copies
			cl.post({ op: "vkCreateImage", id: 1, imageType: 1, format: 122, extent: { width: 4, height: 4, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x4 | 0x1 | 0x2 });
			cl.post({ op: "vkCreateBuffer", id: 5, size: 64, usage: 0x1 | 0x2 });
			cl.post({ op: "writeBuffer", buffer: 5, offset: 0 }, u8(new Uint32Array(16).fill(packed)));
			cl.post({ op: "vkQueueSubmit", cmds: [
				{ c: "vkCmdCopyBufferToImage", srcBuffer: 5, dstImage: 1, dstImageLayout: 7, regions: [region(0, 0, 4, 4, 1)] },
				{ c: "vkCmdFillBuffer", dstBuffer: 5, dstOffset: 0, size: 64, data: 0 },
				{ c: "vkCmdCopyImageToBuffer", srcImage: 1, srcImageLayout: 6, dstBuffer: 5, regions: [region(0, 0, 4, 4, 1)] },
			] });
			const o = new Uint32Array((await cl.req({ op: "readBuffer", buffer: 5, offset: 0, size: 64 })).bin.slice().buffer);
			res.ok = o.every((v) => v === packed);
			res.got = o[0].toString(16);
		}
		check(`B10G11R11_UFLOAT ${label}: caps ${caps} ${want ? "with" : "without"} rg11b10ufloat-renderable, ${caps & 4 ? "cleared (vkCmdClearColorImage, render pass) and read back" : "not a colour attachment, copied in and back"}`, (!!(caps & 4) === want) && (caps & 1) && res.ok && !cl.closedByHost, `${res.got}; lost ${cl.lost}`);
		cl.conn.close();
	};
	await rg11(renderer, "on this device");
	await clearByCopy(renderer, "on this device");
	// a device without the feature: the caps say no colour attachment
	if (adapter.features.has("rg11b10ufloat-renderable")) {
		const a2 = await navigator.gpu.requestAdapter();
		const desc = vkDeviceDescriptor(a2);
		desc.requiredFeatures = desc.requiredFeatures.filter((f) => f !== "rg11b10ufloat-renderable");
		const d2 = await a2.requestDevice(desc);
		const r2 = new VkRenderer({ device: d2, adapter: a2, shaders: fakeTranslator, log: (l) => log(`[image] ${l}`) });
		await rg11(r2, "on a device without the feature");
		await clearByCopy(r2, "on a device without rg11b10ufloat-renderable", [122]);
		d2.destroy();
	}
}

// vkCmdClearColorImage of images WebGPU cannot render to (formats without
// RENDER_ATTACHMENT on the device: snorm, E5B9G9R9, B10G11R11 without its
// feature; 1D images): the value is encoded per texel and copied in, every
// level, layer and 3D slice of the ranges and no other; compared by bytes.
// A compressed image cannot be cleared: the device is lost, named.
async function clearByCopy(renderer, label, only) {
	const le = (n, bytes) => Array.from({ length: bytes }, (_, i) => Number((BigInt(n >>> 0) >> BigInt(8 * i)) & 0xffn));
	const rg11 = (0x3c0 | (0x380 << 11) | (0x1a0 << 22)) >>> 0; // (1, 0.5, 0.25)
	const e5 = (256 | (128 << 9) | (64 << 18) | (16 << 27)) >>> 0; // (1, 0.5, 0.25): exponent 16, mantissas 256, 128, 64
	const a2 = (1023 | (0 << 10) | (256 << 20) | (1 << 30)) >>> 0; // (1, 0, 0.25, 1/3)
	// format, image type, extent, levels, layers, clears ({ value, range }), texel bytes the clear writes
	const cases = [
		{ fmt: 38, name: "R8G8B8A8_SNORM", w: 6, h: 5, mips: 2, layers: 2, color: { float32: [1, -1, 0.25, 0] }, texel: [127, 129, 32, 0] },
		{ fmt: 10, name: "R8_SNORM", w: 6, h: 5, mips: 2, layers: 2, color: { float32: [-0.25, 0, 0, 0] }, texel: [224] },
		{ fmt: 17, name: "R8G8_SNORM", w: 6, h: 5, mips: 2, layers: 2, color: { float32: [1, -1, 0, 0] }, texel: [127, 129] },
		{ fmt: 123, name: "E5B9G9R9_UFLOAT", w: 6, h: 5, mips: 2, layers: 2, color: { float32: [1, 0.5, 0.25, 1] }, texel: le(e5, 4) },
		{ fmt: 122, name: "B10G11R11_UFLOAT", w: 6, h: 5, mips: 2, layers: 2, color: { float32: [1, 0.5, 0.25, 1] }, texel: le(rg11, 4) },
		{ fmt: 38, name: "R8G8B8A8_SNORM 3D", type: 2, w: 4, h: 4, d: 4, mips: 2, layers: 1, color: { float32: [-1, 1, 0, -0.25] }, texel: [129, 127, 0, 224] },
		{ fmt: 37, name: "R8G8B8A8_UNORM 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [1, 0, 0.25, 1] }, texel: [255, 0, 64, 255] },
		{ fmt: 43, name: "R8G8B8A8_SRGB 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [1, 0, 0.5, 0.25] }, texel: [255, 0, 188, 64] },
		{ fmt: 44, name: "B8G8R8A8_UNORM 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [1, 0, 0.25, 1] }, texel: [64, 0, 255, 255] },
		{ fmt: 96, name: "R16G16B16A16_SINT 1D", type: 0, w: 5, h: 1, mips: 1, layers: 1, color: { int32: [-2, 3, 32767, -32768] }, texel: [...le(-2, 2), ...le(3, 2), ...le(32767, 2), ...le(-32768, 2)] },
		{ fmt: 98, name: "R32_UINT 1D", type: 0, w: 5, h: 1, mips: 1, layers: 1, color: { uint32: [0xdeadbeef, 0, 0, 0] }, texel: le(0xdeadbeef, 4) },
		{ fmt: 97, name: "R16G16B16A16_SFLOAT 1D", type: 0, w: 5, h: 1, mips: 1, layers: 1, color: { float32: [1, -2, 0.5, 65504] }, texel: [...le(0x3c00, 2), ...le(0xc000, 2), ...le(0x3800, 2), ...le(0x7bff, 2)] },
		{ fmt: 64, name: "A2B10G10R10_UNORM_PACK32 1D", type: 0, w: 5, h: 1, mips: 1, layers: 1, color: { float32: [1, 0, 0.25, 1 / 3] }, texel: le(a2, 4) },
		// kept in a wider format (vk-formats.ts widen), or as an attachment WebGPU's 16-bit one
		{ fmt: 15, name: "R8_SRGB 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [0.5, 1, 1, 1] }, texel: [188] },
		{ fmt: 22, name: "R8G8_SRGB 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [0.5, 1, 1, 1] }, texel: [188, 255] },
		{ fmt: 70, name: "R16_UNORM 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [2, 0, 0, 0] }, texel: [255, 255] },
		{ fmt: 77, name: "R16G16_UNORM 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [1, 0.25, 0, 0] }, texel: [255, 255, ...le(16384, 2)] },
		{ fmt: 91, name: "R16G16B16A16_UNORM 1D", type: 0, w: 7, h: 1, mips: 1, layers: 1, color: { float32: [1, 0.25, 0, -1] }, texel: [255, 255, ...le(16384, 2), 0, 0, 0, 0] },
		{ fmt: 77, name: "R16G16_UNORM 1D attachment", type: 0, w: 7, h: 1, mips: 1, layers: 1, usage: 0x17, color: { float32: [1, 0.25, 0, 0] }, texel: [255, 255, ...le(16384, 2)] },
	].filter((k) => !only || only.includes(k.fmt));
	for (const k of cases) {
		const cl = new Client(renderer);
		cl.chunky = false;
		const caps = (await cl.req({ op: "hello", version: 1 })).json.formats[String(k.fmt)] ?? 0;
		if (!(caps & 1)) {
			log(`skip clear of ${k.name}: not offered here`);
			cl.conn.close();
			continue;
		}
		const bpt = k.texel.length;
		const d = k.d || 1;
		cl.post({ op: "vkCreateImage", id: 1, imageType: k.type ?? 1, format: k.fmt, extent: { width: k.w, height: k.h, depth: d }, mipLevels: k.mips, arrayLayers: k.layers, samples: 1, usage: k.usage ?? (0x4 | 0x1 | 0x2) });
		// the subresources one buffer holds: (level, layer) each its texels, tightly packed
		const subs = [];
		let size = 0;
		for (let m = 0; m < k.mips; m++)
			for (let l = 0; l < k.layers; l++) {
				const w = Math.max(1, k.w >> m), h = Math.max(1, k.h >> m), dd = Math.max(1, d >> m);
				subs.push({ m, l, w, h, dd, off: size });
				size += w * h * dd * bpt;
			}
		cl.post({ op: "vkCreateBuffer", id: 2, size, usage: 0x1 | 0x2 });
		// the last level of the last layer (every slice of a 3D level), then the first level of the first layer
		const ranges = k.mips > 1 || k.layers > 1 ? [{ aspectMask: 1, baseMipLevel: k.mips - 1, levelCount: 1, baseArrayLayer: k.layers - 1, layerCount: 1 }] : [{ aspectMask: 1, baseMipLevel: 0, levelCount: -1, baseArrayLayer: 0, layerCount: -1 }];
		const cleared = (s) => (k.mips > 1 || k.layers > 1 ? s.m === k.mips - 1 && s.l === k.layers - 1 : true);
		cl.post({ op: "vkQueueSubmit", cmds: [
			{ c: "vkCmdClearColorImage", image: 1, imageLayout: 7, color: k.color, ranges },
			...subs.map((s) => ({ c: "vkCmdCopyImageToBuffer", srcImage: 1, srcImageLayout: 6, dstBuffer: 2, regions: [{ bufferOffset: s.off, bufferRowLength: 0, bufferImageHeight: 0, imageSubresource: { aspectMask: 1, mipLevel: s.m, baseArrayLayer: s.l, layerCount: 1 }, imageOffset: { x: 0, y: 0, z: 0 }, imageExtent: { width: s.w, height: s.h, depth: s.dd } }] })),
		] });
		let got = "no reply";
		const bad = [];
		try {
			const o = (await cl.req({ op: "readBuffer", buffer: 2, offset: 0, size })).bin;
			for (const s of subs) {
				const want = cleared(s) ? k.texel : k.texel.map(() => 0);
				for (let t = 0; t < s.w * s.h * s.dd && bad.length < 4; t++) {
					const px = [...o.subarray(s.off + t * bpt, s.off + (t + 1) * bpt)];
					if (px.join() !== want.join()) bad.push(`level ${s.m} layer ${s.l} texel ${t}: ${px} != ${want}`);
				}
			}
			got = bad.join("; ") || "ok";
		} catch (e) {
			got = e.message;
		}
		check(`vkCmdClearColorImage of ${k.name} ${label} (caps ${caps}): the ranges' texels by value, the rest untouched`, got === "ok" && !cl.lost, `${got}; lost ${cl.lost}`);
		cl.conn.close();
	}
	if (only) return;
	// a block-compressed image: Vulkan clears none (its features lack the clear); refused, named
	const cl = new Client(renderer);
	cl.chunky = false;
	const h = (await cl.req({ op: "hello", version: 1 })).json;
	const bc = h.formats["131"] ? 131 : h.formats["147"] ? 147 : 0;
	if (bc) {
		cl.post({ op: "vkCreateImage", id: 1, imageType: 1, format: bc, extent: { width: 8, height: 8, depth: 1 }, mipLevels: 1, arrayLayers: 1, samples: 1, usage: 0x4 | 0x1 | 0x2 });
		cl.post({ op: "vkQueueSubmit", cmds: [{ c: "vkCmdClearColorImage", image: 1, imageLayout: 7, color: { float32: [1, 0, 0, 1] }, ranges: [{ aspectMask: 1, baseMipLevel: 0, levelCount: 1, baseArrayLayer: 0, layerCount: 1 }] }] });
		const serr = await cl.req({ op: "sync" }).then(() => "answered", (e) => e.message);
		check(`vkCmdClearColorImage of a block-compressed image (format ${bc}): device lost, named`, /vkCmdClearColorImage.*compressed/.test(cl.lost) && serr !== "answered", `lost ${cl.lost} | sync ${serr}`);
	}
	cl.conn.close();
}

async function deviceLoss() {
	const adapter = await navigator.gpu.requestAdapter();
	const device = await adapter.requestDevice(vkDeviceDescriptor(adapter));
	let lostCb = 0;
	const renderer = new VkRenderer({ device, adapter, shaders: fakeTranslator, log: (l) => logs.push(`[lost] ${l}`), onLost: () => lostCb++ });
	let closed = 0;
	const cl = new Client(renderer);
	cl.chunky = false;
	cl.conn = renderer.connect((b) => cl.onBytes(b), () => closed++);
	cl.post({ op: "vkCreateBuffer", id: 1, size: 64, usage: 0x2 });
	await cl.req({ op: "readBuffer", buffer: 1, offset: 0, size: 64 });
	device.destroy();
	const info = await Promise.race([renderer.lost, new Promise((r) => setTimeout(() => r(null), 5000))]);
	let err = "";
	try {
		await Promise.race([cl.req({ op: "readBuffer", buffer: 1, offset: 0, size: 64 }), new Promise((_, j) => setTimeout(() => j(new Error("no reply")), 3000))]);
	} catch (e) {
		err = e.message;
	}
	// a program started after the loss is refused at once
	const late = new Client(renderer);
	let lateClosed = 0;
	late.conn = renderer.connect((b) => late.onBytes(b), () => lateClosed++);
	check("device loss: renderer.lost, onLost, connections closed", !!info && lostCb === 1 && closed === 1 && lateClosed === 1 && renderer.stats.liveGpu === 0, `info ${JSON.stringify(info)} cb ${lostCb} closed ${closed} late ${lateClosed} err ${err} liveGpu ${renderer.stats.liveGpu}`);
}

async function main() {
	try {
		const adapter = await navigator.gpu?.requestAdapter();
		if (!adapter) throw new Error("no WebGPU adapter");
		log(`WebGPU adapter: ${JSON.stringify(adapter.info?.description || adapter.info?.vendor)} (${adapter.info?.architecture || "?"})`);
		const device = await adapter.requestDevice(vkDeviceDescriptor(adapter));
		const fakeBytes = (name) => new TextEncoder().encode(`FAKE:${name}`);
		await suite(device, adapter, fakeTranslator, "fake", fakeBytes);
		const cfg = await (await fetch("/config")).json();
		if (cfg.spirv) {
			const { loadVkShader } = await import("/js/core/vk-shader.ts");
			const tr = await loadVkShader(new URL("/naga.wasm", location.href));
			const spv = {};
			for (const name of Object.keys(cfg.spirv)) spv[name] = new Uint8Array(await (await fetch(cfg.spirv[name])).arrayBuffer());
			await suite(device, adapter, tr, "spirv", (name) => spv[name]);
		} else log("skip spirv suite (no translator or glslangValidator)");
		await hostCases(device, adapter);
		await imageCases(device, adapter);
		await texelCases(device, adapter, cfg.spirv ? (await import("/js/core/vk-shader.ts")).loadVkShader(new URL("/naga.wasm", location.href)) : undefined, cfg.spirv);
		await robustness(device, adapter);
		await timestamps(device, adapter);
		await externalPresent(device, adapter);
		await deviceLoss();
	} catch (e) {
		check("exception", false, `${e.message}\n${e.stack}`);
	}
	await fetch("/done", { method: "POST", body: JSON.stringify({ results, logs }) });
}

main();
