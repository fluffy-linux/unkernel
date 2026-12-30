// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Swapchains: sizes, swap effects, sync intervals, ResizeBuffers and
// fullscreen on DXGI (Direct3D 11) and Direct3D 9. See probe.h for the output.
#include "probe.h"
#include <d3d11.h>
#include <d3d9.h>
#include <dxgi1_5.h>
using namespace probe;

static HWND window;
static ID3D11Device *dev;
static ID3D11DeviceContext *ctx;
static IDXGIFactory2 *factory;

static LRESULT CALLBACK proc(HWND h, UINT m, WPARAM w, LPARAM l) { return m == WM_CLOSE ? 0 : DefWindowProcA(h, m, w, l); }
static void pump() {
    MSG m;
    while (PeekMessageA(&m, nullptr, 0, 0, PM_REMOVE)) DispatchMessageA(&m);
}
static bool init() {
    WNDCLASSA wc = {};
    wc.lpfnWndProc = proc;
    wc.lpszClassName = "kwmodes";
    RegisterClassA(&wc);
    HRESULT hr = D3D11CreateDevice(nullptr, D3D_DRIVER_TYPE_HARDWARE, nullptr, 0, nullptr, 0, D3D11_SDK_VERSION, &dev, nullptr, &ctx);
    if (FAILED(hr)) return bad("D3D11CreateDevice: 0x%08lx", (unsigned long)hr), false;
    hr = CreateDXGIFactory1(__uuidof(IDXGIFactory2), (void **)&factory);
    if (FAILED(hr)) return bad("CreateDXGIFactory1: 0x%08lx", (unsigned long)hr), false;
    return true;
}
static void before() {
    if (window) DestroyWindow(window);
    window = CreateWindowA("kwmodes", "modes", WS_OVERLAPPEDWINDOW | WS_VISIBLE, 0, 0, 400, 320, nullptr, nullptr, nullptr, nullptr);
    pump();
}
static IDXGISwapChain1 *swapchain(DXGI_SWAP_EFFECT e, UINT n, DXGI_FORMAT f = DXGI_FORMAT_R8G8B8A8_UNORM, UINT flags = 0) {
    DXGI_SWAP_CHAIN_DESC1 d = {};
    d.Format = f;
    d.SampleDesc.Count = 1;
    d.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    d.BufferCount = n;
    d.SwapEffect = e;
    d.Flags = flags;
    IDXGISwapChain1 *s = nullptr;
    HRESULT hr = factory->CreateSwapChainForHwnd(dev, window, &d, nullptr, nullptr, &s);
    if (FAILED(hr)) bad("CreateSwapChainForHwnd effect %d format %d: 0x%08lx", e, f, (unsigned long)hr);
    return s;
}
static void present(IDXGISwapChain1 *s, int frames, UINT sync, UINT flags = 0) {
    for (int i = 0; i < frames && state != 1; i++) {
        ID3D11Texture2D *t;
        ID3D11RenderTargetView *v;
        HR(s->GetBuffer(0, __uuidof(ID3D11Texture2D), (void **)&t));
        HR(dev->CreateRenderTargetView(t, nullptr, &v));
        float c[4] = {i & 1 ? 1.f : 0.f, .5f, 0, 1};
        ctx->ClearRenderTargetView(v, c);
        v->Release();
        t->Release();
        HRESULT hr = s->Present(sync, flags);
        if (FAILED(hr)) return bad("Present frame %d: 0x%08lx", i, (unsigned long)hr);
        pump();
    }
}
static void chain(DXGI_SWAP_EFFECT e, UINT n) {
    IDXGISwapChain1 *s = swapchain(e, n);
    if (!s) return;
    DXGI_SWAP_CHAIN_DESC1 d;
    RECT r;
    s->GetDesc1(&d);
    GetClientRect(window, &r);
    if (LONG(d.Width) != r.right || LONG(d.Height) != r.bottom) bad("size %ux%u, client %ldx%ld", d.Width, d.Height, r.right, r.bottom);
    present(s, 5, 0);
    present(s, 5, 1);
    ctx->ClearState();
    ctx->Flush();
    s->Release();
}
TEST(dxgi_outputs) {
    IDXGIAdapter1 *a;
    IDXGIOutput *o;
    for (UINT i = 0; factory->EnumAdapters1(i, &a) == S_OK; i++) {
        DXGI_ADAPTER_DESC1 d;
        a->GetDesc1(&d);
        note("adapter %u \"%ls\"", i, d.Description);
        for (UINT j = 0; a->EnumOutputs(j, &o) == S_OK; j++) {
            DXGI_OUTPUT_DESC od;
            UINT n = 0;
            o->GetDesc(&od);
            o->GetDisplayModeList(DXGI_FORMAT_R8G8B8A8_UNORM, 0, &n, nullptr);
            note("output %u \"%ls\" %ldx%ld, %u modes", j, od.DeviceName, od.DesktopCoordinates.right - od.DesktopCoordinates.left, od.DesktopCoordinates.bottom - od.DesktopCoordinates.top, n);
            if (!n) bad("no display modes");
        }
    }
}
TEST(dxgi_discard) { chain(DXGI_SWAP_EFFECT_DISCARD, 1); }
TEST(dxgi_sequential) { chain(DXGI_SWAP_EFFECT_SEQUENTIAL, 2); }
TEST(dxgi_flip_sequential) { chain(DXGI_SWAP_EFFECT_FLIP_SEQUENTIAL, 3); }
TEST(dxgi_flip_discard) { chain(DXGI_SWAP_EFFECT_FLIP_DISCARD, 2); }
TEST(dxgi_formats) {
    for (DXGI_FORMAT f : {DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_R10G10B10A2_UNORM, DXGI_FORMAT_R16G16B16A16_FLOAT}) {
        IDXGISwapChain1 *s = swapchain(DXGI_SWAP_EFFECT_FLIP_DISCARD, 2, f);
        if (!s) return;
        present(s, 2, 0);
        ctx->ClearState();
        ctx->Flush();
        s->Release();
        before();
    }
}
TEST(dxgi_tearing) {
    IDXGIFactory5 *f;
    BOOL ok = FALSE;
    if (FAILED(factory->QueryInterface(__uuidof(IDXGIFactory5), (void **)&f)) || FAILED(f->CheckFeatureSupport(DXGI_FEATURE_PRESENT_ALLOW_TEARING, &ok, sizeof ok)) || !ok) return skip("no ALLOW_TEARING");
    IDXGISwapChain1 *s = swapchain(DXGI_SWAP_EFFECT_FLIP_DISCARD, 2, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_SWAP_CHAIN_FLAG_ALLOW_TEARING);
    if (s) present(s, 3, 0, DXGI_PRESENT_ALLOW_TEARING);
}
TEST(dxgi_resize) {
    IDXGISwapChain1 *s = swapchain(DXGI_SWAP_EFFECT_FLIP_DISCARD, 2);
    if (!s) return;
    for (int w : {500, 300, 640}) {
        SetWindowPos(window, nullptr, 0, 0, w, w * 3 / 4, SWP_NOMOVE | SWP_NOZORDER);
        pump();
        ctx->ClearState();
        HR(s->ResizeBuffers(0, 0, 0, DXGI_FORMAT_UNKNOWN, 0));
        DXGI_SWAP_CHAIN_DESC1 d;
        RECT r;
        s->GetDesc1(&d);
        GetClientRect(window, &r);
        if (LONG(d.Width) != r.right) bad("width %u after a resize to %ld", d.Width, r.right);
        present(s, 3, 0);
    }
}
TEST(dxgi_fullscreen) {
    IDXGISwapChain1 *s = swapchain(DXGI_SWAP_EFFECT_FLIP_DISCARD, 2, DXGI_FORMAT_R8G8B8A8_UNORM, DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH);
    if (!s) return;
    HR(s->SetFullscreenState(TRUE, nullptr));
    pump();
    ctx->ClearState();
    HR(s->ResizeBuffers(0, 0, 0, DXGI_FORMAT_UNKNOWN, DXGI_SWAP_CHAIN_FLAG_ALLOW_MODE_SWITCH));
    BOOL on = FALSE;
    s->GetFullscreenState(&on, nullptr);
    RECT r;
    GetClientRect(window, &r);
    if (!on || r.right != GetSystemMetrics(SM_CXSCREEN)) bad("state %d, client %ldx%ld", on, r.right, r.bottom);
    present(s, 3, 1);
    HR(s->SetFullscreenState(FALSE, nullptr));
    pump();
}
TEST(d3d9_windowed_fullscreen_reset) {
    IDirect3D9 *d = Direct3DCreate9(D3D_SDK_VERSION);
    D3DDISPLAYMODE m;
    if (!d) return bad("Direct3DCreate9");
    HR(d->GetAdapterDisplayMode(0, &m));
    note("d3d9 display mode %ux%u@%u format %d, %u modes", m.Width, m.Height, m.RefreshRate, m.Format, d->GetAdapterModeCount(0, D3DFMT_X8R8G8B8));
    D3DPRESENT_PARAMETERS pp = {};
    pp.Windowed = TRUE;
    pp.SwapEffect = D3DSWAPEFFECT_DISCARD;
    pp.hDeviceWindow = window;
    IDirect3DDevice9 *v;
    HR(d->CreateDevice(0, D3DDEVTYPE_HAL, window, D3DCREATE_HARDWARE_VERTEXPROCESSING, &pp, &v));
    v->Clear(0, nullptr, D3DCLEAR_TARGET, 0xff00ff00, 1, 0);
    HR(v->Present(nullptr, nullptr, nullptr, nullptr));
    pp.Windowed = FALSE;
    pp.BackBufferWidth = m.Width;
    pp.BackBufferHeight = m.Height;
    pp.BackBufferFormat = D3DFMT_X8R8G8B8;
    HR(v->Reset(&pp));
    pump();
    v->Clear(0, nullptr, D3DCLEAR_TARGET, 0xffff0000, 1, 0);
    HR(v->Present(nullptr, nullptr, nullptr, nullptr));
    pp.Windowed = TRUE;
    pp.BackBufferWidth = pp.BackBufferHeight = 0;
    HR(v->Reset(&pp));
    pump();
    HR(v->Present(nullptr, nullptr, nullptr, nullptr));
    v->Release();
}
TEST(display_mode_change) {
    DEVMODEA m = {};
    m.dmSize = sizeof m;
    int w = GetSystemMetrics(SM_CXSCREEN), smaller = 0;
    for (DWORD i = 0; EnumDisplaySettingsA(nullptr, i, &m); i++)
        if (int(m.dmPelsWidth) < w && m.dmPelsWidth >= 640) {
            smaller = m.dmPelsWidth;
            break;
        }
    if (!smaller) return skip("no smaller display mode");
    m.dmFields = DM_PELSWIDTH | DM_PELSHEIGHT;
    LONG r = ChangeDisplaySettingsA(&m, CDS_FULLSCREEN);
    if (r) return bad("ChangeDisplaySettings to %d: %ld", smaller, r);
    pump();
    if (GetSystemMetrics(SM_CXSCREEN) != smaller) bad("the screen is %d wide, not %d", GetSystemMetrics(SM_CXSCREEN), smaller);
    ChangeDisplaySettingsA(nullptr, 0);
    pump();
}

int main(int argc, char **argv) { return run(argc, argv, "modes", init, before); }
