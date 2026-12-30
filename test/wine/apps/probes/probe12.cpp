// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Direct3D 12 feature by feature: DXBC and DXIL shaders, bindings, indirect
// commands, queues, heaps and queries, read back. The caps come first; see
// probe.h for the output.
#include "probe.h"
#include "blocks.h"
#include <d3d12.h>
#include <dxgi1_6.h>
#include "p11.h"
#include "p12.h"
using namespace probe;

static ID3D12Device *dev;
static ID3D12Device2 *dev2;
static D3D_FEATURE_LEVEL level = D3D_FEATURE_LEVEL_11_0;
static D3D_SHADER_MODEL model = D3D_SHADER_MODEL_5_1;
static D3D12_FEATURE_DATA_D3D12_OPTIONS opts;
static D3D12_FEATURE_DATA_D3D12_OPTIONS1 opts1;
static D3D12_FEATURE_DATA_D3D12_OPTIONS4 opts4;
static ID3D12CommandQueue *queue;
static ID3D12CommandAllocator *ca;
static ID3D12GraphicsCommandList *cl;
static ID3D12Fence *fence;
static UINT64 fv;
static const int N = 32;
static DXGI_ADAPTER_DESC1 adesc;

#define IID(p) __uuidof(**(p)), (void **)(p)
#define BC(n) D3D12_SHADER_BYTECODE{n, sizeof n}

