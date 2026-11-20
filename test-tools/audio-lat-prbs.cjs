// audio-lat-prbs.cjs —— 端到端声音延迟（抗"噪声门/慢 AGC"麦克风）
//
// 为什么不用短 pip：这台机器的 EDIFIER 麦克风有噪声门，90~250ms 的短促音峰值只有
// 0.002~0.02，起音时刻完全测不准（2026-11-19 实测）。但 2 秒持续音能到 0.136。
//
// 所以这里用**连续音 + 伪随机幅度调制（PRBS）**：
//   · 声音一直不停（幅度只在 0.35~0.9 之间跳，永不归零）→ 噪声门一直开着；
//   · 幅度按已知的伪随机序列以 100 chip/秒 变化 → 把录制信号的包络和已知序列做互相关，
//     峰值位置就是延迟。精度约 10ms，且不受门限起音时间影响。
//   · 互相关会同时出现两个峰：①电脑扬声器直出（≈0 延迟）②经远程从手机扬声器出来（= 端到端延迟）。
//     两者的间隔就是答案，**不依赖"播放开始时刻"的精度**。
//     （如果耳机/回声消除把直出那路干掉，就退化为按播放开始时刻估算，会报 lowConfidence。）
//
// 用法：
//   node test-tools\audio-lat-prbs.cjs --tag=ls --secs=6 --device="麦克风 (EDIFIER K710G)"
//   node test-tools\audio-lat-prbs.cjs --tag=uu --secs=6 --no-play     （只录不放，看基线）
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const arg = (n, d) => {
  const i = process.argv.indexOf('--' + n);
  if (i < 0) return d;
  const v = process.argv[i + 1];
  return (v === undefined || v.startsWith('--')) ? true : v;
};

const FF = arg('ffmpeg', 'D:\\download\\办共\\pipeline\\bin\\ffmpeg.exe');
const SR = 48000;                 // 生成与录制统一 48k（避免重采样引入的群延迟）
const CHIP_HZ = 100;              // 每 chip 10ms
const MARK_HZ = 1000;             // 载波
const SECS = Number(arg('secs', 6));
const LEAD_MS = 1500;             // 先录 1.5 秒再开始放
const DEV = String(arg('device', '麦克风 (EDIFIER K710G)'));
// 2026-11-19：友好名抓到的是静音流，备用名才拿到信号（实测踩到）
const DEV_ALT = String(arg('device-alt', '@device_cm_{33D9A762-90C8-11D0-BD43-00A0C911CE86}\\wave_{6DC25F2D-FFB2-4E62-A605-280856A9681B}'));
const TAG = String(arg('tag', 'x'));
const NO_PLAY = !!arg('no-play', false);

// ---- PRBS（31 阶线性反馈，取低 8 位做幅度）-------------------------------
const N_CHIP = Math.round(SECS * CHIP_HZ);
function prbsBits(n) {
  let s = 0x1fffffff | 0;          // 非零种子
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const b = (s & 1);
    out[i] = b;
    s = (s >>> 1) | ((((s ^ (s >>> 2)) & 1) ^ 0) << 30);
    s |= 0;
  }
  // 兜底：如果全 0/全 1（极端），改成交替
  let sum = 0; for (let i = 0; i < n; i++) sum += out[i];
  if (sum === 0 || sum === n) for (let i = 0; i < n; i++) out[i] = i & 1;
  // 2026-11-20：开头 500ms 全 1 = 满幅"开门脉冲"。
  // 实测：这块麦克风的噪声门要靠**起音**才打开；恒幅信号门不开 → 只录到 0.0035。
  // 开门脉冲之后声音一直不停，门保持开，后面的 PRBS 调制才测得准。
  const BURST = 50;               // 50 chip * 10ms = 500ms
  for (let i = 0; i < Math.min(BURST, n); i++) out[i] = 1;
  return out;
}

