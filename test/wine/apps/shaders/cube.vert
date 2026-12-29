#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
layout(push_constant) uniform C { vec4 mvp[4]; vec4 l; } c;   // l: the light in the cube's own space
layout(location = 0) in vec3 pos;
layout(location = 1) in vec3 normal;
layout(location = 2) in vec4 color;
layout(location = 3) in vec2 uv;
layout(location = 0) out vec4 vcolor;
layout(location = 1) out vec2 vuv;
void main()
{
    gl_Position = pos.x * c.mvp[0] + pos.y * c.mvp[1] + pos.z * c.mvp[2] + c.mvp[3];
    gl_Position.y = -gl_Position.y;
    vcolor = vec4(color.rgb * (0.3 + 0.7 * max(dot(normal, c.l.xyz), 0.0)), 1);
    vuv = uv;
}
