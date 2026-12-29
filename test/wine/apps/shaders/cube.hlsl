// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube for shader model 4 and later (Direct3D 10, 11 and 12).
cbuffer Constants : register(b0) {
    float4 mvp[4];   // kwt::Constants
    float4 world[4];
    float4 light;
};
Texture2D tex : register(t0);
SamplerState smp : register(s0);

struct V2P {
    float4 pos : SV_Position;
    float4 color : COLOR0;
    float2 uv : TEXCOORD0;
};

V2P vs(float3 pos : POSITION, float3 normal : NORMAL, float4 color : COLOR0, float2 uv : TEXCOORD0)
{
    V2P o;
    o.pos = pos.x * mvp[0] + pos.y * mvp[1] + pos.z * mvp[2] + mvp[3];
    float3 n = normal.x * world[0].xyz + normal.y * world[1].xyz + normal.z * world[2].xyz;
    o.color = float4(color.rgb * (0.3 + 0.7 * max(dot(n, light.xyz), 0)), 1);
    o.uv = uv;
    return o;
}

float4 ps(V2P i) : SV_Target
{
    return tex.Sample(smp, i.uv) * i.color;
}
