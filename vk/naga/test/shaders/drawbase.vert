#version 460
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// SV_VertexID and SV_InstanceID as DXVK takes them, next to push constants.
layout(push_constant) uniform P { vec4 offset; } p;
layout(location = 0) out vec4 color;
void main() {
	int v = gl_VertexIndex - gl_BaseVertex;
	color = vec4(float(gl_InstanceIndex - gl_BaseInstance));
	gl_Position = vec4(float(v & 1), float(v >> 1), 0, 1) + p.offset;
}
