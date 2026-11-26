#!/usr/bin/env node
/**
 * AGENTS.md 断言校验器
 *
 * 为什么需要：AGENTS.md 是"新会话必读的事实库"，但它会腐烂 ——
 *   · 代码改了，文档里的行号/参数/路径就对不上；
 *   · 过期的规则比没有规则更危险（会把后人带进坑里）。
 * 这个脚本把文档里**可机器验证的断言**抽出来逐条核对，红了就说明该更新 AGENTS.md。
 *
 * 用法：
 *   node release-tools\check-agents.mjs
 *   node release-tools\check-agents.mjs --verbose
 *
 * 退出码：0 = 全部一致；1 = 有断言漂移（需更新 AGENTS.md）
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const VERBOSE = process.argv.includes('--verbose');

const rows = [];
let fail = 0;
const ok = (id, what, detail = '') => rows.push(['PASS', id, what, detail]);
const bad = (id, what, detail = '') => { fail++; rows.push(['FAIL', id, what, detail]); };

const read = (rel) => { try { return readFileSync(join(ROOT, rel), 'utf8'); } catch { return ''; } };
const has = (rel, needle) => read(rel).includes(needle);
const count = (rel, re) => (read(rel).match(re) || []).length;

// ─────────────────── 断言表：每条对应 AGENTS.md 里的一个事实 ───────────────────
// sec 字段用于报错时提示"更新 AGENTS.md 的哪一节"

// §2 已验证的物理/工程极限
{
  const src = read('app/nvenc-dual.cs');
  const m = /const int GOP_SEC\s*=\s*(\d+)/.exec(src);
  if (m && m[1] === '2') ok('GOP_SEC', 'GOP_SEC = 2 秒（§2）');
  else bad('GOP_SEC', 'GOP_SEC 不是 2', `实际 = ${m ? m[1] : '找不到'} → 更新 AGENTS.md §2/§10`);
}
{
  // 2026-11-19（产品口径修正）：PA_MAX_W 是**产品上限**（2560），不是这块平板的极限（2368）。
  // 这条断言原来盯着 2368，正好把"设备极限当产品极限"这个错误固化住了 —— 现在盯 2560。
  const m = /var PA_MAX_W\s*=\s*(\d+)/.exec(read('app/page.mjs'));
  if (m && m[1] === '2560') ok('PA_MAX_W', 'PA_MAX_W = 2560（§2 产品能力上限）');
  else bad('PA_MAX_W', 'PA_MAX_W 不是 2560', `实际 = ${m ? m[1] : '找不到'} → 更新 AGENTS.md §2`);
}
{
  const src = read('app/screen-server.mjs');
  // wsHighBytes 默认值：找 wsHighBytes 附近的 96*1024 或 98304
  if (/wsHighBytes[\s\S]{0,400}?96\s*\*\s*1024/.test(src) || src.includes('98304')) ok('wsHighBytes', '发送队列上限默认 96KB（§2）');
  else bad('wsHighBytes', '找不到 96KB 默认值', '发送队列上限可能被改 → 更新 AGENTS.md §2');
}
{
  const cfg = readFileSync(join(ROOT, 'app/product.config.json'), 'utf8');
  let j = null; try { j = JSON.parse(cfg); } catch { }
  if (!j) bad('config.json', 'product.config.json 不是合法 JSON', '改注释时用了未转义引号？→ AGENTS.md §5-④');
  else {
    const h = j.screen?.h264 || {};
    if (h.nativeEncoder === true && h.codec === 'hevc') ok('config.codec', `原生编码器 + HEVC（§2）`, `fps=${h.fps} kbps=${h.kbps}`);
    else bad('config.codec', '配置里 nativeEncoder/codec 变了', `nativeEncoder=${h.nativeEncoder} codec=${h.codec}`);
    if (Number(h.intraRefreshMs) === 500) ok('intraRefreshMs', 'intraRefreshMs = 500（§2）');
    else bad('intraRefreshMs', 'intraRefreshMs 不是 500', `实际 = ${h.intraRefreshMs}`);
  }
}

// §4 工具与环境
{
  const ps1 = ['app/supervise.ps1', 'app/power-apply.ps1', 'app/start-screen.ps1', 'release-tools/build-capture.ps1'];
  const withBom = ps1.filter((f) => {
    try { const b = readFileSync(join(ROOT, f)); return b[0] === 0xEF && b[1] === 0xBB && b[2] === 0xBF; } catch { return false; }
  });
  if (withBom.length === ps1.length) ok('ps1.BOM', `${ps1.length} 个关键 .ps1 都有 BOM（§4）`);
  else bad('ps1.BOM', '有 .ps1 丢了 UTF-8 BOM', `缺: ${ps1.filter((f) => !withBom.includes(f)).join(', ')}`);
}
{
  // node 不在 PATH（这台机器的既定事实）
  let inPath = false;
  try { execFileSync('where', ['node'], { stdio: 'pipe' }); inPath = true; } catch { inPath = false; }
  if (!inPath) ok('node.path', 'node 不在 PATH（§4）', '用 %LOCALAPPDATA%\\PhoneAccess\\runtime\\node.exe');
  else bad('node.path', 'node 现在在 PATH 里了', '§4 那条"不在 PATH"可以删掉');
}

// §5 验证工具是否还在
{
  const tools = [
    ['app/check-page-js.mjs', '内嵌脚本校验器（§5-②）'],
    ['release-tools/check-page.mjs', '模板完整性校验器（§5-②）'],
    ['release-tools/smoke.mjs', '一键体检（§5-①）'],
    ['release-tools/check-gop.cjs', 'GOP 检查（§5-①b/③）'],
    // 2026-11-20：限速台架与档位 A/B 台架（§8 有说明，删了就等于把"被限速"的度量能力弄丢）
    ['release-tools/limit-lab.cjs', '限速台架（§8 带宽/限速可读数）'],
    ['release-tools/tier-lab.cjs', '档位 A/B 台架（§8 降分辨率 vs 降帧率）'],
    ['release-tools/abr-probe.cjs', 'ABR 双向探针（§8 自适应诊断）'],
    // 2026-11-19：文档瘦身的配套检索工具（AGENTS 超注入上限后，细节靠它按需捞）
  ['release-tools/remember.cjs', '手册按需检索（AGENTS §12.A 索引）'],
  ['release-tools/check-agents.mjs', '本脚本自身（§11.2 复核入口）'],
  ];
  for (const [f, what] of tools) {
    if (existsSync(join(ROOT, f))) ok('tool:' + f, what);
    else bad('tool:' + f, '工具不见了', `${f} → 更新 AGENTS.md §5/§8`);
  }
}
{
  // PA_ALLOW_HIGH_RES 已拆（§10 / O8）
  const n = count('app/page.mjs', /PA_ALLOW_HIGH_RES/g) + count('app/screen-server.mjs', /PA_ALLOW_HIGH_RES/g);
  if (n === 0) ok('obsolete:HIGH_RES', 'PA_ALLOW_HIGH_RES 已完全移除（§10）');
  else bad('obsolete:HIGH_RES', 'PA_ALLOW_HIGH_RES 又出现了', `${n} 处命中 → §10 那条要重新评估`);
}

// §7 改动影响面 / §9 事实
{
  // 配置副本数量（信息性，不判红）
  const walk = (dir, acc = []) => {
    let es = [];
    try { es = readdirSync(dir); } catch { return acc; }
    for (const e of es) {
      if (e === 'node_modules' || e === '.git' || e === 'tools') continue;
      const p = join(dir, e);
      let st = null; try { st = statSync(p); } catch { continue; }
      if (st.isDirectory()) walk(p, acc);
      else if (e === 'product.config.json') acc.push(p);
    }
    return acc;
  };
  const copies = walk(ROOT).length;
  // 2026-11-21：原来这里写死 copies === 23，文档改了以后会永远输出"文档写 23 份 → 更新 §9"
  // （文档明明已经改成 24）。改成**从 AGENTS.md §9 E12 里读那个数字**再比 —— 自维护，
  // 不用每次改文档都回来同步这个常量。
  const mdE12 = read('AGENTS.md') || '';
  const mE12 = mdE12.match(/全仓有[^0-9]{0,8}(\d+)\s*份/);
  const docCopies = mE12 ? Number(mE12[1]) : null;
  ok('config.copies', `product.config.json 副本 ${copies} 份（§9 E12）`,
    docCopies === null
      ? '§9 E12 里找不到「全仓有 N 份」这个说法 → 补上，或改这里的正则'
      : (docCopies === copies ? '与文档一致' : `文档写 ${docCopies} 份，实际 ${copies} 份 → 更新 §9`));
}

// 版本号纪律（2026-11-21 用户定：版本号跟着发版走，不许提前顶 —— AGENTS §1）
// 判据：仓库 product.config.json 的 version 必须 == 站点 site/versions/index.html 里最高的 v1.0.N。
// 刻意做成"软提示"而不是红：发版中途（先改版本号、后更新站点）本来就会短暂不等。
{
  let vCfg = null;
  try { vCfg = JSON.parse(read('app/product.config.json') || '{}').version || null; } catch { }
  const siteRaw = read('site/versions/index.html') || '';
  const nums = [...siteRaw.matchAll(/v1\.0\.(\d+)/g)].map((m) => Number(m[1]));
  const vPub = nums.length ? '1.0.' + Math.max(...nums) : null;
  const what = '版本号跟着发版走（§1）';
  if (!vCfg || !vPub) {
    bad('version.discipline', what, `读不到版本：仓库=${vCfg} 站点=${vPub}`);
  } else {
    const num = (s) => { const m = /^1\.0\.(\d+)$/.exec(String(s || '')); return m ? Number(m[1]) : null; };
    const a = num(vCfg), b = num(vPub);
    if (a === null || b === null) {
      bad('version.discipline', what, `版本号不是 1.0.N 形式：仓库=${vCfg} 站点=${vPub}`);
    } else if (a === b) {
      ok('version.discipline', what, `未发版：仓库 ${vCfg} == 站点已发布 ${vPub} ✔`);
    } else if (a === b + 1) {
      // 用户 2026-11-21 定的：发版版本 = 已发布最高版 + 1
      ok('version.discipline', what, `准备发版/已发版：仓库 ${vCfg} = 已发布最高 ${vPub} + 1 ✔（发完记得把站点也升上来）`);
    } else if (a > b + 1) {
      ok('version.discipline', what, `⚠ 跳号：仓库 ${vCfg} 比已发布最高 ${vPub} 高 ${a - b} 版 → 只准 +1（§1）`);
    } else {
      ok('version.discipline', what, `⚠ 仓库 ${vCfg} < 站点已发布 ${vPub} → 仓库/生产没跟上`);
    }
  }
}

// 文档自身完整性
{
  const md = read('AGENTS.md');
  if (!md) bad('AGENTS.md', 'AGENTS.md 不存在');
  else {
    const secs = ['## 0.', '## 1.', '## 2.', '## 3.', '## 4.', '## 5.', '## 6.', '## 7.', '## 8.', '## 9.', '## 10.', '## 11.', '## 12.', '## 13.'];
    const missing = secs.filter((s) => !md.includes(s));
    if (missing.length) bad('AGENTS.md', '章节缺失', missing.join(' '));
    else ok('AGENTS.md', `${secs.length} 个必需章节齐全（${md.split('\n').length} 行）`);
    if (!/最后校验|最后审计/.test(md)) bad('AGENTS.md.date', '没有"最后校验日期"标记', '在顶部加一行「最后校验：YYYY-MM-DD（方法：check-agents.mjs）」');
    else ok('AGENTS.md.date', '有校验日期标记');
  }
}

// ─────────────────── 输出 ───────────────────
console.log('');
console.log('AGENTS.md 断言校验  ' + new Date().toLocaleString('zh-CN'));
console.log('─'.repeat(72));
for (const [st, id, what, detail] of rows) {
  if (st === 'PASS' && !VERBOSE) { console.log(`  [PASS] ${what}${detail ? '  — ' + detail : ''}`); continue; }
  console.log(`  [${st}] ${what}${detail ? '  — ' + detail : ''}`);
}
console.log('─'.repeat(72));
const total = rows.length;
console.log(`  结果: ${total - fail}/${total} 一致` + (fail ? `  ❌ ${fail} 项漂移 → 需要更新 AGENTS.md` : '  ✅ 文档与代码一致'));
console.log('');
process.exit(fail ? 1 : 0);