function makeWav(file, bits) {
  const spc = Math.round(SR / CHIP_HZ);        // 每 chip 采样数 = 480
  const total = bits.length * spc;
  const buf = Buffer.alloc(44 + total * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + total * 2, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SR, 24); buf.writeUInt32LE(SR * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(total * 2, 40);
  const RAMP = Math.round(SR * 0.001);         // 1ms 过渡，避免 chip 边沿产生咔哒
  for (let i = 0; i < total; i++) {
    const ci = Math.floor(i / spc);
    const a = bits[ci] ? 0.95 : 0.55;           // 永不归零 → 噪声门不关
    const prev = ci > 0 ? (bits[ci - 1] ? 0.95 : 0.55) : a;
    const inChip = i - ci * spc;
    let amp = a;
    if (inChip < RAMP) amp = prev + (a - prev) * (inChip / RAMP);
    const v = amp * Math.sin(2 * Math.PI * MARK_HZ * i / SR);
    buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
  return total;
}

function readWav(file) {
  const b = fs.readFileSync(file);
  let off = 12, fmt = null, data = null;
  while (off + 8 <= b.length) {
    const id = b.toString('ascii', off, off + 4);
    const sz = b.readUInt32LE(off + 4);
    if (id === 'fmt ') fmt = b.subarray(off + 8, off + 8 + sz);
    else if (id === 'data') { data = b.subarray(off + 8, off + 8 + sz); break; }
    off += 8 + sz + (sz & 1);
  }
  const ch = fmt.readUInt16LE(2), sr = fmt.readUInt32LE(4), bits = fmt.readUInt16LE(14);
  const n = Math.floor(data.length / (bits / 8) / ch);
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < ch; c++) {
      const k = i * ch + c;
      s += bits === 16 ? data.readInt16LE(k * 2) / 32768 : data.readFloatLE(k * 4);
    }
    mono[i] = s / ch;
  }
  return { mono, sr };
}

// 1ms 分辨率包络（先带通在 1kHz 附近，避免低频噪声主导）
function envelope(mono, sr) {
  const win = Math.round(sr / 1000);
  const n = Math.floor(mono.length / win);
  const env = new Float32Array(n);
  // 简单 1kHz 带通：一阶差分 + 整流（对 1kHz 敏感，对直流/低频不敏感）
  let prev = 0;
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < win; j++) {
      const v = mono[i * win + j] || 0;
      const d = v - prev; prev = v;           // 差分高通
      s += d * d;
    }
    env[i] = Math.sqrt(s / win);
  }
  return env;
}

function corrAt(env, seq, lagMs) {
  // 把 chip 序列插值到 1ms 分辨率后与包络做归一化相关
  const spc = 1000 / CHIP_HZ;                  // 10ms
  let num = 0, den1 = 0, den2 = 0;
  const start = lagMs;
  const end = Math.min(env.length, start + seq.length * spc);
  for (let i = start; i < end; i++) {
    const ci = (i - start) / spc;
    const c0 = Math.floor(ci), f = ci - c0;
    const a = seq[Math.min(c0, seq.length - 1)] ? 1 : -1;
    const b = seq[Math.min(c0 + 1, seq.length - 1)] ? 1 : -1;
    const s = a + (b - a) * f;
    const e = env[i] || 0;
    num += s * e; den1 += s * s; den2 += e * e;
  }
  return (den1 > 0 && den2 > 0) ? num / Math.sqrt(den1 * den2) : 0;
}

