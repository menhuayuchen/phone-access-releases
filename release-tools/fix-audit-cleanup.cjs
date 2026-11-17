// 体检清理：
//  1) 输入 WS 的重连定时器没被管理 —— 快速断连时会叠加多个 socket（真泄漏风险）
//  2) 删掉重复的 PA_RAW_STATS / paRawStatsTick（restartRtc 里那份是从模块作用域搬过去时留下的）
//  3) 删死代码：hqBadgeEnsure / hqSetMode（页面）、s2Running（服务端）
const fs = require('node:fs');
let n = 0;

// ---------- 页面 ----------
{
  const p = 'app/page.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const rep = (a, b, tag) => {
    const i = t.indexOf(a);
    if (i < 0) { console.log('page 未命中: ' + tag); return; }
    t = t.replace(a, b); n++; console.log('page 已改: ' + tag);
  };

  // 1) 重连定时器纳入管理 + 忽略老 socket 的事件
  rep(`var paInWs = null, paInWsRetry = 0;
function startInputWs() {
  try {
    if (paInWs && (paInWs.readyState === 0 || paInWs.readyState === 1)) return;`,
`var paInWs = null, paInWsRetry = 0, paInWsTimer = 0;
function startInputWs() {
  try {
    // 2026-11-17（体检修复）：重连定时器必须能取消 —— 否则服务端抖动时每次 onclose 都会排一个重连，
    // 叠加起来会出现好几个并存的 socket（每条都占服务端资源，还会互相把 __paInWs 状态改乱）。
    if (paInWsTimer) { try { clearTimeout(paInWsTimer); } catch (e) { } paInWsTimer = 0; }
    if (paInWs && (paInWs.readyState === 0 || paInWs.readyState === 1)) return;`, '重连定时器');

  rep(`    s.onopen = function () { paInWsRetry = 0; try { window.__paInWs = 1; } catch (e) { } };
    s.onclose = function () {
      try { window.__paInWs = 0; } catch (e) { }
      var d = Math.min(5000, 400 * Math.pow(1.6, paInWsRetry++));
      setTimeout(startInputWs, d);
    };`,
`    s.onopen = function () {
      if (paInWs !== s) return;                 // 老 socket 的迟到事件，忽略
      paInWsRetry = 0;
      try { window.__paInWs = 1; } catch (e) { }
    };
    s.onclose = function () {
      if (paInWs !== s) return;                 // 同上
      try { window.__paInWs = 0; } catch (e) { }
      var d = Math.min(5000, 400 * Math.pow(1.6, paInWsRetry++));
      paInWsTimer = setTimeout(startInputWs, d);
    };`, 'socket 事件守卫');

  // 2) 删掉 restartRtc 里那份重复的 PA_RAW_STATS / paRawStatsTick
  const dupStart = t.indexOf('  // 2026-11-17：流畅模式（WebRTC）的 HUD 补上分辨率/码率');
  if (dupStart > 0) {
    const fnIdx = t.indexOf('function paRawStatsTick()', dupStart);
    let depth = 0, end = fnIdx;
    for (let i = fnIdx; i < t.length; i++) {
      if (t[i] === '{') depth++;
      else if (t[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
    }
    // 连同前面的注释和 var 行一起删
    t = t.slice(0, dupStart) + t.slice(end + 1);
    n++; console.log('page 已改: 删除重复的 paRawStatsTick');
  } else console.log('page 未命中: 重复 paRawStatsTick');

  // 3) 死代码
  for (const fn of ['hqBadgeEnsure', 'hqSetMode']) {
    const re = new RegExp('\\n\\s*function ' + fn + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\s*\\}\\n', 'm');
    const before = t.length;
    t = t.replace(re, '\n');
    if (t.length !== before) { n++; console.log('page 已删死代码: ' + fn); }
    else console.log('page 未删（可能被引用/格式不符）: ' + fn);
  }

  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}

// ---------- 服务端 ----------
{
  const p = 'app/screen-server.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const re = /\n\s*function s2Running\(\) \{[\s\S]*?\n\s*\}\n/;
  const before = t.length;
  t = t.replace(re, '\n');
  if (t.length !== before) { n++; console.log('server 已删死代码: s2Running'); }
  else console.log('server 未删: s2Running（可能被引用）');
  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}
console.log('改动 ' + n + ' 处');
