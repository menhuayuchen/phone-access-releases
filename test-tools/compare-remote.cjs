// 远控软件对比采集：轻屏 vs UU远程（或任意别的远控 App）
// 手机端：进程 CPU/内存/最高温度/电量电流/wlan 流量；电脑端：相关进程 CPU 增量 + GPU。
//
// 用法：
//   node compare-remote.cjs --discover            # 先跑这个：列出手机上的远控类包 + 电脑端候选进程
//   node compare-remote.cjs --app=lightscreen --pkg=com.lightscreen.app --sec=60
//   node compare-remote.cjs --app=uu --pkg=<包名> --proc=uu --sec=60
//   （--proc 是电脑端进程名/路径关键字，比如 uuremote）
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

const arg = (n, d) => { const h = process.argv.find((a) => a.startsWith('--' + n + '=')); return h ? h.slice(n.length + 3) : d; };
// adb 路径：优先 --adb= 参数，其次环境变量 PA_ADB / ADB，最后用本机默认位置。
// 换机器时设 `$env:PA_ADB="C:\path\to\adb.exe"` 即可，不用改脚本。
const ADB = arg('adb', process.env.PA_ADB || process.env.ADB || 'D:/android-toolchain/sdk/platform-tools/adb.exe');
const NVSMI = arg('nvsmi', 'nvidia-smi');
const APP = String(arg('app', '')).toLowerCase();
const PKG = arg('pkg', '');
const PROC = String(arg('proc', '')).toLowerCase();
const SEC = Number(arg('sec', 60));
const DISCOVER = process.argv.includes('--discover');
const WAIT_CONNECT = Number(arg('wait-connect', 12));

const OUT = path.join(__dirname, 'runs');
fs.mkdirSync(OUT, { recursive: true });

function adb(args, timeout = 20000) {
  try { return cp.execFileSync(ADB, args, { encoding: 'utf8', timeout, windowsHide: true }).trim(); }
  catch (e) { return 'ERR:' + String((e.stdout || '') + (e.stderr || '') || e.message).slice(0, 200); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ts = () => new Date().toISOString().slice(11, 19);

// ---------- 手机端 ----------
function phoneSnap(pkg) {
  const o = {};
  // 进程 CPU% / 内存：把「主进程 + 所有 :子进程」一起累加，这样两款 App 才可比
  // （UU远程有 com.netease.uuremote:watchdog 之类的子进程，只取主进程会低估它）
  try {
    const t = adb(['shell', 'top', '-b', '-n', '1', '-o', 'PID,%CPU,RES,ARGS']);
    let cpu = 0, resKB = 0, n = 0;
    for (const line of t.split('\n')) {
      const a = line.trim().split(/\s+/);
      if (a.length < 4) continue;
      const args = a.slice(3).join(' ');
      if (args === pkg || args.startsWith(pkg + ':') || args.startsWith(pkg + ' ')) {
        cpu += Number(a[1]) || 0;
        resKB += Number(a[2]) || 0;
        n++;
      }
    }
    if (n > 0) { o.cpuPct = Math.round(cpu); o.resMB = Math.round(resKB / 1024); o.procN = n; }
  } catch { }
  // PSS 内存
  try {
    const m = adb(['shell', 'dumpsys', 'meminfo', pkg]);
    const hit = /TOTAL\s+(\d+)/.exec(m);
    if (hit) o.pssMB = Math.round(Number(hit[1]) / 1024);
  } catch { }
  // 最高温度（多个 thermal zone 取最大）
  try {
    const tz = adb(['shell', 'for f in /sys/class/thermal/thermal_zone*/temp; do cat $f 2>/dev/null; done']);
    const vals = tz.split(/\s+/).map(Number).filter((n) => n > 0 && n < 200000);
    if (vals.length) o.tempC = Math.round(Math.max(...vals) / 1000);
  } catch { }
  // 电量 / 电池温度 / 瞬时电流(uA)
  try {
    const b = adb(['shell', 'dumpsys', 'battery']);
    const g = (k) => { const m = new RegExp(k + ':\\s*(-?\\d+)').exec(b); return m ? Number(m[1]) : null; };
    o.batPct = g('level');
    o.batTempC = (g('temperature') !== null) ? Math.round(g('temperature') / 10) : null;
    o.currentmA = (g('current now') !== null) ? Math.round(g('current now') / 1000) : null;
  } catch { }
  // wlan 累计收发（字节）
  try {
    const nd = adb(['shell', 'cat /proc/net/dev']);
    const w = nd.split('\n').find((l) => l.includes('wlan0'));
    if (w) {
      const p = w.split(':')[1].trim().split(/\s+/);
      o.rxMB = Math.round(Number(p[0]) / 1048576);
      o.txMB = Math.round(Number(p[8]) / 1048576);
    }
  } catch { }
  // 分辨率
  try {
    const wm = adb(['shell', 'wm', 'size']);
    const m = /(\d+)x(\d+)/.exec(wm);
    if (m) o.screen = m[1] + 'x' + m[2];
  } catch { }
  return o;
}

// ---------- 电脑端 ----------
function gpuSnap() {
  try {
    const s = cp.execFileSync(NVSMI, ['--query-gpu=utilization.gpu,utilization.encoder,memory.used,temperature.gpu,power.draw', '--format=csv,noheader'], { encoding: 'utf8', timeout: 10000, windowsHide: true }).trim();
    const p = s.split(',').map((x) => x.trim().replace(/\s*(MiB|W|%)/g, ''));
    return { gpuPct: p[0], encPct: p[1], vramMB: p[2], gpuTempC: p[3], gpuW: p[4] };
  } catch { return {}; }
}

// 电脑端进程快照（按名字/路径关键字过滤）；两次采样算真实 CPU 占用
function pcProcs(matchKey) {
  const all = [];
  const pat = String(matchKey || '').trim() || 'ffmpeg|node';
  // matchKey 直接当 PowerShell 正则用：
  //   轻屏   → PhoneAccess（命中 screen-server/audio/capture/rtc-h264 这几个常驻进程）
  //   UU远程 → GameViewer（它电脑端就是 GameViewer.exe 系列）
  const psCmd = "Get-CimInstance Win32_Process | Where-Object { ($_.Name + ' ' + $_.CommandLine) -match '" + pat.replace(/'/g, "''") + "' } | ForEach-Object { $p=Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue; if($p){ [pscustomobject]@{ pid=$_.ProcessId; name=$_.Name; cpu=$p.CPU; ws=$_.WorkingSetSize; cmd=$_.CommandLine } | ConvertTo-Json -Compress } }";
  try {
    const ps = cp.execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], { encoding: 'utf8', timeout: 25000, windowsHide: true });
    for (const line of ps.split('\n')) {
      const t = line.trim();
      if (!t.startsWith('{')) continue;
      try { all.push(JSON.parse(t)); } catch { }
    }
  } catch { }
  const pick = (k) => all.filter((p) => (k === '' || ((p.name || '') + ' ' + (p.cmd || '')).toLowerCase().includes(k.toLowerCase())));
  return { all, pick };
}

