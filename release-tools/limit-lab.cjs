#!/usr/bin/env node
/**
 * limit-lab.cjs —— 限速台架：把「被运营商限速」变成可读数
 *
 * 为什么不用系统的 QoS / Clumsy：两者都要管理员（本机拿不到），而且 New-NetQosPolicy
 * 只能整机限速、分层不可控。这里用纯用户态的 TCP 代理做瓶颈链路，不需要任何权限。
 *
 * 与 net-throttle.cjs 的区别（别混用）：
 *   net-throttle.cjs  给**人**看页面用的（加延迟、限速，手动开一个窗口点）
 *   limit-lab.cjs     给**自动化**跑档位用的（令牌桶 + 运行中改速率 + 自动出表）
 *
 * 关键设计一：**桶速率可以在运行中改**，所以同一条 WS 连接能一路走过
 *   无限速 → 30M → 20M → 10M → 放开
 * 不用反复重连，也就没有"每次重连都从零开始"的假象。
 *
 * 关键设计二：**只统计稳态**。限速刚生效那几秒，ABR 还没降下来，平均值会把结论拖偏。
 * 所以每档按 1 秒打点，报"后半段稳态吞吐"，并单独报"多少秒收敛到限速以内"。
 *
 * 两种限速模型（判"五元组限速"还是"总带宽不够"的关键）：
 *   total  所有连接共用一个桶  = 物理带宽不够（家宽上行被占满、基站拥塞）
 *   flow   每条连接各一个桶    = 运营商按五元组给单条流限速
 *   判据：同一个 total 值下开 3 条流，总吞吐 ≈1× → total；≈3× → flow
 *
 * 用法：
 *   node release-tools\limit-lab.cjs
 *   node release-tools\limit-lab.cjs --steps "0,30000,20000,10000,5000,0" --secs 45
 *   node release-tools\limit-lab.cjs --mode flow --rate 10000 --conns 3
 *
 * 安全：只读生产服务 + 连 /ws-h264 当观众，**不改任何配置**
 *      （ABR 降码率不落盘：persistQualityToConfig 只在 /h264-quality 带画质字段且 persist!==false 时调用）
 */
const net = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const arg = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  return i > 0 ? process.argv[i + 1] : d;
};

const PROD = process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'PhoneAccess') : '';
const BASE = arg('base', 'http://127.0.0.1:8660');
const BU = new URL(BASE);
const TARGET_HOST = BU.hostname;
const TARGET_PORT = Number(BU.port || 80);
const LISTEN_PORT = Number(arg('port', 8670));
const WS_PROXY_URL = 'ws://127.0.0.1:' + LISTEN_PORT + '/ws-h264?k=';
// 2026-11-20：可带设备标识（服务端用 ?client= 认设备）。带宽维度记忆按设备存，
// 测"降宽/回弹"时必须带一个固定 client，否则是匿名观众、拿不到档位记忆。
const CLIENT_ID = String(arg('client', ''));

const MODE = String(arg('mode', 'total'));          // total | flow
const DEBUG = process.argv.includes('--debug');
const CONNS = Math.max(1, Number(arg('conns', 1)));
const SECS = Number(arg('secs', 45));
const SECS_BASE = Number(arg('secs-base', 20));
const SECS_RELEASE = Number(arg('secs-release', 90));   // 放开那一段要够长，才看得见恢复曲线
// 2026-11-20：**必须能多轮取中位**。ABR 轨迹本身有随机性 —— 实测同一个 10M 档，
// 同配置同顺序两次跑出 69.1% 和 102.9%（差 33 个点）。单轮数据只配当"有没有异常"的粗筛，
// 不配当"改好了/改坏了"的证据。REPEAT>1 时末尾会打一张中位数表。
const REPEAT = Math.max(1, Number(arg('repeat', 1)));
const STEPS = String(arg('steps', '0,30000,20000,10000,5000,0'))
  .split(',').map((s) => Math.max(0, Number(s.trim()) || 0));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (em, ev) => new Promise((r) => em.once(ev, r));

