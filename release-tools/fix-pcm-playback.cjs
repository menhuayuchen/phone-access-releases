// 修手机端 PCM 音频播放（服务端实测 10.00ms/1920B 零缺口，问题全在页面播放侧）。
// 三个真 bug：
//  1) 播放块 2048 帧 = 42.7ms：一次欠载就整块静音 43ms → "咔哒/电声"；
//  2) 无漂移控制：手机 AudioContext 与 PC 时钟有频差 → 环缓冲涨到 400ms 上限后**一次性丢 400ms**
//     → 爆音 + 音画永久错开（用户说的"音画不同步"）；
//  3) 欠载时整块返回静音，但队里还有数据，抖动被放大。
// 修法：1024 帧块 + 目标 110ms + 慢速微调（每块最多 ±1 帧 = 20.8µs，听不出来）+ 超硬上限按帧对齐丢。
const fs = require('node:fs');

const page = 'app/page.mjs';
const srv = 'app/screen-server.mjs';
let n = 0;

// ---------- 页面 ----------
let t = fs.readFileSync(page, 'utf8').replace(/\r\n/g, '\n');
function rep(a, b, tag) {
  if (t.indexOf(a) < 0) { console.log('page 未命中: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('page 已改: ' + tag);
}

rep(`const PCM_RING = { cap: 48000 * 2 * 3, data: new Float32Array(48000 * 2 * 3), avail: 0, rd: 0, wr: 0, playing: false };`,
`// 2026-11-17（音质修复）：目标水位 110ms、软上限 260ms、硬上限 400ms；cap 仍 3 秒。
const PCM_RING = {
  cap: 48000 * 2 * 3, data: new Float32Array(48000 * 2 * 3), avail: 0, rd: 0, wr: 0, playing: false,
  target: 48000 * 2 * 0.11,
  soft: 48000 * 2 * 0.26,
  hard: 48000 * 2 * 0.40,
  trimSkip: 0, trimDup: 0, underruns: 0, hardDrops: 0
};`, '环形缓冲参数');

rep(`function pcmPush(f32) {
  const R = PCM_RING, cap = R.cap, target = 48000 * 2 * 0.08, max = 48000 * 2 * 0.4;
  for (let i = 0; i < f32.length; i++) { R.data[R.wr] = f32[i]; R.wr = (R.wr + 1) % cap; }
  R.avail = Math.min(cap, R.avail + f32.length);
  if (R.avail > max) {                       // 积压太多就丢最旧的，压住延迟
    const drop = R.avail - max;
    R.rd = (R.rd + drop) % cap; R.avail -= drop;
  }
  if (R.avail >= target) R.playing = true;
}`,
`function pcmPush(f32) {
  const R = PCM_RING, cap = R.cap;
  // 写入前保证不覆盖未读数据；真要覆盖也按**帧对齐**丢最旧的（丢奇数会左右声道错位 → 相位反转=电声）
  if (R.avail + f32.length > cap) {
    const drop = (R.avail + f32.length - cap + 1) & ~1;
    R.rd = (R.rd + drop) % cap;
    R.avail = Math.max(0, R.avail - drop);
  }
  for (let i = 0; i < f32.length; i++) { R.data[R.wr] = f32[i]; R.wr = (R.wr + 1) % cap; }
  R.avail = Math.min(cap, R.avail + f32.length);
  // 硬上限（罕见）：一次积压太多才整段丢，按帧对齐
  if (R.avail > R.hard) {
    const drop = (R.avail - R.hard + 1) & ~1;
    R.rd = (R.rd + drop) % cap; R.avail -= drop;
    R.hardDrops++;
  }
  if (R.avail >= R.target) R.playing = true;
}`, 'pcmPush 按帧对齐 + 硬上限');

rep(`    const sp = audioCtx.createScriptProcessor(2048, 0, 2);
    sp.onaudioprocess = (ev) => {
      const l = ev.outputBuffer.getChannelData(0), r = ev.outputBuffer.getChannelData(1);
      const n = l.length, need = n * 2, R = PCM_RING;
      if (!R.playing || R.avail < need) { l.fill(0); r.fill(0); return; }
      const cap = R.cap;
      for (let i = 0; i < n; i++) {
        l[i] = R.data[R.rd];
        r[i] = R.data[(R.rd + 1) % cap];
        R.rd = (R.rd + 2) % cap;
      }
      R.avail -= need;
      if (window.__pcm) window.__pcm.stat = { stat: 1, playing: R.playing, avail: R.avail };
    };`,
`    // 1024 帧 = 21.3ms（原来 2048 帧 = 42.7ms，一次欠载就断 43ms）
    const sp = audioCtx.createScriptProcessor(1024, 0, 2);
    sp.onaudioprocess = (ev) => {
      const l = ev.outputBuffer.getChannelData(0), r = ev.outputBuffer.getChannelData(1);
      const frames = l.length, need = frames * 2, R = PCM_RING, cap = R.cap;
      if (!R.playing || R.avail < need) {
        l.fill(0); r.fill(0);
        if (R.playing) R.underruns++;
        if (window.__pcm) window.__pcm.stat = { playing: R.playing, availMs: Math.round(R.avail / 96) };
        return;
      }
      // 慢速微调（每块最多 1 帧 = 20.8µs，听不出来）：把水位慢慢拉回 110ms 目标，
      // 避免"攒到 400ms 一次性丢掉"那种爆音和永久音画错位。注意这里改的是**播放读速**，
      // 不动任何时间戳（规则 0caac6ef：不许连续改时间戳，NetEq 会电音）。
      let dupLast = false;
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
      }
      let prevL = 0, prevR = 0;
      for (let i = 0; i < frames; i++) {
        const sl = R.data[R.rd], sr = R.data[(R.rd + 1) % cap];
        R.rd = (R.rd + 2) % cap;
        l[i] = sl; r[i] = sr; prevL = sl; prevR = sr;
      }
      R.avail -= need;
      if (dupLast) { l[frames - 1] = prevL; r[frames - 1] = prevR; }
      if (window.__pcm) window.__pcm.stat = { playing: R.playing, availMs: Math.round(R.avail / 96), sk: R.trimSkip, dp: R.trimDup, ur: R.underruns, hd: R.hardDrops };
    };`, '播放块 1024 + 慢速微调');

rep(`  stats: { ws: 1, dec: h264.frames | 0, drop: h264.errs | 0, cfg: h264.decoderCfg | 0 },`,
`  stats: { ws: 1, dec: h264.frames | 0, drop: h264.errs | 0, cfg: h264.decoderCfg | 0 },
  // 2026-11-17（音质排障）：手机端音频缓冲水位/欠载/微调次数（手机上没法看控制台，靠这个观察）
  pcm: (function () {
    try {
      const R = PCM_RING, P = window.__pcm || {};
      return { ms: Math.round(R.avail / 96), ur: R.underruns | 0, sk: R.trimSkip | 0, dp: R.trimDup | 0, hd: R.hardDrops | 0, ch: (P.chunks | 0) };
    } catch (e) { return null; }
  })(),`, '诊断带 PCM 状态');

fs.writeFileSync(page, t.replace(/\n/g, '\r\n'), 'utf8');

// ---------- 服务端：诊断日志带 pcm ----------
let s = fs.readFileSync(srv, 'utf8').replace(/\r\n/g, '\n');
const anchor = "+ ' tdb=' + String(m.tdb || '-')";
if (s.indexOf(anchor) >= 0 && s.indexOf("pcm=' + JSON.stringify") < 0) {
  s = s.replace(anchor, anchor + "\n          + ' pcm=' + JSON.stringify(m.pcm || null)");
  n++; console.log('srv 已改: 诊断日志带 pcm');
} else {
  console.log('srv 未命中/已存在: 诊断日志');
}
fs.writeFileSync(srv, s.replace(/\n/g, '\r\n'), 'utf8');

console.log('改动 ' + n + ' 处');
