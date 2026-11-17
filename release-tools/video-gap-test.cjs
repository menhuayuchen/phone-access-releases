// 验证「客户端跟不上 → 服务端丢帧 → 要关键帧 → 客户端等关键帧」这条护栏（花屏修复的验收）。
// 做法：连上 /ws-h264 读 2 秒，然后**故意不读** 4 秒（模拟弱网/慢设备），再恢复读 6 秒。
// 期望：
//   ① 停读期间服务端 bufferedAmount 涨过阈值 → 触发 gap → 向编码器要 IDR；
//   ② 恢复后**第一个送来的帧必须是关键帧**（不是 delta），否则就是花屏隐患；
//   ③ /h264-status 的 wsDrops / wsGaps 应 > 0。
const net = require('node:net');
const crypto = require('node:crypto');

const base = new URL(process.argv[2] || 'http://127.0.0.1:8660');
const key = process.argv[3] || '';
const host = base.hostname, port = Number(base.port || 80);
const sock = net.connect(port, host);
let rx = Buffer.alloc(0), upgraded = false;
const t0 = performance.now();
let phase = 'warm', frames = [], pausedAt = 0;

sock.on('connect', () => {
  sock.write('GET /ws-h264?k=' + encodeURIComponent(key) + '&s=gaptest&stream=1 HTTP/1.1\r\nHost: ' + host + ':' + port +
    '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') +
    '\r\nSec-WebSocket-Version: 13\r\n\r\n');
});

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
    const p = rx.subarray(off, off + len);
    rx = rx.subarray(off + len);
    if (op === 2 && p.length >= 9) {
      frames.push({ t: performance.now(), key: (p[4] & 1) === 1, gap: (p[4] & 2) === 2, len: p.readUInt32BE(5) });
    }
  }
});

// 2s 正常读 → 暂停 4s → 恢复 6s
setTimeout(() => { phase = 'stop'; pausedAt = performance.now(); sock.pause(); console.log('t=2s 停止读取（模拟客户端跟不上）'); }, 2000);
setTimeout(() => { phase = 'resume'; sock.resume(); console.log('t=6s 恢复读取'); }, 6000);

setTimeout(() => {
  try { sock.destroy(); } catch (e) { }
  const after = frames.filter((f) => f.t > pausedAt + 4000);
  const before = frames.filter((f) => f.t <= pausedAt);
  console.log('\n=== 结果 ===');
  console.log('停读前收到帧: ' + before.length + '  恢复后收到帧: ' + after.length);
  if (!after.length) { console.log('!! 恢复后一帧都没收到'); process.exit(0); }
  const first = after[0];
  console.log('恢复后第一帧: ' + (first.key ? '**关键帧** ✔' : '**delta 帧 ✘（会花屏！）**') + '  ' + Math.round(first.len / 1024) + 'KB');
  const gaps = frames.filter((f) => f.gap).length;
  console.log('带 gap 标记的帧: ' + gaps);
  // 检查恢复后的序列里有没有"关键帧之前出现 delta"
  let sawKey = false, bad = 0;
  for (const f of after) { if (f.key) sawKey = true; else if (!sawKey) bad++; }
  console.log('恢复后、关键帧之前出现的 delta 帧数: ' + bad + (bad ? '  ✘' : '  ✔'));
  process.exit(0);
}, 12000);
