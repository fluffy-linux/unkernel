// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A full-screen triangle per instance, sent to layer gl_InstanceIndex + 1
// through a varying (Unreal Engine's WriteToSliceVS)
#version 450
layout(location = 0) out flat int vLayer;
layout(location = 1) out vec2 vUv;
void main() {
	vec2 p = vec2((gl_VertexIndex << 1) & 2, gl_VertexIndex & 2);
	gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
	vUv = p;
	vLayer = gl_InstanceIndex + 1;
}
