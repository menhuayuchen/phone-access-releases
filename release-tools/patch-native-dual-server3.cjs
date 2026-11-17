// 服务端补丁：原生两路的分路策略 + 状态暴露
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) /h264-stream-pick：原生双路时按设备能力分路（不走 RTC 侧车那套）
rep(`      let m = {};
      try { m = JSON.parse(b || '{}'); } catch { }`,
`      let m = {};
      try { m = JSON.parse(b || '{}'); } catch { }
      // 2026-11-17（两路·原生）：服务端已经在一个进程里编两路，直接按"这台设备吃得下主路吗"分路。
      // 吃得下 → 主路；吃不下（宽度或帧率低于主路）→ 第二路（更小更轻）。
      if (h264NativeDualOn()) {
        try { devProfNoteCap(String(m.client || ''), m.devCap); } catch { }
        const p2 = h264NativeDualProfile();
        const ceil = devProfCeiling(String(m.client || '')) || null;
        const capW = ceil && Number(ceil.w) > 0 ? Number(ceil.w) : 0;
        const capF = ceil && Number(ceil.fps) > 0 ? Number(ceil.fps) : 0;
        const needLow = (capW > 0 && capW < H264_W) || (capF > 0 && capF < Math.min(60, H264_FPS));
        const stream = needLow ? 2 : 1;
        jr(200, {
          ok: true, stream: stream, dual: true,
          why: needLow ? 'native-dual-low' : 'native-dual-main',
          profile: needLow ? p2 : { w: H264_W, h: H264_H, fps: H264_FPS, kbps: H264_KBPS },
          main: { w: H264_W, h: H264_H, fps: H264_FPS }
        });
        return;
      }`, 'stream-pick 原生分路');

// 2) /h264-status 暴露双路信息
rep(`      nativeEncoder: h264NativeWanted(),
      inRecent: INPUT_RECENT.slice(-24),`,
`      nativeEncoder: h264NativeWanted(),
      // 2026-11-17（两路）：开关 + 第二路档位 + 各路帧数（排障用）
      dual: h264NativeDualOn() ? Object.assign({ on: true }, h264NativeDualProfile()) : null,
      dualFrames: { s1: (h264.frames1 | 0), s2: (h264.frames2 | 0) },
      inRecent: INPUT_RECENT.slice(-24),`, 'status 暴露双路');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