static bool init() {
    IDXGIFactory4 *f;
    HRESULT hr = CreateDXGIFactory1(IID(&f));
    if (FAILED(hr)) return bad("CreateDXGIFactory1: 0x%08lx", (unsigned long)hr), false;
    IDXGIAdapter1 *a;
    for (UINT i = 0; !dev && f->EnumAdapters1(i, &a) == S_OK; i++) {
        a->GetDesc1(&adesc);
        hr = D3D12CreateDevice(a, D3D_FEATURE_LEVEL_11_0, IID(&dev));
    }
    if (!dev) return bad("D3D12CreateDevice: 0x%08lx", (unsigned long)hr), false;
    dev->QueryInterface(IID(&dev2));
    D3D_FEATURE_LEVEL l[] = {D3D_FEATURE_LEVEL_12_2, D3D_FEATURE_LEVEL_12_1, D3D_FEATURE_LEVEL_12_0, D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0};
    D3D12_FEATURE_DATA_FEATURE_LEVELS fl = {5, l, D3D_FEATURE_LEVEL_11_0};
    if (SUCCEEDED(dev->CheckFeatureSupport(D3D12_FEATURE_FEATURE_LEVELS, &fl, sizeof fl))) level = fl.MaxSupportedFeatureLevel;
    for (int m = 0x69; m >= 0x60; m--) {
        D3D12_FEATURE_DATA_SHADER_MODEL sm = {D3D_SHADER_MODEL(m)};
        if (SUCCEEDED(dev->CheckFeatureSupport(D3D12_FEATURE_SHADER_MODEL, &sm, sizeof sm))) {
            model = sm.HighestShaderModel;
            break;
        }
    }
    dev->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS, &opts, sizeof opts);
    dev->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS1, &opts1, sizeof opts1);
    dev->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS4, &opts4, sizeof opts4);
    D3D12_COMMAND_QUEUE_DESC qd = {};
    if (FAILED(hr = dev->CreateCommandQueue(&qd, IID(&queue)))) return bad("CreateCommandQueue: 0x%08lx", (unsigned long)hr), false;
    dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID(&fence));
    return true;
}
static void before() {
    if (cl) cl->Release();
    if (ca) ca->Release();
    cl = nullptr;
    ca = nullptr;
    if (FAILED(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_DIRECT, IID(&ca))) ||
        FAILED(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_DIRECT, ca, nullptr, IID(&cl))))
        bad("no command list");
}
static bool wait(ID3D12CommandQueue *q) {
    q->Signal(fence, ++fv);
    HANDLE e = CreateEventA(nullptr, FALSE, FALSE, nullptr);
    fence->SetEventOnCompletion(fv, e);
    bool ok = WaitForSingleObject(e, 120000) == WAIT_OBJECT_0;
    CloseHandle(e);
    if (!ok) bad("the GPU did not finish in 120 s");
    HRESULT r = dev->GetDeviceRemovedReason();
    if (FAILED(r)) bad("device removed: 0x%08lx", (unsigned long)r);
    return ok && SUCCEEDED(r);
}
static bool submit() {
    HRESULT hr = cl->Close();
    if (FAILED(hr)) return bad("Close: 0x%08lx", (unsigned long)hr), false;
    ID3D12CommandList *l[] = {cl};
    queue->ExecuteCommandLists(1, l);
    if (!wait(queue)) return false;
    ca->Reset();
    cl->Reset(ca, nullptr);
    return true;
}
static D3D12_RESOURCE_DESC buffer_desc(UINT64 size, bool uav) {
    D3D12_RESOURCE_DESC d = {};
    d.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER;
    d.Width = size;
    d.Height = d.DepthOrArraySize = d.MipLevels = 1;
    d.SampleDesc.Count = 1;
    d.Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR;
    if (uav) d.Flags = D3D12_RESOURCE_FLAG_ALLOW_UNORDERED_ACCESS;
    return d;
}
static ID3D12Resource *buffer(D3D12_HEAP_TYPE type, UINT64 size, const void *data = nullptr) {
    D3D12_HEAP_PROPERTIES hp = {type, D3D12_CPU_PAGE_PROPERTY_UNKNOWN, D3D12_MEMORY_POOL_UNKNOWN, 1, 1};
    D3D12_RESOURCE_DESC d = buffer_desc(size, type == D3D12_HEAP_TYPE_DEFAULT);
    D3D12_RESOURCE_STATES st = type == D3D12_HEAP_TYPE_UPLOAD ? D3D12_RESOURCE_STATE_GENERIC_READ : type == D3D12_HEAP_TYPE_READBACK ? D3D12_RESOURCE_STATE_COPY_DEST : D3D12_RESOURCE_STATE_UNORDERED_ACCESS;
    ID3D12Resource *r = nullptr;
    HRESULT hr = dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d, st, nullptr, IID(&r));
    if (FAILED(hr)) return bad("CreateCommittedResource buffer: 0x%08lx", (unsigned long)hr), nullptr;
    void *p;
    if (data && SUCCEEDED(r->Map(0, nullptr, &p))) {
        memcpy(p, data, size);
        r->Unmap(0, nullptr);
    }
    return r;
}
static D3D12_RESOURCE_DESC texture_desc(DXGI_FORMAT f, int w, int h, D3D12_RESOURCE_FLAGS flags, int samples = 1) {
    D3D12_RESOURCE_DESC d = {};
    d.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D;
    d.Width = w;
    d.Height = h;
    d.DepthOrArraySize = d.MipLevels = 1;
    d.Format = f;
    d.SampleDesc.Count = samples;
    d.Flags = flags;
    return d;
}
static ID3D12Resource *texture(DXGI_FORMAT f, int w, int h, D3D12_RESOURCE_FLAGS flags, D3D12_RESOURCE_STATES st, int samples = 1) {
    D3D12_HEAP_PROPERTIES hp = {D3D12_HEAP_TYPE_DEFAULT, D3D12_CPU_PAGE_PROPERTY_UNKNOWN, D3D12_MEMORY_POOL_UNKNOWN, 1, 1};
    D3D12_RESOURCE_DESC d = texture_desc(f, w, h, flags, samples);
    ID3D12Resource *r = nullptr;
    HRESULT hr = dev->CreateCommittedResource(&hp, D3D12_HEAP_FLAG_NONE, &d, st, nullptr, IID(&r));
    if (FAILED(hr)) bad("CreateCommittedResource texture format %d, %d samples: 0x%08lx", f, samples, (unsigned long)hr);
    return r;
}
static void barrier(ID3D12Resource *r, D3D12_RESOURCE_STATES from, D3D12_RESOURCE_STATES to, ID3D12GraphicsCommandList *l = nullptr) {
    D3D12_RESOURCE_BARRIER b = {};
    b.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION;
    b.Transition = {r, D3D12_RESOURCE_BARRIER_ALL_SUBRESOURCES, from, to};
    (l ? l : cl)->ResourceBarrier(1, &b);
}
static ID3D12DescriptorHeap *heap(D3D12_DESCRIPTOR_HEAP_TYPE t, UINT n, bool visible = false) {
    D3D12_DESCRIPTOR_HEAP_DESC d = {t, n, visible ? D3D12_DESCRIPTOR_HEAP_FLAG_SHADER_VISIBLE : D3D12_DESCRIPTOR_HEAP_FLAG_NONE, 0};
    ID3D12DescriptorHeap *h = nullptr;
    HRESULT hr = dev->CreateDescriptorHeap(&d, IID(&h));
    if (FAILED(hr)) bad("CreateDescriptorHeap: 0x%08lx", (unsigned long)hr);
    return h;
}
// Root parameters: 0 the constants b0, 1 a UAV u0; then `extra`.
static ID3D12RootSignature *root(const D3D12_ROOT_PARAMETER *extra = nullptr, bool srv_table = false) {
    D3D12_ROOT_PARAMETER p[3] = {};
    p[0].ParameterType = D3D12_ROOT_PARAMETER_TYPE_32BIT_CONSTANTS;
    p[0].Constants = {0, 0, 8};
    p[1].ParameterType = D3D12_ROOT_PARAMETER_TYPE_UAV;
    UINT n = 2;
    D3D12_DESCRIPTOR_RANGE range = {D3D12_DESCRIPTOR_RANGE_TYPE_SRV, 1, 0, 0, 0};
    if (srv_table) {
        p[2].ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
        p[2].DescriptorTable = {1, &range};
        n = 3;
    }
    if (extra) p[n++] = *extra;
    D3D12_STATIC_SAMPLER_DESC ss = {};
    ss.AddressU = ss.AddressV = ss.AddressW = D3D12_TEXTURE_ADDRESS_MODE_CLAMP;
    ss.ComparisonFunc = D3D12_COMPARISON_FUNC_NEVER;
    ss.MaxLOD = D3D12_FLOAT32_MAX;
    D3D12_ROOT_SIGNATURE_DESC d = {n, p, 1, &ss, D3D12_ROOT_SIGNATURE_FLAG_ALLOW_INPUT_ASSEMBLER_INPUT_LAYOUT};
    ID3DBlob *b = nullptr, *e = nullptr;
    ID3D12RootSignature *rs = nullptr;
    HRESULT hr = D3D12SerializeRootSignature(&d, D3D_ROOT_SIGNATURE_VERSION_1, &b, &e);
    if (SUCCEEDED(hr)) hr = dev->CreateRootSignature(0, b->GetBufferPointer(), b->GetBufferSize(), IID(&rs));
    if (FAILED(hr)) bad("root signature: 0x%08lx", (unsigned long)hr);
    return rs;
}
static ID3D12PipelineState *compute_pso(ID3D12RootSignature *rs, D3D12_SHADER_BYTECODE cs) {
    D3D12_COMPUTE_PIPELINE_STATE_DESC d = {};
    d.pRootSignature = rs;
    d.CS = cs;
    ID3D12PipelineState *p = nullptr;
    HRESULT hr = rs ? dev->CreateComputePipelineState(&d, IID(&p)) : E_FAIL;
    if (FAILED(hr)) bad("CreateComputePipelineState: 0x%08lx", (unsigned long)hr);
    return p;
}
static bool read_buffer(ID3D12Resource *b, void *out, UINT size) {
    ID3D12Resource *rb = buffer(D3D12_HEAP_TYPE_READBACK, size);
    if (!rb) return false;
    barrier(b, D3D12_RESOURCE_STATE_UNORDERED_ACCESS, D3D12_RESOURCE_STATE_COPY_SOURCE);
    cl->CopyBufferRegion(rb, 0, b, 0, size);
    if (!submit()) return false;
    void *p;
    if (FAILED(rb->Map(0, nullptr, &p))) return bad("Map"), false;
    memcpy(out, p, size);
    rb->Release();
    return true;
}
static bool compute(D3D12_SHADER_BYTECODE cs, int groups, uint32_t *out, int n) {
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = compute_pso(rs, cs);
    ID3D12Resource *b = buffer(D3D12_HEAP_TYPE_DEFAULT, 256);
    if (!p || !b) return false;
    cl->SetComputeRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetComputeRootUnorderedAccessView(1, b->GetGPUVirtualAddress());
    cl->Dispatch(groups, 1, 1);
    return read_buffer(b, out, n * 4);
}

