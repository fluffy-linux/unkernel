// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
layout(location = 0) in vec3 p; // x, y, size
layout(location = 1) in float add; // per instance
layout(location = 0) out float blue;
void main() {
	gl_Position = vec4(p.x, p.y + add, 0.0, 1.0);
	gl_PointSize = p.z;
	blue = float(gl_VertexIndex + 4 * gl_InstanceIndex) / 8.0;
}
