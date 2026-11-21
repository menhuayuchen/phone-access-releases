// 探针：通过真实 /ws-input 通道发「相对鼠标」事件 {t:"mm",dx,dy}，验证真光标确实按位移移动。
// 用法：node release-tools/ws-relmove.cjs <httpBase> <key> <dx> <dy> [count]
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'http://127.0.0.1:8660';
const key = process.argv[3] || '';
const dx = Number(process.argv[4] || 40);
const dy = Number(process.argv[5] || 30);
const count = Number(process.argv[6] || 3);

const u = new URL(base);
const host = u.hostname;
const port = Number(u.port || 80);
const client = 'relmove-probe';

const sock = net.connect(port, host);
let rx = Buffer.alloc(0);
let upgraded = false;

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
    run();
  }
});

async function run() {
  // 页面用的协议：{"t":"in","ev":[ ... 事件 ... ]}
  for (let i = 0; i < count; i++) {
    wsSend(JSON.stringify({ t: 'in', ev: [{ t: 'mm', dx, dy }] }));
    await sleep(60);
  }
  await sleep(200);
  console.log(`已发送 ${count} 次 {{t:"mm",dx:${dx},dy:${dy}}} → 期望光标位移 (${dx * count}, ${dy * count})`);
  sock.destroy();
  process.exit(0);
}
