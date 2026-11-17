// 修上一步的插入位置错误：PA_RAW_STATS / paRawStatsTick 被插进了 restartRtc 函数体里，
// 结果 tick 循环看不到它们（ReferenceError → HUD 变空）。移到模块作用域。
const fs = require('node:fs');
const p = 'app/page.mjs';
const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
let lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);

// 1) 找到整块并切出来
const start = lines.findIndex((l) => l.indexOf('var PA_RAW_STATS =') >= 0);
if (start < 0) { console.log('未找到 PA_RAW_STATS'); process.exit(1); }
let fnStart = start;
while (fnStart > 0 && lines[fnStart].indexOf('function paRawStatsTick') < 0) fnStart--;
let depth = 0, end = fnStart;
for (let i = fnStart; i < lines.length; i++) {
  const s = lines[i];
  depth += (s.match(/\{/g) || []).length - (s.match(/\}/g) || []).length;
  if (depth === 0 && i > fnStart) { end = i; break; }
}
const block = lines.slice(fnStart - 3, end + 1);   // 连注释三行一起搬
lines.splice(fnStart - 3, end + 1 - (fnStart - 3));
console.log('切出 ' + block.length + ' 行');

// 2) 插到模块作用域：pollStats 定义之前
const at = lines.findIndex((l) => l.indexOf('async function pollStats()') >= 0);
if (at < 0) { console.log('未找到 pollStats，插到文件末尾'); lines = lines.concat(block); }
else lines.splice(at, 0, ...block, '');
console.log('已插到 pollStats 之前（第 ' + (at + 1) + ' 行附近）');

fs.writeFileSync(p, lines.join(eol), 'utf8');
console.log('完成');
