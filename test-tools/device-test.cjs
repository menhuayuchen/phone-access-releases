// 真机自动化：用 adb 驱动手机跑 P4 用例（后台 2 分钟停流 / 划掉任务 / 恢复），自己判定 PASS/FAIL。
// 前置：手机已开 USB 调试或无线调试（adb devices 能看到）、装的是正式版 App、App 连的是生产地址。
// 用法：
//   node device-test.cjs --case=A            # 后台等 130 秒 → 查 bg-server → 回前台查恢复
//   node device-test.cjs --case=B            # 强杀进程 → 查会话是否清空
//   node device-test.cjs --case=info         # 只打印设备/App 信息
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const arg = (n, d) => { const h = process.argv.find((a) => a.startsWith('--' + n + '=')); return h ? h.slice(n.length + 3) : d; };
// adb 路径：优先 --adb= 参数，其次环境变量 PA_ADB / ADB，最后用本机默认位置。
const ADB = arg('adb', process.env.PA_ADB || process.env.ADB || 'D:/android-toolchain/sdk/platform-tools/adb.exe');
const PKG = arg('pkg', 'com.lightscreen.app');
const ACT = arg('act', PKG + '/.MainActivity');
const WAIT = Number(arg('wait', 130));       // 后台等待秒数（>125 才能等到 120 秒兜底）
const SIDE_PORT = Number(arg('sidecar', 9801));
const PROD = arg('prod', path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess'));
const LOG = path.join(PROD, 'screen-server.log');
const CASES = String(arg('case', 'A')).toUpperCase();

function sh(cmd, timeout = 20000) {
  try {
    return cp.execFileSync(ADB, cmd.split(' '), { encoding: 'utf8', timeout, windowsHide: true }).trim();
  } catch (e) {
    return 'ERR:' + String((e.stdout || '') + (e.stderr || '') || e.message).trim().slice(0, 300);
  }
}
function get(port, p, timeout = 2000) {
  return new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'GET' }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { try { resolve(JSON.parse(b)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null));
    req.setTimeout(timeout, () => { try { req.destroy(); } catch { } resolve(null); });
    req.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString().slice(11, 19);
function logLines() { try { return fs.readFileSync(LOG, 'utf8').split('\n').length; } catch { return 0; } }
function newLines(from) {
  try { return fs.readFileSync(LOG, 'utf8').split('\n').slice(from); } catch { return []; }
}
function sessions() { return get(SIDE_PORT, '/health').then((h) => (h ? h.sessions : -1)); }

const results = [];
function verdict(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log((ok ? '[PASS] ' : '[FAIL] ') + name + (detail ? '  —  ' + detail : ''));
}

(async () => {
  // 0) 设备
  const dev = sh('devices');
  const hasDev = /\n\S+\s+device/.test('\n' + dev) || /^\S+\s+device/m.test(dev);
  console.log('===== adb devices =====\n' + dev);
  if (!hasDev) { console.error('[x] 没有可用设备：先在手机上开「USB 调试」或「无线调试」'); process.exit(2); }

  const model = sh('shell getprop ro.product.model');
  const rel = sh('shell getprop ro.build.version.release');
  const vc = sh('-s ' + sh('devices').split('\n')[1].split(/\s+/)[0] + ' shell dumpsys package ' + PKG + ' | grep versionCode');
  console.log(`设备: ${model}  Android ${rel}`);
  console.log(`App:  ${String(vc).slice(0, 120)}`);
  const s0 = await sessions();
  console.log(`生产侧车 sessions=${s0}  日志行=${logLines()}  时间=${now()}`);
  if (CASES === 'INFO') process.exit(0);

  if (CASES === 'A') {
    // 1) 把 App 拉起来并等画面
    const mark = logLines();
    sh(`shell am start -n ${ACT}`.replace('shell am', 'shell am'));
    await sleep(15000);
    const s1 = await sessions();
    verdict('App 前台 + 会话建立', s1 >= 1, `sessions=${s1}`);
    if (s1 < 1) { console.error('[x] 没有会话，先确认 App 能连上生产画面再跑'); process.exit(3); }

    // 2) 切后台（Home）
    console.log(`${now()} 按 Home …`);
    sh('shell input keyevent KEYCODE_HOME');
    await sleep(3000);
    const bgLines = newLines(mark).filter((l) => l.includes('bg') || l.includes('进后台'));
    verdict('进后台上报（[bg] 进后台）', bgLines.length > 0,
      bgLines.length ? bgLines[bgLines.length - 1].trim().slice(0, 90) : '日志里没看到 [bg] 进后台');

    // 3) 等 120 秒兜底：以「当前会话清零」为准。
    //    踩过：第一条 bg-server 可能是**别的旧会话**到点断的（sid 对不上），拿它当判据会误判 FAIL。
    console.log(`${now()} 等 ${WAIT} 秒（应>120s）…`);
    const t0 = Date.now();
    let hits = [];
    let cleared = false;
    let clearedAt = 0;
    while ((Date.now() - t0) / 1000 < WAIT) {
      await sleep(5000);
      const hs = newLines(mark).filter((l) => l.includes('bg-server'));
      if (hs.length > hits.length) {
        hits = hs;
        console.log(`  ${Math.round((Date.now() - t0) / 1000)}s: ${hs[hs.length - 1].trim().slice(0, 85)}`);
      }
      const s = await sessions();
      if (s === 0) { cleared = true; clearedAt = Math.round((Date.now() - t0) / 1000); break; }
    }
    verdict('120 秒兜底断流（bg-server）', hits.length > 0,
      hits.length ? `${hits.length} 条，最后一条：${hits[hits.length - 1].trim().slice(0, 80)}` : `${WAIT}s 内没看到 bg-server`);
    verdict('断流后会话清零', cleared, cleared ? `${clearedAt}s 时会话已归零` : `sessions 仍未归零（=${await sessions()}）`);

    // 4) 回前台并检查恢复
    console.log(`${now()} 回前台 …`);
    sh(`shell am start -n ${ACT}`);
    await sleep(20000);
    const s3 = await sessions();
    verdict('回前台自动恢复会话', s3 >= 1, `sessions=${s3}`);
  }

  if (CASES === 'B') {
    const mark = logLines();
    sh(`shell am force-stop ${PKG}`);
    console.log(`${now()} 已 force-stop`);
    await sleep(8000);
    const s = await sessions();
    verdict('强杀后会话清空', s === 0, `sessions=${s}（force-stop 不走 onTaskRemoved，属预期）`);
  }

  console.log('\n===== 汇总 =====');
  for (const r of results) console.log((r.ok ? 'PASS  ' : 'FAIL  ') + r.name);
  process.exit(results.every((r) => r.ok) ? 0 : 1);
})();
