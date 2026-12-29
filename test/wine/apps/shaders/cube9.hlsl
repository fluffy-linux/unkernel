// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube for shader models 2 and 3 (Direct3D 9).
float4 c[9] : register(c0);   // kwt::Constants
sampler2D tex : register(s0);

struct V2P {
    float4 pos : POSITION;
    float4 color : COLOR0;
    float2 uv : TEXCOORD0;
};

V2P vs(float4 pos : POSITION, float3 normal : NORMAL, float4 color : COLOR0, float2 uv : TEXCOORD0)
{
    V2P o;
    o.pos = pos.x * c[0] + pos.y * c[1] + pos.z * c[2] + c[3];
    float3 n = normal.x * c[4].xyz + normal.y * c[5].xyz + normal.z * c[6].xyz;
    o.color = float4(color.rgb * (0.3 + 0.7 * max(dot(n, c[8].xyz), 0)), 1);
    o.uv = uv;
    return o;
}

float4 ps(float4 color : COLOR0, float2 uv : TEXCOORD0) : COLOR0
{
    return tex2D(tex, uv) * color;
}
