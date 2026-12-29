#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
layout(set = 0, binding = 0) uniform sampler2D tex;
layout(location = 0) in vec4 vcolor;
layout(location = 1) in vec2 vuv;
layout(location = 0) out vec4 color;
void main()
{
    color = texture(tex, vuv) * vcolor;
}
