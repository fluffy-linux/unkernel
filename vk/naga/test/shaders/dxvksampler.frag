#version 450
// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// DXVK's Direct3D 9: bits of a spec constant choose between sampler types of
// one binding, a switch case shares the default's block, and every output has Index 0.
layout(constant_id = 0) const uint types = 0;
layout(constant_id = 1) const uint shadow = 0;
layout(binding = 0) uniform sampler2D s2d;
layout(binding = 0) uniform sampler2DShadow s2ds;
layout(binding = 0) uniform sampler3D s3d;
layout(binding = 0) uniform samplerCube scube;
layout(location = 0) centroid in vec4 uv;
layout(location = 0, index = 0) out vec4 color;
void main() {
	switch (bitfieldExtract(types, 2, 2)) {
	case 1: color = texture(s3d, uv.xyz); break;
	case 2: color = texture(scube, uv.xyz); break;
	case 0:
	default:
		if (bitfieldExtract(shadow, 1, 1) == 1u) color = vec4(texture(s2ds, uv.xyz));
		else color = texture(s2d, uv.xy);
	}
}
