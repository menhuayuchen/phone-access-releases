// 服务端补丁：原生编码器「两路」（一次采集、两路编码 → 按客户端分路）
// 1) 双路 profile 计算 + 开关
// 2) spawn 参数追加 dual
// 3) stdout 解析：双路 init / 10 字节帧头 / 按流分发
// 4) h264SendInit 按客户端的流发对应 init
// 5) 连接处理：?stream=N，按流请求 IDR
// 6) /h264-stream-pick：原生双路时按设备能力分路
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');   // 统一成 LF 打补丁（文件本身是纯 CRLF）
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// ---------- 1) 双路开关与档位 ----------
const anchor1 = '  function h264AttachNative(proc) {';
rep(anchor1,
`  // 2026-11-17（阶段 3·两路）：原生编码器一次采集、两路编码。
  // 为什么必须一个进程：DXGI 桌面复制是单消费者，第二个进程再抓会失败。
  // 第二路的目标是**喂解不动主路的设备**（宽度压到 1920 以内、帧率压到 60）。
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
` + anchor1, '双路 profile');

// ---------- 2) spawn 参数 ----------
rep(`        const nargs = ['x', String(H264_W), String(H264_H), '86400', String(H264_FPS), String(H264_KBPS), 'hevc',
          (H264_RC === 'cbr' ? 'cbr' : 'vbr'), 'ws'];`,
`        const nargs = ['x', String(H264_W), String(H264_H), '86400', String(H264_FPS), String(H264_KBPS), 'hevc',
          (H264_RC === 'cbr' ? 'cbr' : 'vbr'), 'ws'];
        // 2026-11-17（两路）：同一个进程再开一路编码（不同分辨率/帧率），帧在同一条 stdout 上打标签
        const __dualNat = h264NativeDualOn();
        const __p2 = __dualNat ? h264NativeDualProfile() : null;
        if (__p2) nargs.push('dual', String(__p2.w), String(__p2.h), String(__p2.fps), String(__p2.kbps));`,
  'spawn dual 参数');

// ---------- 3) 解析器：双路 init ----------
rep(`          const hvcC = j.description ? Buffer.from(String(j.description), 'base64') : null;
          h264.initInfo = {`,
`          // 2026-11-17（两路）：双路 init 形如 {dual:true, streams:[{stream,W,H,description}]}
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

// ---------- 4) 帧解析：双路 10 字节头 + 按流分发 ----------
rep(`    // 逐帧：[ts][key][len][data]
    let off = 0;
    while (buf.length - off >= 9) {
      const ts = buf.readInt32BE(off);
      const key = buf[off + 4] === 1;
      const len = buf.readUInt32BE(off + 5);
      if (len <= 0 || len > 32 * 1024 * 1024) { buf = Buffer.alloc(0); break; }
      if (buf.length - off < 9 + len) break;
      const data = buf.subarray(off + 9, off + 9 + len);
      off += 9 + len;
      h264.frames++;
      h264.tsUs = ts;
      h264.lastFrameAt = Date.now();
      for (const ws of h264.clients) { try { h264SendFrame(ws, ts, key, data); } catch { } }
    }`,
`    // 逐帧：单路 [ts][key][len][data]（9 字节头）；双路 [stream][ts][key][len][data]（10 字节头）
    let off = 0;
    const hdr = h264.dualMode ? 10 : 9;
    while (buf.length - off >= hdr) {
      const sid = h264.dualMode ? buf[off] : 0;
      const base = h264.dualMode ? off + 1 : off;
      const ts = buf.readInt32BE(base);
      const key = buf[base + 4] === 1;
      const len = buf.readUInt32BE(base + 5);
      if (len <= 0 || len > 32 * 1024 * 1024) { buf = Buffer.alloc(0); break; }
      if (buf.length - off < hdr + len) break;
      const data = buf.subarray(base + 9, base + 9 + len);
      off += hdr + len;
      h264.frames++;
      if (h264.dualMode) { if (sid === 2) h264.frames2 = (h264.frames2 | 0) + 1; else h264.frames1 = (h264.frames1 | 0) + 1; }
      h264.tsUs = ts;
      h264.lastFrameAt = Date.now();
      for (const ws of h264.clients) {
        if (h264.dualMode && (ws.__stream === 2 ? 2 : 1) !== sid) continue;
        try { h264SendFrame(ws, ts, key, data); } catch { }
      }
    }`, '双路帧解析与分发');

// ---------- 5) h264SendInit 按客户端的流 ----------
rep(`  function h264SendInit(ws) {
    if (!h264.initInfo || !ws) return;
    try {
      const ii = h264.initInfo;`,
`  function h264SendInit(ws) {
    // 2026-11-17（两路）：每台设备只该收到自己那一路的 init（hvcC/分辨率都不同）
    const want = (ws && ws.__stream === 2) ? 2 : 1;
    const ii = (h264.dualInit && h264.dualInit[want]) || h264.initInfo;
    if (!ii || !ws) return;
    try {`, 'h264SendInit 分流');

// ---------- 6) 连接处理：解析 stream + 按流请求 IDR ----------
rep(`  h264Wss.on('connection', (ws) => {
    h264.clients.add(ws);
    console.log('h264: viewer connected (' + h264.clients.size + ')');
    h264Start();
    h264SendInit(ws);`,
`  h264Wss.on('connection', (ws, req) => {
    // 2026-11-17（两路）：客户端用 ?stream=2 声明要第二路（默认主路）
    try {
      const u = new URL(req && req.url ? req.url : '/', 'http://x');
      const s = Number(u.searchParams.get('stream'));
      ws.__stream = (s === 2) ? 2 : 1;
    } catch { ws.__stream = 1; }
    h264.clients.add(ws);
    console.log('h264: viewer connected (' + h264.clients.size + ') stream=' + ws.__stream + ' dual=' + (h264.dualMode ? 1 : 0));
    h264Start();
    h264SendInit(ws);`, '连接解析 stream');

rep(`    try {
      if (h264.proc && h264.proc.__native && h264.proc.stdin) h264.proc.stdin.write('{"key":1}\\n');
    } catch { }`,
`    try {
      // 2026-11-17（两路）：只要自己那一路的 IDR，别让另一路也跟着吐关键帧（省码率）
      if (h264.proc && h264.proc.__native && h264.proc.stdin) {
        h264.proc.stdin.write('{"key":' + (h264.dualMode && ws.__stream === 2 ? 2 : 1) + '}\\n');
      }
    } catch { }`, '按流请求 IDR');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');   // 写回纯 CRLF
console.log('改动 ' + n + ' 处');
