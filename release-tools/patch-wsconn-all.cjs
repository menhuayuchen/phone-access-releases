// 修复补丁：给其余三个 WS 通道（RTC-h264 / /ws-exp 光标 / 音频）加 connection 幂等守卫。
// 背景：wireServer() 被调用 3 次（主监听 + 局域网 http + 局域网 https），而这些 WSS 是全局单例，
// 于是每个通道的 connection 处理器被挂 3 遍 → 每条消息被处理 3 次（音频尤其危险）。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) RTC-h264：singleton wss（1104），attachH264Rtc 里挂 connection
rep(
  'function attachH264Rtc(server, key) {',
  '// 2026-11-17：同 attachH264Ws 的问题 —— wireServer 跑 3 次，单例 wss 会挂 3 个 connection 处理器。\r\n' +
  'let __h264RtcConnBound = false;\r\n' +
  'function attachH264Rtc(server, key) {',
  'RTC-h264 守卫声明'
);
rep(
  "  wss.on('connection', (ws) => {\r\n    let pc = null;",
  "  if (__h264RtcConnBound) return;\r\n  __h264RtcConnBound = true;\r\n  wss.on('connection', (ws) => {\r\n    let pc = null;",
  'RTC-h264 connection 只绑一次'
);

// 2) /ws-exp 光标
rep(
  'function attachExpWs(server, key) {',
  '// 2026-11-17：同上（wireServer 3 次 → 单例 wss 挂 3 个 connection）。\r\n' +
  'let __expWsConnBound = false;\r\n' +
  'function attachExpWs(server, key) {',
  'exp 守卫声明'
);
rep(
  "  wss.on('connection', (ws) => {\r\n    clients.add(ws);",
  "  if (__expWsConnBound) return;\r\n  __expWsConnBound = true;\r\n  wss.on('connection', (ws) => {\r\n    clients.add(ws);",
  'exp connection 只绑一次'
);

// 3) 音频
rep(
  'function attachAudioWs(server, key) {',
  '// 2026-11-17：同上（wireServer 3 次 → 单例 audioWss 挂 3 个 connection，音频会被处理 3 遍）。\r\n' +
  'let __audioWsConnBound = false;\r\n' +
  'function attachAudioWs(server, key) {',
  'audio 守卫声明'
);
rep(
  "  audioWss.on('connection', (ws) => {\r\n    audioClients.add(ws);",
  "  if (__audioWsConnBound) return;\r\n  __audioWsConnBound = true;\r\n  audioWss.on('connection', (ws) => {\r\n    audioClients.add(ws);",
  'audio connection 只绑一次'
);

fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
