#!/usr/bin/env node
/**
 * 把一路 WS+H.264/HEVC 画面原样落到本地（Annex-B），并记下每帧的到达时间/字节数/是否关键帧。
 *
 * 为什么需要：手机上的"整个屏幕反复闪动/一下清晰一下模糊"分不清是**编码端**（RC/色调映射）
 * 还是**手机端**（解码/合成/亮度）。把服务端真正发出去的那一路码流解出来逐帧量亮度和锐度，
 * 就能一刀切开：PC 侧稳 + 手机侧闪 = 手机侧问题；PC 侧就闪 = 编码/采集问题。
 *
 * 用法：node release-tools\stream-dump.cjs [秒数=8] [--out 目录]
 * 产物：<out>\dump.h265|dump.h264 + <out>\frames.csv（idx,ms,key,bytes）
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess');
const req = createRequire(path.join(DIR, 'package.json'));
const WebSocket = req('ws');
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();
const PORT = Number(process.env.PA_PORT || 8660);

const SECS = Number(process.argv[2]) || 8;
const oi = process.argv.indexOf('--out');
const OUT = oi > 0 ? process.argv[oi + 1] : path.join(__dirname, '..', 'test-tools', '_blur');
fs.mkdirSync(OUT, { recursive: true });

let dumpPath = path.join(OUT, 'dump.bin');
let stream = null;
const csv = [];
const t0 = Date.now();

function annexB(payload) {
  // 帧体 = 连续 [u32BE len][NAL]... → 改写成 Annex-B 起始码
  const out = [];
  let p = 0;
  while (p + 4 <= payload.length) {
    const n = payload.readUInt32BE(p); p += 4;
    if (n <= 0 || p + n > payload.length) break;
    out.push(Buffer.from([0, 0, 0, 1]));
    out.push(payload.subarray(p, p + n));
    p += n;
  }
  return Buffer.concat(out);
}

const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws-h264?k=' + encodeURIComponent(key) + '&s=dump-' + Date.now() + '&client=dump');
let fd = null;
ws.on('message', (buf, isBinary) => {
  if (!isBinary) {
    // init JSON
    try {
      const j = JSON.parse(String(buf));
      const kind = String(j.kind || (j.codec && String(j.codec).startsWith('avc') ? 'h264' : 'hevc'));
      dumpPath = path.join(OUT, kind === 'h264' ? 'dump.h264' : 'dump.h265');
      stream = { kind, w: j.width, h: j.height, timescale: j.timescale };
      fd = fs.openSync(dumpPath, 'w');
      try { fs.writeFileSync(path.join(OUT, 'init.json'), JSON.stringify(j, null, 1), 'utf8'); } catch (e) { }
      console.log('init: ' + kind + ' ' + j.width + 'x' + j.height + (j.sampleEntry ? ' ' + j.sampleEntry : '') + ' -> ' + dumpPath);
    } catch (e) { }
    return;
  }
  if (buf.length < 9) return;
  const ts = buf.readUInt32BE(0);
  const flags = buf[4];
  const len = buf.readUInt32BE(5);
  const payload = buf.subarray(9, 9 + len);
  if (fd) { try { fs.writeSync(fd, annexB(payload)); } catch (e) { } }
  csv.push([csv.length, Date.now() - t0, (flags & 1) ? 1 : 0, len].join(','));
});
ws.on('error', (e) => console.error('WS: ' + e.message));

setTimeout(() => {
  try { ws.close(); } catch { }
  if (fd) { try { fs.closeSync(fd); } catch { } }
  fs.writeFileSync(path.join(OUT, 'frames.csv'), 'idx,ms,key,bytes\n' + csv.join('\n'), 'utf8');
  const kb = fs.existsSync(dumpPath) ? (fs.statSync(dumpPath).size / 1024).toFixed(0) : 0;
  console.log('帧数 ' + csv.length + '（' + (csv.length / SECS).toFixed(1) + ' fps）  码流 ' + kb + 'KB  -> ' + dumpPath);
  console.log('帧表 -> ' + path.join(OUT, 'frames.csv'));
  process.exit(0);
}, SECS * 1000);
