#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Integers kept in float registers, as Direct3D bytecode has them: -1 is a NaN's bits.
void main() {
	float r = gl_VertexIndex == 1 ? uintBitsToFloat(1u) : uintBitsToFloat(0xffffffffu);
	vec2 q = uintBitsToFloat(uvec2(0x7f800000u, 7u));
	gl_Position = vec4(float(floatBitsToInt(r)), float(floatBitsToInt(q.y)), 0.5, 1);
}
