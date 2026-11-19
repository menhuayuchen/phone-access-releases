#!/usr/bin/env node
/**
 * remember.cjs —— 轻屏"按需检索"手册
 *
 * 背景（2026-11-19）：AGENTS.md 由插件 @deepseek-ai/dsh-agent-instructions 注入，上限 65536 字节，
 * 超了会被**截断**（新会话读到残缺版本比没文档更危险）。所以正文只留索引/红线，细节搬到 docs/，
 * 需要时用这个脚本按关键词把相关章节捞出来。
 *
 * 用法：
 *   node release-tools\remember.cjs 重连
 *   node release-tools\remember.cjs arrgap 偶尔卡
 *   node release-tools\remember.cjs --list         列出所有章节标题
 *   node release-tools\remember.cjs --max 6 档位   最多打 6 段
 *   node release-tools\remember.cjs --full 黑屏    命中的段落全打（默认每段截断）
 *
 * 退出码：0 = 有命中；2 = 没命中（方便脚本判断）
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const FILES = [];
function collect(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (!/node_modules|\.git|\.backups/.test(p)) collect(p); }
    else if (/\.md$/i.test(e.name)) FILES.push(p);
  }
}
collect(path.join(ROOT, 'docs'));
const agents = path.join(ROOT, 'AGENTS.md');
if (fs.existsSync(agents)) FILES.unshift(agents);

// ---- 参数 ----
const argv = process.argv.slice(2);
let max = 3, full = false, listOnly = false;
const words = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--list') listOnly = true;
  else if (a === '--full') full = true;
  else if (a === '--max') max = Math.max(1, Number(argv[++i]) || 3);
  else words.push(a);
}

// ---- 切章节：按 2~4 级标题把每个 md 切成 (标题 + 正文) ----
function sections(file) {
  const text = fs.readFileSync(file, 'utf8');
  const out = [];
  const lines = text.split(/\r?\n/);
  let cur = { title: '(文件开头)', lines: [], start: 0 };
  const flush = () => {
    if (cur.lines.length || cur.title !== '(文件开头)') out.push(cur);
  };
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i];
    const m = /^(#{2,4})\s+(.*)$/.exec(ln);
    if (m) { flush(); cur = { title: m[2].trim(), lines: [ln], start: i + 1, level: m[1].length }; }
    else cur.lines.push(ln);
  }
  flush();
  return out;
}

const REL = (p) => path.relative(ROOT, p).replace(/\\/g, '/');

if (listOnly) {
  for (const f of FILES) {
    const secs = sections(f).filter((s) => s.title !== '(文件开头)');
    if (!secs.length) continue;
    console.log('\n## ' + REL(f));
    for (const s of secs) console.log('  ' + '#'.repeat(s.level - 1) + ' ' + s.title);
  }
  process.exit(0);
}

if (!words.length) {
  console.log('用法: node release-tools\\remember.cjs <关键词> [关键词2 ...] [--max N] [--full] [--list]');
  console.log('例:   node release-tools\\remember.cjs 重连');
  process.exit(0);
}

const KEY = words.map((w) => w.toLowerCase());
const scored = [];
for (const f of FILES) {
  for (const s of sections(f)) {
    const body = s.lines.join('\n');
    const low = (s.title + '\n' + body).toLowerCase();
    let score = 0;
    for (const k of KEY) {
      // 标题命中权重更高
      if (s.title.toLowerCase().includes(k)) score += 5;
      const c = low.split(k).length - 1;
      score += Math.min(c, 12);
    }
    if (score > 0) scored.push({ file: f, title: s.title, body, score, start: s.start });
  }
}
scored.sort((a, b) => b.score - a.score);

if (!scored.length) {
  console.log('没找到：' + words.join(' ') + '（试 --list 看所有章节标题）');
  process.exit(2);
}

const LIMIT = full ? 1e9 : 3000;
const shown = scored.slice(0, max);
for (const s of shown) {
  console.log('\n' + '='.repeat(72));
  console.log('【' + s.title + '】  ' + REL(s.file) + ' :' + s.start + '   命中分 ' + s.score);
  console.log('='.repeat(72));
  let body = s.body;
  if (body.length > LIMIT) body = body.slice(0, LIMIT) + '\n…（截断，用 --full 看整段）';
  console.log(body.trim());
}
if (scored.length > shown.length) {
  console.log('\n（还有 ' + (scored.length - shown.length) + ' 段命中：'
    + scored.slice(shown.length, shown.length + 6).map((s) => s.title).join(' / ')
    + (scored.length - shown.length > 6 ? ' …' : '') + '；--max 调大）');
}
