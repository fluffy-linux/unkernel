// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// smoke.mjs's window: 320x240 at (40, 40) without a frame, the left half
// red, the right half blue, with text, for argv[1] seconds.
#include <stdlib.h>
#include <windows.h>
static LRESULT CALLBACK proc(HWND w, UINT m, WPARAM a, LPARAM b)
{
	if (m == WM_PAINT) {
		PAINTSTRUCT p;
		HDC dc = BeginPaint(w, &p);
		RECT l = {0, 0, 160, 240}, r = {160, 0, 320, 240};
		FillRect(dc, &l, CreateSolidBrush(RGB(255, 0, 0)));
		FillRect(dc, &r, CreateSolidBrush(RGB(0, 0, 255)));
		TextOutA(dc, 20, 20, "kwwindow", 8);
		EndPaint(w, &p);
		return 0;
	}
	if (m == WM_TIMER) PostQuitMessage(0);
	return DefWindowProcA(w, m, a, b);
}
int main(int argc, char **argv)
{
	WNDCLASSA c = {.lpfnWndProc = proc, .hInstance = GetModuleHandleA(0), .lpszClassName = "kwwindow"};
	MSG m;
	HWND w;
	RegisterClassA(&c);
	w = CreateWindowExA(0, "kwwindow", "kwwindow", WS_POPUP | WS_VISIBLE, 40, 40, 320, 240, 0, 0, c.hInstance, 0);
	SetTimer(w, 1, 1000 * (argc > 1 ? atoi(argv[1]) : 5), 0);
	while (GetMessageA(&m, 0, 0, 0) > 0) DispatchMessageA(&m);
	return w ? 0 : 1;
}
