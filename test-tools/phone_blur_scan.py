#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""真机即时锐度扫描：一边 adb 截手机屏，一边抓服务端 /h264-status，输出同一条时间轴。

用途：直接量"手机上看到的画面"是不是在一会儿清晰一会儿模糊，以及每次抖动时
服务端到底变了什么（分辨率/帧率/码率/丢帧/重建）。

用法：
    python phone_blur_scan.py --sec 40 --interval 1.0 [--serial X] [--region x0,y0,x1,y1]

输出：TSV 到 stdout，同时落盘到 _blur/phone-<时间戳>.csv
"""
import subprocess
import sys
import time
import json
import os
import argparse
import urllib.request
import datetime

import numpy as np
from PIL import Image
import io

ADB = r"D:\android-toolchain\sdk\platform-tools\adb.exe"
BASE = "http://127.0.0.1:8660"


def kfile():
    p = os.path.join(os.environ["LOCALAPPDATA"], "PhoneAccess", "screen.key")
    return open(p, "r", encoding="utf-8").read().strip()


def status(key):
    try:
        u = "%s/h264-status?k=%s" % (BASE, key)
        with urllib.request.urlopen(u, timeout=3) as r:
            return json.loads(r.read().decode("utf-8", "replace"))
    except Exception as e:
        return {"__err": str(e)}


def screencap(adb, serial):
    cmd = [adb]
    if serial:
        cmd += ["-s", serial]
    cmd += ["exec-out", "screencap", "-p"]
    p = subprocess.run(cmd, capture_output=True)
    if p.returncode != 0 or len(p.stdout) < 1000:
        return None
    return p.stdout


def metrics(img_bytes, region=None, width=540):
    im = Image.open(io.BytesIO(img_bytes)).convert("L")
    if region:
        im = im.crop(tuple(int(v) for v in region.split(",")))
    w, h = im.size
    im = im.resize((width, max(2, int(round(h * width / w)))), Image.BILINEAR)
    f = np.asarray(im, dtype=np.float32)
    lap = (4 * f[1:-1, 1:-1] - f[:-2, 1:-1] - f[2:, 1:-1] - f[1:-1, :-2] - f[1:-1, 2:])
    dx = np.abs(np.diff(f, axis=1)).mean()
    dy = np.abs(np.diff(f, axis=0)).mean()
    return dict(sharp=float(np.abs(lap).mean()), grad=float(dx + dy),
                edge=float((np.abs(np.diff(f, axis=1)) > 32).mean()),
                lum=float(f.mean()), size="%dx%d" % (w, h))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--sec", type=float, default=40)
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--serial", default="")
    ap.add_argument("--region", default="")
    ap.add_argument("--adb", default=ADB)
    a = ap.parse_args()

    key = kfile()
    outdir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "_blur")
    os.makedirs(outdir, exist_ok=True)
    tag = datetime.datetime.now().strftime("%H%M%S")
    path = os.path.join(outdir, "phone-%s.csv" % tag)
    fh = open(path, "w", encoding="utf-8")
    hdr = ["t", "sharp", "grad", "edge", "lum", "w", "h", "fps", "kbps", "abrKbps",
           "decFps", "dispFps", "frameAge", "wsDrops", "motion", "codec", "enc", "mode",
           "sw", "sh"]
    print("\t".join(hdr))

    t0 = time.time()
    while time.time() - t0 < a.sec:
        t = time.time() - t0
        st = status(key)
        png = screencap(a.adb, a.serial)
        if png is None:
            print("%.1f\tSCREENCAP_FAIL" % t)
            time.sleep(max(0.2, a.interval - ((time.time() - t0) - t)))
            continue
        m = metrics(png, a.region or None)
        ch = st.get("cliHealth") or {}
        row = ["%.1f" % t, "%.2f" % m["sharp"], "%.2f" % m["grad"], "%.4f" % m["edge"],
               "%.1f" % m["lum"], m["size"].split("x")[0], m["size"].split("x")[1],
               str(st.get("fps")), str(st.get("kbps")), str((st.get("abr") or {}).get("kbps")),
               str(ch.get("decFps")), str(ch.get("dispFps")), str(st.get("frameAgeMs")),
               str(st.get("wsDrops")), str(st.get("motion")), str(st.get("codec")),
               str(st.get("encoder")), str((st.get("policy") or {}).get("mode")),
               str(st.get("width")), str(st.get("height"))]
        print("\t".join(row))
        fh.write("\t".join(row) + "\n")
        fh.flush()
        time.sleep(max(0.05, a.interval - ((time.time() - t0) - t)))

    fh.close()
    print("# csv -> " + path, file=sys.stderr)


if __name__ == "__main__":
    main()
