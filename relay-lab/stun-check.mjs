// 轻屏 · 自建 TURN 验证台 · UDP 通路探针（零依赖）
// 用法：node stun-check.mjs <主机> [端口=3478] [次数=3]
// 作用：从 Windows 侧真的发一个 STUN Binding 请求，证明 **UDP 到得去、回得来**。
// 为什么不能只看 TCP：TURN 的媒体面全在 UDP 和中继端口段上，TCP 3478 通了但 UDP 被拦，
// 表现就是"信令全部正常、画面永远不来"——正是这台验证机最想提前发现的事。
import dgram from 'node:dgram';
import net from 'node:net';

const host = process.argv[2];
const port = Number(process.argv[3] || 3478);
const tries = Number(process.argv[4] || 3);
if (!host) {
  console.error('用法：node stun-check.mjs <主机> [端口=3478] [次数=3]');
  process.exit(2);
}

const MAGIC = 0x2112a442;
const COOKIE = Buffer.from([0x21, 0x12, 0xa4, 0x42]);

function buildRequest() {
  const buf = Buffer.alloc(20);
  buf.writeUInt16BE(0x0001, 0);   // Binding Request
  buf.writeUInt16BE(0, 2);        // length
  buf.writeUInt32BE(MAGIC, 4);    // magic cookie
  for (let i = 8; i < 20; i++) buf[i] = Math.floor(Math.random() * 256); // transaction id
  return buf;
}

// 解析 XOR-MAPPED-ADDRESS(0x0020) / MAPPED-ADDRESS(0x0001)
function parseMapped(msg) {
  if (msg.length < 20) return null;
  const type = msg.readUInt16BE(0);
  if (type === 0x0111) return { error: 'STUN 错误响应（' + msg.readUInt16BE(6) + '）' };
  if (type !== 0x0101) return null;              // 不是 Binding Success
  let off = 20;
  const end = Math.min(msg.length, 20 + msg.readUInt16BE(2));
  while (off + 4 <= end) {
    const at = msg.readUInt16BE(off);
    const len = msg.readUInt16BE(off + 2);
    const body = off + 4;
    if (body + len > end) break;
    if (at === 0x0020 || at === 0x0001) {
      const xor = at === 0x0020;
      const family = msg[body + 1];
      const rawPort = msg.readUInt16BE(body + 2);
      const p = xor ? (rawPort ^ (MAGIC >>> 16)) : rawPort;
      if (family === 0x01) {
        const b = Buffer.from(msg.subarray(body + 4, body + 8));
        if (xor) for (let i = 0; i < 4; i++) b[i] ^= COOKIE[i];
        return { ip: Array.from(b).join('.'), port: p, family: 'IPv4' };
      }
      if (family === 0x02) {
        const b = Buffer.from(msg.subarray(body + 4, body + 20));
        if (xor) {
          for (let i = 0; i < 4; i++) b[i] ^= COOKIE[i];
          for (let i = 0; i < 12; i++) b[4 + i] ^= msg[8 + i];
        }
        const seg = [];
        for (let i = 0; i < 16; i += 2) seg.push(b.readUInt16BE(i).toString(16));
        return { ip: seg.join(':'), port: p, family: 'IPv6' };
      }
    }
    off = body + len + ((4 - (len % 4)) % 4);   // 4 字节对齐
  }
  return null;
}

function oneShot() {
  return new Promise((resolve) => {
    const sock = dgram.createSocket(net.isIPv6(host) ? 'udp6' : 'udp4');
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      try { sock.close(); } catch { }
      resolve(r);
    };
    const timer = setTimeout(() => finish({ ok: false, error: '超时（3 秒没回包：UDP 被拦 / 端口没开 / 地址不对）' }), 3000);
    sock.on('error', (e) => { clearTimeout(timer); finish({ ok: false, error: String(e && e.message || e) }); });
    sock.on('message', (msg) => {
      const m = parseMapped(msg);
      clearTimeout(timer);
      if (!m) return finish({ ok: false, error: '收到回包但看不懂（不是 STUN Binding 响应）' });
      if (m.error) return finish({ ok: false, error: m.error });
      finish({ ok: true, mapped: m });
    });
    sock.send(buildRequest(), port, host, (e) => { if (e) { clearTimeout(timer); finish({ ok: false, error: String(e.message || e) }); } });
  });
}

// 2026-11-25【防假通】：本机侧车 rtc-h264.exe 自带 TURN，也在 UDP 3478 上监听。
// 所以对 127.0.0.1/localhost 探针一定会拿到回包，那个 PASS 不代表"公网机器通了"。
// 目标是自己时一律判"自测、不作数"（exit 3），让 verify.ps1 不能把它算成通过。
const IS_SELF = /^(127\.|localhost$|::1$|0\.0\.0\.0$)/i.test(host);

let last = null;
for (let i = 1; i <= tries; i++) {
  const r = await oneShot();
  last = r;
  if (r.ok) {
    console.log(`  [UDP] 第 ${i} 次 ✅ 通  出口映射 ${r.mapped.ip}:${r.mapped.port} (${r.mapped.family})`);
    if (IS_SELF) {
      console.log('        ⚠ 目标是本机回环：侧车自带 TURN 也在 UDP 3478 上，这次回包可能来自它。');
      console.log('          结论：自测、不作数 —— 请填试用机的公网 IP 再验。');
      process.exit(3);
    }
    console.log('        → UDP 到得去回得来；中继端口段（49160-49200）仍要单独确认，见 README');
    process.exit(0);
  }
  console.log(`  [UDP] 第 ${i} 次 ❌ ${r.error}`);
}
console.error('  [UDP] 三个包全丢：检查 1) 云控制台安全组 2) ufw 3) coturn 是否在跑');
process.exit(1);
