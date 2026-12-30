#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
# Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
"""
The recipe by which the page makes /opt/wine out of the upstream archives
(web/src/picked.ts has the reader and the format's other half).

  guest/wine/upstream.py TREE OUT.json EPOCH OWN URL=FILE.tar.gz...

OWN is made here, a tar.gz of what TREE/apps has: our programs, which no
upstream has (the archive of the recipe without a URL). Not named .gz: some
servers send such a file as one that the browser is to unpack. TREE is the tree guest/wine/build.sh makes. Each of its files comes from the
archive that has the same bytes, else from the member of the same place with
edits (FEX's fixes, a registry file with less in it), else it is in OUT whole.
A gzip has no index, so OUT has one: the byte ranges of each archive with
what TREE needs, each of whole deflate blocks, with the bits of the first
byte that are the range's, those of the last that are not (-1: the archive's
own end), and the bytes of the 32 KiB before it that the
range refers back to (the others are 0). So the page asks for these ranges
only: about 120 MB of GE-Proton's 683.
"""
import base64, bisect, ctypes, ctypes.util, difflib, gzip, hashlib, json, os, sys, tarfile, zlib

GAP = 128 << 10  # ranges closer than this are one: a request costs a round trip and a window
MOST = 4 << 20  # a range ends with the file that takes it past this
WIN = 32 << 10


class ZStream(ctypes.Structure):
    _fields_ = [("next_in", ctypes.c_void_p), ("avail_in", ctypes.c_uint), ("total_in", ctypes.c_ulong),
                ("next_out", ctypes.c_void_p), ("avail_out", ctypes.c_uint), ("total_out", ctypes.c_ulong),
                ("msg", ctypes.c_char_p), ("state", ctypes.c_void_p), ("zalloc", ctypes.c_void_p),
                ("zfree", ctypes.c_void_p), ("opaque", ctypes.c_void_p), ("data_type", ctypes.c_int),
                ("adler", ctypes.c_ulong), ("reserved", ctypes.c_ulong)]


def blocks(gz):
    """The deflate blocks of a gzip: [(bytes read, bits of the last of them still unread, bytes made)], the end last (None: no bits), and all it holds."""
    z = ctypes.CDLL(ctypes.util.find_library("z") or "libz.so.1")
    z.zlibVersion.restype = ctypes.c_char_p
    s = ZStream()
    assert z.inflateInit2_(ctypes.byref(s), 31, z.zlibVersion(), ctypes.sizeof(s)) == 0
    inp = ctypes.create_string_buffer(gz, len(gz))
    buf = ctypes.create_string_buffer(1 << 20)
    s.next_in, s.avail_in = ctypes.addressof(inp), len(gz)
    made, at, out = 0, [], bytearray()
    while True:
        s.next_out, s.avail_out = ctypes.addressof(buf), len(buf)
        r = z.inflate(ctypes.byref(s), 5)  # Z_BLOCK
        n = len(buf) - s.avail_out
        out += memoryview(buf)[:n]
        made += n
        if r == 1:
            break
        assert r == 0, r
        if s.data_type & 128 and not s.data_type & 64:
            at.append((len(gz) - s.avail_in, s.data_type & 7, made))
    assert s.avail_in == 0, "more than one gzip member"
    at.append((len(gz) - 8, None, made))  # before the CRC and the size; the last block says it is
    z.inflateEnd(ctypes.byref(s))
    return at, bytes(out)


def bits(*fields):
    """Bits, each field's low one first, as (value, count)."""
    v = n = 0
    for x, k in fields:
        v |= x << n
        n += k
    return v, n


# Empty deflate blocks: a static one (10 bits), and a dynamic one of 93, for the odd counts:
# lengths 18 and 1 have codes of 2 bits (canonical: 1 is 10, 18 is 11), 0 one of 1; huffman codes go high bit first.
STATIC = bits((0, 1), (1, 2), (0, 7))
_order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1]
DYNAMIC = bits((0, 1), (2, 2), (0, 5), (0, 5), (14, 4), *[({18: 2, 1: 2, 0: 1}.get(c, 0), 3) for c in _order],
               (3, 2), (138 - 11, 7), (3, 2), (118 - 11, 7), (1, 2), (0, 1), (0, 1))
