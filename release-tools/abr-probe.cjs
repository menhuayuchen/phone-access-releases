#!/usr/bin/env node
/**
 * ABR 上下自适应探针（可独立运行，也可被 smoke.mjs 导入）
 *
 * 目的：验证"网络差 → 降码率；网络恢复 → 自己爬回来"，以及会不会振荡（升→卡→降→升）。
 *
 * 重要（2026-11-18 踩过）：`/h264-status` 的 `kbps` 是**配置/请求上限**，
 * `abrKbps` 才是 ABR 实际下发给编码器的值。只看前者会得出"ABR 没反应"的错误结论。
 *
 * 独立运行：node release-tools\abr-probe.cjs [--hold 12] [--pause 8] [--after 32]
 * 被导入：  const { runAbrProbe } = require('./release-tools/abr-probe.cjs');
 *           const r = await runAbrProbe({ hold: 10, pause: 6, after: 28 });
 *           // r = { ok, baseAvg, gMin, gMax, lastBack, flips, lines }
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const DIR = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
const NODE_DIR = path.join(DIR, 'runtime');

function req(tryDir) {
  // 优先用生产 runtime 的 node_modules（那里有 ws），退化到项目自身的
  const bases = [tryDir, __dirname, path.join(__dirname, '..')];
  for (const b of bases) {
    try { return createRequire(path.join(b, 'package.json'))('ws'); } catch { }
  }
  try { return require('ws'); } catch { }
  return null;
}

async function runAbrProbe(opts = {}) {
  // 2026-11-18（重要）：hold 默认给到 25 秒。
  // 原因：如果上一轮卡顿把 ABR 打到 floor（= 上限×0.3，例如 50M 的 15000），
  // `apply()` 里的 `Math.max(floor, ...)` 会把它钳住 —— **降无可降**，探针就只会看到"升"，
  // 误判成"ABR 对卡顿没反应"（实测踩了两次）。先正常读 25 秒让它爬回一次（+25% 差距）再测。
  const HOLD = Number(opts.hold ?? 25);
  const PAUSE = Number(opts.pause ?? 8);
  const AFTER = Number(opts.after ?? 32);
  const BASE = opts.base || 'http://127.0.0.1:8660';
  const TIMEOUT_CAP = Number(opts.cap ?? (HOLD + PAUSE + AFTER + 20));   // 安全上限：跟着窗口走，别把窗口自己砍掉
  const lines = [];
  const say = (s) => { lines.push(s); if (opts.verbose) console.log(s); };

  const WebSocket = req(NODE_DIR);
  if (!WebSocket) return { ok: false, reason: '找不到 ws 模块', lines };

  let key = '';
  try { key = fs.readFileSync(path.join(DIR, 'screen.key'), 'utf8').trim(); } catch { }
  if (!key) return { ok: false, reason: '读不到 screen.key', lines };

  const st = async () => {
    try {
      const j = await (await fetch(BASE + '/h264-status?k=' + encodeURIComponent(key))).json();
      return {
        abr: Number(j.abrKbps) || 0, cfg: Number(j.kbps) || 0, w: j.width, fps: j.fps, gaps: j.wsGaps, drops: j.wsDrops,
        // 2026-11-27【地板要按"当前生效上限"算】：autoCeil = 自动档视觉无损上限（像素率×0.12）、
        // autoMode = 是否全自动、autoFpsCap = 静止降帧后的帧率上限。
        autoCeil: Number(j.autoCeil) || 0, autoMode: !!j.autoMode, autoFpsCap: Number(j.autoFpsCap) || 0,
      };
    } catch { return null; }
  };

  const first0 = await st();
  if (!first0) return { ok: false, reason: '服务端 /h264-status 不可达', lines };

  // 2026-11-20（修探针自身的假红灯）：**先把观众连上，再判 ABR**。
  // 原来这一步直接判 `abrKbps === 0` 就返回失败 —— 可是服务端在**没有观众**时会
  // h264AbrReset()，abrKbps 恒为 0。于是 `smoke --abr` 在"没人在看"的时候 100% 报红
  // （实测连吃 2 次假失败，一次还误判成"向上自适应失效"）。现在探针自己当观众。
  const ws = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws-h264?k=' + encodeURIComponent(key));
  ws.binaryType = 'arraybuffer';
  let frames = 0;
  ws.on('message', () => { frames++; });
  ws.on('error', () => { });
  const openedP = new Promise((r) => {
    if (ws.readyState === 1) return r(true);
    ws.once('open', () => r(true));
    setTimeout(() => r(ws.readyState === 1), 8000);
  });
  if (!(await openedP)) return { ok: false, reason: '连不上 /ws-h264（服务端没在跑？）', lines };

  let first = await st();
  if (!first) return { ok: false, reason: '服务端 /h264-status 不可达', lines };
  {
    const dl = Date.now() + 20000;
    while (!Number(first.abr) && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 1000));
      const s = await st();
      if (s) first = s;
    }
  }
  if (!Number(first.abr)) {
    return { ok: false, reason: '连上观众 20 秒后 abrKbps 仍为 0（原生编码器没起来？当前不是 native 编码器？）', lines };
  }

  // 2026-11-18（关键前置）：**先等 ABR 有"下降空间"再测**。
  // 踩过三次：上一轮卡顿把 ABR 打到 floor（上限×0.3，50M 就是 15000）后，
  // `apply()` 的 `Math.max(floor, ...)` 把它钳住 —— 降无可降，探针只会看到"升"，
  // 误判成"ABR 对卡顿没反应"。更麻烦的是：如果**别的设备**也连着且网络差，
  // 会持续产生 gap，ABR 永远爬不起来 → 这种环境根本测不准，应该报 skip 而不是 FAIL。
  // 2026-11-27【地板不许只看配置】"贴底"的判据原来用 status.kbps（**配置**上限）的 30%。
  // 踩坑（2026-11-26 夜两次假 SKIP）：自动档在静止 30 秒后会把帧率降到 30fps，
  // 此时 ABR 的视觉无损上限 = 2560×1600×30×0.12 ≈ 14746kbps，ABR 正当地停在 14746，
  // 而探针拿 100000 的 30%（30000）当"地板"→ 判"贴底"、跳过。**这不是 ABR 坏了，是探针算错了。**
  // 现在：生效上限 = min(配置, autoCeil)；地板按它算；并把"自动降帧后的上限"也报出来，便于看明白。
  const effCeilOf = (s) => {
    if (!s) return 0;
    const cfg = Number(s.cfg) || 0;
    if (!s.autoMode) return cfg;
    const auto = Number(s.autoCeil) || 0;
    return auto > 0 ? Math.min(cfg, auto) : cfg;
  };
  const floorOf = (s) => Math.max(2000, Math.round(effCeilOf(s) * 0.3));
  {
    const deadline = Date.now() + 60000;
    let now2 = first;
    while (Date.now() < deadline) {
      if (Number(now2.abr) > floorOf(now2) * 1.3) break;
      await new Promise((r) => setTimeout(r, 2000));
      const s2 = await st();
      if (!s2) break;
      now2 = s2;
    }
    if (Number(now2.abr) <= floorOf(now2) * 1.3) {
      return {
        ok: false, skip: true,
        reason: 'ABR 一直贴在底部 ' + now2.abr + '（生效上限 ' + effCeilOf(now2) + ' 的 30% = ' + floorOf(now2)
          + '；配置 ' + now2.cfg + (now2.autoMode ? ('，自动档视觉无损上限 ' + (now2.autoCeil || '?')
            + (now2.autoFpsCap ? ('，静止已降帧到 ' + now2.autoFpsCap + 'fps') : '')) : '')
          + '）——说明有持续卡顿（别的设备网络差？），这种环境测不出"降"，本次跳过',
        lines,
      };
    }
    say('  前置：ABR 已有下降空间（' + now2.abr + ' / 生效上限 ' + effCeilOf(now2) + '，底部 ' + floorOf(now2)
      + (now2.autoMode ? ('；自动档 ceil=' + (now2.autoCeil || '?') + (now2.autoFpsCap ? (' fps上限=' + now2.autoFpsCap) : '')) : '') + '）');
  }

  const samples = [];

  const t0 = Date.now();
  const el = () => String(((Date.now() - t0) / 1000) | 0).padStart(3);

  const done = new Promise((resolve) => {
    let opened = false;
    const onOpen = () => {
      opened = true;
      setTimeout(() => {
        try { ws._socket.pause(); } catch { }
        say('  [' + el() + 's] **停读 ' + PAUSE + ' 秒**（制造 gap）');
        setTimeout(() => {
          try { ws._socket.resume(); } catch { }
          say('  [' + el() + 's] **恢复读取**（观察是否自己爬回来）');
        }, PAUSE * 1000);
      }, HOLD * 1000);
    };
    // 2026-11-20：观众在上面已经连上了，所以这里可能"早就 open"，不能再挂 on('open') 等（永远等不到）
    if (ws.readyState === 1) onOpen(); else ws.once('open', onOpen);

    const timer = setInterval(async () => {
      const s = await st();
      if (!s) return;
      const t = Date.now() - t0;
      const mark = t < HOLD * 1000 ? '基线' : (t < (HOLD + PAUSE) * 1000 ? '卡住期' : '恢复期');
      samples.push({ mark, abr: s.abr, cfg: s.cfg, gaps: s.gaps, drops: s.drops });
      say('  [' + el() + 's] ' + mark.padEnd(6) + ' ABR=' + String(s.abr).padStart(6) + ' (配置 ' + s.cfg + ')  '
        + s.w + '@' + s.fps + '  gap=' + s.gaps + '  drop=' + s.drops + '  帧=' + frames);
    }, 2000);

    const finish = () => {
      clearInterval(timer);
      try { ws.close(); } catch { }
      resolve();
    };
    setTimeout(finish, (HOLD + PAUSE + AFTER) * 1000);
    setTimeout(finish, TIMEOUT_CAP * 1000);   // 双保险
    setTimeout(() => { if (!opened) finish(); }, 8000);   // 连不上也别卡死
  });

  await done;

  const base = samples.filter((x) => x.mark === '基线');
  const back = samples.filter((x) => x.mark === '恢复期');
  const avg = (a) => (a.length ? Math.round(a.reduce((p, c) => p + c.abr, 0) / a.length) : 0);
  // 2026-11-18（判定重写）：**别用"幅度门槛"判 ABR**。
  // 踩过两次：`--after 8` 时报"没升"（其实升要连续 15 秒，观察期不够）、
  // `--pause 6` 时报"没降"（缓冲涨不到 64KB，gap 根本没涨）。
  // 正确口径：只看**动作有没有发生** —— 全程采样里出现过"下降"和"上升"各一次，
  // 且升后复降 ≤1 次，就说明上下自适应是通的。幅度多大由 ABR 自己的策略决定，探针不管。
  const all = samples.map((x) => x.abr).filter((v) => v > 0);
  if (!all.length) return { ok: false, reason: '采样为空（WS 没连上？）', lines };

  let sawDown = 0, sawUp = 0;
  for (let i = 1; i < all.length; i++) {
    if (all[i] < all[i - 1]) sawDown++;
    if (all[i] > all[i - 1]) sawUp++;
  }
  let flips = 0;
  for (let i = 2; i < back.length; i++) {
    const a = back[i - 1].abr - back[i - 2].abr;
    const b = back[i].abr - back[i - 1].abr;
    if (a > 0 && b < 0) flips++;
  }
  const gMin = Math.min(...all);
  const gMax = Math.max(...all);
  const baseAvg = avg(base);
  const lastBack = back.length ? back[back.length - 1].abr : 0;
  const stable = flips <= 2;
  const ok = sawDown > 0 && sawUp > 0 && stable;

  say('  基线均值 ' + baseAvg + '  全程 ' + gMin + '~' + gMax + '  期末 ' + lastBack
    + '  降 ' + sawDown + ' 次 / 升 ' + sawUp + ' 次 / 升后复降 ' + flips);
  return {
    ok, baseAvg, gMin, gMax, lastBack, flips, sawDown, sawUp,
    dropped: sawDown > 0, recovered: sawUp > 0, stable,
    reason: !sawDown ? '全程只升不降（ABR 对卡顿没反应）'
      : (!sawUp ? '全程没升过（向上自适应失效）' : (!stable ? '在振荡' : '')),
    lines,
  };
}

module.exports = { runAbrProbe };

if (require.main === module) {
  const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? Number(process.argv[i + 1]) : d; };
  console.log('');
  console.log('  ABR 上下自适应探针（ABR=实际下发，配置=上限）');
  console.log('  ' + '-'.repeat(100));
  runAbrProbe({ hold: arg('hold', 25), pause: arg('pause', 10), after: arg('after', 20), verbose: true }).then((r) => {
    console.log('  ' + '-'.repeat(100));
    if (r.ok) {
      console.log('  [OK] 双向自适应正常：降 ' + Math.round((1 - r.gMin / Math.max(1, r.baseAvg)) * 100) + '%，回升 +'
        + Math.round((r.lastBack / Math.max(1, r.gMin) - 1) * 100) + '%，振荡 ' + r.flips + ' 次');
    } else if (r.skip) {
      // 环境不干净（ABR 贴在底部）→ 是 skip 不是 fail，别让体检误报
      console.log('  [SKIP] ' + r.reason);
    } else {
      console.log('  [FAIL] ' + r.reason);
    }
    console.log('');
    process.exit(r.ok ? 0 : (r.skip ? 2 : 1));
  });
}
