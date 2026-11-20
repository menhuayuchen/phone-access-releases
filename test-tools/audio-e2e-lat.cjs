// audio-e2e-lat.cjs -- end-to-end AUDIO latency for remote-desktop comparison.
//
// The problem: there is no shared clock between the PC and the phone, and the phone
// cannot capture its own speaker output without root. So we use the PC microphone as
// the only observer:
//   1. play a short 1 kHz pip on the PC  -> the mic records it almost instantly (t1)
//   2. the SAME pip travels through the remote desktop audio path and comes out of the
//      phone's speaker -> the mic records it again, later (t2)
//   3. end-to-end audio latency = t2 - t1          (one clock, one recorder)
// This works identically for any product (LightScreen / UU / ...), which is the point.
//
// usage:
//   node audio-e2e-lat.cjs --tag=ls --trials=4 [--device='麦克风阵列 (Realtek(R) Audio)']
//        [--ffmpeg=D:/download/办共/pipeline/bin/ffmpeg.exe] [--adb=...] [--volume=10]
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const arg = (n, d) => {
  const h = process.argv.find((a) => a.startsWith('--' + n + '='));
  return h ? h.slice(n.length + 3) : d;
};
const TAG = arg('tag', 'audio');
const TRIALS = Number(arg('trials', 4));
const DEVICE = arg('device', '麦克风阵列 (Realtek(R) Audio)');
const FFMPEG = arg('ffmpeg', 'D:/download/办共/pipeline/bin/ffmpeg.exe');
const ADB = arg('adb', process.env.PA_ADB || 'D:/android-toolchain/sdk/platform-tools/adb.exe');
const VOLUME = arg('volume', '10');
const OUT = arg('out', path.join(__dirname, '..', '.p1-avsync', 'netlab', 'runs'));
const TRIAL_GAP_MS = Number(arg('gap-ms', 2000));
// 2026-11-19 实测：这台机器的麦克风有噪声门/慢启动 AGC —— 90ms 短 pip 峰值只有 0.02，
// 2 秒持续音能到 0.136。所以 pip 默认拉长到 250ms（仍短于典型回声延迟，便于配对）。
const PIP_MS = Number(arg('pip-ms', 250));
const THRESH = Number(arg('thresh', 0.15));
const SR = 44100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- tiny WAV writer (PCM16 mono) ----------
function writeWav(file, samples, sr) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sr, 24); h.writeUInt32LE(sr * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}
function makePip() {
  const n = Math.round((PIP_MS / 1000) * SR);
  const s = new Float32Array(n);
  const fade = Math.round(0.008 * SR);
  for (let i = 0; i < n; i++) {
    const f = Math.sin(2 * Math.PI * 1000 * (i / SR)) + 0.5 * Math.sin(2 * Math.PI * 1500 * (i / SR));
    let g = 1;
    if (i < fade) g = i / fade;
    if (i > n - fade) g = (n - i) / fade;
    s[i] = 0.85 * f * g;
  }
  return s;
}
function readWav(file) {
  const b = fs.readFileSync(file);
  let pos = 12, sr = SR, ch = 1, bits = 16, dataOff = -1, dataLen = 0;
  while (pos + 8 <= b.length) {
    const id = b.toString('ascii', pos, pos + 4);
    const sz = b.readUInt32LE(pos + 4);
    if (id === 'fmt ') { ch = b.readUInt16LE(pos + 10); sr = b.readUInt32LE(pos + 12); bits = b.readUInt16LE(pos + 22); }
    if (id === 'data') { dataOff = pos + 8; dataLen = sz; break; }
    pos += 8 + sz + (sz % 2);
  }
  if (dataOff < 0) return null;
  // ffmpeg gets SIGTERM'd, so its header may claim more bytes than the file holds.
  const avail = Math.max(0, b.length - dataOff);
  const usable = Math.min(dataLen || avail, avail);
  const n = Math.floor(usable / (2 * ch));
  const mono = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let c = 0; c < ch; c++) v += b.readInt16LE(dataOff + (i * ch + c) * 2) / 32768;
    mono[i] = v / ch;
  }
  return { sr, mono };
}
// 2026-11-19：噪声门/慢 AGC 的麦克风用"短 pip + 静音到有声"检不到（实测峰值 0.002~0.012）。
// 改用**长音 + 能量台阶检测**：2 秒持续音，直出在 t 起、经远程回来的在 t+L 起，
// 两处都是能量跃升（叠加后更响），比"静音→有声"稳得多。
function findSteps(mono, sr, minStepRatio = 0.45, minGapMs = 40) {
  const win = Math.round(sr * 0.005);
  const env = new Float32Array(Math.floor(mono.length / win));
  for (let i = 0; i < env.length; i++) {
    let s = 0;
    for (let j = 0; j < win; j++) { const v = mono[i * win + j] || 0; s += v * v; }
    env[i] = Math.sqrt(s / win);
  }
  // 平滑
  const sm = new Float32Array(env.length);
  const k = 8;
  for (let i = 0; i < env.length; i++) {
    let s = 0, n = 0;
    for (let j = -k; j <= k; j++) { const q = env[i + j]; if (q !== undefined) { s += q; n++; } }
    sm[i] = n ? s / n : 0;
  }
  const perMs = sr / win / 1000;
  const out = [];
  const back = Math.round(200 * perMs);   // 回看 200ms 作为基线
  let last = -1e9;
  for (let i = back; i < sm.length; i++) {
    const base = sm[i - back];
    const cur = sm[i];
    if (base >= 0) {
      const rise = cur - base;
      if (base > 1e-6 ? (rise / base >= minStepRatio) : (cur >= 0.004)) {
        if ((i - last) >= minGapMs * perMs) { out.push({ tMs: (i / perMs), from: base, to: cur }); last = i; }
      }
    }
  }
  return out;
}

