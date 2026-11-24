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
//   · 发布版**默认空列表**，不预置任何东西（任何应用都由用户自己添加）。
//
// 数据文件：<安装目录>\webapps.json
//   { "version": 1, "apps": [ { "id": "port-8080", "name": "示例应用", "port": 8080, "enabled": true, "addedAt": 1690000000000 } ] }

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { execFile } from 'node:child_process';

const FILE_NAME = 'webapps.json';
const PREFIX = '/app/';
const MAX_APPS = 12;
// 2026-11-24【逻辑检查发现】：用户如果把自己的端口填成轻屏自己的端口，就形成"自己代理自己"的死循环。
// 这些端口一律拒绝（8660 主服务 / 8650 自用控制台 / 8443 serve 备用 / 443 / 80）。
const RESERVED_PORTS = new Set([80, 443, 8443, 8650, 8660]);
// 每个应用最多同时 6 条代理连接：一个卡死的上游不许把主服务拖垮
const MAX_CONC = 6;
const ACTIVE = new Map();       // id -> 当前并发
const STATUS = new Map();       // id -> { online, at }
let statusTimer = null;

let FILE = '';
let APPS = [];      // 内部结构：{ id, name, port, enabled, addedAt }

function validPort(p) {
  const n = Number(p);
  // 2026-11-24【端口矛盾·修正】：不能把动态端口段一刀切掉 —— 有些工具就用随机高端口（实测 51803）。
  // 规则改成"允许到 65535"，但对 ≥49152 的端口在接口层给出提示（应用重启后端口可能变）。
  return Number.isFinite(n) && n >= 1024 && n <= 65535 && Math.round(n) === n;
}
function validId(s) {
  return /^[a-z0-9][a-z0-9-]{0,23}$/.test(String(s || ''));
}
function cleanName(s) {
  return String(s || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 40);
}
function pub(a) {
  return { id: a.id, name: a.name, port: Number(a.port), enabled: a.enabled !== false, addedAt: Number(a.addedAt) || 0, qs: String(a.qs || ''), direct: !!a.direct, url: String(a.url || '') };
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
      .map((a) => ({ id: String(a.id), name: cleanName(a.name), port: Number(a.port), enabled: a.enabled !== false, addedAt: Number(a.addedAt) || 0, qs: String(a.qs || '').slice(0, 400), direct: !!a.direct, url: String(a.url || '').slice(0, 500) }));
  } catch { APPS = []; }
}

function save() {
  try { writeFileSync(FILE, JSON.stringify({ version: 1, apps: APPS.map(pub) }, null, 2), 'utf8'); } catch { }
}

export function listWebApps() { return APPS.map((a) => ({ ...pub(a), online: onlineOf(a.id) })); }

export function onlineOf(id) {
  const s = STATUS.get(String(id || ''));
  return s ? { online: s.online, at: s.at } : { online: null, at: 0 };
}

// 轻量可达性巡检：**只读 TCP，不启停别人的程序**（项目铁律：别人的软件只能读，不能启停）
export function startStatusLoop() {
  if (statusTimer) return;
  const tick = async () => {
    try {
      for (const a of APPS) {
        const ok = await probeWebApp(a.port, 800);
        STATUS.set(a.id, { online: !!ok, at: Date.now() });
      }
    } catch { }
  };
  try { setTimeout(tick, 1500).unref?.(); } catch { }
  try { statusTimer = setInterval(tick, 30000); statusTimer.unref?.(); } catch { statusTimer = null; }
}

export function webAppCount() { return APPS.length; }

