// 双路 WS 客户端测试：两条连接（stream=1 / stream=2），各自统计 init 分辨率与帧数。
// 用法：node release-tools/dual-ws-test.cjs <baseUrl> <key> [秒数]
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'http://127.0.0.1:8671';
const key = process.argv[3];
const secs = Number(process.argv[4] || 6);
const u = new URL(base);
const host = u.hostname, port = Number(u.port || 80);

function mkClient(stream) {
  const st = { stream, init: null, frames: 0, keys: 0, bytes: 0, err: '' };
  const sock = net.connect(port, host);
  let rx = Buffer.alloc(0), upgraded = false, inited = false;
  sock.on('connect', () => {
    sock.write('GET /ws-h264?k=' + encodeURIComponent(key) + '&stream=' + stream + ' HTTP/1.1\r\nHost: ' + host + ':' + port +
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
    // 解析 WS 帧（服务端不掩码）
    for (;;) {
      if (rx.length < 2) return;
      const op = rx[0] & 0x0f;
      let len = rx[1] & 0x7f, off = 2;
      if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); off = 10; }
      if (rx.length < off + len) return;
      const payload = rx.subarray(off, off + len);
      rx = rx.subarray(off + len);
      if (op === 8) { st.err = 'closed'; return; }
      if (op === 1) {
        try {
          const j = JSON.parse(payload.toString('utf8'));
          if (j.type === 'h264-init') { st.init = { w: j.width, h: j.height, codec: j.codec, hvcC: j.description ? j.description.length : 0 }; inited = true; }
        } catch { }
      } else if (op === 2 && inited) {
        st.frames++;
        st.bytes += payload.length;
        if (payload.length > 5 && payload[4] === 1) st.keys++;
      }
    }
  });
  sock.on('error', (e) => { st.err = e.message; });
  st.close = () => { try { sock.destroy(); } catch { } };
  return st;
}

const a = mkClient(1);
const b = mkClient(2);
setTimeout(() => {
  const show = (s) => 'stream=' + s.stream + ' init=' + (s.init ? (s.init.w + 'x' + s.init.h + ' ' + s.init.codec + ' hvcC=' + s.init.hvcC + 'B') : '（没收到）') +
    ' 帧=' + s.frames + ' 关键帧=' + s.keys + ' 字节=' + s.bytes + (s.err ? (' err=' + s.err) : '');
  console.log(show(a));
  console.log(show(b));
  const okBoth = a.init && b.init;
  const distinct = a.init && b.init && (a.init.w !== b.init.w || a.init.h !== b.init.h);
  console.log(okBoth ? (distinct ? 'PASS：两路 init 分辨率不同，各自收到帧' : '⚠ 两路 init 分辨率相同（可能是同一路）') : 'FAIL：有一路没收到 init');
  a.close(); b.close();
  process.exit(0);
}, secs * 1000);
