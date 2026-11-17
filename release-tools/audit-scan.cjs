// 代码体检：重复定义 / 未使用函数 / 定时器清单 / 遗留调试
const fs = require('node:fs');

const files = ['app/page.mjs', 'app/screen-server.mjs'];
for (const f of files) {
  const src = fs.readFileSync(f, 'utf8');
  const lines = src.split(/\r?\n/);
  console.log('\n========== ' + f + '（' + lines.length + ' 行）==========');

  // 1) 函数/变量重复声明
  const decls = new Map();
  lines.forEach((l, i) => {
    let m;
    if ((m = /^\s*(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/.exec(l))) {
      const k = 'fn:' + m[1];
      decls.set(k, (decls.get(k) || []).concat([i + 1]));
    } else if ((m = /^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=/.exec(l))) {
      const k = 'var:' + m[1];
      decls.set(k, (decls.get(k) || []).concat([i + 1]));
    }
  });
  const dups = [...decls.entries()].filter(([, v]) => v.length > 1);
  console.log('重复声明: ' + (dups.length ? dups.map(([k, v]) => k + ' @' + v.join(',')).join(' | ') : '无'));

  // 2) 函数只出现一次 = 疑似未使用（排除立即调用的 IIFE/入口）
  const fnNames = [...decls.entries()].filter(([k]) => k.startsWith('fn:')).map(([k]) => k.slice(3));
  const unused = [];
  for (const fn of fnNames) {
    const re = new RegExp('\\b' + fn.replace(/\$/g, '\\$') + '\\b', 'g');
    const cnt = (src.match(re) || []).length;
    if (cnt <= 1) unused.push(fn);
  }
  console.log('疑似未使用函数: ' + (unused.length ? unused.slice(0, 30).join(', ') + (unused.length > 30 ? ' …' : '') : '无'));

  // 3) 定时器
  const intervals = [];
  const timeouts = [];
  lines.forEach((l, i) => {
    if (/setInterval\(/.test(l)) intervals.push(i + 1);
    if (/setTimeout\(/.test(l)) timeouts.push(i + 1);
  });
  console.log('setInterval 数: ' + intervals.length + '（行号 ' + intervals.slice(0, 20).join(',') + '）');
  console.log('setTimeout 数: ' + timeouts.length);
  const clears = lines.filter((l) => /clearInterval\(|clearTimeout\(/.test(l)).length;
  console.log('clear* 数: ' + clears + (clears < intervals.length ? '  ⚠ 可能有定时器没清' : ''));

  // 4) 遗留调试
  const logs = lines.filter((l) => /console\.(log|debug)\(/.test(l) && !/^\s*\/\//.test(l)).length;
  const tods = lines.map((l, i) => [i + 1, l]).filter(([, l]) => /TODO|FIXME|XXX|HACK/.test(l));
  console.log('console.log 数: ' + logs + '   TODO/FIXME: ' + (tods.length ? tods.map(([n]) => n).join(',') : '无'));

  // 5) 超长函数（> 200 行）
  const fnStarts = [];
  lines.forEach((l, i) => { if (/^(?:async\s+)?function\s+/.test(l)) fnStarts.push([i + 1, l.trim().slice(0, 50)]); });
  console.log('顶层函数数: ' + fnStarts.length);
}