// ───────────────────────── 令牌桶 ─────────────────────────
class Bucket {
  constructor(rateKbps = 0) { this.setRate(rateKbps); }
  setRate(kbps) {
    this.rate = Math.max(0, Number(kbps) || 0);
    this.credit = 0;
    this.last = Date.now();
  }
  refill() {
    const now = Date.now();
    const dt = now - this.last;
    this.last = now;
    if (this.rate <= 0) return;
    this.credit += (dt / 1000) * (this.rate * 1024 / 8);
    const cap = (this.rate * 1024 / 8) * 0.2;      // 桶深 200ms：吸收 TCP 突发，又不至于一把吐完
    if (this.credit > cap) this.credit = cap;
  }
  async take(n) {
    for (;;) {
      if (this.rate <= 0) return n;
      this.refill();
      if (this.credit >= 1) {
        const a = Math.min(n, Math.floor(this.credit));
        this.credit -= a;
        return a;
      }
      await sleep(4);
    }
  }
}

const sharedBucket = new Bucket(0);
const flowBuckets = [];
let currentRate = 0;
let bytesDown = 0;
let bytesUp = 0;

function setRate(kbps) {
  currentRate = Math.max(0, Number(kbps) || 0);
  sharedBucket.setRate(currentRate);
  for (const b of flowBuckets) b.setRate(currentRate);
}

// ───────────────────────── 代理 ─────────────────────────
function startProxy() {
  const srv = net.createServer((cli) => {
    cli.setNoDelay(true);
    const up = net.connect(TARGET_PORT, TARGET_HOST);
    up.setNoDelay(true);
    const bucket = MODE === 'flow' ? new Bucket(currentRate) : sharedBucket;
    if (MODE === 'flow') flowBuckets.push(bucket);

    const pump = async (src, dst, isDown) => {
      try {
        for await (const chunk of src) {
          let off = 0;
          while (off < chunk.length) {
            const a = await bucket.take(chunk.length - off);
            if (!a || a <= 0) continue;
            const ok = dst.write(chunk.subarray(off, off + a));
            off += a;
            if (isDown) bytesDown += a; else bytesUp += a;
            if (!ok) await once(dst, 'drain');
          }
        }
        try { dst.end(); } catch { }
      } catch {
        try { dst.destroy(); } catch { }
      }
    };
    pump(cli, up, false);
    pump(up, cli, true);
    cli.on('error', () => { try { up.destroy(); } catch { } });
    up.on('error', () => { try { cli.destroy(); } catch { } });
    cli.on('close', () => { try { up.destroy(); } catch { } });
    up.on('close', () => { try { cli.destroy(); } catch { } });
  });
  return new Promise((res) => srv.listen(LISTEN_PORT, '127.0.0.1', () => res(srv)));
}

// ───────────────────────── 服务端状态 ─────────────────────────
const KEY = (() => { try { return fs.readFileSync(path.join(PROD, 'screen.key'), 'utf8').trim(); } catch { return ''; } })();

async function status() {
  try {
    const r = await fetch(BASE + '/h264-status?k=' + encodeURIComponent(KEY));
    const j = await r.json();
    return {
      abr: Number(j.abrKbps) || 0, cfg: Number(j.kbps) || 0,
      w: j.width, h: j.height, fps: j.fps, codec: j.codec,
      gaps: Number(j.wsGaps) || 0, drops: Number(j.wsDrops) || 0,
      viewers: j.viewers,
    };
  } catch { return null; }
}

function loadWs() {
  for (const b of [path.join(PROD, 'runtime'), __dirname, path.join(__dirname, '..')]) {
    try { return createRequire(path.join(b, 'package.json'))('ws'); } catch { }
  }
  return null;
}

