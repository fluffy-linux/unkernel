// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube on Direct3D 9: shader model 2 (default), 3 (--sm3) or fixed
// function (--ff). --ex: IDirect3D9Ex with a flip-model swapchain.
#include "../common/kwt.h"
#include <d3d9.h>
#include "cube9_vs2.h"
#include "cube9_ps2.h"
#include "cube9_vs3.h"
#include "cube9_ps3.h"
using namespace kwt;

int main(int argc, char **argv) {
    parse(argc, argv, "cube9", "  --sm3 | --ff    shader model 3 | fixed function (default: shader model 2)\n"
                               "  --ex            Direct3D 9Ex\n");
    make_scene();
    HWND h = open_window("cube9 (Direct3D 9)");
    bool ff = opt.flag("--ff"), sm3 = opt.flag("--sm3"), ex = opt.flag("--ex");
    IDirect3D9 *d3d;
    IDirect3D9Ex *d3dex = nullptr;
    if (ex) {
        KWT_HR(Direct3DCreate9Ex(D3D_SDK_VERSION, &d3dex));
        d3d = d3dex;
    } else if (!(d3d = Direct3DCreate9(D3D_SDK_VERSION))) {
        fail("Direct3DCreate9");
    }
    D3DADAPTER_IDENTIFIER9 id;
    KWT_HR(d3d->GetAdapterIdentifier(0, 0, &id));
    say("adapter \"%s\" driver %s", id.Description, id.Driver);
    D3DPRESENT_PARAMETERS pp = {};
    pp.Windowed = TRUE;
    pp.SwapEffect = ex ? D3DSWAPEFFECT_FLIPEX : D3DSWAPEFFECT_DISCARD;
    pp.BackBufferCount = ex ? 2 : 1;
    pp.BackBufferWidth = opt.width;
    pp.BackBufferHeight = opt.height;
    pp.BackBufferFormat = D3DFMT_X8R8G8B8;
    pp.EnableAutoDepthStencil = TRUE;
    pp.AutoDepthStencilFormat = D3DFMT_D24S8;
    pp.hDeviceWindow = h;
    pp.PresentationInterval = opt.vsync ? D3DPRESENT_INTERVAL_ONE : D3DPRESENT_INTERVAL_IMMEDIATE;
    IDirect3DDevice9 *dev;
    if (ex) {
        IDirect3DDevice9Ex *e;
        KWT_HR(d3dex->CreateDeviceEx(0, D3DDEVTYPE_HAL, h, D3DCREATE_HARDWARE_VERTEXPROCESSING, &pp, nullptr, &e));
        dev = e;
    } else {
        KWT_HR(d3d->CreateDevice(0, D3DDEVTYPE_HAL, h, D3DCREATE_HARDWARE_VERTEXPROCESSING, &pp, &dev));
    }

    IDirect3DVertexBuffer9 *vb;
    IDirect3DIndexBuffer9 *ib;
    IDirect3DTexture9 *tex, *staging;
    void *p;
    KWT_HR(dev->CreateVertexBuffer(sizeof vertices, D3DUSAGE_DYNAMIC | D3DUSAGE_WRITEONLY, 0, D3DPOOL_DEFAULT, &vb, nullptr));
    KWT_HR(dev->CreateIndexBuffer(sizeof indices, D3DUSAGE_WRITEONLY, D3DFMT_INDEX16, D3DPOOL_DEFAULT, &ib, nullptr));
    KWT_HR(vb->Lock(0, 0, &p, 0));
    memcpy(p, vertices, sizeof vertices);
    vb->Unlock();
    KWT_HR(ib->Lock(0, 0, &p, 0));
    memcpy(p, indices, sizeof indices);
    ib->Unlock();
    KWT_HR(dev->CreateTexture(tex_size, tex_size, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_DEFAULT, &tex, nullptr));
    KWT_HR(dev->CreateTexture(tex_size, tex_size, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_SYSTEMMEM, &staging, nullptr));
    D3DLOCKED_RECT lr;
    KWT_HR(staging->LockRect(0, &lr, nullptr, 0));
    for (int y = 0; y < tex_size; y++) memcpy((char *)lr.pBits + y * lr.Pitch, texels + y * tex_size, tex_size * 4);
    staging->UnlockRect(0);
    KWT_HR(dev->UpdateTexture(staging, tex));

    static const D3DVERTEXELEMENT9 el[] = {{0, 0, D3DDECLTYPE_FLOAT3, 0, D3DDECLUSAGE_POSITION, 0},
                                           {0, 12, D3DDECLTYPE_FLOAT3, 0, D3DDECLUSAGE_NORMAL, 0},
                                           {0, 24, D3DDECLTYPE_D3DCOLOR, 0, D3DDECLUSAGE_COLOR, 0},
                                           {0, 28, D3DDECLTYPE_FLOAT2, 0, D3DDECLUSAGE_TEXCOORD, 0},
                                           D3DDECL_END()};
    IDirect3DVertexDeclaration9 *decl;
    KWT_HR(dev->CreateVertexDeclaration(el, &decl));
    IDirect3DVertexShader9 *vs = nullptr;
    IDirect3DPixelShader9 *ps = nullptr;
    if (!ff) {
        KWT_HR(dev->CreateVertexShader((const DWORD *)(sm3 ? cube9_vs3 : cube9_vs2), &vs));
        KWT_HR(dev->CreatePixelShader((const DWORD *)(sm3 ? cube9_ps3 : cube9_ps2), &ps));
    }

    return run([&](float angle, Image *shot) {
        KWT_HR(dev->Clear(0, nullptr, D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER | D3DCLEAR_STENCIL, clear_color, 1, 0));
        KWT_HR(dev->BeginScene());
        Constants c = constants(angle, opt.width, opt.height);
        // Direct3D 9's pixel centres are at integers: move by half a pixel.
        Mat4 half = {{{1, 0, 0, 0}, {0, 1, 0, 0}, {0, 0, 1, 0}, {-1.f / opt.width, 1.f / opt.height, 0, 1}}};
        dev->SetVertexDeclaration(decl);
        dev->SetStreamSource(0, vb, 0, sizeof(Vertex));
        dev->SetIndices(ib);
        dev->SetTexture(0, tex);
        dev->SetSamplerState(0, D3DSAMP_MINFILTER, D3DTEXF_LINEAR);
        dev->SetSamplerState(0, D3DSAMP_MAGFILTER, D3DTEXF_LINEAR);
        dev->SetSamplerState(0, D3DSAMP_ADDRESSU, D3DTADDRESS_CLAMP);
        dev->SetSamplerState(0, D3DSAMP_ADDRESSV, D3DTADDRESS_CLAMP);
        dev->SetRenderState(D3DRS_CULLMODE, D3DCULL_CCW);
        dev->SetRenderState(D3DRS_ZENABLE, TRUE);
        if (ff) {
            Mat4 v = view_matrix(), pr = mul(proj_matrix(opt.width, opt.height), half);
            dev->SetTransform(D3DTS_WORLD, (D3DMATRIX *)&c.world);
            dev->SetTransform(D3DTS_VIEW, (D3DMATRIX *)&v);
            dev->SetTransform(D3DTS_PROJECTION, (D3DMATRIX *)&pr);
            dev->SetRenderState(D3DRS_LIGHTING, TRUE);
            dev->SetRenderState(D3DRS_AMBIENT, 0xff4d4d4d);
            dev->SetRenderState(D3DRS_COLORVERTEX, TRUE);
            dev->SetRenderState(D3DRS_DIFFUSEMATERIALSOURCE, D3DMCS_COLOR1);
            dev->SetRenderState(D3DRS_AMBIENTMATERIALSOURCE, D3DMCS_COLOR1);
            D3DMATERIAL9 m = {};
            m.Diffuse = m.Ambient = {1, 1, 1, 1};
            dev->SetMaterial(&m);
            D3DLIGHT9 l = {};
            l.Type = D3DLIGHT_DIRECTIONAL;
            l.Diffuse = {.7f, .7f, .7f, 1};
            l.Direction = {-light.x, -light.y, -light.z};
            dev->SetLight(0, &l);
            dev->LightEnable(0, TRUE);
            dev->SetTextureStageState(0, D3DTSS_COLOROP, D3DTOP_MODULATE);
            dev->SetTextureStageState(0, D3DTSS_COLORARG1, D3DTA_TEXTURE);
            dev->SetTextureStageState(0, D3DTSS_COLORARG2, D3DTA_DIFFUSE);
        } else {
            c.mvp = mul(c.mvp, half);
            dev->SetVertexShader(vs);
            dev->SetPixelShader(ps);
            dev->SetVertexShaderConstantF(0, (const float *)&c, 9);
        }
        KWT_HR(dev->DrawIndexedPrimitive(D3DPT_TRIANGLELIST, 0, 0, 24, 0, 12));
        KWT_HR(dev->EndScene());
        if (shot) {
            IDirect3DSurface9 *bb, *sys;
            D3DSURFACE_DESC d;
            KWT_HR(dev->GetBackBuffer(0, 0, D3DBACKBUFFER_TYPE_MONO, &bb));
            bb->GetDesc(&d);
            KWT_HR(dev->CreateOffscreenPlainSurface(d.Width, d.Height, d.Format, D3DPOOL_SYSTEMMEM, &sys, nullptr));
            KWT_HR(dev->GetRenderTargetData(bb, sys));
            KWT_HR(sys->LockRect(&lr, nullptr, D3DLOCK_READONLY));
            read_rows(*shot, d.Width, d.Height, lr.pBits, lr.Pitch, false);
            sys->UnlockRect();
            sys->Release();
            bb->Release();
        }
        KWT_HR(dev->Present(nullptr, nullptr, nullptr, nullptr));
    });
}