assert DYNAMIC[1] == 93


def prelude(window, left):
    """Deflate that makes `window` and ends 8 - left bits (all 8 for 0) into its last byte: (bytes, whether that byte is shared)."""
    out = b"\0" + len(window).to_bytes(2, "little") + (len(window) ^ 0xFFFF).to_bytes(2, "little") + window
    want = (8 - left) % 8
    v = n = 0
    if want % 2:
        v, n = DYNAMIC
    while n % 8 != want:
        v |= STATIC[0] << n
        n += STATIC[1]
    return out + v.to_bytes((n + 7) // 8, "little"), left != 0


def inflate(gz, start, left, end, window, size):
    """What picked.ts does, but for the end of the stream, which zlib here needs not know."""
    head, shared = prelude(window, left)
    if shared:
        head = head[:-1] + bytes([head[-1] | (gz[start] >> (8 - left) << (8 - left))])
        start += 1
    return zlib.decompressobj(-15).decompress(head + gz[start:end], len(window) + size)[len(window):]


def edits(old, new):
    """[position in old, bytes to drop, base64 to put there]."""
    if len(old) == len(new):
        out, i = [], 0
        diff = [i for i in range(len(old)) if old[i] != new[i]]
        for i in diff:
            if out and out[-1][0] + out[-1][1] == i:
                out[-1][1] += 1
            else:
                out.append([i, 1])
        return [[p, n, base64.b64encode(new[p:p + n]).decode()] for p, n in out]
    a, b = old.splitlines(True), new.splitlines(True)
    pa, pb = [0], [0]
    for x in a: pa.append(pa[-1] + len(x))
    for x in b: pb.append(pb[-1] + len(x))
    return [[pa[i], pa[j] - pa[i], base64.b64encode(new[pb[k]:pb[l]]).decode()]
            for t, i, j, k, l in difflib.SequenceMatcher(None, a, b).get_opcodes() if t != "equal"]


def pack(tree, out, epoch):
    """TREE/apps as a tar.gz, the same bytes for the same files."""
    def norm(i):
        i.uid = i.gid = 0
        i.uname = i.gname = ""
        i.mtime = epoch
        return i
    with open(out, "wb") as f, gzip.GzipFile("", "wb", 9, f, 0) as z, tarfile.open(fileobj=z, mode="w", format=tarfile.USTAR_FORMAT) as t:
        for d, sub, names in os.walk(os.path.join(tree, "apps")):
            sub.sort()
            for n in sorted(names):
                p = os.path.join(d, n)
                t.add(p, os.path.relpath(p, tree), filter=norm)


def sha(b):
    return hashlib.sha256(b).digest()


def b64(b):
    return base64.b64encode(b).decode().rstrip("=")


def main():
    tree, dest, epoch, own, *pins = sys.argv[1:]
    pack(tree, own, int(epoch))
    pins.append("=" + own)
    archives, by_sha, by_name = [], {}, {}
    for pin in pins:
        url, path = pin.rsplit("=", 1)
        with open(path, "rb") as f:
            gz = f.read()
        at, tar = blocks(gz)
        n = len(archives)
        archives.append({"url": url, "gz": gz, "at": at, "tar": tar, "want": []})
        with tarfile.open(path, "r:gz") as t:
            for m in t:
                if m.isreg() and m.size:
                    # (archive, where in it, size)
                    by_sha.setdefault(sha(tar[m.offset_data:m.offset_data + m.size]), (n, m.offset_data, m.size))
                    by_name[os.path.join(*m.name.split("/")[1:]) if "/" in m.name else m.name] = (n, m.offset_data, m.size)
    files, inline, links, dirs = [], [], [], []
    for d, sub, names in os.walk(tree):
        sub.sort()
        rel = os.path.relpath(d, tree)
        if not sub and not names:
            dirs.append(rel)
        for name in sorted(names + [s for s in sub if os.path.islink(os.path.join(d, s))]):
            p = os.path.join(d, name)
            r = os.path.normpath(os.path.join(rel, name))
            if os.path.islink(p):
                links.append([r, os.readlink(p)])
                continue
            with open(p, "rb") as f:
                b = f.read()
            x = 1 if os.stat(p).st_mode & 0o100 else 0
            src, ed = by_sha.get(sha(b)), []
            if not src and len(b) > 4096:
                like = by_name.get(r.replace("proton-arm64/files/", "files/").replace("proton-arm64/prefix/", "files/share/default_pfx_arm64/"))
                if like:
                    n, o, size = like
                    ed = edits(archives[n]["tar"][o:o + size], b)
                    if sum(len(e[2]) for e in ed) < 4096:
                        src = like
            if src:
                archives[src[0]]["want"].append((src[1], src[2], r, x, b64(sha(b)), ed))
            else:
                inline.append([r, x, base64.b64encode(b).decode()])
    made = []
    for n, a in enumerate(archives):
        at = [(10, 0, 0)] + a["at"]  # gzip's plain header is 10 bytes
        assert a["gz"][3] == 0, "a gzip header with fields"
        outs = [o for _, _, o in at]
        ranges = []
        for w in sorted(a["want"]):
            i = bisect.bisect_right(outs, w[0]) - 1
            j = bisect.bisect_left(outs, w[0] + w[1])
            if ranges and i < ranges[-1][1] or ranges and at[i][0] - at[ranges[-1][1]][0] <= GAP and at[ranges[-1][1]][0] - at[ranges[-1][0]][0] < MOST:
                ranges[-1][1] = max(j, ranges[-1][1])
                ranges[-1][2].append(w)
            else:
                ranges.append([i, j, [w]])
        out = []
        for i, j, want in ranges:
            pos, left, o = at[i]
            start, end = pos - (1 if left else 0), at[j][0]
            size = max(p + s for p, s, *_ in want) - o
            win = a["tar"][max(0, o - WIN):o].rjust(WIN, b"\0")
            # What the wanted files take from the window: made with three windows, the
            # bytes that differ are from it, and tell which.
            idx = [bytes(k & 255 for k in range(WIN)), bytes(k >> 8 for k in range(WIN)), bytes(255 - (k & 255) for k in range(WIN))]
            lo, hi, no = (inflate(a["gz"], start, left, end, w, size) for w in idx)
            used = bytearray(WIN)
            for p, s, *_ in want:
                for q in range(p - o, p - o + s, 4096):
                    e = min(q + 4096, p - o + s)
                    if lo[q:e] != no[q:e] or hi[q:e] != a["tar"][o + q:o + e]:
                        for k in range(q, e):
                            if lo[k] != no[k]:
                                used[hi[k] << 8 | lo[k]] = 1
            win = bytes(c if u else 0 for c, u in zip(win, used))
            data = inflate(a["gz"], start, left, end, win, size)
            for p, s, *_ in want:
                assert data[p - o:p - o + s] == a["tar"][p:p + s]
            c = zlib.compressobj(9, wbits=-15)
            for p, s, r, x, h, ed in want:
                files.append([r, x, n, len(out), p - o, s, h] + ([ed] if ed else []))
            out.append([start, end - start, left, -1 if at[j][1] is None else at[j][1], base64.b64encode(c.compress(win) + c.flush()).decode() if any(used) else ""])
        made.append({"url": a["url"], "size": len(a["gz"]), "ranges": out})
        print(f"[upstream] {os.path.basename(a['url']) or 'our programs'}: {len(out)} ranges, {sum(r[1] for r in out)} of {len(a['gz'])} bytes, windows {sum(len(r[4]) for r in out)}")
    recipe = {"epoch": int(epoch), "archives": made, "files": files, "inline": inline, "links": links, "dirs": dirs}
    text = json.dumps(recipe, separators=(",", ":"))
    recipe = {"id": hashlib.sha256(text.encode()).hexdigest()[:16], **recipe}
    with open(dest, "w") as f:
        f.write(json.dumps(recipe, separators=(",", ":")).replace("],[", "],\n[") + "\n")
    print(f"[upstream] {len(files)} files, {len(inline)} inline ({', '.join(i[0] for i in inline)}), {len(links)} links; {os.path.getsize(dest)} bytes, id {recipe['id']}")


main()
