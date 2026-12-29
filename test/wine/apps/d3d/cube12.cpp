// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube on Direct3D 12: DXBC shader model 5 (default) or DXIL shader
// model 6 (--dxil).
#include "../common/kwt.h"
#include <d3d12.h>
#include <dxgi1_6.h>
#include "cube_vs5.h"
#include "cube_ps5.h"
#include "cube_vs6.h"
#include "cube_ps6.h"
using namespace kwt;

static ID3D12Device *dev;
static ID3D12CommandQueue *queue;
static ID3D12Fence *fence;
static HANDLE fence_event;
static UINT64 fence_value;

static void wait_for(UINT64 v) {
    if (fence->GetCompletedValue() >= v) return;
    KWT_HR(fence->SetEventOnCompletion(v, fence_event));
    if (WaitForSingleObject(fence_event, 120000) != WAIT_OBJECT_0) fail("the GPU did not finish in 120 s");
}
static UINT64 signal() {
    KWT_HR(queue->Signal(fence, ++fence_value));
    return fence_value;
}

static ID3D12Resource *buffer(D3D12_HEAP_TYPE type, UINT64 size, D3D12_RESOURCE_STATES state) {
    D3D12_HEAP_PROPERTIES hp = {type, D3D12_CPU_PAGE_PROPERTY_UNKNOWN, D3D12_MEMORY_POOL_UNKNOWN, 1, 1};
    D3D12_RESOURCE_DESC d = {};
    d.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    d.Width = size;
    d.Height = d.DepthOrArraySize = d.MipLevels = 1;
    d.SampleDesc.Count = 1;
    d.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    ID3D12Resource *r;
    KWT_HR(dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d, state, nullptr, __uuidof(ID3D12Resource), (void **)&r));
    return r;
}
static ID3D12Resource *texture(DXGI_FORMAT f, int w, int h, D3D12_RESOURCE_FLAGS flags, D3D12_RESOURCE_STATES state, const D3D12_CLEAR_VALUE *cv) {
    D3D12_HEAP_PROPERTIES hp = {D3D12_HEAP_TYPE_DEFAULT, D3D12_CPU_PAGE_PROPERTY_UNKNOWN, D3D12_MEMORY_POOL_UNKNOWN, 1, 1};
    D3D12_RESOURCE_DESC d = {};
    d.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    d.Width = w;
    d.Height = h;
    d.DepthOrArraySize = d.MipLevels = 1;
    d.Format = f;
    d.SampleDesc.Count = 1;
    d.Flags = flags;
    ID3D12Resource *r;
    KWT_HR(dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d, state, cv, __uuidof(ID3D12Resource), (void **)&r));
    return r;
}
static void barrier(ID3D12GraphicsCommandList *cl, ID3D12Resource *r, D3D12_RESOURCE_STATES from, D3D12_RESOURCE_STATES to) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition.pResource = r;
    b.Transition.Subresource = D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES;
    b.Transition.StateBefore = from;
    b.Transition.StateAfter = to;
    cl->ResourceBarrier(1, &b);
}
static ID3D12DescriptorHeap *heap(D3D12_DESCRIPTOR_HEAP_TYPE t, UINT n, bool visible) {
    D3D12_DESCRIPTOR_HEAP_DESC d = {t, n, visible ? D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE : D3D12_DESCRIPTOR_HEAP_FLAG_NONE, 0};
    ID3D12DescriptorHeap *h;
    KWT_HR(dev->CreateDescriptorHeap(&d, __uuidof(ID3D12DescriptorHeap), (void **)&h));
    return h;
}

