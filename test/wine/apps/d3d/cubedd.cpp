// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// The cube in software, shown with DirectDraw 7: an offscreen surface blitted
// to the primary one, as 1990s programs draw.
#include "../common/kwt.h"
#include <ddraw.h>
using namespace kwt;

int main(int argc, char **argv) {
    parse(argc, argv, "cubedd");
    make_scene();
    HWND h = open_window("cubedd (DirectDraw 7)");
    IDirectDraw7 *dd;
    KWT_HR(DirectDrawCreateEx(nullptr, (void **)&dd, IID_IDirectDraw7, nullptr));
    KWT_HR(dd->SetCooperativeLevel(h, DDSCL_NORMAL));
    DDDEVICEIDENTIFIER2 id;
    KWT_HR(dd->GetDeviceIdentifier(&id, 0));
    say("device \"%s\" driver %s", id.szDescription, id.szDriver);
    DDSURFACEDESC2 sd = {};
    sd.dwSize = sizeof sd;
    sd.dwFlags = DDSD_CAPS;
    sd.ddsCaps.dwCaps = DDSCAPS_PRIMARYSURFACE;
    IDirectDrawSurface7 *primary, *off;
    KWT_HR(dd->CreateSurface(&sd, &primary, nullptr));
    IDirectDrawClipper *clip;
    KWT_HR(dd->CreateClipper(0, &clip, nullptr));
    KWT_HR(clip->SetHWnd(0, h));
    KWT_HR(primary->SetClipper(clip));
    sd.dwFlags = DDSD_CAPS | DDSD_WIDTH | DDSD_HEIGHT | DDSD_PIXELFORMAT;
    sd.ddsCaps.dwCaps = DDSCAPS_OFFSCREENPLAIN;
    sd.dwWidth = opt.width;
    sd.dwHeight = opt.height;
    sd.ddpfPixelFormat = {sizeof(DDPIXELFORMAT), DDPF_RGB, 0, {32}, {0xff0000}, {0xff00}, {0xff}, {0}};
    KWT_HR(dd->CreateSurface(&sd, &off, nullptr));
    Image im;
    return run([&](float angle, Image *shot) {
        software_frame(im, opt.width, opt.height, angle);
        DDSURFACEDESC2 l = {};
        l.dwSize = sizeof l;
        KWT_HR(off->Lock(nullptr, &l, DDLOCK_WAIT | DDLOCK_WRITEONLY, nullptr));
        for (int y = 0; y < im.h; y++) memcpy((char *)l.lpSurface + y * l.lPitch, im.px + y * im.w, im.w * 4);
        KWT_HR(off->Unlock(nullptr));
        if (shot) {
            KWT_HR(off->Lock(nullptr, &l, DDLOCK_WAIT | DDLOCK_READONLY, nullptr));
            read_rows(*shot, im.w, im.h, l.lpSurface, l.lPitch, false);
            KWT_HR(off->Unlock(nullptr));
        }
        RECT r;
        GetClientRect(h, &r);
        MapWindowPoints(h, nullptr, (POINT *)&r, 2);
        KWT_HR(primary->Blt(&r, off, nullptr, DDBLT_WAIT, nullptr));
    });
}
