#version 450
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
layout(location = 0) flat in vec4 c;
layout(location = 0) out vec4 o;
void main() { o = c; }
