#!/usr/bin/env node
/**
 * 四档位画面稳定性矩阵（真机）
 *
 * 对「全自动 / 帧率自动 / 码率自动 / 全手动」逐个：下发该档位 → 等收敛 → 用
 * test-tools/phone_blur_scan.py 一边截手机屏一边抓 /h264-status，然后把锐度波动、
 * 亮度波动、分辨率/帧率/码率变化次数、编码器重建次数汇总成一张表。
 *
 * 用法：
 *   node test-tools\mode-matrix.cjs --modes auto,fps,kbps,manual --settle 20 --sec 30
 *   node test-tools\mode-matrix.cjs --modes manual --sec 40 --label "动态"
 *
 * 说明：档位是**按页面同样的 body** POST 到 /h264-quality 的（带 client），
 * 不是点 UI —— 页面只在用户改设置时才发 POST（实测 9 分钟只有 2 次），不会被它盖回去。
 */
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFileSync } = require('child_process');

const DIR = path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess');
const KEY = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();
const PORT = Number(process.env.PA_PORT || 8660);
const CID = process.env.PA_CLIENT || 'cgr6dio';
const ADB = 'D:\\android-toolchain\\sdk\\platform-tools\\adb.exe';
const SERIAL = process.env.PA_SERIAL || '3B161X00YLS00000';
const LOG = path.join(DIR, 'screen-server.log');
const ROOT = path.join(__dirname, '..');
const BLUR = path.join(ROOT, 'test-tools', '_blur');
fs.mkdirSync(BLUR, { recursive: true });

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const MODES = String(arg('modes', 'auto,fps,kbps,manual')).split(',').map((s) => s.trim());
const SETTLE = Number(arg('settle', 20));
const SEC = Number(arg('sec', 30));
const LABEL = String(arg('label', '静态'));

const BODIES = {
  auto: { auto: true, autoFps: true, autoKbps: true },
  fps: { auto: false, autoFps: true, autoKbps: false, width: 2560, kbps: 100000 },
  kbps: { auto: false, autoFps: false, autoKbps: true, width: 2560, fps: 120 },
  manual: { auto: false, autoFps: false, autoKbps: false, width: 2560, fps: 120, kbps: 100000 },
};
const NAMES = { auto: '全自动', fps: '帧率自动', kbps: '码率自动', manual: '全手动' };

function req(method, p, body) {
  return new Promise((res) => {
    const data = body ? JSON.stringify(body) : '';
    const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method, timeout: 25000, agent: false, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (rs) => {
      let b = ''; rs.on('data', (d) => { b += d; }); rs.on('end', () => { try { res(JSON.parse(b)); } catch { res(null); } });
    });
    r.on('error', () => res(null)); r.on('timeout', () => { r.destroy(); res(null); });
    if (data) r.write(data);
    r.end();
  });
}

function logLen() { try { return fs.statSync(LOG).size; } catch { return 0; } }
function logSlice(from) {
  try { const b = fs.readFileSync(LOG); return b.toString('utf8', Math.min(from, b.length)); } catch { return ''; }
}

function stats(csv) {
  const lines = csv.trim().split('\n').slice(1);
  const rows = lines.map((l) => l.split('\t')).filter((c) => c.length >= 16 && c[1] !== 'SCREENCAP_FAIL');
  if (!rows.length) return null;
  const num = (i) => rows.map((r) => Number(r[i])).filter((v) => isFinite(v));
  const sharp = num(1), lum = num(4);
  const last = rows[rows.length - 1];
  const sres = (last[18] && last[18] !== 'None') ? (last[18] + 'x' + last[19]) : '?';
  const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
  const min = (a) => Math.min(...a), max = (a) => Math.max(...a);
  const sd = (a) => { const m = mean(a); return Math.sqrt(mean(a.map((v) => (v - m) * (v - m)))); };
  const sm = mean(sharp);
  let changes = 0;
  for (let i = 1; i < rows.length; i++) {
    if (rows[i][5] + 'x' + rows[i][6] + '|' + rows[i][7] + '|' + rows[i][15] + '|' + rows[i][16] !==
        rows[i - 1][5] + 'x' + rows[i - 1][6] + '|' + rows[i - 1][7] + '|' + rows[i - 1][15] + '|' + rows[i - 1][16]) changes++;
  }
  return {
    n: rows.length,
    sharpMean: +sm.toFixed(2), sharpMin: +min(sharp).toFixed(2), sharpMax: +max(sharp).toFixed(2),
    sharpCV: +(100 * sd(sharp) / Math.max(1e-6, sm)).toFixed(1),
    dipRatio: +(min(sharp) / Math.max(1e-6, sm)).toFixed(2),
    lumMin: +min(lum).toFixed(1), lumMax: +max(lum).toFixed(1),
    res: sres,
    fps: rows[rows.length - 1][7], codec: rows[rows.length - 1][15],
    changes,
  };
}

