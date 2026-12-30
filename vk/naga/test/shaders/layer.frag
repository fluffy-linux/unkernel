#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// gl_Layer read by a fragment shader (Unreal Engine's volume filters,
// SV_RenderTargetArrayIndex): WGSL has no such input; it becomes the
// override kwvk_layer, the layer the host draws.
layout(location = 1) in vec2 uv;
layout(location = 0) out vec4 color;
void main() {
	color = vec4(float(gl_Layer) * 0.25, uv, 1.0);
}
