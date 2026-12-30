// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A pass-through geometry shader that only selects the layer (Unreal
// Engine's WriteToSliceGS), unrolled
#version 450
layout(triangles) in;
layout(triangle_strip, max_vertices = 3) out;
layout(location = 0) in flat int vLayer[];
layout(location = 1) in vec2 vUv[];
layout(location = 1) out vec2 gUv;
void main() {
	gl_Position = gl_in[0].gl_Position;
	gUv = vUv[0];
	gl_Layer = vLayer[0];
	EmitVertex();
	gl_Position = gl_in[1].gl_Position;
	gUv = vUv[1];
	gl_Layer = vLayer[1];
	EmitVertex();
	gl_Position = gl_in[2].gl_Position;
	gUv = vUv[2];
	gl_Layer = vLayer[2];
	EmitVertex();
	EndPrimitive();
}