export function addWebApp(name, port) {
  const nm = cleanName(name);
  if (!nm) return { ok: false, error: '名称不能为空' };
  // 2026-11-24【更好操作】：允许直接粘贴 "http://127.0.0.1:8080/xxx" 或 "127.0.0.1:8080"
  let p = port;
  let qs = '';
  if (typeof p === 'string' && /:\/\//.test(p)) {
    // 2026-11-24【App 上最省事】：直接粘贴完整地址（含 ?token=…），端口和入口参数一起收下。
    // 之后从「应用」点打开时自动带上，用户不用再拼 token。
    try {
      const u = new URL(String(port).trim());
      p = u.port || (u.protocol === 'https:' ? '443' : '80');
      qs = String(u.search || '').replace(/^\?/, '').slice(0, 400);
    } catch { p = ''; }
  } else if (typeof p === 'string' && p.indexOf(':') > 0) {
    p = p.slice(p.lastIndexOf(':') + 1);
  }
  p = Number(String(p).replace(/[^0-9]/g, ''));
  qs = String(qs || '').replace(/[\r\n]/g, '');
  if (!validPort(p)) return { ok: false, error: '端口要在 1024~65535 之间' };
  if (RESERVED_PORTS.has(p)) return { ok: false, error: '端口 ' + p + ' 是轻屏自己在用的，换一个' };
  if (APPS.length >= MAX_APPS) return { ok: false, error: '最多 ' + MAX_APPS + ' 个网页应用' };
  const exists = APPS.find((a) => Number(a.port) === p);
  if (exists) return { ok: false, error: '这个端口已经添加过了（' + exists.name + '）' };
  let id = 'port-' + p;
  let n = 2;
  while (APPS.some((a) => a.id === id)) { id = 'port-' + p + '-' + (n++); }
  const app = { id, name: nm, port: p, enabled: true, addedAt: Date.now(), qs: qs };
  APPS.push(app);
  save();
  STATUS.delete(id);
  const _note = (p >= 49152) ? '这个端口在系统动态端口段（49152+），应用重启后可能变化；变了删掉重加即可' : '';
  return { ok: true, app: pub(app), note: _note };
}

