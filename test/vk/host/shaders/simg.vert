// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
// a vertex stage that reads a storage image (no readonly: as DXC emits it)
layout(set = 0, binding = 0, r32f) uniform image2D img;
void main() {
	vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
	gl_Position = vec4(p * 2.0 - 1.0, min(imageLoad(img, ivec2(0)).x, 0.0), 1.0);
}
