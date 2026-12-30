// SPDX-License-Identifier: GPL-2.0-or-later
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
//
// One solid-colour 4x4 block in each BC format.
#pragma once
#include <stdint.h>
#include <string.h>
#include <initializer_list>

struct BlockTest {
    const char *name;
    int dxgi, size;
    uint32_t want;      // R8G8B8A8 after sampling
    uint8_t block[16];
};

// Bits are written from the least significant one up.
struct BitWriter {
    uint8_t *p;
    int at = 0;
    void put(unsigned v, int n) {
        for (int i = 0; i < n; i++, at++) p[at >> 3] |= (v >> i & 1) << (at & 7);
    }
};

inline int make_blocks(BlockTest *t) {
    int n = 0;
    auto add = [&](const char *name, int fmt, int size, uint32_t want) {
        BlockTest *b = &t[n++];
        *b = {name, fmt, size, want, {}};
        return b->block;
    };
    // 565 orange: r 31, g 32, b 0 -> ff 82 00
    const uint8_t c[4] = {0x00, 0xfc, 0x00, 0xfc};
    uint8_t *p = add("bc1", 71, 8, 0xff0082ff);
    memcpy(p, c, 4);
    p = add("bc2", 74, 16, 0x880082ff);
    memset(p, 0x88, 8);
    memcpy(p + 8, c, 4);
    p = add("bc3", 77, 16, 0x400082ff);
    p[0] = p[1] = 0x40;
    memcpy(p + 8, c, 4);
    p = add("bc4", 80, 8, 0xff0000a0);
    p[0] = p[1] = 0xa0;
    p = add("bc5", 83, 16, 0xff0060a0);
    p[0] = p[1] = 0xa0;
    p[8] = p[9] = 0x60;
    p = add("bc6h", 95, 16, 0xff0080ff);   // mode 11: three 10-bit endpoints, twice
    BitWriter w{p};
    w.put(3, 5);
    for (int i = 0; i < 2; i++) {
        w.put(495, 10);   // 1.0
        w.put(463, 10);   // 0.5
        w.put(0, 10);
    }
    p = add("bc7", 98, 16, 0xff2080e0);    // mode 6: two 7-bit RGBA endpoints and a shared low bit each
    BitWriter v{p};
    v.put(64, 7);
    for (int x : {0xe0, 0x80, 0x20, 0xff}) {
        v.put(x >> 1, 7);
        v.put(x >> 1, 7);
    }
    return n;
}
