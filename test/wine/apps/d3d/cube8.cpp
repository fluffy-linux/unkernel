// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube on Direct3D 8: fixed function, lit on the CPU through a dynamic
// vertex buffer.
#include "../common/kwt.h"
#include <d3d8.h>
using namespace kwt;

int main(int argc, char **argv) {
    parse(argc, argv, "cube8");
    make_scene();
    HWND h = open_window("cube8 (Direct3D 8)");
    // By name: Windows has no 64-bit d3d8.dll to link with, Wine does.
    HMODULE dll = LoadLibraryA("d3d8.dll");
    auto create = dll ? (IDirect3D8 *(WINAPI *)(UINT))(void *)GetProcAddress(dll, "Direct3DCreate8") : nullptr;
    if (!create) fail("no d3d8.dll");
    IDirect3D8 *d3d = create(D3D_SDK_VERSION);
    if (!d3d) fail("Direct3DCreate8");
    D3DADAPTER_IDENTIFIER8 id;
    KWT_HR(d3d->GetAdapterIdentifier(0, D3DENUM_NO_WHQL_LEVEL, &id));
    say("adapter \"%s\" driver %s", id.Description, id.Driver);
    D3DPRESENT_PARAMETERS pp = {};
    pp.Windowed = TRUE;
    pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
    pp.BackBufferCount = 1;
    pp.BackBufferWidth = opt.width;
    pp.BackBufferHeight = opt.height;
    pp.BackBufferFormat = D3DFMT_X8R8G8B8;
    pp.EnableAutoDepthStencil = TRUE;
    pp.AutoDepthStencilFormat = D3DFMT_D16;
    pp.hDeviceWindow = h;
    IDirect3DDevice8 *dev;
    KWT_HR(d3d->CreateDevice(0, D3DDEVTYPE_HAL, h, D3DCREATE_SOFTWARE_VERTEXPROCESSING, &pp, &dev));

    struct V8 { Vec3 pos; uint32_t color; float u, v; };
    const DWORD fvf = D3DFVF_XYZ | D3DFVF_DIFFUSE | D3DFVF_TEX1;
    IDirect3DVertexBuffer8 *vb;
    IDirect3DIndexBuffer8 *ib;
    IDirect3DTexture8 *tex;
    BYTE *p;
    KWT_HR(dev->CreateVertexBuffer(24 * sizeof(V8), D3DUSAGE_DYNAMIC | D3DUSAGE_WRITEONLY, fvf, D3DPOOL_DEFAULT, &vb));
    KWT_HR(dev->CreateIndexBuffer(sizeof indices, D3DUSAGE_WRITEONLY, D3DFMT_INDEX16, D3DPOOL_MANAGED, &ib));
    KWT_HR(ib->Lock(0, 0, &p, 0));
    memcpy(p, indices, sizeof indices);
    ib->Unlock();
    KWT_HR(dev->CreateTexture(tex_size, tex_size, 1, 0, D3DFMT_A8R8G8B8, D3DPOOL_MANAGED, &tex));
    D3DLOCKED_RECT lr;
    KWT_HR(tex->LockRect(0, &lr, nullptr, 0));
    for (int y = 0; y < tex_size; y++) memcpy((char *)lr.pBits + y * lr.Pitch, texels + y * tex_size, tex_size * 4);
    tex->UnlockRect(0);

    return run([&](float angle, Image *shot) {
        Mat4 world = world_matrix(angle), view = view_matrix();
        Mat4 half = {{{1, 0, 0, 0}, {0, 1, 0, 0}, {0, 0, 1, 0}, {-1.f / opt.width, 1.f / opt.height, 0, 1}}};
        Mat4 proj = mul(proj_matrix(opt.width, opt.height), half);
        KWT_HR(vb->Lock(0, 0, &p, D3DLOCK_DISCARD));
        for (int i = 0; i < 24; i++) ((V8 *)p)[i] = {vertices[i].pos, lit_color(vertices[i], world), vertices[i].u, vertices[i].v};
        vb->Unlock();
        KWT_HR(dev->Clear(0, nullptr, D3DCLEAR_TARGET | D3DCLEAR_ZBUFFER, clear_color, 1, 0));
        KWT_HR(dev->BeginScene());
        dev->SetTransform(D3DTS_WORLD, (D3DMATRIX *)&world);
        dev->SetTransform(D3DTS_VIEW, (D3DMATRIX *)&view);
        dev->SetTransform(D3DTS_PROJECTION, (D3DMATRIX *)&proj);
        dev->SetRenderState(D3DRS_LIGHTING, FALSE);
        dev->SetTexture(0, tex);
        dev->SetTextureStageState(0, D3DTSS_MINFILTER, D3DTEXF_LINEAR);
        dev->SetTextureStageState(0, D3DTSS_MAGFILTER, D3DTEXF_LINEAR);
        dev->SetTextureStageState(0, D3DTSS_ADDRESSU, D3DTADDRESS_CLAMP);
        dev->SetTextureStageState(0, D3DTSS_ADDRESSV, D3DTADDRESS_CLAMP);
        dev->SetVertexShader(fvf);
        dev->SetStreamSource(0, vb, sizeof(V8));
        dev->SetIndices(ib, 0);
        KWT_HR(dev->DrawIndexedPrimitive(D3DPT_TRIANGLELIST, 0, 24, 0, 12));
        KWT_HR(dev->EndScene());
        if (shot) {
            IDirect3DSurface8 *bb, *sys;
            D3DSURFACE_DESC d;
            KWT_HR(dev->GetBackBuffer(0, D3DBACKBUFFER_TYPE_MONO, &bb));
            bb->GetDesc(&d);
            KWT_HR(dev->CreateImageSurface(d.Width, d.Height, d.Format, &sys));
            KWT_HR(dev->CopyRects(bb, nullptr, 0, sys, nullptr));
            KWT_HR(sys->LockRect(&lr, nullptr, D3DLOCK_READONLY));
            read_rows(*shot, d.Width, d.Height, lr.pBits, lr.Pitch, false);
            sys->UnlockRect();
            sys->Release();
            bb->Release();
        }
        KWT_HR(dev->Present(nullptr, nullptr, nullptr, nullptr));
    });
}
