// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube on Direct3D 11, or with -DD3D10 on Direct3D 10 (cube10).
#include "../common/kwt.h"
#ifdef D3D10
#include <d3d10_1.h>
#define D(x) D3D10_##x
#define I(x) ID3D10##x
#define PROGRAM "cube10"
#else
#include <d3d11_1.h>
#define D(x) D3D11_##x
#define I(x) ID3D11##x
#define PROGRAM "cube11"
#endif
#include <dxgi1_5.h>
#include "cube_vs4.h"
#include "cube_ps4.h"
#ifndef D3D10
#include "cube_vs9.h"
#include "cube_ps9.h"
#endif
using namespace kwt;

int main(int argc, char **argv) {
    parse(argc, argv, PROGRAM,
#ifndef D3D10
          "  --fl 9_1..11_1  the feature level to ask for (default: the highest)\n"
#endif
          "  --flip          flip-model swapchain (default: discard)\n");
    make_scene();
    bool flip = opt.flag("--flip");
    HWND h = open_window(PROGRAM, true);
    DXGI_SWAP_CHAIN_DESC sd = {};
    sd.BufferCount = flip ? 2 : 1;
    sd.BufferDesc.Width = opt.width;
    sd.BufferDesc.Height = opt.height;
    sd.BufferDesc.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.OutputWindow = h;
    sd.SampleDesc.Count = 1;
    sd.Windowed = TRUE;
    sd.SwapEffect = flip ? DXGI_SWAP_EFFECT_FLIP_DISCARD : DXGI_SWAP_EFFECT_DISCARD;
    IDXGISwapChain *sc;
#ifdef D3D10
    ID3D10Device *dev;
    ID3D10Device *ctx;
    KWT_HR(D3D10CreateDeviceAndSwapChain(nullptr, D3D10_DRIVER_TYPE_HARDWARE, nullptr, 0, D3D10_SDK_VERSION, &sd, &sc, &dev));
    ctx = dev;
    say("feature level 10_0");
#else
    ID3D11Device *dev;
    ID3D11DeviceContext *ctx;
    D3D_FEATURE_LEVEL want[7] = {D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_10_1, D3D_FEATURE_LEVEL_10_0,
                                 D3D_FEATURE_LEVEL_9_3, D3D_FEATURE_LEVEL_9_2, D3D_FEATURE_LEVEL_9_1}, got;
    int nwant = 7, a, b;
    if (const char *s = opt.value("--fl"))
        if (sscanf(s, "%d_%d", &a, &b) == 2) {
            want[0] = D3D_FEATURE_LEVEL(a << 12 | b << 8);
            nwant = 1;
        }
    KWT_HR(D3D11CreateDeviceAndSwapChain(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, want, nwant, D3D11_SDK_VERSION, &sd, &sc, &dev, &got, &ctx));
    say("feature level %d_%d", int(got) >> 12, int(got) >> 8 & 15);
#endif
    IDXGIDevice *gd;
    IDXGIAdapter *ad;
    DXGI_ADAPTER_DESC desc;
    KWT_HR(dev->QueryInterface(__uuidof(IDXGIDevice), (void **)&gd));
    KWT_HR(gd->GetAdapter(&ad));
    KWT_HR(ad->GetDesc(&desc));
    say("adapter \"%ls\" %04x:%04x, %u MiB", desc.Description, desc.VendorId, desc.DeviceId, unsigned(desc.DedicatedVideoMemory >> 20));

    I(VertexShader) *vs;
    I(PixelShader) *ps;
    const void *vsc = cube_vs4, *psc = cube_ps4;
    size_t vsn = sizeof cube_vs4, psn = sizeof cube_ps4;
#ifdef D3D10
    KWT_HR(dev->CreateVertexShader(vsc, vsn, &vs));
    KWT_HR(dev->CreatePixelShader(psc, psn, &ps));
#else
    if (got < D3D_FEATURE_LEVEL_10_0) {
        vsc = cube_vs9;   // the 4_0_level_9_1 profiles
        vsn = sizeof cube_vs9;
        psc = cube_ps9;
        psn = sizeof cube_ps9;
    }
    KWT_HR(dev->CreateVertexShader(vsc, vsn, nullptr, &vs));
    KWT_HR(dev->CreatePixelShader(psc, psn, nullptr, &ps));
#endif
    static const D(INPUT_ELEMENT_DESC) el[] = {
        {"POSITION", 0, DXGI_FORMAT_R32G32B32_FLOAT, 0, 0, D(INPUT_PER_VERTEX_DATA), 0},
        {"NORMAL", 0, DXGI_FORMAT_R32G32B32_FLOAT, 0, 12, D(INPUT_PER_VERTEX_DATA), 0},
        {"COLOR", 0, DXGI_FORMAT_R8G8B8A8_UNORM, 0, 24, D(INPUT_PER_VERTEX_DATA), 0},
        {"TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 28, D(INPUT_PER_VERTEX_DATA), 0}};
    I(InputLayout) *layout;
    KWT_HR(dev->CreateInputLayout(el, 4, vsc, vsn, &layout));

    static Vertex verts[24];
    static uint32_t rgba[tex_size * tex_size];
    for (int i = 0; i < 24; i++) {
        verts[i] = vertices[i];
        verts[i].color = swap_rb(verts[i].color);
    }
    for (int i = 0; i < tex_size * tex_size; i++) rgba[i] = swap_rb(texels[i]);
    auto buffer = [&](UINT size, UINT bind, const void *data) {
        D(BUFFER_DESC) d = {};
        d.ByteWidth = size;
        d.Usage = data ? D(USAGE_IMMUTABLE) : D(USAGE_DEFAULT);
        d.BindFlags = bind;
        D(SUBRESOURCE_DATA) init = {data, 0, 0};
        I(Buffer) *b;
        KWT_HR(dev->CreateBuffer(&d, data ? &init : nullptr, &b));
        return b;
    };
    I(Buffer) *vb = buffer(sizeof verts, D(BIND_VERTEX_BUFFER), verts);
    I(Buffer) *ib = buffer(sizeof indices, D(BIND_INDEX_BUFFER), indices);
    I(Buffer) *cb = buffer(sizeof(Constants), D(BIND_CONSTANT_BUFFER), nullptr);

    D(TEXTURE2D_DESC) td = {};
    td.Width = td.Height = tex_size;
    td.MipLevels = td.ArraySize = 1;
    td.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    td.SampleDesc.Count = 1;
    td.Usage = D(USAGE_IMMUTABLE);
    td.BindFlags = D(BIND_SHADER_RESOURCE);
    D(SUBRESOURCE_DATA) init = {rgba, tex_size * 4, 0};
    I(Texture2D) *tex;
    I(ShaderResourceView) *srv;
    KWT_HR(dev->CreateTexture2D(&td, &init, &tex));
    KWT_HR(dev->CreateShaderResourceView(tex, nullptr, &srv));
    D(SAMPLER_DESC) smd = {};
    smd.Filter = D(FILTER_MIN_MAG_MIP_LINEAR);
    smd.AddressU = smd.AddressV = smd.AddressW = D(TEXTURE_ADDRESS_CLAMP);
    smd.ComparisonFunc = D(COMPARISON_NEVER);
    smd.MaxLOD = 1000;
    I(SamplerState) *smp;
    KWT_HR(dev->CreateSamplerState(&smd, &smp));

    int w = 0, ht = 0;
    I(Texture2D) *bb = nullptr, *ds = nullptr;
    I(RenderTargetView) *rtv = nullptr;
    I(DepthStencilView) *dsv = nullptr;
    auto targets = [&](int nw, int nh) {
        if (bb) {
            ctx->OMSetRenderTargets(0, nullptr, nullptr);
            rtv->Release();
            dsv->Release();
            bb->Release();
            ds->Release();
            KWT_HR(sc->ResizeBuffers(0, nw, nh, DXGI_FORMAT_UNKNOWN, 0));
        }
        w = nw;
        ht = nh;
        KWT_HR(sc->GetBuffer(0, __uuidof(I(Texture2D)), (void **)&bb));
        KWT_HR(dev->CreateRenderTargetView(bb, nullptr, &rtv));
        D(TEXTURE2D_DESC) d = {};
        d.Width = w;
        d.Height = ht;
        d.MipLevels = d.ArraySize = 1;
        d.Format = DXGI_FORMAT_D24_UNORM_S8_UINT;
        d.SampleDesc.Count = 1;
        d.BindFlags = D(BIND_DEPTH_STENCIL);
        KWT_HR(dev->CreateTexture2D(&d, nullptr, &ds));
        KWT_HR(dev->CreateDepthStencilView(ds, nullptr, &dsv));
    };
    targets(opt.width, opt.height);

    return run([&](float angle, Image *shot) {
        if (!opt.frames && resized_w && (resized_w != w || resized_h != ht)) targets(resized_w, resized_h);
        Constants c = constants(angle, w, ht);
        ctx->UpdateSubresource(cb, 0, nullptr, &c, 0, 0);
        ctx->OMSetRenderTargets(1, &rtv, dsv);
        ctx->ClearRenderTargetView(rtv, clear_rgba);
        ctx->ClearDepthStencilView(dsv, D(CLEAR_DEPTH) | D(CLEAR_STENCIL), 1, 0);
#ifdef D3D10
        D3D10_VIEWPORT vp = {0, 0, UINT(w), UINT(ht), 0, 1};
        ctx->VSSetShader(vs);
        ctx->PSSetShader(ps);
#else
        D3D11_VIEWPORT vp = {0, 0, float(w), float(ht), 0, 1};
        ctx->VSSetShader(vs, nullptr, 0);
        ctx->PSSetShader(ps, nullptr, 0);
#endif
        ctx->RSSetViewports(1, &vp);
        ctx->VSSetConstantBuffers(0, 1, &cb);
        ctx->PSSetShaderResources(0, 1, &srv);
        ctx->PSSetSamplers(0, 1, &smp);
        UINT stride = sizeof(Vertex), offset = 0;
        ctx->IASetInputLayout(layout);
        ctx->IASetVertexBuffers(0, 1, &vb, &stride, &offset);
        ctx->IASetIndexBuffer(ib, DXGI_FORMAT_R16_UINT, 0);
        ctx->IASetPrimitiveTopology(D(PRIMITIVE_TOPOLOGY_TRIANGLELIST));
        ctx->DrawIndexed(36, 0, 0);
        if (shot) {
            D(TEXTURE2D_DESC) d;
            bb->GetDesc(&d);
            d.Usage = D(USAGE_STAGING);
            d.BindFlags = d.MiscFlags = 0;
            d.CPUAccessFlags = D(CPU_ACCESS_READ);
            I(Texture2D) *st;
            KWT_HR(dev->CreateTexture2D(&d, nullptr, &st));
            ctx->CopyResource(st, bb);
#ifdef D3D10
            D3D10_MAPPED_TEXTURE2D m;
            KWT_HR(st->Map(0, D3D10_MAP_READ, 0, &m));
            read_rows(*shot, d.Width, d.Height, m.pData, m.RowPitch, true);
            st->Unmap(0);
#else
            D3D11_MAPPED_SUBRESOURCE m;
            KWT_HR(ctx->Map(st, 0, D3D11_MAP_READ, 0, &m));
            read_rows(*shot, d.Width, d.Height, m.pData, m.RowPitch, true);
            ctx->Unmap(st, 0);
#endif
            st->Release();
        }
        KWT_HR(sc->Present(opt.vsync, 0));
    });
}
