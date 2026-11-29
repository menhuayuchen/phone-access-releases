#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""锐度扫描：把一段录屏按固定采样率抽帧，逐帧算"锐度/模糊度/亮度"，输出 CSV。

用途：判定"一下子清晰一下模糊"到底是编码模糊（锐度抖动）还是掉帧（帧间隔抖动）。
只依赖 ffmpeg（rawvideo 管道）+ numpy，不落地图片（生产 ffmpeg 是精简版，没有 png/jpg 编码器）。

用法：
    python blur_scan.py <video> [--fps 2] [--width 540] [--crop x0,y0,x1,y1] [--csv out.csv]

指标：
    sharp  = 拉普拉斯绝对值均值（越高越锐）
    grad   = |dx|+|dy| 均值（对块效应敏感）
    edge   = 强边缘像素占比（grad > 32）
    lum    = 平均亮度
    cx / cy= 帧间运动（与上一帧的灰度差均值），用来剔"画面本身在变"的干扰
"""
import subprocess
import sys
import argparse
import numpy as np

FFMPEG = r"C:\Users\ccj\AppData\Local\PhoneAccess\bin\ffmpeg.exe"


def probe_size(video, ffmpeg):
    p = subprocess.run([ffmpeg, "-hide_banner", "-i", video],
                       capture_output=True, text=True, errors="replace")
    txt = p.stderr
    for line in txt.splitlines():
        s = line.strip()
        if s.startswith("Stream #0:0") and "Video:" in s:
            for tok in s.replace(",", " ").split():
                if "x" in tok and tok.split("x")[0].isdigit() and tok.split("x")[-1].isdigit():
                    w, h = tok.split("x")
                    return int(w), int(h)
    raise SystemExit("拿不到视频尺寸:\n" + txt)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("video")
    ap.add_argument("--fps", type=float, default=2.0)
    ap.add_argument("--width", type=int, default=540)
    ap.add_argument("--crop", default="")
    ap.add_argument("--csv", default="")
    ap.add_argument("--ffmpeg", default=FFMPEG)
    a = ap.parse_args()

    W, H = probe_size(a.video, a.ffmpeg)
    scale_w = a.width
    scale_h = int(round(H * scale_w / W / 2)) * 2

    # 生产 ffmpeg 是精简版：有 scale/format/crop，但**没有 fps 滤镜** → 用输出侧 -r 抽帧
    vf = "scale=%d:%d,format=gray" % (scale_w, scale_h)
    cmd = [a.ffmpeg, "-hide_banner", "-loglevel", "error", "-i", a.video,
           "-vf", vf, "-r", str(a.fps), "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    frame_bytes = scale_w * scale_h
    rows = []
    prev = None
    idx = 0
    while True:
        buf = proc.stdout.read(frame_bytes)
        if len(buf) < frame_bytes:
            break
        f = np.frombuffer(buf, dtype=np.uint8).reshape(scale_h, scale_w).astype(np.float32)
        if a.crop:
            x0, y0, x1, y1 = [int(v) for v in a.crop.split(",")]
            f = f[y0:y1, x0:x1]
        # 拉普拉斯
        lap = (4 * f[1:-1, 1:-1] - f[:-2, 1:-1] - f[2:, 1:-1] - f[1:-1, :-2] - f[1:-1, 2:])
        dx = np.abs(np.diff(f, axis=1))
        dy = np.abs(np.diff(f, axis=0))
        grad = (dx.mean() + dy.mean())
        edge = float((dx > 32).mean())
        cx = float(np.abs(f - prev).mean()) if prev is not None else 0.0
        rows.append((idx / a.fps, float(np.abs(lap).mean()), float(grad), edge,
                     float(f.mean()), cx))
        prev = f
        idx += 1
    proc.stdout.close()
    proc.wait()

    print("t\tframe\tsharp\tgrad\tedge\tlum\tmotion")
    for r in rows:
        print("%.2f\t%d\t%.2f\t%.2f\t%.4f\t%.1f\t%.2f" % (r[0], r[0] * a.fps, r[1], r[2], r[3], r[4], r[5]))

    if rows:
        arr = np.array([r[1] for r in rows])
        garr = np.array([r[2] for r in rows])
        print("\n# frames=%d  size=%dx%d  fps=%.1f" % (len(rows), scale_w, scale_h, a.fps), file=sys.stderr)
        print("# sharp mean=%.2f min=%.2f max=%.2f  CV=%.1f%%" %
              (arr.mean(), arr.min(), arr.max(), 100 * arr.std() / max(1e-6, arr.mean())), file=sys.stderr)
        print("# grad  mean=%.2f min=%.2f max=%.2f  CV=%.1f%%" %
              (garr.mean(), garr.min(), garr.max(), 100 * garr.std() / max(1e-6, garr.mean())), file=sys.stderr)

    if a.csv:
        with open(a.csv, "w", encoding="utf-8") as fh:
            fh.write("t,frame,sharp,grad,edge,lum,motion\n")
            for r in rows:
                fh.write("%.2f,%d,%.2f,%.2f,%.4f,%.1f,%.2f\n" % (r[0], r[0] * a.fps, r[1], r[2], r[3], r[4], r[5]))
        print("csv -> " + a.csv, file=sys.stderr)


if __name__ == "__main__":
    main()
