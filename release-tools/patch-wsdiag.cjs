// 诊断补丁：在 /ws-h264 连接里打印监听器数量（判断 message 处理器是否被注册两次）。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8');
const anchor = "    ws.on('error', () => { });\r\n  });\r\n}\r\n\r\n\r\n// ---- 注入被前台高权限窗口挡住";
if (t.indexOf(anchor) < 0) { console.log('未命中'); process.exit(1); }
t = t.replace(anchor,
  "    ws.on('error', () => { });\r\n" +
  "    // 2026-11-17 诊断：一条输入消息被处理两次 → 看是不是同一个 ws 上挂了两个 message 监听\r\n" +
  "    setTimeout(function () { try { console.log('[ws-conn] msgListeners=' + ws.listenerCount('message') + ' connListeners=' + h264Wss.listenerCount('connection') + ' upgradeListeners=' + server.listenerCount('upgrade')); } catch (e) { } }, 300);\r\n" +
  "  });\r\n}\r\n\r\n\r\n// ---- 注入被前台高权限窗口挡住");
fs.writeFileSync(p, t, 'utf8');
console.log('已加 /ws-h264 监听计数日志');