async function measure(sec) {
  const rows = [];
  const t0 = Date.now();
  let prev = null;
  while ((Date.now() - t0) / 1000 < sec) {
    const el = Math.round((Date.now() - t0) / 1000);
    const ph = PKG ? phoneSnap(PKG) : {};
    const pc = pcProcs(PROC || '');
    const mine = PROC ? pc.pick(PROC) : [];
    const cpuNow = mine.reduce((s, p) => s + (Number(p.cpu) || 0), 0);
    const memNow = mine.reduce((s, p) => s + (Number(p.ws) || 0), 0);
    const row = { el, phone: ph, pc: { n: mine.length, cpuPct: cpuNow, memMB: Math.round(memNow / 1048576) }, gpu: gpuSnap() };
    if (prev) {
      const dt = (Date.now() - prev.t) / 1000;
      row.pc.cpuCores = Math.round((cpuNow - prev.cpu) / dt * 100) / 100;   // 这段时间用了几个核
      const pr = prev.phone, cu = ph;
      if (pr.rxMB !== undefined && cu.rxMB !== undefined) {
        row.phone.rxKBps = Math.round((cu.rxMB - pr.rxMB) * 1024 / dt);
        row.phone.txKBps = Math.round((cu.txMB - pr.txMB) * 1024 / dt);
      }
    }
    rows.push(row);
    prev = { t: Date.now(), cpu: cpuNow, phone: ph };
    console.log(`${ts()} [${el}s] 手机 cpu=${ph.cpuPct || '-'}% pss=${ph.pssMB || '-'}MB temp=${ph.tempC || '-'}C` +
      ` bat=${ph.batPct || '-'}%/${ph.currentmA || '-'}mA` +
      ` | 电脑 ${row.pc.n}进程 cpu=${row.pc.cpuCores !== undefined ? row.pc.cpuCores + '核' : '-'} mem=${row.pc.memMB}MB` +
      ` | GPU ${row.gpu.gpuPct || '-'}% enc=${row.gpu.encPct || '-'}% ${row.gpu.gpuW || '-'}W`);
    await sleep(10000);
  }
  return rows;
}

