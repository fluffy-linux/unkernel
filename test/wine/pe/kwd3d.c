// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// smoke.mjs's Direct3D probe: kwd3d d3d9|d3d11|d3d12|gl|vk. Each makes a
// device, prints what it got, clears a 64x64 target to (51, 102, 204),
// reads it back and compares; d3d9 and d3d11 then draw a green triangle
// over the centre (d3d11 with shaders from d3dcompiler_47) and present a
// few frames to a window, printing frames per second. Every step's HRESULT
// is printed, so a failure names itself. Exit 0 when all steps passed.
#define COBJMACROS
#define INITGUID
#define WIDL_C_INLINE_WRAPPERS
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
#include <d3d9.h>
#include <d3d11.h>
#include <d3d12.h>
#include <d3dcompiler.h>
#include <dxgi1_4.h>
static int failed;
#define STEP(x)                                                                                      \
	do {                                                                                         \
		HRESULT hr_ = (x);                                                                   \
		printf("%s %.60s = %08lx\n", FAILED(hr_) ? "FAIL" : "ok  ", #x, (unsigned long)hr_); \
		fflush(stdout);                                                                      \
		if (FAILED(hr_)) return 1;                                                           \
	} while (0)
static void check(const char *what, const BYTE *p, int r, int g, int b)
{
	int ok = abs(p[0] - r) <= 2 && abs(p[1] - g) <= 2 && abs(p[2] - b) <= 2;
	printf("%s %s: %d %d %d (want %d %d %d)\n", ok ? "ok  " : "FAIL", what, p[0], p[1], p[2], r, g, b);
	fflush(stdout);
	failed |= !ok;
}
static HWND window(void)
{
	WNDCLASSA c = {.lpfnWndProc = DefWindowProcA, .hInstance = GetModuleHandleA(0), .lpszClassName = "kwd3d"};
	RegisterClassA(&c);
	return CreateWindowExA(0, "kwd3d", "kwd3d", WS_POPUP | WS_VISIBLE, 40, 40, 320, 240, 0, 0, c.hInstance, 0);
}
static void pump(void)
{
	MSG m;
	while (PeekMessageA(&m, 0, 0, 0, PM_REMOVE)) DispatchMessageA(&m);
}
static double now(void)
{
	LARGE_INTEGER c, f;
	QueryPerformanceCounter(&c);
	QueryPerformanceFrequency(&f);
	return (double)c.QuadPart / f.QuadPart;
}
#define FRAMES 60
static int d3d9(void)
{
	IDirect3D9 *(WINAPI *create)(UINT) = (void *)GetProcAddress(LoadLibraryA("d3d9.dll"), "Direct3DCreate9");
	IDirect3D9 *d = create ? create(D3D_SDK_VERSION) : 0;
	IDirect3DDevice9 *dev;
	IDirect3DSurface9 *rt, *sys;
	D3DADAPTER_IDENTIFIER9 id;
	D3DCAPS9 caps;
	D3DLOCKED_RECT l;
	D3DPRESENT_PARAMETERS pp = {.BackBufferWidth = 320, .BackBufferHeight = 240, .BackBufferFormat = D3DFMT_X8R8G8B8, .SwapEffect = D3DSWAPEFFECT_DISCARD, .Windowed = TRUE, .PresentationInterval = D3DPRESENT_INTERVAL_IMMEDIATE};
	static const struct { float x, y, z, w; DWORD c; } v[3] = {{32, 4, .5f, 1, 0xff00ff00}, {60, 60, .5f, 1, 0xff00ff00}, {4, 60, .5f, 1, 0xff00ff00}};
	if (!d) return printf("FAIL no Direct3DCreate9\n"), 1;
	STEP(IDirect3D9_GetAdapterIdentifier(d, 0, 0, &id));
	printf("     adapter: %s\n", id.Description);
	pp.hDeviceWindow = window();
	STEP(IDirect3D9_CreateDevice(d, 0, D3DDEVTYPE_HAL, pp.hDeviceWindow, D3DCREATE_HARDWARE_VERTEXPROCESSING, &pp, &dev));
	STEP(IDirect3DDevice9_GetDeviceCaps(dev, &caps));
	printf("     vs %lx ps %lx\n", caps.VertexShaderVersion & 0xffff, caps.PixelShaderVersion & 0xffff);
	STEP(IDirect3DDevice9_CreateRenderTarget(dev, 64, 64, D3DFMT_X8R8G8B8, 0, 0, 0, &rt, 0));
	STEP(IDirect3DDevice9_CreateOffscreenPlainSurface(dev, 64, 64, D3DFMT_X8R8G8B8, D3DPOOL_SYSTEMMEM, &sys, 0));
	STEP(IDirect3DDevice9_SetRenderTarget(dev, 0, rt));
	STEP(IDirect3DDevice9_Clear(dev, 0, 0, D3DCLEAR_TARGET, 0xff3366cc, 1, 0));
	STEP(IDirect3DDevice9_BeginScene(dev));
	IDirect3DDevice9_SetRenderState(dev, D3DRS_LIGHTING, FALSE);
	IDirect3DDevice9_SetRenderState(dev, D3DRS_CULLMODE, D3DCULL_NONE);
	STEP(IDirect3DDevice9_SetFVF(dev, D3DFVF_XYZRHW | D3DFVF_DIFFUSE));
	STEP(IDirect3DDevice9_DrawPrimitiveUP(dev, D3DPT_TRIANGLELIST, 1, v, sizeof v[0]));
	STEP(IDirect3DDevice9_EndScene(dev));
	STEP(IDirect3DDevice9_GetRenderTargetData(dev, rt, sys));
	STEP(IDirect3DSurface9_LockRect(sys, &l, 0, D3DLOCK_READONLY));
	{
		const BYTE *a = (BYTE *)l.pBits + l.Pitch * 2 + 4 * 2, *c = (BYTE *)l.pBits + l.Pitch * 40 + 4 * 32;
		BYTE x[3] = {a[2], a[1], a[0]}, y[3] = {c[2], c[1], c[0]};
		check("clear", x, 51, 102, 204);
		check("triangle", y, 0, 255, 0);
	}
	STEP(IDirect3DDevice9_GetBackBuffer(dev, 0, 0, D3DBACKBUFFER_TYPE_MONO, &rt));
	STEP(IDirect3DDevice9_SetRenderTarget(dev, 0, rt));
	double t = now();
	for (int i = 0; i < FRAMES; i++) {
		IDirect3DDevice9_Clear(dev, 0, 0, D3DCLEAR_TARGET, 0xff3366cc, 1, 0);
		HRESULT hr = IDirect3DDevice9_Present(dev, 0, 0, 0, 0);
		if (i == 0 || FAILED(hr)) STEP(hr);
		pump();
	}
	printf("     %.1f frames/s\n", FRAMES / (now() - t));
	return failed;
}
static int d3d11(void)
{
	PFN_D3D11_CREATE_DEVICE_AND_SWAP_CHAIN create = (void *)GetProcAddress(LoadLibraryA("d3d11.dll"), "D3D11CreateDeviceAndSwapChain");
	pD3DCompile compile = (void *)GetProcAddress(LoadLibraryA("d3dcompiler_47.dll"), "D3DCompile");
	ID3D11Device *dev;
	ID3D11DeviceContext *ctx;
	IDXGISwapChain *sc;
	D3D_FEATURE_LEVEL fl;
	ID3D11Texture2D *rt, *st, *bb;
	ID3D11RenderTargetView *rtv, *bbv;
	D3D11_MAPPED_SUBRESOURCE m;
	IDXGIDevice *xd;
	IDXGIAdapter *xa;
	DXGI_ADAPTER_DESC ad;
	ID3DBlob *vb, *pb, *err = 0;
	ID3D11VertexShader *vs;
	ID3D11PixelShader *ps;
	DXGI_SWAP_CHAIN_DESC sd = {.BufferDesc = {.Width = 320, .Height = 240, .Format = DXGI_FORMAT_R8G8B8A8_UNORM}, .SampleDesc = {1, 0}, .BufferUsage = DXGI_USAGE_RENDER_TARGET_OUTPUT, .BufferCount = 1, .Windowed = TRUE, .SwapEffect = DXGI_SWAP_EFFECT_DISCARD};
	D3D11_TEXTURE2D_DESC td = {.Width = 64, .Height = 64, .MipLevels = 1, .ArraySize = 1, .Format = DXGI_FORMAT_R8G8B8A8_UNORM, .SampleDesc = {1, 0}, .BindFlags = D3D11_BIND_RENDER_TARGET};
	D3D11_VIEWPORT vp = {0, 0, 64, 64, 0, 1};
	const float col[4] = {.2f, .4f, .8f, 1};
	// the triangle covers x + y < 32 of the lower left quarter, in pixels from its corner
	static const char src[] = "float4 vs(uint i : SV_VertexID) : SV_Position { return float4(i == 1 ? 1 : -1, i == 2 ? 1 : -1, .5, 1); }\n"
				  "float4 ps() : SV_Target { return float4(0, 1, 0, 1); }\n";
	if (!create) return printf("FAIL no D3D11CreateDeviceAndSwapChain\n"), 1;
	sd.OutputWindow = window();
	STEP(create(0, D3D_DRIVER_TYPE_HARDWARE, 0, 0, 0, 0, D3D11_SDK_VERSION, &sd, &sc, &dev, &fl, &ctx));
	STEP(ID3D11Device_QueryInterface(dev, &IID_IDXGIDevice, (void **)&xd));
	STEP(IDXGIDevice_GetAdapter(xd, &xa));
	IDXGIAdapter_GetDesc(xa, &ad);
	printf("     adapter: %ls, feature level %x\n", ad.Description, fl);
	STEP(ID3D11Device_CreateTexture2D(dev, &td, 0, &rt));
	STEP(ID3D11Device_CreateRenderTargetView(dev, (ID3D11Resource *)rt, 0, &rtv));
	td.BindFlags = 0, td.Usage = D3D11_USAGE_STAGING, td.CPUAccessFlags = D3D11_CPU_ACCESS_READ;
	STEP(ID3D11Device_CreateTexture2D(dev, &td, 0, &st));
	ID3D11DeviceContext_ClearRenderTargetView(ctx, rtv, col);
	ID3D11DeviceContext_CopyResource(ctx, (ID3D11Resource *)st, (ID3D11Resource *)rt);
	STEP(ID3D11DeviceContext_Map(ctx, (ID3D11Resource *)st, 0, D3D11_MAP_READ, 0, &m));
	check("clear", m.pData, 51, 102, 204);
	ID3D11DeviceContext_Unmap(ctx, (ID3D11Resource *)st, 0);
	STEP(IDXGISwapChain_GetBuffer(sc, 0, &IID_ID3D11Texture2D, (void **)&bb));
	STEP(ID3D11Device_CreateRenderTargetView(dev, (ID3D11Resource *)bb, 0, &bbv));
	double t = now();
	for (int i = 0; i < FRAMES; i++) {
		ID3D11DeviceContext_ClearRenderTargetView(ctx, bbv, col);
		HRESULT hr = IDXGISwapChain_Present(sc, 0, 0);
		if (i == 0 || FAILED(hr)) STEP(hr);
		pump();
	}
	printf("     %.1f frames/s\n", FRAMES / (now() - t));
	if (!compile) return printf("FAIL no D3DCompile\n"), 1;
	STEP(compile(src, sizeof src - 1, 0, 0, 0, "vs", "vs_4_0", 0, 0, &vb, &err));
	STEP(compile(src, sizeof src - 1, 0, 0, 0, "ps", "ps_4_0", 0, 0, &pb, &err));
	STEP(ID3D11Device_CreateVertexShader(dev, ID3D10Blob_GetBufferPointer(vb), ID3D10Blob_GetBufferSize(vb), 0, &vs));
	STEP(ID3D11Device_CreatePixelShader(dev, ID3D10Blob_GetBufferPointer(pb), ID3D10Blob_GetBufferSize(pb), 0, &ps));
	{
		D3D11_RASTERIZER_DESC rd = {.FillMode = D3D11_FILL_SOLID, .CullMode = D3D11_CULL_NONE, .DepthClipEnable = TRUE};
		ID3D11RasterizerState *rs;
		STEP(ID3D11Device_CreateRasterizerState(dev, &rd, &rs));
		ID3D11DeviceContext_RSSetState(ctx, rs);
	}
	ID3D11DeviceContext_OMSetRenderTargets(ctx, 1, &rtv, 0);
	ID3D11DeviceContext_RSSetViewports(ctx, 1, &vp);
	ID3D11DeviceContext_IASetPrimitiveTopology(ctx, D3D11_PRIMITIVE_TOPOLOGY_TRIANGLELIST);
	ID3D11DeviceContext_VSSetShader(ctx, vs, 0, 0);
	ID3D11DeviceContext_PSSetShader(ctx, ps, 0, 0);
	ID3D11DeviceContext_Draw(ctx, 3, 0);
	ID3D11DeviceContext_CopyResource(ctx, (ID3D11Resource *)st, (ID3D11Resource *)rt);
	STEP(ID3D11DeviceContext_Map(ctx, (ID3D11Resource *)st, 0, D3D11_MAP_READ, 0, &m));
	check("outside the triangle", (BYTE *)m.pData + 4 * m.RowPitch + 60 * 4, 51, 102, 204);
	check("triangle", (BYTE *)m.pData + 56 * m.RowPitch + 8 * 4, 0, 255, 0);
	return failed;
}
static int d3d12(void)
{
	PFN_D3D12_CREATE_DEVICE create = (void *)GetProcAddress(LoadLibraryA("d3d12.dll"), "D3D12CreateDevice");
	ID3D12Device *dev;
	ID3D12CommandQueue *q;
	ID3D12CommandAllocator *al;
	ID3D12GraphicsCommandList *cl;
	ID3D12DescriptorHeap *heap;
	ID3D12Resource *rt, *rb;
	ID3D12Fence *fe;
	D3D12_CPU_DESCRIPTOR_HANDLE h;
	void *p;
	D3D12_COMMAND_QUEUE_DESC qd = {.Type = D3D12_COMMAND_LIST_TYPE_DIRECT};
	D3D12_DESCRIPTOR_HEAP_DESC hd = {.Type = D3D12_DESCRIPTOR_HEAP_TYPE_RTV, .NumDescriptors = 1};
	D3D12_HEAP_PROPERTIES def = {.Type = D3D12_HEAP_TYPE_DEFAULT}, back = {.Type = D3D12_HEAP_TYPE_READBACK};
	D3D12_RESOURCE_DESC td = {.Dimension = D3D12_RESOURCE_DIMENSION_TEXTURE2D, .Width = 64, .Height = 64, .DepthOrArraySize = 1, .MipLevels = 1, .Format = DXGI_FORMAT_R8G8B8A8_UNORM, .SampleDesc = {1, 0}, .Flags = D3D12_RESOURCE_FLAG_ALLOW_RENDER_TARGET};
	D3D12_RESOURCE_DESC bd = {.Dimension = D3D12_RESOURCE_DIMENSION_BUFFER, .Width = 64 * 256, .Height = 1, .DepthOrArraySize = 1, .MipLevels = 1, .SampleDesc = {1, 0}, .Layout = D3D12_TEXTURE_LAYOUT_ROW_MAJOR};
	const float col[4] = {.2f, .4f, .8f, 1};
	if (!create) return printf("FAIL no D3D12CreateDevice\n"), 1;
	STEP(create(0, D3D_FEATURE_LEVEL_11_0, &IID_ID3D12Device, (void **)&dev));
	STEP(ID3D12Device_CreateCommandQueue(dev, &qd, &IID_ID3D12CommandQueue, (void **)&q));
	STEP(ID3D12Device_CreateCommandAllocator(dev, qd.Type, &IID_ID3D12CommandAllocator, (void **)&al));
	STEP(ID3D12Device_CreateCommandList(dev, 0, qd.Type, al, 0, &IID_ID3D12GraphicsCommandList, (void **)&cl));
	STEP(ID3D12Device_CreateDescriptorHeap(dev, &hd, &IID_ID3D12DescriptorHeap, (void **)&heap));
	STEP(ID3D12Device_CreateCommittedResource(dev, &def, 0, &td, D3D12_RESOURCE_STATE_RENDER_TARGET, 0, &IID_ID3D12Resource, (void **)&rt));
	STEP(ID3D12Device_CreateCommittedResource(dev, &back, 0, &bd, D3D12_RESOURCE_STATE_COPY_DEST, 0, &IID_ID3D12Resource, (void **)&rb));
	h = ID3D12DescriptorHeap_GetCPUDescriptorHandleForHeapStart(heap);
	ID3D12Device_CreateRenderTargetView(dev, rt, 0, h);
	ID3D12GraphicsCommandList_ClearRenderTargetView(cl, h, col, 0, 0);
	D3D12_RESOURCE_BARRIER b = {.Type = D3D12_RESOURCE_BARRIER_TYPE_TRANSITION, .Transition = {rt, 0, D3D12_RESOURCE_STATE_RENDER_TARGET, D3D12_RESOURCE_STATE_COPY_SOURCE}};
	ID3D12GraphicsCommandList_ResourceBarrier(cl, 1, &b);
	D3D12_TEXTURE_COPY_LOCATION s = {.pResource = rt, .Type = D3D12_TEXTURE_COPY_TYPE_SUBRESOURCE_INDEX}, d = {.pResource = rb, .Type = D3D12_TEXTURE_COPY_TYPE_PLACED_FOOTPRINT, .PlacedFootprint = {0, {DXGI_FORMAT_R8G8B8A8_UNORM, 64, 64, 1, 256}}};
	ID3D12GraphicsCommandList_CopyTextureRegion(cl, &d, 0, 0, 0, &s, 0);
	STEP(ID3D12GraphicsCommandList_Close(cl));
	ID3D12CommandQueue_ExecuteCommandLists(q, 1, (ID3D12CommandList **)&cl);
	STEP(ID3D12Device_CreateFence(dev, 0, 0, &IID_ID3D12Fence, (void **)&fe));
	STEP(ID3D12CommandQueue_Signal(q, fe, 1));
	STEP(ID3D12Fence_SetEventOnCompletion(fe, 1, 0));
	STEP(ID3D12Resource_Map(rb, 0, 0, &p));
	check("clear", p, 51, 102, 204);
	return failed;
}
static int gl(void)
{
	PIXELFORMATDESCRIPTOR pfd = {.nSize = sizeof pfd, .nVersion = 1, .dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER, .cColorBits = 24, .cDepthBits = 24};
	HMODULE m = LoadLibraryA("opengl32.dll");
	HGLRC(WINAPI *mk)(HDC) = (void *)GetProcAddress(m, "wglCreateContext");
	BOOL(WINAPI *cur)(HDC, HGLRC) = (void *)GetProcAddress(m, "wglMakeCurrent");
	const char *(WINAPI *gs)(unsigned) = (void *)GetProcAddress(m, "glGetString");
	void(WINAPI *cc)(float, float, float, float) = (void *)GetProcAddress(m, "glClearColor");
	void(WINAPI *clr)(unsigned) = (void *)GetProcAddress(m, "glClear");
	void(WINAPI *rp)(int, int, int, int, unsigned, unsigned, void *) = (void *)GetProcAddress(m, "glReadPixels");
	HDC dc = GetDC(window());
	BYTE p[4] = {0};
	int f = ChoosePixelFormat(dc, &pfd);
	if (!f || !SetPixelFormat(dc, f, &pfd)) return printf("FAIL no pixel format (%d, error %lu)\n", f, GetLastError()), 1;
	HGLRC c = mk(dc);
	if (!c || !cur(dc, c)) return printf("FAIL no GL context (error %lu)\n", GetLastError()), 1;
	printf("ok   GL %s, %s\n", gs(0x1f02), gs(0x1f01));
	cc(.2f, .4f, .8f, 1), clr(0x4000), rp(5, 5, 1, 1, 0x1908, 0x1401, p);
	check("clear", p, 51, 102, 204);
	double t = now();
	for (int i = 0; i < FRAMES; i++) clr(0x4000), SwapBuffers(dc), pump();
	printf("     %.1f frames/s\n", FRAMES / (now() - t));
	return failed;
}
// Only through vkGetInstanceProcAddr, so that no Vulkan header is needed.
static int vk(void)
{
	HMODULE m = LoadLibraryA("vulkan-1.dll");
	void *(WINAPI *gipa)(void *, const char *) = (void *)GetProcAddress(m, "vkGetInstanceProcAddr");
	static const char *ext[] = {"VK_KHR_surface", "VK_KHR_win32_surface"};
	struct { int sType; const void *next; int flags; const void *app; unsigned nl; const void *l; unsigned ne; const char *const *e; } ci = {.sType = 1, .ne = 2, .e = ext};
	int(WINAPI *mk)(void *, void *, void **) = gipa ? gipa(0, "vkCreateInstance") : 0;
	void *inst = 0, *dev[4];
	unsigned n = 4;
	static unsigned props[4096];
	int r = mk ? mk(&ci, 0, &inst) : -99;
	if (r) return printf("FAIL vkCreateInstance = %d\n", r), 1;
	r = ((int(WINAPI *)(void *, unsigned *, void **))gipa(inst, "vkEnumeratePhysicalDevices"))(inst, &n, dev);
	printf("%s vkEnumeratePhysicalDevices = %d, %u devices\n", r || !n ? "FAIL" : "ok  ", r, n);
	if (r || !n) return 1;
	((void(WINAPI *)(void *, void *))gipa(inst, "vkGetPhysicalDeviceProperties"))(dev[0], props);
	printf("ok   %s, Vulkan %u.%u\n", (char *)(props + 5), props[0] >> 22, (props[0] >> 12) & 0x3ff);
	return 0;
}
int main(int argc, char **argv)
{
	static const struct { const char *n; int (*f)(void); } t[] = {{"d3d9", d3d9}, {"d3d11", d3d11}, {"d3d12", d3d12}, {"gl", gl}, {"vk", vk}};
	for (int i = 0; i < 5; i++)
		if (argc > 1 && !strcmp(argv[1], t[i].n)) {
			int r = t[i].f();
			printf("%s: %s\n", t[i].n, r ? "FAILED" : "passed");
			fflush(stdout);
			ExitProcess(r);
		}
	return printf("kwd3d d3d9|d3d11|d3d12|gl|vk\n"), 2;
}
