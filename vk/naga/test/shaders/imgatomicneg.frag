#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Image atomics in a fragment stage, which imgatom.rs does not lower (a
// draw cannot copy the image aside inside its render pass). run.ts wants
// the translator to refuse it, naming the image.
layout(r32ui, set = 0, binding = 1) uniform uimage2D tiles;
layout(location = 0) out vec4 color;

void main() {
	imageAtomicAdd(tiles, ivec2(gl_FragCoord.xy) / 8, 1u);
	color = vec4(1.0);
}
