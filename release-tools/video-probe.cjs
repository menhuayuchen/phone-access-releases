// 抓 /ws-h264 的逐帧时序：到达间隔、帧大小、关键帧、**时间戳 vs 墙钟漂移**
// 用法：node release-tools/video-probe.cjs <baseUrl> <key> [秒] [stream]
// 目的：给"又顺又卡 / 最小化窗口变慢 / 小范围花屏"提供客观数据：
//   ① 到达是均匀还是成簇（p50/p90/max 与 2× 缺口计数）
//   ② 每秒字节数是否突发（最小化动画/场景变化时的爆量）
//   ③ 帧时间戳步长 vs 真实到达步长 —— 两者不一致会让播放端的媒体时钟跑偏
//   ④ 关键帧间隔与体积
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'http://127.0.0.1:8660';
const key = process.argv[3] || '';
const secs = Number(process.argv[4] || 20);
const stream = String(process.argv[5] || '1');
const client = String(process.argv[6] || '');
const u = new URL(base);
const host = u.hostname, port = Number(u.port || 80);

const sock = net.connect(port, host);
let rx = Buffer.alloc(0), upgraded = false, initInfo = null;
const frames = [];   // {t, len, key, ts}
const t0 = performance.now();

sock.on('connect', () => {
  sock.write('GET /ws-h264?k=' + encodeURIComponent(key) + '&s=probe&stream=' + stream + (client ? ('&client=' + encodeURIComponent(client)) : '') + ' HTTP/1.1\r\nHost: ' + host + ':' + port +
    '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') +
    '\r\nSec-WebSocket-Version: 13\r\n\r\n');
});

function onPayload(op, payload) {
  if (op === 1) { try { initInfo = JSON.parse(payload.toString('utf8')); } catch (e) { } return; }
  if (op !== 2) return;
  if (payload.length < 9) return;
  const ts = payload.readUInt32BE(0);
  const flags = payload[4];
  const isKey = (flags & 1) === 1;
  const isGap = (flags & 2) === 2;
  const len = payload.readUInt32BE(5);
  frames.push({ t: performance.now(), len, key: isKey, gap: isGap, ts });
}

sock.on('data', (b) => {
  rx = Buffer.concat([rx, b]);
  if (!upgraded) {
    const i = rx.indexOf('\r\n\r\n');
    if (i < 0) return;
    upgraded = true;
    rx = rx.subarray(i + 4);
  }
  for (;;) {
    if (rx.length < 2) return;
    const op = rx[0] & 0x0f;
    let len = rx[1] & 0x7f, off = 2;
    if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); off = 10; }
    if (rx.length < off + len) return;
    const payload = rx.subarray(off, off + len);
    rx = rx.subarray(off + len);
    if (op === 8) return;
    onPayload(op, payload);
  }
});

const pct = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0;
const f1 = (n) => (Math.round(n * 100) / 100).toFixed(2);

