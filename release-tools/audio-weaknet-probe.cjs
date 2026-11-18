#!/usr/bin/env node
/**
 * 弱网音频量化探针 —— 代替"人耳听感"的客观指标
 *
 * 背景：用户 2026-11-18 说"声音还行，但还没试过网差的情况"，且"自己暂时测不了"。
 * 既然听感测不了，就把**可量化**的部分测出来：
 *   · 周期性弱网（卡顿→恢复→再卡）下，客户端会收到多少条 audio-skip 通知；
 *   · 累计"被跳过的音频"多少毫秒 → 换算成**静音占比**；
 *   · 静音占比就是这个体验的客观指标（100% = 全程没声，0% = 完全流畅）。
 *
 * 判据（经验值，写在这里让后人可调）：
 *   · 静音占比 ≤ 5%  → 偶发卡顿，可接受
 *   · 5% ~ 15%      → 明显断续，但还能用
 *   · > 15%         → 体验差，需要更激进的降级策略（降采样率/单声道/加长缓冲）
 *
 * 用法：node release-tools\audio-weaknet-probe.cjs [--cycle 8] [--hold 3] [--total 30]
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
const req = createRequire(path.join(DIR, 'package.json'));
const WebSocket = req('ws');
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? Number(process.argv[i + 1]) : d; };
const CYCLE = arg('cycle', 8);   // 每 8 秒一轮
const HOLD = arg('hold', 3);     // 每轮卡 3 秒
const TOTAL = arg('total', 30);  // 总共测 30 秒

const s = { chunks: 0, skips: 0, skipMs: 0, gaps: [], pauses: 0 };
const ws = new WebSocket('ws://127.0.0.1:8660/ws-audio?k=' + encodeURIComponent(key));
ws.on('message', (buf, isBinary) => {
  if (!isBinary) {
    try {
      const m = JSON.parse(String(buf));
      if (m && m.type === 'audio-skip') { s.skips++; s.skipMs += Number(m.ms) || 0; }
    } catch { }
    return;
  }
  s.chunks++;
});

let last = 0;
const t0 = Date.now();
ws.on('open', () => {
  console.log('');
  console.log('  弱网音频量化（每 ' + CYCLE + 's 卡 ' + HOLD + 's，共 ' + TOTAL + 's）');
  console.log('  ' + '-'.repeat(88));
  const iv = setInterval(() => {
    const now = Date.now();
    // 2026-11-18 修正：原来用"距开始的绝对时间"判断，导致只会卡住第一次。
    // 必须按**周期内位置**算：cyclePos < HOLD 就卡，否则放。
    const cyclePos = (now - t0) % (CYCLE * 1000);
    const shouldPause = cyclePos < HOLD * 1000;
    if (shouldPause && !last) {
      try { ws._socket.pause(); s.pauses++; console.log('  [' + ((now - t0) / 1000 | 0) + 's] 卡住（第 ' + s.pauses + ' 次）'); } catch { }
      last = 1;
    } else if (!shouldPause && last) {
      try { ws._socket.resume(); console.log('  [' + ((now - t0) / 1000 | 0) + 's] 恢复'); } catch { }
      last = 0;
    }
    if (now - t0 >= TOTAL * 1000) clearInterval(iv);
  }, 250);
});

setTimeout(async () => {
  try { ws.close(); } catch { }
  const secs = (Date.now() - t0) / 1000;
  const mutePct = s.skipMs / (secs * 1000) * 100;
  console.log('  ' + '-'.repeat(88));
  console.log('  收到 PCM 块   = ' + s.chunks + '（理论 ' + Math.round(secs * 100) + '，每 10ms 一块）');
  console.log('  skip 通知     = ' + s.skips + ' 次');
  console.log('  累计跳过      = ' + s.skipMs + ' ms');
  console.log('  **静音占比**  = ' + mutePct.toFixed(1) + '%   1-' + mutePct.toFixed(1) + '% 有声');
  const verdict = mutePct <= 5 ? '[OK] 偶发卡顿，可接受'
    : (mutePct <= 15 ? '[WARN] 明显断续，但还能用' : '[FAIL] 体验差，需要更激进的降级策略');
  console.log('  判定          = ' + verdict);
  console.log('');
  process.exit(0);
}, TOTAL * 1000);
