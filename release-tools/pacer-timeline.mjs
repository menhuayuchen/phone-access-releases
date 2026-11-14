// pacer-timeline.mjs —— "时间轴 + 缓冲垫" 呈现模型的离线对照实验（2026-11-13）
//
// 目的：回答"为什么大厂 30fps 也顺、我们 60fps 反而卡"。
// 现有 page.mjs 的 PQ 是**到达驱动**：帧一到现在就入队，用到达间隔估周期，到点才画，
// 队列深了又立刻画 —— 成簇到达时就会"空拍 / 超限丢帧"，表现为一顿一顿。
// 这里实现一个**时间轴驱动**的参考模型做对照：
//   · 保留 pad 帧的缓冲垫（每帧带一个内容时间戳）
//   · 每次 rAF 只显示"内容时间 ≤ now − pad×period"里最新的那一帧（固定节拍，不追帧）
//   · 到达成簇也不会丢，因为缓冲垫吸收了抖动
// 用同一套到达模型（成簇 + 每 3 秒一次 340ms 断档）跑，比对"间隔均匀度"与"画/收比"。
//
// 用法: node pacer-timeline.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const RAF = Number(process.env.RAF || 0) || 120;      // 屏幕刷新率
const SECONDS = Number(process.env.SEC || 0) || 4;
const JITTER = 0.6;                                   // 成簇强度（同 pacertest）

// 生成到达时刻：与 pacertest 完全相同的坏形态
function arrivals(fps) {
  const periodMs = 1000 / fps;
  const list = [];
  let t = 0, k = 0;
  while (t < SECONDS * 1000) {
    const sparse = (k % 2) === 1;
    let d = sparse ? periodMs * (1 + JITTER * 0.75) : periodMs * (1 - JITTER * 0.75);
    if ((k % Math.max(8, Math.round(3000 / periodMs))) === 0) d += 340;   // 长断档
    t += Math.max(0.5, d);
    list.push(t);
    k++;
  }
  return { list, periodMs };
}

// 参考模型：缓冲垫 + 内容时间轴取帧
function runTimeline(fps, pad) {
  const { list, periodMs } = arrivals(fps);
  const rafMs = 1000 / RAF;
  const buf = [];          // 已到达、未显示的帧（内容时间戳）
  const draws = [];
  let ai = 0;
  let dropped = 0;
  for (let now = rafMs; now <= SECONDS * 1000; now += rafMs) {
    while (ai < list.length && list[ai] <= now) { buf.push(list[ai++]); }
    // 可显示的内容时间上限：留 pad 帧缓冲
    const limit = now - pad * periodMs;
    // 丢掉比"可显示"早太多的（超过 pad+2 帧），避免延迟无限增长
    while (buf.length > pad + 2) { buf.shift(); dropped++; }
    if (!buf.length) continue;
    // 取 ≤limit 的最新一帧；没有就保持上一帧（不画）
    let pick = -1;
    for (let i = buf.length - 1; i >= 0; i--) { if (buf[i] <= limit) { pick = i; break; } }
    if (pick < 0) continue;
    draws.push(now);
    buf.splice(0, pick + 1);
  }
  const iv = [];
  for (let i = 1; i < draws.length; i++) iv.push(draws[i] - draws[i - 1]);
  iv.sort((a, b) => a - b);
  const n = iv.length || 1;
  const pct = (p) => iv[Math.min(n - 1, Math.max(0, Math.floor(n * p)))] || 0;
  const within = iv.filter((v) => Math.abs(v - periodMs) < periodMs * 0.35).length;
  return {
    sent: list.length, draws: draws.length,
    rate: +(draws.length / SECONDS).toFixed(1),
    within: +(within / n * 100).toFixed(0),
    p50: +pct(0.5).toFixed(2), p90: +pct(0.9).toFixed(2), max: +(iv[iv.length - 1] || 0).toFixed(2),
    dropped,
  };
}

console.log('=== 时间轴+缓冲垫 参考模型（rAF ' + RAF + 'Hz，成簇+340ms 断档）===');
console.log('fps | pad | 收到 | 画出 | 画/秒 | 容差内 | p50 | p90 | max | 缓冲丢弃');
for (const fps of [30, 60, 120]) {
  for (const pad of [2, 3]) {
    const r = runTimeline(fps, pad);
    console.log(
      String(fps).padStart(3) + ' | ' + String(pad).padStart(3) + ' | ' +
      String(r.sent).padStart(4) + ' | ' + String(r.draws).padStart(4) + ' | ' +
      String(r.rate).padStart(5) + ' | ' + String(r.within).padStart(5) + '% | ' +
      String(r.p50).padStart(6) + ' | ' + String(r.p90).padStart(6) + ' | ' +
      String(r.max).padStart(7) + ' | ' + r.dropped
    );
  }
}