setTimeout(() => {
  try { sock.destroy(); } catch (e) { }
  console.log('视频头: ' + JSON.stringify(initInfo));
  if (frames.length < 2) { console.log('没收到视频帧'); process.exit(0); }
  const n = frames.length;
  const dur = (frames[n - 1].t - frames[0].t) / 1000;
  const bytes = frames.reduce((a, f) => a + f.len, 0);
  console.log('=== 总量 ===');
  console.log('帧数=' + n + '  时长=' + f1(dur) + 's  实测fps=' + f1((n - 1) / dur)
    + '  实测Mbps=' + f1(bytes * 8 / dur / 1e6) + '  平均帧=' + Math.round(bytes / n) + 'B');

  // ① 到达间隔
  const gaps = [];
  for (let i = 1; i < n; i++) gaps.push(frames[i].t - frames[i - 1].t);
  const sg = gaps.slice().sort((a, b) => a - b);
  const med = pct(sg, 0.5);
  console.log('\n=== 到达间隔（ms）===');
  console.log('p50=' + f1(med) + ' p90=' + f1(pct(sg, 0.9)) + ' p99=' + f1(pct(sg, 0.99)) + ' max=' + f1(sg[sg.length - 1])
    + ' min=' + f1(sg[0]));
  const buckets = [2, 5, 10, 15, 20, 25, 33, 50, 100, 1e9];
  const hist = {};
  for (const g of gaps) { for (const b of buckets) { if (g < b) { hist[b] = (hist[b] || 0) + 1; break; } } }
  console.log('直方图: ' + buckets.map((b) => (b === 1e9 ? '>100' : '<' + b) + ':' + (hist[b] || 0)).join('  '));
  const big = gaps.filter((g) => g > 25).length;
  const huge = gaps.filter((g) => g > 50).length;
  console.log('>25ms 缺口=' + big + ' 次   >50ms=' + huge + ' 次  （理想 = 0）');
  // 列出最长的 8 个缺口及其发生时刻（相对开始）
  const idx = gaps.map((g, i) => ({ g, at: (frames[i + 1].t - t0) / 1000 })).sort((a, b) => b.g - a.g).slice(0, 8);
  console.log('最长缺口: ' + idx.map((x) => f1(x.g) + 'ms@' + f1(x.at) + 's').join('  '));

  // ② 帧大小 / 关键帧
  const sizes = frames.map((f) => f.len).sort((a, b) => a - b);
  const keys = frames.filter((f) => f.key);
  const kbytes = keys.reduce((a, f) => a + f.len, 0);
  console.log('\n=== 帧大小 ===');
  console.log('常规帧 p50=' + Math.round(pct(sizes, 0.5)) + 'B p90=' + Math.round(pct(sizes, 0.9)) + 'B p99='
    + Math.round(pct(sizes, 0.99)) + 'B max=' + sizes[sizes.length - 1] + 'B');
  console.log('关键帧=' + keys.length + ' 个  平均=' + (keys.length ? Math.round(kbytes / keys.length) : 0) + 'B'
    + '  占全部字节 ' + f1(kbytes * 100 / bytes) + '%');
  let ki = [];
  for (let i = 1; i < n; i++) if (frames[i].key) ki.push(frames[i].t - frames[Math.max(0, i - 1)].t);
  if (ki.length) { const sk = ki.sort((a, b) => a - b); console.log('关键帧自身到达间隔 p50=' + f1(pct(sk, 0.5)) + 'ms'); }
  const big8 = frames.map((f, i) => ({ len: f.len, key: f.key, at: (f.t - t0) / 1000 })).sort((a, b) => b.len - a.len).slice(0, 8);
  console.log('最大的 8 帧: ' + big8.map((x) => Math.round(x.len / 1024) + 'KB' + (x.key ? '(K)' : '') + '@' + f1(x.at) + 's').join('  '));

  // ③ 时间戳 vs 墙钟（关键！）
  let dts = 0, darr = 0, badTs = 0, neg = 0, tsSteps = [];
  for (let i = 1; i < n; i++) {
    let d = frames[i].ts - frames[i - 1].ts;
    if (d < 0) { neg++; d += 4294967296; }          // 32 位回绕（现在是无符号，只可能是真回绕）
    dts += d; darr += (frames[i].t - frames[i - 1].t) * 1000;
    if (d > 0) tsSteps.push(d);
  }
  const gapN = frames.filter((f) => f.gap).length;
  if (gapN) console.log('\n!! 服务端 gap 标记帧数=' + gapN + '（说明触发了"客户端跟不上→等关键帧"）');
  const st = tsSteps.sort((a, b) => a - b);
  console.log('\n=== 时间戳 vs 墙钟 ===');
  console.log('时间戳步长(µs): p50=' + Math.round(pct(st, 0.5)) + ' p90=' + Math.round(pct(st, 0.9)) + ' max=' + Math.round(st[st.length - 1] || 0));
  console.log('时间戳总推进=' + f1(dts / 1000) + 'ms   真实经过=' + f1(darr / 1000) + 'ms   比值=' + f1(dts / darr)
    + '  ← 1.00 才是准的；偏离会让播放端媒体时钟跑偏');
  console.log('时间戳回绕/倒退次数=' + neg + (neg ? '  ← 32 位 ts 溢出或编码器重启' : ''));

  // ④ 每秒
  console.log('\n=== 每秒 ===');
  const secMap = new Map();
  for (const f of frames) {
    const s = Math.floor((f.t - frames[0].t) / 1000);
    let e = secMap.get(s); if (!e) { e = { n: 0, b: 0, k: 0, maxGap: 0, maxLen: 0 }; secMap.set(s, e); }
    e.n++; e.b += f.len; if (f.key) e.k++; if (f.len > e.maxLen) e.maxLen = f.len;
  }
  for (let i = 1; i < n; i++) {
    const s = Math.floor((frames[i].t - frames[0].t) / 1000);
    const e = secMap.get(s); if (e) { const g = frames[i].t - frames[i - 1].t; if (g > e.maxGap) e.maxGap = g; }
  }
  for (const s of [...secMap.keys()].sort((a, b) => a - b)) {
    const e = secMap.get(s);
    console.log('  ' + String(s).padStart(2) + 's  帧=' + String(e.n).padStart(4) + '  ' + String(Math.round(e.b / 1024)).padStart(5) + 'KB/s'
      + '  =' + String(f1(e.b * 8 / 1e6)).padStart(6) + 'Mbps  关键帧=' + e.k + '  最大帧=' + Math.round(e.maxLen / 1024) + 'KB  最大缺口=' + f1(e.maxGap) + 'ms');
  }
  // 2026-11-17（长 GOP 配套检查）：关键帧间隔改成 8 秒后，"新观众连上多久能拿到第一个关键帧"
  // 必须靠服务端"新观众连入立刻要 IDR"兜住，否则会黑等 8 秒。这条就是它的验收指标。
  {
    const t0 = frames.length ? frames[0].t : 0;
    const kf = frames.find((f) => f.key);
    console.log('\n=== 首帧可用性 ===');
    console.log('连上后首帧: ' + (frames.length ? ((frames[0].key ? '关键帧' : 'delta') + ' @' + f1(frames[0].t - t0) + 'ms') : '没收到'));
    console.log('首个关键帧: ' + (kf ? (f1(kf.t - t0) + 'ms') : '**没等到**') + '  ← 长 GOP 时必须靠"新观众即给 IDR"兜住');
  }
  process.exit(0);
}, secs * 1000);
