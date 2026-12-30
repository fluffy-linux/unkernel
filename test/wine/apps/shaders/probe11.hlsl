// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Shaders of probes/probe11.cpp and probe12.cpp; probes.list names the entry
// points to compile.
struct V { float4 pos : SV_Position; float2 uv : TEXCOORD0; };

cbuffer C : register(b0) { float4 k0; float4 k1; };

Texture2D<float4> t2 : register(t0);
Texture2DMS<float4> tms : register(t0);
Texture2DArray<float4> ta : register(t0);
TextureCube<float4> tc : register(t0);
Texture3D<float4> t3 : register(t0);
Texture2D<float> td : register(t0);
Buffer<float4> tb : register(t0);
StructuredBuffer<uint> sbi : register(t0);
SamplerState s : register(s0);
SamplerComparisonState sc : register(s0);

V vs_full(uint i : SV_VertexID)
{
    V o;
    o.uv = float2(i & 1, i >> 1) * 2;
    o.pos = float4(o.uv.x * 2 - 1, 1 - o.uv.y * 2, k1.x, 1);
    return o;
}
// Four quarters of the target, one per instance.
struct VC { float4 pos : SV_Position; nointerpolation float4 color : COLOR0; };
VC vs_inst(uint i : SV_VertexID, uint n : SV_InstanceID, float2 off : OFFSET, float4 color : COLOR)
{
    VC o;
    float2 p = float2(i & 1, i >> 1);
    o.pos = float4(off + p, 0, 1);
    o.color = color * (n < 4 ? 1 : 0);
    return o;
}
VC vs_color(float2 pos : POSITION, float4 color : COLOR)
{
    VC o;
    o.pos = float4(pos, 0, 1);
    o.color = color;
    return o;
}
float4 ps_color(VC i) : SV_Target { return i.color; }
float4 ps_const() : SV_Target { return k0; }
uint4 ps_uint() : SV_Target { return uint4(1, 70000, 3000000000u, 7); }

struct M { float4 a[8] : SV_Target; };
M ps_mrt()
{
    M o;
    [unroll] for (int i = 0; i < 8; i++) o.a[i] = float4((i + 1) / 10.0, 1 - (i + 1) / 10.0, 0, 1);
    return o;
}
float4 ps_tex(V i) : SV_Target { return t2.SampleLevel(s, i.uv, k0.x); }
float4 ps_tex_aniso(V i) : SV_Target { return t2.Sample(s, i.uv * float2(1, 8)); }
float4 ps_tex_border(V i) : SV_Target { return t2.SampleLevel(s, i.uv + 2, 0); }
float4 ps_array(V i) : SV_Target { return ta.SampleLevel(s, float3(i.uv, k0.x), 0); }
float4 ps_cube(V i) : SV_Target { return tc.SampleLevel(s, k0.xyz, 0); }
float4 ps_volume(V i) : SV_Target { return t3.SampleLevel(s, float3(i.uv, k0.x), 0); }
float4 ps_ms(V i) : SV_Target { return tms.Load(int2(i.pos.xy), 3); }
float4 ps_shadow(V i) : SV_Target { return td.SampleCmpLevelZero(sc, i.uv, k0.x); }
float4 ps_tbuffer(V i) : SV_Target { return tb[1]; }
float4 ps_gather(V i) : SV_Target { return t2.GatherRed(s, float2(0.5, 0.5)); }
float4 ps_deriv(V i) : SV_Target { return float4(ddx(i.pos.x), ddy(i.pos.y), 0, 1); }
float ps_depth() : SV_Depth { return k0.x; }

struct D2 { float4 a : SV_Target0; float4 b : SV_Target1; };
D2 ps_dual() { D2 o; o.a = float4(1, 1, 1, 1); o.b = float4(0.25, 0.5, 0.75, 1); return o; }

struct VClip { float4 pos : SV_Position; float clip : SV_ClipDistance0; };
VClip vs_clip(uint i : SV_VertexID)
{
    VClip o;
    float2 p = float2(i & 1, i >> 1) * 2;
    o.pos = float4(p.x * 2 - 1, 1 - p.y * 2, 0, 1);
    o.clip = o.pos.x;
    return o;
}

// Geometry: a point to a quad; a triangle to every layer.
struct P { float4 pos : POSITION; };
P vs_point(uint i : SV_VertexID) { P o; o.pos = float4(0, 0, 0, 1); return o; }
[maxvertexcount(4)] void gs_quad(point P p[1], inout TriangleStream<VC> o)
{
    for (int i = 0; i < 4; i++) {
        VC v;
        v.pos = float4((i & 1) - 0.5, 0.5 - (i >> 1), 0, 1);
        v.color = float4(0, 1, 0, 1);
        o.Append(v);
    }
}
struct VL { float4 pos : SV_Position; nointerpolation float4 color : COLOR0; uint layer : SV_RenderTargetArrayIndex; };
[maxvertexcount(12)] void gs_layers(triangle V p[3], inout TriangleStream<VL> o)
{
    for (uint l = 0; l < 4; l++) {
        for (int i = 0; i < 3; i++) {
            VL v;
            v.pos = p[i].pos;
            v.color = float4(l / 3.0, 1, 0, 1);
            v.layer = l;
            o.Append(v);
        }
        o.RestartStrip();
    }
}
float4 ps_layer(VL i) : SV_Target { return i.color; }

struct SO { float4 a : SOA; };
SO vs_so(uint i : SV_VertexID) { SO o; o.a = float4(i, i * 2, i * 3, 4); return o; }

