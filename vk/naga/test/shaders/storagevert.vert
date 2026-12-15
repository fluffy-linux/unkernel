#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// A vertex stage reading an r32f storage image without readonly: read-only
// (WebGPU has no writable storage in vertex stages).
layout(set = 0, binding = 0, r32f) uniform image2D acc;
void main() { gl_Position = vec4(imageLoad(acc, ivec2(gl_VertexIndex, 0)).x); }
