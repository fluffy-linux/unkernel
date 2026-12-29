// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// A GDI window with a message loop: --frames N draws N times, checks what was
// drawn and exits; without it the window stays until closed.
#include <windows.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int painted, timers, keys, clicks, frame;

static void draw(HDC dc, RECT r)
{
    HDC m = CreateCompatibleDC(dc);
    HBITMAP bm = CreateCompatibleBitmap(dc, r.right, r.bottom);
    HGDIOBJ old = SelectObject(m, bm);
    HBRUSH bg = CreateSolidBrush(RGB(32, 48, 80)), red = CreateSolidBrush(RGB(255, 96, 80));
    FillRect(m, &r, bg);
    HFONT font = CreateFontA(28, 0, 0, 0, FW_BOLD, 0, 0, 0, ANSI_CHARSET, 0, 0, ANTIALIASED_QUALITY, 0, "Arial");
    HGDIOBJ of = SelectObject(m, font);
    SetBkMode(m, TRANSPARENT);
    SetTextColor(m, RGB(255, 255, 255));
    char s[96];
    sprintf(s, "Hello from Win32 GDI, frame %d", frame);
    TextOutA(m, 20, 16, s, (int)strlen(s));
    sprintf(s, "%d keys, %d clicks", keys, clicks);
    TextOutA(m, 20, 48, s, (int)strlen(s));
    SelectObject(m, red);
    Ellipse(m, 40, 100, 200, 260);
    HPEN pen = CreatePen(PS_SOLID, 3, RGB(80, 224, 112));
    HGDIOBJ op = SelectObject(m, pen);
    for (int i = 0; i < 12; i++) {
        double a = frame * .05 + i * 3.14159265 / 6;
        MoveToEx(m, 320, 180, NULL);
        LineTo(m, 320 + (int)(80 * cos(a)), 180 + (int)(80 * sin(a)));
    }
    BitBlt(dc, 0, 0, r.right, r.bottom, m, 0, 0, SRCCOPY);
    SelectObject(m, op);
    SelectObject(m, of);
    SelectObject(m, old);
    DeleteObject(pen);
    DeleteObject(font);
    DeleteObject(bg);
    DeleteObject(red);
    DeleteObject(bm);
    DeleteDC(m);
}

static LRESULT CALLBACK proc(HWND h, UINT msg, WPARAM w, LPARAM l)
{
    switch (msg) {
    case WM_PAINT: {
        PAINTSTRUCT ps;
        RECT r;
        HDC dc = BeginPaint(h, &ps);
        GetClientRect(h, &r);
        draw(dc, r);
        EndPaint(h, &ps);
        painted++;
        return 0;
    }
    case WM_TIMER:
        timers++;
        frame++;
        InvalidateRect(h, NULL, FALSE);
        return 0;
    case WM_CHAR: keys++; return 0;
    case WM_LBUTTONDOWN: clicks++; return 0;
    case WM_ERASEBKGND: return 1;
    case WM_DESTROY: PostQuitMessage(0); return 0;
    }
    return DefWindowProcA(h, msg, w, l);
}

int main(int argc, char **argv)
{
    int frames = 0;
    for (int i = 1; i + 1 < argc; i++)
        if (!strcmp(argv[i], "--frames")) frames = atoi(argv[i + 1]);
    WNDCLASSA wc = {.lpfnWndProc = proc, .hInstance = GetModuleHandleA(NULL), .lpszClassName = "kwgdi"};
    wc.hCursor = LoadCursorA(NULL, (LPCSTR)IDC_ARROW);
    RegisterClassA(&wc);
    RECT r = {0, 0, 480, 300};
    AdjustWindowRect(&r, WS_OVERLAPPEDWINDOW, FALSE);
    HWND h = CreateWindowA("kwgdi", "gdi", WS_OVERLAPPEDWINDOW | WS_VISIBLE, CW_USEDEFAULT, CW_USEDEFAULT, r.right - r.left, r.bottom - r.top, NULL, NULL, wc.hInstance, NULL);
    if (!h) return printf("gdi: FAIL CreateWindow %lu\n", GetLastError()), 1;
    SetTimer(h, 1, 30, NULL);
    if (frames) PostMessageA(h, WM_CHAR, 'a', 0);
    MSG m;
    while (GetMessageA(&m, NULL, 0, 0) > 0) {
        TranslateMessage(&m);
        DispatchMessageA(&m);
        if (frames && painted >= frames) break;
    }
    if (!frames) return 0;
    HDC dc = CreateCompatibleDC(NULL), screen = GetDC(h);
    BITMAPINFO bi = {{sizeof(BITMAPINFOHEADER), 480, -300, 1, 32, BI_RGB}};
    void *bits;
    HBITMAP bm = CreateDIBSection(dc, &bi, DIB_RGB_COLORS, &bits, NULL, 0);
    SelectObject(dc, bm);
    RECT all = {0, 0, 480, 300};
    draw(dc, all);
    GdiFlush();
    COLORREF circle = GetPixel(dc, 120, 180), back = GetPixel(dc, 470, 290);
    int white = 0;
    for (int y = 16; y < 80; y++)
        for (int x = 20; x < 400; x++) white += (((DWORD *)bits)[y * 480 + x] & 0xffffff) == 0xffffff;
    COLORREF win = GetPixel(screen, 120, 180);
    int ok = circle == RGB(255, 96, 80) && back == RGB(32, 48, 80) && white > 200 && timers && keys == 1;
    printf("gdi: %d paints, %d timers, %d keys\n", painted, timers, keys);
    printf("gdi: circle %06lx, background %06lx, %d white text pixels, window %06lx\n", circle, back, white, win);
    printf("gdi: %s\n", ok ? "PASS" : white > 200 ? "FAIL" : "FAIL (no text: no fonts?)");
    return !ok;
}
