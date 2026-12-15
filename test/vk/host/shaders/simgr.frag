// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
// reads a storage image (no readonly: as DXC emits it)
layout(set = 0, binding = 0, r32f) uniform image2D img;
layout(location = 0) out vec4 o;
void main() { o = vec4(imageLoad(img, ivec2(gl_FragCoord.xy)).x, 0.0, 1.0, 1.0); }
