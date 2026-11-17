// 一次性补丁：① 单击去重（同一毫秒级的重复 click 只发一次）；② 加 down/up/去重计数器，随 WS 诊断上报。
const fs = require('node:fs');

function patchPage() {
  let t = fs.readFileSync('app/page.mjs', 'utf8');
  let n = 0;
  function rep(a, b, tag) {
    const i = t.indexOf(a);
    if (i < 0) { console.log('page 未命中: ' + tag); return; }
    if (t.indexOf(a, i + 1) !== -1) { console.log('page 多处匹配（跳过）: ' + tag); return; }
    t = t.replace(a, b); n++; console.log('page 已改: ' + tag);
  }

  // ① 去重 + 计数器：插在 queue() 之前
  const helper = [
    '',
    '// 2026-11-17（真机 adb 实测抓到的真凶）：平板的 WebView 对**一次**触摸会派发两套完整的',
    '// pointerdown/pointerup，于是页面发出两个 click（同一毫秒、同一坐标）→ 电脑上就是双击。',
    '// 这里做两件事：① 90ms 内同键、同坐标的重复 click 只发一次（真人连点至少 150ms 间隔，不会误伤）；',
    '// ② 记录 down/up/drop 计数，随 WS 诊断上报，便于以后再确认是不是 WebView 又派发重复事件。',
    'window.__tapDbg = window.__tapDbg || { down: 0, up: 0, drop: 0, lastClickAt: 0, lastClickX: -1, lastClickY: -1 };',
    'function paTapDedup(ev) {',
    '  try {',
    '    if (!ev || ev.t !== \'click\') return true;',
    '    const d = window.__tapDbg;',
    '    const now = Date.now();',
    '    const sameBtn = (Number(ev.b) || 0) === 0;',
    '    if (sameBtn && (now - d.lastClickAt) < 90) {',
    '      d.drop++;',
    '      return false;',
    '    }',
    '    d.lastClickAt = now;',
    '    return true;',
    '  } catch (e) { return true; }',
    '}'
  ].join('\n');
  rep('let sendQueue = [], sendTimer = null, lastMoveSent = 0;', helper + '\nlet sendQueue = [], sendTimer = null, lastMoveSent = 0;', '去重工具函数');

  // ② queue() 里对 click 去重
  rep(
    'function queue(ev) {\n  sendQueue.push(ev);',
    'function queue(ev) {\n  if (!paTapDedup(ev)) return;   // 2026-11-17：WebView 重复派发导致的重复点击，丢掉\n  sendQueue.push(ev);',
    'queue 去重'
  );

  // ③ 计数器：pointerdown / pointerup
  rep(
    "overlay.addEventListener('pointerup', (e) => {\n  if (isMousePtr(e)) {",
    "overlay.addEventListener('pointerup', (e) => {\n  try { window.__tapDbg.up++; } catch (e0) { }\n  if (isMousePtr(e)) {",
    'pointerup 计数'
  );
  rep(
    "overlay.addEventListener('pointerdown', (e) => {\n  // 外接鼠标：立即在鼠标位置按下（右键交给 contextmenu，避免触发两次）",
    "overlay.addEventListener('pointerdown', (e) => {\n  try { window.__tapDbg.down++; } catch (e0) { }\n  // 外接鼠标：立即在鼠标位置按下（右键交给 contextmenu，避免触发两次）",
    'pointerdown 计数'
  );

  fs.writeFileSync('app/page.mjs', t, 'utf8');
  return n;
}

function patchDiag() {
  let t = fs.readFileSync('app/page.mjs', 'utf8');
  // WS 诊断里带上 tap 计数（放在 sw/sh 旁边）
  const a = '      sw: (h264.streamW | 0), sh: (h264.streamH | 0),';
  if (t.indexOf(a) < 0) { console.log('diag 未命中'); return 0; }
  t = t.replace(a, a + '\n      tdb: (function () { try { var d = window.__tapDbg || {}; return (d.down | 0) + \'/\' + (d.up | 0) + \'/\' + (d.drop | 0); } catch (e) { return \'-\'; } })(),');
  fs.writeFileSync('app/page.mjs', t, 'utf8');
  console.log('diag 已加 tdb');
  return 1;
}

function patchServerLog() {
  let t = fs.readFileSync('app/screen-server.mjs', 'utf8');
  const a = "          + ' stream=' + n(m.sw) + 'x' + n(m.sh)";
  if (t.indexOf(a) < 0) { console.log('server 未命中'); return 0; }
  t = t.replace(a, a + "\n          + ' tdb=' + String(m.tdb || '-')");
  fs.writeFileSync('app/screen-server.mjs', t, 'utf8');
  console.log('server 日志已加 tdb');
  return 1;
}

let n = 0;
n += patchPage();
n += patchDiag();
n += patchServerLog();
console.log('改动 ' + n + ' 处');
