// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Direct3D 11 feature by feature, drawn offscreen and read back. The caps
// come first; see probe.h for the output.
#include "probe.h"
#include "blocks.h"
#include <d3d11_1.h>
#include <dxgi1_2.h>
#include "p11.h"
using namespace probe;

static ID3D11Device *dev;
static ID3D11DeviceContext *ctx;
static ID3D11DeviceContext1 *ctx1;
static D3D_FEATURE_LEVEL level;
static const int N = 32;   // the target's size
static ID3D11Texture2D *rt;
static ID3D11RenderTargetView *rtv;
static ID3D11Buffer *cbuf;

#define VS(n) ([] { ID3D11VertexShader *s = nullptr; if (FAILED(dev->CreateVertexShader(p11_##n, sizeof p11_##n, nullptr, &s))) bad("CreateVertexShader " #n); return s; }())
#define PS(n) ([] { ID3D11PixelShader *s = nullptr; if (FAILED(dev->CreatePixelShader(p11_##n, sizeof p11_##n, nullptr, &s))) bad("CreatePixelShader " #n); return s; }())
#define GS(n) ([] { ID3D11GeometryShader *s = nullptr; if (FAILED(dev->CreateGeometryShader(p11_##n, sizeof p11_##n, nullptr, &s))) bad("CreateGeometryShader " #n); return s; }())
#define CS(n) ([] { ID3D11ComputeShader *s = nullptr; if (FAILED(dev->CreateComputeShader(p11_##n, sizeof p11_##n, nullptr, &s))) bad("CreateComputeShader " #n); return s; }())
#define NEED(l) if (level < D3D_FEATURE_LEVEL_##l) return skip("needs feature level " #l)

static bool init() {
    D3D_FEATURE_LEVEL want[] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0, D3D_FEATURE_LEVEL_9_3, D3D_FEATURE_LEVEL_9_1};
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, want, 6, D3D11_SDK_VERSION, &dev, &level, &ctx);
    if (FAILED(hr)) return bad("D3D11CreateDevice: 0x%08lx", (unsigned long)hr), false;
    ctx->QueryInterface(__uuidof(ID3D11DeviceContext1), (void **)&ctx1);
    return true;
}
static ID3D11Texture2D *texture(DXGI_FORMAT f, UINT bind, int w = N, int h = N, int layers = 1, int samples = 1, int mips = 1, UINT misc = 0, const D3D11_SUBRESOURCE_DATA *data = nullptr) {
    D3D11_TEXTURE2D_DESC d = {};
    d.Width = w;
    d.Height = h;
    d.MipLevels = mips;
    d.ArraySize = layers;
    d.Format = f;
    d.SampleDesc.Count = samples;
    d.BindFlags = bind;
    d.MiscFlags = misc;
    ID3D11Texture2D *t = nullptr;
    HRESULT hr = dev->CreateTexture2D(&d, data, &t);
    if (FAILED(hr)) bad("CreateTexture2D format %d bind 0x%x %dx%d layers %d samples %d: 0x%08lx", f, bind, w, h, layers, samples, (unsigned long)hr);
    return t;
}
static ID3D11Buffer *buffer(UINT size, UINT bind, const void *data = nullptr, UINT misc = 0, UINT stride = 0, D3D11_USAGE usage = D3D11_USAGE_DEFAULT) {
    D3D11_BUFFER_DESC d = {};
    d.ByteWidth = size;
    d.BindFlags = bind;
    d.MiscFlags = misc;
    d.StructureByteStride = stride;
    d.Usage = usage;
    if (usage == D3D11_USAGE_STAGING) d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    if (usage == D3D11_USAGE_DYNAMIC) d.CPUAccessFlags = D3D11_CPU_ACCESS_WRITE;
    D3D11_SUBRESOURCE_DATA init = {data, 0, 0};
    ID3D11Buffer *b = nullptr;
    HRESULT hr = dev->CreateBuffer(&d, data ? &init : nullptr, &b);
    if (FAILED(hr)) bad("CreateBuffer size %u bind 0x%x misc 0x%x: 0x%08lx", size, bind, misc, (unsigned long)hr);
    return b;
}
// Words of a buffer or of one subresource's texel.
static bool read_words(ID3D11Buffer *b, uint32_t *out, int n, int at = 0) {
    D3D11_BUFFER_DESC d;
    b->GetDesc(&d);
    ID3D11Buffer *s = buffer(d.ByteWidth, 0, nullptr, 0, 0, D3D11_USAGE_STAGING);
    if (!s) return false;
    ctx->CopyResource(s, b);
    D3D11_MAPPED_SUBRESOURCE m;
    HRESULT hr = ctx->Map(s, 0, D3D11_MAP_READ, 0, &m);
    if (FAILED(hr)) return bad("Map: 0x%08lx", (unsigned long)hr), false;
    memcpy(out, (uint32_t *)m.pData + at, n * 4);
    ctx->Unmap(s, 0);
    s->Release();
    return true;
}
static bool read_texel(ID3D11Texture2D *t, UINT sub, int x, int y, void *out, int size) {
    D3D11_TEXTURE2D_DESC d;
    t->GetDesc(&d);
    d.Usage = D3D11_USAGE_STAGING;
    d.BindFlags = d.MiscFlags = 0;
    d.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
    ID3D11Texture2D *s = nullptr;
    HRESULT hr = dev->CreateTexture2D(&d, nullptr, &s);
    if (FAILED(hr)) return bad("staging texture: 0x%08lx", (unsigned long)hr), false;
    ctx->CopyResource(s, t);
    D3D11_MAPPED_SUBRESOURCE m;
    hr = ctx->Map(s, sub, D3D11_MAP_READ, 0, &m);
    if (FAILED(hr)) return bad("Map: 0x%08lx", (unsigned long)hr), false;
    memcpy(out, (char *)m.pData + y * m.RowPitch + x * size, size);
    ctx->Unmap(s, sub);
    s->Release();
    return true;
}
static uint32_t pixel(int x, int y, ID3D11Texture2D *t = nullptr, UINT sub = 0) {
    uint32_t c = 0xdeadbeef;
    read_texel(t ? t : rt, sub, x, y, &c, 4);
    return c;
}
static void expect(int x, int y, uint32_t want, const char *what = "", int tol = 3, ID3D11Texture2D *t = nullptr, UINT sub = 0) {
    uint32_t got = pixel(x, y, t, sub);
    if (!near_color(got, want, tol)) bad("%s pixel %d,%d is %08x, not %08x (ABGR)", what, x, y, got, want);
}
static void constants(float a, float b = 0, float c = 0, float d = 0, float z = 0) {
    float k[8] = {a, b, c, d, z, 0, 0, 0};
    ctx->UpdateSubresource(cbuf, 0, nullptr, k, 0, 0);
}
static void viewport(int w, int h) {
    D3D11_VIEWPORT vp = {0, 0, float(w), float(h), 0, 1};
    ctx->RSSetViewports(1, &vp);
}
static ID3D11ShaderResourceView *srv(ID3D11Resource *r, const D3D11_SHADER_RESOURCE_VIEW_DESC *d = nullptr) {
    ID3D11ShaderResourceView *v = nullptr;
    HRESULT hr = r ? dev->CreateShaderResourceView(r, d, &v) : E_FAIL;
    if (FAILED(hr)) bad("CreateShaderResourceView: 0x%08lx", (unsigned long)hr);
    ctx->PSSetShaderResources(0, 1, &v);
    return v;
}
static void sampler(D3D11_FILTER f = D3D11_FILTER_MIN_MAG_MIP_POINT, D3D11_TEXTURE_ADDRESS_MODE a = D3D11_TEXTURE_ADDRESS_CLAMP, D3D11_COMPARISON_FUNC c = D3D11_COMPARISON_NEVER) {
    D3D11_SAMPLER_DESC d = {};
    d.Filter = f;
    d.AddressU = d.AddressV = d.AddressW = a;
    d.ComparisonFunc = c;
    d.MaxAnisotropy = 16;
    d.BorderColor[0] = d.BorderColor[3] = 1;
    d.MaxLOD = 100;
    ID3D11SamplerState *s = nullptr;
    HRESULT hr = dev->CreateSamplerState(&d, &s);
    if (FAILED(hr)) bad("CreateSamplerState: 0x%08lx", (unsigned long)hr);
    ctx->PSSetSamplers(0, 1, &s);
}
static void full(ID3D11PixelShader *ps) {   // a triangle over the whole target
    static ID3D11VertexShader *vs = VS(vs_full);
    if (state == 1 || !ps) return;
    ctx->VSSetShader(vs, nullptr, 0);
    ctx->PSSetShader(ps, nullptr, 0);
    ctx->Draw(3, 0);
}
static void before() {
    static const float black[4] = {0, 0, 0, 0};
    ctx->ClearState();
    if (!rt) {
        rt = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET | D3D11_BIND_SHADER_RESOURCE);
        dev->CreateRenderTargetView(rt, nullptr, &rtv);
        cbuf = buffer(32, D3D11_BIND_CONSTANT_BUFFER);
    }
    ctx->ClearRenderTargetView(rtv, black);
    ctx->OMSetRenderTargets(1, &rtv, nullptr);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    ctx->VSSetConstantBuffers(0, 1, &cbuf);
    ctx->PSSetConstantBuffers(0, 1, &cbuf);
    viewport(N, N);
}
static const uint32_t green = 0xff00ff00, red = 0xff0000ff, blue = 0xffff0000;

