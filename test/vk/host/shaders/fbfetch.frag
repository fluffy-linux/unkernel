// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
// framebuffer fetch: reads the colour attachment it writes (input attachment 0)
layout(input_attachment_index = 0, set = 0, binding = 0) uniform subpassInput inA;
layout(location = 0) out vec4 o;
void main() { o = subpassLoad(inA) + vec4(0.25, 0.125, 0.0, 0.0); }