(async () => {
  const dev = adb(['devices']);
  const ok = /\n\S+\s+device/.test('\n' + dev) || /^\S+\s+device/m.test(dev);
  console.log('===== adb =====\n' + dev);
  if (!ok) { console.error('[x] 没有设备：先开 USB 调试（或无线调试）'); process.exit(2); }
  const model = adb(['shell', 'getprop', 'ro.product.model']);
  console.log(`设备: ${model}`);

  if (DISCOVER) {
    console.log('\n===== 手机上的远控类 App =====');
    const pk = adb(['shell', 'pm', 'list', 'packages', '-3']);
    const hit = pk.split('\n').map((l) => l.replace('package:', '').trim())
      .filter((p) => /uu|remote|control|sunlogin|oray|todesk|raylink|teamviewer|anydesk|moonlight|parsec/i.test(p) || p === 'com.lightscreen.app');
    for (const p of hit) {
      const ver = adb(['shell', 'dumpsys', 'package', p]);
      const v = /versionName=(\S+)/.exec(ver);
      const sz = /codePath=(\S+)/.exec(ver);
      console.log(`  ${p}  version=${v ? v[1] : '?'}`);
    }
    console.log('\n===== 电脑端候选进程 =====');
    const pc = pcProcs('');
    for (const p of pc.all) {
      const c = ((p.name || '') + ' ' + (p.cmd || '')).toLowerCase();
      if (/uu|remote|sunlogin|todesk|raylink|parsec|moonlight/.test(c)) console.log(`  ${p.pid}  ${p.name}  ${(p.cmd || '').slice(0, 100)}`);
    }
    console.log('\n下一步：--app=xxx --pkg=<手机包名> --proc=<电脑进程关键字> --sec=60');
    process.exit(0);
  }

  if (!APP || !PKG) { console.error('[x] 缺 --app / --pkg，先跑 --discover'); process.exit(2); }

  // 冷启动计时（--no-restart 时跳过：用于"已经连上了，直接采稳定态"的场景，
  // 比如 UU远程重启后不会自动重连，必须保持当前 ScreenActivity）
  console.log(`\n===== 测试 ${APP} =====`);
  const NO_RESTART = process.argv.includes('--no-restart');
  let launchMs = null;
  if (NO_RESTART) {
    console.log('（--no-restart：沿用当前已连接的画面，不重启 App）');
  } else {
    adb(['shell', 'am', 'force-stop', PKG]);
    await sleep(2000);
    const t0 = Date.now();
    const st = adb(['shell', 'monkey', '-p', PKG, '-c', 'android.intent.category.LAUNCHER', '1']);
    launchMs = Date.now() - t0;
    console.log(`冷启动（monkey）耗时 ≈ ${launchMs} ms`);
  }
  await sleep(WAIT_CONNECT * 1000);

  const rows = await measure(SEC);
  const file = path.join(OUT, `compare-${APP}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify({ app: APP, pkg: PKG, proc: PROC, launchMs, rows }, null, 2), 'utf8');

  // 汇总
  const avg = (f) => { const v = rows.map(f).filter((x) => Number.isFinite(x)); return v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : null; };
  console.log('\n===== 汇总 =====');
  console.log(`  冷启动        : ${launchMs} ms`);
  console.log(`  手机进程 CPU  : ${avg((r) => Number(r.phone.cpuPct))} %`);
  console.log(`  手机内存 PSS  : ${avg((r) => r.phone.pssMB)} MB`);
  console.log(`  手机最高温度  : ${avg((r) => r.phone.tempC)} °C`);
  console.log(`  手机电流      : ${avg((r) => r.phone.currentmA)} mA`);
  console.log(`  下行速率      : ${avg((r) => r.phone.rxKBps)} KB/s`);
  console.log(`  电脑 CPU      : ${avg((r) => r.pc.cpuCores)} 核`);
  console.log(`  电脑进程内存  : ${avg((r) => r.pc.memMB)} MB`);
  console.log(`  GPU 利用率    : ${avg((r) => Number(r.gpu.gpuPct))} %`);
  console.log(`  NVENC 编码    : ${avg((r) => Number(r.gpu.encPct))} %`);
  console.log(`  GPU 功耗      : ${avg((r) => Number(r.gpu.gpuW))} W`);
  console.log(`  GPU 温度      : ${avg((r) => Number(r.gpu.gpuTempC))} °C`);
  console.log(`\n明细: ${file}`);
})();
