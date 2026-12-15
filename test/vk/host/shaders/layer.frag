// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The layer it is drawn to, as red (Unreal Engine's volume filters read
// SV_RenderTargetArrayIndex)
#version 450
layout(location = 1) in vec2 gUv;
layout(location = 0) out vec4 o;
void main() {
	o = vec4(float(gl_Layer) * 0.25, gUv.x >= 0.0 ? 0.5 : 0.0, 0.0, 1.0);
}
