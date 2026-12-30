// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// a triangle over the whole image per instance, in layer gl_InstanceIndex + 1
#version 450
#extension GL_ARB_shader_viewport_layer_array : require
void main() {
	gl_Position = vec4(vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2) * 2.0 - 1.0, 0.0, 1.0);
	gl_Layer = gl_InstanceIndex + 1;
}
