#!/usr/bin/env node
/**
 * 多设备音频探针：模拟「一台正常 + 一台慢」同时听 /ws-audio
 *
 * 为什么需要它（单设备的 audio-probe.cjs 不够）：
 *   用户 2026-11-18 报"两台设备同时看时偶尔爆音、像堆在一起"。
 *   服务端的机制是：`ws.bufferedAmount > 64KB` 就 **丢块**（screen-server.mjs:4070，≈170ms 积压），
 *   被丢掉的那一块在客户端听起来就是"咔"。
 *   单设备测不出来（基线 10.00ms/块、0 缺口），必须**同时**有一个慢消费者。
 *
 * 用法：
 *   node release-tools\audio-multi-probe.cjs [秒] [--pause-at 5] [--pause-ms 4000]
 *
 * 判据：
 *   · audioDropChunks 增长 → 慢设备积压触发服务端丢块（爆音来源已定）
 *   · 快设备间隔仍 ~10ms → 慢设备不影响别人（只害自己）
 *   · 快设备也掉块/间隔异常 → 服务端广播逻辑有问题（要修）
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
const req = createRequire(path.join(DIR, 'package.json'));
const WebSocket = req('ws');
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();

const SECS = Number(process.argv[2] || 16);
const pi = process.argv.indexOf('--pause-at');
const PAUSE_AT = pi > 0 ? Number(process.argv[pi + 1] || 5) : 5;      // 第几秒让 B 开始卡住
const mi = process.argv.indexOf('--pause-ms');
const PAUSE_MS = mi > 0 ? Number(process.argv[mi + 1] || 4000) : 4000; // 卡多久

function stat(n) { return { n, chunks: 0, gaps: [], last: 0, first: 0, maxBuf: 0, dropped: 0, skips: 0, skipMs: 0 }; }

function connect(label) {
  const s = stat(label);
  const ws = new WebSocket('ws://127.0.0.1:8660/ws-audio?k=' + encodeURIComponent(key));
  ws.on('message', (buf, isBinary) => {
    // 2026-11-18：服务端丢块后会发 {"type":"audio-skip","ms":N}，客户端据此清缓冲。
    // 这里把它统计出来 —— 有 skip 通知 = 修复生效（不再"静默丢块"）。
    if (!isBinary) {
      try {
        const m = JSON.parse(String(buf));
        if (m && m.type === 'audio-skip') { s.skips++; s.skipMs += Number(m.ms) || 0; return; }
      } catch { }
      return;
    }
    const now = Date.now();
    if (!s.first) s.first = now; else s.gaps.push(now - s.last);
    s.last = now; s.chunks++;
    const b = ws.bufferedAmount || 0;
    if (b > s.maxBuf) s.maxBuf = b;
  });
  ws.on('error', (e) => { s.err = e.message; });
  return { ws, s };
}

const A = connect('快(正常读)');
const B = connect('慢(卡住不读)');

// 到点把 B 的 socket 读停 —— 真正制造 TCP 背压（不是 busy wait）
setTimeout(() => {
  try { B.ws._socket.pause(); console.log('  [' + new Date().toLocaleTimeString('zh-CN') + '] B 已暂停读取 ' + PAUSE_MS + 'ms（制造积压）'); } catch (e) { }
  setTimeout(() => {
    try { B.ws._socket.resume(); console.log('  [' + new Date().toLocaleTimeString('zh-CN') + '] B 恢复读取'); } catch (e) { }
  }, PAUSE_MS);
}, PAUSE_AT * 1000);

setTimeout(async () => {
  try { A.ws.close(); B.ws.close(); } catch { }
  const fmt = (c) => {
    const g = [...c.gaps].sort((a, b) => a - b);
    const p50 = g[Math.floor(g.length * 0.5)] || 0;
    const p95 = g[Math.floor(g.length * 0.95)] || 0;
    const mx = g[g.length - 1] || 0;
    const big = c.gaps.filter((x) => x > 40).length;
    return `  ${c.n.padEnd(13)} 块=${String(c.chunks).padStart(4)}  间隔 p50=${p50}ms p95=${p95}ms max=${mx}ms  >40ms 缺口=${big}  峰值缓冲=${Math.round(c.maxBuf / 1024)}KB  skip 通知=${c.skips} 次/共 ${c.skipMs}ms`;
  };
  console.log('');
  console.log('  多设备音频探针（' + SECS + 's，B 在第 ' + PAUSE_AT + 's 卡 ' + PAUSE_MS + 'ms）');
  console.log('  ' + '-'.repeat(112));
  console.log(fmt(A.s));
  console.log(fmt(B.s));
  console.log('  ' + '-'.repeat(112));
  try {
    const j = await (await fetch('http://127.0.0.1:8660/h264-status?k=' + encodeURIComponent(key))).json();
    const d = j.audioDropChunks ?? 0;
    console.log('  服务端 audioDropChunks = ' + d);
    if (d > 0) console.log('  → 已证实：慢设备积压到 64KB，服务端丢块。被丢的那块在客户端就是一声"咔"。');
    else console.log('  → 本次没触发丢块（卡的时间不够长/缓冲没满）');
    console.log('  快设备是否被拖累：' + (A.s.gaps.filter((x) => x > 40).length > 0 ? '**是**（间隔出现 >40ms 缺口）' : '否（间隔稳定）'));
  } catch (e) { console.log('  查 drop 统计失败: ' + e.message); }
  console.log('');
  process.exit(0);
}, SECS * 1000);
