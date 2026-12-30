// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Direct3D 9 feature by feature: fixed function, shader models 1 to 3,
// formats, multisampling, queries, reset. The caps come first; see probe.h
// for the output.
#include "probe.h"
#include "blocks.h"
#include <d3d9.h>
#include "p9.h"
using namespace probe;

static IDirect3D9 *d3d;
static IDirect3DDevice9 *dev;
static D3DCAPS9 caps;
static D3DPRESENT_PARAMETERS pp;
static HWND window;
static const int N = 32;
static IDirect3DSurface9 *rt, *ds, *sys;

#define VS(n) ([] { IDirect3DVertexShader9 *s = nullptr; if (FAILED(dev->CreateVertexShader((const DWORD *)p9_##n, &s))) bad("CreateVertexShader " #n); return s; }())
#define PS(n) ([] { IDirect3DPixelShader9 *s = nullptr; if (FAILED(dev->CreatePixelShader((const DWORD *)p9_##n, &s))) bad("CreatePixelShader " #n); return s; }())
static const DWORD green = 0xff00ff00, red = 0xffff0000, blue = 0xff0000ff, white = 0xffffffff;

static bool targets() {
    HRESULT hr = dev->CreateRenderTarget(N, N, D3DFMT_A8R8G8B8, D3DMULTISAMPLE_NONE, 0, FALSE, &rt, nullptr);
    if (SUCCEEDED(hr)) hr = dev->CreateDepthStencilSurface(N, N, D3DFMT_D24S8, D3DMULTISAMPLE_NONE, 0, FALSE, &ds, nullptr);
    if (SUCCEEDED(hr) && !sys) hr = dev->CreateOffscreenPlainSurface(N, N, D3DFMT_A8R8G8B8, D3DPOOL_SYSTEMMEM, &sys, nullptr);
    if (FAILED(hr)) bad("render targets: 0x%08lx", (unsigned long)hr);
    return SUCCEEDED(hr);
}
static bool init() {
    window = CreateWindowA("static", "probe9", WS_OVERLAPPEDWINDOW | WS_VISIBLE, 0, 0, 200, 200, nullptr, nullptr, nullptr, nullptr);
    if (!(d3d = Direct3DCreate9(D3D_SDK_VERSION))) return bad("Direct3DCreate9"), false;
    pp.Windowed = TRUE;
    pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
    pp.BackBufferWidth = pp.BackBufferHeight = 64;
    pp.BackBufferFormat = D3DFMT_X8R8G8B8;
    pp.hDeviceWindow = window;
    HRESULT hr = d3d->CreateDevice(0, D3DDEVTYPE_HAL, window, D3DCREATE_HARDWARE_VERTEXPROCESSING, &pp, &dev);
    if (FAILED(hr)) return bad("CreateDevice: 0x%08lx", (unsigned long)hr), false;
    dev->GetDeviceCaps(&caps);
    return targets();
}
static IDirect3DStateBlock9 *defaults;
static void before() {
    if (!defaults) dev->CreateStateBlock(D3DSBT_ALL, &defaults);
    else defaults->Apply();
    for (int i = 1; i < 4; i++) dev->SetRenderTarget(i, nullptr);
    dev->SetRenderTarget(0, rt);
    dev->SetDepthStencilSurface(ds);
    dev->SetRenderState(D3DRS_LIGHTING, FALSE);
    dev->SetRenderState(D3DRS_CULLMODE, D3DCULL_NONE);
    dev->SetRenderState(D3DRS_ZENABLE, FALSE);
    dev->Clear(0, nullptr, D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL, 0, 1, 0);
}
static DWORD pixel(int x, int y, IDirect3DSurface9 *s = nullptr) {
    D3DLOCKED_RECT l;
    HRESULT hr = dev->GetRenderTargetData(s ? s : rt, sys);
    if (SUCCEEDED(hr)) hr = sys->LockRect(&l, nullptr, D3DLOCK_READONLY);
    if (FAILED(hr)) return bad("read back: 0x%08lx", (unsigned long)hr), 0xdeadbeef;
    DWORD c = ((DWORD *)((char *)l.pBits + y * l.Pitch))[x];
    sys->UnlockRect();
    return c;
}
static void expect(int x, int y, DWORD want, const char *what = "", int tol = 3, IDirect3DSurface9 *s = nullptr) {
    DWORD got = pixel(x, y, s);
    if (!near_color(got, want, tol)) bad("%s pixel %d,%d is %08lx, not %08lx (ARGB)", what, x, y, (unsigned long)got, (unsigned long)want);
}
struct Vx { float x, y, z, w; DWORD c; float u, v; };
static const DWORD pre = D3DFVF_XYZRHW | D3DFVF_DIFFUSE | D3DFVF_TEX1;
// A quad in clip space (vertex shaders: FVF XYZW) or pixels (fixed function).
static void quad(DWORD c, bool rhw = true, float x0 = 0, float x1 = 1, float z = 0) {
    Vx v[4];
    for (int i = 0; i < 4; i++) {
        float fx = i & 1 ? x1 : x0, fy = float(i >> 1);
        v[i] = {rhw ? fx * N - .5f : fx * 2 - 1, rhw ? fy * N - .5f : 1 - fy * 2, z, 1, c, fx, fy};
    }
    dev->SetFVF(rhw ? pre : D3DFVF_XYZW | D3DFVF_DIFFUSE | D3DFVF_TEX1);
    dev->BeginScene();
    HRESULT hr = dev->DrawPrimitiveUP(D3DPT_TRIANGLESTRIP, 2, v, sizeof *v);
    dev->EndScene();
    if (FAILED(hr)) bad("DrawPrimitiveUP: 0x%08lx", (unsigned long)hr);
}
static void ps_const(float r, float g, float b, float a) {
    float c[4] = {r, g, b, a};
    dev->SetPixelShaderConstantF(0, c, 1);
}
static IDirect3DTexture9 *solid(DWORD c, D3DFORMAT f = D3DFMT_A8R8G8B8, int n = 4) {
    IDirect3DTexture9 *t = nullptr;
    D3DLOCKED_RECT l;
    if (FAILED(dev->CreateTexture(n, n, 1, 0, f, D3DPOOL_MANAGED, &t, nullptr)) || FAILED(t->LockRect(0, &l, nullptr, 0))) return bad("texture format %d", f), nullptr;
    for (int y = 0; y < n; y++)
        for (int x = 0; x < n; x++) ((DWORD *)((char *)l.pBits + y * l.Pitch))[x] = c;
    t->UnlockRect(0);
    dev->SetTexture(0, t);
    return t;
}
static bool format_ok(DWORD usage, D3DRESOURCETYPE type, D3DFORMAT f) { return SUCCEEDED(d3d->CheckDeviceFormat(0, D3DDEVTYPE_HAL, D3DFMT_X8R8G8B8, usage, type, f)); }

