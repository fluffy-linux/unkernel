// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
#version 450
// reads the depth attachment of its subpass as an input attachment
layout(input_attachment_index = 0, set = 0, binding = 0) uniform subpassInput inD;
layout(location = 0) out vec4 o;
void main() { o = vec4(subpassLoad(inD).r, 0.0, 0.0, 1.0); }
