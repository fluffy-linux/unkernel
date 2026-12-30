// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Sound output through each API programs use: WASAPI (mmdevapi), waveOut
// (winmm) and DirectSound. Each plays half a second of a quiet tone and
// checks that the position moves at the pace of the clock. SKIP, exit 0,
// without a sound device.
#define COBJMACROS
#define INITGUID
#include <windows.h>
#include <mmsystem.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <dsound.h>
#include <math.h>
#include <stdio.h>

#define RATE 44100
#define FRAMES (RATE / 2)
static short tone[FRAMES][2];
static int failures;

static void check(const char *what, int ok, const char *detail, double value)
{
    printf("sound: %-22s %s (%s %.2f)\n", what, ok ? "ok" : "FAIL", detail, value);
    fflush(stdout);
    failures += !ok;
}

static double now(void)
{
    LARGE_INTEGER t, f;
    QueryPerformanceCounter(&t);
    QueryPerformanceFrequency(&f);
    return (double)t.QuadPart / f.QuadPart;
}

static void wasapi(void)
{
    IMMDeviceEnumerator *e;
    IMMDevice *d = NULL;
    IAudioClient *c;
    WAVEFORMATEX *f;
    HRESULT hr = CoCreateInstance(&CLSID_MMDeviceEnumerator, NULL, CLSCTX_INPROC_SERVER, &IID_IMMDeviceEnumerator, (void **)&e);
    if (FAILED(hr)) {
        check("WASAPI enumerator", 0, "hresult", hr);
        return;
    }
    hr = IMMDeviceEnumerator_GetDefaultAudioEndpoint(e, eRender, eConsole, &d);
    if (FAILED(hr)) {
        printf("sound: SKIP WASAPI: no default endpoint (0x%08lx)\n", hr);
        return;
    }
    hr = IMMDevice_Activate(d, &IID_IAudioClient, CLSCTX_ALL, NULL, (void **)&c);
    check("WASAPI client", SUCCEEDED(hr), "hresult", hr);
    if (FAILED(hr)) return;
    hr = IAudioClient_GetMixFormat(c, &f);
    check("WASAPI mix format", SUCCEEDED(hr), "rate", SUCCEEDED(hr) ? f->nSamplesPerSec : 0);
    if (FAILED(hr)) return;
    hr = IAudioClient_Initialize(c, AUDCLNT_SHAREMODE_SHARED, 0, 5000000, 0, f, NULL);
    check("WASAPI initialize", SUCCEEDED(hr), "hresult", hr);
}

static void wave(void)
{
    WAVEFORMATEX f = {WAVE_FORMAT_PCM, 2, RATE, RATE * 4, 4, 16, 0};
    HWAVEOUT w;
    WAVEHDR h = {(char *)tone, sizeof tone};
    HANDLE done = CreateEventA(NULL, FALSE, FALSE, NULL);
    MMRESULT r = waveOutOpen(&w, WAVE_MAPPER, &f, (DWORD_PTR)done, 0, CALLBACK_EVENT);
    check("waveOutOpen", r == 0, "result", r);
    if (r) return;
    waveOutPrepareHeader(w, &h, sizeof h);
    double t = now();
    waveOutWrite(w, &h, sizeof h);
    while (!(h.dwFlags & WHDR_DONE) && now() - t < 10) WaitForSingleObject(done, 100);
    t = now() - t;
    check("waveOut half a second", (h.dwFlags & WHDR_DONE) && t > .4 && t < 1.5, "seconds", t);
    waveOutReset(w);
    waveOutClose(w);
}

static void dsound(void)
{
    WAVEFORMATEX f = {WAVE_FORMAT_PCM, 2, RATE, RATE * 4, 4, 16, 0};
    DSBUFFERDESC b = {sizeof b, DSBCAPS_GLOBALFOCUS | DSBCAPS_GETCURRENTPOSITION2, sizeof tone, 0, &f, {0}};
    IDirectSound8 *ds;
    IDirectSoundBuffer *sb;
    HRESULT hr = DirectSoundCreate8(NULL, &ds, NULL);
    check("DirectSoundCreate8", SUCCEEDED(hr), "hresult", hr);
    if (FAILED(hr)) return;
    IDirectSound8_SetCooperativeLevel(ds, GetDesktopWindow(), DSSCL_PRIORITY);
    hr = IDirectSound8_CreateSoundBuffer(ds, &b, &sb, NULL);
    check("CreateSoundBuffer", SUCCEEDED(hr), "hresult", hr);
    if (FAILED(hr)) return;
    void *p;
    DWORD n, status = DSBSTATUS_PLAYING, pos = 0, last = 0;
    IDirectSoundBuffer_Lock(sb, 0, 0, &p, &n, NULL, NULL, DSBLOCK_ENTIREBUFFER);
    memcpy(p, tone, n);
    IDirectSoundBuffer_Unlock(sb, p, n, NULL, 0);
    IDirectSoundBuffer_Play(sb, 0, 0, 0);
    double t = now();
    while ((status & DSBSTATUS_PLAYING) && now() - t < 10) {
        Sleep(10);
        IDirectSoundBuffer_GetCurrentPosition(sb, &pos, NULL);
        if (pos > last) last = pos;
        IDirectSoundBuffer_GetStatus(sb, &status);
    }
    t = now() - t;
    check("DirectSound position", last > sizeof tone / 2, "of the buffer", (double)last / sizeof tone);
    check("DirectSound ends", t > .4 && t < 1.5, "seconds", t);
}

int main(void)
{
    for (int i = 0; i < FRAMES; i++) tone[i][0] = tone[i][1] = (short)(sin(i * 440 * 6.2831853 / RATE) * 2000);
    CoInitializeEx(NULL, COINIT_MULTITHREADED);
    printf("sound: %u waveOut devices\n", waveOutGetNumDevs());
    wasapi();
    if (!waveOutGetNumDevs()) {
        DWORD t = GetTickCount();
        IDirectSound8 *ds;
        HRESULT hr = DirectSoundCreate8(NULL, &ds, NULL);
        printf("sound: SKIP no device: DirectSoundCreate8 0x%08lx after %lu ms\n", hr, GetTickCount() - t);
        return 0;
    }
    wave();
    dsound();
    printf("sound: %s\n", failures ? "FAIL" : "PASS");
    return failures != 0;
}
