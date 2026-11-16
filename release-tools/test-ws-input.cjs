// 阶段 0 验收脚本：验证"输入走视频 WebSocket"这条新通道真的把事件送到了注入器。
//
// 用法（隔离台）：
//   node release-tools/test-ws-input.cjs ws://127.0.0.1:8671 6778f7b09a44a5d38e99d0393a7b130c
//
// 判定：
//   1) 能连上 /ws-h264 并收到 init（说明通道本身没问题）；
//   2) 发 20 条 {t:'in'} 后，/h264-status 的 input.ws 增加 20（HTTP 那栏不动）；
//   3) 再发一条 HTTP /input，input.http 增加，说明两条通道并存、互不影响。
// 不依赖第三方库：用 Node 内置 http + 手写 WebSocket 握手（只发不收二进制）。
const http = require('node:http');
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'ws://127.0.0.1:8671';
const key = process.argv[3] || '6778f7b09a44a5d38e99d0393a7b130c';
const u = new URL(base);
const host = u.hostname;
const port = Number(u.port || 80);

function status() {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: '/h264-status?k=' + encodeURIComponent(key), method: 'GET' }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.end();
  });
}

function wsSend(sock, text) {
  const data = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let head;
  if (data.length < 126) {
    head = Buffer.from([0x81, 0x80 | data.length]);
  } else {
    head = Buffer.from([0x81, 0x80 | 126, (data.length >> 8) & 0xff, data.length & 0xff]);
  }
  const masked = Buffer.alloc(data.length);
  for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
  sock.write(Buffer.concat([head, mask, masked]));
}

(async () => {
  const before = await status();
  console.log('[基线] input=' + JSON.stringify(before.input || null));

  const sock = net.connect(port, host);
  const keyB64 = crypto.randomBytes(16).toString('base64');
  let gotInit = false;
  let rx = Buffer.alloc(0);
  sock.on('connect', () => {
    sock.write('GET /ws-h264?k=' + encodeURIComponent(key) + '&s=wstest HTTP/1.1\r\n'
      + 'Host: ' + host + ':' + port + '\r\n'
      + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
      + 'Sec-WebSocket-Key: ' + keyB64 + '\r\nSec-WebSocket-Version: 13\r\n\r\n');
  });
  sock.on('data', (b) => {
    rx = Buffer.concat([rx, b]);
    if (!gotInit && rx.indexOf('h264-init') >= 0) { gotInit = true; console.log('[WS] 收到 init ✓'); }
  });
  sock.on('error', (e) => console.log('[WS] error ' + e.message));

  await new Promise((r) => setTimeout(r, 1200));
  if (!gotInit) { console.log('FAIL: 没收到 init'); process.exit(2); }

  const N = 20;
  for (let i = 0; i < N; i++) {
    wsSend(sock, JSON.stringify({ t: 'in', ev: [{ t: 'move', x: 100 + i, y: 200 + i }] }));
  }
  await new Promise((r) => setTimeout(r, 800));
  const mid = await status();
  console.log('[发 20 条 WS 输入后] input=' + JSON.stringify(mid.input || null));
  const wsGain = (mid.input && mid.input.ws ? mid.input.ws : 0) - (before.input && before.input.ws ? before.input.ws : 0);
  console.log('  WS 通道增加 = ' + wsGain + '（期望 ' + N + '）');

  // 再走一次 HTTP 通道，确认两条并存
  await new Promise((resolve) => {
    const body = JSON.stringify({ events: [{ t: 'move', x: 1, y: 2 }] });
    const req = http.request({ host, port, path: '/input?k=' + encodeURIComponent(key), method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
      res.resume(); res.on('end', resolve);
    });
    req.on('error', resolve);
    req.write(body); req.end();
  });
  await new Promise((r) => setTimeout(r, 400));
  const after = await status();
  console.log('[再发 1 条 HTTP 输入后] input=' + JSON.stringify(after.input || null));

  try { sock.destroy(); } catch (e) { }
  const ok = wsGain === N && after.input && after.input.http === (mid.input.http + 1);
  console.log(ok ? 'PASS（WS 输入通道生效，HTTP 兜底并存）' : 'FAIL（计数不符）');
  process.exit(ok ? 0 : 1);
})();
