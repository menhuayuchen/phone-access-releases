#!/usr/bin/env python
"""quality-metrics.py -- objective image-quality metrics for remote-desktop comparison.

Compares a REFERENCE image (the PC screen, physical pixels) with a TEST image
(the tablet screenshot of the mirrored screen) and reports:

  * psnr_rgb / psnr_y      : signal-to-noise ratio in dB (higher = closer to source)
  * ssim                   : structural similarity (1.0 = identical)
  * hf_ratio               : high-frequency energy ratio test/ref (1.0 = detail kept,
                             <1 = smeared by upscaling / denoise / low bitrate)
  * mae                    : mean absolute error (0..255)

Modes:
  --auto    : find the magenta measuring frame (test-tools/quality-lite.html) in BOTH
              images, crop the page content, rescale the reference into the test's
              content rect and score it. This makes the metric independent of the
              app's letterboxing / scaling / resolution.
  --bands   : fixed bands of test-tools/quality-test.html at 2560x1600
  --crop    : one explicit x1,y1,x2,y2 region

Everything is pure numpy (uniform-window SSIM, standard constants).

usage:
  python quality-metrics.py --ref ref.png --test test.png --auto [--json out.json]
"""
import argparse
import json
import sys

import numpy as np
from PIL import Image

# fractional bands of the page content (quality-lite layout), top->bottom
BANDS = {
    "text": (0.00, 0.135),
    "gradient": (0.135, 0.275),
    "bars": (0.275, 0.385),
    "lines": (0.385, 0.470),
    "detail": (0.470, 0.600),
}


def load(path, mode="RGB"):
    return np.asarray(Image.open(path).convert(mode), dtype=np.float64)


def to_luma(rgb):
    return 0.299 * rgb[:, :, 0] + 0.587 * rgb[:, :, 1] + 0.114 * rgb[:, :, 2]


def box_filter(x, r):
    k = 2 * r + 1
    pad = np.pad(x, r, mode="reflect")
    c = np.cumsum(np.cumsum(pad, axis=0), axis=1)
    c = np.pad(c, ((1, 0), (1, 0)), mode="constant")
    s = c[k:, k:] - c[:-k, k:] - c[k:, :-k] + c[:-k, :-k]
    return s / (k * k)


def ssim(a, b, win=7):
    c1 = (0.01 * 255.0) ** 2
    c2 = (0.03 * 255.0) ** 2
    r = win // 2
    mu_a = box_filter(a, r)
    mu_b = box_filter(b, r)
    mu_a2, mu_b2, mu_ab = mu_a * mu_a, mu_b * mu_b, mu_a * mu_b
    sa = box_filter(a * a, r) - mu_a2
    sb = box_filter(b * b, r) - mu_b2
    sab = box_filter(a * b, r) - mu_ab
    num = (2 * mu_ab + c1) * (2 * sab + c2)
    den = (mu_a2 + mu_b2 + c1) * (sa + sb + c2)
    m = num / den
    inner = m[r:-r, r:-r] if m.shape[0] > 2 * r and m.shape[1] > 2 * r else m
    return float(np.mean(inner))


def psnr(a, b):
    mse = float(np.mean((a - b) ** 2))
    if mse <= 1e-12:
        return 99.0
    return float(10.0 * np.log10((255.0 ** 2) / mse))


def hf_energy(gray):
    from numpy.lib.stride_tricks import sliding_window_view
    k = np.array([[0, 1, 0], [1, -4, 1], [0, 1, 0]], dtype=np.float64)
    w = sliding_window_view(gray, (3, 3))
    return float(np.mean(np.abs(np.einsum("ijkl,kl->ij", w, k))))


def crop(arr, box):
    x1, y1, x2, y2 = [int(v) for v in box]
    return arr[y1:y2, x1:x2]


