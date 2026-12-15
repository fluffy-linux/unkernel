#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A vertex shader sending its triangle to a layer through a varying that
// a pass-through geometry shader copies to gl_Layer (Unreal Engine's
// WriteToSliceVS): translated with layerOut=0, vertices of other layers
// than kwvk_layer are moved outside the clip volume.
layout(location = 0) out flat int layer;
layout(location = 1) out vec2 uv;
void main() {
	vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
	gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
	uv = p;
	layer = gl_InstanceIndex;
}
