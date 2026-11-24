// 轻屏 · 网页应用门户（Web Apps）
//
// 用户自由添加本机 Web 服务（**只允许 127.0.0.1**），手机/平板从页面里一键打开：
//   https://<机器>.<tailnet>.ts.net/app/<id>/…   →   反代到 http://127.0.0.1:<port>/…
//
// 为什么这么设计：
//   · 复用现有的 443 → 8660 serve 映射，不给客户再加端口/再加 serve 条目；
//   · 目标主机写死 127.0.0.1（端口可配），从根上杜绝"被当成 SSRF 跳板"；
//   · 访问面 = tailnet（serve 已限定 tailnet only），不需要在应用里再验一次 key，
//     否则子应用的静态资源（没有 k 参数）全都 404；
//   · 发布版**默认空列表**，不预置任何东西（DSH 也由用户自己添加）。
//
// 数据文件：<安装目录>\webapps.json
//   { "version": 1, "apps": [ { "id": "port-8642", "name": "DSH 控制台", "port": 8642, "enabled": true, "addedAt": 1690000000000 } ] }

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';

const FILE_NAME = 'webapps.json';
const PREFIX = '/app/';
const MAX_APPS = 12;

let FILE = '';
let APPS = [];      // 内部结构：{ id, name, port, enabled, addedAt }

function validPort(p) {
  const n = Number(p);
  return Number.isFinite(n) && n >= 1024 && n <= 65535 && Math.round(n) === n;
}
function validId(s) {
  return /^[a-z0-9][a-z0-9-]{0,23}$/.test(String(s || ''));
}
function cleanName(s) {
  return String(s || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 40);
}
function pub(a) {
  return { id: a.id, name: a.name, port: Number(a.port), enabled: a.enabled !== false, addedAt: Number(a.addedAt) || 0 };
}

export function initWebApps(here) {
  try {
    FILE = join(here, FILE_NAME);
    const raw = existsSync(FILE) ? readFileSync(FILE, 'utf8').replace(/^\uFEFF/, '') : '';
    const j = raw ? JSON.parse(raw) : null;
    const list = (j && Array.isArray(j.apps)) ? j.apps : [];
    APPS = list
      .filter((a) => a && validId(a.id) && validPort(a.port) && cleanName(a.name))
      .slice(0, MAX_APPS)
      .map((a) => ({ id: String(a.id), name: cleanName(a.name), port: Number(a.port), enabled: a.enabled !== false, addedAt: Number(a.addedAt) || 0 }));
  } catch { APPS = []; }
}

function save() {
  try { writeFileSync(FILE, JSON.stringify({ version: 1, apps: APPS.map(pub) }, null, 2), 'utf8'); } catch { }
}

export function listWebApps() { return APPS.map(pub); }

export function webAppCount() { return APPS.length; }

export function addWebApp(name, port) {
  const nm = cleanName(name);
  if (!nm) return { ok: false, error: '名称不能为空' };
  if (!validPort(port)) return { ok: false, error: '端口要在 1024~65535 之间' };
  if (APPS.length >= MAX_APPS) return { ok: false, error: '最多 ' + MAX_APPS + ' 个网页应用' };
  const exists = APPS.find((a) => Number(a.port) === Number(port));
  if (exists) return { ok: false, error: '这个端口已经添加过了（' + exists.name + '）' };
  let id = 'port-' + Number(port);
  let n = 2;
  while (APPS.some((a) => a.id === id)) { id = 'port-' + Number(port) + '-' + (n++); }
  const app = { id, name: nm, port: Number(port), enabled: true, addedAt: Date.now() };
  APPS.push(app);
  save();
  return { ok: true, app: pub(app) };
}

export function removeWebApp(id) {
  const i = APPS.findIndex((a) => a.id === String(id || ''));
  if (i < 0) return { ok: false, error: '没有这个应用' };
  const [gone] = APPS.splice(i, 1);
  save();
  return { ok: true, removed: pub(gone) };
}

export function setWebAppEnabled(id, on) {
  const a = APPS.find((x) => x.id === String(id || ''));
  if (!a) return { ok: false, error: '没有这个应用' };
  a.enabled = !!on;
  save();
  return { ok: true, app: pub(a) };
}

export function findWebApp(id) {
  return APPS.find((a) => a.id === String(id || '')) || null;
}

// 端口探活：只做一次 TCP connect，不请求内容（有些应用 GET / 会 302/401，TCP 通就算可用）
export function probeWebApp(port, timeoutMs) {
  return new Promise((resolve) => {
    if (!validPort(port)) return resolve(false);
    const t = Math.max(300, Math.min(4000, Number(timeoutMs) || 1500));
    const sock = net.connect({ host: '127.0.0.1', port: Number(port) });
    let done = false;
    const fin = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch { } resolve(ok); };
    sock.setTimeout(t);
    sock.once('connect', () => fin(true));
    sock.once('timeout', () => fin(false));
    sock.once('error', () => fin(false));
  });
}

