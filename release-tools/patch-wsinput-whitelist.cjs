// 补丁：把 /ws-input 加进"最后那个 upgrade 处理器"的白名单（否则一建就连、连上就被销毁）。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
const a = "      if (url.pathname !== '/rtc' && url.pathname !== '/ws-h264' && url.pathname !== '/ws-exp') { try { socket.destroy(); } catch";
if (t.indexOf(a) < 0) { console.log('未命中'); process.exit(1); }
const b = [
  '      // 2026-11-17：/ws-input（常驻输入通道）也必须在白名单里，否则会被这里当「未知路径」销毁，',
  '      // 表现就是输入 WS 一连就断、兜底模式（WebRTC264 / 低频画面）永远退回 HTTP POST。',
  "      if (url.pathname !== '/rtc' && url.pathname !== '/ws-h264' && url.pathname !== '/ws-exp' && url.pathname !== '/ws-input') { try { socket.destroy(); } catch"
].join('\n');
t = t.replace(a, b);
fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('已改: 白名单加 /ws-input');
