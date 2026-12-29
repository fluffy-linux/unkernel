// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The layer the geometry stage passed on, as red
#version 450
layout(location = 1) in vec2 gUv;
layout(location = 2) in flat uint gFace;
layout(location = 0) out vec4 o;
void main() {
	o = vec4(float(gFace) * 0.25, gUv.x >= 0.0 ? 0.5 : 0.0, 0.0, 1.0);
}
