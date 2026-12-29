// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A full-screen triangle per instance, its layer (gl_InstanceIndex + 1)
// written by the vertex stage (VK_EXT_shader_viewport_index_layer)
#version 450
#extension GL_ARB_shader_viewport_layer_array : require
layout(location = 1) out vec2 vUv;
void main() {
	vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
	gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
	vUv = p;
	gl_Layer = gl_InstanceIndex + 1;
}