function main() {
  const tmp = os.tmpdir();
  const bits = prbsBits(N_CHIP);
  const wav = path.join(tmp, 'pa-prbs-' + TAG + '.wav');
  makeWav(wav, bits);

  const rec = path.join(tmp, 'pa-prbs-rec-' + TAG + '.wav');
  try { fs.unlinkSync(rec); } catch { }
  const recSecs = Number(arg('rec-secs', SECS * 3 + LEAD_MS / 1000 + 3));

  console.log('[prbs] 设备=' + DEV);
  console.log('[prbs] 先录 ' + recSecs.toFixed(1) + 's，' + (LEAD_MS / 1000).toFixed(1) + 's 后播放 ' + SECS + 's PRBS 音');

  const ffArgs = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'dshow', '-i', 'audio=' + DEV,
    '-ac', '1', '-ar', String(SR), '-t', String(recSecs), rec];
  const rec1 = spawn(FF, ffArgs, { stdio: 'ignore' });
  let alt1 = null;
  const t0 = Date.now();

  let played = false;
  const LOOPS = Math.max(1, Number(arg('loops', 3)));
  const ps1 = path.join(tmp, 'pa-play-' + TAG + '.ps1');
  let playErr = '';
  if (!NO_PLAY) {
    // 2026-11-20：改成"生成 .ps1 再 -File 调用"，别再往 -Command 里塞引号
    //（踩过：JS 字符串嵌 PowerShell 命令，转义一错就静默什么都不放）。
    try {
      fs.writeFileSync(ps1, [
        'param([string]$wav, [int]$loops)',
        'for ($i = 0; $i -lt $loops; $i++) { (New-Object System.Media.SoundPlayer($wav)).PlaySync() }',
        '',
      ].join('\r\n'), 'utf8');
    } catch (e) { playErr = e.message; }
    setTimeout(() => {
      played = true;
      const ps = spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1, wav, String(LOOPS)], { stdio: 'ignore' });
      ps.on('error', (e) => { playErr = e.message; });
      // 2026-11-20 实测：这块 dshow 设备开头几秒给的是**数字零**（设备没真正活），
      // 单次播放很容易整轮落进死区 → 循环放 N 轮，保证至少一轮落在设备活了之后。
    }, LEAD_MS);
  }

  rec1.on('exit', () => {
    if (alt1) return;
    finish();
  });

  function finish() {
    const playAtMs = LEAD_MS;                 // 计划播放时刻（相对录音开始）
    let a;
    try { a = readWav(rec); } catch (e) {
      console.log(JSON.stringify({ ok: false, error: '读取录音失败: ' + e.message }, null, 2));
      return;
    }
    let peak = 0, rms = 0;
    for (let i = 0; i < a.mono.length; i++) { const v = Math.abs(a.mono[i]); if (v > peak) peak = v; rms += a.mono[i] * a.mono[i]; }
    rms = Math.sqrt(rms / Math.max(1, a.mono.length));

    const env = envelope(a.mono, a.sr);
    // 在整段里扫峰（0 ~ 录音长度 - 序列长度）
    const seqMs = N_CHIP * (1000 / CHIP_HZ);
    const maxLag = Math.max(0, env.length - seqMs - 1);
    const scores = [];
    for (let lag = 0; lag <= maxLag; lag++) scores.push({ lag, c: corrAt(env, bits, lag) });
    scores.sort((x, y) => y.c - x.c);
    const top = scores.slice(0, 40);
    // 取前两个"相距 >80ms"的局部峰（同一个峰的邻点会被排除）
    const peaks = [];
    for (const s of top) {
      if (peaks.length === 0 || peaks.every((p) => Math.abs(p.lag - s.lag) > 80)) peaks.push(s);
      if (peaks.length >= 3) break;
    }
    const p1 = peaks[0], p2 = peaks[1];
    const out = {
      ok: true, tag: TAG, device: DEV,
      recSecs: Math.round(a.mono.length / a.sr * 100) / 100,
      peak: Math.round(peak * 10000) / 10000,
      rms: Math.round(rms * 10000) / 10000,
      played,
      peaks: peaks.map((p) => ({ atMs: p.lag, corr: Math.round(p.c * 1000) / 1000 })),
    };
    if (p1) {
      out.totalFromPlayMs = p1.lag - playAtMs;          // 相对"计划播放时刻"
      out.confident = (peak > 0.02) && (p1.c > 0.35);
    }
    if (p1 && p2 && Math.abs(p1.c - p2.c) < 0.5) {
      // 两个峰都可信 → 间隔就是端到端延迟（不依赖播放时刻精度）
      out.deltaMs = Math.abs(p1.lag - p2.lag);
      out.lowConfidence = false;
    } else {
      out.lowConfidence = true;
    }
    out.recFile = rec;
    if (playErr) out.playErr = playErr;
    console.log(JSON.stringify(out, null, 2));
  }
}

main();
