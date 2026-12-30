#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Storage images without readonly/writeonly (DXC's RWTexture) in a
// fragment stage: acc (r32f) only written stays read_write, which WebGPU
// allows for r32 formats in every stage but the vertex one (a pipeline
// that reads it may share the render pass: one usage scope), col
// (rgba8) only written is write-only, and read_write with
// texture-formats-tier2.
layout(set = 0, binding = 0, r32f) uniform image2D acc;
layout(set = 0, binding = 1, rgba8) uniform image2D col;
layout(location = 0) out vec4 o;
void main() {
	ivec2 p = ivec2(gl_FragCoord.xy);
	imageStore(acc, p, vec4(1.0));
	imageStore(col, p, vec4(0.5));
	o = vec4(1.0);
}
