// 抓 /ws-audio 的 PCM chunk：间隔、大小、缺口（诊断"电声/不同步"是发送端还是播放端）
// 用法：node release-tools/audio-probe.cjs <baseUrl> <key> [秒]
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'http://127.0.0.1:8660';
const key = process.argv[3];
const secs = Number(process.argv[4] || 10);
const u = new URL(base);
const host = u.hostname, port = Number(u.port || 80);

const sock = net.connect(port, host);
let rx = Buffer.alloc(0), upgraded = false;
const chunks = [];   // {t, len}
let header = null;

sock.on('connect', () => {
  sock.write('GET /ws-audio?k=' + encodeURIComponent(key) + ' HTTP/1.1\r\nHost: ' + host + ':' + port +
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
    const payload = rx.subarray(off, off + len);
    rx = rx.subarray(off + len);
    if (op === 8) return;
    if (op === 1) { try { header = JSON.parse(payload.toString('utf8')); } catch (e) { } continue; }
    if (op === 2) chunks.push({ t: performance.now(), len });
  }
});

setTimeout(() => {
  try { sock.destroy(); } catch (e) { }
  console.log('音频头: ' + JSON.stringify(header));
  if (!chunks.length) { console.log('没收到音频块 —— 没有音频源或页面没开声音'); process.exit(0); }
  const gaps = [];
  for (let i = 1; i < chunks.length; i++) gaps.push(chunks[i].t - chunks[i - 1].t);
  const sizes = [...new Set(chunks.map((c) => c.len))];
  const avg = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
  const sorted = gaps.slice().sort((a, b) => a - b);
  const pct = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  const jitterLarge = gaps.filter((g) => g > 40).length;      // 超过 40ms 的缺口
  const total = chunks.reduce((a, c) => a + c.len, 0);
  const seconds = (chunks[chunks.length - 1].t - chunks[0].t) / 1000;
  console.log('块数=' + chunks.length + '  时长=' + seconds.toFixed(2) + 's  平均间隔=' + avg.toFixed(2) + 'ms'
    + '  p50=' + pct(0.5).toFixed(2) + '  p95=' + pct(0.95).toFixed(2) + '  max=' + sorted[sorted.length - 1].toFixed(1) + 'ms');
  console.log('块大小: ' + sizes.join(',') + 'B  （正常 1920B = 10ms 48k/16bit/立体声）');
  console.log('>40ms 的缺口: ' + jitterLarge + ' 次' + (jitterLarge ? '  ← 这些会让播放端输出静音块（听起来是咔哒/断续）' : ''));
  console.log('总字节=' + total + '  理论码率=' + Math.round(total / Math.max(0.001, seconds) / 1000) + ' KB/s（正常≈187）');
  process.exit(0);
}, secs * 1000);
