// 服务端补丁 v2：原生两路分路策略 + 状态（锚点更精确）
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

// 1) stream-pick：用唯一的"分流请求里也带 devCap"注释定位
rep(`      // 2026-11-16（P0-1/P0-3）：分流请求里也带 devCap（页面 stream-pick 发的），
      // 先把它记下来 —— 第二路档位要靠"设备能力上限"来算（s2PlanFor → devProfCeiling）。
      try { devProfNoteCap(String(m.client || ''), m.devCap); } catch { }`,
`      // 2026-11-16（P0-1/P0-3）：分流请求里也带 devCap（页面 stream-pick 发的），
      // 先把它记下来 —— 第二路档位要靠"设备能力上限"来算（s2PlanFor → devProfCeiling）。
      try { devProfNoteCap(String(m.client || ''), m.devCap); } catch { }
      // 2026-11-17（两路·原生）：服务端已在一个进程里编两路，直接按"这台设备吃得下主路吗"分路。
      if (h264NativeDualOn()) {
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

// 2) status：8327 那处（/h264-status 的独立 inRecent 行）
rep(`      inRecent: INPUT_RECENT.slice(-24),
      // 2026-11-17（输入阶段 0）：输入事件来源计数`,
`      inRecent: INPUT_RECENT.slice(-24),
      // 2026-11-17（两路）：开关 + 第二路档位 + 各路帧数（排障用）
      dual: h264NativeDualOn() ? Object.assign({ on: true }, h264NativeDualProfile()) : null,
      dualFrames: { s1: (h264.frames1 | 0), s2: (h264.frames2 | 0) },
      // 2026-11-17（输入阶段 0）：输入事件来源计数`, 'status 暴露双路');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
