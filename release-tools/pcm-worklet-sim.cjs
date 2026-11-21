#!/usr/bin/env node
/**
 * 音频播放引擎台架（AudioWorklet 真实代码，不是复刻）
 *
 * 为什么需要它：手机/平板上的"网络波动时声音变怪"没法靠耳朵在开发机上复现。
 * 但播放端的行为完全可以离线测：把 app/pcm-worklet.js 原文件加载进 Node VM，
 * 用**虚拟时间轴**喂 PCM 块 + 注入"服务端丢块 → audio-skip"消息，就能量出
 *   · 静音时长（欠载淡出 + 跳块后重新攒水位）
 *   · 欠载/回收/硬丢次数
 *
 * 场景（对齐 release-tools/audio-weaknet-probe.cjs 的实测口径）：
 *   每 8 秒里 5 秒正常、3 秒卡住。卡住期间数据不是全丢 —— 客户端 socket 里最多攒
 *   64KB（≈340ms，服务端 audioPush 的丢弃阈值）然后才开始丢块并每 200ms 发一条 audio-skip；
 *   恢复瞬间把攒下的那一段**一次性补发**（真实链路就是这样的 burst）。
 *   这样量出来的"跳块后重新攒水位"才是可比的量。
 *
 * 用法：
 *   node release-tools\pcm-worklet-sim.cjs               # 对比 cur（生产）/ trim（候选）
 *   node release-tools\pcm-worklet-sim.cjs --mode cur    # 只跑生产行为
 *   node release-tools\pcm-worklet-sim.cjs --cycle 8 --hold 3 --total 30
 *   node release-tools\pcm-worklet-sim.cjs --backlog 340 # 长断流（socket 先攒 340ms 再丢）
 *
 * ⚠ 结论（2026-11-21 实测，见 docs/待办-2026-11-21-交接.md §B）：
 *   · cur（生产）：跳块后清空缓冲、重新攒目标水位（90~260ms）。零星小丢块时每次静音 80~260ms。
 *   · trim（候选，**没有进生产**）：小跳块精确裁掉丢失段 + 交叉淡化 → 静音 -26%，
 *     但**欠载 0→420、自适应水位被顶到 260ms 上限**（音频延迟 260ms vs 视频 40ms = 音画不同步）。
 *     所以没有上线；下一步要么在"服务端减少丢块"（音频优先的视频背压），要么重新设计
 *     "跳块后的水位策略 + 上限"（不是改一个常数能解决的）。
 *   · 用 --mode 可以只跑一种，方便将来换了实现再对比。
 *
 * 退出码：0 = 两种都不差（或只有一种）；1 = 候选变体更差（说明改坏了）。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? Number(process.argv[i + 1]) : d; };
const CYCLE = arg('cycle', 8);
const HOLD = arg('hold', 3);
const TOTAL = arg('total', 30);
const ONLY = (() => { const i = process.argv.indexOf('--mode'); return i > 0 ? process.argv[i + 1] : ''; })();

const SRC = fs.readFileSync(path.join(__dirname, '..', 'app', 'pcm-worklet.js'), 'utf8');

const SR = 48000, BLOCK = 128, CH = 2;
const BLOCKS_PER_SEC = SR / BLOCK;          // 375
const CHUNK_FRAMES = 480;                   // 10ms
const CHUNK_FLOATS = CHUNK_FRAMES * CH;
const BLOCKS_PER_CHUNK = (CHUNK_FRAMES / BLOCK);   // 3.75

// 候选变体（**没有进生产**，只在台架里跑）：小跳块精确裁掉丢失段 + 交叉淡化，避免整段重攒。
const TRIM_PATCH = [
  '      if (d.trim) {',
  '        const cut = Math.max(0, Math.min(this.avail - 3840, (Number(d.trim) | 0) * 96)) & ~1;',
  '        if (cut > 0) { this.rd = (this.rd + cut) % this.cap; this.avail -= cut; this.sk++; this.xfade = this.RAMP; }',
  '        return;',
  '      }',
].join('\n');
function loadWorklet(variant) {
  let Cls = null;
  const sandbox = {
    console,
    AudioWorkletProcessor: class { constructor() { this.port = { postMessage() { }, onmessage: null }; } },
    registerProcessor: (name, cls) => { Cls = cls; },
    sampleRate: SR,
    currentTime: 0,
  };
  vm.createContext(sandbox);
  let src = SRC;
  if (variant === 'trim') {
    const anchor = '      if (d.reset) {';
    if (src.indexOf(anchor) < 0) throw new Error('注入锚点没找到（worklet 结构变了）');
    src = src.replace(anchor, TRIM_PATCH + '\n' + anchor);
  }
  vm.runInContext(src, sandbox, { filename: 'pcm-worklet.js' });
  if (!Cls) throw new Error('worklet 里没找到 registerProcessor');
  return new Cls();
}

function run(mode) {
  const p = loadWorklet(mode);
  const outL = new Float32Array(BLOCK), outR = new Float32Array(BLOCK);
  const outputs = [[outL, outR]];

  const totalBlocks = Math.round(TOTAL * BLOCKS_PER_SEC);
  let silentBlocks = 0, playingBlocks = 0, maxRunSilent = 0, runSilent = 0;
  let skipMs = 0, skips = 0;
  let pendingResetAt = -1; const restartMs = [];
  // 跳过前 1 秒（启动攒水位不算"变怪"）
  const warmBlocks = Math.round(1.0 * BLOCKS_PER_SEC);

  const BACKLOG_MS = (() => { const i = process.argv.indexOf('--backlog'); return i > 0 ? Number(process.argv[i + 1]) : 0; })();  // 0 = 抖动型（卡住期间的块直接丢，恢复后立刻有数据）；340 ≈ 长断流（socket 先攒 340ms）
  let backlog = [];                // 卡住期间攒下的块（恢复瞬间补发）
  let stalledMs = 0;
  const mkChunk = (k) => {
    const f = new Float32Array(CHUNK_FLOATS);
    for (let i = 0; i < CHUNK_FLOATS; i += 2) { const v = Math.sin((k * CHUNK_FRAMES + i / 2) * 0.01) * 0.25; f[i] = v; f[i + 1] = v; }
    return f;
  };
  let chunkN = 0;
  const post = (d) => p.port.onmessage({ data: d });
  // new = 现在页面的真实逻辑（ms<100 走 trim，否则 reset）；old = 改动前（一律 reset）
  // cur  = 生产现在的行为：一律 {reset:true}（清空 + 重新攒目标水位）
  // trim = 候选：小跳块 {trim:ms}（裁掉丢失段 + 交叉淡化），大跳块仍 reset
  const resetMsg = (ms) => { if (pendingResetAt < 0) pendingResetAt = Math.round(bNow); post(mode === 'trim' ? ((ms > 0 && ms < 100) ? { trim: ms } : { reset: true }) : { reset: true }); };
  let bNow = 0;

  for (let b = 0; b < totalBlocks; b++) {
    bNow = b;
    const t = b / BLOCKS_PER_SEC;
    const phase = t % CYCLE;
    const stalled = phase >= (CYCLE - HOLD);

    // 服务端每 10ms 产一块
    if (b % BLOCKS_PER_CHUNK < 1) {
      chunkN++;
      if (stalled) {
        stalledMs += 10;
        if (stalledMs <= BACKLOG_MS) {
          backlog.push(mkChunk(chunkN));      // 先攒着（还没超 socket 缓冲）
        } else {
          p.__acc = (p.__acc || 0) + 10;      // 超了：丢块 + 每 200ms 通知一次
          if (p.__acc >= 200) { skips++; skipMs += p.__acc; resetMsg(p.__acc); p.__acc = 0; }
        }
      } else {
        if (p.__acc > 0) { skips++; skipMs += p.__acc; resetMsg(p.__acc); p.__acc = 0; }
        if (backlog.length) {                 // 恢复：把攒下的一次性补发（真实 burst）
          for (const c of backlog) post({ pcm: c });
          backlog = []; stalledMs = 0;
        }
        post({ pcm: mkChunk(chunkN) });
      }
    }

    const wasPlaying = p.playing && p.avail >= BLOCK * CH;
    p.process([], outputs);
    // 跳块后"多久才重新出声"—— 这是快速重启的直接效果（old 要攒满目标水位，new 只要 35ms）
    if (pendingResetAt >= 0 && p.playing) {
      restartMs.push(Math.round((b - pendingResetAt) / BLOCKS_PER_SEC * 1000));
      pendingResetAt = -1;
    }
    if (b >= warmBlocks) {
      if (!wasPlaying) { silentBlocks++; runSilent++; if (runSilent > maxRunSilent) maxRunSilent = runSilent; }
      else { playingBlocks++; runSilent = 0; }
    }
  }

  const spentSec = (totalBlocks - warmBlocks) / BLOCKS_PER_SEC;
  return {
    mode,
    silenceMs: Math.round(silentBlocks / BLOCKS_PER_SEC * 1000),
    silencePct: Number((silentBlocks / (silentBlocks + playingBlocks) * 100).toFixed(1)),
    maxSilenceMs: Math.round(maxRunSilent / BLOCKS_PER_SEC * 1000),
    skipMs, skips,
    ur: p.ur, trim: p.sk, dup: p.dp, hard: p.hd, quick: p.qs | 0,
    finalTargetMs: Math.round(p.target / 96),
    restartAvgMs: restartMs.length ? Math.round(restartMs.reduce((a, x) => a + x, 0) / restartMs.length) : 0,
    restartMaxMs: restartMs.length ? Math.max(...restartMs) : 0,
    restarts: restartMs.length,
    spentSec: Number(spentSec.toFixed(1)),
  };
}

const modes = ONLY ? [ONLY] : ['cur', 'trim'];
console.log('');
console.log('  音频播放引擎台架（真实 pcm-worklet.js；' + TOTAL + 's，每 ' + CYCLE + 's 卡 ' + HOLD + 's）');
console.log('  ' + '-'.repeat(96));
const res = [];
for (const m of modes) {
  const r = run(m);
  res.push(r);
  console.log('  [' + m.padEnd(3) + '] 静音 ' + String(r.silenceMs).padStart(5) + 'ms (' + String(r.silencePct).padStart(4) + '%)'
    + '  最长一段 ' + String(r.maxSilenceMs).padStart(4) + 'ms'
    + '   跳块 ' + String(r.skips).padStart(3) + ' 次/' + String(r.skipMs).padStart(4) + 'ms'
    + '   欠载 ' + String(r.ur).padStart(3) + ' 回收 ' + String(r.trim).padStart(3) + ' 补样 ' + String(r.dup).padStart(3) + ' 硬丢 ' + String(r.hard).padStart(2)
    + '   重启耗时 ' + r.restartAvgMs + 'ms/次(最长 ' + r.restartMaxMs + 'ms, n=' + r.restarts + ')'
    + '   快速重启 ' + r.quick + '   目标水位 ' + r.finalTargetMs + 'ms');
}
if (res.length === 2) {
  const [o, n] = res;
  const better = n.silenceMs <= o.silenceMs + 20;    // 20ms 容差
  console.log('  ' + '-'.repeat(96));
  console.log('  静音时长：old ' + o.silenceMs + 'ms → new ' + n.silenceMs + 'ms'
    + '（' + (o.silenceMs ? (((n.silenceMs - o.silenceMs) / o.silenceMs) * 100).toFixed(0) : '0') + '%）'
    + '   最长单段：' + o.maxSilenceMs + ' → ' + n.maxSilenceMs + 'ms');
  console.log('  判定：' + (better ? '[PASS] 快速重启不差于旧行为' : '[FAIL] 新行为更差'));
  console.log('');
  process.exit(better ? 0 : 1);
}
console.log('');