// Tessellation: one quad patch covering half of the target.
struct HC { float e[4] : SV_TessFactor; float i[2] : SV_InsideTessFactor; };
P vs_patch(uint i : SV_VertexID) { P o; o.pos = float4((i & 1) - 0.5, 0.5 - (i >> 1), 0, 1); return o; }
HC hs_const(InputPatch<P, 4> p)
{
    HC o;
    o.e[0] = o.e[1] = o.e[2] = o.e[3] = o.i[0] = o.i[1] = 4;
    return o;
}
[domain("quad")] [partitioning("integer")] [outputtopology("triangle_cw")] [outputcontrolpoints(4)] [patchconstantfunc("hs_const")]
P hs(InputPatch<P, 4> p, uint i : SV_OutputControlPointID) { P o; o.pos = p[i].pos; return o; }
[domain("quad")] VC ds(HC h, float2 d : SV_DomainLocation, const OutputPatch<P, 4> p)
{
    VC o;
    o.pos = lerp(lerp(p[0].pos, p[1].pos, d.x), lerp(p[2].pos, p[3].pos, d.x), d.y);
    o.color = float4(0, 0, 1, 1);
    return o;
}

// Compute.
RWStructuredBuffer<uint> u0 : register(u0);
RWByteAddressBuffer ub : register(u0);
AppendStructuredBuffer<uint> ua : register(u0);
ConsumeStructuredBuffer<uint> uc : register(u1);
RWTexture2D<uint> ut : register(u0);
RWTexture2D<float4> utf : register(u0);
RWStructuredBuffer<uint> pu : register(u1);
groupshared uint shared_sum;

[numthreads(8, 1, 1)] void cs_square(uint3 id : SV_DispatchThreadID) { u0[id.x] = id.x * id.x + 1; }
[numthreads(16, 1, 1)] void cs_shared(uint3 id : SV_DispatchThreadID, uint3 g : SV_GroupID, uint l : SV_GroupIndex)
{
    if (l == 0) shared_sum = 0;
    GroupMemoryBarrierWithGroupSync();
    InterlockedAdd(shared_sum, id.x);
    GroupMemoryBarrierWithGroupSync();
    if (l == 0) u0[g.x] = shared_sum;
}
[numthreads(8, 1, 1)] void cs_append(uint3 id : SV_DispatchThreadID) { if (id.x % 3 == 0) ua.Append(id.x); }
[numthreads(1, 1, 1)] void cs_consume(uint3 id : SV_DispatchThreadID) { u0[id.x] = uc.Consume() + 100; }
[numthreads(4, 4, 1)] void cs_image(uint3 id : SV_DispatchThreadID) { ut[id.xy] = ut[id.xy] + id.x + id.y * 16; }
[numthreads(4, 4, 1)] void cs_image_atomic(uint3 id : SV_DispatchThreadID) { InterlockedAdd(ut[uint2(0, 0)], id.x + 1); }
[numthreads(4, 4, 1)] void cs_image_float(uint3 id : SV_DispatchThreadID) { utf[id.xy] = float4(id.xy / 4.0, 1, 1); }
[numthreads(4, 4, 1)] void cs_image_float_load(uint3 id : SV_DispatchThreadID) { utf[id.xy] = utf[id.xy] + float4(0.25, 0, 0, 0); }
[numthreads(4, 1, 1)] void cs_raw(uint3 id : SV_DispatchThreadID)
{
    uint o;
    ub.Store2(id.x * 8, uint2(id.x, asuint(id.x * 0.5)));
    ub.InterlockedAdd(32, id.x + 1, o);
}
#ifdef DOUBLES
[numthreads(4, 1, 1)] void cs_double(uint3 id : SV_DispatchThreadID)
{
    double d = double(id.x) + double(0.1L);
    for (int i = 0; i < 10; i++) d = d * double(1.5L);
    u0[id.x] = uint(d * double(1000.0L) + double(0.5L));
}
#endif
#ifdef SM6
[numthreads(16, 1, 1)] void cs_wave(uint3 id : SV_DispatchThreadID)
{
    uint lanes = WaveGetLaneCount();
    u0[id.x] = WaveActiveSum(1u) <= lanes && WavePrefixCountBits(true) == WavePrefixSum(1u) && WaveActiveMax(id.x) >= id.x ? lanes : 0;
}
StructuredBuffer<uint> heap_array[] : register(t0, space1);
cbuffer R : register(b0) { uint4 root; };
[numthreads(4, 1, 1)] void cs_bindless(uint3 id : SV_DispatchThreadID) { u0[id.x] = heap_array[NonUniformResourceIndex(id.x)][0] + root.x; }
#endif
#ifdef NATIVE16
[numthreads(4, 1, 1)] void cs_half(uint3 id : SV_DispatchThreadID)
{
    float16_t h = float16_t(id.x) * float16_t(0.5) + float16_t(1);
    uint16_t w = uint16_t(65535 + id.x);
    u0[id.x] = uint(asuint16(h)) << 16 | w;
}
#endif
#ifdef INT64
[numthreads(4, 1, 1)] void cs_int64(uint3 id : SV_DispatchThreadID)
{
    uint64_t v = uint64_t(id.x + 1) * 0x123456789ull;
    u0[id.x] = uint(v >> 32) ^ uint(v);
}
#endif
float4 ps_uav(V i) : SV_Target { InterlockedAdd(pu[0], 1); return float4(1, 0, 1, 1); }
float4 ps_minprec(V i) : SV_Target { min16float a = min16float(i.uv.x * 0 + 0.5); min16float b = a * a; return float4(b, a, 0, 1); }
