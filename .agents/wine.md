# Wine and Direct3D in the guest

Wine runs Windows programs in the Debian guest, in six flavours. Direct3D
goes through wined3d on guest GL (gl.md), or DXVK, vkd3d and vkd3d-proton on
guest Vulkan (vk.md). State as of 2026-12-30. Everything here was run unless
it says "inferred". Not tried: SMP, Wine on Alpine, SwiftShader.

## Setup

| Flavour | Wine | Runs | CPU path |
| --- | --- | --- | --- |
| `debian-arm64` | Debian's 10.0 | arm64 PE only | A64 |
| `wow64` | 11.0 x86-64, new WoW64 | x86-64, i386 PE | x86 front end, 64-bit processes only |
| `amd64` | 11.0 x86-64 + i386, classic WoW64 | x86-64, i386 PE | x86 front end, both modes |
| `i386` | 11.0 i386 | i386 PE | x86 front end, i386 |
| `proton-x86_64` | GE-Proton11-20 x86-64 | x86-64, i386 PE | x86 front end |
| `proton-arm64` | GE-Proton11-20 arm64 with FEX | arm64, x86-64, i386 PE | A64: Wine is arm64 code, FEX translates the program |

`test/wine/pins.sh` pins every download (kept in `vendor/downloads/wine/`),
with DXVK 1.10.3, 2.7.1 and 3.2.1 (`dxvk-1` to `dxvk-3`) and vkd3d-proton 3.2.

```sh
kernel/build.sh kernel && kernel/build.sh base && kernel/build.sh distro debian
vk/icd/build.sh x86_64 && vk/icd/build.sh i386  # also done by the image build
gl/wasm/build.sh                  # needs meson, ninja and python3-pyyaml
test/wine/pe/build.sh             # the probes, vendor/build/wine/pe/
test/wine/opt-disk.sh             # wine-opt.ext4, label kwwine: the Wines and DXVKs
node test/wine/disk.mjs --prefixes   # wine-data.img: libraries and a prefix each (6 min)
```

In a guest, `setup.sh FLAVOUR...` (root) does what `disk.mjs` does; it takes
the disk labelled `kwwine`, or downloads the pins. Then:

- `kw-wine FLAVOUR prog.exe` runs a program in `~/.kw-wine/FLAVOUR`;
  `. kw-wine-env FLAVOUR` sets the shell up for `wine`.
- `kw-dxvk FLAVOUR wined3d|dxvk-1|dxvk-2|dxvk-3|vkd3d-proton` picks the
  Direct3D DLLs of the prefix.
- Use `wine wineboot`, never `wineboot`: with Proton first in PATH the bare
  name can still be Debian's arm64 script, which breaks the prefix
  (kernel32, c000007b).
- A Proton prefix is a copy of its `default_pfx`, as Valve's script makes it.
- `kw-wine-env` works around virgl gaps 5 and 6 below when
  `GALLIUM_DRIVER=virpipe` or `KW_WINE_VIRGL=1`: it overrides Mesa's GL
  version (3.3 compatibility, GLSL 3.30), hides
  `GL_ARB_texture_multisample` and shows `GL_ARB_framebuffer_sRGB`.
- With `LIBGL_ALWAYS_SOFTWARE=1` (the vtest link) Wine 11 needs GLX: `wine reg
  add 'HKCU\Software\Wine\X11 Driver' /v UseEGL /d N /f`; gap 8.

- **Sound**: the guest's card (kwsnd, there when the host plays sound, as
  the page does) takes one stream, and Wine opens one per program and API:
  the second got "device in use". `kw-wine-env` writes an ALSA configuration
  with dmix (`ALSA_CONFIG_PATH`); WASAPI, waveOut and DirectSound then play
  together. `KW_WINE_SOUND=null` gives a guest without a card a null device,
  about three times faster than real time; `=0` leaves ALSA alone.
- **FEX** (`proton-arm64`, x86 programs) gets what Proton's launcher gives it:
  `FEX_APP_CONFIG_LOCATION`, whose `Config.json` does x87 at double precision,
  and `FEX_DISKCACHE=1`. Without the first, x87 is 80-bit softfloat: 32-bit
  Chocolate Doom's sounds and a 1000-tic demo took 132 s, now 21 s
  (`wow64`: 21 s). With the cache a small 32-bit program starts in about
  150 ms the second time, else 600. `FEX_X87REDUCEDPRECISION=0` for a program
  that needs the 80 bits (64-bit integers copied through x87).
