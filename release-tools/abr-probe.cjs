#!/usr/bin/env node
/**
 * ABR 上下自适应探针
 *
 * 目的：验证"网络差 → 降码率；网络恢复 → 自己爬回来"这条闭环是否真的工作，
 * 以及**会不会振荡**（升→卡→降→升）。
 *
 * 做法：
 *   1. 连 /ws-h264 正常读 12 秒（基线，应保持在上限附近）
 *   2. 把 socket 读停 8 秒 → 服务端发送缓冲涨 → 丢帧 → gap 计数上升 → ABR 应该降
 *   3. 恢复读取 → 应该连续 3 个窗口（15 秒）干净后才慢慢往上爬
 *   全程每 2 秒打印一次当前 kbps / gap / drop，最后给出判定。
 *
 * 用法：node release-tools\abr-probe.cjs [--hold 12] [--pause 8] [--after 30]
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
const req = createRequire(path.join(DIR, 'package.json'));
const WebSocket = req('ws');
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();

const arg = (name, def) => {
  const i = process.argv.indexOf('--' + name);
  return i > 0 ? Number(process.argv[i + 1]) : def;
};
const HOLD = arg('hold', 12);
const PAUSE = arg('pause', 8);
const AFTER = arg('after', 30);

const st = async () => {
  try {
    const j = await (await fetch('http://127.0.0.1:8660/h264-status?k=' + encodeURIComponent(key))).json();
    // 2026-11-18：`kbps` 是配置/请求上限，`abrKbps` 才是 ABR 实际下发给编码器的值。
    // 探针必须看后者，否则会得出"ABR 没反应"的错误结论（我第一次就踩了这个）。
    return { abr: Number(j.abrKbps) || 0, cfg: Number(j.kbps) || 0, w: j.width, fps: j.fps, gaps: j.wsGaps, drops: j.wsDrops };
  } catch { return null; }
};

const ws = new WebSocket('ws://127.0.0.1:8660/ws-h264?k=' + encodeURIComponent(key));
ws.binaryType = 'arraybuffer';
let frames = 0;
ws.on('message', () => { frames++; });
ws.on('error', (e) => console.log('  ws error: ' + e.message));

const samples = [];
const t0 = Date.now();
const el = () => ((Date.now() - t0) / 1000).toFixed(0).padStart(3);

(async () => {
  console.log('');
  console.log('  ABR 上下自适应探针');
  console.log('  ' + '-'.repeat(96));
  ws.on('open', () => {
    console.log('  已连上 /ws-h264，正常读 ' + HOLD + ' 秒...');
    setTimeout(() => {
      // 制造背压：真停读，让服务端发送缓冲涨上去
      try { ws._socket.pause(); } catch { }
      console.log('  [' + el() + 's] **停读 ' + PAUSE + ' 秒**（制造 gap，ABR 应该降码率）');
      setTimeout(() => {
        try { ws._socket.resume(); } catch { }
        console.log('  [' + el() + 's] **恢复读取**（观察它是否自己爬回来）');
      }, PAUSE * 1000);
    }, HOLD * 1000);
  });

  const timer = setInterval(async () => {
    const s = await st();
    if (!s) return;
    const mark = (Date.now() - t0) < HOLD * 1000 ? '基线' : ((Date.now() - t0) < (HOLD + PAUSE) * 1000 ? '卡住期' : '恢复期');
    samples.push({ t: ((Date.now() - t0) / 1000) | 0, ...s, mark });
    console.log('  [' + el() + 's] ' + mark.padEnd(6) + ' ABR=' + String(s.abr).padStart(6) + ' (配置' + s.cfg + ')'
      + '  ' + s.w + '@' + s.fps + '  gap累计=' + s.gaps + '  drop累计=' + s.drops + '  帧=' + frames);
  }, 2000);

  setTimeout(async () => {
    clearInterval(timer);
    try { ws.close(); } catch { }
    console.log('  ' + '-'.repeat(96));
    const base = samples.filter((x) => x.mark === '基线');
    const back = samples.filter((x) => x.mark === '恢复期');
    const avg = (a) => (a.length ? Math.round(a.reduce((p, c) => p + c.abr, 0) / a.length) : 0);
    // 2026-11-18：判定要按**整段采样**，不能只看"卡住期"——
    // 实测 ABR 是在"卡住结束后的第一个 5 秒窗口"才降的（gap 先出现、tick 才反应），
    // 只卡住期会误判成"没降"。同理期末值不一定回基线（每次只 +8%/吃 1/4 差距）。
    const all = samples.map((x) => x.abr).filter((v) => v > 0);
    const gMin = all.length ? Math.min(...all) : 0;
    const gMax = all.length ? Math.max(...all) : 0;
    const baseAvg = avg(base);
    const lastBack = back.length ? back[back.length - 1].abr : 0;
    console.log('  基线均值      = ' + baseAvg + ' kbps');
    console.log('  全程最低      = ' + gMin + ' kbps    ' + (gMin < baseAvg * 0.95
      ? '✓ 降下来了（-' + Math.round((1 - gMin / Math.max(1, baseAvg)) * 100) + '%）' : '✗ 没降（ABR 没反应）'));
    console.log('  全程最高      = ' + gMax + ' kbps');
    console.log('  期末值        = ' + lastBack + ' kbps    ' + (lastBack > gMin * 1.05
      ? '✓ 自己爬回来了（+' + Math.round((lastBack / Math.max(1, gMin) - 1) * 100) + '%）' : '✗ 没升回去'));
    // 振荡检测：恢复期出现"升了又降"的次数
    let flips = 0;
    for (let i = 2; i < back.length; i++) {
      const a = back[i - 1].abr - back[i - 2].abr;
      const b = back[i].abr - back[i - 1].abr;
      if (a > 0 && b < 0) flips++;
    }
    console.log('  恢复期升后复降次数 = ' + flips + '    ' + (flips <= 1 ? '✓ 没有明显振荡' : '✗ 在振荡'));
    console.log('');
    process.exit(0);
  }, (HOLD + PAUSE + AFTER) * 1000);
})();
