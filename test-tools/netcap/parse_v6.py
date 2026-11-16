#!/usr/bin/env python3
"""Parse the IPv6 UDP video flow from a pktmon 802.11 capture and print real codec/res/fps.
ASCII only."""
import struct, sys, collections, os
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bits

PATH = sys.argv[1]
DST = sys.argv[2].lower()  # destination ipv6 string (lowercase, compressed)
SECONDS = float(sys.argv[3]) if len(sys.argv) > 3 else 10.0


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


def ip6_str(ip, off):
    return ":".join("%x" % struct.unpack_from("!H", ip, off + 2 * i)[0] for i in range(8))


flows = collections.defaultdict(lambda: {"bytes": 0, "pkts": 0, "pl": [], "ts": []})
for p in frames(PATH):
    if len(p) < 42:
        continue
    fc = p[0]
    if ((fc >> 2) & 3) != 2:
        continue
    hdr = 26 if ((fc >> 4) & 0xf) & 0x8 else 24
    if len(p) < hdr + 8 or p[hdr] != 0xaa or p[hdr + 1] != 0xaa:
        continue
    et = struct.unpack_from("!H", p, hdr + 6)[0]
    ip = p[hdr + 8:]
    if et != 0x86dd or len(ip) < 48:
        continue
    nxt = ip[6]
    if nxt != 17:
        continue
    src = ip6_str(ip, 8)
    dst = ip6_str(ip, 24)
    if DST not in (src, dst):
        continue
    plen = struct.unpack_from("!H", ip, 4)[0]
    sport, dport = struct.unpack_from("!HH", ip, 40)
    payload = ip[48:40 + plen]
    k = (src, sport, dst, dport)
    f = flows[k]
    f["bytes"] += len(payload)
    f["pkts"] += 1
    if len(f["pl"]) < 20000:
        f["pl"].append(payload)

if not flows:
    print("no IPv6 UDP flow matched", DST)
    sys.exit(0)

for k, v in sorted(flows.items(), key=lambda kv: -kv[1]["bytes"])[:5]:
    print("  %s:%d -> %s:%d  pkts=%d  %.2f Mbps" % (k[0], k[1], k[2], k[3], v["pkts"], v["bytes"] * 8 / SECONDS / 1e6))

k, v = max(flows.items(), key=lambda kv: kv[1]["bytes"])
print("\nTOP: %s:%d -> %s:%d  %.2f Mbps over %.1fs" % (k[0], k[1], k[2], k[3], v["bytes"] * 8 / SECONDS / 1e6, SECONDS))

p0 = v["pl"][0]
print("first payload len=%d head=%s" % (len(p0), p0[:20].hex()))
ver = p0[0] >> 6
print("rtp_version=%d pt=%d" % (ver, p0[1] & 0x7f) if ver == 2 else "not RTP (first byte 0x%02x)" % p0[0])

if ver == 2:
    nals = []
    for pl in v["pl"]:
        if len(pl) < 12:
            continue
        cc = pl[0] & 0x0f
        h = 12 + cc * 4
        if pl[0] & 0x10 and len(pl) >= h + 4:
            elen = struct.unpack_from("!H", pl, h + 2)[0]
            h += 4 + elen * 4
        nals.append(pl[h:])
    n0 = nals[0]
    if n0 and (n0[0] & 0x1f) in (1, 5, 7, 8, 9, 24):
        cnt = collections.Counter(x[0] & 0x1f for x in nals if x)
        print("H.264 NAL type counts (1=nonIDR,5=IDR,7=SPS,8=PPS):", dict(sorted(cnt.items())))
        for x in nals:
            if x and (x[0] & 0x1f) == 7:
                print("SPS hex:", x[:32].hex())
                try:
                    print("=> H.264 SPS resolution: %dx%d" % bits.h264_sps_size(x[1:]))
                except Exception as e:
                    print("sps parse failed:", e)
                break
    else:
        cnt = collections.Counter(((x[0] >> 1) & 0x3f) for x in nals if len(x) >= 2)
        print("H.265 NAL type counts (top):", dict(cnt.most_common(8)))
        for x in nals:
            if len(x) >= 2 and ((x[0] >> 1) & 0x3f) == 33:
                print("HEVC SPS hex:", x[:40].hex())
                try:
                    print("=> HEVC SPS resolution: %dx%d" % bits.h265_sps_size(x[2:]))
                except Exception as e:
                    print("hevc sps parse failed:", e)
                break