- `wine_fix` (`pins.sh`) repairs that FEX when it is unpacked: its x87
  handlers of `fsin`, `fcos`, `fptan`, `fpatan`, `fyl2x` and `f2xm1` lost the
  x86-64 program's RBX at full precision (`x87.exe` tests it). It checks the
  DLL's sha256: look again with a new Proton.

## Tests

```sh
node test/wine/smoke.mjs [--flavour F,...] [--steps S,...] [--no-jit]   # Node, llvmpipe, no Vulkan
node test/wine/browser-check.mjs --gpu --flavour F --probes vk,gl,d3d9,d3d11,d3d12,d3d9@dxvk-1 [--bits 32]
node test/wine/browser-check.mjs --gpu --flavour F --cmd 'wine ...'     # anything else
node test/wine/run-set.mjs --gpu --flavour F,... --arch A --layer L,... --suite S,...   # the test programs
```

`run-set.mjs` runs the programs of `test/wine/apps/MANIFEST.md` (suites
`sanity`, `cubes`, `probes`, `winetest`, `apps`; `--list`), judges them against
the host's reference runs and writes JSON, logs, pictures and `table.md` to
`vendor/build/wine/set` (`--out`). `--only cube9,probe11/texture_unbound`
reruns one program or one test into the same table. `--tree DIR` takes another
worktree's build. One run per cell (flavour, architecture, layer) at a time.

