// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
layout(location = 0) in float blue;
layout(location = 0) out vec4 o;
void main() { o = vec4(gl_PointCoord, blue, 1.0); }
