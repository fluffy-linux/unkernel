// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// HLSL compiled at run time: loads d3dcompiler_47.dll, compiles for several
// profiles, and runs a compute shader so compiled. The other programs embed
// bytecode; this is the one that needs the compiler. See probe.h.
#include "probe.h"
#include <d3d11.h>
#include <d3dcompiler.h>
using namespace probe;

static pD3DCompile compile;
static ID3D11Device *dev;
static ID3D11DeviceContext *ctx;
static LARGE_INTEGER freq;

static bool init() {
    QueryPerformanceFrequency(&freq);
    HMODULE m = LoadLibraryA("d3dcompiler_47.dll");
    compile = m ? (pD3DCompile)(void *)GetProcAddress(m, "D3DCompile") : nullptr;
    if (!compile) return bad("no d3dcompiler_47.dll"), false;
    char path[MAX_PATH] = "";
    GetModuleFileNameA(m, path, sizeof path);
    bool wine = m && !memcmp((char *)m + 0x40, "Wine builtin DLL", 16);
    note("compiler %s (%s)", path, wine ? "Wine's" : "not Wine's");
    return true;
}
static void before() {}
static ID3DBlob *build(const char *src, const char *entry, const char *profile) {
    ID3DBlob *code = nullptr, *err = nullptr;
    LARGE_INTEGER a, b;
    QueryPerformanceCounter(&a);
    HRESULT hr = compile(src, strlen(src), "probe", nullptr, nullptr, entry, profile, 0, 0, &code, &err);
    QueryPerformanceCounter(&b);
    if (FAILED(hr)) {
        char line[300] = "";
        if (err) snprintf(line, sizeof line, "%s", (char *)err->GetBufferPointer());
        if (char *nl = strchr(line, '\n')) *nl = 0;
        bad("%s: 0x%08lx %s", profile, (unsigned long)hr, line);
        return nullptr;
    }
    note("%s %s: %u bytes in %.1f ms", profile, entry, unsigned(code->GetBufferSize()), 1000. * (b.QuadPart - a.QuadPart) / freq.QuadPart);
    return code;
}
static const char lit[] = R"(
float4x4 mvp; float3 light;
sampler2D tex;
struct V { float4 pos : POSITION; float3 n : TEXCOORD1; float2 uv : TEXCOORD0; };
V vs(float4 pos : POSITION, float3 n : NORMAL, float2 uv : TEXCOORD0) { V o; o.pos = mul(pos, mvp); o.n = n; o.uv = uv; return o; }
float4 ps(V i) : COLOR { float3 n = normalize(i.n); float s = pow(saturate(dot(reflect(-light, n), float3(0, 0, 1))), 16); return tex2D(tex, i.uv) * saturate(dot(n, light)) + s; }
)";
static const char march[] = R"(
cbuffer C : register(b0) { float2 size; float t; };
float map(float3 p) { p.xz = frac(p.xz) - 0.5; return length(p) - 0.25 - 0.02 * sin(20 * p.x + t); }
float4 vs(uint i : SV_VertexID) : SV_Position { return float4((i & 1) * 4.0 - 1, (i >> 1) * 4.0 - 1, 0, 1); }
float4 ps(float4 pos : SV_Position) : SV_Target
{
    float3 o = float3(0, 0.5, t), d = normalize(float3((pos.xy - size / 2) / size.y, 1));
    float k = 0; int i;
    for (i = 0; i < 64; i++) { float s = map(o + d * k); if (s < 0.001) break; k += s; }
    float3 p = o + d * k, e = float3(0.001, 0, 0);
    float3 n = normalize(float3(map(p + e.xyy) - map(p - e.xyy), map(p + e.yxy) - map(p - e.yxy), map(p + e.yyx) - map(p - e.yyx)));
    return i == 64 ? float4(0, 0, 0, 1) : float4(n * 0.5 + 0.5, 1) * exp(-k * 0.2);
}
)";
static const char cs[] = "RWStructuredBuffer<uint> u : register(u0);\n[numthreads(4, 1, 1)] void main(uint3 id : SV_DispatchThreadID) { u[id.x] = id.x * 7 + 3; }\n";
TEST(sm2) {
    build(lit, "vs", "vs_2_0");
    build(lit, "ps", "ps_2_0");
}
TEST(sm3) {
    build(lit, "vs", "vs_3_0");
    build(lit, "ps", "ps_3_0");
}
TEST(sm4) {
    build(march, "vs", "vs_4_0");
    build(march, "ps", "ps_4_0");
}
TEST(sm5) { build(march, "ps", "ps_5_0"); }
TEST(errors_are_reported) {
    ID3DBlob *code = nullptr, *err = nullptr;
    HRESULT hr = compile("float4 main() : SV_Target { return nothing; }", 45, nullptr, nullptr, nullptr, "main", "ps_4_0", 0, 0, &code, &err);
    if (SUCCEEDED(hr) || !err || !strstr((char *)err->GetBufferPointer(), "nothing")) bad("0x%08lx", (unsigned long)hr);
}
TEST(compile_and_run) {
    ID3DBlob *b = build(cs, "main", "cs_5_0");
    if (!b) return;
    HR(D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &dev, nullptr, &ctx));
    ID3D11ComputeShader *s;
    HR(dev->CreateComputeShader(b->GetBufferPointer(), b->GetBufferSize(), nullptr, &s));
    D3D11_BUFFER_DESC d = {16, D3D11_USAGE_DEFAULT, D3D11_BIND_UNORDERED_ACCESS, 0, D3D11_RESOURCE_MISC_BUFFER_STRUCTURED, 4};
    ID3D11Buffer *u, *r;
    ID3D11UnorderedAccessView *v;
    HR(dev->CreateBuffer(&d, nullptr, &u));
    HR(dev->CreateUnorderedAccessView(u, nullptr, &v));
    d = {16, D3D11_USAGE_STAGING, 0, D3D11_CPU_ACCESS_READ, 0, 0};
    HR(dev->CreateBuffer(&d, nullptr, &r));
    ctx->CSSetShader(s, nullptr, 0);
    ctx->CSSetUnorderedAccessViews(0, 1, &v, nullptr);
    ctx->Dispatch(1, 1, 1);
    ctx->CopyResource(r, u);
    D3D11_MAPPED_SUBRESOURCE m;
    HR(ctx->Map(r, 0, D3D11_MAP_READ, 0, &m));
    uint32_t *g = (uint32_t *)m.pData;
    if (g[0] != 3 || g[3] != 24) bad("%u %u", g[0], g[3]);
}

int main(int argc, char **argv) { return run(argc, argv, "hlslrt", init, before); }
