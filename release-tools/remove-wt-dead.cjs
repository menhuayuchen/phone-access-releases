// 删除不可达的 WT（WebTransport）老路：
//   页面：startWtTransport() + h264.wt 赋值 + useWt 分支
//   服务端：/wt-video、/wt-test 两个测试页 + /h264-status 里的 wt 字段
// 背景：产品里从来没有 WebTransport 服务端（Node 没内置），这两个端点是早期实验留下的
// 自包含测试页；生产配置 wt.enabled=false，页面那条分支永远进不去。
const fs = require('node:fs');
let n = 0;

// 从 startIdx 起，找到 fnStart 处函数体的匹配右括号（返回右括号位置）
function matchBrace(src, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < src.length; i++) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
    // 跳过字符串（粗粒度）：WT 的 HTML 字符串里有大量花括号，必须先识别引号
  }
  return -1;
}
// 更稳的扫描：识别 ' " ` 三种字符串与注释，避免 HTML 字符串里的花括号干扰配平
function matchBraceSafe(src, openIdx) {
  let depth = 0, i = openIdx, quote = null, inLine = false, inBlock = false;
  for (; i < src.length; i++) {
    const c = src[i], prev = src[i - 1], next = src[i + 1];
    if (inLine) { if (c === '\n') inLine = false; continue; }
    if (inBlock) { if (c === '*' && next === '/') { inBlock = false; i++; } continue; }
    if (quote) {
      if (c === '\\') { i++; continue; }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && next === '/') { inLine = true; i++; continue; }
    if (c === '/' && next === '*') { inBlock = true; i++; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return -1;
}

// ---------- 服务端 ----------
{
  const p = 'app/screen-server.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

  for (const path of ['/wt-video', '/wt-test']) {
    const marker = "if (url.pathname === '" + path + "') {";
    const at = t.indexOf(marker);
    if (at < 0) { console.log('srv 未找到 ' + path); continue; }
    // 往前吃掉缩进与可能的注释行
    let start = t.lastIndexOf('\n', at) + 1;
    const brace = t.indexOf('{', at);
    const end = matchBraceSafe(t, brace);
    if (end < 0) { console.log('srv 配平失败 ' + path); continue; }
    let stop = end + 1;
    while (stop < t.length && (t[stop] === '\n' || t[stop] === ' ')) { if (t[stop] === '\n') break; stop++; }
    t = t.slice(0, start) + t.slice(stop + 1);
    n++; console.log('srv 已删 ' + path);
  }

  // /h264-status 里的 wt 字段
  const wtLine = /\n\s*\/\/[^\n]*\n\s*wt: cfgH264\.wt \? \{[^\n]*\n/;
  if (wtLine.test(t)) { t = t.replace(wtLine, '\n'); n++; console.log('srv 已删 status 的 wt 字段（带注释）'); }
  else {
    const simple = /\n\s*wt: cfgH264\.wt \? \{[^\n]*\n/;
    if (simple.test(t)) { t = t.replace(simple, '\n'); n++; console.log('srv 已删 status 的 wt 字段'); }
    else console.log('srv 未找到 status 的 wt 字段');
  }

  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}

// ---------- 页面 ----------
{
  const p = 'app/page.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');

  // 1) startWtTransport 整个函数
  const fnAt = t.indexOf('function startWtTransport()');
  if (fnAt >= 0) {
    let start = t.lastIndexOf('\n', fnAt) + 1;
    // 向上吃掉紧挨着的注释行
    for (let k = 0; k < 6; k++) {
      const prevEnd = start - 1;
      const prevStart = t.lastIndexOf('\n', prevEnd - 1) + 1;
      if (/^\s*\/\//.test(t.slice(prevStart, prevEnd))) start = prevStart; else break;
    }
    const brace = t.indexOf('{', fnAt);
    const end = matchBraceSafe(t, brace);
    t = t.slice(0, start) + t.slice(end + 2);
    n++; console.log('page 已删 startWtTransport()');
  } else console.log('page 未找到 startWtTransport');

  // 2) h264.wt 赋值
  const wtAssign = /^.*h264\.wt = \(st && st\.wt\) \|\| null;\n/m;
  if (wtAssign.test(t)) { t = t.replace(wtAssign, ''); n++; console.log('page 已删 h264.wt 赋值'); }

  // 3) useWt 两行
  const useWtBlock = /^.*const useWt = .*\n.*if \(useWt\) \{ startWtTransport\(\); return; \}\n/m;
  if (useWtBlock.test(t)) { t = t.replace(useWtBlock, ''); n++; console.log('page 已删 useWt 分支'); }
  else console.log('page 未找到 useWt 分支');

  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}
console.log('改动 ' + n + ' 处');
