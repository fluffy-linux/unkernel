<!-- SPDX-License-Identifier: GPL-2.0-or-later -->
<!-- Copyright (C) 2026 Pooya Parsa <pooya@pi0.io> -->

# Windows test programs

What to run under the guest's Wines, from "does a process start" to real games.
The binaries are in `vendor/wine-tests/` (not in git, 194 MB); paths below are
relative to it, `ARCH` is `i686`, `x86_64` or `aarch64`.

```sh
test/wine/apps/build.sh [ARCH...]     # sanity, d3d, probes (seconds)
test/wine/apps/build-winetest.sh      # Wine's own Direct3D tests (minutes)
test/wine/apps/fetch.sh [NAME...]     # third-party programs, pinned by sha256
test/wine/apps/build-apps.sh          # Dear ImGui and vkd3d demos from source
test/wine/apps/host-matrix.sh         # all of ours on this machine's Wine
test/wine/apps/host.sh RENDERER program.exe [args]    # one of them
OTHER=1 test/wine/apps/host.sh ...    # downloaded programs: as another user
```

Shaders are precompiled (`shaders/bytecode/`, rebuilt by `shaders.sh`), so
only `hlslrt`, Wine's `d3dcompiler_*` tests, the ImGui demos and `elevated`
need a shader compiler DLL. Nothing needs vcruntime (ours are static) or the
network.

## Reference runs

