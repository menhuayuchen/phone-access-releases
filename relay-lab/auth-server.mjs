// 轻屏 · 自建 TURN 验证台 · 临时凭据签发（零依赖，只用 http/crypto）
// 用法：TURN_SECRET=<密钥> [TURN_HOST=<公网IP>] node auth-server.mjs [端口]
//   GET /turn?ttl=3600&uid=<客户端标识>
//     → { username, credential, ttl, urls: ["turn:1.2.3.4:3478?transport=udp", ...] }
// 为什么不用固定账号：固定账号 = 公共中继，几小时内就会被扫去跑别人的流量，
// 那正是云厂商"流量穿透"风控真正会盯上的东西。这里和侧车"每次启动随机凭据"是同一思路。
import http from 'node:http';
import crypto from 'node:crypto';

const SECRET = String(process.env.TURN_SECRET || '').trim();
const HOST = String(process.env.TURN_HOST || '').trim();
const PORT = Number(process.argv[2] || process.env.PORT || 8790);
const REALM = 'lightscreen';

if (!SECRET) {
  console.error('缺 TURN_SECRET 环境变量（install.sh 会打印）。示例：');
  console.error('  TURN_SECRET=abc123 TURN_HOST=1.2.3.4 node auth-server.mjs 8790');
  process.exit(2);
}
if (SECRET.length < 16) console.warn('⚠ TURN_SECRET 太短（<16 字符），建议 32 字节随机值');

// coturn REST 凭据：username = <过期时间戳>[:<用户标识>]，credential = base64(HMAC-SHA1(secret, username))
// 注意是 HMAC-SHA1 的**原始字节**再 base64，不是 hex 再 base64（两种写法都能生成"看起来对"的串，但只有这种能通过）。
function issue(ttlSec, uid) {
  const exp = Math.floor(Date.now() / 1000) + Math.max(60, Math.min(ttlSec, 86400));
  const username = uid ? `${exp}:${uid}` : `${exp}`;
  const credential = crypto.createHmac('sha1', SECRET).update(username).digest('base64');
  return { username, credential, expiresAt: exp * 1000 };
}

function urlsFor(host) {
  const h = host || HOST || '127.0.0.1';
  return [
    `turn:${h}:3478?transport=udp`,
    `turn:${h}:3478?transport=tcp`
  ];
}

const server = http.createServer((req, res) => {
  const send = (code, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    });
    res.end(body);
  };

  let url;
  try { url = new URL(req.url, 'http://localhost'); } catch { return send(400, { ok: false, error: 'bad url' }); }

  // 健康检查：不泄露密钥，只回答"活没活、realm 是什么"
  if (url.pathname === '/') return send(200, { ok: true, realm: REALM, hasSecret: !!SECRET, urls: urlsFor() });

  if (url.pathname === '/turn') {
    const ttl = Number(url.searchParams.get('ttl') || 3600) || 3600;
    const uid = String(url.searchParams.get('uid') || '').slice(0, 40);
    const c = issue(ttl, uid);
    return send(200, {
      ok: true,
      username: c.username,
      credential: c.credential,
      ttl: Math.floor((c.expiresAt - Date.now()) / 1000),
      realm: REALM,
      urls: urlsFor()
    });
  }

  return send(404, { ok: false, error: 'not found' });
});

server.listen(PORT, () => {
  console.log(`[turn-auth] 监听 :${PORT}  realm=${REALM}  urls=${urlsFor().join(',')}`);
  console.log('[turn-auth] 自检：curl http://127.0.0.1:' + PORT + '/turn');
});
