// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Every triangle to layers 0, 1 and 2, the layer also in an output of its
// own (Unreal Engine's EmitCubemapShadowGS), unrolled
#version 450
layout(triangles) in;
layout(triangle_strip, max_vertices = 9) out;
layout(location = 1) in vec2 vUv[];
layout(location = 1) out vec2 gUv;
layout(location = 2) out flat uint gFace;
void main() {
	gl_Position = gl_in[0].gl_Position;
	gUv = vUv[0];
	gFace = 0u;
	gl_Layer = 0;
	EmitVertex();
	gl_Position = gl_in[1].gl_Position;
	gUv = vUv[1];
	gFace = 0u;
	gl_Layer = 0;
	EmitVertex();
	gl_Position = gl_in[2].gl_Position;
	gUv = vUv[2];
	gFace = 0u;
	gl_Layer = 0;
	EmitVertex();
	EndPrimitive();
	gl_Position = gl_in[0].gl_Position;
	gUv = vUv[0];
	gFace = 1u;
	gl_Layer = 1;
	EmitVertex();
	gl_Position = gl_in[1].gl_Position;
	gUv = vUv[1];
	gFace = 1u;
	gl_Layer = 1;
	EmitVertex();
	gl_Position = gl_in[2].gl_Position;
	gUv = vUv[2];
	gFace = 1u;
	gl_Layer = 1;
	EmitVertex();
	EndPrimitive();
	gl_Position = gl_in[0].gl_Position;
	gUv = vUv[0];
	gFace = 2u;
	gl_Layer = 2;
	EmitVertex();
	gl_Position = gl_in[1].gl_Position;
	gUv = vUv[1];
	gFace = 2u;
	gl_Layer = 2;
	EmitVertex();
	gl_Position = gl_in[2].gl_Position;
	gUv = vUv[2];
	gFace = 2u;
	gl_Layer = 2;
	EmitVertex();
	EndPrimitive();
}
