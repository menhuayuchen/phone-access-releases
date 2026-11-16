#!/usr/bin/env python3
"""Parse pktmon pcapng containing 802.11 data frames, list IP flows, find video stream.
ASCII only."""
import struct, sys, collections

PATH = sys.argv[1] if len(sys.argv) > 1 else r"C:\Users\ccj\AppData\Local\Temp\capture\uu.pcapng"
TABLET_IP = sys.argv[2] if len(sys.argv) > 2 else "10.120.175.86"

def packets(path):
    data = open(path, "rb").read()
    off = 0; n = len(data)
    while off + 12 <= n:
        btype, blen = struct.unpack_from("<II", data, off)
        if blen < 12 or off + blen > n:
            break
        body = data[off + 8:off + blen - 4]
        if btype == 6 and len(body) >= 20:
            caplen = struct.unpack_from("<I", body, 12)[0]
            yield body[20:20 + caplen]
        off += blen

def strip_wifi(p):
    """return (ethertype, ip_payload) or None"""
    if len(p) < 26:
        return None
    fc = p[0]
    typ = (fc >> 2) & 0x3
    sub = (fc >> 4) & 0xf
    if typ != 2:  # not data
        return None
    hdr = 24
    if sub & 0x8:  # QoS
        hdr = 26
    if len(p) < hdr + 8:
        return None
    llc = p[hdr:hdr + 8]
    if llc[0] == 0xaa and llc[1] == 0xaa and llc[2] == 0x03:
        et = struct.unpack_from("!H", llc, 6)[0]
        return et, p[hdr + 8:]
    return None

def parse_ip(et, ip):
    if et == 0x0800 and len(ip) >= 20:
        ihl = (ip[0] & 0x0f) * 4
        proto = ip[9]
        src = ".".join(str(b) for b in ip[12:16])
        dst = ".".join(str(b) for b in ip[16:20])
        if proto == 17 and len(ip) >= ihl + 8:
            sport, dport, ulen = struct.unpack_from("!HHH", ip, ihl)
            payload = ip[ihl + 8: ihl + ulen]
            return ("v4", src, dst, sport, dport, payload)
        return ("v4", src, dst, -proto, -proto, b"")
    if et == 0x86dd and len(ip) >= 40:
        nxt = ip[6]
        src = ":".join("%x" % struct.unpack_from("!H", ip, 8 + 2 * i)[0] for i in range(8))
        dst = ":".join("%x" % struct.unpack_from("!H", ip, 24 + 2 * i)[0] for i in range(8))
        plen = struct.unpack_from("!H", ip, 4)[0]
        if nxt == 17 and len(ip) >= 40 + 8:
            sport, dport = struct.unpack_from("!HH", ip, 40)
            payload = ip[48: 40 + plen]
            return ("v6", src, dst, sport, dport, payload)
        return ("v6", src, dst, -nxt, -nxt, b"")
    return None

flows = collections.defaultdict(lambda: {"bytes": 0, "pkts": 0, "pl": []})
total = 0
for p in packets(PATH):
    total += 1
    r = strip_wifi(p)
    if not r:
        continue
    et, ip = r
    q = parse_ip(et, ip)
    if not q:
        continue
    fam, src, dst, sp, dp, payload = q
    if TABLET_IP not in (src, dst):
        continue
    k = (fam, src, sp, dst, dp)
    f = flows[k]
    f["bytes"] += len(payload)
    f["pkts"] += 1
    if len(f["pl"]) < 6000:
        f["pl"].append(payload)

print("total 802.11 frames: %d ; flows to/from %s: %d" % (total, TABLET_IP, len(flows)))
for k, v in sorted(flows.items(), key=lambda kv: -kv[1]["bytes"])[:10]:
    print("  %s %s:%s -> %s:%s  pkts=%d bytes=%d (%.2f Mbps/12s)" % (k[0], k[1], k[2], k[3], k[4], v["pkts"], v["bytes"], v["bytes"] * 8 / 12e6))

if flows:
    k, v = max(flows.items(), key=lambda kv: kv[1]["bytes"])
    print("\nTOP: %s %s:%s -> %s:%s  %.2f Mbps" % (k[0], k[1], k[2], k[3], k[4], v["bytes"] * 8 / 12e6))
    p0 = v["pl"][0]
    print("first payload len=%d head=%s" % (len(p0), p0[:16].hex()))
    if len(p0) >= 12:
        ver = p0[0] >> 6
        print("rtp_version=%d pt=%d seq=%d" % (ver, p0[1] & 0x7f, struct.unpack_from("!H", p0, 2)[0]))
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
                print("H.264 NAL counts:", dict(sorted(cnt.items())))
                for x in nals:
                    if x and (x[0] & 0x1f) == 7:
                        print("SPS:", x[:32].hex())
                        import bits
                        try:
                            print("H.264 SPS => %dx%d" % bits.h264_sps_size(x[1:]))
                        except Exception as e:
                            print("sps parse failed:", e)
                        break
            else:
                cnt = collections.Counter(((x[0] >> 1) & 0x3f) for x in nals if len(x) >= 2)
                print("H.265 NAL type counts (top):", dict(cnt.most_common(8)))
                for x in nals:
                    if len(x) >= 2 and ((x[0] >> 1) & 0x3f) == 33:
                        print("HEVC SPS:", x[:32].hex())
                        import bits
                        try:
                            print("HEVC SPS => %dx%d" % bits.h265_sps_size(x[2:]))
                        except Exception as e:
                            print("hevc sps parse failed:", e)
                        break
