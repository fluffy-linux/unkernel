// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube on OpenGL through opengl32.dll, for comparison with the Direct3D
// ones: OpenGL 1.1 fixed function, lit on the CPU.
#include "../common/kwt.h"
#include <GL/gl.h>
using namespace kwt;

int main(int argc, char **argv) {
    parse(argc, argv, "cubegl");
    make_scene();
    HWND h = open_window("cubegl (OpenGL)");
    HDC dc = GetDC(h);
    PIXELFORMATDESCRIPTOR pf = {};
    pf.nSize = sizeof pf;
    pf.nVersion = 1;
    pf.dwFlags = PFD_DRAW_TO_WINDOW | PFD_SUPPORT_OPENGL | PFD_DOUBLEBUFFER;
    pf.iPixelType = PFD_TYPE_RGBA;
    pf.cColorBits = 24;
    pf.cDepthBits = 24;
    int fmt = ChoosePixelFormat(dc, &pf);
    if (!fmt || !SetPixelFormat(dc, fmt, &pf)) fail("SetPixelFormat %d: %lu", fmt, GetLastError());
    HGLRC rc = wglCreateContext(dc);
    if (!rc || !wglMakeCurrent(dc, rc)) fail("wglMakeCurrent: %lu", GetLastError());
    say("vendor \"%s\", renderer \"%s\", version \"%s\"", (const char *)glGetString(GL_VENDOR), (const char *)glGetString(GL_RENDERER), (const char *)glGetString(GL_VERSION));
    if (auto interval = (BOOL(WINAPI *)(int))(void *)wglGetProcAddress("wglSwapIntervalEXT")) interval(opt.vsync);
    static uint32_t rgba[tex_size * tex_size];
    for (int i = 0; i < tex_size * tex_size; i++) rgba[i] = swap_rb(texels[i]);
    GLuint t;
    glGenTextures(1, &t);
    glBindTexture(GL_TEXTURE_2D, t);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MIN_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_MAG_FILTER, GL_LINEAR);
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_S, 0x812f);   // GL_CLAMP_TO_EDGE
    glTexParameteri(GL_TEXTURE_2D, GL_TEXTURE_WRAP_T, 0x812f);
    glTexImage2D(GL_TEXTURE_2D, 0, GL_RGBA, tex_size, tex_size, 0, GL_RGBA, GL_UNSIGNED_BYTE, rgba);
    glEnable(GL_TEXTURE_2D);
    glEnable(GL_DEPTH_TEST);
    glEnable(GL_CULL_FACE);
    glFrontFace(GL_CW);

    return run([&](float angle, Image *shot) {
        int w = opt.width, ht = opt.height;
        Constants c = constants(angle, w, ht);
        Mat4 depth = {{{1, 0, 0, 0}, {0, 1, 0, 0}, {0, 0, 2, 0}, {0, 0, -1, 1}}};   // depth 0..1 to -1..1
        Mat4 m = mul(c.mvp, depth);
        static uint32_t col[24];
        for (int i = 0; i < 24; i++) col[i] = swap_rb(lit_color(vertices[i], c.world));
        glViewport(0, 0, w, ht);
        glClearColor(clear_rgba[0], clear_rgba[1], clear_rgba[2], 1);
        glClear(GL_COLOR_BUFFER_BIT | GL_DEPTH_BUFFER_BIT);
        glMatrixMode(GL_PROJECTION);
        glLoadMatrixf(&m.m[0][0]);
        glEnableClientState(GL_VERTEX_ARRAY);
        glEnableClientState(GL_COLOR_ARRAY);
        glEnableClientState(GL_TEXTURE_COORD_ARRAY);
        glVertexPointer(3, GL_FLOAT, sizeof(Vertex), &vertices[0].pos);
        glTexCoordPointer(2, GL_FLOAT, sizeof(Vertex), &vertices[0].u);
        glColorPointer(4, GL_UNSIGNED_BYTE, 0, col);
        glDrawElements(GL_TRIANGLES, 36, GL_UNSIGNED_SHORT, indices);
        if (GLenum e = glGetError()) fail("glGetError: 0x%x", e);
        if (shot) {
            char *p = (char *)malloc(size_t(w) * ht * 4);
            glPixelStorei(GL_PACK_ALIGNMENT, 1);
            glReadPixels(0, 0, w, ht, GL_RGBA, GL_UNSIGNED_BYTE, p);
            read_rows(*shot, w, ht, p + size_t(ht - 1) * w * 4, -ptrdiff_t(w) * 4, true);
            free(p);
        }
        if (!SwapBuffers(dc)) fail("SwapBuffers: %lu", GetLastError());
    });
}