// ---------- 反向代理 -------------------------------------------------------
function upstreamPath(reqUrl, app) {
  const u = String(reqUrl || '/');
  const q = u.indexOf('?');
  const p = q >= 0 ? u.slice(0, q) : u;
  const qs = q >= 0 ? u.slice(q) : '';
  const pref = PREFIX + app.id;
  let rest = p.indexOf(pref) === 0 ? p.slice(pref.length) : p.slice(PREFIX.length);
  if (!rest) rest = '/';
  if (rest[0] !== '/') rest = '/' + rest;
  return rest + qs;
}

function upstreamHeaders(req, app) {
  const h = {};
  for (const k of Object.keys(req.headers || {})) {
    const lk = k.toLowerCase();
    if (lk === 'host' || lk === 'connection' || lk === 'keep-alive' || lk === 'proxy-connection' ||
      lk === 'transfer-encoding' || lk === 'upgrade') continue;
    h[lk] = req.headers[k];
  }
  h.host = '127.0.0.1:' + app.port;
  h['x-forwarded-prefix'] = PREFIX + app.id;
  h['x-forwarded-host'] = String((req.headers && req.headers.host) || '');
  try { h['x-forwarded-for'] = String((req.socket && req.socket.remoteAddress) || ''); } catch { }
  return h;
}

export function proxyHttp(req, res, app) {
  let done = false;
  const fail = (code, msg) => {
    if (done) return;
    done = true;
    try {
      if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end(msg);
    } catch { }
  };
  const up = http.request({
    host: '127.0.0.1', port: app.port, method: req.method,
    path: upstreamPath(req.url, app), headers: upstreamHeaders(req, app),
  });
  up.setTimeout(20000, () => { try { up.destroy(); } catch { } fail(504, '上游超时（应用没响应）'); });
  up.on('response', (r) => {
    if (done) { try { r.resume(); } catch { } return; }
    done = true;
    const h = {};
    for (const k of Object.keys(r.headers || {})) {
      const lk = k.toLowerCase();
      if (lk === 'connection' || lk === 'transfer-encoding' || lk === 'keep-alive') continue;
      h[k] = r.headers[k];
    }
    try { res.writeHead(r.statusCode || 502, h); } catch { try { res.destroy(); } catch { } return; }
    r.pipe(res);
    r.on('error', () => { try { res.destroy(); } catch { } });
  });
  up.on('error', (e) => fail(502, '上游不可达（127.0.0.1:' + app.port + '）：' + ((e && e.code) || 'error')));
  req.on('error', () => { try { up.destroy(); } catch { } });
  req.pipe(up);
  try { res.on('close', () => { try { if (!up.destroyed) up.destroy(); } catch { } }); } catch { }
}

// WebSocket 升级透传（很多 Web 应用/控制台靠 WS 推送）
export function proxyUpgrade(req, socket, head, app) {
  const headers = upstreamHeaders(req, app);
  headers.connection = 'Upgrade';
  headers.upgrade = String((req.headers && req.headers.upgrade) || 'websocket');
  const up = http.request({
    host: '127.0.0.1', port: app.port, method: req.method || 'GET',
    path: upstreamPath(req.url, app), headers,
  });
  up.setTimeout(20000, () => { try { up.destroy(); } catch { } try { socket.destroy(); } catch { } });
  up.on('upgrade', (upRes, upSocket, upHead) => {
    try {
      let raw = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) raw += upRes.rawHeaders[i] + ': ' + upRes.rawHeaders[i + 1] + '\r\n';
      raw += '\r\n';
      socket.write(raw);
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      const kill = () => { try { upSocket.destroy(); } catch { } try { socket.destroy(); } catch { } };
      upSocket.on('error', kill); socket.on('error', kill);
      upSocket.on('close', () => { try { socket.destroy(); } catch { } });
      socket.on('close', () => { try { upSocket.destroy(); } catch { } });
    } catch { try { socket.destroy(); } catch { } }
  });
  up.on('response', (r) => { try { r.resume(); } catch { } try { socket.destroy(); } catch { } });
  up.on('error', () => { try { socket.destroy(); } catch { } });
  up.end();
}

// 从 /app/<id>/... 取出 id（取不到返回 ''）
export function appIdFromUrl(reqUrl) {
  try {
    const u = String(reqUrl || '');
    if (u.indexOf(PREFIX) !== 0) return '';
    const rest = u.slice(PREFIX.length);
    const slash = rest.indexOf('/');
    const q = rest.indexOf('?');
    let id = rest;
    if (slash >= 0) id = rest.slice(0, slash);
    if (q >= 0 && (slash < 0 || q < slash)) id = rest.slice(0, q);
    return validId(id) ? id : '';
  } catch { return ''; }
}
