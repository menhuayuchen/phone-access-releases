#!/usr/bin/env node
/**
 * tier-lab.cjs —— "带宽不够时该降分辨率还是该掉帧" 的判定台架
 *
 * 背景：极弱链路（≤5M）上，2560 宽 + 4M 码率 = 0.008 bpp（马赛克）。
 *   降码率已经到头了，唯一还能动的是"少发点像素"或"少发点帧"。
 *   但哪个体验更好不能靠感觉，这里给两个客观读数：
 *     · 清晰度代理 = bpp = 码率 / (宽 × 高 × 帧率)     —— 同码率下 bpp 越高越清楚
 *     · 流畅度代理 = 客户端**帧到达空档 p95/max**      —— 越小越跟手（比服务端 gap 更接近人眼）
 *
 * 安全设计（**不许出 bug**）：
 *   1. 全程 /h264-quality 带 `persist:false` → **不写 product.config.json**（服务端只重置 ABR）；
 *   2. 档位在**观众连上之前**就设好 → 不触发"会话中途重建编码器"（那是黑屏高发区）；
 *   3. 每档跑完先断开观众、再换下一档；
 *   4. finally 里**一定恢复**原始档位，并回读 /h264-status 校验；
 *   5. 任何一步失败立刻中止 + 恢复，不留半路状态。
 *
 * 用法：
 *   node release-tools\tier-lab.cjs --kbps 5000 --secs 60
 *   node release-tools\tier-lab.cjs --kbps 5000 --secs 60 --tiers "2560x1600@120,1920x1200@60,1280x800@60"
 */
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const arg = (n, d) => { const i = process.argv.indexOf('--' + n); return i > 0 ? process.argv[i + 1] : d; };

const PROD = path.join(process.env.LOCALAPPDATA, 'PhoneAccess');
const BASE = arg('base', 'http://127.0.0.1:8660');
const BU = new URL(BASE);
const KBPS = Math.max(0, Number(arg('kbps', 5000)));
const SECS = Number(arg('secs', 60));
const PORT = Number(arg('port', 8673));
const TIERS = String(arg('tiers', '2560x1600@120,2560x1600@30,1920x1200@60,1280x800@60'))
  .split(',').map((s) => {
    const m = /^(\d+)x(\d+)@(\d+)$/.exec(s.trim());
    return m ? { w: Number(m[1]), h: Number(m[2]), fps: Number(m[3]), raw: s.trim() } : null;
  }).filter(Boolean);

// 2026-11-20（修）：换档时"码率上限"必须用**现场读到的原值**，不能写死 100000 ——
// 否则在 kbps 配成 50000 的机器上，测试期间会被临时抬到 100M，恢复时才降回来（制造假象）。
let ORIG_KBPS = 100000;
const KEY = fs.readFileSync(path.join(PROD, 'screen.key'), 'utf8').trim();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (em, ev) => new Promise((r) => em.once(ev, r));

function loadWs() {
  for (const b of [path.join(PROD, 'runtime'), __dirname, path.join(__dirname, '..')]) {
    try { return createRequire(path.join(b, 'package.json'))('ws'); } catch { }
  }
  return null;
}
const WebSocket = loadWs();

async function status() {
  const r = await fetch(BASE + '/h264-status?k=' + encodeURIComponent(KEY));
  return r.json();
}
async function setTier(w, fps, kbps) {
  const r = await fetch(BASE + '/h264-quality?k=' + encodeURIComponent(KEY), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ width: w, fps, kbps, auto: false, persist: false }),
  });
  const j = await r.json().catch(() => ({}));
  return j;
}