`browser-check.mjs` is a headless Chromium with guest GL (vtest under Xvfb)
and Vulkan; `--gpu` uses the host's GPU, without it SwiftShader. Probes are
`API@LAYER` (`d3d11@dxvk-1`), `API:vulkan` (wined3d's Vulkan renderer) and
`vulkaninfo`. The layer of one probe stays in the prefix for the next in the
same run: give a plain `d3d11` before the `@` ones, and one layer per run. Logs and screenshots go to `vendor/build/wine/out*` (`--out`).

## On the page

The launcher's Windows folder (web.md) runs `proton-arm64` from one file,
the Wine image (`guest/wine/build.sh`): GE-Proton11-20 without its x86-64
half (its arm64 DLLs are ARM64X, x86-64 programs load them), Gecko, Mono,
media and DLLs that nothing kept imports, with DXVK 1.10.3, our sanity and
cube programs, Dear ImGui, and a prefix ready made: 101,814,272 bytes (97
MiB; erofs, zstd), against 683 MB for the GE-Proton archive and about 1.7 GB
unpacked. It is mounted, not unpacked; the prefix links into it and is
copied to `~/.kw-wine/proton-arm64` (6.6 MB, 0.3 s).

```sh
test/wine/apps/build.sh && test/wine/apps/build-apps.sh && guest/wine/build.sh
vk/build.sh && kernel/build.sh base && kernel/build.sh distro debian   # the page's Vulkan drivers
node test/wine/page-check.mjs --gpu --port N --shots DIR   # the real page, every tile
```

- **X is the default** (`winex11.drv`; the relay's Xwayland, `DISPLAY=:1`):
  pixels, typing, menus and dialogs are right, and Direct3D gets DRI3.
  `winewayland.drv` (`WSI=wayland ./wine.sh`) maps windows and takes keys,
  but draws Notepad at about 510x311 in its 571x400 window, the rest blank,
  and has no GL for wined3d (`D3D11CreateDevice` and `CreateDXGIFactory1`
  fail with 0x887a0004, `Direct3DCreate9` too, and so Direct3D 12). Vulkan
  works there and is faster: x86-64, frames/s on X and on Wayland: `cubevk`
  28 to 32 and 91 to 134, `cube9` on DXVK 20 and 35 (a loaded host). One
  Wine session has one driver: with a program of the other running, a new
  one ends in `no driver could be loaded` (`wineserver -k` first).
- `wine.sh` puts DXVK beside the program (`DXVK=1`) rather than in the
  prefix as `kw-dxvk` does, so the apps share one prefix; without `DXVK` it
  removes them, as Wine loads a program's own DLLs first and its Direct3D 12
  then fails on DXVK's dxgi (`D3D12CreateDevice`: 0x80004002).
- `KW_WINE_VIRGL=1` is needed: guest GL there is virgl on `/dev/dri`.
- In shells, source `kw-wine-env` from bash: dash gives a sourced file no
  arguments.
- An erofs file on the overlay root mounts only through a loop device.
- The page takes its Vulkan driver from the base initramfs, `run-set.mjs` and
  `browser-check.mjs` from `vendor/build/vk`: after a change to `vk/icd`
  rebuild the base, or DXVK on the page has the old one's limits (`Requested
  feature level not supported`, 0x80070057, a black window).

`page-check.mjs` clicks each app of the folder, compares the window's pixels
and runs its program again with `--frames 60` (compared with a software
renderer). 2026-12-30, headless Chromium, the host's GPU, one guest CPU, on a
host with up to four times more work than CPUs, so the frame rates are
low and vary; "alone" is the program without a tile on a quieter host:

| App | Program | Path | Result | Title, frames/s | `--frames 60` | alone |
| --- | --- | --- | --- | --- | --- | --- |
| Direct3D 8 (32-bit) | i386 | wined3d, GL | ok | 39 to 60 | 14 to 24 | 35 |
| Direct3D 9 | x86-64 | wined3d, GL | ok | 45 to 61 | 22 to 223 | - |
| Direct3D 9 (DXVK) | x86-64 | DXVK 1.10.3, kwvk | ok | 16 to 112 | 8 to 60 | - |
| Direct3D 11 | x86-64 | wined3d, GL, level 10_0 | ok | 54 to 60 | 56 to 79 | 267 |
| Direct3D 11 (DXVK) | x86-64 | DXVK 1.10.3, kwvk, level 11_0 | ok | 30 to 53 | 15 to 27 | - |
| Direct3D 12 | x86-64 | Wine's vkd3d, kwvk | ok | 13 to 83 | 17 to 58 | 116 |

The i386 builds of cube9 and cube11 on DXVK and of cube12 and cubevk pass the
same comparison, as does cube10 (x86-64) on both.

Chocolate Doom 3.1.1 (x86-64) plays on SDL's `direct3d` (wined3d) and starts
with `opengl` and `software`. With `direct3d11` it dies as its first frame
is drawn: `Unhandled page fault on read access to 0000000005C60C70 at address
00006FFFF94CBC70`, wined3d.dll + 0x21BC70 (three of three runs; the cause is
not known, `cube11` and Dear ImGui are fine there). With DXVK's it runs on.
That was before `wine_fix` and FEX's settings; under Xvfb with them it plays
the demo on wined3d too (Results). Not tried again on the page.

Wine's first window came 46 to 166 s after the click (load again), about 35 s
of it apt; an app after that takes 11 to 50 s.

## Matrix

Backends: Node columns, llvmpipe and no GPU. The others, Chromium on an AMD
RX 9070 XT (RADV): virgl on WebGL2, kwvk on WebGPU. `-`: not run.

| | debian-arm64 | wow64 | amd64 | i386 | proton-x86_64 | proton-arm64 |
| --- | --- | --- | --- | --- | --- | --- |
| installs | ok | ok | ok | ok | ok | ok |
| wineboot | ok | ok (gap 3) | ok | ok | ok | ok |
| console PE 64-bit | ok (arm64) | ok | ok | n/a | ok | ok |
| console PE 32-bit | n/a | ok | ok | ok | ok | ok |
| window, notepad (Node) | ok | ok | ok | ok | ok | ok |
| wined3d, llvmpipe (Node): gl, d3d9, d3d11 | ok | ok | ok | ok | ok | ok |
| GL on virgl | ok | ok | ok | ok | ok | ok, 32-bit ok |
| wined3d on virgl, d3d11 (FL 10_0) | ok | ok | ok, 32-bit ok | ok | ok, 32-bit ok | ok, 32-bit ok |
| wined3d on virgl, d3d9 | gap 4 | gap 4 | gap 4 | gap 4 | gap 4 | gap 4 |
| wined3d Vulkan renderer | - | d3d9 ok, d3d11 gap 9 | - | - | - | - |
| Vulkan (kwvk) | ok | ok, 32-bit ok | ok, 32-bit ok | ok | ok, 32-bit ok | ok, 32-bit ok |
| d3d12, the Wine's own vkd3d | ok | ok | ok | ok | ok | ok, 32-bit ok |
| DXVK 1.10.3 d3d9 | n/a (1) | ok, 32-bit ok | ok, 32-bit ok | ok | ok, 32-bit ok (2) | ok, 32-bit ok |
| DXVK 1.10.3 d3d10, d3d11 (FL 11_0) | n/a (1) | ok, 32-bit ok | - | ok | ok, 32-bit ok | ok, 32-bit ok |
| DXVK 2.7.1 (3.2.1 on `wow64` only) | n/a (1) | gap 7 | - | gap 7 | - | gap 7 |
| vkd3d-proton 3.2 | n/a (1) | gap 7 | - | - | - | - |

(1) DXVK and vkd3d-proton releases have x86 DLLs only; an arm64 Wine without
FEX cannot load them (`no Direct3DCreate9`).
(2) It took 52 s, where that time goes was not measured; a 45 s limit cut it
off once.

The d3d12 probe clears and reads back; it does not draw. A `-` under DXVK is
expected to match `wow64` (inferred: the features come from the host).

Seconds in Node, one CPU, JIT, on a shared 32-core machine, so read them as
rough:

| | first prefix | cold `cmd` | warm `cmd /c echo` | x86-64 PE | i386 PE | arm64 PE | d3d9 | d3d11 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| debian-arm64 | 25 | 5.4 | 0.33 | n/a | n/a | 3.3 | 17.3 | 7.8 |
| wow64 | 29 | 6.1 | 0.35 | 1.7 | 0.3 | n/a | 18.6 | 13.0 |
| amd64 | 19 | 6.7 | 0.65 | 2.7 | 0.1 | n/a | 18 | 12 |
| i386 | 15 | 5.3 | 0.28 | n/a | 1.3 | n/a | 13.6 | 6.6 |
| proton-x86_64 | 3.7 + 6.1 copy | 2.7 | 0.39 | 1.7 | 2.2 | n/a | 10.9 | 8.3 |
| proton-arm64 | 2.1 + 6.6 copy | 1.6 | 0.18 | 1.1 | 2.3 | 1.7 | 10.8 | 7.3 |

`proton-arm64` is the fastest to start and needs no x86 ICD: its arm64 Wine
uses the base layer's.

## Results

`run-set.mjs --gpu`, 2026-12-30, headless Chromium on an AMD RX 9070 XT
(RADV), one guest CPU. Load averages were 10 to 90 on this shared machine, so
frame rates are low, rough and not comparable between columns. "ok": every
test that this machine's Wine passes; `known` failures (MANIFEST.md) are left
out. The `gl` rows use the renderer of the branch `wined3d-gl`; without it
gap 4 fails every cube9, 14 of probe9's tests and 5 more of probe11's.

| | proton-arm64 | wow64 | amd64 | i386 | proton-x86_64 |
| --- | --- | --- | --- | --- | --- |
| sanity | ok, x86 but for gap 17 | ok | ok | ok | ok |
| `gl`: 11 cubes, probe9, modes | ok, 3 archs | ok | ok | ok | ok |
| `gl`: probe11 | 7 fail (a) | 7 fail (a) | 7 fail (a) | 7 fail (a) | 7 fail (a) |
| `dxvk-1`: 8 cubes | ok | ok | ok | ok | ok |
| `dxvk-1`: probe9 | gap 11 | gap 11 | gap 11 | gap 11 | gap 11 |
| `dxvk-1`: probe11 (56 pass) | gaps 1, 14 | gaps 1, 14 | gaps 1, 14 | gaps 1, 14 | gaps 1, 14 |
| `dxvk-1`: modes | gap 15 | ok | ok | ok | gap 15 |
| `vkd3d`: cube12, DXIL, cubevk, probe12 | ok (b) | ok (b) | ok (b) | ok (b) | ok (b) |

x86-64 and i386 programs both, but `gl` on `wow64` x86-64 only.
(a) `texture_cube`, `sampler_border`, `sample_mask`, `geometry_shader`,
`geometry_layers`, `stream_output`, `query_pipeline_statistics`.
(b) Without geometry and tessellation (gaps 1, 10) and what the host's Wine
fails too.

`sanity` passes on `debian-arm64` too. Wine's own tests (x86-64 `d3d8`,
`d3d9`, `d3d12`, `ddraw`, `d3dcompiler` units that are clean on the host) all
pass on `wow64`; two that loop over display modes make fewer checks, as
Xvfb has one mode (inferred). On both Protons `d3d9ex` fails three checks
(0x8760878), so that is Proton's; and see gap 16.

Programs, frames/s, x86-64 unless said:

| | proton-arm64 | wow64 | proton-x86_64 |
| --- | --- | --- | --- |
| Dear ImGui, DXVK, d3d9 / 10 / 11 | 20 / 26 / 20 | 63 / 72 / 26 to 73 | d3d11 53 |
| Dear ImGui, vkd3d, d3d12 | 12 | 72 | - |
| Chocolate Doom, DXVK, d3d9 / 11 | 10 / 6 (before FEX's settings), 32-bit 21 / 22 | 48 / 16 to 52, 32-bit 44 / 46 | d3d11 25 |
| Chocolate Doom, `gl`, d3d9 / 11 | 20 / 17 | 10 / 10 | - |
| FTEQW, `gl`, d3d9 / d3d11 / OpenGL | 25 / 15 / 66 | under 11 / under 11 / 66 | - |
| FTEQW, DXVK, d3d9 / d3d11 | 12 / gap 14 | 16 / gap 14 | 38 / - |

Irrlicht's map, terrain, occlusion and shader examples (32-bit, Direct3D 9 on
DXVK) draw on `wow64` and `proton-arm64`; under load the first two can take
more than 55 s to show anything on the latter.
fr08 (32-bit) draws on `proton-arm64` and stays blank on `wow64`; kkrieger
was at its loading bar after 166 s.

## Gaps

`W` stands for `node test/wine/browser-check.mjs --gpu --flavour`. Sizes: S
under a day, M days, L more (estimates). A closed gap's number is not used
again.

32-bit programs in the new WoW64 (`wow64`, `proton-arm64`) run in 64-bit
Unix processes, where win32u must map Vulkan memory below 4 GiB. It does so
with `VK_EXT_map_memory_placed` and `VK_KHR_map_memory2`, which the ICD has
(vk.md, Device memory); without them it asks for
`VK_EXT_external_memory_host`, then for a plain `vkMapMemory`, whose pointer
above 4 GiB it refuses with `VK_ERROR_OUT_OF_HOST_MEMORY`.

### Blocks everything on a path

1. **D3D10 and D3D11 on DXVK 1.10.3: the stages WebGPU lacks.** Devices are
   made at feature level 11_0 and draw correctly (2026-12-30: cube10 and
   cube11 0.00% of pixels off, imgui-dx10 and imgui-dx11 run; probe11 56 of
   67 tests pass, 6 are skipped).
   The ICD reports features WebGPU has no equivalent of to DXVK only
   (vk.md); a program that uses one gets a refused pipeline, named on the
   guest's stderr and in the host's log, and those draws are missing. The
   five tests that fail:
   - `geometry_shader`, `geometry_layers`: `geometry shaders are
     unsupported, but for a pass-through that only selects gl_Layer`. L:
     emulation as a compute pass before the draw.
   - `stream_output`: refused for the same reason (DXVK makes a geometry
     stage for it). M, after that compute pass.
   - `tessellation`: `tessellation shaders are unsupported`. L.
   - `query_pipeline_statistics`: reads 0. WebGPU has no such query.

   11_1 needs `logicOp`, `variableMultisampleRate` and
   `vertexPipelineStoresAndAtomics`, which are not reported.

3. **One prefix creation failure, not seen again.** 1 of about 14 early
   `wow64` prefixes failed: in a 32-bit rundll32, `register_fake_dll failed
   to register tapi32.dll: 800703e6`, then every copy with error 998
   (ERROR_NOACCESS). A JIT region could then mix 32-bit and 64-bit code,
   which truncated RIP and crashed wineserver on `amd64`; the new WoW64 runs
   both modes in one process, so this was probably the same bug (inferred).
   With it fixed (kwemu.md, ISA identity), 52 of 52 fresh `wow64` prefixes
   worked on 2026-12-30.
4. **wined3d d3d9 colours are sRGB encoded on virgl.** `W wow64 --probes
   d3d9`: `clear: 124 170 231 (want 51 102 204)`, the encoded value. WebGL2
   always encodes on writes to an sRGB target; desktop GL does only with
   `GL_FRAMEBUFFER_SRGB`, which wined3d leaves off (the cause is inferred
   from the value). All d3d9 programs on wined3d are too bright. Fix in
   `gl/patches/virglrenderer`: decode in the fragment shader, or a linear
   twin, when the state is off. M.
5. **virgl offers GL 2.1**, so wined3d stops at feature level 9_3 and
   `CreateVertexShader` of a vs_4_0 shader fails (80070057); Proton's own
   shaders fail too (`GLSL 3.30 is not supported`). The override in
   `kw-wine-env` gives feature level 10_0 and d3d11 draws, but Mesa then
   claims texture buffers that are missing (`GL_INVALID_ENUM in
   glBindBufferARB(target GL_TEXTURE_BUFFER_BINDING)`), so programs using
   them break (inferred). Fix: the caps in virglrenderer, with texture
   buffers emulated. M to L.
6. **virgl offers multisample array textures its host refuses.** Without the
   override, `W wow64 --env MESA_EXTENSION_OVERRIDE= --probes d3d9` hangs at 100% CPU:
   `vrend_resource_create, Illegal resource parameters, error: Multisample
   array textures need multisample textures`, then the vtest client is
   closed. Worked around in `kw-wine-env`; other GL programs still meet it.
   Fix in `vrend_renderer.c` (accept the array, or do not offer
   `GL_ARB_texture_multisample`). S.
7. **DXVK 2 and 3, vkd3d-proton: Vulkan 1.3 and more.**
   `W wow64 --probes d3d11@dxvk-2`: `Skipping: Device does not support Vulkan
   1.3`; `d3d9@dxvk-3`: `A Vulkan 1.3 capable setup is required`, exit 3.
   Beyond gap 1, DXVK 2.7.1's source requires `shaderInt64`,
   `bufferDeviceAddress`, `descriptorIndexing`, `runtimeDescriptorArray`,
   `descriptorBinding{SampledImageUpdateAfterBind,UpdateUnusedWhilePending,PartiallyBound}`,
   `samplerMirrorClampToEdge`, `uniformBufferStandardLayout`,
   `vulkanMemoryModel`, `maintenance4`, `shaderDemoteToHelperInvocation`,
   `shaderZeroInitializeWorkgroupMemory`, `synchronization2`, robustness2
   with `nullDescriptor`, maintenance5 and `VK_KHR_pipeline_library`. 3.2.1
   adds `shaderInt16`, `shaderInt8`, `scalarBlockLayout`,
   `inlineUniformBlock`, `computeFullSubgroups`, `subgroupSizeControl`,
   `depthClipEnable`, `VK_KHR_load_store_op_none` and maintenance6.
   `W wow64 --probes d3d12@vkd3d-proton`: `vkd3d_init_device_caps: Lacking
   support for VK_EXT_vertex_attribute_divisor`; next in its source:
   transform feedback queries, single texel alignment,
   `samplerMirrorClampToEdge`, robustness2, push descriptors, maintenance5
   and 6. Pointers and bindless do not map to WebGPU. L; stay on DXVK 1.10.3
   and Wine's vkd3d.

### Blocks one path

8. **Wine 11's EGL with the vtest link**: `libEGL warning: Not allowed to
   force software rendering when API explicitly selects a hardware device`,
   then no pixel format. Use GLX as above. The page's DRI3 path does not set
   the variable and works.
9. **wined3d's Vulkan renderer.** `W wow64 --probes d3d9:vulkan` passes
   (2026-12-30), but `cube9.exe` lacks its cube: Wine 11.0's vkd3d-shader
   refuses the shaders (`E9000: ... Input mask 0xf reads components not
   written in output mask 0x3`; this machine's Wine 11.23 with RADV passes).
   `d3d11:vulkan` has feature level 9_1 and
   `CreateVertexShader` fails (80070057); above 9_1 it needs
   `occlusionQueryPrecise`, for 10_0 also `geometryShader`,
   `pipelineStatisticsQuery` and `VK_EXT_vertex_attribute_divisor`. Low
   value next to DXVK.
10. **Wine's vkd3d**: `probe12.exe` (test/wine/apps, 64-bit) passes 12 of
    its tests, skips 4 and fails 6 on `wow64` (2026-12-30, on a GPU);
    `cube12.exe` draws its DXBC and DXIL cubes right. Two failures are
    kwvk's, `geometry_shader` (gap 1) and `tessellation` (WebGPU has no
    hull and domain stages: L). The other four fail the same way on this
    machine's Wine 11.23 with RADV, so they are vkd3d's: root constants in
    ExecuteIndirect, bundles, `GetCachedBlob` (E_NOTIMPL) and
    `BeginRenderPass`' clear.
11. **DXVK 1.10.3 d3d9**: cube9 draws correctly and 29 of probe9's 31 tests
    pass (2026-12-30; one is skipped). `ff_point_sprite` fails: WebGPU's
    points are one pixel; needs points drawn as quads, M.
14. **A Direct3D 11 program on DXVK 1.10.3 that samples a texture slot with
    nothing bound loses its device.** Real programs do: FTEQW stops at its
    first frame. `node test/wine/run-set.mjs --gpu --flavour wow64 --arch
    x86_64 --layer dxvk-1 --only probe11/texture_unbound` (passes on the
    host; `--suite apps --only fteqw:d3d11` is the program): `kwvk: device
    lost: vkQueueSubmit: ... None of the supported sample types (Uint) of
    [Texture "kwvk image 5"] match the expected sample types
    (UnfilterableFloat)`, at the bind group. DXVK binds an r32float view of
    an r32uint image there, and `vkCreateImageView` (`js/core/vk-host.ts`)
    keeps the image's format, with a note (that this image is DXVK's dummy is
    inferred). Fix: a twin texture of the view's format, zero for the dummy,
    copied through a buffer for others. S.
15. **Fullscreen on DXVK in both Protons loses the device**, then the program
    hangs; Wine 11.0 passes. `node test/wine/run-set.mjs --gpu --flavour
    proton-arm64 --arch x86_64 --layer dxvk-1 --only modes/dxgi_fullscreen`:
    `Format (TextureFormat::BGRA8Unorm) of [Texture "kwvk image 69"] expected
    to be (TextureFormat::RGBA8Unorm)`, a compute bind group's write-only
    storage texture. Proton scales a fullscreen swapchain with a compute
    shader that declares rgba8 whatever the image is (inferred). Fix: a
    pipeline variant with the bound view's format (WebGPU has
    `bgra8unorm-storage`), in `js/core/vk-host.ts`. S to M.
16. **DirectDraw programs hang as they exit on `proton-arm64`.**
    `ddraw_test:ddrawmodes` and `:refcount` (`--layer gl --suite winetest`)
    end their tests without a failure, then `RtlpWaitForCriticalSection ...
    uia_com_client.c: com_event_handlers_cs ... blocked by 0138` until they
    are killed, in three of three runs; `ddrawmodes` ends on `proton-x86_64`
    and `cubedd.exe` on both. Cause not known; the arm64 build or FEX's
    thread exit. Size unknown.
17. **FEX raises no divide error**: `seh.exe` on `proton-arm64`, x86 only,
    `frame: divide by zero FAIL`; Arm's division does not trap (FEX issue
    6097, upstream).

### Performance

12. **Startup**: a first prefix takes 8 to 29 s (by load) on Wine 11, a program after
    a cold start 5 to 7 s. Ship prefixes ready made, as `disk.mjs --prefixes`
    and the page's Wine image do.
13. **Frame rates** of a clear and present loop are 90 to 300 frames/s with
    any backend, DXVK's 90 to 140. These time presentation under Xvfb, not
    drawing. The cubes on DXVK 1.10.3, 300 frames, two runs each
    (2026-12-30; load averages of 40 to 120 on the shared 32-core machine,
    so read them as a lower bound):

    | | cube9 | cube10 | cube11 |
    | --- | --- | --- | --- |
    | wow64 | 63, 76 | 60, 109 | 62, 110 |
    | i386 | 26, 56 | 41, 46 | 33, 83 |
    | proton-arm64 | 13, 34 | 25, 32 | 26, 35 |

    `cube11 --frames 2400` on wined3d and virgl draws 119 and 134 frames/s
    in `wow64`, 137 and 145 in `proton-arm64` (2026-12-30, load average
    about 20). Of the host's time 25 to 30% is GL calls that wait
    for the GPU process (`getError`, `readPixels`,
    `checkFramebufferStatus`, from virglrenderer), and the guest walks page
    tables 500,000 times a second, since a switch between processes
    flushes the TLB.

18. **Games on DXVK are slow under Xvfb**, `proton-arm64` more than `wow64`
    (rough, by load). Each frame is read back from the GPU there (FTEQW: 3.3
    GB in 2664 frames), which the page's Xwayland should not need
    (inferred): measure there first.

Harmless noise: `ZwLoadDriver failed ... winebth`, `do_file_copyW Unsupported
style(s) 0x10`, `winemenubuilder.exe` not found.
