#version 460
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A cell per draw and instance; the bases as its colour.
layout(push_constant) uniform P { float blue; } p;
layout(location = 0) flat out vec4 c;
void main() {
	int v = gl_VertexIndex - gl_BaseVertex;
	int cell = 2 * gl_DrawID + gl_InstanceIndex - gl_BaseInstance;
	vec2 corner = vec2(v == 1 || v == 3 || v == 4, v == 2 || v == 4 || v == 5);
	gl_Position = vec4((float(cell) + corner.x) * 0.5 - 1.0, corner.y * 2.0 - 1.0, 0.0, 1.0);
	c = vec4(float(gl_BaseVertex) / 255.0, float(gl_BaseInstance) / 255.0, p.blue, 1.0);
}
