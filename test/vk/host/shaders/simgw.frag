// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
// writes a storage image (no writeonly: as DXC emits it)
layout(set = 0, binding = 0, r32f) uniform image2D img;
layout(location = 0) out vec4 o;
void main() {
	imageStore(img, ivec2(gl_FragCoord.xy), vec4(0.5));
	o = vec4(1.0, 0.0, 0.0, 1.0);
}
