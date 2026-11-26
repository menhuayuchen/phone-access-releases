#!/usr/bin/env node
/**
 * 静止 CPU 断言探针（A1 收尾）
 *
 * 为什么需要：路线图 A1 要求"静止 CPU 收尾 —— 补测 + 进体检断言"。
 * AGENTS §2 记录"capture 0.01 核 + server 0.03 核，优于 UU 的 0.10"，
 * 但**没有任何机制防止它回归**（2026-11 就出过"静止 4.53 核"的事故）。
 *
 * 做法：采样 10 秒，对比 capture / nvenc / mf-dual 的 CPU 时间差，换算成"核"。
 * 判据：合计 < 0.15 核（留 4~6 倍余量，避免误报；真回归通常是几倍到几十倍）。
 *
 * 2026-11-21 修：原来写死 `Get-Process capture,nvenc` —— 混合显卡（Optimus）下编码器是
 * mf-dual.exe、根本没有 nvenc 进程，PowerShell 找不到进程会**返回退出码 1**，
 * execFileSync 于是抛异常 → smoke 的 --cpu 直接报"CPU 探针失败"（假红）。
 * 现在按名字逐个取（SilentlyContinue）+ 收尾 `exit 0`，并把 mf-dual 算进去。
 *
 * 用法：
 *   node release-tools\cpu-probe.cjs            # 人看
 *   node release-tools\cpu-probe.cjs --json     # 机器读（smoke.mjs 用）
 */
const { execFileSync } = require('child_process');

const SECS = 10;
const LIMIT = 0.15;   // 核（capture / server 等"非编码"部分）
const MF_LIMIT = 0.60; // 核（mf-dual 核显硬编码开销；实测 0.235@1728x1080@90、0.34@2368x1480@90）

function sample() {
  // 单引号包裹，避免 PowerShell 引号地狱；返回 "名字|pid|cpu秒"
  // 逐个名字取进程：**不能用 `Get-Process a,b`** —— 只要有一个名字不存在，PowerShell 就 exit 1。
  const ps = [
    "$ErrorActionPreference='SilentlyContinue'",
    "foreach ($n in @('capture','nvenc','mf-dual')) { Get-Process -Name $n -ErrorAction SilentlyContinue | ForEach-Object { \"$($_.ProcessName)|$($_.Id)|$($_.CPU)\" } }",
    'exit 0',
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
  // 2026-11-21：**阈值按后端分开**。nvnec 把编码全丢给 GPU，CPU 只要喂帧；mf（核显硬编）
  // 还得把 NV12 回读到系统内存，本身就要 0.2~0.35 核 —— 用 nvenc 的 0.15 去卡它只会假红。
  // 实测（本机 8945HX + Radeon 610M，2026-11-21 混合模式）：1728x1080@90 = 0.235 核；
  // 2368x1480@90 = 0.34 核（2026-11-20）。所以 mf 单独给 0.60 上限（仍比"静止 4.53 核"低 7 倍），
  // 其余进程（capture / server）继续按 0.15 卡。
  const mfRow = rows.find((x) => x.name === 'mf-dual');
  const capRow = rows.find((x) => x.name === 'capture');
  const mfCores = mfRow ? mfRow.cores : 0;
  // 2026-11-26【审出的假红】：mf 模式下抓屏是 **capture.exe 经命名管道把整帧喂给 mf-dual**，
  // 2560×1600 时这份拷贝实测 0.24~0.26 核（nvenc 零拷贝路径下它是 0.003）。
  // 拿"其它进程 0.15"去卡它必然假红 —— mf 在跑时把 capture 一并算进 mf 的 0.6 预算。
  const pipeCores = mfRow && capRow ? capRow.cores : 0;
  const otherTotal = Number((total - mfCores - pipeCores).toFixed(3));
  const okOther = otherTotal < LIMIT;
  const okMf = !mfRow || (mfCores + pipeCores) < MF_LIMIT;
  const ok = okOther && okMf;
  const r = {
    ok, total, otherTotal, limit: LIMIT,
    mf: mfRow ? { cores: mfCores, limit: MF_LIMIT } : null,
    secs: Number(dur.toFixed(1)), procs: rows,
  };

  if (json) { console.log(JSON.stringify(r)); process.exit(ok ? 0 : 1); }
  for (const p of rows) console.log('  ' + p.name.padEnd(10) + ' pid ' + String(p.pid).padEnd(7) + p.cores + ' 核');
  console.log('  ' + '-'.repeat(64));
  if (mfRow) {
    console.log('  合计 = ' + total + ' 核   其中 mf 编码 = ' + mfCores + ' 核 + capture 喂帧 ' + pipeCores + ' 核（上限 ' + MF_LIMIT
      + '）  其它 = ' + otherTotal + ' 核（阈值 ' + LIMIT + '）');
    console.log('  ' + (ok ? '[OK] 正常（mf 是核显硬编 + 一次 NV12 回读，本来就比 NVENC 费 CPU；实测 0.24~0.34 核）'
      : ('[FAIL] ' + (!okMf ? 'mf 编码 CPU 超过 ' + MF_LIMIT + ' 核' : '其它进程 CPU 超过 ' + LIMIT + ' 核'))));
  } else {
    console.log('  合计 = ' + total + ' 核（阈值 ' + LIMIT + '）   ' + (ok ? '[OK] 正常（AGENTS 记录 ≈0.04，UU ≈0.10）' : '[FAIL] 回归了'));
  }
  console.log('');
  process.exit(ok ? 0 : 1);
})();
