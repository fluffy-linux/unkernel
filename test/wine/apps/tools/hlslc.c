// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// Compiles HLSL to bytecode with the d3dcompiler_47.dll beside it:
//   hlslc.exe in.hlsl entry profile out.bin [NAME=VALUE...]
// With the profile "asm" the file is shader assembly (vs_1_1, ps_1_x).
// shaders.sh runs it under the host's Wine.
#include <windows.h>
#include <d3dcompiler.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

int main(int argc, char **argv)
{
    if (argc < 5) return 2;
    D3D_SHADER_MACRO macros[16] = {{0}};
    for (int i = 5, n = 0; i < argc && n < 15; i++, n++) {
        char *eq = strchr(argv[i], '=');
        if (eq) *eq = 0;
        macros[n].Name = argv[i];
        macros[n].Definition = eq ? eq + 1 : "1";
    }
    FILE *f = fopen(argv[1], "rb");
    if (!f) return fprintf(stderr, "cannot read %s\n", argv[1]), 1;
    static char src[1 << 20];
    size_t n = fread(src, 1, sizeof src, f);
    fclose(f);
    HMODULE m = LoadLibraryA("d3dcompiler_47.dll");
    HRESULT(WINAPI *assemble)(const void *, SIZE_T, const char *, const D3D_SHADER_MACRO *, ID3DInclude *, UINT, ID3DBlob **, ID3DBlob **) =
        m ? (void *)GetProcAddress(m, "D3DAssemble") : NULL;
    pD3DCompile compile = m ? (pD3DCompile)(void *)GetProcAddress(m, "D3DCompile") : NULL;
    if (!compile) return fprintf(stderr, "no d3dcompiler_47.dll\n"), 1;
    ID3DBlob *code = NULL, *err = NULL;
    HRESULT hr = !strcmp(argv[3], "asm") ? assemble(src, n, argv[1], NULL, NULL, 0, &code, &err) :
        compile(src, n, argv[1], macros, NULL, argv[2], argv[3], D3DCOMPILE_OPTIMIZATION_LEVEL3, 0, &code, &err);
    if (err) fprintf(stderr, "%s", (char *)err->lpVtbl->GetBufferPointer(err));
    if (FAILED(hr)) return fprintf(stderr, "%s %s: 0x%08lx\n", argv[1], argv[2], (unsigned long)hr), 1;
    f = fopen(argv[4], "wb");
    if (!f) return 1;
    fwrite(code->lpVtbl->GetBufferPointer(code), 1, code->lpVtbl->GetBufferSize(code), f);
    return fclose(f) != 0;
}
