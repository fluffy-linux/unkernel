// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A fragment shader with no output that only writes storage: counts its
// fragments and the largest coordinates (draws in subpasses without attachments)
#version 450
layout(set = 0, binding = 0, std430) buffer B { uint n; uint mx; uint my; } b;
void main() {
	atomicAdd(b.n, 1u);
	atomicMax(b.mx, uint(gl_FragCoord.x));
	atomicMax(b.my, uint(gl_FragCoord.y));
}
