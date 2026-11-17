// PCM 播放二次修复（真机/桌面实测抓到）：
//  · AudioContext 未运行（未获得手势/被挂起）时，环形缓冲仍一直写 → 涨到 400ms 硬上限后持续硬丢
//    （实测 3 秒 259 次），一旦 context 恢复，音频就**永久晚 400ms** → 用户听到的"音画不同步"；
//  · 之前的慢速回收只有 0.1%/块，从 400ms 拉回 110ms 要几分钟，体验上等于没修。
// 修法：
//  1) context 不在 running 时**不往环形缓冲写**（反正也播不出来），恢复后从干净状态重新攒；
//  2) 超过目标 100ms 就用"每块最多丢 40ms"的快速回收（一次性跳一下，几块内收敛），
//     100ms 以内用 1 帧/块的慢速微调（听不出来）；
//  3) context 状态变化时打点，排障时能看到"什么时候被挂起/恢复"。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  if (t.indexOf(a) < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) pcmPush：context 不在跑就别攒（否则恢复后永久滞后）
rep(`function pcmPush(f32) {
  const R = PCM_RING, cap = R.cap;`,
`function pcmPush(f32) {
  // 2026-11-17（关键）：音频上下文没在跑（还没拿到用户手势 / 被系统挂起）时，写进去也播不出来，
  // 只会把环形缓冲顶到 400ms 硬上限、然后恢复时**永久晚 400ms**（这就是"音画不同步"的直接来源）。
  try { if (!audioCtx || audioCtx.state !== 'running') { PCM_RING.suspended = 1; return; } } catch (e) { }
  PCM_RING.suspended = 0;
  const R = PCM_RING, cap = R.cap;`, 'pcmPush 挂起不攒');

// 2) 播放：快速回收（超目标 100ms → 每块最多丢 40ms），慢速微调保持
rep(`      let dupLast = false;
      if (R.avail > R.soft) {
        // 积压偏多：本块先丢掉最旧的一帧（只丢旧的，不跳新数据）
        R.rd = (R.rd + 2) % cap; R.avail -= 2; R.trimSkip++;
      } else if (R.avail > R.target + 4800) {
        // 略多：每 128 块丢 1 帧（≈0.008%）
        R.trimSkip++;
        if ((R.trimSkip % 128) === 0) { R.rd = (R.rd + 2) % cap; R.avail -= 2; }
      } else if (R.avail < R.target - 4800) {
        // 偏少：本块最后 1 帧重复上一帧（拉长 20.8µs）
        dupLast = true; R.trimDup++;
      }`,
`      let dupLast = false;
      const over = R.avail - R.target;          // >0 = 比目标多（音频偏晚）
      if (over > 48000 * 2 * 0.10) {
        // 超目标 100ms 以上：快速回收，每块最多丢 40ms（一次性轻微跳一下，几块内收敛到目标）
        const dropSamples = Math.min(over, 48000 * 2 * 0.04);
        const dropEven = dropSamples & ~1;
        R.rd = (R.rd + dropEven) % cap; R.avail -= dropEven; R.trimSkip++;
      } else if (over > 0) {
        // 目标附近：1 帧/块慢速微调（0.1%，听不出来）
        if ((R.trimSkip++ % 8) === 0) { R.rd = (R.rd + 2) % cap; R.avail -= 2; }
      } else if (over < -48000 * 2 * 0.05) {
        // 比目标少 50ms 以上：本块最后 1 帧重复（拉长 20.8µs）
        dupLast = true; R.trimDup++;
      }`, '快速回收');

// 3) context 状态变化打点
rep(`    if (audioCtx.state !== 'running') {
      Promise.race([audioCtx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 700))]);
    }`,
`    // 2026-11-17：状态变化留痕；恢复成 running 时清一次环形缓冲的"旧积压"
    // （挂起期间不写，但万一之前攒了，恢复后立刻从干净状态开始攒目标水位）
    try {
      audioCtx.onstatechange = function () {
        try {
          if (audioCtx && audioCtx.state === 'running') {
            if (PCM_RING.avail > PCM_RING.target) { pcmReset(); }
          }
          console.log('pcm audio state=' + (audioCtx && audioCtx.state));
        } catch (e) { }
      };
    } catch (e) { }
    if (audioCtx.state !== 'running') {
      Promise.race([audioCtx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 700))]);
    }`, 'context 状态变化处理');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