(async () => {
  const out = [];
  for (const m of MODES) {
    const body = { ...BODIES[m], client: CID, persist: false };
    if (!body.width) delete body.width;
    if (!body.fps) delete body.fps;
    if (!body.kbps) delete body.kbps;
    console.log('\n=== ' + NAMES[m] + '（settle ' + SETTLE + 's, 采样 ' + SEC + 's）===');
    const r = await req('POST', '/h264-quality?k=' + encodeURIComponent(KEY), body);
    console.log('  POST -> ' + JSON.stringify(r && (r.ok !== undefined ? { ok: r.ok } : r)).slice(0, 120));
    await new Promise((s) => setTimeout(s, SETTLE * 1000));
    const st0 = await req('GET', '/h264-status?k=' + encodeURIComponent(KEY));
    const lastModeLine = (() => {
      try {
        const t = fs.readFileSync(LOG, 'utf8');
        const m = t.match(/h264: \[mode\][^\n]*/g);
        return m ? m[m.length - 1].replace('h264: ', '') : '?';
      } catch { return '?'; }
    })();
    console.log('  ' + lastModeLine);
    console.log('  收敛后: ' + (st0 ? st0.width + 'x' + st0.height + '@' + st0.fps + ' ' + st0.codec + ' abr=' + ((st0.abr && st0.abr.kbps) || 0) + ' mode=' + (st0.policy && st0.policy.mode) : '?'));

    const from = logLen();
    let csv = '';
    try {
      csv = execFileSync('python', ['phone_blur_scan.py', '--sec', String(SEC), '--interval', '1.0', '--serial', SERIAL],
        { cwd: path.join(ROOT, 'test-tools'), encoding: 'utf8', maxBuffer: 8 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch (e) { console.log('  采样失败: ' + (e.message || e)); }
    const add = logSlice(from);
    const rebuilds = (add.match(/重建编码器|h264: \[native\] start /g) || []).length;
    const s = stats(csv);
    if (!s) { console.log('  没有有效样本'); continue; }
    // 硬指标：这段时间里服务端到底丢了多少帧（不依赖截屏，拍半帧不影响它）
    let drops0 = 0, drops1 = 0, dec0 = 0, disp0 = 0;
    try { drops0 = Number(st0.wsDrops) || 0; dec0 = Number(st0.cliHealth && st0.cliHealth.decFps) || 0; disp0 = Number(st0.cliHealth && st0.cliHealth.dispFps) || 0; } catch { }
    const st1 = await req('GET', '/h264-status?k=' + encodeURIComponent(KEY));
    try { drops1 = Number(st1.wsDrops) || 0; } catch { }
    s.dropDelta = drops1 - drops0;
    s.present0 = dec0 ? Math.round(100 * disp0 / dec0) : 0;
    if (st1 && st1.cliHealth) s.present1 = st1.cliHealth.decFps ? Math.round(100 * st1.cliHealth.dispFps / st1.cliHealth.decFps) : 0;
    s.mode = NAMES[m]; s.label = LABEL; s.rebuilds = rebuilds;
    out.push(s);
    console.log('  锐度 mean=' + s.sharpMean + ' min=' + s.sharpMin + ' CV=' + s.sharpCV + '% 亮度 ' + s.lumMin + '~' + s.lumMax
      + '  变化=' + s.changes + ' 次  重建=' + rebuilds + '  丢帧Δ=' + s.dropDelta + '  上屏率≈' + s.present1 + '%'
      + '  → ' + s.res + '@' + s.fps + ' ' + s.codec);
  }

  console.log('\n\n模式\t标签\t稳态\t锐度均值\t最低\tCV%\t最低/均值\t亮度范围\t参数变化\t重建\t丢帧Δ\t上屏率%');
  for (const s of out) {
    console.log([s.mode, s.label, s.res + '@' + s.fps, s.sharpMean, s.sharpMin, s.sharpCV, s.dipRatio,
      s.lumMin + '~' + s.lumMax, s.changes, s.rebuilds, s.dropDelta, s.present1].join('\t'));
  }
  const f = path.join(BLUR, 'matrix-' + Date.now() + '.json');
  fs.writeFileSync(f, JSON.stringify(out, null, 1), 'utf8');
  console.log('\n结果 JSON -> ' + f);
})();
