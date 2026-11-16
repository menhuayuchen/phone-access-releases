#!/usr/bin/env python3
"""HEVC RTP reassembly WITH 2-byte DONL (sprop-max-don-diff>0). ASCII only."""
import struct, sys, collections
sys.path.insert(0, r"C:\Users\ccj\AppData\Local\Temp\capture")
import bits

PATH = r"C:\Users\ccj\AppData\Local\Temp\capture\uu.pcapng"
SRC = "240c:c035:0:26f8:853:a53b:174e:2ef9"
DONL = 2  # extra bytes after the 2-byte PayloadHdr


def frames(path):
    data = open(path, "rb").read()
    off = 0
    n = len(data)
    while off + 12 <= n:
        bt, bl = struct.unpack_from("<II", data, off)
        if bl < 12 or off + bl > n:
            break
        b = data[off + 8:off + bl - 4]
        if bt == 6 and len(b) >= 20:
            cl = struct.unpack_from("<I", b, 12)[0]
            yield b[20:20 + cl]
        off += bl


pls = []
for p in frames(PATH):
    if len(p) < 42 or ((p[0] >> 2) & 3) != 2:
        continue
    hdr = 26 if ((p[0] >> 4) & 0xf) & 0x8 else 24
    if len(p) < hdr + 8 or p[hdr] != 0xaa or p[hdr + 1] != 0xaa:
        continue
    et = struct.unpack_from("!H", p, hdr + 6)[0]
    ip = p[hdr + 8:]
    if et != 0x86dd or len(ip) < 48 or ip[6] != 17:
        continue
    src = ":".join("%x" % struct.unpack_from("!H", ip, 8 + 2 * i)[0] for i in range(8))
    if src != SRC:
        continue
    plen = struct.unpack_from("!H", ip, 4)[0]
    pl = ip[48:40 + plen]
    if len(pl) > 13 and (pl[0] >> 6) == 2:
        pls.append(pl[12:])

nals = []
cur = None
cnt = collections.Counter()
for pl in pls:
    if len(pl) < 2 + DONL:
        continue
    t = (pl[0] >> 1) & 0x3f
    cnt[t] += 1
    body = pl[2 + DONL:]
    if t == 49 and body:
        fu = body[0]
        start = fu & 0x80
        end = fu & 0x40
        ft = fu & 0x3f
        frag = body[1:]
        if start:
            cur = bytearray(bytes([(pl[0] & 0x81) | (ft << 1), pl[1]]))
        if cur is not None:
            cur += frag
        if end and cur is not None:
            nals.append(bytes(cur))
            cur = None
    elif t == 48 and body:
        p2 = 0
        while p2 + 2 <= len(body):
            ln = struct.unpack_from("!H", body, p2)[0]
            p2 += 2
            nals.append(body[p2:p2 + ln])
            p2 += ln
    elif t < 48:
        nals.append(bytes(pl[0:2]) + body)

print("NAL types (top):", dict(cnt.most_common(8)))
print("reassembled:", len(nals))
sps_list = [n for n in nals if len(n) >= 2 and ((n[0] >> 1) & 0x3f) == 33]
vps_list = [n for n in nals if len(n) >= 2 and ((n[0] >> 1) & 0x3f) == 32]
print("VPS:", len(vps_list), "SPS:", len(sps_list))
for s in sps_list[:2]:
    print("SPS hex:", s.hex()[:80])
    try:
        print("=> resolution %dx%d" % bits.h265_sps_size(s[2:]))
    except Exception as e:
        print("parse fail:", e)
out = bytearray()
for n in nals:
    if len(n) >= 2:
        out += b"\x00\x00\x00\x01" + n
open(r"C:\Users\ccj\AppData\Local\Temp\capture\uu_nal2.hevc", "wb").write(out)
print("wrote uu_nal2.hevc", len(out))
