// 服务端补丁 v2（修正缩进锚点）：原生两路剩余 4 处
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

// 1) 双路开关/档位（插在 h264AttachNative 之前，顶层）
rep('function h264AttachNative(proc) {',
`// 2026-11-17（阶段 3·两路）：原生编码器一次采集、两路编码。
// 为什么必须一个进程：DXGI 桌面复制是单消费者，第二个进程再抓会失败。
// 第二路目标：喂"解不动主路"的设备 —— 宽度压到 1920 以内、帧率压到 60。
function h264NativeDualOn() {
  try { return h264NativeWanted() && (cfgH264 ? cfgH264.nativeDual !== false : false); } catch { return false; }
}
function h264NativeDualProfile() {
  const w2 = Math.min(1920, H264_W || 1920);
  const ratio = (H264_W && H264_H) ? (H264_H / H264_W) : 0.625;
  const h2 = evenDown(Math.max(360, Math.round(w2 * ratio)));
  const fps2 = Math.max(30, Math.min(60, H264_FPS || 60));
  const kbps2 = Math.max(4000, Math.min(16000, Math.round(w2 * fps2 * 0.045)));
  return { w: w2, h: h2, fps: fps2, kbps: kbps2 };
}

function h264AttachNative(proc) {`, '双路 profile');

// 2) spawn 参数（6 空格缩进）
rep(`      const nargs = ['x', String(H264_W), String(H264_H), '86400', String(H264_FPS), String(H264_KBPS), 'hevc',
        (H264_RC === 'cbr' ? 'cbr' : 'vbr'), 'ws'];`,
`      const nargs = ['x', String(H264_W), String(H264_H), '86400', String(H264_FPS), String(H264_KBPS), 'hevc',
        (H264_RC === 'cbr' ? 'cbr' : 'vbr'), 'ws'];
      // 2026-11-17（两路）：同一进程再开一路编码（不同分辨率/帧率），帧在同一条 stdout 上打 stream 标签
      const __dualNat = h264NativeDualOn();
      const __p2 = __dualNat ? h264NativeDualProfile() : null;
      if (__p2) nargs.push('dual', String(__p2.w), String(__p2.h), String(__p2.fps), String(__p2.kbps));`,
  'spawn dual 参数');

// 3) 双路 init 解析（6 空格缩进）
rep(`      const hvcC = j.description ? Buffer.from(String(j.description), 'base64') : null;
      h264.initInfo = {`,
`      // 2026-11-17（两路）：双路 init 形如 {dual:true, streams:[{stream,W,H,description}]}
      if (j.dual === true && Array.isArray(j.streams) && j.streams.length >= 1) {
        const mk = (s) => {
          const h = s.description ? Buffer.from(String(s.description), 'base64') : null;
          return {
            avcC: null, hvcC: h, kind: 'hevc', sampleEntry: 'hvc1',
            timescale: Number(s.timescale) || 90000,
            width: Number(s.width) || H264_W, height: Number(s.height) || H264_H,
            codec: String(s.codec || 'hvc1.1.6.L153.90'), sprop: null
          };
        };
        h264.dualInit = {};
        for (const s of j.streams) {
          const info = mk(s);
          const sid = Number(s.stream) === 2 ? 2 : 1;
          h264.dualInit[sid] = info;
          try {
            const hi = info.hvcC ? hevcHvcCInfo(info.hvcC) : null;
            if (hi && hi.vps.length && hi.sps.length && hi.pps.length) {
              info.sprop = { vps: hi.vps[0].toString('base64'), sps: hi.sps[0].toString('base64'), pps: hi.pps[0].toString('base64'), profile: String(hi.profile), level: String(hi.level), tier: String(hi.tier) };
            }
          } catch { }
        }
        h264.initInfo = h264.dualInit[1] || null;
        h264.dualMode = true;
        inited = true;
        console.log('h264: [native] 双路 init ' + j.streams.map((s) => s.stream + ':' + s.width + 'x' + s.height).join(' + '));
        for (const ws of h264.clients) { try { h264SendInit(ws); } catch { } }
        return;
      }
      h264.dualMode = false;
      h264.dualInit = null;
      const hvcC = j.description ? Buffer.from(String(j.description), 'base64') : null;
      h264.initInfo = {`, '双路 init 解析');

// 4) h264SendInit 分流（0/2/2/4 缩进）
rep(`function h264SendInit(ws) {
  if (!h264.initInfo || !ws) return;
  try {
    const ii = h264.initInfo;`,
`function h264SendInit(ws) {
  // 2026-11-17（两路）：每台设备只该收到自己那一路的 init（hvcC/分辨率都不同）
  const __want = (ws && ws.__stream === 2) ? 2 : 1;
  const ii = (h264.dualInit && h264.dualInit[__want]) || h264.initInfo;
  if (!ii || !ws) return;
  try {`, 'h264SendInit 分流');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
