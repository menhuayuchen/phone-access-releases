// 修复补丁：/ws-h264 的 connection 处理器只绑定一次（wireServer 被调用两次 → 输入事件被处理两遍 → 单击变双击）。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8');
let n = 0;

function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(a, b);
  n++;
  console.log('已改: ' + tag);
}

// 1) 加幂等守卫
rep(
  'function attachH264Ws(server, key) {',
  '// 2026-11-17（真机实测抓到的真 bug）：wireServer() 会被调用两次（主监听 + 局域网备用），\r\n' +
  '// 而 h264Wss 是**全局单例** —— 于是 connection 处理器被挂两次，每个连接有两个 message 监听，\r\n' +
  '// 每条输入消息被处理两遍 → 电脑上"单击变双击"（日志里重复的 viewer connected 也是同一个原因）。\r\n' +
  '// 这里加幂等守卫：每个 server 各挂一份 upgrade 处理器，但 connection 只绑一次。\r\n' +
  'let __h264WsConnBound = false;\r\n' +
  'function attachH264Ws(server, key) {',
  '幂等守卫声明'
);

rep(
  "  h264Wss.on('connection', (ws) => {\r\n    h264.clients.add(ws);",
  "  if (__h264WsConnBound) return;\r\n  __h264WsConnBound = true;\r\n  h264Wss.on('connection', (ws) => {\r\n    h264.clients.add(ws);",
  'connection 只绑一次'
);

// 2) 去掉临时诊断
rep("        console.log('[ws-in] seq=' + (++global.__wsInSeq || 1) + ' n=' + evs.length + ' hex=' + String(data).slice(0, 60));\r\n", '', '去掉 ws-in 日志');
rep("    // 2026-11-17 诊断：一条输入消息被处理两次 → 看是不是同一个 ws 上挂了两个 message 监听\r\n    setTimeout(function () { try { console.log('[ws-conn] msgListeners=' + ws.listenerCount('message') + ' connListeners=' + h264Wss.listenerCount('connection') + ' upgradeListeners=' + server.listenerCount('upgrade')); } catch (e) { } }, 300);\r\n", '', '去掉 ws-conn 日志');

fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