// ── 令牌桶（所有连接共用一个桶 = 总带宽不足）──
let rate = 0, credit = 0, last = Date.now();
function setRate(k) { rate = Math.max(0, k); credit = 0; last = Date.now(); }
function take(n) {
  return new Promise((res) => {
    const tick = () => {
      if (rate <= 0) return res(n);
      const now = Date.now();
      credit += ((now - last) / 1000) * (rate * 1024 / 8);
      last = now;
      const cap = (rate * 1024 / 8) * 0.2;
      if (credit > cap) credit = cap;
      if (credit >= 1) { const a = Math.min(n, Math.floor(credit)); credit -= a; return res(a); }
      setTimeout(tick, 4);
    };
    tick();
  });
}
let bytesDown = 0;
let srv = null;
function startProxy() {
  srv = net.createServer((cli) => {
    cli.setNoDelay(true);
    const up = net.connect(Number(BU.port || 80), BU.hostname);
    up.setNoDelay(true);
    const pump = async (s, d, down) => {
      try {
        for await (const chunk of s) {
          let off = 0;
          while (off < chunk.length) {
            const a = await take(chunk.length - off);
            if (!a) continue;
            const ok = d.write(chunk.subarray(off, off + a));
            off += a;
            if (down) bytesDown += a;
            if (!ok) await once(d, 'drain');
          }
        }
        try { d.end(); } catch { }
      } catch { try { d.destroy(); } catch { } }
    };
    pump(cli, up, false); pump(up, cli, true);
    cli.on('error', () => { try { up.destroy(); } catch { } });
    up.on('error', () => { try { cli.destroy(); } catch { } });
    cli.on('close', () => { try { up.destroy(); } catch { } });
    up.on('close', () => { try { cli.destroy(); } catch { } });
  });
  return new Promise((res) => srv.listen(PORT, '127.0.0.1', () => res()));
}

function pct(arr, p) {
  if (!arr.length) return 0;
  const a = [...arr].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(a.length * p))];
}

async function runTier(tier) {
  // 1) 先设档（此刻没有观众 → 不会中途重建）
  const setRes = await setTier(tier.w, tier.fps, ORIG_KBPS);
  await sleep(1500);
  const st0 = await status();

  // 2) 限速
  setRate(KBPS);
  await sleep(300);

  // 3) 连观众并测量
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + '/ws-h264?k=' + encodeURIComponent(KEY));
  ws.binaryType = 'arraybuffer';
  let frames = 0;
  const stamps = [];
  ws.on('message', () => { frames++; stamps.push(Date.now()); });
  ws.on('error', () => { });
  await new Promise((r) => { if (ws.readyState === 1) return r(); ws.once('open', r); setTimeout(r, 8000); });

  const b0 = bytesDown, t0 = Date.now();
  const s0 = await status();
  while (Date.now() - t0 < SECS * 1000) await sleep(1000);
  const dur = (Date.now() - t0) / 1000;
  const mbps = ((bytesDown - b0) * 8) / 1e6 / dur;
  const s1 = await status();
  try { ws.close(); } catch { }
  setRate(0);
  await sleep(1500);

  // 4) 到达空档：相邻帧间隔（只取后半段，避开收敛期）
  //    注意：不同帧率的"理想间隔"不同（120fps≈8.3ms / 60fps≈16.7ms / 30fps≈33.3ms），
  //    直接比间隔会被帧率本身带偏。所以报**超时量 stall = max(0, 间隔 - 理想间隔)**：
  //    stall=0 表示"一帧没迟到"，这才是跨档位可比的"卡不卡"。
  const ideal = 1000 / Math.max(1, tier.fps);
  const tail = stamps.filter((t) => t > t0 + (SECS * 1000) / 2);
  const gaps = [], stalls = [];
  for (let i = 1; i < tail.length; i++) {
    const g = tail[i] - tail[i - 1];
    gaps.push(g);
    stalls.push(Math.max(0, g - ideal));
  }

  const bpp = (mbps * 1e6) / Math.max(1, tier.w * tier.h * tier.fps);
  return {
    tier: tier.raw, setOk: setRes && setRes.ok !== false,
    live: (st0 && st0.width) + 'x' + (st0 && st0.height) + '@' + (st0 && st0.fps),
    mbps: +mbps.toFixed(2),
    fpsOut: +(tail.length / (dur / 2)).toFixed(1),
    stallP50: pct(stalls, 0.5), stallP95: pct(stalls, 0.95), stallMax: stalls.length ? Math.max(...stalls) : 0,
    gapP95: pct(gaps, 0.95),
    drops: s0 && s1 ? (Number(s1.wsDrops) - Number(s0.wsDrops)) : 0,
    abr: s1 && s1.abrKbps ? Number(s1.abrKbps) : 0,
    bpp: +bpp.toFixed(5),
  };
}

