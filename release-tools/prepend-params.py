#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 stream-dump.cjs 存下来的 init.json（hvcC/avcC）+ dump.h265 拼成一个能解码的 Annex-B 文件。

WS 协议里参数集只走 init 的 description（hvcC/avcC），帧里是带 4 字节长度前缀的裸 NAL，
所以直接存下来的码流没有 VPS/SPS/PPS → ffmpeg 报 Invalid data。这里把参数集补在最前面。

用法：python prepend-params.py <目录>
输出：<目录>/decodable.h265（或 .h264）
"""
import base64
import json
import os
import sys


def hevc_params(desc):
    # hvcC：numOfArrays 在 offset 22，之后是 [array_type|complete][u16 numNalus][u16 len + nal]...
    out = []
    n_arr = desc[22]
    p = 23
    for _ in range(n_arr):
        t = desc[p] & 0x3F
        p += 1
        n = int.from_bytes(desc[p:p + 2], 'big'); p += 2
        for _ in range(n):
            ln = int.from_bytes(desc[p:p + 2], 'big'); p += 2
            nal = desc[p:p + ln]; p += ln
            out.append((t, nal))
    # 顺序：VPS(32) → SPS(33) → PPS(34)
    out.sort(key=lambda x: {32: 0, 33: 1, 34: 2}.get(x[0], 9))
    return [nal for _t, nal in out]


def avc_params(desc):
    # avcC：byte5 低 5 位 = numSPS，之后 [u16 len + sps]，然后 numPPS，[u16 len + pps]
    out = []
    n_sps = desc[5] & 0x1F
    p = 6
    for _ in range(n_sps):
        ln = int.from_bytes(desc[p:p + 2], 'big'); p += 2
        out.append(desc[p:p + ln]); p += ln
    n_pps = desc[p]; p += 1
    for _ in range(n_pps):
        ln = int.from_bytes(desc[p:p + 2], 'big'); p += 2
        out.append(desc[p:p + ln]); p += ln
    return out


def main():
    d = sys.argv[1] if len(sys.argv) > 1 else '.'
    j = json.load(open(os.path.join(d, 'init.json'), encoding='utf-8'))
    desc = base64.b64decode(j.get('description') or '')
    kind = j.get('kind') or ('h264' if str(j.get('codec', '')).startswith('avc') else 'hevc')
    nals = avc_params(desc) if kind == 'h264' else hevc_params(desc)
    src = os.path.join(d, 'dump.h264' if kind == 'h264' else 'dump.h265')
    dst = os.path.join(d, 'decodable.h264' if kind == 'h264' else 'decodable.h265')
    body = open(src, 'rb').read()
    with open(dst, 'wb') as f:
        for n in nals:
            f.write(b'\x00\x00\x00\x01' + n)
        f.write(body)
    print('params=%d (%s)  body=%d  -> %s' % (len(nals), kind, len(body), dst))


if __name__ == '__main__':
    main()
