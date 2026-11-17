// 清理（第 2 版）：删掉 restartRtc 里那份重复的 PA_RAW_STATS/paRawStatsTick，以及死代码 hqSetMode。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;

// 找第 2 处 paRawStatsTick（第 1 处在 restartRtc 里，是要删的那份）
const first = t.indexOf('function paRawStatsTick()');
const second = t.indexOf('function paRawStatsTick()', first + 10);
if (first < 0) { console.log('找不到 paRawStatsTick'); }
else if (second < 0) { console.log('只有一处 paRawStatsTick，无需删'); }
else {
  // 往前吃掉注释和 var 行
  let start = first;
  const lineStart = t.lastIndexOf('\n', first) + 1;
  start = lineStart;
  // 往上找连续注释/var 行
  for (let k = 0; k < 6; k++) {
    const prevEnd = start - 1;
    const prevStart = t.lastIndexOf('\n', prevEnd - 1) + 1;
    const prevLine = t.slice(prevStart, prevEnd);
    if (/^\s*(\/\/|var PA_RAW_STATS)/.test(prevLine)) start = prevStart; else break;
  }
  // 从函数体第一个 { 开始配平括号
  const braceStart = t.indexOf('{', first);
  let depth = 0, end = braceStart;
  for (let i = braceStart; i < t.length; i++) {
    if (t[i] === '{') depth++;
    else if (t[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  t = t.slice(0, start) + t.slice(end + 1).replace(/^\n+/, '');
  n++; console.log('已删: restartRtc 里重复的 paRawStatsTick + PA_RAW_STATS');
}

// 死代码 hqSetMode
const hs = t.indexOf('async function hqSetMode(');
if (hs >= 0) {
  const braceStart = t.indexOf('{', hs);
  let depth = 0, end = braceStart;
  for (let i = braceStart; i < t.length; i++) {
    if (t[i] === '{') depth++;
    else if (t[i] === '}') { depth--; if (depth === 0) { end = i + 1; break; } }
  }
  const lineStart = t.lastIndexOf('\n', hs) + 1;
  t = t.slice(0, lineStart) + t.slice(end + 1).replace(/^\n+/, '');
  n++; console.log('已删死代码: hqSetMode');
} else console.log('找不到 hqSetMode');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