// ───────────────────────── 主流程 ─────────────────────────
(async () => {
  const WebSocket = loadWs();
  if (!WebSocket) { console.log('  找不到 ws 模块'); process.exit(1); }
  if (!KEY) { console.log('  读不到 screen.key'); process.exit(1); }

  const before = await status();
  if (!before) { console.log('  /h264-status 不可达'); process.exit(1); }

  console.log('');
  console.log('  限速台架  ' + new Date().toLocaleString('zh-CN'));
  console.log('  模式 ' + MODE + (MODE === 'total'
    ? '（所有连接共用一个桶 = 物理带宽不足）' : '（每连接各一个桶 = 五元组限速）')
    + '   连接数 ' + CONNS + '   每档 ' + SECS + 's（只统计后半段稳态）');
  console.log('  起始：' + before.w + 'x' + (before.h || '?') + '@' + before.fps + ' ' + before.codec
    + '  配置上限 ' + before.cfg + '  abr=' + before.abr + '  viewers=' + before.viewers);
  console.log('  ' + '-'.repeat(112));

  const srv = await startProxy();
  const clients = [];
  let rxFrames = 0;

  // 闸一：开跑前必须没有别的观众，否则共享主流被别人改档/被别人占带宽，读数无意义
  {
    const dl = Date.now() + 30000;
    let v = before.viewers;
    while (Number(v) > 0 && Date.now() < dl) {
      await sleep(1500);
      const s = await status();
      v = s ? s.viewers : 0;
    }
    if (Number(v) > 0) { console.log('  ⚠ 仍有 ' + v + ' 个观众在连，读数会被干扰（继续，但要留意）'); }
    else { console.log('  闸一 OK：没有其它观众'); }
  }

  for (let i = 0; i < CONNS; i++) {
    const ws = new WebSocket(WS_PROXY_URL + encodeURIComponent(KEY) + (CLIENT_ID ? '&client=' + encodeURIComponent(CLIENT_ID) : ''));
    ws.binaryType = 'arraybuffer';
    ws.on('message', () => { rxFrames++; });
    ws.on('error', () => { });
    clients.push(ws);
  }
  await sleep(1500);
  const opened = clients.filter((c) => c.readyState === 1).length;
  console.log('  WS 已连上 ' + opened + '/' + CONNS + '（经代理 127.0.0.1:' + LISTEN_PORT + '）');
  if (!opened) { try { srv.close(); } catch { } process.exit(1); }

  // 闸二：等真正有数据流动再开始计时（编码器冷启动 / 首个 IDR 可能要几秒）
  {
    const dl = Date.now() + 20000;
    const b0 = bytesDown;
    while (bytesDown - b0 < 1024 * 1024 && Date.now() < dl) await sleep(500);
    const warm = (bytesDown - b0) / 1e6;
    if (warm < 0.2) { console.log('  ⚠ 20 秒内只收到 ' + warm.toFixed(1) + 'MB，服务端可能没在出帧，结论不可用'); }
    else { console.log('  闸二 OK：预热收到 ' + warm.toFixed(1) + 'MB'); }
  }

  const rows = [];

  async function runStep(label, kbps, secs, baseRef) {
    setRate(kbps);
    await sleep(1500);                         // 速率切换生效，这段丢掉
    const ticks = [];
    const t0 = Date.now();
    let prevBytes = bytesDown;
    const s0 = await status();
    const limitMbps = kbps > 0 ? kbps / 1000 : 0;

    while (Date.now() - t0 < secs * 1000) {
      await sleep(1000);
      const s = await status();
      const now = bytesDown;
      const d = now - prevBytes;
      prevBytes = now;
      if (!s) continue;
      ticks.push({ t: (Date.now() - t0) / 1000, mbps: (d * 8) / 1e6, abr: s.abr, fps: Number(s.fps) || 0, gaps: s.gaps, drops: s.drops, w: s.w });
      if (DEBUG) console.log('     [' + ((Date.now() - t0) / 1000).toFixed(0) + 's] ' + ((d * 8) / 1e6).toFixed(2)
        + 'M  abr=' + s.abr + ' viewers=' + s.viewers + ' 累计帧=' + rxFrames);
    }
    if (!ticks.length) return null;

    // 稳态 = 后 60% 的点（剔除 ABR 收敛那段）
    const tail = ticks.slice(Math.floor(ticks.length * 0.4));
    const avg = (a, f) => a.reduce((p, c) => p + f(c), 0) / a.length;
    const steady = avg(tail, (x) => x.mbps);
    const util = limitMbps > 0 ? (steady / limitMbps) * 100 : 0;

    // 收敛：第一次 实测 ≥ 限速×0.85 的秒数（无限速档不适用）
    let conv = null;
    if (limitMbps > 0) {
      const hit = ticks.findIndex((x) => x.mbps >= limitMbps * 0.85);
      conv = hit >= 0 ? Math.round(ticks[hit].t) : -1;
    }

    const row = {
      label, kbps, limitMbps,
      steady: +steady.toFixed(2), util: +util.toFixed(1), conv,
      abrTail: Math.round(avg(tail, (x) => x.abr)),
      abrMin: Math.min(...ticks.map((x) => x.abr)),
      abrMax: Math.max(...ticks.map((x) => x.abr)),
      fps: Math.round(avg(tail, (x) => x.fps)),
      gapDelta: s0 ? ticks[ticks.length - 1].gaps - s0.gaps : 0,
      dropDelta: s0 ? ticks[ticks.length - 1].drops - s0.drops : 0,
      w: ticks[ticks.length - 1].w,
      peak: +Math.max(...ticks.map((x) => x.mbps)).toFixed(2),
    };
    // 放开段：算出"爬到基线的 25/50/80% 各用了几秒"—— 这是"网好了画面多久恢复"的直接读数
    if (kbps === 0 && baseRef > 0) {
      const cross = (ratio) => {
        const hit = ticks.findIndex((x) => x.mbps >= baseRef * ratio);
        return hit >= 0 ? Math.round(ticks[hit].t) : -1;
      };
      row.t25 = cross(0.25); row.t50 = cross(0.5); row.t80 = cross(0.8);
      const near60 = ticks.reduce((a, b) => (Math.abs(b.t - 60) < Math.abs(a.t - 60) ? b : a));
      row.at60 = +near60.mbps.toFixed(2);
      row.atEnd = +ticks[ticks.length - 1].mbps.toFixed(2);
    }
    rows.push(row);
    const bad = row.steady < 0.5;
    console.log('  ' + label.padEnd(14)
      + String(kbps ? (kbps / 1000) + 'M' : '不限').padStart(6)
      + '  稳态 ' + String(row.steady).padStart(6) + 'M'
      + '  利用率 ' + (kbps ? String(row.util).padStart(5) + '%' : '   - ')
      + '  收敛 ' + (kbps ? String(conv < 0 ? '未达' : conv + 's').padStart(5) : '   - ')
      + '  abr ' + String(row.abrTail).padStart(6) + '(' + row.abrMin + '~' + row.abrMax + ')'
      + '  fps ' + String(row.fps).padStart(3)
      + '  gap+' + String(row.gapDelta).padStart(4)
      + '  drop+' + String(row.dropDelta).padStart(5)
      + '  ' + row.w + 'w'
      + (bad ? '  ⚠本档无数据（无效）' : '')
      + (row.t25 !== undefined
        ? '  | 爬到基线 ' + (row.t25 < 0 ? '—' : row.t25 + 's') + '/'
          + (row.t50 < 0 ? '—' : row.t50 + 's') + '/'
          + (row.t80 < 0 ? '—' : row.t80 + 's') + 's(25/50/80%)'
          + '  60s时 ' + row.at60 + 'M  峰值 ' + row.peak + 'M'
        : ''));
    if (bad) row.invalid = true;
    return row;
  }

  try {
    const base = await runStep('基线', 0, SECS_BASE);
    const baseRef = base ? base.steady : 0;
    for (let r = 1; r <= REPEAT; r++) {
      if (REPEAT > 1) console.log('  --- 第 ' + r + '/' + REPEAT + ' 轮 ---');
      for (const k of STEPS) {
        if (k === 0 && rows.length === 1) continue;      // 基线已经跑过 0
        await runStep(k ? k + 'kbps' : '放开', k, k === 0 ? SECS_RELEASE : SECS, k === 0 ? baseRef : 0);
      }
    }
  } finally {
    setRate(0);
    await sleep(1000);
    for (const c of clients) { try { c.close(); } catch { } }
  }

  await sleep(800);
  const after = await status();
  try { srv.close(); } catch { }

  // ───────── 判定 ─────────
  console.log('  ' + '-'.repeat(112));
  const baseRow = rows[0];
  const limited = rows.filter((r) => r.kbps > 0 && r.label !== '放开' && !r.invalid);
  if (baseRow && (baseRow.invalid || baseRow.steady < 20)) {
    console.log('  ⚠ 基线只有 ' + (baseRow.steady || 0) + 'M —— 台架本身可能已成瓶颈，或屏幕是静止桌面；'
      + '这一轮只能看「利用率」的相对值，别当绝对值用');
  }
  if (limited.length < rows.filter((r) => r.kbps > 0).length) {
    console.log('  ⚠ 有档位没读到数据（标了"无效"），那几档结论作废');
  }
  if (limited.length) {
    const worst = limited.reduce((a, b) => (a.util <= b.util ? a : b));
    console.log('  最差一档：限 ' + worst.limitMbps + 'M，稳态只跑 ' + worst.steady + 'M（利用率 ' + worst.util + '%）'
      + ' → 白扔 ' + (worst.limitMbps - worst.steady).toFixed(2) + 'M');
    const bad = limited.filter((r) => r.util < 70);
    if (bad.length) {
      console.log('  利用率<70% 的档位：' + bad.map((r) => r.limitMbps + 'M→' + r.steady + 'M(' + r.util + '%)').join('  '));
      console.log('  → 这些档位"降码率"没跟上：用户在被限速环境里会明显更卡（画面质量低于链路本该支持的）');
    } else {
      console.log('  → 各档利用率都 ≥70%，限速下能吃住带宽');
    }
    const slowConv = limited.filter((r) => r.conv < 0 || r.conv > 8);
    if (slowConv.length) {
      console.log('  ⚠ 收敛慢/未达的档位：' + slowConv.map((r) => r.limitMbps + 'M(' + (r.conv < 0 ? '未达' : r.conv + 's') + ')').join('  '));
    }
  }
  const rec = rows[rows.length - 1];
  if (rec && rec.kbps === 0 && baseRow && rec.t25 !== undefined) {
    const pct = baseRow.steady > 0 ? Math.round((rec.steady / baseRow.steady) * 100) : 0;
    console.log('  恢复（放开 ' + SECS_RELEASE + 's）：25% 用 ' + (rec.t25 < 0 ? '未达' : rec.t25 + 's')
      + '  50% 用 ' + (rec.t50 < 0 ? '未达' : rec.t50 + 's')
      + '  80% 用 ' + (rec.t80 < 0 ? '未达' : rec.t80 + 's')
      + '   60s 时 ' + rec.at60 + 'M   结束 ' + rec.atEnd + 'M'
      + (rec.t50 >= 0 && rec.t50 <= 30 ? '  ✅ 恢复够快' : '  ⚠ 恢复偏慢（用户"网好了画面还糊"的时长）'));
    console.log('  放开段整体 ' + rec.steady + 'M（基线 ' + baseRow.steady + 'M 的 ' + pct + '%），峰值 ' + rec.peak + 'M');
  }
  if (after) {
    console.log('  收尾：abr=' + after.abr + ' / 上限 ' + after.cfg + '  ' + after.w + 'x' + (after.h || '?') + '@' + after.fps
      + '  viewers=' + after.viewers
      + (after.abr <= Math.max(2000, Math.round(after.cfg * 0.3)) + 1 ? '  （贴着 ABR 底部，会自己慢慢升，不是故障）' : ''));
  }
  console.log('  ' + '-'.repeat(112));

  // ───────── 多轮中位数（单轮不可作结论，见文件头说明） ─────────
  if (REPEAT > 1) {
    const byLabel = new Map();
    for (const r of rows) { if (r.invalid) continue; if (!byLabel.has(r.label)) byLabel.set(r.label, []); byLabel.get(r.label).push(r); }
    console.log('  中位数（' + REPEAT + ' 轮，已剔除无效档）:');
    for (const [label, arr] of byLabel) {
      const med = (f) => { const v = arr.map(f).sort((a, b) => a - b); return v[Math.floor(v.length / 2)]; };
      console.log('    ' + label.padEnd(12)
        + ' 稳态中位 ' + med((x) => x.steady).toFixed(2) + 'M'
        + (arr[0].kbps ? '  利用率中位 ' + med((x) => x.util).toFixed(1) + '%' : '')
        + '  abr中位 ' + med((x) => x.abrTail)
        + '  (n=' + arr.length + ')');
    }
    console.log('  ' + '-'.repeat(112));
  }

  try {
    const outDir = path.join(__dirname, '..', '.backups');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const f = path.join(outDir, 'limit-lab-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    fs.writeFileSync(f, JSON.stringify({ at: new Date().toISOString(), mode: MODE, conns: CONNS, rows }, null, 2));
    console.log('  结果已存 ' + f);
  } catch { }
  console.log('');
  process.exit(0);
})().catch((e) => { console.log('  异常：' + ((e && e.stack) || e)); process.exit(1); });
