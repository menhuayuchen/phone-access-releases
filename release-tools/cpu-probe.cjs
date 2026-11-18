#!/usr/bin/env node
/**
 * 静止 CPU 断言探针（A1 收尾）
 *
 * 为什么需要：路线图 A1 要求"静止 CPU 收尾 —— 补测 + 进体检断言"。
 * AGENTS §2 记录"capture 0.01 核 + server 0.03 核，优于 UU 的 0.10"，
 * 但**没有任何机制防止它回归**（2026-11 就出过"静止 4.53 核"的事故）。
 *
 * 做法：采样 10 秒，对比 capture.exe / nvenc.exe 的 CPU 时间差，换算成"核"。
 * 判据：合计 < 0.15 核（留 4~6 倍余量，避免误报；真回归通常是几倍到几十倍）。
 *
 * 用法：
 *   node release-tools\cpu-probe.cjs            # 人看
 *   node release-tools\cpu-probe.cjs --json     # 机器读（smoke.mjs 用）
 */
const { execFileSync } = require('child_process');

const SECS = 10;
const LIMIT = 0.15;   // 核

function sample() {
  // 单引号包裹，避免 PowerShell 引号地狱；返回 "名字|pid|cpu秒"
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    'Get-Process capture,nvenc | ForEach-Object { "$($_.ProcessName)|$($_.Id)|$($_.CPU)" }',
  ].join('; ');
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8' });
  const map = new Map();
  for (const ln of out.split(/\r?\n/)) {
    const p = ln.trim().split('|');
    if (p.length === 3 && p[0] && Number.isFinite(Number(p[2]))) {
      map.set(p[0] + ':' + p[1], Number(p[2]));
    }
  }
  return map;
}

(function main() {
  const json = process.argv.includes('--json');
  if (!json) { console.log(''); console.log('  静止 CPU 采样（' + SECS + ' 秒）'); console.log('  ' + '-'.repeat(64)); }
  const a = sample();
  if (!a.size) {
    const r = { ok: false, reason: '没找到 capture.exe / nvenc.exe（服务没起？）' };
    if (json) { console.log(JSON.stringify(r)); process.exit(1); }
    console.log('  [FAIL] ' + r.reason); process.exit(1);
  }
  const t0 = Date.now();
  const timer = setTimeout(() => { }, SECS * 1000);
  // 同步 sleep：用 execSync 跑一个空等，避免异步与采样交错
  try { execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'Start-Sleep -Seconds ' + SECS], { stdio: 'ignore' }); } catch { }
  clearTimeout(timer);
  const b = sample();
  const dur = (Date.now() - t0) / 1000;

  const rows = [];
  let total = 0;
  for (const [k, v2] of b) {
    const v1 = a.get(k);
    if (v1 === undefined) continue;
    const cores = (v2 - v1) / dur;      // 1 核 = 100% 单核
    const name = k.split(':')[0];
    rows.push({ name, pid: k.split(':')[1], cores: Number(cores.toFixed(3)) });
    total += cores;
  }
  total = Number(total.toFixed(3));
  const ok = total < LIMIT;
  const r = { ok, total, limit: LIMIT, secs: Number(dur.toFixed(1)), procs: rows };

  if (json) { console.log(JSON.stringify(r)); process.exit(ok ? 0 : 1); }
  for (const p of rows) console.log('  ' + p.name.padEnd(10) + ' pid ' + String(p.pid).padEnd(7) + p.cores + ' 核');
  console.log('  ' + '-'.repeat(64));
  console.log('  合计 = ' + total + ' 核（阈值 ' + LIMIT + '）   ' + (ok ? '[OK] 正常（AGENTS 记录 ≈0.04，UU ≈0.10）' : '[FAIL] 回归了'));
  console.log('');
  process.exit(ok ? 0 : 1);
})();