// onset detection on a smoothed envelope
function findOnsets(mono, sr, threshRatio = 0.10, minGapMs = 60) {
  const win = Math.round(sr * 0.005); // 5 ms
  const env = new Float32Array(Math.floor(mono.length / win));
  for (let i = 0; i < env.length; i++) {
    let s = 0;
    for (let j = 0; j < win; j++) { const v = mono[i * win + j] || 0; s += v * v; }
    env[i] = Math.sqrt(s / win);
  }
  let max = 0;
  for (const v of env) if (v > max) max = v;
  const th = max * threshRatio;
  const minGap = Math.round((minGapMs / 1000) * sr / win);
  const out = [];
  let last = -1e9;
  for (let i = 1; i < env.length; i++) {
    if (env[i] >= th && env[i - 1] < th && (i - last) >= minGap) {
      out.push({ tMs: (i * win / sr) * 1000, amp: env[i] });
      last = i;
    }
  }
  return out;
}

(async () => {
  try { fs.mkdirSync(OUT, { recursive: true }); } catch { }
  const wav = path.join(os.tmpdir(), 'pa-audio-pip.wav');
  writeWav(wav, makePip(), SR);

  // make sure the phone actually plays audio out loud.
  // This Android build has no `media` binary, so raise the media stream with key events.
  try {
    for (let i = 0; i < 6; i++) cp.execFileSync(ADB, ['shell', 'input', 'keyevent', '24'], { windowsHide: true, timeout: 8000 });
  } catch { }

  const totalMs = TRIALS * TRIAL_GAP_MS + 2500;
  const recFile = path.join(os.tmpdir(), `pa-audio-rec-${TAG}.wav`);
  try { fs.unlinkSync(recFile); } catch { }
  const rec = cp.spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'dshow', '-i', `audio=${DEVICE}`, '-ac', '1', '-ar', String(SR), recFile],
    { windowsHide: true, stdio: 'ignore' });

  await sleep(1200); // let dshow settle
  const playCmd = `$ErrorActionPreference='SilentlyContinue'; for($i=0;$i -lt ${TRIALS};$i++){ $p=New-Object System.Media.SoundPlayer('${wav}'); $p.PlaySync() | Out-Null; Start-Sleep -Milliseconds ${TRIAL_GAP_MS - PIP_MS} }`;
  const player = cp.spawn('powershell.exe', ['-NoProfile', '-Command', playCmd], { windowsHide: true, stdio: 'ignore' });
  player.on('error', () => { });
  await sleep(totalMs - 1200);
  try { player.kill(); } catch { }
  rec.kill('SIGTERM');
  await sleep(1200);

  if (!fs.existsSync(recFile) || fs.statSync(recFile).size < 1000) {
    console.error(JSON.stringify({ ok: false, error: 'no recording', file: recFile }));
    process.exit(1);
  }
  const a = readWav(recFile);
  if (!a) { console.error(JSON.stringify({ ok: false, error: 'bad wav' })); process.exit(1); }

  const MODE = arg('mode', 'onset');   // onset | step
  const on = (MODE === 'step') ? findSteps(a.mono, a.sr) : findOnsets(a.mono, a.sr, THRESH);
  // pair up: consecutive onsets whose gap looks like a plausible audio latency (30..1500 ms)
  const pairs = [];
  for (let i = 0; i + 1 < on.length; i++) {
    const d = on[i + 1].tMs - on[i].tMs;
    if (d >= 30 && d <= 1500) pairs.push({ d: Math.round(d * 10) / 10, a1: Math.round(on[i].amp * 1000) / 1000, a2: Math.round(on[i + 1].amp * 1000) / 1000 });
  }
  const ds = pairs.map((p) => p.d).sort((x, y) => x - y);
  const med = ds.length ? ds[Math.floor(ds.length / 2)] : null;
  const res = {
    ok: true, tag: TAG, trials: TRIALS, onsets: on.map((o) => Math.round(o.tMs)),
    pairs, medianMs: med, minMs: ds[0] ?? null, maxMs: ds.length ? ds[ds.length - 1] : null,
    recFile,
  };
  console.log(JSON.stringify(res, null, 2));
  try { fs.appendFileSync(path.join(OUT, 'audio-lat.jsonl'), JSON.stringify(res) + '\n'); } catch { }
})();