def frame_inner(rgb):
    """Locate the magenta measuring frame.
    Returns (x0, y0, x1, y1, t_left, t_bottom) in pixel coords, or None."""
    m = (rgb[:, :, 0] > 170) & (rgb[:, :, 1] < 100) & (rgb[:, :, 2] > 170)
    if m.sum() < 500:
        return None
    rows = m.sum(axis=1)
    cols = m.sum(axis=0)
    rs = np.where(rows > rgb.shape[1] * 0.30)[0]
    cs = np.where(cols > rgb.shape[0] * 0.30)[0]
    if len(rs) < 1 or len(cs) < 1:
        return None
    y0, y1 = int(rs[0]), int(rs[-1])
    x0, x1 = int(cs[0]), int(cs[-1])
    mid_y = (y0 + y1) // 2
    mid_x = (x0 + x1) // 2
    tl = 0
    while x0 + tl <= x1 and m[mid_y, x0 + tl]:
        tl += 1
    tb = 0
    while y1 - tb >= y0 and m[y1 - tb, mid_x]:
        tb += 1
    return (x0, y0, x1, y1, max(tl, 1), max(tb, 1))


def metrics(ref_c, test_c):
    ref_y, test_y = to_luma(ref_c), to_luma(test_c)
    return {
        "psnr_rgb": round(psnr(ref_c, test_c), 2),
        "psnr_y": round(psnr(ref_y, test_y), 2),
        "ssim": round(ssim(ref_y, test_y), 4),
        "hf_ref": round(hf_energy(ref_y), 3),
        "hf_test": round(hf_energy(test_y), 3),
        "hf_ratio": round(hf_energy(test_y) / max(hf_energy(ref_y), 1e-9), 3),
        "mae": round(float(np.mean(np.abs(ref_c - test_c))), 2),
    }


def resize_rgb(arr, w, h):
    im = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    im = im.resize((w, h), Image.LANCZOS)
    return np.asarray(im, dtype=np.float64)


def best_shift(ref, test, max_shift, patch=None):
    h, w = ref.shape[:2]
    if patch:
        x1, y1, x2, y2 = patch
    else:
        x1, x2 = w // 4, 3 * w // 4
        y1, y2 = h // 4, 3 * h // 4
    rp = to_luma(ref)[y1:y2:2, x1:x2:2]
    g = to_luma(test)
    best = (0, 0, -2.0)
    for dy in range(-max_shift, max_shift + 1):
        for dx in range(-max_shift, max_shift + 1):
            t = g[y1 + dy:y2 + dy:2, x1 + dx:x2 + dx:2]
            if t.shape != rp.shape:
                continue
            a = rp.ravel() - rp.mean()
            b = t.ravel() - t.mean()
            den = np.linalg.norm(a) * np.linalg.norm(b)
            if den == 0:
                continue
            c = float(np.dot(a, b) / den)
            if c > best[2]:
                best = (dx, dy, c)
    return best


def shift_img(img, dx, dy):
    h, w = img.shape[:2]
    ys = np.clip(np.arange(h) - dy, 0, h - 1)
    xs = np.clip(np.arange(w) - dx, 0, w - 1)
    return img[np.ix_(ys, xs)]


def row_profile(rgb, x_from=0.08, x_to=0.92):
    g = to_luma(rgb)
    w = g.shape[1]
    return g[:, int(w * x_from):int(w * x_to)].mean(axis=1)


def axis_offset(ref_prof, test_prof, sy, max_off=120):
    """Best (oy, corr) so that ref row i sits at test row sy*i+oy."""
    n_t = len(test_prof)
    n_r = len(ref_prof)
    idx = np.arange(n_t) / max(sy, 1e-6)
    valid = (idx >= 0) & (idx <= n_r - 1)
    if valid.sum() < n_t * 0.7:
        return 0.0, -2.0
    warped = np.interp(np.clip(idx, 0, n_r - 1), np.arange(n_r), ref_prof)
    a = warped[valid] - warped[valid].mean()
    b = test_prof[valid] - test_prof[valid].mean()
    best = (0.0, -2.0)
    for off in range(-max_off, max_off + 1):
        if off == 0:
            aa, bb = a, b
        elif off > 0:
            aa, bb = a[:-off], b[off:]
        else:
            aa, bb = a[-off:], b[:off]
        if len(aa) < 50:
            continue
        aa = aa - aa.mean()
        bb = bb - bb.mean()
        den = np.linalg.norm(aa) * np.linalg.norm(bb)
        if den == 0:
            continue
        c = float(np.dot(aa, bb) / den)
        if c > best[1]:
            best = (float(off), c)
    return best


