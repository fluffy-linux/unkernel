// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// What the Direct3D, OpenGL and Vulkan test programs share: the command line,
// a window, frame timing, the scene (a turning textured cube), a software
// renderer of that scene, and the comparison of the two.
//
// Every cube program draws the same picture for the same frame number, so its
// last frame is checked against the software renderer without a reference file.
#pragma once
#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <math.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

namespace kwt {

struct Options {
    int frames = 0;            // 0: interactive, until the window is closed
    double seconds = 0;        // interactive for this long, then exit 0
    const char *dump = nullptr;
    int width = 640, height = 480;
    int vsync = 0;
    bool check = true;
    int argc = 0;
    char **argv = nullptr;

    bool flag(const char *name) const {
        for (int i = 1; i < argc; i++)
            if (!strcmp(argv[i], name)) return true;
        return false;
    }
    const char *value(const char *name, const char *fallback = nullptr) const {
        for (int i = 1; i + 1 < argc; i++)
            if (!strcmp(argv[i], name)) return argv[i + 1];
        return fallback;
    }
};

inline Options opt;
inline const char *name = "";
inline HWND window;
inline bool quit;
inline int resized_w, resized_h;   // a new client size, 0 when unchanged
inline LARGE_INTEGER t_freq, t_start, t_title;
inline int title_frames;

inline void say(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    printf("%s: ", name);
    vprintf(fmt, ap);
    printf("\n");
    va_end(ap);
    fflush(stdout);
}

[[noreturn]] inline void fail(const char *fmt, ...) {
    va_list ap;
    va_start(ap, fmt);
    printf("%s: FAIL ", name);
    vprintf(fmt, ap);
    printf("\n");
    va_end(ap);
    fflush(stdout);
    ExitProcess(1);
}

#define KWT_HR(expr)                                                          \
    do {                                                                      \
        HRESULT hr_ = (expr);                                                 \
        if (FAILED(hr_)) kwt::fail("%s: 0x%08lx", #expr, (unsigned long)hr_); \
    } while (0)

inline void usage(const char *extra) {
    printf("usage: %s [options]\n"
           "  --frames N      draw N frames, check the last one, exit (default: interactive)\n"
           "  --seconds S     interactive, exit after S seconds\n"
           "  --dump F.bmp    write the last of the N frames\n"
           "  --size WxH      client size (default 640x480)\n"
           "  --vsync 0|1     wait for vertical blank (default: 1 interactive, 0 with --frames)\n"
           "  --no-check      do not compare the last frame with the software renderer\n%s",
           name, extra ? extra : "");
    ExitProcess(2);
}

inline void parse(int argc, char **argv, const char *program, const char *extra = nullptr) {
    name = program;
    opt.argc = argc;
    opt.argv = argv;
    if (opt.flag("--help") || opt.flag("-h")) usage(extra);
    opt.frames = atoi(opt.value("--frames", "0"));
    opt.seconds = atof(opt.value("--seconds", "0"));
    opt.dump = opt.value("--dump");
    opt.vsync = atoi(opt.value("--vsync", opt.frames ? "0" : "1"));
    if (opt.flag("--no-check")) opt.check = false;
    if (const char *s = opt.value("--size"))
        if (sscanf(s, "%dx%d", &opt.width, &opt.height) != 2 || opt.width < 16 || opt.height < 16)
            usage(extra);
}

inline LRESULT CALLBACK wndproc(HWND h, UINT m, WPARAM w, LPARAM l) {
    switch (m) {
    case WM_CLOSE:
    case WM_DESTROY:
        quit = true;
        return 0;
    case WM_KEYDOWN:
        if (w == VK_ESCAPE) quit = true;
        return 0;
    case WM_SIZE:
        if (w != SIZE_MINIMIZED && LOWORD(l) && HIWORD(l)) {
            resized_w = LOWORD(l);
            resized_h = HIWORD(l);
        }
        return 0;
    case WM_ERASEBKGND:
        return 1;
    }
    return DefWindowProcA(h, m, w, l);
}

inline HWND open_window(const char *title, bool resizable = false) {
    WNDCLASSA wc = {};
    wc.style = CS_HREDRAW | CS_VREDRAW | CS_OWNDC;
    wc.lpfnWndProc = wndproc;
    wc.hInstance = GetModuleHandleA(nullptr);
    wc.hCursor = LoadCursorA(nullptr, (LPCSTR)IDC_ARROW);
    wc.lpszClassName = "kwt";
    RegisterClassA(&wc);
    DWORD style = WS_OVERLAPPED | WS_CAPTION | WS_SYSMENU | WS_MINIMIZEBOX |
                  (resizable ? WS_THICKFRAME | WS_MAXIMIZEBOX : 0);
    RECT r = {0, 0, opt.width, opt.height};
    AdjustWindowRect(&r, style, FALSE);
    window = CreateWindowA("kwt", title, style, CW_USEDEFAULT, CW_USEDEFAULT, r.right - r.left,
                           r.bottom - r.top, nullptr, nullptr, wc.hInstance, nullptr);
    if (!window) fail("CreateWindow: %lu", GetLastError());
    ShowWindow(window, SW_SHOWNORMAL);
    UpdateWindow(window);
    resized_w = resized_h = 0;
    QueryPerformanceFrequency(&t_freq);
    return window;
}

inline void pump() {
    MSG m;
    while (PeekMessageA(&m, nullptr, 0, 0, PM_REMOVE)) {
        if (m.message == WM_QUIT) quit = true;
        TranslateMessage(&m);
        DispatchMessageA(&m);
    }
}

inline double since(const LARGE_INTEGER &t) {
    LARGE_INTEGER now;
    QueryPerformanceCounter(&now);
    return double(now.QuadPart - t.QuadPart) / double(t_freq.QuadPart);
}

// ---- images ---------------------------------------------------------------

struct Image {   // B8G8R8A8, top row first
    int w = 0, h = 0;
    uint32_t *px = nullptr;
    void alloc(int width, int height) {
        free(px);
        w = width;
        h = height;
        px = (uint32_t *)calloc(size_t(w) * h, 4);
    }
};

// `rows` rows of 4-byte pixels at `pitch`; rgba: R first in memory.
inline void read_rows(Image &im, int w, int h, const void *data, ptrdiff_t pitch, bool rgba) {
    im.alloc(w, h);
    for (int y = 0; y < h; y++) {
        const uint32_t *s = (const uint32_t *)((const char *)data + pitch * y);
        uint32_t *d = im.px + size_t(y) * w;
        for (int x = 0; x < w; x++) {
            uint32_t c = s[x];
            if (rgba) c = (c & 0x0000ff00) | ((c & 0xff) << 16) | ((c >> 16) & 0xff);
            d[x] = c | 0xff000000;
        }
    }
}

inline bool write_bmp(const char *path, const Image &im) {
#pragma pack(push, 1)
    struct {
        uint16_t type;
        uint32_t size, zero, offset, hsize;
        int32_t w, h;
        uint16_t planes, bits;
        uint32_t comp, isize, xppm, yppm, used, important;
    } hd = {0x4d42, uint32_t(54 + im.w * im.h * 4), 0, 54, 40, im.w, -im.h, 1, 32, 0,
            uint32_t(im.w * im.h * 4), 0, 0, 0, 0};
#pragma pack(pop)
    FILE *f = fopen(path, "wb");
    if (!f) return false;
    fwrite(&hd, sizeof hd, 1, f);
    fwrite(im.px, 4, size_t(im.w) * im.h, f);
    return fclose(f) == 0;
}

// ---- the scene ------------------------------------------------------------

struct Vec3 { float x, y, z; };
struct Mat4 { float m[4][4]; };   // row vectors: v' = v * M, as Direct3D's fixed function

inline Mat4 mul(const Mat4 &a, const Mat4 &b) {
    Mat4 r;
    for (int i = 0; i < 4; i++)
        for (int j = 0; j < 4; j++) {
            float s = 0;
            for (int k = 0; k < 4; k++) s += a.m[i][k] * b.m[k][j];
            r.m[i][j] = s;
        }
    return r;
}

struct Vertex {
    Vec3 pos, normal;
    uint32_t color;   // the face's tint, B8G8R8A8
    float u, v;
};

inline constexpr uint32_t clear_color = 0xff203050;
inline constexpr float clear_rgba[4] = {0x20 / 255.f, 0x30 / 255.f, 0x50 / 255.f, 1};
inline constexpr int tex_size = 64;
inline Vertex vertices[24];
inline uint16_t indices[36];
inline uint32_t texels[tex_size * tex_size];   // B8G8R8A8

// Clockwise triangles seen from outside, as Direct3D's default front face.
inline void make_scene() {
    static const Vec3 n[6] = {{0, 0, -1}, {0, 0, 1}, {-1, 0, 0}, {1, 0, 0}, {0, 1, 0}, {0, -1, 0}};
    static const Vec3 right[6] = {{1, 0, 0}, {-1, 0, 0}, {0, 0, -1}, {0, 0, 1}, {1, 0, 0}, {1, 0, 0}};
    static const Vec3 up[6] = {{0, 1, 0}, {0, 1, 0}, {0, 1, 0}, {0, 1, 0}, {0, 0, 1}, {0, 0, -1}};
    static const uint32_t tint[6] = {0xffff6050, 0xff50c0ff, 0xff60e070, 0xffffd040, 0xffe070ff, 0xffffffff};
    for (int f = 0; f < 6; f++) {
        for (int k = 0; k < 4; k++) {
            float sx = (k == 0 || k == 3) ? -1.f : 1.f, sy = k < 2 ? 1.f : -1.f;
            Vertex &v = vertices[f * 4 + k];
            v.pos = {n[f].x + right[f].x * sx + up[f].x * sy, n[f].y + right[f].y * sx + up[f].y * sy,
                     n[f].z + right[f].z * sx + up[f].z * sy};
            v.normal = n[f];
            v.color = tint[f];
            v.u = sx * .5f + .5f;
            v.v = .5f - sy * .5f;
        }
        static const uint16_t q[6] = {0, 1, 2, 0, 2, 3};
        for (int k = 0; k < 6; k++) indices[f * 6 + k] = uint16_t(f * 4 + q[k]);
    }
    for (int y = 0; y < tex_size; y++)
        for (int x = 0; x < tex_size; x++) {
            bool on = ((x >> 4) ^ (y >> 4)) & 1;
            bool border = x < 3 || y < 3 || x >= tex_size - 3 || y >= tex_size - 3;
            texels[y * tex_size + x] = border ? 0xff101010 : on ? 0xffffffff : 0xff909090;
        }
}

inline uint32_t swap_rb(uint32_t c) {
    return (c & 0xff00ff00) | ((c & 0xff) << 16) | ((c >> 16) & 0xff);
}

inline Mat4 world_matrix(float a) {
    float c = cosf(a), s = sinf(a), c2 = cosf(a * .6f), s2 = sinf(a * .6f);
    Mat4 y = {{{c, 0, -s, 0}, {0, 1, 0, 0}, {s, 0, c, 0}, {0, 0, 0, 1}}};
    Mat4 x = {{{1, 0, 0, 0}, {0, c2, s2, 0}, {0, -s2, c2, 0}, {0, 0, 0, 1}}};
    return mul(y, x);
}
inline Mat4 view_matrix() {
    return {{{1, 0, 0, 0}, {0, 1, 0, 0}, {0, 0, 1, 0}, {0, 0, 5, 1}}};
}
inline Mat4 proj_matrix(int w, int h) {   // left-handed, depth 0 to 1
    const float zn = 1, zf = 20, f = 1 / tanf(.4f);
    return {{{f * h / w, 0, 0, 0}, {0, f, 0, 0}, {0, 0, zf / (zf - zn), 1}, {0, 0, -zn * zf / (zf - zn), 0}}};
}

inline constexpr Vec3 light = {-.424264f, .565685f, -.707107f};   // towards the light, unit length

// What the shaders get: rows of the matrices, then the light.
struct Constants {
    Mat4 mvp, world;
    float light[4];
};

inline Constants constants(float angle, int w, int h) {
    Constants c;
    c.world = world_matrix(angle);
    c.mvp = mul(mul(c.world, view_matrix()), proj_matrix(w, h));
    c.light[0] = light.x;
    c.light[1] = light.y;
    c.light[2] = light.z;
    c.light[3] = 0;
    return c;
}

// The lit tint of a vertex, for APIs drawing without shaders.
inline uint32_t lit_color(const Vertex &v, const Mat4 &w) {
    Vec3 n = {v.normal.x * w.m[0][0] + v.normal.y * w.m[1][0] + v.normal.z * w.m[2][0],
              v.normal.x * w.m[0][1] + v.normal.y * w.m[1][1] + v.normal.z * w.m[2][1],
              v.normal.x * w.m[0][2] + v.normal.y * w.m[1][2] + v.normal.z * w.m[2][2]};
    float d = n.x * light.x + n.y * light.y + n.z * light.z;
    float k = .3f + .7f * (d > 0 ? d : 0);
    uint32_t r = 0xff000000;
    for (int s = 0; s < 24; s += 8) r |= uint32_t(((v.color >> s) & 0xff) * k + .5f) << s;
    return r;
}

inline void software_frame(Image &im, int w, int h, float angle) {
    im.alloc(w, h);
    float *depth = (float *)malloc(sizeof(float) * w * h);
    for (int i = 0; i < w * h; i++) {
        im.px[i] = clear_color;
        depth[i] = 1;
    }
    Constants c = constants(angle, w, h);
    for (int t = 0; t < 36; t += 3) {
        float x[3], y[3], z[3], iw[3], u[3], v[3];
        uint32_t col = lit_color(vertices[indices[t]], c.world);
        for (int k = 0; k < 3; k++) {
            const Vertex &p = vertices[indices[t + k]];
            float o[4];
            for (int j = 0; j < 4; j++)
                o[j] = p.pos.x * c.mvp.m[0][j] + p.pos.y * c.mvp.m[1][j] + p.pos.z * c.mvp.m[2][j] + c.mvp.m[3][j];
            iw[k] = 1 / o[3];
            x[k] = (o[0] * iw[k] * .5f + .5f) * w;
            y[k] = (.5f - o[1] * iw[k] * .5f) * h;
            z[k] = o[2] * iw[k];
            u[k] = p.u * iw[k];
            v[k] = p.v * iw[k];
        }
        float area = (x[1] - x[0]) * (y[2] - y[0]) - (x[2] - x[0]) * (y[1] - y[0]);
        if (area <= 0) continue;   // back face
        int x0 = int(fmaxf(0, fminf(x[0], fminf(x[1], x[2])))), x1 = int(fminf(w - 1, fmaxf(x[0], fmaxf(x[1], x[2]))));
        int y0 = int(fmaxf(0, fminf(y[0], fminf(y[1], y[2])))), y1 = int(fminf(h - 1, fmaxf(y[0], fmaxf(y[1], y[2]))));
        for (int py = y0; py <= y1; py++)
            for (int px = x0; px <= x1; px++) {
                float fx = px + .5f, fy = py + .5f;
                float a = ((x[1] - fx) * (y[2] - fy) - (x[2] - fx) * (y[1] - fy)) / area;
                float b = ((x[2] - fx) * (y[0] - fy) - (x[0] - fx) * (y[2] - fy)) / area;
                float g = 1 - a - b;
                if (a < 0 || b < 0 || g < 0) continue;
                float d = a * z[0] + b * z[1] + g * z[2];
                if (d >= depth[py * w + px]) continue;
                depth[py * w + px] = d;
                float q = 1 / (a * iw[0] + b * iw[1] + g * iw[2]);
                float s = (a * u[0] + b * u[1] + g * u[2]) * q * tex_size - .5f;
                float r = (a * v[0] + b * v[1] + g * v[2]) * q * tex_size - .5f;
                int s0 = int(floorf(s)), r0 = int(floorf(r));
                float sf = s - s0, rf = r - r0;
                auto texel = [](int i, int j) {
                    i = i < 0 ? 0 : i >= tex_size ? tex_size - 1 : i;
                    j = j < 0 ? 0 : j >= tex_size ? tex_size - 1 : j;
                    return float(texels[j * tex_size + i] & 0xff);   // the texture is grey
                };
                float grey = (texel(s0, r0) * (1 - sf) + texel(s0 + 1, r0) * sf) * (1 - rf) +
                             (texel(s0, r0 + 1) * (1 - sf) + texel(s0 + 1, r0 + 1) * sf) * rf;
                uint32_t out = 0xff000000;
                for (int k = 0; k < 24; k += 8) out |= uint32_t(((col >> k) & 0xff) * grey / 255 + .5f) << k;
                im.px[py * w + px] = out;
            }
    }
    free(depth);
}

// Pixels further than 24 of 255 from the reference in some channel, in percent.
inline double mismatch(const Image &a, const Image &b) {
    int bad = 0;
    for (int i = 0; i < a.w * a.h; i++)
        for (int k = 0; k < 24; k += 8)
            if (abs(int((a.px[i] >> k) & 0xff) - int((b.px[i] >> k) & 0xff)) > 24) {
                bad++;
                break;
            }
    return 100.0 * bad / (a.w * a.h);
}

// ---- the frame loop -------------------------------------------------------

// draw(angle, shot): draw and present one frame; fill *shot first if not null.
template <typename Draw>
int run(Draw draw) {
    Image shot;
    int n = 0;
    float angle = 0;
    QueryPerformanceCounter(&t_start);
    t_title = t_start;
    double limit = opt.seconds;
    for (;; n++) {
        pump();
        if (opt.frames) {
            if (n == opt.frames) break;
        } else if (quit || (limit > 0 && since(t_start) >= limit)) {
            break;
        }
        bool last = opt.frames && n == opt.frames - 1;
        // The last frame is the same picture for every N.
        angle = opt.frames ? .75f - (opt.frames - 1 - n) * .03f : float(.75 + since(t_start) * .9);
        draw(angle, last ? &shot : nullptr);
        if (opt.frames && (n < 3 || last || (n + 1) % 10 == 0)) say("frame %d ok", n + 1);
        title_frames++;
        double dt = since(t_title);
        if (!opt.frames && dt >= 1) {
            char b[160];
            snprintf(b, sizeof b, "%s - %.1f fps", name, title_frames / dt);
            SetWindowTextA(window, b);
            if (opt.flag("--log-fps")) say("fps %.1f", title_frames / dt);
            title_frames = 0;
            QueryPerformanceCounter(&t_title);
        }
    }
    double t = since(t_start);
    say("fps %.1f (%d frames in %.2f s)", n / (t > 0 ? t : 1), n, t);
    if (opt.frames) {
        if (!shot.px) fail("the last frame was not read back");
        if (opt.dump) {
            if (!write_bmp(opt.dump, shot)) fail("cannot write %s", opt.dump);
            say("wrote %s", opt.dump);
        }
        if (opt.check) {
            Image ref;
            software_frame(ref, shot.w, shot.h, angle);
            double m = mismatch(shot, ref);
            say("check: %.2f%% of pixels differ (limit 2%%)", m);
            if (m > 2) {
                if (opt.dump) {
                    char b[600];
                    snprintf(b, sizeof b, "%s.ref.bmp", opt.dump);
                    write_bmp(b, ref);
                }
                fail("wrong picture");
            }
        }
    }
    say("PASS");
    return 0;
}

}   // namespace kwt