int main(int argc, char **argv) {
    parse(argc, argv, "cube12", "  --dxil          shader model 6 (DXIL) instead of 5 (DXBC)\n"
                                "  --debug         the debug layer, if there is one\n");
    make_scene();
    HWND h = open_window("cube12 (Direct3D 12)");
    ID3D12Debug *dbg;
    if (opt.flag("--debug") && SUCCEEDED(D3D12GetDebugInterface(__uuidof(ID3D12Debug), (void **)&dbg))) dbg->EnableDebugLayer();
    IDXGIFactory4 *factory;
    KWT_HR(CreateDXGIFactory1(__uuidof(IDXGIFactory4), (void **)&factory));
    IDXGIAdapter1 *adapter;
    DXGI_ADAPTER_DESC1 desc;
    HRESULT hr = E_FAIL;
    for (UINT i = 0; !dev && factory->EnumAdapters1(i, &adapter) == S_OK; i++) {
        adapter->GetDesc1(&desc);
        hr = D3D12CreateDevice(adapter, D3D_FEATURE_LEVEL_11_0, __uuidof(ID3D12Device), (void **)&dev);
        say("adapter %u \"%ls\" %04x:%04x: %s", i, desc.Description, desc.VendorId, desc.DeviceId, SUCCEEDED(hr) ? "ok" : "no Direct3D 12 device");
    }
    if (!dev) fail("D3D12CreateDevice: 0x%08lx", (unsigned long)hr);
    D3D_FEATURE_LEVEL levels[] = {D3D_FEATURE_LEVEL_12_2, D3D_FEATURE_LEVEL_12_1, D3D_FEATURE_LEVEL_12_0, D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    D3D12_FEATURE_DATA_FEATURE_LEVELS fl = {5, levels, D3D_FEATURE_LEVEL_11_0};
    dev->CheckFeatureSupport(D3D12_FEATURE_FEATURE_LEVELS, &fl, sizeof fl);
    D3D12_FEATURE_DATA_SHADER_MODEL sm = {D3D_SHADER_MODEL_6_0};
    if (FAILED(dev->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &sm, sizeof sm))) sm.HighestShaderModel = D3D_SHADER_MODEL_5_1;
    say("feature level %d_%d, shader model %s", int(fl.MaxSupportedFeatureLevel) >> 12, int(fl.MaxSupportedFeatureLevel) >> 8 & 15,
        sm.HighestShaderModel >= D3D_SHADER_MODEL_6_0 ? "6.0 or later" : "5.1");

    D3D12_COMMAND_QUEUE_DESC qd = {};
    KWT_HR(dev->CreateCommandQueue(&qd, __uuidof(ID3D12CommandQueue), (void **)&queue));
    KWT_HR(dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, __uuidof(ID3D12Fence), (void **)&fence));
    fence_event = CreateEventA(nullptr, FALSE, FALSE, nullptr);

    const UINT N = 2;
    DXGI_SWAP_CHAIN_DESC1 sd = {};
    sd.Width = opt.width;
    sd.Height = opt.height;
    sd.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    sd.SampleDesc.Count = 1;
    sd.BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT;
    sd.BufferCount = N;
    sd.SwapEffect = DXGI_SWAP_EFFECT_FLIP_DISCARD;
    IDXGISwapChain1 *sc1;
    IDXGISwapChain3 *sc;
    KWT_HR(factory->CreateSwapChainForHwnd(queue, h, &sd, nullptr, nullptr, &sc1));
    KWT_HR(sc1->QueryInterface(__uuidof(IDXGISwapChain3), (void **)&sc));

    ID3D12DescriptorHeap *rtvs = heap(D3D12_DESCRIPTOR_HEAP_TYPE_RTV, N, false), *dsvs = heap(D3D12_DESCRIPTOR_HEAP_TYPE_DSV, 1, false);
    ID3D12DescriptorHeap *srvs = heap(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, 1, true);
    UINT rtv_size = dev->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_RTV);
    ID3D12Resource *bb[N];
    D3D12_CPU_DESCRIPTOR_HANDLE rtv[N];
    for (UINT i = 0; i < N; i++) {
        KWT_HR(sc->GetBuffer(i, __uuidof(ID3D12Resource), (void **)&bb[i]));
        rtv[i] = rtvs->GetCPUDescriptorHandleForHeapStart();
        rtv[i].ptr += i * rtv_size;
        dev->CreateRenderTargetView(bb[i], nullptr, rtv[i]);
    }
    D3D12_CLEAR_VALUE cv = {};
    cv.Format = DXGI_FORMAT_D32_FLOAT;
    cv.DepthStencil.Depth = 1;
    ID3D12Resource *depth = texture(DXGI_FORMAT_D32_FLOAT, opt.width, opt.height, D3D12_RESOURCE_FLAG_ALLOW_DEPTH_STENCIL, D3D12_RESOURCE_STATE_DEPTH_WRITE, &cv);
    D3D12_CPU_DESCRIPTOR_HANDLE dsv = dsvs->GetCPUDescriptorHandleForHeapStart();
    dev->CreateDepthStencilView(depth, nullptr, dsv);

    // Root signature: the constants in a root CBV, the texture in a table, a static sampler.
    D3D12_DESCRIPTOR_RANGE range = {D3D12_DESCRIPTOR_RANGE_TYPE_SRV, 1, 0, 0, 0};
    D3D12_ROOT_PARAMETER rp[2] = {};
    rp[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_CBV;
    rp[0].ShaderVisibility = D3D12_SHADER_VISIBILITY_VERTEX;
    rp[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    rp[1].DescriptorTable = {1, &range};
    rp[1].ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
    D3D12_STATIC_SAMPLER_DESC ss = {};
    ss.Filter = D3D12_FILTER_MIN_MAG_MIP_LINEAR;
    ss.AddressU = ss.AddressV = ss.AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss.ComparisonFunc = D3D12_COMPARISON_FUNC_NEVER;
    ss.MaxLOD = D3D12_FLOAT32_MAX;
    ss.ShaderVisibility = D3D12_SHADER_VISIBILITY_PIXEL;
    D3D12_ROOT_SIGNATURE_DESC rsd = {2, rp, 1, &ss, D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT};
    ID3DBlob *blob, *err;
    KWT_HR(D3D12SerializeRootSignature(&rsd, D3D_ROOT_SIGNATURE_VERSION_1, &blob, &err));
    ID3D12RootSignature *rs;
    KWT_HR(dev->CreateRootSignature(0, blob->GetBufferPointer(), blob->GetBufferSize(), __uuidof(ID3D12RootSignature), (void **)&rs));

    static const D3D12_INPUT_ELEMENT_DESC el[] = {
        {"POSITION", 0, DXGI_FORMAT_R32G32B32_FLOAT, 0, 0, D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA, 0},
        {"NORMAL", 0, DXGI_FORMAT_R32G32B32_FLOAT, 0, 12, D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA, 0},
        {"COLOR", 0, DXGI_FORMAT_R8G8B8A8_UNORM, 0, 24, D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA, 0},
        {"TEXCOORD", 0, DXGI_FORMAT_R32G32_FLOAT, 0, 28, D3D12_INPUT_CLASSIFICATION_PER_VERTEX_DATA, 0}};
    D3D12_GRAPHICS_PIPELINE_STATE_DESC pd = {};
    pd.pRootSignature = rs;
    if (opt.flag("--dxil")) {
        pd.VS = {cube_vs6, sizeof cube_vs6};
        pd.PS = {cube_ps6, sizeof cube_ps6};
    } else {
        pd.VS = {cube_vs5, sizeof cube_vs5};
        pd.PS = {cube_ps5, sizeof cube_ps5};
    }
    pd.BlendState.RenderTarget[0].RenderTargetWriteMask = D3D12_COLOR_WRITE_ENABLE_ALL;
    pd.SampleMask = ~0u;
    pd.RasterizerState.FillMode = D3D12_FILL_MODE_SOLID;
    pd.RasterizerState.CullMode = D3D12_CULL_MODE_BACK;
    pd.RasterizerState.DepthClipEnable = TRUE;
    pd.DepthStencilState.DepthEnable = TRUE;
    pd.DepthStencilState.DepthWriteMask = D3D12_DEPTH_WRITE_MASK_ALL;
    pd.DepthStencilState.DepthFunc = D3D12_COMPARISON_FUNC_LESS;
    pd.InputLayout = {el, 4};
    pd.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
    pd.NumRenderTargets = 1;
    pd.RTVFormats[0] = DXGI_FORMAT_R8G8B8A8_UNORM;
    pd.DSVFormat = DXGI_FORMAT_D32_FLOAT;
    pd.SampleDesc.Count = 1;
    ID3D12PipelineState *pso;
    KWT_HR(dev->CreateGraphicsPipelineState(&pd, __uuidof(ID3D12PipelineState), (void **)&pso));

    ID3D12CommandAllocator *ca[N];
    UINT64 busy[N] = {};
    for (UINT i = 0; i < N; i++) KWT_HR(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, __uuidof(ID3D12CommandAllocator), (void **)&ca[i]));
    ID3D12GraphicsCommandList *cl;
    KWT_HR(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, ca[0], nullptr, __uuidof(ID3D12GraphicsCommandList), (void **)&cl));

    // One upload buffer: vertices, indices, constants per frame, the texture.
    const UINT cb_at = 4096, tex_at = 8192;
    ID3D12Resource *up = buffer(D3D12_HEAP_TYPE_UPLOAD, tex_at + 256 * tex_size, D3D12_RESOURCE_STATE_GENERIC_READ);
    char *map;
    KWT_HR(up->Map(0, nullptr, (void **)&map));
    memcpy(map, vertices, sizeof vertices);
    for (int i = 0; i < 24; i++) ((Vertex *)map)[i].color = swap_rb(vertices[i].color);
    memcpy(map + 2048, indices, sizeof indices);
    for (int i = 0; i < tex_size * tex_size; i++) ((uint32_t *)(map + tex_at))[i] = swap_rb(texels[i]);
    ID3D12Resource *tex = texture(DXGI_FORMAT_R8G8B8A8_UNORM, tex_size, tex_size, D3D12_RESOURCE_FLAG_NONE, D3D12_RESOURCE_STATE_COPY_DEST, nullptr);
    D3D12_TEXTURE_COPY_LOCATION dst = {}, src = {};
    dst.pResource = tex;
    dst.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
    src.pResource = up;
    src.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
    src.PlacedFootprint = {tex_at, {DXGI_FORMAT_R8G8B8A8_UNORM, tex_size, tex_size, 1, tex_size * 4}};
    cl->CopyTextureRegion(&dst, 0, 0, 0, &src, nullptr);
    barrier(cl, tex, D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
    KWT_HR(cl->Close());
    ID3D12CommandList *lists[] = {cl};
    queue->ExecuteCommandLists(1, lists);
    wait_for(signal());
    dev->CreateShaderResourceView(tex, nullptr, srvs->GetCPUDescriptorHandleForHeapStart());

    int r = run([&](float angle, Image *shot) {
        UINT i = sc->GetCurrentBackBufferIndex();
        wait_for(busy[i]);
        Constants c = constants(angle, opt.width, opt.height);
        memcpy(map + cb_at + i * 256, &c, sizeof c);
        KWT_HR(ca[i]->Reset());
        KWT_HR(cl->Reset(ca[i], pso));
        barrier(cl, bb[i], D3D12_RESOURCE_STATE_PRESENT, D3D12_RESOURCE_STATE_RENDER_TARGET);
        cl->OMSetRenderTargets(1, &rtv[i], FALSE, &dsv);
        cl->ClearRenderTargetView(rtv[i], clear_rgba, 0, nullptr);
        cl->ClearDepthStencilView(dsv, D3D12_CLEAR_FLAG_DEPTH, 1, 0, 0, nullptr);
        D3D12_VIEWPORT vp = {0, 0, float(opt.width), float(opt.height), 0, 1};
        D3D12_RECT sr = {0, 0, opt.width, opt.height};
        cl->RSSetViewports(1, &vp);
        cl->RSSetScissorRects(1, &sr);
        cl->SetGraphicsRootSignature(rs);
        cl->SetDescriptorHeaps(1, &srvs);
        D3D12_GPU_VIRTUAL_ADDRESS va = up->GetGPUVirtualAddress();
        cl->SetGraphicsRootConstantBufferView(0, va + cb_at + i * 256);
        cl->SetGraphicsRootDescriptorTable(1, srvs->GetGPUDescriptorHandleForHeapStart());
        D3D12_VERTEX_BUFFER_VIEW vbv = {va, sizeof vertices, sizeof(Vertex)};
        D3D12_INDEX_BUFFER_VIEW ibv = {va + 2048, sizeof indices, DXGI_FORMAT_R16_UINT};
        cl->IASetVertexBuffers(0, 1, &vbv);
        cl->IASetIndexBuffer(&ibv);
        cl->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
        cl->DrawIndexedInstanced(36, 1, 0, 0, 0);
        ID3D12Resource *rb = nullptr;
        UINT pitch = (opt.width * 4 + 255) & ~255u;
        if (shot) {
            rb = buffer(D3D12_HEAP_TYPE_READBACK, UINT64(pitch) * opt.height, D3D12_RESOURCE_STATE_COPY_DEST);
            barrier(cl, bb[i], D3D12_RESOURCE_STATE_RENDER_TARGET, D3D12_RESOURCE_STATE_COPY_SOURCE);
            D3D12_TEXTURE_COPY_LOCATION to = {}, from = {};
            to.pResource = rb;
            to.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
            to.PlacedFootprint = {0, {DXGI_FORMAT_R8G8B8A8_UNORM, UINT(opt.width), UINT(opt.height), 1, pitch}};
            from.pResource = bb[i];
            from.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
            cl->CopyTextureRegion(&to, 0, 0, 0, &from, nullptr);
            barrier(cl, bb[i], D3D12_RESOURCE_STATE_COPY_SOURCE, D3D12_RESOURCE_STATE_PRESENT);
        } else {
            barrier(cl, bb[i], D3D12_RESOURCE_STATE_RENDER_TARGET, D3D12_RESOURCE_STATE_PRESENT);
        }
        KWT_HR(cl->Close());
        queue->ExecuteCommandLists(1, lists);
        KWT_HR(sc->Present(opt.vsync, 0));
        busy[i] = signal();
        if (shot) {
            wait_for(busy[i]);
            void *p;
            KWT_HR(rb->Map(0, nullptr, &p));
            read_rows(*shot, opt.width, opt.height, p, pitch, true);
            rb->Unmap(0, nullptr);
        }
    });
    wait_for(signal());
    return r;
}
