#!/usr/bin/env node
/**
 * 状态时间轴：每秒拉一次 /h264-status，记录"分辨率/帧率/码率/编码器"到底什么时候变过。
 * 用途：给"一下清晰一下模糊"取证 —— 每次 width/fps/codec 变化 = 编码器重建 = 用户看到一次清晰度突变。
 *
 * 用法：node test-tools\status-timeline.cjs [秒数=180] [--out 文件]
 */
const fs = require('fs');
const path = require('path');
const http = require('http');

const DIR = path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess');
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();
const SECS = Number(process.argv[2]) || 180;
const outArg = process.argv.indexOf('--out');
const outFile = outArg > 0 ? process.argv[outArg + 1] : '';
const PORT = Number(process.env.PA_PORT || 8660);

function get() {
  return new Promise((res) => {
    const req = http.get({ host: '127.0.0.1', port: PORT, path: '/h264-status?k=' + encodeURIComponent(key), timeout: 3000 }, (r) => {
      let b = '';
      r.on('data', (d) => { b += d; });
      r.on('end', () => { try { res(JSON.parse(b)); } catch { res(null); } });
    });
    req.on('error', () => res(null));
    req.on('timeout', () => { req.destroy(); res(null); });
  });
}

const rows = [];
const t0 = Date.now();
let prev = '';
const changes = [];

(async () => {
  while (Date.now() - t0 < SECS * 1000) {
    const s = await get();
    const t = +((Date.now() - t0) / 1000).toFixed(1);
    if (!s) { rows.push([t, 'ERR']); await new Promise((r) => setTimeout(r, 1000)); continue; }
    const ch = s.cliHealth || {};
    const sig = [s.width, s.height, s.fps, s.kbps, s.codec, s.encoder, s.abrKbps, s.viewers].join('|');
    const row = [t, s.width + 'x' + s.height, s.fps, s.kbps, s.codec, s.encoder, s.abrKbps,
      (s.abr && s.abr.kbps) || 0, s.viewers, ch.decFps, ch.dispFps, s.wsDrops, s.frameAgeMs, s.motion];
    rows.push(row);
    if (prev && sig !== prev) changes.push({ t, prev, now: sig, row });
    prev = sig;
    await new Promise((r) => setTimeout(r, 1000));
  }

  const hdr = 't\tres\tfps\tkbps\tcodec\tenc\tabrCeil\tabrKbps\tviewers\tdecFps\tdispFps\twsDrops\tframeAge\tmotion';
  console.log(hdr);
  for (const r of rows) console.log(r.join('\t'));
  console.log('\n=== 变化点（每次 = 编码器重建/链路突变） ===');
  if (!changes.length) console.log('（无）');
  for (const c of changes) {
    console.log('t=' + c.t + 's  ' + c.prev + '  ->  ' + c.now);
  }
  console.log('\n共 ' + changes.length + ' 次变化 / ' + SECS + ' 秒');
  if (outFile) {
    fs.writeFileSync(outFile, [hdr].concat(rows.map((r) => r.join('\t'))).join('\n'), 'utf8');
    console.log('csv -> ' + outFile);
  }
})();
