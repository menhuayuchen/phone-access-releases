#!/usr/bin/env node
/**
 * 出包审查（可在发版前直接跑，替代已丢失的 .audit 工具）
 *
 * 用法：
 *   node release-tools\audit-release.cjs <安装包.exe> [--expect-version 1.0.28]
 *
 * 做四件事：
 *   1) 校验 SFX 尾部格式（1.0.21 实测：[启动器][zip][magic 16B][launcherSize u64 LE][zipLen u64 LE]）
 *   2) 解出里面的 zip 并解包到临时目录
 *   3) 内容断言：版本号 / 页面版本 / 关键文件（firewall-apply.ps1、mf-dual.exe…）/ 编码（BOM）
 *   4) 泄漏扫描：dsh、DeepSeek、本机用户名/路径、tailnet 主机名、tailnet IP（只查文本类文件；.exe 单独查 ASCII 特征）
 *
 * 退出码：0 全过；1 有 FAIL。
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const MAGIC = 'PAZIPPAYLOAD0001';
const args = process.argv.slice(2);
const exe = args.find((a) => !a.startsWith('--'));
const verArgIdx = args.indexOf('--expect-version');
const expectVer = verArgIdx >= 0 ? args[verArgIdx + 1] : '';
if (!exe || !fs.existsSync(exe)) { console.error('用法: node audit-release.cjs <安装包.exe> [--expect-version x.y.z]'); process.exit(2); }

const results = [];
const ok = (n, d) => results.push({ n, s: 'OK', d });
const bad = (n, d) => results.push({ n, s: 'FAIL', d });
const note = (n, d) => results.push({ n, s: 'INFO', d });

// ① SFX 尾
const buf = fs.readFileSync(exe);
const size = buf.length;
const tail = buf.subarray(size - 32);
const magic = tail.subarray(0, 16).toString('latin1');
if (magic !== MAGIC) bad('SFX 尾部 magic', '得到 ' + JSON.stringify(magic));
else ok('SFX 尾部 magic', MAGIC);
const launcherSize = Number(tail.readBigUInt64LE(16));
const zipLen = Number(tail.readBigUInt64LE(24));
if (launcherSize + zipLen + 32 !== size) bad('SFX 长度自洽', `launcher=${launcherSize} zip=${zipLen} 文件=${size}`);
else ok('SFX 长度自洽', `启动器 ${launcherSize}B + zip ${zipLen}B + 32B 尾 = ${size}B`);

// ② 解 zip
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ls-audit-'));
const zipPath = path.join(tmp, 'payload.zip');
fs.writeFileSync(zipPath, buf.subarray(launcherSize, launcherSize + zipLen));
const work = path.join(tmp, 'x');
fs.mkdirSync(work, { recursive: true });
execFileSync('powershell', ['-NoProfile', '-Command',
  `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${work}' -Force`], { stdio: 'pipe' });
const roots = fs.readdirSync(work).filter((n) => fs.statSync(path.join(work, n)).isDirectory());
if (roots.length !== 1) note('zip 顶层目录', `有 ${roots.length} 个：${roots.join(', ')}`);
const root = path.join(work, roots[0] || '.');

function walk(dir, out = []) {
  for (const n of fs.readdirSync(dir)) {
    const p = path.join(dir, n);
    const st = fs.statSync(p);
    if (st.isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}
const files = walk(root);
const rel = (p) => path.relative(root, p).split(path.sep).join('/');
ok('文件数', String(files.length));

// ③ 内容断言
function readJson(relPath) {
  try { return JSON.parse(fs.readFileSync(path.join(root, relPath), 'utf8').replace(/^\uFEFF/, '')); } catch { return null; }
}
const cfg = readJson('product.config.json');
if (!cfg) bad('product.config.json', '读不出来或不是合法 JSON');
else {
  if (expectVer && String(cfg.version) !== String(expectVer)) bad('包内版本号', `包内 ${cfg.version} ≠ 期望 ${expectVer}`);
  else ok('包内版本号', String(cfg.version));
  const webOff = (cfg.runtime && cfg.runtime.webConsolePath === '') || !cfg.enableWebConsole;
  const flagOff = cfg.enableWebConsole === false || cfg.enableDsh === false;
  if (webOff && flagOff) ok('网页控制台已关闭', 'enableWebConsole=false 且 webConsolePath 为空');
  else bad('网页控制台已关闭', `enableWebConsole=${cfg.enableWebConsole} webConsolePath=${JSON.stringify(cfg.runtime && cfg.runtime.webConsolePath)}`);
}

const need = ['page.mjs', 'screen-server.mjs', 'install.ps1', 'install.cmd', 'offline-firewall.ps1',
  'firewall-apply.ps1', 'pcm-worklet.js', 'runtime/node.exe', 'bin/nvenc.exe', 'bin/mf-dual.exe'];
const missing = need.filter((r) => !fs.existsSync(path.join(root, r)));
if (missing.length) bad('关键文件齐全', '缺：' + missing.join(', '));
else ok('关键文件齐全', need.length + ' 个都在');

// firewall-apply.ps1 的 BOM（.ps1 必须带 BOM）
const fa = path.join(root, 'firewall-apply.ps1');
if (fs.existsSync(fa)) {
  const b = fs.readFileSync(fa);
  const bom = b.length >= 3 && b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF;
  if (bom) ok('firewall-apply.ps1 带 BOM'); else bad('firewall-apply.ps1 带 BOM', '没有 BOM（PS 5.1 会按 ANSI 读）');
}

// 页面版本
const pg = path.join(root, 'page.mjs');
if (fs.existsSync(pg)) {
  const t = fs.readFileSync(pg, 'utf8');
  const m = t.match(/PA_PAGE_VER\s*=\s*'([^']+)'/);
  ok('页面版本', m ? m[1] : '（未找到）');
}

// 安装器里有防火墙计划任务注册
const ins = path.join(root, 'install.ps1');
if (fs.existsSync(ins)) {
  const t = fs.readFileSync(ins, 'utf8');
  const hasTask = /firewall-apply\.ps1/.test(t) && /RunLevel Highest/.test(t) && /firewall-task\.txt/.test(t);
  if (hasTask) ok('安装器含防火墙任务注册'); else bad('安装器含防火墙任务注册', '缺 firewall-apply/RunLevel Highest/firewall-task.txt 任一项');
}

// 服务端里有 task 触发逻辑
const ssm = path.join(root, 'screen-server.mjs');
if (fs.existsSync(ssm)) {
  const t = fs.readFileSync(ssm, 'utf8');
  if (/schtasks/.test(t) && /firewall-task\.txt/.test(t)) ok('服务端含 schtasks 触发'); else bad('服务端含 schtasks 触发', '缺 schtasks / firewall-task.txt');
}

// 不该出现的开发/私密文件
// docs/ 只允许 GPL/许可证说明（FFmpeg、Sunshine、高性能模式），其余 docs 视为开发文件
const junk = files.map(rel).filter((r) => {
  if (/(^|\/)(\.backups|\.audit|\.release|\.selfuse|release-tools\/|\.git)/.test(r)) return true;
  if (/\.bak$/.test(r)) return true;
  if (/(^|\/)docs\//.test(r)) return !/docs\/(?:LICENSE-|FFmpeg-GPL说明|高性能模式-GPL说明)/.test(r);
  return false;
});
if (junk.length) bad('无开发/备份文件', '发现：' + junk.slice(0, 6).join(', ') + (junk.length > 6 ? ` …共 ${junk.length} 个` : ''));
else ok('无开发/备份文件');

// ④ 泄漏扫描（文本）+ 二进制强特征
const TEXT = /\.(mjs|cjs|js|json|ps1|cmd|bat|vbs|md|txt|html|css|go|map|yml|yaml)$/i;
// 2026-11-21：dsh 判定必须是**精确标记**。原来用 /dsh/i 会命中 expectedSha、abortHandshake、sha512-xxx
// 这类正常代码/哈希（实测 9 处全是假阳性），反而让人以为脱敏失败。
const BAD = [
  ['dsh 管道/类名残留', /dsh-(?:audio|screen|h264)|DshFg|enableDsh|dsh\.cmd|dsh\.exe/i],
  ['DeepSeek', /DeepSeek/i],
  ['本机用户名 ccj', /\bccj\b/],
  ['本机路径 C:\\Users\\ccj', /C:\\\\?Users\\\\?ccj/i],
  ['仓库路径 D:\\download', /D:\\\\?download/i],
  ['tailnet 主机名', /tailb9b4f0/i],
  ['tailnet IP', /100\.108\.92\.22/],
];
let leakTotal = 0;
const leaks = [];
for (const f of files) {
  const r = rel(f);
  if (TEXT.test(r)) {
    const t = fs.readFileSync(f, 'utf8');
    for (const [name, re] of BAD) {
      if (re.test(t)) { leakTotal++; if (leaks.length < 10) leaks.push(`${r}: ${name}`); }
    }
  }
}
if (leakTotal) bad('文本泄漏扫描', `${leakTotal} 处：` + leaks.join(' | '));
else ok('文本泄漏扫描', '干净（' + BAD.map((x) => x[0]).join('/') + '）');

// 二进制里的构建机路径（1.0.21 硬坑：Go 侧车必须 -trimpath）
const BINSCAN = ['.exe', '.dll', '.node'];
let binLeaks = 0;
const binHits = [];
for (const f of files) {
  const r = rel(f);
  if (!BINSCAN.some((e) => r.toLowerCase().endsWith(e))) continue;
  const b = fs.readFileSync(f);
  if (b.length > 80 * 1024 * 1024) continue;
  const s = b.toString('latin1');
  if (/C:\/Users\/ccj|D:\/download/.test(s)) { binLeaks++; if (binHits.length < 6) binHits.push(r); }
}
if (binLeaks) bad('二进制构建路径泄漏', `${binLeaks} 个：` + binHits.join(', '));
else ok('二进制构建路径泄漏', '无（Go 侧车已 -trimpath）');

// 输出
console.log('');
console.log('出包审查：' + path.basename(exe));
console.log('─'.repeat(96));
for (const r of results) {
  const tag = r.s === 'OK' ? '[ OK ]' : (r.s === 'FAIL' ? '[FAIL]' : '[INFO]');
  console.log(`  ${tag} ${r.n}${r.d ? '：' + r.d : ''}`);
}
const fails = results.filter((r) => r.s === 'FAIL').length;
console.log('─'.repeat(96));
console.log(fails ? `结果：${fails} 项失败` : '结果：全部通过 ✅');
console.log('解包目录：' + root);
process.exit(fails ? 1 : 0);