struct Target {
    ID3D12Resource *t = nullptr;
    D3D12_CPU_DESCRIPTOR_HANDLE rtv = {};
    int samples;
    explicit Target(int s = 1) : samples(s) {
        t = texture(DXGI_FORMAT_R8G8B8A8_UNORM, N, N, D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET, D3D12_RESOURCE_STATE_RENDER_TARGET, s);
        ID3D12DescriptorHeap *h = heap(D3D12_DESCRIPTOR_HEAP_TYPE_RTV, 1);
        if (!t || !h) return;
        rtv = h->GetCPUDescriptorHandleForHeapStart();
        dev->CreateRenderTargetView(t, nullptr, rtv);
        static const float black[4] = {};
        cl->ClearRenderTargetView(rtv, black, 0, nullptr);
        bind(cl);
    }
    void bind(ID3D12GraphicsCommandList *l) {
        D3D12_VIEWPORT vp = {0, 0, N, N, 0, 1};
        D3D12_RECT sr = {0, 0, N, N};
        l->RSSetViewports(1, &vp);
        l->RSSetScissorRects(1, &sr);
        l->OMSetRenderTargets(1, &rtv, FALSE, nullptr);
        l->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    }
    void expect(int x, int y, uint32_t want, const char *what = "", int tol = 3) {
        ID3D12Resource *rb = buffer(D3D12_HEAP_TYPE_READBACK, 256 * N);
        if (!rb || state == 1) return;
        D3D12_TEXTURE_COPY_LOCATION to = {}, from = {};
        to.pResource = rb;
        to.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
        to.PlacedFootprint = {0, {DXGI_FORMAT_R8G8B8A8_UNORM, N, N, 1, 256}};
        from.pResource = t;
        from.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
        barrier(t, D3D12_RESOURCE_STATE_RENDER_TARGET, D3D12_RESOURCE_STATE_COPY_SOURCE);
        cl->CopyTextureRegion(&to, 0, 0, 0, &from, nullptr);
        barrier(t, D3D12_RESOURCE_STATE_COPY_SOURCE, D3D12_RESOURCE_STATE_RENDER_TARGET);
        uint32_t *p;
        if (!submit() || FAILED(rb->Map(0, nullptr, (void **)&p))) return;
        uint32_t got = p[y * 64 + x];
        if (!near_color(got, want, tol)) bad("%s pixel %d,%d is %08x, not %08x (ABGR)", what, x, y, got, want);
        rb->Release();
    }
};
static D3D12_GRAPHICS_PIPELINE_STATE_DESC graphics(ID3D12RootSignature *rs, D3D12_SHADER_BYTECODE vs, D3D12_SHADER_BYTECODE ps, int samples = 1) {
    D3D12_GRAPHICS_PIPELINE_STATE_DESC d = {};
    d.pRootSignature = rs;
    d.VS = vs;
    d.PS = ps;
    d.BlendState.RenderTarget[0].RenderTargetWriteMask = 15;
    d.SampleMask = ~0u;
    d.RasterizerState.FillMode = D3D12_FILL_MODE_SOLID;
    d.RasterizerState.CullMode = D3D12_CULL_MODE_NONE;
    d.RasterizerState.DepthClipEnable = TRUE;
    d.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_TRIANGLE;
    d.NumRenderTargets = 1;
    d.RTVFormats[0] = DXGI_FORMAT_R8G8B8A8_UNORM;
    d.SampleDesc.Count = samples;
    return d;
}
static ID3D12PipelineState *pso(const D3D12_GRAPHICS_PIPELINE_STATE_DESC &d) {
    ID3D12PipelineState *p = nullptr;
    HRESULT hr = d.pRootSignature ? dev->CreateGraphicsPipelineState(&d, IID(&p)) : E_FAIL;
    if (FAILED(hr)) bad("CreateGraphicsPipelineState: 0x%08lx", (unsigned long)hr);
    return p;
}
static const float green_k[8] = {0, 1, 0, 1, 0, 0, 0, 0}, red_k[8] = {1, 0, 0, 1, 0, 0, 0, 0};
static const uint32_t green = 0xff00ff00, red = 0xff0000ff, blue = 0xffff0000;
#define NEED_SM6 if (model < D3D_SHADER_MODEL_6_0) return skip("no shader model 6")

