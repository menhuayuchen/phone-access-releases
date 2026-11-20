#!/usr/bin/env python
"""lowtext-score.py -- score an explicit rect of the ALIGNED pair produced by quality-metrics.py --dump

Why: quality-metrics.py --auto aligns the phone screenshot to the PC reference and dumps
ref_r.png / test_a.png (same size). Its own band table assumes the text lives at the TOP,
which on a phone is covered by the product's HUD overlay -> the "text" band was measuring
the HUD, not the codec. This script scores whatever rect you ask for, so test-tools/
quality-lowtext.html can put fine text in the lower half and still be measured.

usage:
  python lowtext-score.py <dump_dir> [--rect 0.05,0.50,0.95,0.92] [--json out.json]
"""
import argparse
import json
import os
import sys

import numpy as np
from PIL import Image


def to_gray(a):
    return (0.299 * a[:, :, 0] + 0.587 * a[:, :, 1] + 0.114 * a[:, :, 2])


def psnr(a, b, peak=255.0):
    mse = float(np.mean((a.astype(np.float64) - b.astype(np.float64)) ** 2))
    if mse <= 1e-12:
        return 99.0
    return float(10.0 * np.log10((peak ** 2) / mse))


def ssim(a, b, win=7):
    a = a.astype(np.float64)
    b = b.astype(np.float64)
    C1 = (0.01 * 255) ** 2
    C2 = (0.03 * 255) ** 2
    k = np.ones((win, win), dtype=np.float64) / (win * win)
    mu_a = _conv(a, k)
    mu_b = _conv(b, k)
    sa = _conv(a * a, k) - mu_a ** 2
    sb = _conv(b * b, k) - mu_b ** 2
    sab = _conv(a * b, k) - mu_a * mu_b
    num = (2 * mu_a * mu_b + C1) * (2 * sab + C2)
    den = (mu_a ** 2 + mu_b ** 2 + C1) * (sa + sb + C2)
    return float(np.mean(num / den))


def _conv(x, k):
    # separable box filter (fast enough for these sizes, no scipy dependency)
    w = k.shape[0]
    pad = w // 2
    xp = np.pad(x, ((pad, pad), (pad, pad)), mode="edge")
    # horizontal
    acc = np.zeros_like(x)
    for i in range(w):
        acc += xp[pad:pad + x.shape[0], i:i + x.shape[1]]
    acc /= w
    # vertical
    acct = acc.T
    acc2 = np.zeros_like(acct)
    for i in range(w):
        acc2 += np.pad(acct, ((pad, pad), (0, 0)), mode="edge")[i:i + acct.shape[0], :]
    acc2 /= w
    return acc2.T


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dump")
    ap.add_argument("--rect", default="0.05,0.50,0.95,0.92", help="x0,y0,x1,y1 as fractions")
    ap.add_argument("--json", default="")
    args = ap.parse_args()

    ref = Image.open(os.path.join(args.dump, "ref_r.png")).convert("RGB")
    tst = Image.open(os.path.join(args.dump, "test_a.png")).convert("RGB")
    w = min(ref.width, tst.width)
    h = min(ref.height, tst.height)
    x0, y0, x1, y1 = [float(v) for v in args.rect.split(",")]
    box = (int(w * x0), int(h * y0), int(w * x1), int(h * y1))
    ra = np.asarray(ref.crop(box))
    ta = np.asarray(tst.crop(box))

    rg, tg = to_gray(ra), to_gray(ta)
    hf_r = float(np.mean(np.abs(np.diff(rg, axis=0))) + np.mean(np.abs(np.diff(rg, axis=1))))
    hf_t = float(np.mean(np.abs(np.diff(tg, axis=0))) + np.mean(np.abs(np.diff(tg, axis=1))))
    out = {
        "dump": args.dump, "rect": args.rect, "crop": box,
        "psnr_rgb": round(psnr(ra, ta), 2),
        "psnr_y": round(psnr(rg, tg), 2),
        "ssim": round(ssim(rg, tg), 4),
        "mae": round(float(np.mean(np.abs(ra.astype(np.float64) - ta.astype(np.float64)))), 2),
        "hf_ref": round(hf_r, 3), "hf_test": round(hf_t, 3),
        "hf_ratio": round(hf_t / hf_r, 3) if hf_r > 0 else None,
    }
    print(json.dumps(out, ensure_ascii=False))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()
