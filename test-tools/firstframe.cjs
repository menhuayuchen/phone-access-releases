// firstframe.cjs -- objective "首帧时间" for remote-desktop comparison.
//
// No in-app HUD / no human eyeballing: it samples the real screen and reports
//   tActS  = the remote-view activity reaches the foreground
//   tPicS  = the first screenshot big enough to be an actual desktop picture
//            (a loading / black screen compresses to ~300 KB; a live desktop is ~1.8-1.9 MB)
//   tMoveS = content starts changing between consecutive samples (picture is live)
// All times are seconds from the command that started the attempt.
//
// usage:
//   node firstframe.cjs --tag=ls --activity='com.lightscreen.app/com.lightscreen.app.MainActivity' --launch=com.lightscreen.app
//   node firstframe.cjs --tag=uu --activity='com.netease.uuremote/com.remote.app.ui.activity.ScreenActivity' --tap=440,480
const cp = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const arg = (n, d) => {
  const h = process.argv.find((a) => a.startsWith('--' + n + '='));
  return h ? h.slice(n.length + 3) : d;
};
const ADB = arg('adb', process.env.PA_ADB || process.env.ADB || 'D:/android-toolchain/sdk/platform-tools/adb.exe');
const TAG = arg('tag', 'ff');
const ACTIVITY = arg('activity', '');
const LAUNCH = arg('launch', '');
const TAP = arg('tap', '');
const MAX = Number(arg('wait-max', 45));
const OUT = arg('out', path.join(__dirname, '..', '.p1-avsync', 'netlab', 'runs'));
const PIC = Number(arg('pic-bytes', 600000)); // >= this => a real picture is on screen

const adb = (args, timeout = 25000) => {
  try { return cp.execFileSync(ADB, args, { timeout, windowsHide: true, maxBuffer: 128 * 1024 * 1024 }); } catch { return Buffer.from(''); }
};
const adbStr = (c) => adb(['shell', c]).toString('utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = () => {
  const b = adb(['exec-out', 'screencap', '-p']);
  return b && b.length > 5000 ? { md5: crypto.createHash('md5').update(b).digest('hex'), size: b.length } : { md5: '', size: 0 };
};
const focused = () => { const m = /mCurrentFocus=Window\{\S+ \S+ ([^}]+)\}/.exec(adbStr('dumpsys window')); return m ? m[1].trim() : ''; };

(async () => {
  const t0 = Date.now();
  let tAct = null, tPic = null, tMove = null, prev = null, picShot = null;

  if (LAUNCH) { adbStr(`am force-stop ${LAUNCH}`); await sleep(500); adbStr(`monkey -p ${LAUNCH} -c android.intent.category.LAUNCHER 1`); }
  if (TAP) { const [x, y] = TAP.split(',').map(Number); adbStr(`input tap ${x} ${y}`); }

  while ((Date.now() - t0) / 1000 < MAX) {
    const f = focused();
    const s = shot();
    const el = (Date.now() - t0) / 1000;
    if (!tAct && ACTIVITY && f.includes(ACTIVITY)) { tAct = el; console.log(`# 远程画面 Activity 出现 @ ${tAct.toFixed(2)}s`); }
    if (!tPic && s.size >= PIC) { tPic = el; picShot = s; console.log(`# 画面出现(size=${s.size}) @ ${tPic.toFixed(2)}s`); }
    if (tPic && prev && prev.md5 && s.md5 && s.md5 !== prev.md5) { tMove = el; console.log(`# 画面开始变化 @ ${tMove.toFixed(2)}s`); break; }
    prev = s;
    await sleep(120);
  }

  const out = {
    tag: TAG, activity: ACTIVITY || null, launched: LAUNCH || null, tapped: TAP || null,
    tActS: tAct === null ? null : Math.round(tAct * 100) / 100,
    tPicS: tPic === null ? null : Math.round(tPic * 100) / 100,
    tMoveS: tMove === null ? null : Math.round(tMove * 100) / 100,
    endedAt: new Date().toISOString(),
  };
  console.log(JSON.stringify(out, null, 2));
  try { fs.mkdirSync(OUT, { recursive: true }); } catch { }
  fs.appendFileSync(path.join(OUT, 'firstframe.jsonl'), JSON.stringify(out) + '\n');
  void picShot;
})();
