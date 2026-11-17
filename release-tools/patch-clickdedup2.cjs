// 补丁（第二版）：CRLF 感知的替换，给 queue() 和 pointerdown/up 加去重与计数。
const fs = require('node:fs');
let t = fs.readFileSync('app/page.mjs', 'utf8');
let n = 0;

function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b);
  n++;
  console.log('已改: ' + tag);
}

// queue() 里去重
rep(
  'function queue(ev) {\r\n  sendQueue.push(ev);',
  'function queue(ev) {\r\n  if (!paTapDedup(ev)) return;   // 2026-11-17：WebView 重复派发导致的重复点击，丢掉\r\n  sendQueue.push(ev);',
  'queue 去重'
);

// pointerup 计数
rep(
  "overlay.addEventListener('pointerup', (e) => {\r\n  if (isMousePtr(e)) {",
  "overlay.addEventListener('pointerup', (e) => {\r\n  try { window.__tapDbg.up++; } catch (e0) { }\r\n  if (isMousePtr(e)) {",
  'pointerup 计数'
);

// pointerdown 计数
rep(
  "overlay.addEventListener('pointerdown', (e) => {\r\n  // 外接鼠标：立即在鼠标位置按下（右键交给 contextmenu，避免触发两次）",
  "overlay.addEventListener('pointerdown', (e) => {\r\n  try { window.__tapDbg.down++; } catch (e0) { }\r\n  // 外接鼠标：立即在鼠标位置按下（右键交给 contextmenu，避免触发两次）",
  'pointerdown 计数'
);

fs.writeFileSync('app/page.mjs', t, 'utf8');
console.log('改动 ' + n + ' 处');