// 2026-11-24：自用控制台这类需要"进程重启后 token 变了自动改条目"，给一个原子 upsert。
// 只允许改我们自己的条目：id 必须以 'self-' 开头，避免被远程随意覆盖用户添加的应用。
export function upsertWebApp(id, name, port, qs, direct, extUrl) {
  const sid = String(id || '');
  if (!/^self-/.test(sid)) return { ok: false, error: '只允许自用条目的 upsert' };
  if (!validPort(port)) return { ok: false, error: '端口不合法' };
  const nm = cleanName(name) || sid;
  const q = String(qs || '').replace(/[\r\n]/g, '').slice(0, 400);
  const dir = !!direct;
  const eu = String(extUrl || '').replace(/[\r\n]/g, '').slice(0, 500);
  const i = APPS.findIndex((a) => a.id === sid);
  if (i >= 0) {
    APPS[i] = { ...APPS[i], name: nm, port: Number(port), qs: q, enabled: true, direct: dir, url: eu };
    save();
    return { ok: true, app: pub(APPS[i]), updated: true };
  }
  if (APPS.length >= MAX_APPS) return { ok: false, error: '最多 ' + MAX_APPS + ' 个网页应用' };
  const app = { id: sid, name: nm, port: Number(port), enabled: true, addedAt: Date.now(), qs: q, direct: dir, url: eu };
  APPS.push(app);
  save();
  STATUS.delete(sid);
  return { ok: true, app: pub(app), updated: false };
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
// 2026-11-24【隔离】Cookie 统一改写到 /app/<id>/ 下：两个应用都是同一个域名，
// 不隔离的话 A 的登录态会被 B 收到（"各个应用之间要分开"的核心）。
function rewriteSetCookie(v, id) {
  const one = (raw) => {
    let s = String(raw || '');
    s = s.replace(/;\s*domain=[^;]*/ig, '');
    if (/;\s*path=/i.test(s)) s = s.replace(/;\s*path=[^;]*/ig, '; Path=/app/' + id + '/');
    else s += '; Path=/app/' + id + '/';
    return s;
  };
  return Array.isArray(v) ? v.map(one) : one(v);
}
// 2026-11-24【隔离】应用把用户重定向到 /login 时不能跳回根目录，否则整个页面白屏/串到别的应用
function rewriteLocation(v, app) {
  const pref = '/app/' + app.id;
  const s = String(v || '');
  try {
    const u = new URL(s);
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return pref + (u.pathname || '/') + (u.search || '');
    return s;
  } catch { }
  if (s[0] === '/' && s.indexOf(pref + '/') !== 0 && s !== pref) return pref + s;
  return s;
}
// 路径穿越：/app/x/../../secret → 拒绝（返回 null），不做"猜一个安全路径"这种模糊处理
function safeRestPath(rest) {
  const segs = String(rest || '/').split('/');
  const out = [];
  for (const raw of segs) {
    if (!raw || raw === '.') continue;
    // 编码过的 .. 也要拦（%2e%2e / %2E%2E）：只看原文会被绕过
    let dec = raw;
    try { dec = decodeURIComponent(raw); } catch { return null; }
    if (dec === '..') { if (out.length) out.pop(); else return null; continue; }
    if (dec === '.') continue;
    out.push(raw);
  }
  return '/' + out.join('/');
}
function upstreamPath(reqUrl, app, hasAuthCookie) {
  const u = String(reqUrl || '/');
  const q = u.indexOf('?');
  const p = q >= 0 ? u.slice(0, q) : u;
  const qs = q >= 0 ? u.slice(q) : '';
  const pref = PREFIX + app.id;
  let rest = p.indexOf(pref) === 0 ? p.slice(pref.length) : p.slice(PREFIX.length);
  const safe = safeRestPath(rest || '/');
  if (safe === null) return null;
  // 2026-11-24：应用记录了入口参数（如一次性 token）且这次是入口请求 → 自动补上
  let extra = '';
  // 已有登录 cookie 时不再补 token（否则带 token 的入口会一直 303 回自己，死循环）
  if (app && app.qs && !qs && !hasAuthCookie && (safe === '/' || safe === '/index.html')) extra = '?' + app.qs;
  return (safe === '/' ? '/' : safe) + (qs || extra);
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
  // 2026-11-24【真机教训：Origin/Referer 信任栅栏】很多本机 Web 服务会检查 Origin/Referer
  // 是否等于自己的 authority，不匹配就 403（网页版控制台的 /assets/*.css 403 就是这个）。
  // 这里把这两个头改写成上游自己的 authority —— 和 host 同一个值，别的头原样保留。
  try {
    const authority = 'http://127.0.0.1:' + app.port;
    for (const hk of ['origin', 'referer']) {
      const v = h[hk];
      if (typeof v !== 'string' || !v) continue;
      try {
        const u = new URL(v);
        h[hk] = hk === 'origin' ? authority : (authority + u.pathname + (u.search || ''));
      } catch { delete h[hk]; }
    }
  } catch { }
  h['x-forwarded-prefix'] = PREFIX + app.id;
  h['x-forwarded-host'] = String((req.headers && req.headers.host) || '');
  try { h['x-forwarded-for'] = String((req.socket && req.socket.remoteAddress) || ''); } catch { }
  return h;
}

export function proxyHttp(req, res, app) {
  const cur = ACTIVE.get(app.id) || 0;
  if (cur >= MAX_CONC) {
    try { res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end('这个应用同时请求太多（最多 ' + MAX_CONC + ' 条），稍等再试。'); } catch { }
    return;
  }
  ACTIVE.set(app.id, cur + 1);
  let released = false;
  const release = () => { if (released) return; released = true; ACTIVE.set(app.id, Math.max(0, (ACTIVE.get(app.id) || 1) - 1)); };
  try { res.on('close', release); res.on('finish', release); } catch { }

  let done = false;
  const fail = (code, msg) => {
    if (done) return; done = true;
    try { if (!res.headersSent) res.writeHead(code, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }); res.end(msg); } catch { }
  };
  const hasAuth = (() => { try { return /(^|;\s*)[A-Za-z0-9_-]*auth[A-Za-z0-9_-]*=/i.test(String(req.headers.cookie || '')); } catch { return false; } })();
  const tokenInUrl = (() => { try { const q = String(req.url || '').split('?')[1] || ''; return /(^|&)token=/.test(q); } catch { return false; } })();

  const send = (pathOverride, stripAuth) => {
    const p = pathOverride || upstreamPath(req.url, app, hasAuth);
    if (p === null) { fail(400, '非法路径'); return; }
    const headers = upstreamHeaders(req, app);
    if (stripAuth) {
      // 2026-11-24：带 token 重试时**不把旧 cookie 发给上游**，让上游重新发一份有效 cookie
      try {
        const ck = String(headers.cookie || '').split(';').map((s) => s.trim()).filter((s) => s && !/auth/i.test(s.split('=')[0] || ''));
        if (ck.length) headers.cookie = ck.join('; '); else delete headers.cookie;
      } catch { }
    }
    return headers && p ? { p, headers } : null;
  };

  const request = (p, headers, isRetry) => {
    const up = http.request({ host: '127.0.0.1', port: app.port, method: req.method, path: p, headers });
    up.setTimeout(20000, () => { try { up.destroy(); } catch { } if (!isRetry) fail(504, '上游超时（应用没响应）'); });
    up.on('response', (r) => {
      // 2026-11-24【配对页/登录态过期】：上游 401 且我们有 token →
      // 用"清掉旧 auth cookie + 补 token"重试一次。这就是手机端一直显示
      // "Connect to this Host" 的根治办法（不需要用户点重登/清缓存）。
      if (!isRetry && r.statusCode === 401 && app.qs) {
        try { r.resume(); } catch { }
        const tokenPath = (() => { try { const base = upstreamPath(req.url, app, true) || '/'; const q = String(app.qs).startsWith('token=') ? String(app.qs) : ('token=' + String(app.qs)); return base + (base.indexOf('?') >= 0 ? '&' : '?') + q; } catch { return null; } })();
        if (tokenPath) {
          const h2 = upstreamHeaders(req, app);
          try {
            const ck = String(h2.cookie || '').split(';').map((s) => s.trim()).filter((s) => s && !/auth/i.test(s.split('=')[0] || ''));
            if (ck.length) h2.cookie = ck.join('; '); else delete h2.cookie;
          } catch { }
          request(tokenPath, h2, true);
          return;
        }
      }
      if (done) { try { r.resume(); } catch { } return; }
      done = true;
      const h = {};
      for (const k of Object.keys(r.headers || {})) {
        const lk = k.toLowerCase();
        if (lk === 'connection' || lk === 'transfer-encoding' || lk === 'keep-alive') continue;
        if (lk === 'set-cookie') { h[k] = rewriteSetCookie(r.headers[k], app.id); continue; }
        if (lk === 'location') { h[k] = rewriteLocation(r.headers[k], app); continue; }
        if (lk === 'x-frame-options') continue;
        if (lk === 'content-security-policy') {
          let csp = String(r.headers[k] || '').replace(/frame-ancestors[^;]*;?/ig, '').trim();
          if (csp) h[k] = csp;
          continue;
        }
        h[k] = r.headers[k];
      }
      try { res.writeHead(r.statusCode || 502, h); } catch { try { res.destroy(); } catch { } return; }
      r.pipe(res);
      r.on('error', () => { try { res.destroy(); } catch { } });
    });
    up.on('error', (e) => { if (!isRetry) fail(502, '上游不可达（127.0.0.1:' + app.port + '）：' + ((e && e.code) || 'error')); });
    req.on('error', () => { try { up.destroy(); } catch { } });
    req.pipe(up);
    try { res.on('close', () => { try { if (!up.destroyed) up.destroy(); } catch { } }); } catch { }
  };

  const first = send(null, false);
  if (first) request(first.p, first.headers, false);
}
// WebSocket 升级透传（很多 Web 应用/控制台靠 WS 推送）
export function proxyUpgrade(req, socket, head, app) {
  const headers = upstreamHeaders(req, app);
  headers.connection = 'Upgrade';
  headers.upgrade = String((req.headers && req.headers.upgrade) || 'websocket');
  let _hasAuth2 = false;
  try { _hasAuth2 = /(^|;\\s*)[A-Za-z0-9_-]*auth[A-Za-z0-9_-]*=/i.test(String(req.headers.cookie || '')); } catch { }
  const upPath = upstreamPath(req.url, app, _hasAuth2);
  if (upPath === null) { try { socket.destroy(); } catch { } return; }
  const up = http.request({
    host: '127.0.0.1', port: app.port, method: req.method || 'GET',
    path: upPath, headers,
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

// ---------- 自动发现：小白不该被"端口"难住 -----------------------------------
// 思路：列出本机**正在监听**的端口 → 逐个用 HTTP 试一下 → 能拿到网页的，用 <title> 当名字。
// 只读探测，不启动/不修改任何东西；用户点「添加」才会真的写配置。
let SCAN_CACHE = { at: 0, found: [] };

function parseNetstat(out) {
  const ports = new Set();
  for (const line of String(out || '').split(/\r?\n/)) {
    const m = line.match(/^\s*TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING/i);
    if (!m) continue;
    const addr = m[1];
    const port = Number(m[2]);
    if (!(port >= 1024 && port <= 49151)) continue;
    if (RESERVED_PORTS.has(port)) continue;
    if (addr === '127.0.0.1' || addr === '0.0.0.0' || addr === '[::]' || addr === '[::1]' || addr === '::') ports.add(port);
  }
  return [...ports];
}

function httpTitle(port, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (done) return; done = true; resolve(v); };
    const req = http.get({ host: '127.0.0.1', port, path: '/', timeout: timeoutMs, headers: { 'user-agent': 'LightScreen-Scan' } }, (r) => {
      const chunks = [];
      let size = 0;
      r.on('data', (c) => {
        size += c.length;
        if (size <= 8192) chunks.push(c);
        if (size > 8192) { try { r.destroy(); } catch { } fin({ ok: true, title: '' }); }
      });
      r.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        const t = (body.match(/<title[^>]*>([\s\S]{0,120}?)<\/title>/i) || [])[1] || '';
        // 2026-11-24【真机问题：候选里混进了不是网页的服务】只认真正的网页：
        // 2xx/3xx + content-type 是 html/json/text；404/二进制服务不再进"检测到的"列表。
        const ct = String(r.headers['content-type'] || '').toLowerCase();
        const okStatus = [200, 203, 204, 301, 302, 303, 307, 308].includes(r.statusCode);
        // 必须是"网页"：HTML（含 <html>/<title>/<body>）或 JSON 接口；纯文本/二进制一律不算
        const looksHtml = /<html|<title|<body|<!doctype/i.test(body);
        // 2026-11-24【真机：QQ 的两个本地接口也被列进来了】只认 HTML 页面，JSON 接口一律不算网页应用
        const okType = /text\/html|application\/xhtml/.test(ct) && looksHtml;
        fin({ ok: okStatus && okType, title: String(t).replace(/\s+/g, ' ').trim().slice(0, 40) });
      });
      r.on('error', () => fin({ ok: false }));
    });
    req.on('timeout', () => { try { req.destroy(); } catch { } fin({ ok: false }); });
    req.on('error', () => fin({ ok: false }));
  });
}

export async function scanLocalWebApps(force) {
  const now = Date.now();
  if (!force && now - SCAN_CACHE.at < 30000) return SCAN_CACHE.found;
  const ports = await new Promise((resolve) => {
    execFile('netstat', ['-ano', '-p', 'tcp'], { timeout: 4000, windowsHide: true }, (err, stdout) => {
      if (err && !stdout) return resolve([]);
      resolve(parseNetstat(stdout));
    });
  });
  const added = new Set(APPS.map((a) => Number(a.port)));
  const todo = ports.filter((p) => !added.has(p)).slice(0, 40);
  const found = [];
  await Promise.all(todo.map(async (port) => {
    const r = await httpTitle(port, 700);
    if (!r.ok) return;
    found.push({ port, name: r.title || '网页服务', title: r.title || '' });
  }));
  found.sort((a, b) => a.port - b.port);
  SCAN_CACHE = { at: now, found };
  return found;
}