// 轻屏 · 免费直连自检向导（本地小服务，不碰生产）
// 用法：node free-path.mjs   → 打开 http://127.0.0.1:8799
// 作用：把 /h264-status、/ts-netcheck、/lan-check 三个只读接口拼成"结论 + 一个动作 + 可复制话术"。
// 为什么要有它：现有「网络体检」给的是诊断（一行行术语），普通用户看不懂也不知道下一步做什么。
// 这里只做三件事：① 说人话 ② 只给一个动作 ③ 给能直接发给宽带师傅的原话。
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.argv[2] || 8799);
const BASE = 'http://127.0.0.1:8660';

// 密钥只在本机读一次，不写日志、不出现在页面里（页面永远拿不到它）
let KEY = '';
try {
  KEY = readFileSync(join(process.env.LOCALAPPDATA || homedir(), 'PhoneAccess', 'screen.key'), 'utf8').trim();
} catch { }
if (!KEY) console.warn('⚠ 读不到 screen.key（被控端可能没装），部分接口会 401');

const ROUTES = {
  '/api/status': '/h264-status',
  '/api/netcheck': '/ts-netcheck',
  '/api/lan': '/lan-check'
};

async function proxy(pathname, res) {
  const target = ROUTES[pathname];
  if (!target) { res.writeHead(404); return res.end('{}'); }
  // 三个接口都在统一鉴权后面（实测 /lan-check 不带 k 会 401），所以一律带 k
  const url = BASE + target + '?k=' + encodeURIComponent(KEY) + '&_=' + Date.now();
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    res.writeHead(r.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(text);
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: '被控端没应答（' + String(e && e.message || e) + '）' }));
  }
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/api/')) return void proxy(u.pathname, res);
  if (u.pathname === '/' || u.pathname === '/index.html') {
    let html = '';
    try { html = readFileSync(join(HERE, 'free-path.html'), 'utf8'); } catch (e) {
      res.writeHead(500); return res.end('找不到 free-path.html：' + e.message);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(html);
  }
  res.writeHead(404); res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('免费直连自检向导：http://127.0.0.1:' + PORT + '/');
  console.log('（只在本机回环监听，数据不出这台电脑）');
});