TEST(caps) {
    D3DADAPTER_IDENTIFIER9 id;
    d3d->GetAdapterIdentifier(0, 0, &id);
    note("caps adapter \"%s\" %04lx:%04lx driver %s, %u MiB of texture memory", id.Description, id.VendorId, id.DeviceId, id.Driver, dev->GetAvailableTextureMem() >> 20);
    note("caps vertex shader %lu.%lu, pixel shader %lu.%lu", caps.VertexShaderVersion >> 8 & 255, caps.VertexShaderVersion & 255, caps.PixelShaderVersion >> 8 & 255, caps.PixelShaderVersion & 255);
    note("caps texture %lux%lu, volume %lu, anisotropy %lu, %lu stages, %lu simultaneous textures, %lu targets, %lu clip planes, %lu lights, point size %g, %lu vertex constants",
         caps.MaxTextureWidth, caps.MaxTextureHeight, caps.MaxVolumeExtent, caps.MaxAnisotropy, caps.MaxTextureBlendStages, caps.MaxSimultaneousTextures, caps.NumSimultaneousRTs, caps.MaxUserClipPlanes, caps.MaxActiveLights, caps.MaxPointSize, caps.MaxVertexShaderConst);
    static const struct { D3DFORMAT f; const char *n; } fm[] = {
        {D3DFMT_A8R8G8B8, "A8R8G8B8"}, {D3DFMT_R5G6B5, "R5G6B5"}, {D3DFMT_A1R5G5B5, "A1R5G5B5"}, {D3DFMT_A4R4G4B4, "A4R4G4B4"}, {D3DFMT_L8, "L8"}, {D3DFMT_A8, "A8"}, {D3DFMT_A8L8, "A8L8"}, {D3DFMT_P8, "P8"}, {D3DFMT_V8U8, "V8U8"},
        {D3DFMT_A2R10G10B10, "A2R10G10B10"}, {D3DFMT_A16B16G16R16, "A16B16G16R16"}, {D3DFMT_R16F, "R16F"}, {D3DFMT_A16B16G16R16F, "A16B16G16R16F"}, {D3DFMT_R32F, "R32F"}, {D3DFMT_A32B32G32R32F, "A32B32G32R32F"},
        {D3DFMT_DXT1, "DXT1"}, {D3DFMT_DXT3, "DXT3"}, {D3DFMT_DXT5, "DXT5"}, {D3DFORMAT(MAKEFOURCC('A', 'T', 'I', '2')), "ATI2"}, {D3DFMT_YUY2, "YUY2"}, {D3DFORMAT(MAKEFOURCC('N', 'V', '1', '2')), "NV12"}, {D3DFMT_D16, "D16"}, {D3DFMT_D24S8, "D24S8"},
        {D3DFMT_D24X8, "D24X8"}, {D3DFORMAT(MAKEFOURCC('I', 'N', 'T', 'Z')), "INTZ"}, {D3DFORMAT(MAKEFOURCC('N', 'U', 'L', 'L')), "NULL"}};
    note("caps formats: t texture, f filter, g sRGB read, v vertex texture, c cube, 3 volume, r target, b blend, d depth, m mips; MSAA sample counts");
    for (auto &f : fm) {
        char b[16], m[32] = "";
        int k = 0;
        if (format_ok(0, D3DRTYPE_TEXTURE, f.f)) b[k++] = 't';
        if (format_ok(D3DUSAGE_QUERY_FILTER, D3DRTYPE_TEXTURE, f.f)) b[k++] = 'f';
        if (format_ok(D3DUSAGE_QUERY_SRGBREAD, D3DRTYPE_TEXTURE, f.f)) b[k++] = 'g';
        if (format_ok(D3DUSAGE_QUERY_VERTEXTEXTURE, D3DRTYPE_TEXTURE, f.f)) b[k++] = 'v';
        if (format_ok(0, D3DRTYPE_CUBETEXTURE, f.f)) b[k++] = 'c';
        if (format_ok(0, D3DRTYPE_VOLUMETEXTURE, f.f)) b[k++] = '3';
        if (format_ok(D3DUSAGE_RENDERTARGET, D3DRTYPE_SURFACE, f.f)) b[k++] = 'r';
        if (format_ok(D3DUSAGE_RENDERTARGET | D3DUSAGE_QUERY_POSTPIXELSHADER_BLENDING, D3DRTYPE_TEXTURE, f.f)) b[k++] = 'b';
        if (format_ok(D3DUSAGE_DEPTHSTENCIL, D3DRTYPE_SURFACE, f.f)) b[k++] = 'd';
        if (d3d->CheckDeviceFormat(0, D3DDEVTYPE_HAL, D3DFMT_X8R8G8B8, D3DUSAGE_AUTOGENMIPMAP, D3DRTYPE_TEXTURE, f.f) == D3D_OK) b[k++] = 'm';
        b[k] = 0;
        for (int c = 2; c <= 8; c *= 2)
            if (SUCCEEDED(d3d->CheckDeviceMultiSampleType(0, D3DDEVTYPE_HAL, f.f, TRUE, D3DMULTISAMPLE_TYPE(c), nullptr))) sprintf(m + strlen(m), " %d", c);
        note("caps format %-14s %-11s%s", f.n, b, m);
    }
}
TEST(clear_rects) {
    D3DRECT r = {4, 4, 8, 8};
    dev->Clear(1, &r, D3DCLEAR_TARGET, green, 1, 0);
    expect(5, 5, green, "inside");
    expect(9, 5, 0, "outside");
}
TEST(ff_diffuse) {
    quad(green);
    expect(0, 0, green);
    expect(31, 31, green);
}
TEST(ff_two_textures) {
    solid(0xff808080);
    IDirect3DTexture9 *a = solid(0xffff8000);
    dev->SetTexture(1, a);
    solid(0xff808080);
    dev->SetTextureStageState(0, D3DTSS_COLOROP, D3DTOP_SELECTARG1);
    dev->SetTextureStageState(0, D3DTSS_COLORARG1, D3DTA_TEXTURE);
    dev->SetTextureStageState(1, D3DTSS_COLOROP, D3DTOP_MODULATE2X);
    dev->SetTextureStageState(1, D3DTSS_COLORARG1, D3DTA_TEXTURE);
    dev->SetTextureStageState(1, D3DTSS_COLORARG2, D3DTA_CURRENT);
    dev->SetTextureStageState(1, D3DTSS_TEXCOORDINDEX, 0);
    quad(white);
    expect(9, 9, 0xffff8000, "", 5);
    dev->SetTexture(1, nullptr);
}
TEST(ff_fog) {
    dev->SetRenderState(D3DRS_FOGENABLE, TRUE);
    dev->SetRenderState(D3DRS_FOGCOLOR, blue);
    dev->SetRenderState(D3DRS_FOGVERTEXMODE, D3DFOG_LINEAR);
    float s = 0, e = 1;
    dev->SetRenderState(D3DRS_FOGSTART, *(DWORD *)&s);
    dev->SetRenderState(D3DRS_FOGEND, *(DWORD *)&e);
    struct { float x, y, z; DWORD c; } v[4] = {{-1, 1, .5f, red}, {1, 1, .5f, red}, {-1, -1, .5f, red}, {1, -1, .5f, red}};
    dev->SetFVF(D3DFVF_XYZ | D3DFVF_DIFFUSE);
    dev->BeginScene();
    HR(dev->DrawPrimitiveUP(D3DPT_TRIANGLESTRIP, 2, v, sizeof *v));
    dev->EndScene();
    expect(9, 9, 0xff800080, "half fog", 5);
}
TEST(ff_alpha_test) {
    dev->SetRenderState(D3DRS_ALPHATESTENABLE, TRUE);
    dev->SetRenderState(D3DRS_ALPHAFUNC, D3DCMP_GREATER);
    dev->SetRenderState(D3DRS_ALPHAREF, 0x80);
    quad(0x40ff0000);
    expect(9, 9, 0, "alpha 0x40");
    quad(0xc000ff00);
    expect(9, 9, 0xc000ff00, "alpha 0xc0");
}
TEST(ff_user_clip_plane) {
    if (!caps.MaxUserClipPlanes) return skip("MaxUserClipPlanes is 0");
    const float plane[4] = {1, 0, 0, 0};   // keep x > 0
    dev->SetClipPlane(0, plane);
    dev->SetRenderState(D3DRS_CLIPPLANEENABLE, 1);
    dev->SetVertexShader(VS(vs));
    dev->SetPixelShader(PS(ps_color));
    quad(green, false);
    expect(28, 9, green, "kept");
    expect(3, 9, 0, "clipped");
}
TEST(ff_point_sprite) {
    solid(green);
    float size = 8;
    dev->SetRenderState(D3DRS_POINTSPRITEENABLE, TRUE);
    dev->SetRenderState(D3DRS_POINTSIZE, *(DWORD *)&size);
    Vx v = {16, 16, 0, 1, white, 0, 0};
    dev->SetFVF(pre);
    dev->BeginScene();
    dev->DrawPrimitiveUP(D3DPT_POINTLIST, 1, &v, sizeof v);
    dev->EndScene();
    expect(14, 14, green, "inside");
    expect(24, 16, 0, "outside");
}
TEST(shader_1_1) {
    solid(0xff808080);
    dev->SetVertexShader(VS(vs11));
    dev->SetPixelShader(PS(ps11));
    const float k[4] = {1, .5f, 1, 1};
    dev->SetVertexShaderConstantF(0, k, 1);
    ps_const(.25f, 0, 0, 0);
    quad(white, false);
    expect(9, 9, 0xffc04080);
}
TEST(shader_1_4) {
    solid(0xff808080);
    dev->SetPixelShader(PS(ps14));
    ps_const(.25f, 0, 0, 0);
    quad(white);
    expect(9, 9, 0xffc08080);
}
TEST(shader_2_0_loop) {
    dev->SetVertexShader(VS(vs_loop));
    dev->SetPixelShader(PS(ps_color));
    const float k[4] = {.1f, .2f, 0, .25f};
    const int n[4] = {4, 0, 1, 0};
    const BOOL b = TRUE;
    dev->SetVertexShaderConstantF(0, k, 1);
    dev->SetVertexShaderConstantI(0, n, 1);
    dev->SetVertexShaderConstantB(0, &b, 1);
    quad(white, false);
    expect(9, 9, 0xff66cc00);
}
TEST(shader_3_0_vpos) {
    if (caps.PixelShaderVersion < D3DPS_VERSION(3, 0)) return skip("no ps_3_0");
    dev->SetVertexShader(VS(vs3));
    dev->SetPixelShader(PS(ps_vpos));
    quad(white, false);
    expect(16, 8, 0xff804000 | (pixel(16, 8) & 255), "position");
    DWORD f = pixel(16, 8) & 255;
    if (f != 255 && abs(int(f) - 128) > 2) bad("VFACE gave %02lx", (unsigned long)f);
}
TEST(shader_3_0_vertex_texture) {
    if (!format_ok(D3DUSAGE_QUERY_VERTEXTEXTURE, D3DRTYPE_TEXTURE, D3DFMT_A32B32G32R32F)) return skip("no A32B32G32R32F vertex textures");
    IDirect3DTexture9 *t;
    D3DLOCKED_RECT l;
    HR(dev->CreateTexture(1, 1, 1, 0, D3DFMT_A32B32G32R32F, D3DPOOL_MANAGED, &t, nullptr));
    HR(t->LockRect(0, &l, nullptr, 0));
    const float c[4] = {0, 1, 0, 1};
    memcpy(l.pBits, c, 16);
    t->UnlockRect(0);
    dev->SetTexture(D3DVERTEXTEXTURESAMPLER0, t);
    dev->SetVertexShader(VS(vs_fetch));
    dev->SetPixelShader(PS(ps_color3));
    quad(white, false);
    expect(9, 9, green);
    dev->SetTexture(D3DVERTEXTEXTURESAMPLER0, nullptr);
}
TEST(shader_depth_output) {
    dev->SetRenderState(D3DRS_ZENABLE, TRUE);
    dev->SetPixelShader(PS(ps_depth));
    ps_const(.3f, 0, 0, 0);
    quad(white);
    dev->SetPixelShader(nullptr);
    quad(red, true, 0, 1, .4f);
    expect(9, 9, green, "0.4 behind 0.3");
}
TEST(instancing) {
    if (caps.VertexShaderVersion < D3DVS_VERSION(3, 0)) return skip("no vs_3_0");
    struct { float x, y, u, v; } q[4] = {{-1, 1, 0, 0}, {1, 1, 1, 0}, {-1, -1, 0, 1}, {1, -1, 1, 1}};
    struct { float x, y; DWORD c; } in[2] = {{-.5f, .5f, red}, {.5f, -.5f, green}};
    WORD idx[6] = {0, 1, 2, 2, 1, 3};
    IDirect3DVertexBuffer9 *a, *b;
    IDirect3DIndexBuffer9 *ib;
    void *p;
    HR(dev->CreateVertexBuffer(sizeof q, 0, 0, D3DPOOL_MANAGED, &a, nullptr));
    HR(dev->CreateVertexBuffer(sizeof in, 0, 0, D3DPOOL_MANAGED, &b, nullptr));
    HR(dev->CreateIndexBuffer(sizeof idx, 0, D3DFMT_INDEX16, D3DPOOL_MANAGED, &ib, nullptr));
    a->Lock(0, 0, &p, 0), memcpy(p, q, sizeof q), a->Unlock();
    b->Lock(0, 0, &p, 0), memcpy(p, in, sizeof in), b->Unlock();
    ib->Lock(0, 0, &p, 0), memcpy(p, idx, sizeof idx), ib->Unlock();
    const D3DVERTEXELEMENT9 el[] = {{0, 0, D3DDECLTYPE_FLOAT2, 0, D3DDECLUSAGE_POSITION, 0}, {0, 8, D3DDECLTYPE_FLOAT2, 0, D3DDECLUSAGE_TEXCOORD, 0},
                                    {1, 0, D3DDECLTYPE_FLOAT2, 0, D3DDECLUSAGE_TEXCOORD, 1}, {1, 8, D3DDECLTYPE_D3DCOLOR, 0, D3DDECLUSAGE_COLOR, 0}, D3DDECL_END()};
    IDirect3DVertexDeclaration9 *d;
    HR(dev->CreateVertexDeclaration(el, &d));
    dev->SetVertexDeclaration(d);
    dev->SetStreamSource(0, a, 0, 16);
    dev->SetStreamSource(1, b, 0, 12);
    dev->SetStreamSourceFreq(0, D3DSTREAMSOURCE_INDEXEDDATA | 2);
    dev->SetStreamSourceFreq(1, D3DSTREAMSOURCE_INSTANCEDATA | 1);
    dev->SetIndices(ib);
    dev->SetVertexShader(VS(vs_inst));
    dev->SetPixelShader(PS(ps_color3));
    dev->BeginScene();
    HR(dev->DrawIndexedPrimitive(D3DPT_TRIANGLELIST, 0, 0, 4, 0, 2));
    dev->EndScene();
    dev->SetStreamSourceFreq(0, 1);
    dev->SetStreamSourceFreq(1, 1);
    dev->SetStreamSource(1, nullptr, 0, 0);
    expect(8, 8, red, "instance 0");
    expect(24, 24, green, "instance 1");
    expect(24, 8, 0, "neither");
}
TEST(mrt4) {
    if (caps.NumSimultaneousRTs < 4) return skip("%lu targets", caps.NumSimultaneousRTs);
    IDirect3DSurface9 *s[4] = {rt};
    for (int i = 1; i < 4; i++) {
        HR(dev->CreateRenderTarget(N, N, D3DFMT_A8R8G8B8, D3DMULTISAMPLE_NONE, 0, FALSE, &s[i], nullptr));
        HR(dev->SetRenderTarget(i, s[i]));
    }
    dev->SetPixelShader(PS(ps_mrt));
    quad(white);
    static const DWORD want[4] = {0xff1a0000, 0xff330000, 0xff4d0000, 0xff660000};
    for (int i = 0; i < 4; i++) expect(9, 9, want[i], "target", 3, s[i]);
}
TEST(msaa4_resolve) {
    IDirect3DSurface9 *m;
    if (FAILED(d3d->CheckDeviceMultiSampleType(0, D3DDEVTYPE_HAL, D3DFMT_A8R8G8B8, TRUE, D3DMULTISAMPLE_4_SAMPLES, nullptr))) return skip("no 4x MSAA");
    HR(dev->CreateRenderTarget(N, N, D3DFMT_A8R8G8B8, D3DMULTISAMPLE_4_SAMPLES, 0, FALSE, &m, nullptr));
    dev->SetDepthStencilSurface(nullptr);
    HR(dev->SetRenderTarget(0, m));
    dev->Clear(0, nullptr, D3DCLEAR_TARGET, 0xff000000, 1, 0);
    quad(white, true, 0, 16.5f / N);
    HR(dev->StretchRect(m, nullptr, rt, nullptr, D3DTEXF_NONE));
    expect(3, 9, white, "covered");
    expect(28, 9, 0xff000000, "uncovered");
    DWORD g = pixel(16, 9) & 255;
    if (g < 0x20 || g > 0xe0) bad("the half covered pixel is %02lx, not grey", (unsigned long)g);
}
TEST(dxt_textures) {
    BlockTest t[8];
    make_blocks(t);
    static const D3DFORMAT f[3] = {D3DFMT_DXT1, D3DFMT_DXT3, D3DFMT_DXT5};
    dev->SetPixelShader(PS(ps_tex));
    for (int i = 0; i < 3; i++) {
        IDirect3DTexture9 *x;
        D3DLOCKED_RECT l;
        HR(dev->CreateTexture(8, 8, 1, 0, f[i], D3DPOOL_MANAGED, &x, nullptr));
        HR(x->LockRect(0, &l, nullptr, 0));
        for (int k = 0; k < 4; k++) memcpy((char *)l.pBits + (k >> 1) * l.Pitch + (k & 1) * t[i].size, t[i].block, t[i].size);
        x->UnlockRect(0);
        dev->SetTexture(0, x);
        quad(white);
        DWORD w = t[i].want;
        expect(9, 9, (w & 0xff00ff00) | (w & 255) << 16 | (w >> 16 & 255), t[i].name, 4);
    }
}
TEST(small_formats) {
    struct { D3DFORMAT f; DWORD bits; int size; DWORD want; } t[] = {
        {D3DFMT_R5G6B5, 0xfc00, 2, 0xffff8200}, {D3DFMT_A1R5G5B5, 0x83e0, 2, green}, {D3DFMT_A4R4G4B4, 0x8f00, 2, 0x88ff0000}, {D3DFMT_L8, 0x40, 1, 0xff404040},
        {D3DFMT_A8, 0x40, 1, 0x40000000}, {D3DFMT_A8L8, 0x8040, 2, 0x80404040}, {D3DFMT_X8R8G8B8, 0x00ff0000, 4, red}};
    dev->SetPixelShader(PS(ps_tex));
    for (auto &x : t) {
        IDirect3DTexture9 *p;
        D3DLOCKED_RECT l;
        if (FAILED(dev->CreateTexture(1, 1, 1, 0, x.f, D3DPOOL_MANAGED, &p, nullptr))) {
            bad("no format %d", x.f);
            continue;
        }
        p->LockRect(0, &l, nullptr, 0);
        memcpy(l.pBits, &x.bits, x.size);
        p->UnlockRect(0);
        dev->SetTexture(0, p);
        quad(white);
        char b[24];
        sprintf(b, "format %d", x.f);
        expect(9, 9, x.want, b);
    }
}
TEST(cube_texture) {
    IDirect3DCubeTexture9 *t;
    HR(dev->CreateCubeTexture(4, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, &t, nullptr));
    static const DWORD c[6] = {red, green, blue, white, 0xffffff00, 0xffff00ff};
    for (int f = 0; f < 6; f++) {
        D3DLOCKED_RECT l;
        HR(t->LockRect(D3DCUBEMAP_FACES(f), 0, &l, nullptr, 0));
        for (int y = 0; y < 4; y++)
            for (int x = 0; x < 4; x++) ((DWORD *)((char *)l.pBits + y * l.Pitch))[x] = c[f];
        t->UnlockRect(D3DCUBEMAP_FACES(f), 0);
    }
    dev->SetTexture(0, t);
    dev->SetPixelShader(PS(ps_cube));
    ps_const(0, 1, 0, 0);
    quad(white);
    expect(9, 9, blue, "+Y");
    ps_const(0, 0, -1, 0);
    quad(white);
    expect(9, 9, 0xffff00ff, "-Z");
}
TEST(volume_texture) {
    IDirect3DVolumeTexture9 *t;
    HR(dev->CreateVolumeTexture(2, 2, 2, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, &t, nullptr));
    D3DLOCKED_BOX l;
    HR(t->LockBox(0, &l, nullptr, 0));
    for (int z = 0; z < 2; z++)
        for (int y = 0; y < 2; y++)
            for (int x = 0; x < 2; x++) ((DWORD *)((char *)l.pBits + z * l.SlicePitch + y * l.RowPitch))[x] = z ? blue : red;
    t->UnlockBox(0);
    dev->SetTexture(0, t);
    dev->SetPixelShader(PS(ps_volume));
    ps_const(.75f, 0, 0, 0);
    quad(white);
    expect(9, 9, blue);
}
TEST(srgb) {
    solid(0xff808080);
    dev->SetPixelShader(PS(ps_tex));
    dev->SetSamplerState(0, D3DSAMP_SRGBTEXTURE, TRUE);
    quad(white);
    expect(9, 9, 0xff373737, "read");
    dev->SetSamplerState(0, D3DSAMP_SRGBTEXTURE, FALSE);
    dev->SetRenderState(D3DRS_SRGBWRITEENABLE, TRUE);
    quad(white);
    expect(9, 9, 0xffbcbcbc, "write");
}
TEST(float_target) {
    IDirect3DTexture9 *t;
    IDirect3DSurface9 *s;
    HR(dev->CreateTexture(N, N, 1, D3DUSAGE_RENDERTARGET, D3DFMT_A16B16G16R16F, D3DPOOL_DEFAULT, &t, nullptr));
    HR(t->GetSurfaceLevel(0, &s));
    HR(dev->SetRenderTarget(0, s));
    dev->SetRenderState(D3DRS_ALPHABLENDENABLE, TRUE);
    dev->SetRenderState(D3DRS_SRCBLEND, D3DBLEND_ONE);
    dev->SetRenderState(D3DRS_DESTBLEND, D3DBLEND_ONE);
    dev->Clear(0, nullptr, D3DCLEAR_TARGET, 0, 1, 0);
    dev->SetPixelShader(PS(ps_const));
    ps_const(-3, .25f, 2, .5f);
    quad(white);
    ps_const(3.5f, .25f, -1.75f, .5f);
    quad(white);
    dev->SetRenderState(D3DRS_ALPHABLENDENABLE, FALSE);
    HR(dev->SetRenderTarget(0, rt));
    dev->SetTexture(0, t);
    dev->SetPixelShader(PS(ps_tex));
    quad(white);
    expect(9, 9, 0xff808040);
}
TEST(depth_texture_intz) {
    D3DFORMAT f = D3DFORMAT(MAKEFOURCC('I', 'N', 'T', 'Z'));
    if (!format_ok(D3DUSAGE_DEPTHSTENCIL, D3DRTYPE_TEXTURE, f)) return skip("no INTZ");
    IDirect3DTexture9 *t;
    IDirect3DSurface9 *s;
    HR(dev->CreateTexture(N, N, 1, D3DUSAGE_DEPTHSTENCIL, f, D3DPOOL_DEFAULT, &t, nullptr));
    HR(t->GetSurfaceLevel(0, &s));
    HR(dev->SetDepthStencilSurface(s));
    dev->Clear(0, nullptr, D3DCLEAR_ZBUFFER, 0, .5f, 0);
    dev->SetDepthStencilSurface(ds);
    dev->SetTexture(0, t);
    dev->SetPixelShader(PS(ps_tex));
    quad(white);
    DWORD r = pixel(9, 9) >> 16 & 255;
    if (abs(int(r) - 128) > 2) bad("red is %02lx, not 80", (unsigned long)r);
}
TEST(autogen_mips) {
    IDirect3DTexture9 *t;
    HR(dev->CreateTexture(32, 32, 0, D3DUSAGE_AUTOGENMIPMAP | D3DUSAGE_RENDERTARGET, D3DFMT_A8R8G8B8, D3DPOOL_DEFAULT, &t, nullptr));
    IDirect3DSurface9 *s;
    HR(t->GetSurfaceLevel(0, &s));
    dev->SetRenderTarget(0, s);
    quad(red, true, 0, .5f);
    quad(green, true, .5f, 1);
    dev->SetRenderTarget(0, rt);
    dev->SetTexture(0, t);
    dev->SetSamplerState(0, D3DSAMP_MIPFILTER, D3DTEXF_POINT);
    dev->SetPixelShader(PS(ps_tex));
    float bias = 5;
    dev->SetSamplerState(0, D3DSAMP_MIPMAPLODBIAS, *(DWORD *)&bias);
    quad(white);
    expect(3, 9, 0xff808000, "last mip", 6);
}
TEST(stencil_two_sided) {
    dev->SetRenderState(D3DRS_STENCILENABLE, TRUE);
    dev->SetRenderState(D3DRS_TWOSIDEDSTENCILMODE, TRUE);
    dev->SetRenderState(D3DRS_STENCILREF, 5);
    dev->SetRenderState(D3DRS_STENCILPASS, D3DSTENCILOP_REPLACE);
    dev->SetRenderState(D3DRS_CCW_STENCILPASS, D3DSTENCILOP_REPLACE);
    dev->SetRenderState(D3DRS_COLORWRITEENABLE, 0);
    quad(white, true, 0, .5f);
    dev->SetRenderState(D3DRS_COLORWRITEENABLE, 15);
    dev->SetRenderState(D3DRS_STENCILPASS, D3DSTENCILOP_KEEP);
    dev->SetRenderState(D3DRS_CCW_STENCILPASS, D3DSTENCILOP_KEEP);
    dev->SetRenderState(D3DRS_STENCILFUNC, D3DCMP_EQUAL);
    dev->SetRenderState(D3DRS_CCW_STENCILFUNC, D3DCMP_EQUAL);
    quad(green);
    expect(5, 9, green, "stencil 5");
    expect(28, 9, 0, "stencil 0");
}
TEST(scissor) {
    RECT r = {8, 8, 16, 16};
    dev->SetRenderState(D3DRS_SCISSORTESTENABLE, TRUE);
    dev->SetScissorRect(&r);
    quad(green);
    expect(10, 10, green, "inside");
    expect(20, 10, 0, "outside");
}
TEST(query_occlusion_event) {
    IDirect3DQuery9 *q, *e;
    HR(dev->CreateQuery(D3DQUERYTYPE_OCCLUSION, &q));
    HR(dev->CreateQuery(D3DQUERYTYPE_EVENT, &e));
    q->Issue(D3DISSUE_BEGIN);
    quad(green);
    q->Issue(D3DISSUE_END);
    e->Issue(D3DISSUE_END);
    DWORD n = 0, t = GetTickCount();
    BOOL done = FALSE;
    while (q->GetData(&n, sizeof n, D3DGETDATA_FLUSH) == S_FALSE || e->GetData(&done, sizeof done, D3DGETDATA_FLUSH) == S_FALSE) {
        if (GetTickCount() - t > 60000) return bad("no result in 60 s");
        Sleep(1);
    }
    if (n != N * N) bad("%lu samples, not %d (1: only a boolean)", (unsigned long)n, N * N);
}
TEST(stretch_rect_yuv) {
    IDirect3DSurface9 *s;
    if (FAILED(d3d->CheckDeviceFormatConversion(0, D3DDEVTYPE_HAL, D3DFMT_YUY2, D3DFMT_A8R8G8B8)) || FAILED(dev->CreateOffscreenPlainSurface(16, 16, D3DFMT_YUY2, D3DPOOL_DEFAULT, &s, nullptr))) return skip("no YUY2 conversion");
    D3DLOCKED_RECT l;
    HR(s->LockRect(&l, nullptr, 0));
    for (int y = 0; y < 16; y++)
        for (int x = 0; x < 8; x++) ((DWORD *)((char *)l.pBits + y * l.Pitch))[x] = 0x80eb80eb;   // white
    s->UnlockRect();
    HR(dev->StretchRect(s, nullptr, rt, nullptr, D3DTEXF_LINEAR));
    DWORD c = pixel(9, 9) | 0xff000000;   // the alpha is anything
    if (!near_color(c, white, 6)) bad("%08lx, not white", (unsigned long)c);
}
TEST(state_block) {
    IDirect3DStateBlock9 *b;
    dev->SetPixelShader(PS(ps_const));
    ps_const(0, 1, 0, 1);
    HR(dev->CreateStateBlock(D3DSBT_ALL, &b));
    dev->SetPixelShader(nullptr);
    ps_const(1, 0, 0, 1);
    HR(b->Apply());
    quad(white);
    expect(9, 9, green);
}
TEST(present_and_reset) {
    HR(dev->Present(nullptr, nullptr, nullptr, nullptr));
    dev->SetTexture(0, nullptr);
    defaults->Release();
    rt->Release();
    ds->Release();
    defaults = nullptr;
    dev->SetDepthStencilSurface(nullptr);
    IDirect3DSurface9 *bb;
    HR(dev->GetBackBuffer(0, 0, D3DBACKBUFFER_TYPE_MONO, &bb));
    dev->SetRenderTarget(0, bb);
    bb->Release();
    // Every other test's D3DPOOL_DEFAULT resource must be gone: only with --only.
    pp.BackBufferWidth = pp.BackBufferHeight = 128;
    HRESULT hr = dev->Reset(&pp);
    if (hr == D3DERR_INVALIDCALL) skip("resources of earlier tests are alive: run with --only present_and_reset");
    else if (FAILED(hr)) bad("Reset: 0x%08lx", (unsigned long)hr);
    if (FAILED(hr)) return;
    if (!targets()) return;
    before();
    quad(green);
    expect(9, 9, green, "after Reset");
}

int main(int argc, char **argv) { return run(argc, argv, "probe9", init, before); }
