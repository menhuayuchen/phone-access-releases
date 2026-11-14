// pacer-cadence.mjs —— "显示节拍锁定" 呈现模型（2026-11-13，离线验证）
//
// 结论先行：节拍不匀的根因不是"没缓冲"，是**内容帧率与屏幕刷新率不成整数比 + 到达驱动**。
// 本模型把呈现锁到屏幕节拍的整数倍：
//   step = round(内容周期 / 屏幕周期)       （60fps@120Hz → 2；30fps@120Hz → 4；120fps@120Hz → 1）
//   每 tick 只算"这一格到点没有"，到点就取**已到达的最新帧**，没到点绝不画；
//   帧来晚了就保持上一帧（宁可少画一帧，也不要打乱相位）。
// 判定标准：相邻画出间隔应严格等于 step × 屏幕周期。
//
// 用法: node pacer-cadence.mjs
const RAF = Number(process.env.RAF || 0) || 120;
const SECONDS = Number(process.env.SEC || 0) || 4;
const JITTER = 0.6;

function arrivals(fps) {
  const periodMs = 1000 / fps;
  const list = [];
  let t = 0, k = 0;
  while (t < SECONDS * 1000) {
    const sparse = (k % 2) === 1;
    let d = sparse ? periodMs * (1 + JITTER * 0.75) : periodMs * (1 - JITTER * 0.75);
    if ((k % Math.max(8, Math.round(3000 / periodMs))) === 0) d += 340;
    t += Math.max(0.5, d);
    list.push(t);
    k++;
  }
  return list;
}

function runCadence(fps) {
  const list = arrivals(fps);
  const disp = 1000 / RAF;
  const step = Math.max(1, Math.round((1000 / fps) / disp));   // 每几格画一帧
  const cadence = step * disp;
  const buf = [];
  const draws = [];
  let ai = 0, held = 0, dropped = 0;
  for (let now = disp; now <= SECONDS * 1000; now += disp) {
    while (ai < list.length && list[ai] <= now) buf.push(list[ai++]);
    // 等一下格到点：用绝对相位判定（now 落在 cadence 网格上才画）
    const onGrid = Math.abs(((now % cadence) + cadence) % cadence) < 1e-6 ||
                   Math.abs(((now % cadence) + cadence) % cadence - cadence) < 1e-6;
    if (!onGrid) continue;
    if (!buf.length) { held++; continue; }
    // 取已到达的最新帧（成簇也只会跳过中间帧，不影响节拍）
    while (buf.length > Math.max(2, step + 1)) { buf.shift(); dropped++; }
    draws.push(now);
    buf.shift();
  }
  const iv = [];
  for (let i = 1; i < draws.length; i++) iv.push(draws[i] - draws[i - 1]);
  const onCadence = iv.filter((v) => Math.abs(v - cadence) < cadence * 0.08).length;
  const sorted = iv.slice().sort((a, b) => a - b);
  const p = (q) => +(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] || 0).toFixed(2);
  return {
    fps, step, cadence: +cadence.toFixed(2),
    sent: list.length, draws: draws.length,
    rate: +(draws.length / SECONDS).toFixed(1),
    strict: iv.length ? +((onCadence / iv.length) * 100).toFixed(0) : 0,
    p50: p(0.5), p90: p(0.9), max: +(sorted[sorted.length - 1] || 0).toFixed(2),
    held, dropped,
    drawPerSecIdeal: +((1000 / cadence)).toFixed(1),
  };
}

console.log('=== 显示节拍锁定模型（屏幕 ' + RAF + 'Hz，成簇+340ms 断档）===');
console.log('fps | step | 目标节拍 | 收到 | 画出 | 画/秒 | 节拍严格度 | p50 | p90 | max | 空拍 | 丢弃');
for (const fps of [30, 60, 90, 120]) {
  const r = runCadence(fps);
  console.log(
    String(fps).padStart(3) + ' | ' + String(r.step).padStart(4) + ' | ' +
    String(r.cadence).padStart(8) + ' | ' + String(r.sent).padStart(4) + ' | ' +
    String(r.draws).padStart(4) + ' | ' + String(r.rate).padStart(5) + ' | ' +
    String(r.strict).padStart(9) + '% | ' + String(r.p50).padStart(6) + ' | ' +
    String(r.p90).padStart(6) + ' | ' + String(r.max).padStart(6) + ' | ' +
    String(r.held).padStart(4) + ' | ' + r.dropped
  );
}
