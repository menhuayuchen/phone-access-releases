#!/usr/bin/env node
/**
 * ABR 上下自适应探针（可独立运行，也可被 smoke.mjs 导入）
 *
 * 目的：验证"网络差 → 降码率；网络恢复 → 自己爬回来"，以及会不会振荡（升→卡→降→升）。
 *
 * 重要（2026-11-18 踩过）：`/h264-status` 的 `kbps` 是**配置/请求上限**，
 * `abrKbps` 才是 ABR 实际下发给编码器的值。只看前者会得出"ABR 没反应"的错误结论。
 *
 * 独立运行：node release-tools\abr-probe.cjs [--hold 12] [--pause 8] [--after 32]
 * 被导入：  const { runAbrProbe } = require('./release-tools/abr-probe.cjs');
 *           const r = await runAbrProbe({ hold: 10, pause: 6, after: 28 });
 *           // r = { ok, baseAvg, gMin, gMax, lastBack, flips, lines }
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
const NODE_DIR = path.join(DIR, 'runtime');

function req(tryDir) {
  // 优先用生产 runtime 的 node_modules（那里有 ws），退化到项目自身的
  const bases = [tryDir, __dirname, path.join(__dirname, '..')];
  for (const b of bases) {
    try { return createRequire(path.join(b, 'package.json'))('ws'); } catch { }
  }
  try { return require('ws'); } catch { }
  return null;
}

async function runAbrProbe(opts = {}) {
  const HOLD = Number(opts.hold ?? 12);
  const PAUSE = Number(opts.pause ?? 8);
  const AFTER = Number(opts.after ?? 32);
  const BASE = opts.base || 'http://127.0.0.1:8660';
  const TIMEOUT_CAP = Number(opts.cap ?? 75);          // 安全上限：绝不无限等
  const lines = [];
  const say = (s) => { lines.push(s); if (opts.verbose) console.log(s); };

  const WebSocket = req(NODE_DIR);
  if (!WebSocket) return { ok: false, reason: '找不到 ws 模块', lines };

  let key = '';
  try { key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim(); } catch { }
  if (!key) return { ok: false, reason: '读不到 screen.key', lines };

  const st = async () => {
    try {
      const j = await (await fetch(BASE + '/h264-status?k=' + encodeURIComponent(key))).json();
      return { abr: Number(j.abrKbps) || 0, cfg: Number(j.kbps) || 0, w: j.width, fps: j.fps, gaps: j.wsGaps, drops: j.wsDrops };
    } catch { return null; }
  };

  const first = await st();
  if (!first) return { ok: false, reason: '服务端 /h264-status 不可达', lines };
  if (!first.abr) return { ok: false, reason: 'abrKbps 为 0（ABR 未初始化：可能没有观众 / 不是原生编码器）', lines };

  const samples = [];
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws-h264?k=' + encodeURIComponent(key));
  ws.binaryType = 'arraybuffer';
  let frames = 0;
  ws.on('message', () => { frames++; });
  ws.on('error', () => { });

  const t0 = Date.now();
  const el = () => String(((Date.now() - t0) / 1000) | 0).padStart(3);

  const done = new Promise((resolve) => {
    let opened = false;
    ws.on('open', () => {
      opened = true;
      setTimeout(() => {
        try { ws._socket.pause(); } catch { }
        say('  [' + el() + 's] **停读 ' + PAUSE + ' 秒**（制造 gap）');
        setTimeout(() => {
          try { ws._socket.resume(); } catch { }
          say('  [' + el() + 's] **恢复读取**（观察是否自己爬回来）');
        }, PAUSE * 1000);
      }, HOLD * 1000);
    });

    const timer = setInterval(async () => {
      const s = await st();
      if (!s) return;
      const t = Date.now() - t0;
      const mark = t < HOLD * 1000 ? '基线' : (t < (HOLD + PAUSE) * 1000 ? '卡住期' : '恢复期');
      samples.push({ mark, abr: s.abr, cfg: s.cfg, gaps: s.gaps, drops: s.drops });
      say('  [' + el() + 's] ' + mark.padEnd(6) + ' ABR=' + String(s.abr).padStart(6) + ' (配置 ' + s.cfg + ')  '
        + s.w + '@' + s.fps + '  gap=' + s.gaps + '  drop=' + s.drops + '  帧=' + frames);
    }, 2000);

    const finish = () => {
      clearInterval(timer);
      try { ws.close(); } catch { }
      resolve();
    };
    setTimeout(finish, (HOLD + PAUSE + AFTER) * 1000);
    setTimeout(finish, TIMEOUT_CAP * 1000);   // 双保险
    setTimeout(() => { if (!opened) finish(); }, 8000);   // 连不上也别卡死
  });

  await done;

  const base = samples.filter((x) => x.mark === '基线');
  const back = samples.filter((x) => x.mark === '恢复期');
  const avg = (a) => (a.length ? Math.round(a.reduce((p, c) => p + c.abr, 0) / a.length) : 0);
  // 判定按**整段采样**：实测 ABR 是在"卡住结束后的第一个 5 秒窗口"才降的（gap 先出现、tick 才反应），
  // 只统计"卡住期"会误判成"没降"。
  const all = samples.map((x) => x.abr).filter((v) => v > 0);
  if (!all.length) return { ok: false, reason: '采样为空（WS 没连上？）', lines };

  const gMin = Math.min(...all);
  const gMax = Math.max(...all);
  const baseAvg = avg(base);
  const lastBack = back.length ? back[back.length - 1].abr : 0;
  let flips = 0;
  for (let i = 2; i < back.length; i++) {
    const a = back[i - 1].abr - back[i - 2].abr;
    const b = back[i].abr - back[i - 1].abr;
    if (a > 0 && b < 0) flips++;
  }
  const dropped = gMin < baseAvg * 0.95;
  const recovered = lastBack > gMin * 1.05;
  const stable = flips <= 1;

  say('  基线均值 ' + baseAvg + '  全程最低 ' + gMin + '  期末 ' + lastBack + '  升后复降 ' + flips);
  return {
    ok: dropped && recovered && stable,
    baseAvg, gMin, gMax, lastBack, flips,
    dropped, recovered, stable,
    reason: !dropped ? '没降（ABR 没反应）' : (!recovered ? '没升回去' : (!stable ? '在振荡' : '')),
    lines,
  };
}

module.exports = { runAbrProbe };

if (require.main === module) {
  const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? Number(process.argv[i + 1]) : d; };
  console.log('');
  console.log('  ABR 上下自适应探针（ABR=实际下发，配置=上限）');
  console.log('  ' + '-'.repeat(100));
  runAbrProbe({ hold: arg('hold', 12), pause: arg('pause', 8), after: arg('after', 32), verbose: true }).then((r) => {
    console.log('  ' + '-'.repeat(100));
    if (r.ok) {
      console.log('  [OK] 双向自适应正常：降 ' + Math.round((1 - r.gMin / Math.max(1, r.baseAvg)) * 100) + '%，回升 +'
        + Math.round((r.lastBack / Math.max(1, r.gMin) - 1) * 100) + '%，振荡 ' + r.flips + ' 次');
    } else {
      console.log('  [FAIL] ' + r.reason);
    }
    console.log('');
    process.exit(r.ok ? 0 : 1);
  });
}
