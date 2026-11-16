"""Minimal H.264 / H.265 SPS parsers -> (width, height). ASCII only."""


class BitReader:
    def __init__(self, data):
        self.bits = []
        for b in data:
            for i in range(7, -1, -1):
                self.bits.append((b >> i) & 1)
        self.pos = 0

    def u(self, n):
        v = 0
        for _ in range(n):
            if self.pos >= len(self.bits):
                raise ValueError("eof")
            v = (v << 1) | self.bits[self.pos]
            self.pos += 1
        return v

    def ue(self):
        zeros = 0
        while self.pos < len(self.bits) and self.bits[self.pos] == 0:
            zeros += 1
            self.pos += 1
        if self.pos >= len(self.bits):
            raise ValueError("eof")
        self.pos += 1
        v = 0
        for _ in range(zeros):
            v = (v << 1) | self.bits[self.pos]
            self.pos += 1
        return (1 << zeros) - 1 + v

    def se(self):
        k = self.ue()
        return (k + 1) // 2 if k % 2 == 1 else -(k // 2)


def _remove_epb(data):
    out = bytearray()
    zeros = 0
    for b in data:
        if zeros >= 2 and b == 3:
            zeros = 0
            continue
        out.append(b)
        zeros = zeros + 1 if b == 0 else 0
    return bytes(out)


def h264_sps_size(payload):
    br = BitReader(_remove_epb(payload))
    profile = br.u(8)
    br.u(8)
    br.u(8)
    br.ue()
    chroma = 1
    if profile in (100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134):
        chroma = br.ue()
        if chroma == 3:
            br.u(1)
        br.ue()
        br.ue()
        br.u(1)
        if br.u(1):
            n = 8 if chroma != 3 else 12
            for i in range(n):
                if br.u(1):
                    size = 16 if i < 6 else 64
                    last = 8
                    nxt = 8
                    for _ in range(size):
                        if nxt != 0:
                            nxt = (last + br.se() + 256) % 256
                        last = nxt
    br.ue()
    poc = br.ue()
    if poc == 0:
        br.ue()
    elif poc == 1:
        br.u(1); br.se(); br.se()
        for _ in range(br.ue()):
            br.se()
    br.ue()
    br.u(1)
    w_mbs = br.ue() + 1
    h_units = br.ue() + 1
    frame_only = br.u(1)
    if not frame_only:
        br.u(1)
    br.u(1)
    cl = cr = ct = cb = 0
    if br.u(1):
        cl = br.ue(); cr = br.ue(); ct = br.ue(); cb = br.ue()
    sub_w, sub_h = {0: (1, 1), 1: (2, 2), 2: (2, 1), 3: (1, 1)}.get(chroma, (2, 2))
    w = w_mbs * 16 - sub_w * (cl + cr)
    h = (2 - frame_only) * h_units * 16 - sub_h * (2 - frame_only) * (ct + cb)
    return w, h


def h265_sps_size(payload):
    """HEVC SPS payload (after the 2-byte NAL header)."""
    br = BitReader(_remove_epb(payload))
    br.u(4)
    max_sub = br.u(3)
    br.u(1)
    # profile_tier_level: general part
    br.u(2); br.u(1); br.u(5)
    br.u(32)
    br.u(48)      # 4 source/format flags + 44 constraint flags
    br.u(8)       # level_idc
    prof = []
    lvl = []
    for _ in range(max_sub):
        prof.append(br.u(1))
        lvl.append(br.u(1))
    if max_sub > 0:
        for _ in range(max_sub, 8):
            br.u(2)
    for i in range(max_sub):
        if prof[i]:
            br.u(2); br.u(1); br.u(5)
            br.u(32); br.u(48)
        if lvl[i]:
            br.u(8)
    br.ue()                    # sps_seq_parameter_set_id
    chroma = br.ue()
    if chroma == 3:
        br.u(1)
    w = br.ue()
    h = br.ue()
    if br.u(1):                # conformance_window_flag
        br.ue(); br.ue(); br.ue(); br.ue()
    return w, h
