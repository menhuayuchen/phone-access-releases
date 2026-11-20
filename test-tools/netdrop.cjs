// netdrop.cjs -- objective "断网恢复" measurement for remote-desktop comparison.
//
// Three corrections over the naive approach (all measured on RMX8899 / Android 16, 2026-11-19):
//  1. Toggling Wi-Fi is NOT a network cut -- with cellular up the session survives
//     (Tailscale and UU both keep going over LTE). This disables Wi-Fi AND mobile data.
//  2. `dumpsys SurfaceFlinger` frame=N is NOT "the picture is moving" -- it advances
//     ~143/s even on a frozen screen. This samples real screen content (screencap MD5).
//  3. A hash change alone is a FALSE POSITIVE: when the app gives up it jumps back to its
//     device list, and that transition "changes the screen" too. Recovery therefore
//     requires BOTH (a) the remote-view activity is in the foreground and (b) content is
//     changing. If it never comes back, the tool reports requiresManual and can drive the
//     manual reconnect itself (--tap=x,y) so the manual recovery time is measured too.
//
// usage:
//   node netdrop.cjs --tag=uu --activity='com.netease.uuremote/com.remote.app.ui.activity.ScreenActivity' \
//        --off-sec=5 --wait-max=45 --tap=440,480
const cp = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const arg = (n, d) => {
  const h = process.argv.find((a) => a.startsWith('--' + n + '='));
  return h ? h.slice(n.length + 3) : d;
};
const ADB = arg('adb', process.env.PA_ADB || process.env.ADB || 'D:/android-toolchain/sdk/platform-tools/adb.exe');
const OFF = Number(arg('off-sec', 5));
const TAG = arg('tag', 'netdrop');
const ACTIVITY = arg('activity', '');
const TAP = arg('tap', '');
const OUT = arg('out', path.join(__dirname, '..', '.p1-avsync', 'netlab', 'runs'));
const WAIT_MAX = Number(arg('wait-max', 45));
const GAP = 400;

const adb = (args, timeout = 25000) => {
  // maxBuffer matters: a live 1080x2354 screencap PNG is ~1.05 MB, which exceeds
  // execFileSync's 1 MB default and used to surface as a swallowed ENOBUFS -> the
  // screen was then judged "not moving". Keep this generous.
  try { return cp.execFileSync(ADB, args, { timeout, windowsHide: true, maxBuffer: 128 * 1024 * 1024 }); } catch { return Buffer.from(''); }
};
const adbStr = (cmd) => adb(['shell', cmd]).toString('utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function shot() {
  const b = adb(['exec-out', 'screencap', '-p']);
  if (!b || b.length < 5000) return { md5: '', size: 0 };
  return { md5: crypto.createHash('md5').update(b).digest('hex'), size: b.length };
}
function focused() {
  const m = /mCurrentFocus=Window\{\S+ \S+ ([^}]+)\}/.exec(adbStr('dumpsys window'));
  return m ? m[1].trim() : '';
}
async function probe() {
  const a = shot();
  await sleep(GAP);
  const b = shot();
  return { md5: b.md5, moving: !!(a.md5 && b.md5 && a.md5 !== b.md5), size: b.size };
}
function savePng(name) {
  const p = path.join(OUT, name);
  try {
    fs.mkdirSync(OUT, { recursive: true });
    cp.execFileSync(ADB, ['exec-out', 'screencap', '-p'], { windowsHide: true, maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', fs.openSync(p, 'w'), 'ignore'] });
  } catch { }
  return p;
}
// `cmd wifi status` wording varies across OEM builds (it reported "?" even while the
// stream was clearly live), so judge reachability by an actual wlan0 IPv4 instead.
const wifiUp = () => /\binet\s+\d+\.\d+\.\d+\.\d+/.test(adbStr('ip -o addr show wlan0'));

(async () => {
  const wifiBefore = /Wifi is connected to "(.+?)"/.exec(adbStr('cmd wifi status'));
  const alive0 = await probe();
  const act0 = focused();
  console.log(`# tag=${TAG} ssid=${wifiBefore ? wifiBefore[1] : '?'} focus=${act0}`);
  console.log(`# 断网前: moving=${alive0.moving} size=${alive0.size}`);

  adbStr('svc wifi disable');
  adbStr('svc data disable');
  await sleep(1500);
  console.log(`# cut verify: wifiConnected=${wifiUp()} mobile_data=${adbStr('settings get global mobile_data').trim()}`);

  await sleep(OFF * 1000);
  const during = await probe();
  console.log(`# 断网中(${OFF}s): moving=${during.moving} focus=${focused()}`);

  adbStr('svc wifi enable');
  adbStr('svc data enable');
  const t0 = Date.now();
  let tNet = null, tFrame = null, leftAt = null;
  while ((Date.now() - t0) / 1000 < WAIT_MAX) {
    if (!tNet && wifiUp()) { tNet = (Date.now() - t0) / 1000; console.log(`# Wi-Fi 关联恢复 @ ${tNet.toFixed(2)}s`); }
    const act = focused();
    if (ACTIVITY && leftAt === null && act && !act.includes(ACTIVITY)) {
      leftAt = (Date.now() - t0) / 1000;
      console.log(`# 已离开远程画面（${act}）@ ${leftAt.toFixed(2)}s`);
    }
    const p = await probe();
    if ((!ACTIVITY || act.includes(ACTIVITY)) && p.moving) {
      tFrame = (Date.now() - t0) / 1000;
      console.log(`# 画面自动恢复流动 @ ${tFrame.toFixed(2)}s`);
      break;
    }
    await sleep(250);
  }

  let autoRecovered = tFrame !== null;
  let manualSec = null;
  if (!autoRecovered) {
    const proof = savePng(`netdrop-${TAG}-before-manual.png`);
    console.log(`# 未自动恢复 -> 需要手动重连；证据截图 ${proof}`);
    if (TAP) {
      const [tx, ty] = TAP.split(',').map(Number);
      const tm = Date.now();
      adbStr(`input tap ${tx} ${ty}`);
      console.log(`# 已手动点 (${tx},${ty}) @ 开始计时`);
      while ((Date.now() - tm) / 1000 < 60) {
        const act = focused();
        const p = await probe();
        if (act.includes('ScreenActivity') && p.moving) {
          manualSec = Math.round(((Date.now() - tm) / 1000) * 100) / 100;
          console.log(`# 手动重连后画面恢复 @ ${manualSec}s`);
          break;
        }
        await sleep(250);
      }
    }
  }

  const png = savePng(`netdrop-${TAG}.png`);
  const out = {
    tag: TAG, offSec: OFF, cutAt: new Date(t0).toISOString(),
    aliveBeforeCut: alive0.moving,
    aliveDuringOutage: during.moving,
    netSec: tNet === null ? null : Math.round(tNet * 100) / 100,
    autoFrameSec: tFrame === null ? null : Math.round(tFrame * 100) / 100,
    autoRecovered,
    leftRemoteViewSec: leftAt === null ? null : Math.round(leftAt * 100) / 100,
    requiresManual: !autoRecovered,
    manualSec,
    screenshot: png,
  };
  console.log(JSON.stringify(out, null, 2));
  try { fs.mkdirSync(OUT, { recursive: true }); } catch { }
  fs.appendFileSync(path.join(OUT, 'netdrop.jsonl'), JSON.stringify(out) + '\n');
})();