def warp_ref(ref, sx, sy, ox, oy, out_w, out_h):
    """Sample `ref` into an out_w x out_h grid: test(x,y) <- ref((x-ox)/sx, (y-oy)/sy)."""
    xs = (np.arange(out_w) - ox) / sx
    ys = (np.arange(out_h) - oy) / sy
    xs_c = np.clip(xs, 0, ref.shape[1] - 1)
    ys_c = np.clip(ys, 0, ref.shape[0] - 1)
    x0 = np.floor(xs_c).astype(int)
    y0 = np.floor(ys_c).astype(int)
    x1 = np.clip(x0 + 1, 0, ref.shape[1] - 1)
    y1 = np.clip(y0 + 1, 0, ref.shape[0] - 1)
    fx = (xs_c - x0)[None, :, None]
    fy = (ys_c - y0)[:, None, None]
    r = ref
    top = r[y0][:, x0] * (1 - fx) + r[y0][:, x1] * fx
    bot = r[y1][:, x0] * (1 - fx) + r[y1][:, x1] * fx
    return top * (1 - fy) + bot * fy


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--ref", required=True)
    ap.add_argument("--test", required=True)
    ap.add_argument("--auto", action="store_true", help="use the magenta frame (quality-lite.html)")
    ap.add_argument("--crop", default="")
    ap.add_argument("--bands", action="store_true", help="fixed bands of quality-test.html")
    ap.add_argument("--shift", type=int, default=6)
    ap.add_argument("--patch", default="")
    ap.add_argument("--json", default="")
    ap.add_argument("--dump", default="", help="directory: write ref_r.png / test_a.png for visual checks")
    args = ap.parse_args()

    ref = load(args.ref)
    test = load(args.test)
    out = {"ok": True}

    if args.auto:
        rf = frame_inner(ref)
        tf = frame_inner(test)
        if not rf or not tf:
            print(json.dumps({"ok": False, "error": "measuring frame not found",
                              "refFrame": bool(rf), "testFrame": bool(tf)}))
            return 2
        rx0, ry0, rx1, ry1, rtl, rtb = rf
        tx0, ty0, tx1, ty1, ttl, ttb = tf
        # content edges inside the magenta frame
        r_l, r_r = rx0 + rtl, rx1 - rtl + 1
        r_t, r_b = ry0 + max(rtl, 12), ry1 - rtb + 1
        t_l, t_r = tx0 + ttl, tx1 - ttl + 1
        t_t = ty0 + max(ttl, 12) if ty0 > 3 else 0      # top border may be cut by the app fit
        t_b = ty1 - ttb + 1
        ref_c = ref[r_t:r_b, r_l:r_r]
        test_c = test[t_t:t_b, t_l:t_r]
        out["ref_frame"] = [int(r_l), int(r_t), int(r_r), int(r_b)]
        out["test_frame"] = [int(t_l), int(t_t), int(t_r), int(t_b)]
        sx = (t_r - t_l) / max(ref_c.shape[1], 1)
        # vertical scale+offset from the row profile (the page has strong horizontal structure)
        rp = row_profile(ref_c)
        tp = row_profile(test_c)
        best = (sx, 0.0, -2.0)
        for cand in np.arange(0.94, 1.061, 0.005):
            oy, c = axis_offset(rp, tp, cand * sx, max_off=140)
            if c > best[2]:
                best = (cand * sx, oy, c)
        sy, oy, corr = best
        # fine refinement on the high-passed row profile (text rows dominate there)
        def highpass(p, k=15):
            ker = np.ones(k) / k
            sm = np.convolve(p, ker, mode="same")
            return p - sm
        rph, tph = highpass(rp), highpass(tp)
        best2 = (sy, oy, -2.0)
        for cand in np.arange(sy - 0.014, sy + 0.014 + 1e-9, 0.0005):
            oy2, c2 = axis_offset(rph, tph, cand, max_off=50)
            if c2 > best2[2]:
                best2 = (cand, oy2, c2)
        sy, oy = best2[0], best2[1]
        corr = max(corr, best2[2])
        out.update({"sx": round(sx, 4), "sy": round(sy, 4), "oy": round(oy, 1),
                    "align_corr": round(corr, 5),
                    "test_size": [int(t_r - t_l), int(t_b - t_t)],
                    "ref_size": [int(ref_c.shape[1]), int(ref_c.shape[0])]})
        ref_w = warp_ref(ref_c, sx, sy, 0.0, oy, t_r - t_l, t_b - t_t)
        test_a = test_c
        h, w = test_a.shape[:2]

        def region(y_from, y_to, x_from=0.02, x_to=0.98):
            y1, y2 = int(h * y_from), int(h * y_to)
            x1, x2 = int(w * x_from), int(w * x_to)
            return ref_w[y1:y2, x1:x2], test_a[y1:y2, x1:x2]

        # rectangles only: the text band skips the app HUD in the top-left corner
        regions = {
            "text": (0.005, 0.135, 0.35, 0.98),
            "gradient": (0.135, 0.275, 0.02, 0.98),
            "bars": (0.275, 0.385, 0.02, 0.98),
            "lines": (0.385, 0.470, 0.02, 0.98),
            "detail": (0.470, 0.600, 0.02, 0.98),
            "all": (0.005, 0.945, 0.32, 0.98),
            "all2": (0.14, 0.945, 0.02, 0.98),
        }
        out["bands"] = {}
        for name, spec in regions.items():
            rr, tt = region(*spec)
            if rr.shape[0] < 8 or rr.shape[1] < 8:
                continue
            out["bands"][name] = metrics(rr, tt)
        out["all"] = out["bands"].get("all2", out["bands"].get("all", {}))
        out.update({"psnr_rgb": out["all"].get("psnr_rgb"), "mae": out["all"].get("mae")})
    else:
        if args.crop:
            box = tuple(int(v) for v in args.crop.split(","))
            ref_c, test_c = crop(ref, box), crop(test, box)
        elif args.bands:
            bands = {"text": (420, 0, 2560, 215), "gradient": (0, 228, 2560, 530),
                     "bars": (0, 1212, 2560, 1352), "all": (0, 0, 2560, 1600)}
            out["bands"] = {}
            for name, bx in bands.items():
                out["bands"][name] = metrics(crop(ref, bx), crop(test, bx))
            ref_c, test_c = ref, test
        else:
            ref_c, test_c = ref, test
        patch = tuple(int(v) for v in args.patch.split(",")) if args.patch else None
        dx, dy, corr = best_shift(ref_c, test_c, args.shift, patch)
        test_c = shift_img(test_c, dx, dy)
        out["shift"] = [int(dx), int(dy)]
        out["corr"] = round(corr, 5)
        out.update(metrics(ref_c, test_c))

    print(json.dumps(out))
    if args.dump and args.auto:
        import os
        os.makedirs(args.dump, exist_ok=True)
        Image.fromarray(np.clip(ref_w, 0, 255).astype(np.uint8)).save(os.path.join(args.dump, "ref_r.png"))
        Image.fromarray(np.clip(test_a, 0, 255).astype(np.uint8)).save(os.path.join(args.dump, "test_a.png"))
        d = np.abs(ref_w - test_a).mean(axis=2)
        Image.fromarray(np.clip(d * 4, 0, 255).astype(np.uint8)).save(os.path.join(args.dump, "diff.png"))
    if args.json:
        with open(args.json, "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False)
    return 0


if __name__ == "__main__":
    sys.exit(main())
