// sf-jank.cjs -- robust SurfaceFlinger frame-interval stats for one layer.
// Why this exists: cell-pro.ps1's built-in latency parser feeds every line into the
// interval list, including the "0 0 0" padding rows that a freshly-cleared buffer
// contains. Those produce one bogus (0 -> real timestamp) interval, which inflates
// p95 to ~7e8 ms and jank% to ~46% on some devices (seen on RMX8899 / Android 16).
//
// This tool keeps only rows whose three columns are all present, non-zero and below
// the INT64_MAX "no frame" sentinel, then diffs consecutive actualPresentTime values.
//
// usage:
//   node sf-jank.cjs --layer='com.lightscreen.app/com.lightscreen.app.MainActivity#446774'
//   node sf-jank.cjs --layer='<exact layer>' --sec=1.5 --json
const cp = require('child_process');

const arg = (n, d) => {
  const h = process.argv.find((a) => a.startsWith('--' + n + '='));
  return h ? h.slice(n.length + 3) : d;
};
const ADB = arg('adb', process.env.PA_ADB || process.env.ADB || 'D:/android-toolchain/sdk/platform-tools/adb.exe');
const LAYER = arg('layer', '');
const SEC = Number(arg('sec', 1.2));
const AS_JSON = process.argv.includes('--json');
const SENTINEL = 9.0e18; // INT64_MAX / "no frame"

if (!LAYER) {
  console.error('need --layer=<exact layer with #id>');
  process.exit(2);
}

// NOTE: the layer name contains "(" "[" etc. adb joins argv into ONE shell command line,
// so those characters reach /system/bin/sh unquoted and blow up with "syntax error".
// Pass a single pre-quoted command string instead (this is what cell-pro.ps1 does).
const adb = (cmd, timeout = 20000) => {
  try { return cp.execFileSync(ADB, ['shell', cmd], { encoding: 'utf8', timeout, windowsHide: true }); }
  catch (e) { return String((e.stdout || '') + (e.stderr || '')); }
};
const shq = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

adb(`dumpsys SurfaceFlinger --latency-clear ${shq(LAYER)}`);
const t0 = Date.now();
cp.execFileSync(process.execPath, ['-e', `setTimeout(()=>{}, ${Math.round(SEC * 1000)})`], { windowsHide: true });
const txt = adb(`dumpsys SurfaceFlinger --latency ${shq(LAYER)}`);
const wall = (Date.now() - t0) / 1000;

const lines = String(txt).split(/\r?\n/);
let refreshMs = null;
const rows = [];
for (const raw of lines) {
  const t = raw.trim();
  if (!t) continue;
  const m3 = /^(\d+)\s+(\d+)\s+(\d+)$/.exec(t);
  if (m3) {
    const a = Number(m3[1]), b = Number(m3[2]), c = Number(m3[3]);
    if (a <= 0 || b <= 0 || c <= 0) continue;          // cleared padding
    if (a >= SENTINEL || b >= SENTINEL || c >= SENTINEL) continue; // "no frame"
    rows.push({ desired: a, actual: b, ready: c });
    continue;
  }
  if (refreshMs === null && /^\d+$/.test(t)) { refreshMs = Math.round(Number(t) / 1e6 * 100) / 100; }
}

const iv = [];
for (let i = 1; i < rows.length; i++) {
  const d = (rows[i].actual - rows[i - 1].actual) / 1e6; // ns -> ms
  if (d > 0 && d < 5000) iv.push(d);
}
iv.sort((x, y) => x - y);
const pct = (p) => (iv.length ? iv[Math.min(iv.length - 1, Math.floor(iv.length * p))] : null);
const p50 = pct(0.5);
const out = {
  layer: LAYER,
  wallSec: Math.round(wall * 100) / 100,
  refreshMs,
  validRows: rows.length,
  intervals: iv.length,
  impliedFps: iv.length ? Math.round((iv.length / wall) * 10) / 10 : null,
  p50Ms: p50 === null ? null : Math.round(p50 * 100) / 100,
  p95Ms: pct(0.95) === null ? null : Math.round(pct(0.95) * 100) / 100,
  maxMs: iv.length ? Math.round(iv[iv.length - 1] * 100) / 100 : null,
  jankPct: (p50 && iv.length) ? Math.round((iv.filter((v) => v > 1.5 * p50).length / iv.length) * 1000) / 10 : null,
};
if (AS_JSON) console.log(JSON.stringify(out));
else console.log(JSON.stringify(out, null, 2));
