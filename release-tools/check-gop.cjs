#!/usr/bin/env node
/**
 * 关键帧间隔检查（GOP_SEC 断言）
 *
 * 为什么需要：2026-11-18 把 nvenc-dual.cs 的 GOP_SEC 从 2 秒改成 8 秒（为省 3% 带宽），
 * 结果同时触发两个体验回归：
 *   · 最小化窗口时没有 I 帧兜底 → P 帧巨大 → 撑爆队列 → 画面明显变慢
 *   · 一旦参考链断了，花屏要等最多 8 秒才恢复（原来 2 秒）
 * 而"编译成功"完全看不出这个问题 —— 必须连上 WS 数真实的关键帧间隔。
 *
 * 用法：
 *   node release-tools\check-gop.cjs          # 默认采样 14 秒
 *   node release-tools\check-gop.cjs 20       # 自定义秒数
 *
 * 退出码：0 = GOP 正常（≈2s）；1 = 异常（GOP 被改过 / 关键帧太少）
 * 帧头格式：9 字节 = ts u32BE | flags u8 | len u32BE ；flags bit0 = 关键帧
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
if (!DIR || !fs.existsSync(path.join(DIR, 'screen.key'))) {
  console.error('  找不到安装目录或 screen.key：' + DIR);
  process.exit(2);
}
const req = createRequire(path.join(DIR, 'package.json'));
let WebSocket;
try { WebSocket = req('ws'); } catch (e) { console.error('  ws 模块不可用：' + e.message); process.exit(2); }
const key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim();

const SECS = Number(process.argv[2] || 14);
const OK_MIN = 1.3, OK_MAX = 3.2;          // 2 秒 GOP 的合理区间（容忍抖动）

let frames = 0, keyFrames = 0;
const keyAt = [];
const t0 = Date.now();
let errored = null;

const ws = new WebSocket('ws://127.0.0.1:8660/ws-h264?k=' + encodeURIComponent(key) + '&s=gop-' + Date.now() + '&client=gopcheck');
ws.on('message', (buf, isBinary) => {
  if (!isBinary || buf.length < 9) return;
  frames++;
  if (buf[4] & 1) { keyFrames++; keyAt.push((Date.now() - t0) / 1000); }
});
ws.on('error', (e) => { errored = e.message; });

setTimeout(() => {
  const secs = (Date.now() - t0) / 1000;
  try { ws.close(); } catch (e) { }
  console.log('  采样 ' + secs.toFixed(1) + 's   收到 ' + frames + ' 帧 (' + (frames / secs).toFixed(1) + ' 帧/秒)   关键帧 ' + keyFrames + ' 个');
  if (errored) { console.error('  WS 错误: ' + errored); process.exit(1); }
  if (keyFrames < 2) {
    // 2026-11-29：开了 intra-refresh（`screen.h264.nativeIntraRefreshMs` > 0）之后**不再有周期性 IDR**
    // —— 这正是"每 2 秒重影一下"的根治手段（实测 keyframes 从 ~5/10s 变成 0~1/10s）。
    // 所以"关键帧太少"在这种配置下是预期结果，不能再报 FAIL，但要和"编码器没跑"区分开。
    if (frames > 30) {
      console.log('  [OK] 只收到 ' + keyFrames + ' 个关键帧 / ' + frames + ' 帧 —— 滚动刷新模式下这是**预期**的'
        + '（没有周期性 IDR；新观众/丢包恢复靠按需强制 IDR + 0.5 秒刷新周期）');
      process.exit(0);
    }
    console.error('  [FAIL] 关键帧太少且帧也少，无法判定。可能：没人看画面 / 编码器没跑');
    process.exit(1);
  }
  const gaps = [];
  // 从 i=2 开始：第一段是从"连入立刻给 IDR"到"下一个周期 IDR"，不属于周期 GOP，会把平均拉低。
  for (let i = 2; i < keyAt.length; i++) gaps.push(keyAt[i] - keyAt[i - 1]);
  if (!gaps.length) {
    console.error('  [FAIL] 只抓到 1 个周期间隔（采样太短），请加大秒数（如 20）');
    process.exit(1);
  }
  const avg = gaps.reduce((a, b) => a + b, 0) / gaps.length;
  const maxGap = Math.max(...gaps);
  console.log('  间隔 = ' + gaps.map((g) => g.toFixed(2)).join(', ') + '   平均 ' + avg.toFixed(2) + 's   最大 ' + maxGap.toFixed(2) + 's');
  // 判据用**最大间隔**：每次客户端连入/丢包恢复都会额外插 IDR，只会让间隔变短、不会变长，
  // 所以最大值是鲁棒的 —— 8 秒 GOP 时最大值必然在 8 秒附近。
  if (maxGap <= 3.5) {
    console.log('  [PASS] 最大间隔 ' + maxGap.toFixed(2) + 's ≤ 3.5s，GOP ≈ 2 秒（符合预期）');
    process.exit(0);
  }
  console.error('  [FAIL] 最大间隔 ' + maxGap.toFixed(2) + 's > 3.5s → 周期 GOP 被拉长了。');
  console.error('         → 检查 app/nvenc-dual.cs 的 GOP_SEC 是否为 2，以及 bin\\nvenc.exe 是否重新编译部署。');
  console.error('         → 8 秒会导致"最小化变慢 + 花屏恢复慢"；0.5 秒会导致"巨帧→队头阻塞→花屏"。');
  process.exit(1);
}, SECS * 1000);