Measured 2026-12-30 with Wine 11.23 Staging (wow64, not the guest's 11.0) on an
AMD RX 9070 XT, Mesa 26.3.2:

- `gl`: wined3d on OpenGL (radeonsi); `vk`: wined3d on Vulkan (RADV). Direct3D
  12 is Wine's own vkd3d on RADV in both.
- `dxvk`: DXVK 3.2.1 and vkd3d-proton 3.2 on RADV. Our programs were also run
  this way on lavapipe (`KW_GPU=lvp`).

**aarch64 programs have no host run**: this machine is x86-64. They come from
the same sources and pass in the guest what the x86-64 ones do.

A failure listed here is the upstream translator's own, on a real GPU: not a
gap of the guest. Anything else that fails in the guest is worth a look.

## Sanity (`sanity/ARCH/`)

Ours, GPL-2.0-or-later, i686 + x86_64 + aarch64, 9 to 290 KB, under a second.
Each ends with `NAME: PASS` and exits 0, or `FAIL` and 1. Verified in all three
modes, i686 and x86_64.

| Program | Tests |
| --- | --- |
| `hello.exe` | process start, stdout, arguments, version |
| `threads.exe` | threads, critical sections, events, TLS, interlocked operations |
| `files.exe` | file I/O, directories, mappings |
| `seh.exe` | SEH and C++ exceptions, guard pages (large: static libc++) |
| `sound.exe` | WASAPI, waveOut and DirectSound at once, positions against the clock; skips without a sound device (guest only, not run on the host) |
| `x87.exe` | the x87 functions give their values and keep the callee-saved registers | `x87: PASS` |
| `exit.exe` | the process ends although its threads are busy (a timeout is the failure) | `exit: PASS` |
| `gdi.exe --frames 5` | window, message loop, GDI drawing, read back. No `--frames`: stays open |

## One cube per API (`d3d/ARCH/`)

Ours, GPL-2.0-or-later, i686 + x86_64 + aarch64, 27 to 47 KB. The same textured,
lit cube through each API; a software renderer in the program draws it again
and compares, so no reference file is needed.

Headless: `cube11.exe --frames 60 [--dump out.bmp]`. Expected, exit 0:

```
cube11: frame 1 ok
...
cube11: check: 0.00% of pixels differ (limit 2%)
cube11: PASS
```

Exit 1 is a wrong picture or a failed call (named; `out.bmp.ref.bmp` is what it
should be), 2 bad usage. The last frame is the same whatever N is and looks
like [cube-reference.png](cube-reference.png) in every API at the default
640x480. Without `--frames` it runs until closed and shows the frame rate in
the title. `--help` lists the rest (`--size`, `--vsync`, `--seconds`,
`--log-fps`). On the host 60 frames take well under a second.

| Program | API, level | gl | vk | dxvk |
| --- | --- | --- | --- | --- |
| `cubedd.exe` | DirectDraw 7 + Direct3D 7, fixed function | ok | ok | ok (wined3d) |
| `cube8.exe` | Direct3D 8, fixed function | i686 ok (1) | i686 ok (1) | ok |
| `cube9.exe` | Direct3D 9, SM 2 | ok | ok | ok |
| `cube9.exe --sm3`, `--ff`, `--ex` | SM 3, fixed function, 9Ex | ok | ok | ok |
| `cube10.exe` | Direct3D 10, SM 4 | ok | ok | ok |
| `cube11.exe` | Direct3D 11, the highest level offered | ok | ok | ok |
| `cube11.exe --flip` | flip-model swapchain | ok | ok | ok |
| `cube11.exe --fl 9_1` | level 9_1 | **fails** (2) | **fails** (2) | ok |
| `cube12.exe` | Direct3D 12, SM 5.1 DXBC | ok | ok | ok |
| `cube12.exe --dxil` | SM 6.0 DXIL | ok | ok | ok |
| `cubegl.exe` | OpenGL, WGL | ok | ok | ok (host GL) |
| `cubevk.exe` | Vulkan 1.0, `VK_KHR_win32_surface` | ok | ok | ok |

1. x86_64: `FAIL no d3d8.dll`. Wine has no 64-bit d3d8; DXVK does.
2. Blank cube, 29% (gl) or 36% (vk) of pixels: wined3d ignores the constant
   table of level 9 shaders.

## Probes (`probes/ARCH/`)

Ours, GPL-2.0-or-later, i686 + x86_64 + aarch64, 15 to 380 KB, a few seconds.
One line per test, `PASS`, `FAIL why` or `SKIP why` (a missing optional
capability), then a summary; exit 1 if any failed. `--list`; `--only A,B`;
`--isolate` runs each test in a process of its own, for when one crashes or
hangs. Offscreen, except `modes` and `present_and_reset`.

| Program | Covers | gl | vk | dxvk |
| --- | --- | --- | --- | --- |
| `probe9.exe` | caps, formats, DXT, SM 1.1 to 3, fixed function, fog, MSAA, MRT, queries, reset | all pass | 6 fail (a) | all pass |
| `probe11.exe` | levels, formats, BC1 to 7, MSAA, instancing, MRT, compute, UAV, GS, stream output, tessellation, queries, indirect | 1 fails (b) | 2 fail (c) | all pass |
| `probe12.exe` | heaps, root signatures, compute, indirect, bundles, render passes, PSO cache, queries, SM 6 | 4 fail (d) | 4 fail (d) | all pass |
| `modes.exe` | swap effects, resize, fullscreen, mode changes, intervals | all pass | i686 passes, x86_64 crashes or hangs | all pass |
| `hlslrt.exe` | HLSL compiled at run time with `d3dcompiler_47.dll` | all pass | all pass | all pass |

- (a) `ff_diffuse ff_fog msaa4_resolve srgb autogen_mips query_occlusion_event`
- (b) `sample_mask`; (c) `sampler_border sampler_border_linear`
- (d) `execute_indirect_draws bundle cached_pipeline render_pass`: Wine's vkd3d
- `predication` skips everywhere: DXVK and wined3d both ignore
  `SetPredication`. wined3d also skips `logic_op`, `uav_typed_load_rgba8` and
  `shader_doubles`, Wine's vkd3d `compute_native16`, and `probe9`
  `present_and_reset`, unless run alone with `--only`.
- Geometry shaders, tessellation and stream output have no WebGPU equivalent:
  expect `probe11`'s tests of those to fail or skip on kwvk.

### Wine's conformance tests (`probes/ARCH/winetest/`)

From the wine-11.0 sources, LGPL-2.1-or-later, i686 + x86_64 + aarch64, 8 to 11 MB
per architecture. `d3d11_test.exe d3d11` runs one unit; the last line has the
totals; the exit code is the number of failures. Tests / failures in `gl` mode,
each under a minute on the host (Wine 11.23 there, so a few are version
differences):

| Unit | i686 | x86_64 |
| --- | --- | --- |
| `d3d8_test.exe device` | 56925 / 0 | no summary, exit 53 |
| `d3d8_test.exe stateblock` | 9283 / 0 | no summary, exit 53 |
| `d3d8_test.exe visual` | 144170 / 9 | no summary, exit 53 |
| `d3d9_test.exe d3d9ex` | 2839 / 0 | 2839 / 0 |
| `d3d9_test.exe device` | 60658 / 0 | 160740 / 0 |
| `d3d9_test.exe stateblock` | 14738 / 0 | 14738 / 0 |
| `d3d9_test.exe visual` | 211266 / 58 | 211266 / 58 |
| `d3d10core_test.exe d3d10core` | 195831 / 5 | 195863 / 9 |
| `d3d11_test.exe d3d11` | 562460 / 50 | 562492 / 54 |
| `d3d12_test.exe d3d12` | 671 / 0 | 671 / 0 |
| `ddraw_test.exe d3d` | 2504 / 3 | 2504 / 3 |
| `ddraw_test.exe ddraw1` | 23357 / 2 | 23357 / 2 |
| `ddraw_test.exe ddraw2` | 25935 / 2 | 25935 / 2 |
| `ddraw_test.exe ddraw4` | 29088 / 0 | 29088 / 0 |
| `ddraw_test.exe ddraw7` | 33539 / 0 | 33152 / 0 |
| `ddraw_test.exe ddrawmodes` | 1764 / 0 | 1764 / 0 |
| `ddraw_test.exe dsurface` | 1199 / 9 | 1199 / 9 |
| `ddraw_test.exe refcount` | 96 / 0 | 96 / 0 |
| `ddraw_test.exe visual` | 294 / 2 | 294 / 2 |
| `dxgi_test.exe dxgi` | 19070 / 34 | 19106 / 34 |
| `d3dcompiler_43_test.exe hlsl_d3d9` | 1382 / 1 | 1382 / 1 |
| `d3dcompiler_43_test.exe hlsl_d3d11` | 1059 / 0 | 1059 / 0 |
| `d3dcompiler_47_test.exe hlsl_d3d9` | 1447 / 1 | 1447 / 1 |
| `d3dcompiler_47_test.exe hlsl_d3d11` | 1064 / 0 | 1064 / 0 |
| `d3dcompiler_47_test.exe reflection` | 1348 / 0 | 1348 / 0 |

`d3d8` x86_64 cannot start without a 64-bit d3d8.dll. In the guest start with `d3d9
stateblock`, `d3d12 d3d12` and `ddraw refcount`: short, and clean on the host. The
`visual` and `d3d11` units draw hundreds of thousands of pixels; expect them to be
slow.

## Applications (`apps/`)

"Verified" is a look at a screenshot under host Wine, not a pixel comparison.
None exits by itself unless said, so stop it after some seconds (the guest's
`timeout`; exit 124 is then the good result).

| Program | Arch | API | Size | Source, licence | gl | dxvk | Why |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `imgui/ARCH/imgui-{dx9,dx10,dx11,dx12,opengl3}.exe` | all three | as named | 1.3 to 1.6 MB each | [Dear ImGui](https://github.com/ocornut/imgui) 1.93.1, MIT | i686, x86_64 ok | i686, x86_64 ok | familiar, interactive, text; compiles HLSL (not dx9) |
| `vkd3d-demos/ARCH/vkd3d-{gears,triangle}.exe` | all three | D3D12 | 30, 62 KB | [vkd3d](https://gitlab.winehq.org/wine/vkd3d) 1.17, LGPL-2.1-or-later (gears MIT) | i686 ok; x86_64 triangle ok | i686, x86_64 ok | smallest real D3D12 |
| `vkd3d-demos/ARCH/vkd3d-teapot.exe` | all three | D3D12, **tessellation** | 78 KB | same | i686 ok | i686, x86_64 ok | needs hull and domain shaders: not on kwvk |
| `chocolate-doom/{i686,x86_64}/` | two | SDL2: D3D9, D3D11, D3D12, GL | 65 MB with data | [Chocolate Doom](https://www.chocolate-doom.org) 3.1.0 / 3.1.1, GPL-2.0; Freedoom 0.13.0, BSD | ok, D3D12 falls back | ok | recognisable, light on the GPU |
| `fteqw/{i686/fteqw,x86_64/fteqw64}.exe` | two | D3D9, D3D11, GL, Vulkan | 63 MB with data | [FTEQW](https://github.com/fte-team/fteqw) 2025-09-27, GPL-2.0; LibreQuake 0.09-beta lite, BSD | i686 ok, all four | ok, all four | one scene through four APIs |
| `irrlicht/irrlicht-1.8.5/bin/Win32-VisualStudio/*.exe` | i686 | D3D9, GL | 15 MB | [Irrlicht](https://irrlicht.sourceforge.io) 1.8.5, zlib | ok | ok | 2000s engine: fixed function, SM 1 to 2, occlusion queries |
| `fr08/i686/fr08v101.exe` | i686 | D3D8 | 64 KB | [fr-08: .the .product](https://files.scene.org/view/demos/groups/farb-rausch/fr08_final.zip), free to pass on unmodified | ok | ok | the famous 64k intro |
| `kkrieger/i686/pno0001.exe` | i686 | D3D9, SM 1.x | 96 KB | [.kkrieger beta](https://files.scene.org/view/demos/groups/farb-rausch/kkrieger-beta.zip), freeware, free to pass on unmodified | ok | **crashes** | a 96 KB shooter |
| `chaostheory/i686/chaostheory.exe` | i686 | D3D9 | 64 KB | [Conspiracy: Chaos Theory](https://conspiracy.hu), no licence text | ok | ok | 64k intro |
| `debris/i686/fr-041_debris.exe` | i686 | D3D9, SM 2 | 177 KB | [fr-041: debris.](https://files.scene.org/view/parties/2007/breakpoint07/demo/fr-041_debris.zip), no licence text | **crashes** | ok | heavy D3D9 |
| `elevated/i686/elevated_1280_720.exe` | i686 | D3D9, SM 3 | 4 KB | [Elevated](https://files.scene.org/view/parties/2009/breakpoint09/in4k/rgba_tbc_elevated_2016.zip), no licence text | starts (white fade seen) | ok | the famous 4k; very heavy shaders |
| `fermi/i686/hg_1280x720.exe` | i686 | D3D | 64 KB | [Fermi paradox](https://files.scene.org/view/parties/2016/revision16/pc_64k_intro/hg_fermi-paradox-20161105.zip), no licence text | ok | ok | modern 64k intro, heavy shaders |

Do not publish the programs with no licence text on a page or in an image:
fetch them.

How to run them:

- **ImGui**: `KW_FRAMES=100` in the environment draws 100 frames, prints
  `imgui: 100 frames in 1.7 s, fps 60` (vsync) and `imgui: PASS`, exits 0.
- **Chocolate Doom**, in its directory:
  `chocolate-doom.exe -iwad ..\data\freedoom1.wad -window -geometry 640x480 -warp 1 1`;
  `SDL_RENDER_DRIVER` is `direct3d`, `direct3d11`, `opengl` or, on x86_64,
  `direct3d12`. **SDL falls back in silence**: with Wine's own d3d12 it drops
  `direct3d12` for Direct3D 9, so check with `WINEDEBUG=+loaddll`.
  `-timedemo demo1` prints `timed 7117 gametics in N realtics (F fps)`, then
  waits in a message box: stop it. Host: 3400 fps.
- **FTE**, in its directory:
  `fteqw.exe -basedir ..\data\lite -window -width 640 -height 480 +set vid_renderer d3d9 +set pkg_autoupdate 0 +map lq_e0m1`
  (`d3d9`, `d3d11`, `gl`, `vk`; without `pkg_autoupdate 0` it opens a question
  about updates). The console names the renderer in use.
  `-condebug +set log_enable 1 +timedemo demo1` writes `4528 frames N seconds F fps`
  to `data/lite/fte/qconsole.log`. Host: 5000 fps, d3d9.
- **Irrlicht**, in its directory: examples ask on the console for a driver;
  `a` is OpenGL, `b` Direct3D 9 (this DLL has no Direct3D 8). `echo b | 02.Quake3Map.exe`.
  Seen working: `02.Quake3Map`, `12.TerrainRendering`, `26.OcclusionQuery`,
  `10.Shaders` (which asks a second question: `printf 'b\ny\n'`).
  `08.SpecialFx` asks about shadows first (`y`, then `b`); not seen working.
- **Demoscene**: they need a sound device. Without one `fr08` and
  `kkrieger` crash at once; `host.sh` has `AUDIO=1` for a null one. `fr08`,
  `chaostheory` and `debris` open a dialog, Return starts them; `kkrieger`
  computes its textures for some seconds first. All go fullscreen.
- `kkrieger` on DXVK 3.2.1 (3 of 3 runs with sound) and `debris` on wined3d GL
  (4 of 4) crash on the host too. The cause is not known.