(async () => {
  console.log('');
  console.log('  档位判定台架  ' + new Date().toLocaleString('zh-CN'));
  console.log('  限速 ' + (KBPS / 1000) + 'Mbps，每档 ' + SECS + 's（只统计后半段到达空档）');
  console.log('  ' + '-'.repeat(110));

  const orig = await status();
  const OW = Number(orig.width) || 2560, OF = Number(orig.fps) || 120, OK = Number(orig.kbps) || 100000;
  ORIG_KBPS = OK;   // 换档时沿用现场的码率上限（不要写死）
  console.log('  原始档位 ' + OW + 'x' + orig.height + '@' + OF + ' 上限 ' + OK + '（结束时一定恢复）');
  console.log('  ' + '-'.repeat(110));

  const rows = [];
  try {
    await startProxy();
    for (const t of TIERS) {
      const r = await runTier(t);
      rows.push(r);
      console.log('  ' + r.tier.padEnd(16)
        + ' 实测 ' + String(r.mbps).padStart(6) + 'M'
        + '  输出 ' + String(r.fpsOut).padStart(5) + 'fps'
        + '  超时 p50/p95/max ' + String(r.stallP50).padStart(4) + '/' + String(r.stallP95).padStart(4) + '/' + String(r.stallMax).padStart(4) + 'ms'
        + '  间隔p95 ' + String(r.gapP95).padStart(4) + 'ms'
        + '  丢帧 ' + String(r.drops).padStart(4)
        + '  bpp ' + String(r.bpp).padStart(7)
        + (r.setOk ? '' : '  ⚠改档回包异常'));
    }
  } finally {
    setRate(0);
    for (let i = 0; i < 3; i++) {
      const r = await setTier(OW, OF, OK);
      await sleep(800);
      const chk = await status();
      if (Number(chk.width) === OW && Number(chk.fps) === OF) { console.log('  ✔ 已恢复原始档位 ' + OW + 'x' + chk.height + '@' + OF); break; }
      if (i === 2) console.log('  ⚠ 恢复失败！请手工回设 ' + OW + 'x' + OF);
    }
    try { if (srv) srv.close(); } catch { }
  }

  console.log('  ' + '-'.repeat(110));
  // 判定：清晰度看 bpp（越大越清楚），流畅度看 p95 空档（越小越跟手）
  if (rows.length >= 2) {
    const bestBpp = rows.reduce((a, b) => (a.bpp >= b.bpp ? a : b));
    const bestSmooth = rows.reduce((a, b) => (a.stallP95 <= b.stallP95 ? a : b));
    console.log('  最清楚：' + bestBpp.tier + '（bpp ' + bestBpp.bpp + '）');
    console.log('  最跟手：' + bestSmooth.tier + '（帧超时 p95 ' + bestSmooth.stallP95 + 'ms）');
    for (const r of rows) {
      const crush = Math.round((r.bpp / bestBpp.bpp) * 100);
      console.log('    ' + r.tier.padEnd(16) + ' 清晰度 ' + String(crush).padStart(3) + '% (相对最清楚)'
        + '  流畅度 超时p95 ' + String(r.stallP95).padStart(4) + 'ms  输出 ' + r.fpsOut + 'fps'
        + '  丢帧 ' + r.drops);
    }
  }
  console.log('  ' + '-'.repeat(110));
  try {
    const f = path.join(__dirname, '..', '.backups', 'tier-lab-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(f, JSON.stringify({ at: new Date().toISOString(), kbps: KBPS, rows }, null, 2));
    console.log('  结果已存 ' + f);
  } catch { }
  console.log('');
  process.exit(0);
})().catch(async (e) => {
  console.log('  异常：' + ((e && e.stack) || e));
  try { setRate(0); } catch { }
  process.exit(1);
});
