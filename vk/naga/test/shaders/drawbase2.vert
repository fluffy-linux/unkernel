#version 460
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// The same without push constants of its own.
void main() {
	int v = gl_VertexIndex - gl_BaseVertex;
	gl_Position = vec4(float(v & 1), float(v >> 1), 0, 1);
}
