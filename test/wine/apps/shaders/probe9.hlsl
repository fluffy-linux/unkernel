// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Shaders of probes/probe9.cpp.
float4 c0 : register(c0);
int4 i0 : register(i0);
bool on : register(b0);
sampler2D s0 : register(s0);
samplerCUBE sc : register(s0);
sampler3D sv : register(s0);
sampler2D vt : register(s0);

struct V { float4 pos : POSITION; float4 color : COLOR0; float2 uv : TEXCOORD0; };
V vs(float4 pos : POSITION, float4 color : COLOR0, float2 uv : TEXCOORD0) { V o; o.pos = pos; o.color = color; o.uv = uv; return o; }
V vs_inst(float4 pos : POSITION, float2 uv : TEXCOORD0, float4 off : TEXCOORD1, float4 color : COLOR0)
{
    V o;
    o.pos = float4(pos.xy * 0.5 + off.xy, 0, 1);
    o.color = color;
    o.uv = uv;
    return o;
}
V vs_fetch(float4 pos : POSITION, float2 uv : TEXCOORD0)
{
    V o;
    o.pos = pos;
    o.color = tex2Dlod(vt, float4(0.25, 0.25, 0, 0));
    o.uv = uv;
    return o;
}
V vs_loop(float4 pos : POSITION, float2 uv : TEXCOORD0)
{
    V o;
    float4 c = 0;
    for (int i = 0; i < i0.x; i++) c += c0;
    o.pos = pos;
    [branch] if (on) o.color = c; else o.color = 0;
    o.uv = uv;
    return o;
}
float4 ps_color(float4 color : COLOR0) : COLOR0 { return color; }
float4 ps_const() : COLOR0 { return c0; }
float4 ps_tex(float2 uv : TEXCOORD0) : COLOR0 { return tex2D(s0, uv); }
float4 ps_cube(float2 uv : TEXCOORD0) : COLOR0 { return texCUBE(sc, c0.xyz); }
float4 ps_volume(float2 uv : TEXCOORD0) : COLOR0 { return tex3D(sv, float3(uv, c0.x)); }
float4 ps_vpos(float2 p : VPOS, float face : VFACE) : COLOR0 { return float4(p.x / 32, p.y / 32, face > 0 ? 1 : 0.5, 1); }
void ps_mrt(out float4 a : COLOR0, out float4 b : COLOR1, out float4 c : COLOR2, out float4 d : COLOR3)
{
    a = float4(0.1, 0, 0, 1);
    b = float4(0.2, 0, 0, 1);
    c = float4(0.3, 0, 0, 1);
    d = float4(0.4, 0, 0, 1);
}
void ps_depth(out float4 a : COLOR0, out float d : DEPTH) { a = float4(0, 1, 0, 1); d = c0.x; }
