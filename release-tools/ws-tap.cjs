// Tap through the real /ws-input channel (same JSON the Android app sends).
// Usage: node ls-ws-tap.cjs <httpBase> <key> <x> <y> [count] [downUpGapMs] [betweenTapsMs]
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'http://127.0.0.1:8660';
const key = process.argv[3] || '';
const tx = Number(process.argv[4] || 0);
const ty = Number(process.argv[5] || 0);
const count = Number(process.argv[6] || 10);
const gapDU = Number(process.argv[7] || 80);
const gapTap = Number(process.argv[8] || 200);

const u = new URL(base);
const host = u.hostname;
const port = Number(u.port || 80);
const client = 'tap-probe';

const sock = net.connect(port, host);
let rx = Buffer.alloc(0);
let upgraded = false;
let ready = false;

function wsSend(text) {
  const data = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let head;
  if (data.length < 126) head = Buffer.from([0x81, 0x80 | data.length]);
  else head = Buffer.from([0x81, 0x80 | 126, (data.length >> 8) & 0xff, data.length & 0xff]);
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  sock.write(Buffer.concat([head, mask, masked]));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

sock.on('connect', () => {
  sock.write('GET /ws-input?k=' + encodeURIComponent(key) + '&client=' + client + '&stream=1 HTTP/1.1\r\n'
    + 'Host: ' + host + ':' + port + '\r\n'
    + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\n'
    + 'Sec-WebSocket-Version: 13\r\n\r\n');
});

sock.on('data', (chunk) => {
  if (!upgraded) {
    rx = Buffer.concat([rx, chunk]);
    const idx = rx.indexOf('\r\n\r\n');
    if (idx < 0) return;
    const head = rx.subarray(0, idx).toString('latin1');
    if (head.indexOf('101') < 0) { console.error('handshake failed: ' + head.split('\r\n')[0]); process.exit(2); }
    upgraded = true;
    rx = rx.subarray(idx + 4);
  } else {
    rx = Buffer.concat([rx, chunk]);
  }
  // parse text frames (server -> us), just look for {"t":"ready"}
  while (rx.length >= 2) {
    const op = rx[0] & 0x0f;
    let len = rx[1] & 0x7f;
    let off = 2;
    if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); off = 10; }
    if (rx.length < off + len) return;
    const payload = rx.subarray(off, off + len);
    rx = rx.subarray(off + len);
    if (op === 1 && payload.toString('utf8').indexOf('ready') >= 0) ready = true;
  }
});

(async () => {
  for (let i = 0; i < 50 && !ready; i++) await sleep(100);
  if (!ready) { console.error('no ready frame in 5s'); process.exit(3); }
  console.log('[tap] ready, target=' + tx + ',' + ty + ' count=' + count + ' gapDU=' + gapDU + 'ms gapTap=' + gapTap + 'ms');
  for (let i = 1; i <= count; i++) {
    wsSend(JSON.stringify({ t: 'in', ev: [{ t: 'move', x: tx, y: ty }] }));
    await sleep(30);
    wsSend(JSON.stringify({ t: 'in', ev: [{ t: 'down', b: 0 }] }));
    await sleep(gapDU);
    wsSend(JSON.stringify({ t: 'in', ev: [{ t: 'up', b: 0 }] }));
    await sleep(gapTap);
  }
  console.log('[tap] sent ' + count + ' taps');
  await sleep(300);
  sock.destroy();
  process.exit(0);
})();
