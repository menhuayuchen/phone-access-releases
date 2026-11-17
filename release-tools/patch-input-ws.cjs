// 补丁：常驻输入 WebSocket（/ws-input）—— 让 RTC264 / 低频/MJPEG 等兜底模式也能走 WS 输入，
// 不再每批一次 HTTP POST（这是"WebRTC264 很不跟手"的主因）。
const fs = require('node:fs');
let n = 0;

// ---------------- 服务端 ----------------
{
  const p = 'app/screen-server.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const rep = (a, b, tag) => {
    if (t.indexOf(a) < 0) { console.log('srv 未命中: ' + tag); return; }
    t = t.replace(a, b); n++; console.log('srv 已改: ' + tag);
  };

  // 1) 端点实现：放在 attachH264Ws 之后（同一个模块作用域）
  rep('// ---- 注入被前台高权限窗口挡住',
`// 2026-11-17（输入延迟）：**常驻输入 WebSocket**。
// 背景：原来只有清晰模式（WS 视频）才顺手复用 /ws-h264 发输入；一旦回落到 WebRTC264 或低频画面，
// 每个输入批次都变成一次 /input POST —— 手机上要付一次完整的 HTTP 往返 + 请求头，
// 弱网还要吃 TCP 队头阻塞，手感就是"不跟手"。这条通道专门跑输入，任何画面模式都常开。
const inputWss = new WebSocketServer({ noServer: true });
let __inputWsConnBound = false;
function attachInputWs(server, key) {
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { try { socket.destroy(); } catch { } return; }
    if (url.pathname !== '/ws-input') return;
    if (!sourceAllowed(req) || !authorized(req, url)) {
      try { socket.write('HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\n\\r\\n'); } catch { }
      socket.destroy();
      return;
    }
    try { socket.setNoDelay(true); } catch { }
    inputWss.handleUpgrade(req, socket, head, (ws) => { try { ws._socket.setNoDelay(true); } catch { } inputWss.emit('connection', ws, req); });
  });
  if (__inputWsConnBound) return;
  __inputWsConnBound = true;
  inputWss.on('connection', (ws) => {
    console.log('input: ws connected');
    try { ws.send(JSON.stringify({ t: 'ready' })); } catch { }
    ws.on('message', (data) => {
      try {
        const m = JSON.parse(String(data));
        if (!m) return;
        // 心跳/测速：原样回一个 pong（页面据此量 WS 往返）
        if (m.t === 'ping') { try { ws.send(JSON.stringify({ t: 'pong', n: m.n | 0 })); } catch { } return; }
        const evs = Array.isArray(m.ev) ? m.ev : (m.t ? [m] : []);
        if (!evs.length) return;
        const __b = ++INPUT_BATCH;
        for (const ev of evs) { try { input.send(ev); } catch (e) { } inputNote(ev, 'ws', __b); }
        INPUT_STATS.ws += evs.length;
      } catch { }
    });
    ws.on('close', () => { console.log('input: ws closed'); });
    ws.on('error', () => { });
  });
}

// ---- 注入被前台高权限窗口挡住`, 'input ws 端点');

  // 2) wireServer 里挂上
  rep('  attachH264Ws(s, KEY);', '  attachH264Ws(s, KEY);\n  attachInputWs(s, KEY);   // 2026-11-17：常驻输入通道（与画面模式无关）', 'wireServer 挂载');

  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}

// ---------------- 页面 ----------------
{
  const p = 'app/page.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const rep = (a, b, tag) => {
    if (t.indexOf(a) < 0) { console.log('page 未命中: ' + tag); return; }
    t = t.replace(a, b); n++; console.log('page 已改: ' + tag);
  };

  rep('async function postEvents(evs) {',
`// 2026-11-17（输入延迟）：常驻输入 WebSocket。任何画面模式（清晰 WS / WebRTC264 / 低频画面）都用它发输入，
// 不再走每批一次 /input POST。断了自动重连；重连期间回落到 h264.ws，再不行才走 HTTP。
var paInWs = null, paInWsRetry = 0;
function startInputWs() {
  try {
    if (paInWs && (paInWs.readyState === 0 || paInWs.readyState === 1)) return;
    var proto = (location.protocol === 'https:') ? 'wss:' : 'ws:';
    var s = new WebSocket(proto + '//' + location.host + '/ws-input?k=' + encodeURIComponent(KEY));
    paInWs = s;
    s.onopen = function () { paInWsRetry = 0; try { window.__paInWs = 1; } catch (e) { } };
    s.onclose = function () {
      try { window.__paInWs = 0; } catch (e) { }
      var d = Math.min(5000, 400 * Math.pow(1.6, paInWsRetry++));
      setTimeout(startInputWs, d);
    };
    s.onerror = function () { };
  } catch (e) { }
}

async function postEvents(evs) {
  // ① 常驻输入通道（最快：一帧 WS，无请求头、无队头阻塞）
  try {
    if (paInWs && paInWs.readyState === 1) { paInWs.send(JSON.stringify({ t: 'in', ev: evs })); return; }
  } catch (e) { }`, 'page 输入 WS');

  // 启动即连；切前台时也检查一次（手机锁屏回来 WS 可能已断）
  rep("  try { if (!window.__wsDiagTimer) window.__wsDiagTimer = setInterval(ws264Diag, 30000); } catch (e) { }",
      "  try { if (!window.__wsDiagTimer) window.__wsDiagTimer = setInterval(ws264Diag, 30000); } catch (e) { }\n  try { startInputWs(); } catch (e) { }", '启动时连输入 WS');

  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}
console.log('改动 ' + n + ' 处');