TEST(caps) {
    IDXGIDevice *gd;
    IDXGIAdapter *ad;
    DXGI_ADAPTER_DESC a;
    HR(dev->QueryInterface(__uuidof(IDXGIDevice), (void **)&gd));
    HR(gd->GetAdapter(&ad));
    HR(ad->GetDesc(&a));
    note("caps adapter \"%ls\" %04x:%04x, dedicated %u MiB, shared %u MiB", a.Description, a.VendorId, a.DeviceId, unsigned(a.DedicatedVideoMemory >> 20), unsigned(a.SharedSystemMemory >> 20));
    note("caps feature level %d_%d", int(level) >> 12, int(level) >> 8 & 15);
    D3D11_FEATURE_DATA_THREADING th = {};
    dev->CheckFeatureSupport(D3D11_FEATURE_THREADING, &th, sizeof th);
    note("caps concurrent creates %d, command lists %d", th.DriverConcurrentCreates, th.DriverCommandLists);
    D3D11_FEATURE_DATA_DOUBLES db = {};
    dev->CheckFeatureSupport(D3D11_FEATURE_DOUBLES, &db, sizeof db);
    D3D11_FEATURE_DATA_D3D11_OPTIONS o = {};
    dev->CheckFeatureSupport(D3D11_FEATURE_D3D11_OPTIONS, &o, sizeof o);
    note("caps doubles %d, logic op %d, UAV-only rendering %d, constant buffer offsets %d, map no-overwrite cb %d, extended resource sharing %d",
         db.DoublePrecisionFloatShaderOps, o.OutputMergerLogicOp, o.UAVOnlyRenderingForcedSampleCount, o.ConstantBufferOffsetting, o.MapNoOverwriteOnDynamicConstantBuffer, o.ExtendedResourceSharing);
    static const struct { DXGI_FORMAT f; const char *n; } fm[] = {
        {DXGI_FORMAT_R8_UNORM, "R8"}, {DXGI_FORMAT_R8G8_UNORM, "RG8"}, {DXGI_FORMAT_R8G8B8A8_UNORM, "RGBA8"}, {DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, "RGBA8_SRGB"},
        {DXGI_FORMAT_R8G8B8A8_SNORM, "RGBA8_SNORM"}, {DXGI_FORMAT_B8G8R8A8_UNORM, "BGRA8"}, {DXGI_FORMAT_B8G8R8X8_UNORM, "BGRX8"}, {DXGI_FORMAT_B5G6R5_UNORM, "B5G6R5"},
        {DXGI_FORMAT_B5G5R5A1_UNORM, "B5G5R5A1"}, {DXGI_FORMAT_R10G10B10A2_UNORM, "RGB10A2"}, {DXGI_FORMAT_R11G11B10_FLOAT, "RG11B10F"}, {DXGI_FORMAT_R9G9B9E5_SHAREDEXP, "RGB9E5"},
        {DXGI_FORMAT_R16_UNORM, "R16"}, {DXGI_FORMAT_R16_FLOAT, "R16F"}, {DXGI_FORMAT_R16G16B16A16_UNORM, "RGBA16"}, {DXGI_FORMAT_R16G16B16A16_FLOAT, "RGBA16F"},
        {DXGI_FORMAT_R32_FLOAT, "R32F"}, {DXGI_FORMAT_R32G32B32_FLOAT, "RGB32F"}, {DXGI_FORMAT_R32G32B32A32_FLOAT, "RGBA32F"}, {DXGI_FORMAT_R32_UINT, "R32UI"},
        {DXGI_FORMAT_R32G32B32A32_UINT, "RGBA32UI"}, {DXGI_FORMAT_D16_UNORM, "D16"}, {DXGI_FORMAT_D24_UNORM_S8_UINT, "D24S8"}, {DXGI_FORMAT_D32_FLOAT, "D32F"},
        {DXGI_FORMAT_D32_FLOAT_S8X24_UINT, "D32FS8"}, {DXGI_FORMAT_BC1_UNORM, "BC1"}, {DXGI_FORMAT_BC2_UNORM, "BC2"}, {DXGI_FORMAT_BC3_UNORM, "BC3"},
        {DXGI_FORMAT_BC4_UNORM, "BC4"}, {DXGI_FORMAT_BC5_UNORM, "BC5"}, {DXGI_FORMAT_BC6H_UF16, "BC6H"}, {DXGI_FORMAT_BC7_UNORM, "BC7"}, {DXGI_FORMAT_NV12, "NV12"}};
    note("caps formats: s sample, l linear, m mips, r target, b blend, d depth, u typed UAV, L typed UAV load, v vertex, t 3D; MSAA sample counts");
    for (auto &f : fm) {
        UINT s = 0;
        D3D11_FEATURE_DATA_FORMAT_SUPPORT2 s2 = {f.f, 0};
        dev->CheckFormatSupport(f.f, &s);
        dev->CheckFeatureSupport(D3D11_FEATURE_FORMAT_SUPPORT2, &s2, sizeof s2);
        char b[16], m[32] = "";
        int k = 0;
        if (s & D3D11_FORMAT_SUPPORT_SHADER_LOAD) b[k++] = 's';
        if (s & D3D11_FORMAT_SUPPORT_SHADER_SAMPLE) b[k++] = 'l';
        if (s & D3D11_FORMAT_SUPPORT_MIP_AUTOGEN) b[k++] = 'm';
        if (s & D3D11_FORMAT_SUPPORT_RENDER_TARGET) b[k++] = 'r';
        if (s & D3D11_FORMAT_SUPPORT_BLENDABLE) b[k++] = 'b';
        if (s & D3D11_FORMAT_SUPPORT_DEPTH_STENCIL) b[k++] = 'd';
        if (s & D3D11_FORMAT_SUPPORT_TYPED_UNORDERED_ACCESS_VIEW) b[k++] = 'u';
        if (s2.OutFormatSupport2 & D3D11_FORMAT_SUPPORT2_UAV_TYPED_LOAD) b[k++] = 'L';
        if (s & D3D11_FORMAT_SUPPORT_IA_VERTEX_BUFFER) b[k++] = 'v';
        if (s & D3D11_FORMAT_SUPPORT_TEXTURE3D) b[k++] = 't';
        b[k] = 0;
        for (int c = 2; c <= 8; c *= 2) {
            UINT q = 0;
            dev->CheckMultisampleQualityLevels(f.f, c, &q);
            if (q) sprintf(m + strlen(m), " %d", c);
        }
        note("caps format %-12s %-11s%s", f.n, b, m);
    }
}
TEST(clear) {
    static const float c[4] = {0, 1, 0, 1};
    ctx->ClearRenderTargetView(rtv, c);
    expect(5, 5, green);
}
TEST(draw_vertex_id) {
    constants(0, 1, 0, 1);
    full(PS(ps_const));
    expect(0, 0, green);
    expect(N - 1, N - 1, green);
}
TEST(instancing) {
    struct { float x, y; uint32_t c; } inst[4] = {{-1, -1, red}, {0, -1, green}, {-1, 0, blue}, {0, 0, 0xffffffff}};
    D3D11_INPUT_ELEMENT_DESC el[] = {{"OFFSET", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_INSTANCE_DATA, 1}, {"COLOR", 0, DXGI_FORMAT_R8G8B8A8_UNORM, 0, 8, D3D11_INPUT_PER_INSTANCE_DATA, 1}};
    ID3D11InputLayout *il;
    HR(dev->CreateInputLayout(el, 2, p11_vs_inst, sizeof p11_vs_inst, &il));
    ID3D11Buffer *vb = buffer(sizeof inst, D3D11_BIND_VERTEX_BUFFER, inst);
    UINT stride = 12, off = 0;
    ctx->IASetInputLayout(il);
    ctx->IASetVertexBuffers(0, 1, &vb, &stride, &off);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
    D3D11_RASTERIZER_DESC rd = {};
    rd.FillMode = D3D11_FILL_SOLID;
    rd.CullMode = D3D11_CULL_NONE;
    ID3D11RasterizerState *rs;
    HR(dev->CreateRasterizerState(&rd, &rs));
    ctx->RSSetState(rs);
    ctx->VSSetShader(VS(vs_inst), nullptr, 0);
    ctx->PSSetShader(PS(ps_color), nullptr, 0);
    ctx->DrawInstanced(4, 4, 0, 0);
    expect(4, 28, red, "instance 0");
    expect(28, 28, green, "instance 1");
    expect(4, 4, blue, "instance 2");
    expect(28, 4, 0xffffffff, "instance 3");
}
// SV_VertexID and SV_InstanceID start at 0 whatever the first vertex and instance are.
TEST(draw_first_vertex) {
    constants(0, 1, 0, 1);
    ctx->VSSetShader(VS(vs_full), nullptr, 0);
    ctx->PSSetShader(PS(ps_const), nullptr, 0);
    ctx->DrawInstanced(3, 1, 7, 5);
    expect(0, 0, green);
    expect(N - 1, N - 1, green);
}
// Vertices past the end of a vertex buffer read as zeros: the draw's others are drawn all the same.
TEST(draw_past_vertex_buffer) {
    struct Vx { float x, y, z; uint32_t c; } v[3] = {{-1, -1, 0, green}, {-1, 3, 0, green}, {3, -1, 0, green}};
    D3D11_INPUT_ELEMENT_DESC el[] = {{"OFFSET", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_INSTANCE_DATA, 1}, {"COLOR", 0, DXGI_FORMAT_R8G8B8A8_UNORM, 1, 12, D3D11_INPUT_PER_VERTEX_DATA, 0}};
    ID3D11InputLayout *il;
    HR(dev->CreateInputLayout(el, 2, p11_vs_inst, sizeof p11_vs_inst, &il));
    float at[2] = {-1, -1};
    ID3D11Buffer *vb[2] = {buffer(sizeof at, D3D11_BIND_VERTEX_BUFFER, at), buffer(sizeof v, D3D11_BIND_VERTEX_BUFFER, v)};
    UINT stride[2] = {8, 16}, off[2] = {0, 0};
    ctx->IASetInputLayout(il);
    ctx->IASetVertexBuffers(0, 2, vb, stride, off);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
    D3D11_RASTERIZER_DESC rd = {};
    rd.FillMode = D3D11_FILL_SOLID;
    rd.CullMode = D3D11_CULL_NONE;
    ID3D11RasterizerState *rs;
    HR(dev->CreateRasterizerState(&rd, &rs));
    ctx->RSSetState(rs);
    ctx->VSSetShader(VS(vs_inst), nullptr, 0);
    ctx->PSSetShader(PS(ps_color), nullptr, 0);
    ctx->DrawInstanced(4, 1, 0, 0);   // a quad, its last colour past the end
    uint32_t c = pixel(2, 29);
    if (!near_color(c, green, 40)) bad("pixel 2,29 is %08x, not %08x (ABGR)", c, green);
}
// Two vertical strips of quads in one index buffer, cut by 0xffff.
TEST(strip_restart_dynamic) {
    ID3D11Buffer *vb = buffer(64 * 12, D3D11_BIND_VERTEX_BUFFER, nullptr, 0, 0, D3D11_USAGE_DYNAMIC);
    uint16_t idx[9] = {0, 1, 2, 3, 0xffff, 4, 5, 6, 7};
    ID3D11Buffer *ib = buffer(sizeof idx, D3D11_BIND_INDEX_BUFFER, idx);
    struct Vx { float x, y; uint32_t c; };
    D3D11_MAPPED_SUBRESOURCE m;
    HR(ctx->Map(vb, 0, D3D11_MAP_WRITE_DISCARD, 0, &m));
    for (int i = 0; i < 4; i++) ((Vx *)m.pData)[8 + i] = {-1 + (i & 1) * .5f, 1 - (i >> 1) * 2.f, red};
    ctx->Unmap(vb, 0);
    HR(ctx->Map(vb, 0, D3D11_MAP_WRITE_NO_OVERWRITE, 0, &m));
    for (int i = 0; i < 4; i++) ((Vx *)m.pData)[12 + i] = {.5f + (i & 1) * .5f, 1 - (i >> 1) * 2.f, blue};
    ctx->Unmap(vb, 0);
    D3D11_INPUT_ELEMENT_DESC el[] = {{"POSITION", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0}, {"COLOR", 0, DXGI_FORMAT_R8G8B8A8_UNORM, 0, 8, D3D11_INPUT_PER_VERTEX_DATA, 0}};
    ID3D11InputLayout *il;
    HR(dev->CreateInputLayout(el, 2, p11_vs_color, sizeof p11_vs_color, &il));
    UINT stride = 12, off = 0;
    ctx->IASetInputLayout(il);
    ctx->IASetVertexBuffers(0, 1, &vb, &stride, &off);
    ctx->IASetIndexBuffer(ib, DXGI_FORMAT_R16_UINT, 0);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
    ctx->VSSetShader(VS(vs_color), nullptr, 0);
    ctx->PSSetShader(PS(ps_color), nullptr, 0);
    ctx->DrawIndexed(9, 0, 8);   // base vertex
    expect(3, 16, red, "left");
    expect(28, 16, blue, "right");
    expect(16, 16, 0, "between");
}
TEST(mrt8) {
    NEED(10_0);
    ID3D11Texture2D *t[8];
    ID3D11RenderTargetView *v[8];
    for (int i = 0; i < 8; i++) {
        if (!(t[i] = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET))) return;
        HR(dev->CreateRenderTargetView(t[i], nullptr, &v[i]));
    }
    ctx->OMSetRenderTargets(8, v, nullptr);
    full(PS(ps_mrt));
    for (int i = 0; i < 8; i++) {
        uint32_t r = uint32_t((i + 1) * 25.5f + .5f);
        char b[16];
        sprintf(b, "target %d", i);
        expect(9, 9, 0xff000000 | (255 - r) << 8 | r, b, 3, t[i]);
    }
}
static void msaa(int count, bool load) {
    UINT q = 0;
    dev->CheckMultisampleQualityLevels(DXGI_FORMAT_R8G8B8A8_UNORM, count, &q);
    if (!q) return skip("no %dx MSAA", count);
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET | (load ? D3D11_BIND_SHADER_RESOURCE : 0), N, N, 1, count);
    if (!t) return;
    ID3D11RenderTargetView *v;
    HR(dev->CreateRenderTargetView(t, nullptr, &v));
    static const float black[4] = {0, 0, 0, 1};
    ctx->ClearRenderTargetView(v, black);
    ctx->OMSetRenderTargets(1, &v, nullptr);
    D3D11_INPUT_ELEMENT_DESC el[] = {{"POSITION", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 0, D3D11_INPUT_PER_VERTEX_DATA, 0}, {"COLOR", 0, DXGI_FORMAT_R8G8B8A8_UNORM, 0, 8, D3D11_INPUT_PER_VERTEX_DATA, 0}};
    ID3D11InputLayout *il;
    HR(dev->CreateInputLayout(el, 2, p11_vs_color, sizeof p11_vs_color, &il));
    const float r = 2 * 16.5f / N - 1;   // through the middle of column 16
    struct { float x, y; uint32_t c; } vx[4] = {{-1, 1, ~0u}, {r, 1, ~0u}, {-1, -1, ~0u}, {r, -1, ~0u}};
    ID3D11Buffer *vb = buffer(sizeof vx, D3D11_BIND_VERTEX_BUFFER, vx);
    UINT stride = 12, off = 0;
    ctx->IASetInputLayout(il);
    ctx->IASetVertexBuffers(0, 1, &vb, &stride, &off);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLESTRIP);
    ctx->VSSetShader(VS(vs_color), nullptr, 0);
    ctx->PSSetShader(PS(ps_color), nullptr, 0);
    ctx->Draw(4, 0);
    if (load) {
        ctx->IASetInputLayout(nullptr);
        ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        ctx->OMSetRenderTargets(1, &rtv, nullptr);
        viewport(N, N);
        srv(t);
        full(PS(ps_ms));
    } else {
        ctx->ResolveSubresource(rt, 0, t, 0, DXGI_FORMAT_R8G8B8A8_UNORM);
        int g = pixel(16, 8) & 255;
        if (g < 0x20 || g > 0xe0) bad("the half covered pixel is 0x%02x, not grey", g);
    }
    expect(3, 8, 0xffffffff, "covered");
    expect(28, 8, 0xff000000, "uncovered");
}
TEST(msaa4_resolve) { msaa(4, false); }
TEST(msaa8_resolve) { msaa(8, false); }
TEST(msaa4_sample_load) {
    NEED(10_1);
    msaa(4, true);
}
static ID3D11DepthStencilView *depth_target(DXGI_FORMAT f, ID3D11Texture2D **out = nullptr, DXGI_FORMAT view = DXGI_FORMAT_UNKNOWN) {
    ID3D11Texture2D *t = texture(f, D3D11_BIND_DEPTH_STENCIL | (view ? D3D11_BIND_SHADER_RESOURCE : 0));
    if (out) *out = t;
    ID3D11DepthStencilView *v = nullptr;
    D3D11_DEPTH_STENCIL_VIEW_DESC d = {};
    d.Format = view;
    d.ViewDimension = D3D11_DSV_DIMENSION_TEXTURE2D;
    if (t && FAILED(dev->CreateDepthStencilView(t, view ? &d : nullptr, &v))) bad("CreateDepthStencilView");
    if (v) ctx->ClearDepthStencilView(v, D3D11_CLEAR_DEPTH | D3D11_CLEAR_STENCIL, 1, 0);
    return v;
}
TEST(depth_test) {
    for (DXGI_FORMAT f : {DXGI_FORMAT_D16_UNORM, DXGI_FORMAT_D24_UNORM_S8_UINT, DXGI_FORMAT_D32_FLOAT, DXGI_FORMAT_D32_FLOAT_S8X24_UINT}) {
        ID3D11DepthStencilView *v = depth_target(f);
        if (!v) return;
        ctx->OMSetRenderTargets(1, &rtv, v);
        constants(0, 1, 0, 1, .4f);
        full(PS(ps_const));
        constants(1, 0, 0, 1, .6f);
        full(PS(ps_const));
        expect(7, 7, green, "near one");
    }
}
TEST(depth_write_shader) {
    ID3D11DepthStencilView *v = depth_target(DXGI_FORMAT_D32_FLOAT);
    if (!v) return;
    ctx->OMSetRenderTargets(0, nullptr, v);
    constants(.3f);
    full(PS(ps_depth));
    ctx->OMSetRenderTargets(1, &rtv, v);
    constants(0, 1, 0, 1, .2f);
    full(PS(ps_const));
    constants(1, 0, 0, 1, .35f);
    full(PS(ps_const));
    expect(7, 7, green);
}
TEST(shadow_compare) {
    ID3D11Texture2D *t;
    ID3D11DepthStencilView *v = depth_target(DXGI_FORMAT_R32_TYPELESS, &t, DXGI_FORMAT_D32_FLOAT);
    if (!v) return;
    ctx->ClearDepthStencilView(v, D3D11_CLEAR_DEPTH, .5f, 0);
    D3D11_SHADER_RESOURCE_VIEW_DESC d = {};
    d.Format = DXGI_FORMAT_R32_FLOAT;
    d.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2D;
    d.Texture2D.MipLevels = 1;
    srv(t, &d);
    sampler(D3D11_FILTER_COMPARISON_MIN_MAG_LINEAR_MIP_POINT, D3D11_TEXTURE_ADDRESS_CLAMP, D3D11_COMPARISON_LESS);
    constants(.4f);
    full(PS(ps_shadow));
    expect(7, 7, 0xffffffff, "0.4 < 0.5");
    constants(.6f);
    full(PS(ps_shadow));
    expect(7, 7, 0, "0.6 < 0.5");
}
TEST(stencil) {
    ID3D11DepthStencilView *v = depth_target(DXGI_FORMAT_D24_UNORM_S8_UINT);
    if (!v) return;
    ctx->OMSetRenderTargets(1, &rtv, v);
    D3D11_DEPTH_STENCIL_DESC d = {};
    d.StencilEnable = TRUE;
    d.StencilReadMask = d.StencilWriteMask = 255;
    d.FrontFace = {D3D11_STENCIL_OP_KEEP, D3D11_STENCIL_OP_KEEP, D3D11_STENCIL_OP_REPLACE, D3D11_COMPARISON_ALWAYS};
    d.BackFace = d.FrontFace;
    ID3D11DepthStencilState *w, *r;
    HR(dev->CreateDepthStencilState(&d, &w));
    d.FrontFace.StencilFunc = d.BackFace.StencilFunc = D3D11_COMPARISON_EQUAL;
    HR(dev->CreateDepthStencilState(&d, &r));
    ctx->OMSetDepthStencilState(w, 7);
    viewport(N / 2, N);
    constants(0, 0, 1, 1);
    full(PS(ps_const));
    viewport(N, N);
    ctx->OMSetDepthStencilState(r, 7);
    constants(0, 1, 0, 1);
    full(PS(ps_const));
    expect(4, 7, green, "stencil 7");
    expect(28, 7, 0, "stencil 0");
}
static void blend(D3D11_BLEND src, D3D11_BLEND dst, UINT mask = ~0u, bool logic = false) {
    ID3D11BlendState *b = nullptr;
    HRESULT hr;
    if (logic) {
        ID3D11Device1 *d1 = nullptr;
        dev->QueryInterface(__uuidof(ID3D11Device1), (void **)&d1);
        if (!d1) return skip("no ID3D11Device1");
        D3D11_BLEND_DESC1 d = {};
        d.RenderTarget[0].LogicOpEnable = TRUE;
        d.RenderTarget[0].LogicOp = D3D11_LOGIC_OP_XOR;
        d.RenderTarget[0].SrcBlend = d.RenderTarget[0].SrcBlendAlpha = D3D11_BLEND_ONE;
        d.RenderTarget[0].DestBlend = d.RenderTarget[0].DestBlendAlpha = D3D11_BLEND_ZERO;
        d.RenderTarget[0].BlendOp = d.RenderTarget[0].BlendOpAlpha = D3D11_BLEND_OP_ADD;
        d.RenderTarget[0].RenderTargetWriteMask = 15;
        ID3D11BlendState1 *b1 = nullptr;
        hr = d1->CreateBlendState1(&d, &b1);
        b = b1;
    } else {
        D3D11_BLEND_DESC d = {};
        d.RenderTarget[0] = {TRUE, src, dst, D3D11_BLEND_OP_ADD, D3D11_BLEND_ONE, D3D11_BLEND_ZERO, D3D11_BLEND_OP_ADD, 15};
        hr = dev->CreateBlendState(&d, &b);
    }
    if (FAILED(hr)) return bad("CreateBlendState: 0x%08lx", (unsigned long)hr);
    float f[4] = {.5f, .5f, .5f, .5f};
    ctx->OMSetBlendState(b, f, mask);
}
TEST(blend_alpha) {
    constants(1, 0, 0, 1);
    full(PS(ps_const));
    blend(D3D11_BLEND_SRC_ALPHA, D3D11_BLEND_INV_SRC_ALPHA);
    constants(0, 1, 0, .5f);
    full(PS(ps_const));
    expect(7, 7, 0x80008080);
}
TEST(blend_dual_source) {
    static const float grey[4] = {.8f, .8f, .8f, 1};
    ctx->ClearRenderTargetView(rtv, grey);
    blend(D3D11_BLEND_ZERO, D3D11_BLEND_SRC1_COLOR);
    full(PS(ps_dual));
    expect(7, 7, 0xff996633);
}
TEST(logic_op) {
    D3D11_FEATURE_DATA_D3D11_OPTIONS o = {};
    dev->CheckFeatureSupport(D3D11_FEATURE_D3D11_OPTIONS, &o, sizeof o);
    if (!o.OutputMergerLogicOp) return skip("OutputMergerLogicOp is 0");
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UINT, D3D11_BIND_RENDER_TARGET);
    ID3D11RenderTargetView *v;
    HR(dev->CreateRenderTargetView(t, nullptr, &v));
    const float c[4] = {3, 3, 3, 3};
    ctx->ClearRenderTargetView(v, c);
    ctx->OMSetRenderTargets(1, &v, nullptr);
    blend(D3D11_BLEND_ONE, D3D11_BLEND_ZERO, ~0u, true);
    full(PS(ps_uint));   // 1, ff, ff, 7
    uint32_t p = pixel(3, 3, t);
    if ((p & 0xff0000ff) != 0x04000002) bad("3 xor 1, 3 xor 7: %08x", p);
}
TEST(render_target_formats) {
    struct { DXGI_FORMAT f; int size; uint32_t want[4]; } t[] = {
        {DXGI_FORMAT_R16G16B16A16_FLOAT, 8, {0x38003400, 0x3c000000}},
        {DXGI_FORMAT_R32G32B32A32_FLOAT, 16, {0x3e800000, 0x3f000000, 0, 0x3f800000}},
        {DXGI_FORMAT_R11G11B10_FLOAT, 4, {0x340 | 0x380 << 11}},
        {DXGI_FORMAT_R10G10B10A2_UNORM, 4, {0xc0000000 | 512 << 10 | 256}},
        {DXGI_FORMAT_B8G8R8A8_UNORM, 4, {0xff408000}},
        {DXGI_FORMAT_R8G8B8A8_UNORM_SRGB, 4, {0xff00bc89}},
        {DXGI_FORMAT_R16_FLOAT, 2, {0x3400}},
        {DXGI_FORMAT_B5G6R5_UNORM, 2, {8 << 11 | 32 << 5}}};
    ID3D11PixelShader *ps = PS(ps_const);
    for (auto &x : t) {
        UINT s = 0;
        dev->CheckFormatSupport(x.f, &s);
        if (!(s & D3D11_FORMAT_SUPPORT_RENDER_TARGET)) {
            bad("format %d is no render target", x.f);
            continue;
        }
        ID3D11Texture2D *r = texture(x.f, D3D11_BIND_RENDER_TARGET);
        if (!r) return;
        ID3D11RenderTargetView *v;
        HR(dev->CreateRenderTargetView(r, nullptr, &v));
        ctx->OMSetRenderTargets(1, &v, nullptr);
        constants(.25f, .5f, 0, 1);
        full(ps);
        uint32_t g[4] = {};
        read_texel(r, 0, 5, 5, g, x.size);
        bool ok = true;
        for (int i = 0; i < 4; i++) ok &= x.size == 4 && x.f != DXGI_FORMAT_R10G10B10A2_UNORM && x.f != DXGI_FORMAT_R11G11B10_FLOAT ? near_color(g[i], x.want[i]) : abs(int(g[i] - x.want[i])) <= 1 + (x.f == DXGI_FORMAT_R10G10B10A2_UNORM) * 1024 + (x.f == DXGI_FORMAT_B5G6R5_UNORM) * 32;
        if (!ok) bad("format %d: %08x %08x %08x %08x", x.f, g[0], g[1], g[2], g[3]);
    }
}
TEST(integer_target) {
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R32G32B32A32_UINT, D3D11_BIND_RENDER_TARGET);
    if (!t) return;
    ID3D11RenderTargetView *v;
    HR(dev->CreateRenderTargetView(t, nullptr, &v));
    ctx->OMSetRenderTargets(1, &v, nullptr);
    full(PS(ps_uint));
    uint32_t g[4];
    read_texel(t, 0, 5, 5, g, 16);
    if (g[0] != 1 || g[1] != 70000 || g[2] != 3000000000u || g[3] != 7) bad("%u %u %u %u", g[0], g[1], g[2], g[3]);
}
static void bc(const char *name) {
    BlockTest t[8];
    int n = make_blocks(t);
    for (int i = 0; i < n; i++) {
        if (strcmp(t[i].name, name)) continue;
        UINT s = 0;
        dev->CheckFormatSupport(DXGI_FORMAT(t[i].dxgi), &s);
        if (!(s & D3D11_FORMAT_SUPPORT_SHADER_SAMPLE)) return bad("not sampled");
        uint8_t four[64];
        for (int k = 0; k < 4; k++) memcpy(four + k * t[i].size, t[i].block, t[i].size);
        D3D11_SUBRESOURCE_DATA d = {four, UINT(2 * t[i].size), 0};
        ID3D11Texture2D *x = texture(DXGI_FORMAT(t[i].dxgi), D3D11_BIND_SHADER_RESOURCE, 8, 8, 1, 1, 1, 0, &d);
        if (!x) return;
        srv(x);
        sampler();
        constants(0);
        full(PS(ps_tex));
        expect(6, 6, t[i].want, "", 4);
    }
}
TEST(bc1) { bc("bc1"); }
TEST(bc2) { bc("bc2"); }
TEST(bc3) { bc("bc3"); }
TEST(bc4) { NEED(10_0); bc("bc4"); }
TEST(bc5) { NEED(10_0); bc("bc5"); }
TEST(bc6h) { NEED(11_0); bc("bc6h"); }
TEST(bc7) { NEED(11_0); bc("bc7"); }
TEST(texture_mips) {
    uint32_t l0[64], l1[16], l2[4], l3[1] = {0xffffffff};
    for (auto &x : l0) x = red;
    for (auto &x : l1) x = green;
    for (auto &x : l2) x = blue;
    D3D11_SUBRESOURCE_DATA d[4] = {{l0, 32, 0}, {l1, 16, 0}, {l2, 8, 0}, {l3, 4, 0}};
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 8, 8, 1, 1, 4, 0, d);
    if (!t) return;
    srv(t);
    sampler(D3D11_FILTER_MIN_MAG_MIP_LINEAR);
    ID3D11PixelShader *ps = PS(ps_tex);
    constants(1);
    full(ps);
    expect(7, 7, green, "mip 1");
    constants(1.5f);
    full(ps);
    expect(7, 7, 0xff808000, "mip 1.5");
}
TEST(generate_mips) {
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET, 8, 8, 1, 1, 0, D3D11_RESOURCE_MISC_GENERATE_MIPS);
    if (!t) return;
    uint32_t px[64];
    for (int i = 0; i < 64; i++) px[i] = (i + i / 8) & 1 ? 0xffffffff : 0xff000000;
    ctx->UpdateSubresource(t, 0, nullptr, px, 32, 0);
    ctx->GenerateMips(srv(t));
    expect(1, 1, 0xff808080, "mip 1", 4, t, 1);
    expect(0, 0, 0xff808080, "mip 3", 4, t, 3);
}
TEST(texture_array) {
    uint32_t px[4][16];
    D3D11_SUBRESOURCE_DATA d[4];
    static const uint32_t c[4] = {red, green, blue, 0xffffffff};
    for (int i = 0; i < 4; i++) {
        for (auto &x : px[i]) x = c[i];
        d[i] = {px[i], 16, 0};
    }
    srv(texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 4, 4, 4, 1, 1, 0, d));
    sampler();
    constants(2);
    full(PS(ps_array));
    expect(7, 7, blue, "layer 2");
}
TEST(texture_cube) {
    uint32_t px[6][16];
    D3D11_SUBRESOURCE_DATA d[6];
    static const uint32_t c[6] = {red, green, blue, 0xffffffff, 0xff00ffff, 0xffff00ff};
    for (int i = 0; i < 6; i++) {
        for (auto &x : px[i]) x = c[i];
        d[i] = {px[i], 16, 0};
    }
    srv(texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 4, 4, 6, 1, 1, D3D11_RESOURCE_MISC_TEXTURECUBE, d));
    sampler();
    ID3D11PixelShader *ps = PS(ps_cube);
    static const float dir[6][3] = {{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}};
    for (int i = 0; i < 6; i++) {
        constants(dir[i][0], dir[i][1], dir[i][2]);
        full(ps);
        expect(7, 7, c[i], "face");
    }
}
static const float cube_dir[6][3] = {{1, 0, 0}, {-1, 0, 0}, {0, 1, 0}, {0, -1, 0}, {0, 0, 1}, {0, 0, -1}};
TEST(texture_cube_bc1) { // compressed faces with mips, and a view that starts at mip 1
    static const uint16_t c565[6] = {0xf800, 0x07e0, 0x001f, 0xffff, 0xffe0, 0x07ff};
    static const uint32_t c[6] = {red, green, blue, 0xffffffff, 0xff00ffff, 0xffffff00};
    uint16_t px[12][16];
    D3D11_SUBRESOURCE_DATA d[12];
    for (int i = 0; i < 12; i++) {
        // mip 1 of a face has the colour of the next face
        for (int k = 0; k < 16; k++) px[i][k] = k % 4 < 2 ? c565[(i / 2 + i % 2) % 6] : 0;
        d[i] = {px[i], i % 2 ? 8u : 16u, 0};
    }
    ID3D11Texture2D *t = texture(DXGI_FORMAT_BC1_UNORM, D3D11_BIND_SHADER_RESOURCE, 8, 8, 6, 1, 2, D3D11_RESOURCE_MISC_TEXTURECUBE, d);
    if (!t) return;
    sampler();
    ID3D11PixelShader *ps = PS(ps_cube);
    for (UINT mip = 0; mip < 2; mip++) {
        D3D11_SHADER_RESOURCE_VIEW_DESC v = {};
        v.Format = DXGI_FORMAT_BC1_UNORM;
        v.ViewDimension = D3D11_SRV_DIMENSION_TEXTURECUBE;
        v.TextureCube = {mip, 2 - mip};
        srv(t, &v);
        for (int i = 0; i < 6; i++) {
            constants(cube_dir[i][0], cube_dir[i][1], cube_dir[i][2]);
            full(ps);
            expect(7, 7, c[(i + mip) % 6], mip ? "mip 1 face" : "face");
        }
    }
}
TEST(texture_cube_render) { // faces that were rendered to, sampled, and rendered to again
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE | D3D11_BIND_RENDER_TARGET, 16, 16, 6, 1, 1, D3D11_RESOURCE_MISC_TEXTURECUBE);
    if (!t) return;
    sampler();
    ID3D11PixelShader *ps = PS(ps_cube);
    ID3D11ShaderResourceView *none = nullptr, *v = srv(t);
    for (int pass = 0; pass < 2; pass++) {
        ctx->PSSetShaderResources(0, 1, &none);
        for (UINT i = 0; i < 6; i++) {
            D3D11_RENDER_TARGET_VIEW_DESC d = {};
            d.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
            d.ViewDimension = D3D11_RTV_DIMENSION_TEXTURE2DARRAY;
            d.Texture2DArray = {0, i, 1};
            ID3D11RenderTargetView *face;
            HR(dev->CreateRenderTargetView(t, &d, &face));
            float c[4] = {i / 5.f, pass ? 1.f : 0.f, 1 - i / 5.f, 1};
            ctx->ClearRenderTargetView(face, c);
            face->Release();
        }
        ctx->PSSetShaderResources(0, 1, &v);
        for (int i = 0; i < 6; i++) {
            constants(cube_dir[i][0], cube_dir[i][1], cube_dir[i][2]);
            full(ps);
            expect(7, 7, 0xff000000 | uint32_t(255 - i * 51) << 16 | (pass ? 0xff00 : 0) | i * 51, pass ? "second face" : "face");
        }
    }
}
TEST(texture_slice) { // one layer of an array as a 2D texture
    uint32_t px[3][16];
    D3D11_SUBRESOURCE_DATA d[3];
    static const uint32_t c[3] = {red, green, blue};
    for (int i = 0; i < 3; i++) {
        for (auto &x : px[i]) x = c[i];
        d[i] = {px[i], 16, 0};
    }
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 4, 4, 3, 1, 1, 0, d);
    if (!t) return;
    sampler();
    constants(0);
    for (UINT i = 0; i < 3; i++) {
        D3D11_SHADER_RESOURCE_VIEW_DESC v = {};
        v.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
        v.ViewDimension = D3D11_SRV_DIMENSION_TEXTURE2DARRAY;
        v.Texture2DArray = {0, 1, i, 1};
        srv(t, &v);
        full(PS(ps_array));
        expect(7, 7, c[i], "layer");
    }
}
TEST(texture_volume) {
    uint32_t px[4 * 16];
    static const uint32_t c[4] = {red, green, blue, 0xffffffff};
    for (int i = 0; i < 64; i++) px[i] = c[i / 16];
    D3D11_TEXTURE3D_DESC d = {4, 4, 4, 1, DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_USAGE_IMMUTABLE, D3D11_BIND_SHADER_RESOURCE, 0, 0};
    D3D11_SUBRESOURCE_DATA init = {px, 16, 64};
    ID3D11Texture3D *t;
    HR(dev->CreateTexture3D(&d, &init, &t));
    srv(t);
    sampler(D3D11_FILTER_MIN_MAG_MIP_LINEAR);
    constants(.375f);
    full(PS(ps_volume));
    expect(7, 7, green, "slice 1");
    constants(.5f);
    full(PS(ps_volume));
    expect(7, 7, 0xff808000, "between slices");
}
TEST(texture_buffer) {
    uint32_t px[4] = {red, green, blue, 0};
    ID3D11Buffer *b = buffer(16, D3D11_BIND_SHADER_RESOURCE, px);
    D3D11_SHADER_RESOURCE_VIEW_DESC d = {};
    d.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    d.ViewDimension = D3D11_SRV_DIMENSION_BUFFER;
    d.Buffer.FirstElement = 1;
    d.Buffer.NumElements = 3;
    srv(b, &d);
    full(PS(ps_tbuffer));
    expect(7, 7, blue);
}
TEST(texture_unbound) { // a slot the shader samples and nothing is bound to reads 0
    sampler();
    constants(0);
    full(PS(ps_tex));
    expect(7, 7, 0, "");
    if (dev->GetDeviceRemovedReason() != S_OK) bad("device removed");
}
TEST(sampler_border) {
    uint32_t px = blue;
    D3D11_SUBRESOURCE_DATA d = {&px, 4, 0};
    srv(texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 1, 1, 1, 1, 1, 0, &d));
    sampler(D3D11_FILTER_MIN_MAG_MIP_POINT, D3D11_TEXTURE_ADDRESS_BORDER);
    constants(0);
    full(PS(ps_tex));
    expect(3, 3, blue, "inside");
    full(PS(ps_tex_border));
    expect(3, 3, red, "border");
}
TEST(sampler_border_linear) { // half a texel outside, half of the border's
    uint32_t px[4] = {blue, blue, blue, blue};
    D3D11_SUBRESOURCE_DATA d = {px, 8, 0};
    srv(texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 2, 2, 1, 1, 1, 0, &d));
    sampler(D3D11_FILTER_MIN_MAG_MIP_LINEAR, D3D11_TEXTURE_ADDRESS_BORDER);
    constants(0);
    full(PS(ps_tex));
    expect(N / 2, N / 2, blue, "inside");
    // a pixel's centre is at (0 + .5) / N, which is 1 / N of a texel from the edge
    const int in = 255 * (N + 2) / (2 * N), w = in * in / 255;
    expect(0, 0, 0xff000000 | uint32_t(w) << 16 | uint32_t(255 - w), "corner", 6);
}
TEST(sampler_anisotropic) {
    uint32_t px[256];
    for (int i = 0; i < 256; i++) px[i] = i & 1 ? 0xffffffff : 0xff000000;
    D3D11_SUBRESOURCE_DATA d = {px, 64, 0};
    srv(texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 16, 16, 1, 1, 1, 0, &d));
    sampler(D3D11_FILTER_ANISOTROPIC, D3D11_TEXTURE_ADDRESS_WRAP);
    full(PS(ps_tex_aniso));
    if (!(pixel(16, 16) >> 24)) bad("nothing drawn");
}
TEST(gather) {
    NEED(11_0);
    uint32_t px[4] = {0xff000011, 0xff000022, 0xff000033, 0xff000044};
    D3D11_SUBRESOURCE_DATA d = {px, 8, 0};
    srv(texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 2, 2, 1, 1, 1, 0, &d));
    sampler();
    full(PS(ps_gather));
    expect(7, 7, 0x11224433, "", 0);
}
TEST(derivatives) {
    full(PS(ps_deriv));
    expect(7, 7, 0xff00ffff);
}
TEST(clip_distance) {
    constants(0, 1, 0, 1);
    ctx->VSSetShader(VS(vs_clip), nullptr, 0);
    ctx->PSSetShader(PS(ps_const), nullptr, 0);
    ctx->Draw(3, 0);
    expect(28, 7, green, "right half");
    expect(4, 7, 0, "clipped half");
}
TEST(scissor) {
    D3D11_RASTERIZER_DESC d = {};
    d.FillMode = D3D11_FILL_SOLID;
    d.CullMode = D3D11_CULL_BACK;
    d.ScissorEnable = TRUE;
    d.DepthClipEnable = TRUE;
    ID3D11RasterizerState *s;
    HR(dev->CreateRasterizerState(&d, &s));
    ctx->RSSetState(s);
    D3D11_RECT r = {8, 8, 16, 16};
    ctx->RSSetScissorRects(1, &r);
    constants(0, 1, 0, 1);
    full(PS(ps_const));
    expect(10, 10, green, "inside");
    expect(20, 10, 0, "outside");
}
TEST(wireframe) {
    D3D11_RASTERIZER_DESC d = {};
    d.FillMode = D3D11_FILL_WIREFRAME;
    d.CullMode = D3D11_CULL_NONE;
    d.DepthClipEnable = TRUE;
    ID3D11RasterizerState *s;
    HR(dev->CreateRasterizerState(&d, &s));
    ctx->RSSetState(s);
    constants(0, 1, 0, 1);
    D3D11_VIEWPORT vp = {4, 4, 12, 12, 0, 1};
    ctx->RSSetViewports(1, &vp);
    full(PS(ps_const));
    expect(8, 8, 0, "inside");
}
TEST(depth_clip_off) {
    D3D11_RASTERIZER_DESC d = {};
    d.FillMode = D3D11_FILL_SOLID;
    d.CullMode = D3D11_CULL_BACK;
    ID3D11RasterizerState *s;
    HR(dev->CreateRasterizerState(&d, &s));
    ctx->RSSetState(s);
    constants(0, 1, 0, 1, 1.5f);
    full(PS(ps_const));
    expect(8, 8, green, "z = 1.5");
}
TEST(sample_mask) {
    blend(D3D11_BLEND_ONE, D3D11_BLEND_ZERO, 0);
    constants(0, 1, 0, 1);
    full(PS(ps_const));
    expect(8, 8, 0);
}
TEST(geometry_shader) {
    NEED(10_0);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_POINTLIST);
    ctx->VSSetShader(VS(vs_point), nullptr, 0);
    ctx->GSSetShader(GS(gs_quad), nullptr, 0);
    ctx->PSSetShader(PS(ps_color), nullptr, 0);
    ctx->Draw(1, 0);
    expect(16, 16, green, "inside");
    expect(2, 2, 0, "outside");
}
TEST(geometry_layers) {
    NEED(10_0);
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_RENDER_TARGET, N, N, 4);
    if (!t) return;
    ID3D11RenderTargetView *v;
    HR(dev->CreateRenderTargetView(t, nullptr, &v));
    ctx->OMSetRenderTargets(1, &v, nullptr);
    ctx->VSSetShader(VS(vs_full), nullptr, 0);
    ctx->GSSetShader(GS(gs_layers), nullptr, 0);
    ctx->PSSetShader(PS(ps_layer), nullptr, 0);
    ctx->Draw(3, 0);
    expect(7, 7, 0xff00ff00, "layer 0", 3, t, 0);
    expect(7, 7, 0xff00ffff, "layer 3", 3, t, 3);
}
TEST(stream_output) {
    NEED(10_0);
    D3D11_SO_DECLARATION_ENTRY e = {0, "SOA", 0, 0, 4, 0};
    UINT stride = 16, off = 0;
    ID3D11GeometryShader *gs;
    HR(dev->CreateGeometryShaderWithStreamOutput(p11_vs_so, sizeof p11_vs_so, &e, 1, &stride, 1, level >= D3D_FEATURE_LEVEL_11_0 ? D3D11_SO_NO_RASTERIZED_STREAM : 0, nullptr, &gs));
    ID3D11Buffer *b = buffer(64, D3D11_BIND_STREAM_OUTPUT);
    if (!b) return;
    ctx->SOSetTargets(1, &b, &off);
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_POINTLIST);
    ctx->VSSetShader(VS(vs_so), nullptr, 0);
    ctx->GSSetShader(gs, nullptr, 0);
    ctx->Draw(4, 0);
    ID3D11Buffer *none = nullptr;
    ctx->SOSetTargets(1, &none, &off);
    float g[16];
    if (!read_words(b, (uint32_t *)g, 16)) return;
    if (g[12] != 3 || g[13] != 6 || g[14] != 9 || g[15] != 4) bad("vertex 3: %g %g %g %g", g[12], g[13], g[14], g[15]);
}
TEST(tessellation) {
    NEED(11_0);
    ID3D11HullShader *hs;
    ID3D11DomainShader *ds;
    HR(dev->CreateHullShader(p11_hs, sizeof p11_hs, nullptr, &hs));
    HR(dev->CreateDomainShader(p11_ds, sizeof p11_ds, nullptr, &ds));
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_4_CONTROL_POINT_PATCHLIST);
    ctx->VSSetShader(VS(vs_patch), nullptr, 0);
    ctx->HSSetShader(hs, nullptr, 0);
    ctx->DSSetShader(ds, nullptr, 0);
    ctx->PSSetShader(PS(ps_color), nullptr, 0);
    ctx->Draw(4, 0);
    expect(16, 16, blue, "inside");
    expect(2, 2, 0, "outside");
}
static ID3D11UnorderedAccessView *uav(ID3D11Resource *r, UINT flags = 0, bool raw = false, UINT n = 0) {
    ID3D11UnorderedAccessView *v = nullptr;
    D3D11_UNORDERED_ACCESS_VIEW_DESC d = {};
    d.Format = raw ? DXGI_FORMAT_R32_TYPELESS : DXGI_FORMAT_UNKNOWN;
    d.ViewDimension = D3D11_UAV_DIMENSION_BUFFER;
    d.Buffer.NumElements = n;
    d.Buffer.Flags = raw ? UINT(D3D11_BUFFER_UAV_FLAG_RAW) : flags;
    HRESULT hr = r ? dev->CreateUnorderedAccessView(r, n ? &d : nullptr, &v) : E_FAIL;
    if (FAILED(hr)) bad("CreateUnorderedAccessView: 0x%08lx", (unsigned long)hr);
    return v;
}
static ID3D11Buffer *structured(int n, UINT extra = 0) {
    static const uint32_t zero[64] = {};
    return buffer(n * 4, D3D11_BIND_UNORDERED_ACCESS | extra, zero, D3D11_RESOURCE_MISC_BUFFER_STRUCTURED, 4);
}
static void dispatch(ID3D11ComputeShader *cs, ID3D11UnorderedAccessView *v, int x = 1, int y = 1) {
    ctx->OMSetRenderTargets(0, nullptr, nullptr);
    UINT keep = ~0u;
    ctx->CSSetUnorderedAccessViews(0, 1, &v, &keep);
    ctx->CSSetShader(cs, nullptr, 0);
    if (state != 1) ctx->Dispatch(x, y, 1);
    ID3D11UnorderedAccessView *none = nullptr;
    ctx->CSSetUnorderedAccessViews(0, 1, &none, nullptr);
}
TEST(compute) {
    NEED(11_0);
    ID3D11Buffer *b = structured(16);
    dispatch(CS(cs_square), uav(b), 2);
    uint32_t g[16];
    if (state != 1 && read_words(b, g, 16))
        for (uint32_t i = 0; i < 16; i++)
            if (g[i] != i * i + 1) return bad("[%u] = %u", i, g[i]);
}
TEST(compute_groupshared) {
    NEED(11_0);
    ID3D11Buffer *b = structured(16);
    dispatch(CS(cs_shared), uav(b), 4);
    uint32_t g[4];
    if (state != 1 && read_words(b, g, 4) && (g[0] != 120 || g[3] != 888)) bad("sums %u, %u, not 120, 888", g[0], g[3]);
}
TEST(compute_append_consume) {
    NEED(11_0);
    ID3D11Buffer *b = structured(16), *out = structured(16), *count = structured(4);
    ID3D11UnorderedAccessView *a = uav(b, D3D11_BUFFER_UAV_FLAG_APPEND, false, 16);
    if (state == 1) return;
    UINT zero = 0;
    ctx->OMSetRenderTargets(0, nullptr, nullptr);
    ctx->CSSetUnorderedAccessViews(0, 1, &a, &zero);
    ctx->CSSetShader(CS(cs_append), nullptr, 0);
    ctx->Dispatch(1, 1, 1);
    ctx->CopyStructureCount(count, 0, a);
    uint32_t n = 0;
    read_words(count, &n, 1);
    if (n != 3) return bad("count is %u, not 3", n);
    ID3D11UnorderedAccessView *v[2] = {uav(out), a};
    UINT keep[2] = {~0u, ~0u};
    ctx->CSSetUnorderedAccessViews(0, 2, v, keep);
    ctx->CSSetShader(CS(cs_consume), nullptr, 0);
    ctx->Dispatch(3, 1, 1);
    uint32_t g[3];
    if (read_words(out, g, 3) && g[0] + g[1] + g[2] != 309) bad("consumed %u %u %u", g[0], g[1], g[2]);
}
TEST(compute_indirect) {
    NEED(11_0);
    uint32_t args[3] = {2, 1, 1};
    ID3D11Buffer *b = structured(16), *a = buffer(12, 0, args, D3D11_RESOURCE_MISC_DRAWINDIRECT_ARGS);
    ID3D11UnorderedAccessView *v = uav(b);
    ctx->CSSetUnorderedAccessViews(0, 1, &v, nullptr);
    ctx->CSSetShader(CS(cs_square), nullptr, 0);
    if (state == 1) return;
    ctx->DispatchIndirect(a, 0);
    uint32_t g[16];
    if (read_words(b, g, 16) && (g[8] != 65 || g[15] != 226)) bad("[8] = %u, [15] = %u", g[8], g[15]);
}
TEST(compute_raw_buffer) {
    NEED(11_0);
    ID3D11Buffer *b = buffer(64, D3D11_BIND_UNORDERED_ACCESS, nullptr, D3D11_RESOURCE_MISC_BUFFER_ALLOW_RAW_VIEWS);
    if (!b) return;
    ID3D11UnorderedAccessView *v = uav(b, 0, true, 16);
    if (!v) return;
    UINT zero[4] = {};
    ctx->ClearUnorderedAccessViewUint(v, zero);
    dispatch(CS(cs_raw), v);
    uint32_t g[9];
    if (read_words(b, g, 9) && (g[6] != 3 || g[7] != 0x3fc00000 || g[8] != 10)) bad("%u %08x %u", g[6], g[7], g[8]);
}
TEST(uav_image_store) {
    NEED(11_0);
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_UNORDERED_ACCESS, 4, 4);
    dispatch(CS(cs_image_float), uav(t));
    if (state != 1) expect(2, 1, 0xffff4080, "", 2, t);
}
TEST(uav_image_load_r32) {
    NEED(11_0);
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R32_UINT, D3D11_BIND_UNORDERED_ACCESS, 4, 4);
    ID3D11UnorderedAccessView *v = uav(t);
    if (state == 1) return;
    UINT c[4] = {1000, 0, 0, 0};
    ctx->ClearUnorderedAccessViewUint(v, c);
    dispatch(CS(cs_image), v);
    uint32_t p = pixel(3, 2, t);
    if (p != 1035) bad("%u, not 1035", p);
}
TEST(uav_image_atomic) {
    NEED(11_0);
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R32_UINT, D3D11_BIND_UNORDERED_ACCESS, 4, 4);
    ID3D11UnorderedAccessView *v = uav(t);
    if (state == 1) return;
    UINT c[4] = {};
    ctx->ClearUnorderedAccessViewUint(v, c);
    dispatch(CS(cs_image_atomic), v);
    uint32_t p = pixel(0, 0, t);
    if (p != 40) bad("%u, not 40", p);
}
TEST(uav_typed_load_rgba8) {
    NEED(11_0);
    D3D11_FEATURE_DATA_FORMAT_SUPPORT2 s2 = {DXGI_FORMAT_R8G8B8A8_UNORM, 0};
    dev->CheckFeatureSupport(D3D11_FEATURE_FORMAT_SUPPORT2, &s2, sizeof s2);
    if (!(s2.OutFormatSupport2 & D3D11_FORMAT_SUPPORT2_UAV_TYPED_LOAD)) return skip("no UAV_TYPED_LOAD for RGBA8");
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_UNORDERED_ACCESS, 4, 4);
    ID3D11UnorderedAccessView *v = uav(t);
    float c[4] = {.25f, .5f, 0, 1};
    ctx->ClearUnorderedAccessViewFloat(v, c);
    dispatch(CS(cs_image_float_load), v);
    expect(1, 1, 0xff008080, "", 2, t);
}
TEST(uav_pixel_shader) {
    NEED(11_0);
    ID3D11Buffer *b = structured(4);
    ID3D11UnorderedAccessView *v = uav(b);
    if (state == 1) return;
    UINT keep = ~0u;
    ctx->OMSetRenderTargetsAndUnorderedAccessViews(1, &rtv, nullptr, 1, 1, &v, &keep);
    full(PS(ps_uav));
    expect(3, 3, 0xffff00ff);
    uint32_t n = 0;
    if (read_words(b, &n, 1) && n != N * N) bad("%u invocations, not %d", n, N * N);
}
TEST(shader_doubles) {
    D3D11_FEATURE_DATA_DOUBLES d = {};
    dev->CheckFeatureSupport(D3D11_FEATURE_DOUBLES, &d, sizeof d);
    if (!d.DoublePrecisionFloatShaderOps) return skip("DoublePrecisionFloatShaderOps is 0");
    ID3D11Buffer *b = structured(4);
    dispatch(CS(cs_double), uav(b));
    uint32_t g[4];
    if (state != 1 && read_words(b, g, 4) && (g[0] != 5767 || g[3] != 178762)) bad("%u %u, not 5767 178762", g[0], g[3]);
}
TEST(shader_min_precision) {
    full(PS(ps_minprec));
    expect(3, 3, 0xff008040);
}
TEST(draw_indirect) {
    NEED(11_0);
    uint32_t args[5] = {99, 3, 1, 0, 0};
    ID3D11Buffer *a = buffer(sizeof args, 0, args, D3D11_RESOURCE_MISC_DRAWINDIRECT_ARGS);
    constants(0, 1, 0, 1);
    ctx->VSSetShader(VS(vs_full), nullptr, 0);
    ctx->PSSetShader(PS(ps_const), nullptr, 0);
    ctx->DrawInstancedIndirect(a, 4);
    expect(7, 7, green);
}
static bool wait_query(ID3D11Asynchronous *q, void *out, UINT size) {
    ctx->Flush();
    DWORD t = GetTickCount();
    HRESULT hr;
    while ((hr = ctx->GetData(q, out, size, 0)) == S_FALSE) {
        if (GetTickCount() - t > 60000) return bad("no result in 60 s"), false;
        Sleep(1);
    }
    if (FAILED(hr)) return bad("GetData: 0x%08lx", (unsigned long)hr), false;
    return true;
}
TEST(query_occlusion) {
    D3D11_QUERY_DESC d = {D3D11_QUERY_OCCLUSION, 0};
    ID3D11Query *q;
    HR(dev->CreateQuery(&d, &q));
    ctx->Begin(q);
    full(PS(ps_const));
    ctx->End(q);
    UINT64 n = 0;
    if (wait_query(q, &n, sizeof n) && n != N * N) bad("%u samples, not %d (0: none counted, 1: only a boolean)", unsigned(n), N * N);
}
TEST(query_event_timestamp) {
    D3D11_QUERY_DESC d[4] = {{D3D11_QUERY_EVENT, 0}, {D3D11_QUERY_TIMESTAMP_DISJOINT, 0}, {D3D11_QUERY_TIMESTAMP, 0}, {D3D11_QUERY_TIMESTAMP, 0}};
    ID3D11Query *q[4];
    for (int i = 0; i < 4; i++) HR(dev->CreateQuery(&d[i], &q[i]));
    ctx->Begin(q[1]);
    ctx->End(q[2]);
    full(PS(ps_const));
    ctx->End(q[3]);
    ctx->End(q[1]);
    ctx->End(q[0]);
    BOOL done = FALSE;
    D3D11_QUERY_DATA_TIMESTAMP_DISJOINT dj = {};
    UINT64 a = 0, b = 0;
    if (wait_query(q[0], &done, sizeof done) && wait_query(q[1], &dj, sizeof dj) && wait_query(q[2], &a, 8) && wait_query(q[3], &b, 8) && (!done || !dj.Frequency || b < a))
        bad("event %d, frequency %u, %u ticks", done, unsigned(dj.Frequency), unsigned(b - a));
}
TEST(query_pipeline_statistics) {
    D3D11_QUERY_DESC d = {D3D11_QUERY_PIPELINE_STATISTICS, 0};
    ID3D11Query *q;
    HR(dev->CreateQuery(&d, &q));
    ctx->Begin(q);
    full(PS(ps_const));
    ctx->End(q);
    D3D11_QUERY_DATA_PIPELINE_STATISTICS s = {};
    if (wait_query(q, &s, sizeof s) && (s.IAVertices != 3 || !s.PSInvocations)) bad("%u vertices, %u pixels", unsigned(s.IAVertices), unsigned(s.PSInvocations));
}
TEST(predication) {
    NEED(10_0);
    D3D11_QUERY_DESC d = {D3D11_QUERY_OCCLUSION_PREDICATE, 0};
    ID3D11Predicate *p;
    HR(dev->CreatePredicate(&d, &p));
    ctx->Begin(p);
    ctx->End(p);
    ctx->SetPredication(p, FALSE);   // skip drawing if nothing passed
    constants(1, 0, 0, 1);
    full(PS(ps_const));
    ctx->SetPredication(nullptr, FALSE);
    if (pixel(7, 7)) skip("drawn all the same: DXVK's and wined3d's SetPredication do nothing");
}
TEST(copy_regions) {
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, D3D11_BIND_SHADER_RESOURCE, 16, 16);
    if (!t) return;
    uint32_t px[256];
    for (int i = 0; i < 256; i++) px[i] = 0xff000000 | i;
    ctx->UpdateSubresource(t, 0, nullptr, px, 64, 0);
    uint32_t four[4] = {green, green, green, green};
    D3D11_BOX b = {2, 2, 0, 4, 4, 1};
    ctx->UpdateSubresource(t, 0, &b, four, 8, 0);
    D3D11_BOX all = {1, 1, 0, 9, 9, 1};
    ctx->CopySubresourceRegion(rt, 0, 10, 20, 0, t, 0, &all);
    expect(10, 20, 0xff000000 | 17, "corner", 0);
    expect(12, 22, green, "updated box", 0);
    expect(9, 20, 0, "outside", 0);
}
TEST(cb_offsets) {
    NEED(11_1);
    D3D11_FEATURE_DATA_D3D11_OPTIONS o = {};
    dev->CheckFeatureSupport(D3D11_FEATURE_D3D11_OPTIONS, &o, sizeof o);
    if (!ctx1 || !o.ConstantBufferOffsetting) return skip("no ConstantBufferOffsetting");
    float k[128] = {};
    k[64 + 1] = k[64 + 3] = 1;
    ID3D11Buffer *b = buffer(sizeof k, D3D11_BIND_CONSTANT_BUFFER, k);
    UINT first = 16, count = 16;
    ctx1->PSSetConstantBuffers1(0, 1, &b, &first, &count);
    full(PS(ps_const));
    expect(7, 7, green);
}
TEST(deferred_context) {
    ID3D11DeviceContext *dc, *im = ctx;
    HR(dev->CreateDeferredContext(0, &dc));
    ctx = dc;
    ctx->IASetPrimitiveTopology(D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    ctx->OMSetRenderTargets(1, &rtv, nullptr);
    ctx->PSSetConstantBuffers(0, 1, &cbuf);
    ctx->VSSetConstantBuffers(0, 1, &cbuf);
    viewport(N, N);
    constants(0, 1, 0, 1);
    full(PS(ps_const));
    ctx = im;
    ID3D11CommandList *cl;
    HR(dc->FinishCommandList(FALSE, &cl));
    ctx->ExecuteCommandList(cl, FALSE);
    expect(7, 7, green);
}
TEST(large_texture) {
    int n = level >= D3D_FEATURE_LEVEL_11_0 ? 16384 : level >= D3D_FEATURE_LEVEL_10_0 ? 8192 : 2048;
    ID3D11Texture2D *t = texture(DXGI_FORMAT_R8_UNORM, D3D11_BIND_SHADER_RESOURCE, n, 16);
    if (t) t->Release();
}

int main(int argc, char **argv) { return run(argc, argv, "probe11", init, before); }