TEST(caps) {
    note("caps adapter \"%ls\" %04x:%04x, dedicated %u MiB", adesc.Description, adesc.VendorId, adesc.DeviceId, unsigned(adesc.DedicatedVideoMemory >> 20));
    note("caps feature level %d_%d, shader model %d.%d", int(level) >> 12, int(level) >> 8 & 15, int(model) >> 4, int(model) & 15);
    note("caps resource binding tier %d, heap tier %d, tiled resources tier %d, conservative rasterization tier %d, ROVs %d", opts.ResourceBindingTier, opts.ResourceHeapTier, opts.TiledResourcesTier, opts.ConservativeRasterizationTier, opts.ROVsSupported);
    note("caps doubles %d, logic op %d, typed UAV load extra formats %d, min precision 0x%x", opts.DoublePrecisionFloatShaderOps, opts.OutputMergerLogicOp, opts.TypedUAVLoadAdditionalFormats, opts.MinPrecisionSupport);
    note("caps wave ops %d (lanes %u to %u), int64 %d, native 16-bit %d", opts1.WaveOps, opts1.WaveLaneCountMin, opts1.WaveLaneCountMax, opts1.Int64ShaderOps, opts4.Native16BitShaderOpsSupported);
    D3D12_FEATURE_DATA_D3D12_OPTIONS5 o5 = {};
    dev->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS5, &o5, sizeof o5);
    D3D12_FEATURE_DATA_D3D12_OPTIONS6 o6 = {};
    dev->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS6, &o6, sizeof o6);
    D3D12_FEATURE_DATA_D3D12_OPTIONS7 o7 = {};
    dev->CheckFeatureSupport(D3D12_FEATURE_D3D12_OPTIONS7, &o7, sizeof o7);
    note("caps ray tracing tier %d, variable rate shading tier %d, mesh shader tier %d", o5.RaytracingTier, o6.VariableShadingRateTier, o7.MeshShaderTier);
    D3D12_FEATURE_DATA_ROOT_SIGNATURE rs = {D3D_ROOT_SIGNATURE_VERSION_1_1};
    HRESULT hr = dev->CheckFeatureSupport(D3D12_FEATURE_ROOT_SIGNATURE, &rs, sizeof rs);
    D3D12_FEATURE_DATA_ARCHITECTURE ar = {};
    dev->CheckFeatureSupport(D3D12_FEATURE_ARCHITECTURE, &ar, sizeof ar);
    note("caps root signature 1.%d, UMA %d, cache-coherent UMA %d", SUCCEEDED(hr) ? rs.HighestVersion - 1 : 0, ar.UMA, ar.CacheCoherentUMA);
}
TEST(compute_dxbc) {
    uint32_t g[16];
    if (compute(BC(p11_cs_square), 2, g, 16) && (g[0] != 1 || g[15] != 226)) bad("[0] = %u, [15] = %u", g[0], g[15]);
}
TEST(compute_dxil) {
    NEED_SM6;
    uint32_t g[16];
    if (compute(BC(p12_cs_square6), 2, g, 16) && (g[0] != 1 || g[15] != 226)) bad("[0] = %u, [15] = %u", g[0], g[15]);
}
TEST(compute_groupshared_dxil) {
    NEED_SM6;
    uint32_t g[4];
    if (compute(BC(p12_cs_shared6), 4, g, 4) && (g[0] != 120 || g[3] != 888)) bad("%u %u", g[0], g[3]);
}
TEST(compute_wave_ops) {
    NEED_SM6;
    if (!opts1.WaveOps) return skip("WaveOps is 0");
    uint32_t g[16];
    if (!compute(BC(p12_cs_wave6), 1, g, 16)) return;
    for (int i = 0; i < 16; i++)
        if (g[i] < 4 || g[i] > 128) return bad("[%d] = %u lanes", i, g[i]);
    note("caps %u lanes in a wave", g[0]);
}
TEST(compute_native16) {
    if (model < D3D_SHADER_MODEL_6_2 || !opts4.Native16BitShaderOpsSupported) return skip("no native 16-bit operations");
    uint32_t g[4];
    if (compute(BC(p12_cs_half6), 1, g, 4) && (g[0] != 0x3c00ffff || g[3] != 0x41000002)) bad("%08x %08x", g[0], g[3]);
}
TEST(compute_int64) {
    NEED_SM6;
    if (!opts1.Int64ShaderOps) return skip("Int64ShaderOps is 0");
    uint32_t g[4];
    if (!compute(BC(p12_cs_int646), 1, g, 4)) return;
    for (uint32_t i = 0; i < 4; i++) {
        uint64_t v = (i + 1) * 0x123456789ull;
        if (g[i] != (uint32_t(v >> 32) ^ uint32_t(v))) return bad("[%u] = %08x", i, g[i]);
    }
}
TEST(bindless_array) {
    NEED_SM6;
    if (opts.ResourceBindingTier < D3D12_RESOURCE_BINDING_TIER_2) return skip("resource binding tier 1");
    D3D12_DESCRIPTOR_RANGE range = {D3D12_DESCRIPTOR_RANGE_TYPE_SRV, UINT(-1), 0, 1, 0};
    D3D12_ROOT_PARAMETER x = {};
    x.ParameterType = D3D12_ROOT_PARAMETER_TYPE_DESCRIPTOR_TABLE;
    x.DescriptorTable = {1, &range};
    ID3D12RootSignature *rs = root(&x);
    ID3D12PipelineState *p = compute_pso(rs, BC(p12_cs_bindless6));
    ID3D12DescriptorHeap *h = heap(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, 1000, true);
    ID3D12Resource *b = buffer(D3D12_HEAP_TYPE_DEFAULT, 256);
    if (!p || !h || !b) return;
    UINT step = dev->GetDescriptorHandleIncrementSize(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV);
    for (uint32_t i = 0; i < 4; i++) {
        uint32_t v = 10 * (i + 1);
        D3D12_SHADER_RESOURCE_VIEW_DESC d = {};
        d.ViewDimension = D3D12_SRV_DIMENSION_BUFFER;
        d.Shader4ComponentMapping = D3D12_DEFAULT_SHADER_4_COMPONENT_MAPPING;
        d.Buffer = {0, 1, 4, D3D12_BUFFER_SRV_FLAG_NONE};
        D3D12_CPU_DESCRIPTOR_HANDLE c = h->GetCPUDescriptorHandleForHeapStart();
        c.ptr += i * step;
        dev->CreateShaderResourceView(buffer(D3D12_HEAP_TYPE_UPLOAD, 4, &v), &d, c);
    }
    cl->SetDescriptorHeaps(1, &h);
    cl->SetComputeRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetComputeRoot32BitConstant(0, 5, 0);
    cl->SetComputeRootUnorderedAccessView(1, b->GetGPUVirtualAddress());
    cl->SetComputeRootDescriptorTable(2, h->GetGPUDescriptorHandleForHeapStart());
    cl->Dispatch(1, 1, 1);
    uint32_t g[4];
    if (read_buffer(b, g, 16) && (g[0] != 15 || g[1] != 25 || g[2] != 35 || g[3] != 45)) bad("%u %u %u %u", g[0], g[1], g[2], g[3]);
}
static void draw_const(D3D12_SHADER_BYTECODE vs, D3D12_SHADER_BYTECODE ps) {
    Target t;
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = pso(graphics(rs, vs, ps));
    if (!p) return;
    cl->SetGraphicsRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetGraphicsRoot32BitConstants(0, 8, green_k, 0);
    cl->DrawInstanced(3, 1, 0, 0);
    t.expect(9, 9, green);
}
TEST(draw_dxbc) { draw_const(BC(p11_vs_full), BC(p11_ps_const)); }
TEST(draw_dxil) {
    NEED_SM6;
    draw_const(BC(p12_vs_full6), BC(p12_ps_const6));
}
TEST(texture_table_bc) {
    BlockTest bt[8];
    int n = make_blocks(bt);
    ID3D12RootSignature *rs = root(nullptr, true);
    ID3D12PipelineState *p = pso(graphics(rs, BC(p11_vs_full), BC(p11_ps_tex)));
    if (!p) return;
    for (int i = 0; i < n; i++) {
        uint8_t four[1024] = {};
        for (int k = 0; k < 4; k++) memcpy(four + (k >> 1) * 256 + (k & 1) * bt[i].size, bt[i].block, bt[i].size);
        ID3D12Resource *up = buffer(D3D12_HEAP_TYPE_UPLOAD, sizeof four, four);
        ID3D12Resource *t = texture(DXGI_FORMAT(bt[i].dxgi), 8, 8, D3D12_RESOURCE_FLAG_NONE, D3D12_RESOURCE_STATE_COPY_DEST);
        ID3D12DescriptorHeap *h = heap(D3D12_DESCRIPTOR_HEAP_TYPE_CBV_SRV_UAV, 1, true);
        if (!up || !t || !h) return;
        D3D12_TEXTURE_COPY_LOCATION to = {}, from = {};
        to.pResource = t;
        to.Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX;
        from.pResource = up;
        from.Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT;
        from.PlacedFootprint = {0, {DXGI_FORMAT(bt[i].dxgi), 8, 8, 1, 256}};
        cl->CopyTextureRegion(&to, 0, 0, 0, &from, nullptr);
        barrier(t, D3D12_RESOURCE_STATE_COPY_DEST, D3D12_RESOURCE_STATE_PIXEL_SHADER_RESOURCE);
        dev->CreateShaderResourceView(t, nullptr, h->GetCPUDescriptorHandleForHeapStart());
        Target target;
        cl->SetDescriptorHeaps(1, &h);
        cl->SetGraphicsRootSignature(rs);
        cl->SetPipelineState(p);
        static const float zero[8] = {};
        cl->SetGraphicsRoot32BitConstants(0, 8, zero, 0);
        cl->SetGraphicsRootDescriptorTable(2, h->GetGPUDescriptorHandleForHeapStart());
        cl->DrawInstanced(3, 1, 0, 0);
        target.expect(9, 9, bt[i].want, bt[i].name, 4);
    }
}
TEST(msaa4_resolve) {
    Target t(4);
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = pso(graphics(rs, BC(p11_vs_full), BC(p11_ps_const), 4));
    if (!p || state == 1) return;
    cl->SetGraphicsRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetGraphicsRoot32BitConstants(0, 8, green_k, 0);
    cl->DrawInstanced(3, 1, 0, 0);
    Target one;
    barrier(t.t, D3D12_RESOURCE_STATE_RENDER_TARGET, D3D12_RESOURCE_STATE_RESOLVE_SOURCE);
    barrier(one.t, D3D12_RESOURCE_STATE_RENDER_TARGET, D3D12_RESOURCE_STATE_RESOLVE_DEST);
    cl->ResolveSubresource(one.t, 0, t.t, 0, DXGI_FORMAT_R8G8B8A8_UNORM);
    barrier(one.t, D3D12_RESOURCE_STATE_RESOLVE_DEST, D3D12_RESOURCE_STATE_RENDER_TARGET);
    one.expect(9, 9, green);
}
TEST(geometry_shader) {
    Target t;
    ID3D12RootSignature *rs = root();
    auto d = graphics(rs, BC(p11_vs_point), BC(p11_ps_color));
    d.GS = BC(p11_gs_quad);
    d.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_POINT;
    ID3D12PipelineState *p = pso(d);
    if (!p) return;
    cl->SetGraphicsRootSignature(rs);
    cl->SetPipelineState(p);
    cl->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_POINTLIST);
    cl->DrawInstanced(1, 1, 0, 0);
    t.expect(16, 16, green);
}
TEST(tessellation) {
    Target t;
    ID3D12RootSignature *rs = root();
    auto d = graphics(rs, BC(p11_vs_patch), BC(p11_ps_color));
    d.HS = BC(p11_hs);
    d.DS = BC(p11_ds);
    d.PrimitiveTopologyType = D3D12_PRIMITIVE_TOPOLOGY_TYPE_PATCH;
    ID3D12PipelineState *p = pso(d);
    if (!p) return;
    cl->SetGraphicsRootSignature(rs);
    cl->SetPipelineState(p);
    cl->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_4_CONTROL_POINT_PATCHLIST);
    cl->DrawInstanced(4, 1, 0, 0);
    t.expect(16, 16, blue);
}
TEST(execute_indirect_dispatch) {
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = compute_pso(rs, BC(p11_cs_square));
    ID3D12Resource *b = buffer(D3D12_HEAP_TYPE_DEFAULT, 256);
    D3D12_INDIRECT_ARGUMENT_DESC a = {};
    a.Type = D3D12_INDIRECT_ARGUMENT_TYPE_DISPATCH;
    D3D12_COMMAND_SIGNATURE_DESC d = {12, 1, &a, 0};
    ID3D12CommandSignature *cs;
    HR(dev->CreateCommandSignature(&d, nullptr, IID(&cs)));
    uint32_t args[3] = {2, 1, 1};
    ID3D12Resource *ab = buffer(D3D12_HEAP_TYPE_UPLOAD, sizeof args, args);
    if (!p || !b || !ab) return;
    cl->SetComputeRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetComputeRootUnorderedAccessView(1, b->GetGPUVirtualAddress());
    cl->ExecuteIndirect(cs, 1, ab, 0, nullptr, 0);
    uint32_t g[16];
    if (read_buffer(b, g, 64) && g[15] != 226) bad("[15] = %u", g[15]);
}
// Two draws, each with its own root constants, and a count buffer.
TEST(execute_indirect_draws) {
    Target t;
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = pso(graphics(rs, BC(p11_vs_full), BC(p11_ps_const)));
    if (!p) return;
    D3D12_INDIRECT_ARGUMENT_DESC a[2] = {};
    a[0].Type = D3D12_INDIRECT_ARGUMENT_TYPE_CONSTANT;
    a[0].Constant = {0, 0, 4};
    a[1].Type = D3D12_INDIRECT_ARGUMENT_TYPE_DRAW;
    struct { float k[4]; D3D12_DRAW_ARGUMENTS d; } args[3] = {{{1, 0, 0, 1}, {3, 1, 0, 0}}, {{0, 1, 0, 1}, {3, 1, 0, 0}}, {{0, 0, 1, 1}, {3, 1, 0, 0}}};
    D3D12_COMMAND_SIGNATURE_DESC d = {sizeof args[0], 2, a, 0};
    ID3D12CommandSignature *cs;
    HR(dev->CreateCommandSignature(&d, rs, IID(&cs)));
    uint32_t count = 2;
    ID3D12Resource *ab = buffer(D3D12_HEAP_TYPE_UPLOAD, sizeof args, args), *cb = buffer(D3D12_HEAP_TYPE_UPLOAD, 4, &count);
    if (!ab || !cb) return;
    cl->SetGraphicsRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetGraphicsRoot32BitConstants(0, 8, red_k, 0);
    cl->ExecuteIndirect(cs, 3, ab, 0, cb, 0);
    t.expect(9, 9, green, "the second of two draws");
}
TEST(bundle) {
    Target t;
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = pso(graphics(rs, BC(p11_vs_full), BC(p11_ps_const)));
    if (!p) return;
    ID3D12CommandAllocator *ba;
    ID3D12GraphicsCommandList *b;
    HR(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_BUNDLE, IID(&ba)));
    HR(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_BUNDLE, ba, p, IID(&b)));
    b->SetGraphicsRootSignature(rs);
    b->SetGraphicsRoot32BitConstants(0, 8, green_k, 0);
    b->IASetPrimitiveTopology(D3D_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
    b->DrawInstanced(3, 1, 0, 0);
    HR(b->Close());
    cl->SetGraphicsRootSignature(rs);
    cl->ExecuteBundle(b);
    t.expect(9, 9, green);
}
TEST(placed_and_aliased) {
    D3D12_HEAP_DESC hd = {};
    hd.SizeInBytes = 1 << 20;
    hd.Properties = {D3D12_HEAP_TYPE_DEFAULT, D3D12_CPU_PAGE_PROPERTY_UNKNOWN, D3D12_MEMORY_POOL_UNKNOWN, 1, 1};
    hd.Flags = D3D12_HEAP_FLAG_ALLOW_ONLY_BUFFERS;
    ID3D12Heap *h;
    HR(dev->CreateHeap(&hd, IID(&h)));
    D3D12_RESOURCE_DESC d = buffer_desc(65536, true);
    ID3D12Resource *a, *b;
    HR(dev->CreatePlacedResource(h, 65536, &d, D3D12_RESOURCE_STATE_UNORDERED_ACCESS, nullptr, IID(&a)));
    HR(dev->CreatePlacedResource(h, 65536, &d, D3D12_RESOURCE_STATE_UNORDERED_ACCESS, nullptr, IID(&b)));
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = compute_pso(rs, BC(p11_cs_square));
    if (!p) return;
    D3D12_RESOURCE_BARRIER al = {};
    al.Type = D3D12_RESOURCE_BARRIER_TYPE_ALIASING;
    al.Aliasing = {a, b};
    cl->ResourceBarrier(1, &al);
    cl->SetComputeRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetComputeRootUnorderedAccessView(1, b->GetGPUVirtualAddress());
    cl->Dispatch(2, 1, 1);
    uint32_t g[16];
    if (read_buffer(b, g, 64) && g[15] != 226) bad("[15] = %u", g[15]);
}
TEST(queries) {
    Target t;
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = pso(graphics(rs, BC(p11_vs_full), BC(p11_ps_const)));
    if (!p) return;
    D3D12_QUERY_HEAP_DESC od = {D3D12_QUERY_HEAP_TYPE_OCCLUSION, 1, 0}, td = {D3D12_QUERY_HEAP_TYPE_TIMESTAMP, 2, 0};
    ID3D12QueryHeap *oh, *th;
    HR(dev->CreateQueryHeap(&od, IID(&oh)));
    HR(dev->CreateQueryHeap(&td, IID(&th)));
    ID3D12Resource *rb = buffer(D3D12_HEAP_TYPE_READBACK, 24);
    UINT64 freq = 0, *g;
    HR(queue->GetTimestampFrequency(&freq));
    cl->SetGraphicsRootSignature(rs);
    cl->SetPipelineState(p);
    cl->SetGraphicsRoot32BitConstants(0, 8, green_k, 0);
    cl->EndQuery(th, D3D12_QUERY_TYPE_TIMESTAMP, 0);
    cl->BeginQuery(oh, D3D12_QUERY_TYPE_OCCLUSION, 0);
    cl->DrawInstanced(3, 1, 0, 0);
    cl->EndQuery(oh, D3D12_QUERY_TYPE_OCCLUSION, 0);
    cl->EndQuery(th, D3D12_QUERY_TYPE_TIMESTAMP, 1);
    cl->ResolveQueryData(oh, D3D12_QUERY_TYPE_OCCLUSION, 0, 1, rb, 0);
    cl->ResolveQueryData(th, D3D12_QUERY_TYPE_TIMESTAMP, 0, 2, rb, 8);
    if (!submit()) return;
    HR(rb->Map(0, nullptr, (void **)&g));
    if (g[0] != N * N) bad("occlusion %u, not %d (1: only a boolean)", unsigned(g[0]), N * N);
    if (g[2] < g[1] || !freq) bad("timestamps go back, frequency %u", unsigned(freq));
}
TEST(copy_and_compute_queues) {
    D3D12_COMMAND_QUEUE_DESC qd = {};
    qd.Type = D3D12_COMMAND_LIST_TYPE_COMPUTE;
    ID3D12CommandQueue *cq, *xq;
    HR(dev->CreateCommandQueue(&qd, IID(&cq)));
    qd.Type = D3D12_COMMAND_LIST_TYPE_COPY;
    HR(dev->CreateCommandQueue(&qd, IID(&xq)));
    ID3D12CommandAllocator *a1, *a2;
    ID3D12GraphicsCommandList *l1, *l2;
    HR(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_COMPUTE, IID(&a1)));
    HR(dev->CreateCommandAllocator(D3D12_COMMAND_LIST_TYPE_COPY, IID(&a2)));
    HR(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_COMPUTE, a1, nullptr, IID(&l1)));
    HR(dev->CreateCommandList(0, D3D12_COMMAND_LIST_TYPE_COPY, a2, nullptr, IID(&l2)));
    ID3D12RootSignature *rs = root();
    ID3D12PipelineState *p = compute_pso(rs, BC(p11_cs_square));
    ID3D12Resource *b = buffer(D3D12_HEAP_TYPE_DEFAULT, 256), *rb = buffer(D3D12_HEAP_TYPE_READBACK, 64);
    if (!p || !b || !rb) return;
    l1->SetComputeRootSignature(rs);
    l1->SetPipelineState(p);
    l1->SetComputeRootUnorderedAccessView(1, b->GetGPUVirtualAddress());
    l1->Dispatch(2, 1, 1);
    barrier(b, D3D12_RESOURCE_STATE_UNORDERED_ACCESS, D3D12_RESOURCE_STATE_COMMON, l1);
    HR(l1->Close());
    l2->CopyBufferRegion(rb, 0, b, 0, 64);
    HR(l2->Close());
    ID3D12Fence *f;
    HR(dev->CreateFence(0, D3D12_FENCE_FLAG_NONE, IID(&f)));
    ID3D12CommandList *c1[] = {l1}, *c2[] = {l2};
    HR(xq->Wait(f, 1));   // the wait is queued before the signal
    xq->ExecuteCommandLists(1, c2);
    cq->ExecuteCommandLists(1, c1);
    HR(cq->Signal(f, 1));
    if (!wait(xq)) return;
    uint32_t *g;
    HR(rb->Map(0, nullptr, (void **)&g));
    if (g[15] != 226) bad("[15] = %u", g[15]);
}
TEST(cached_pipeline) {
    ID3D12RootSignature *rs = root();
    auto d = graphics(rs, BC(p11_vs_full), BC(p11_ps_const));
    ID3D12PipelineState *p = pso(d);
    if (!p) return;
    ID3DBlob *b;
    HR(p->GetCachedBlob(&b));
    d.CachedPSO = {b->GetBufferPointer(), b->GetBufferSize()};
    pso(d);
}
TEST(render_pass) {
    ID3D12GraphicsCommandList4 *l;
    if (FAILED(cl->QueryInterface(IID(&l)))) return skip("no ID3D12GraphicsCommandList4");
    Target t;
    D3D12_RENDER_PASS_RENDER_TARGET_DESC r = {};
    r.cpuDescriptor = t.rtv;
    r.BeginningAccess.Type = D3D12_RENDER_PASS_BEGINNING_ACCESS_TYPE_CLEAR;
    r.BeginningAccess.Clear.ClearValue.Format = DXGI_FORMAT_R8G8B8A8_UNORM;
    r.BeginningAccess.Clear.ClearValue.Color[2] = r.BeginningAccess.Clear.ClearValue.Color[3] = 1;
    r.EndingAccess.Type = D3D12_RENDER_PASS_ENDING_ACCESS_TYPE_PRESERVE;
    l->BeginRenderPass(1, &r, nullptr, D3D12_RENDER_PASS_FLAG_NONE);
    l->EndRenderPass();
    l->Release();
    t.expect(9, 9, blue);
}

int main(int argc, char **argv) { return run(argc, argv, "probe12", init, before); }
