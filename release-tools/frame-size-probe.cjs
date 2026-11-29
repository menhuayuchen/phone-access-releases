#!/usr/bin/env node
/**
 * 逐帧体积探针（判"一下子清晰一下模糊"到底是 RC 锯齿还是别的）
 *
 * 原理：同一路 H.264 码流里，**每帧字节数**是画质的直接代理（QP 高 → 帧小 → 糊）。
 *   · 稳定的一条线 —— RC 健康；
 *   · 每个 IDR 之后连续若干帧掉到很低再爬回来 —— VBV 太小，RC 在"还债"，观感就是每 2 秒糊一下；
 *   · 一直很小 —— 目标码率根本没被执行（被 VBV/队列/上限压住）。
 *
 * 用法：
 *   node release-tools\frame-size-probe.cjs [秒数=12] [--json]
 *
 * 退出码 0（探针只报告，不判定）。注意：它自己会挂一路观众，采完立刻断开。
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
if (!DIR || !fs.existsSync(path.join(DIR, 'screen.key'))) {
  console.error('找不到安装目录或 screen.key：' + DIR);
  process.exit(2);
}
const req = createRequire(path.join(DIR, 'package.json'));
const WebSocket = req('ws');
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();

const SECS = Number(process.argv[2]) || 12;
const AS_JSON = process.argv.includes('--json');
const PORT = Number(process.env.PA_PORT || 8660);

const frames = [];   // {t, key, bytes}
const t0 = Date.now();
const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws-h264?k=' + encodeURIComponent(key) + '&s=sizeprobe-' + Date.now() + '&client=sizeprobe');
ws.on('message', (buf, isBinary) => {
  if (!isBinary || buf.length < 9) return;
  frames.push({ t: (Date.now() - t0) / 1000, key: !!(buf[4] & 1), bytes: buf.length - 9 });
});
ws.on('error', (e) => { console.error('WS 错误：' + e.message); });

setTimeout(() => {
  try { ws.close(); } catch { }
  const secs = (Date.now() - t0) / 1000;
  if (!frames.length) { console.error('没收到帧（编码器没跑 / 没观众 / 端口不对）'); process.exit(1); }

  const all = frames.map(f => f.bytes);
  const pct = (arr, p) => { const a = arr.slice().sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.max(0, Math.floor(a.length * p)))]; };
  const totalBytes = all.reduce((a, b) => a + b, 0);
  const mbps = (totalBytes * 8 / secs / 1e6);

  // 按 GOP 切开：每个 IDR 到下一个 IDR 前一帧
  const gops = [];
  let cur = null;
  for (const f of frames) {
    if (f.key) { cur = { key: f.bytes, at: f.t, p: [] }; gops.push(cur); }
    else if (cur) cur.p.push(f.bytes);
  }
  const whole = gops.filter(g => g.p.length >= 20);

  const out = {
    secs: +secs.toFixed(1),
    frames: frames.length,
    fps: +(frames.length / secs).toFixed(1),
    keyframes: gops.length,
    mbps: +mbps.toFixed(2),
    bytes: { p10: pct(all, 0.1), p50: pct(all, 0.5), p90: pct(all, 0.9), max: Math.max(...all) },
    gops: whole.map(g => {
      const avg = g.p.reduce((a, b) => a + b, 0) / g.p.length;
      const head = g.p.slice(0, 10);
      const headAvg = head.reduce((a, b) => a + b, 0) / head.length;
      const tail = g.p.slice(Math.floor(g.p.length / 2));
      const tailAvg = tail.reduce((a, b) => a + b, 0) / tail.length;
      return {
        keyKB: +(g.key / 1024).toFixed(1),
        avgKB: +(avg / 1024).toFixed(1),
        headKB: +(headAvg / 1024).toFixed(1),
        tailKB: +(tailAvg / 1024).toFixed(1),
        headVsTail: +(headAvg / Math.max(1, tailAvg)).toFixed(2),
        frames: g.p.length + 1,
      };
    }),
  };

  if (AS_JSON) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }

  console.log('采样 ' + out.secs + 's   ' + out.frames + ' 帧（' + out.fps + ' fps）   关键帧 ' + out.keyframes + ' 个   实到 ' + out.mbps + ' Mbps');
  console.log('每帧字节  p10=' + out.bytes.p10 + '  p50=' + out.bytes.p50 + '  p90=' + out.bytes.p90 + '  max=' + out.bytes.max);
  console.log('');
  console.log('GOP#   关键帧     后续帧均值   头10帧均值   后半均值   头/后半');
  out.gops.forEach((g, i) => {
    console.log(String(i + 1).padStart(3) + '   ' + (g.keyKB + 'KB').padStart(9) + '   '
      + (g.avgKB + 'KB').padStart(10) + '   ' + (g.headKB + 'KB').padStart(10) + '   '
      + (g.tailKB + 'KB').padStart(9) + '   ' + g.headVsTail.toFixed(2).padStart(6));
  });
  const meanRatio = out.gops.length ? out.gops.reduce((a, g) => a + g.headVsTail, 0) / out.gops.length : 0;
  console.log('');
  console.log('头/后半 均值 = ' + meanRatio.toFixed(2) + '  （> 1.4 = IDR 之后明显"饿死"再爬回来 → 锯齿；≈1 = RC 平稳）');
  console.log('关键帧/平均帧体积比 = ' + (out.gops.length && out.bytes.p50 ? (out.gops.reduce((a, g) => a + g.keyKB, 0) / out.gops.length / (out.bytes.p50 / 1024)).toFixed(1) : '?'));
  process.exit(0);
}, SECS * 1000);
