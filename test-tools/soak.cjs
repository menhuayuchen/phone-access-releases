// soak.cjs —— 长时稳定性观察（今天改动多，需要盯回归）
// 采样：/h264-status + 页面 diag，每 15 秒一次；同时扫日志里的异常行。
// 关注：帧率掉没掉、有没有重连/重启编码器、rtt 是否漂、有没有花屏/丢帧累计、
//       观众是否掉线（viewers 0 且之前不是 0 = 断过）。
// 用法：node test-tools\soak.cjs --minutes=30 --tag=soak1
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const arg = (n, d) => {
  const h = process.argv.find((a) => a.startsWith('--' + n + '='));
  return h ? h.slice(n.length + 3) : d;
};
const MIN = Number(arg('minutes', 30));
const TAG = arg('tag', 'soak');
const KEY = arg('key', '43ed48b48f6f3d8665faddf9d33555b4');
const BASE = arg('base', 'http://127.0.0.1:8660');
const LOG = arg('log', path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess', 'screen-server.log'));
const OUTDIR = path.join(__dirname, '..', '.p1-avsync', 'netlab', 'runs');
const INTERVAL = Number(arg('interval', 15)) * 1000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function get(p) {
  return new Promise((resolve) => {
    const req = http.get(BASE + p + (p.includes('?') ? '&' : '?') + 'k=' + KEY, { timeout: 6000 }, (res) => {
      let b = '';
      res.on('data', (c) => { b += c; });
      res.on('end', () => resolve(b));
    });
    req.on('error', () => resolve(''));
    req.on('timeout', () => { try { req.destroy(); } catch { } resolve(''); });
  });
}
function jget(p) {
  return get(p).then((s) => { try { return JSON.parse(s); } catch { return null; } });
}
// 取日志里**最后一条**匹配的行（只用于读 diag 当前值；不参与计数，所以重复读无副作用）
function tailLast(needle) {
  try {
    const fd = fs.openSync(LOG, 'r');
    const st = fs.fstatSync(fd);
    const len = Math.min(st.size, 200000);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, st.size - len);
    fs.closeSync(fd);
    const arr = buf.toString('utf8').split('\n').filter((l) => l && l.indexOf(needle) >= 0);
    return arr.length ? arr[arr.length - 1] : '';
  } catch { return ''; }
}

// 2026-11-20（修假阳性）：原来每轮重扫日志最后 200 行 → 同一条 "viewer connected"
// 会被重复计成多次重连（试跑报 reconnects=3，实际 0）。改成**只读新增字节**。
let logPos = 0;
try { logPos = fs.statSync(LOG).size; } catch { }
function readNewLog() {
  try {
    const st = fs.statSync(LOG);
    if (st.size < logPos) logPos = 0;          // 轮转/截断
    if (st.size === logPos) return '';
    const len = st.size - logPos;
    const buf = Buffer.alloc(len);
    const fd2 = fs.openSync(LOG, 'r');
    fs.readSync(fd2, buf, 0, len, logPos);
    fs.closeSync(fd2);
    logPos = st.size;
    return buf.toString('utf8');
  } catch { return ''; }
}

(async () => {
  try { fs.mkdirSync(OUTDIR, { recursive: true }); } catch { }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const out = path.join(OUTDIR, 'soak-' + TAG + '-' + stamp + '.jsonl');
  const fd = fs.openSync(out, 'w');
  const t0 = Date.now();
  let lastViewers = -1;
  const stats = { samples: 0, fpsMin: 999, fpsSum: 0, rttMax: 0, dropMax: 0, reconnects: 0, offline: 0, restarts: 0, closed: 0, decodeErr: 0 };
  const procPids = new Set();
  console.log('[soak] 开始 ' + MIN + ' 分钟，每 ' + INTERVAL / 1000 + 's 采一次 → ' + out);

  while (Date.now() - t0 < MIN * 60000) {
    const s = await jget('/h264-status');
    const h = await get('/health');
    const diag = tailLast('wc264-diag');
    const num = (re, src) => { const m = re.exec(src || ''); return m ? Number(m[1]) : null; };
    const rec = {
      t: Math.round((Date.now() - t0) / 1000),
      viewers: s ? Number(s.viewers) : null,
      w: s ? s.width : null, h: s ? s.height : null, fps: s ? s.fps : null, abr: s ? s.abrKbps : null,
      dual: s ? !!(s.dual && s.dual.on) : null,
      diagFps: num(/fps=(\d+)/, diag), mbps: num(/mbps=(\d+)/, diag), rtt: num(/rtt=([\d.]+)/, diag),
      drop: num(/drop=(\d+)/, diag), pli: num(/pli=(\d+)/, diag), lost: num(/lost=(\d+)/, diag),
      healthOk: h.indexOf('ok') === 0,
    };
    fs.writeSync(fd, JSON.stringify(rec) + '\n');
    stats.samples++;
    if (rec.diagFps != null) { stats.fpsMin = Math.min(stats.fpsMin, rec.diagFps); stats.fpsSum += rec.diagFps; }
    if (rec.rtt != null) stats.rttMax = Math.max(stats.rttMax, rec.rtt);
    if (rec.drop != null) stats.dropMax = Math.max(stats.dropMax, rec.drop);
    if (lastViewers > 0 && rec.viewers === 0) stats.offline++;
    lastViewers = rec.viewers;
    // 日志异常（只看本轮新增的行，避免重复计数）
    const chunk = readNewLog();
    const newLines = chunk.split('\n').filter(Boolean);
    const bad = newLines.filter((l) => /viewer connected|viewer closed|重启编码器|h264ForceRestart|Decoding error|花屏/.test(l));
    if (bad.some((l) => /viewer connected/.test(l))) stats.reconnects++;
    if (bad.some((l) => /viewer closed/.test(l))) stats.closed++;
    if (bad.some((l) => /重启编码器|h264ForceRestart/.test(l))) stats.restarts++;
    if (bad.some((l) => /Decoding error|花屏/.test(l))) stats.decodeErr++;
    process.stdout.write('[soak] t=' + rec.t + 's v=' + rec.viewers + ' ' + rec.w + 'x' + rec.h + '@' + rec.fps
      + ' abr=' + rec.abr + ' diagfps=' + rec.diagFps + ' rtt=' + rec.rtt + ' drop=' + rec.drop + '\n');
    await sleep(INTERVAL);
  }
  fs.closeSync(fd);
  const summary = {
    ok: true, tag: TAG, minutes: MIN, samples: stats.samples,
    fpsMin: stats.fpsMin === 999 ? null : stats.fpsMin,
    fpsAvg: stats.samples ? Math.round(stats.fpsSum / stats.samples) : null,
    rttMax: stats.rttMax, dropMax: stats.dropMax,
    offlineEvents: stats.offline, reconnects: stats.reconnects, viewerClosed: stats.closed,
    encoderRestarts: stats.restarts, decodeErrors: stats.decodeErr,
    out,
  };
  console.log(JSON.stringify(summary, null, 2));
})();
