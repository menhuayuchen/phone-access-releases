// avsync-probe.js —— 轻屏音画同步「往返自同步」探针（2026-11-13）
//
// 为什么需要它：侧车 /health 的 avSkewMs 是**发送端**的瞬时值（视频帧到达时刻 − 音频内容累计时刻），
// 只反映两条轨在侧车出口处是否对齐，看不到接收端的抖动缓冲、音频设备输出延迟；
// 而且帧成簇到达时它会瞬间跳到 -300ms 级（那是采样噪声，不是音画差）。
//
// 本探针测的是**端到端真值**，方法同 docs/延迟与音画同步-实测-2026-11-07.md：
//   1) 在接收端页面里用 WebAudio 采样级调度一声 1200Hz 短音，**同一瞬间**把页面刷成全白；
//   2) 声音走扬声器 → 被 audio.exe 的 WASAPI 回环抓走 → 编码 → 侧车 → 回到本页；
//      白色走抓屏 → ffmpeg 编码 → 侧车 → 回到本页解码成 canvas 像素；
//   3) 两条路各自算「从发令到回来」的往返时间，差值 = 端到端音画偏移。
//   两个刺激同出一拍（同一 JS tick），所以**没有任何触发抖动**；两个刺激又都走完整链路，
//   所以往返时间之差就是用户听到/看到的偏移。设备输出延迟在两边各出现一次、相互抵消。
//
// 用法（在已连上清晰模式的页面里注入执行）：
//   - 前置：`window.__pc264` / `window.__rtc264` / canvas `#wc264c` 存在；接收端 <video> 必须静音
//     （否则本机声卡回环会形成啸叫回路）；
//   - 执行本文件内容后轮询 window.__avres 读结果。
//
// 判读：offset = audioRTT − videoRTT，正值 = 声音比画面晚。目标 < 80ms。
//
// 2026-11-13 本机实测（HEVC 120fps/20M，回环）：videoRTT p50 70ms、audioRTT p50 308ms、
// offset p50 ≈ +238ms —— 与 2026-11-07 的 +85ms（同方法）相比，音频路径退化约 +150ms。
(function () {
  const cv = document.getElementById('wc264c');
  const vid = document.getElementById('vid');
  const R = window.__rtc264 || {};
  const tr = R.media && R.media.getAudioTracks()[0];
  if (!cv || !vid || !tr) return { err: 'not ready', hasCanvas: !!cv, hasVid: !!vid, hasTrack: !!tr };

  // 1) 静音元素：切断「页面放声 → 回环抓回 → 再放声」的啸叫回路
  vid.muted = true;
  setInterval(() => { if (!vid.muted) vid.muted = true; }, 100);

  // 2) 音频旁路：从同一条 MediaStream 再取一路进 AnalyserNode（gain=0 不发声）
  const AC = window.AudioContext || window.webkitAudioContext;
  const ctx = window.__avCtx || (window.__avCtx = new AC({ sampleRate: 48000 }));
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
  const an = ctx.createAnalyser();
  an.fftSize = 1024; an.smoothingTimeConstant = 0;
  const sink = ctx.createGain(); sink.gain.value = 0;
  ctx.createMediaStreamSource(new MediaStream([tr])).connect(an);
  an.connect(sink); sink.connect(ctx.destination);

  // 3) 画面旁路：整幅画布降采样，白闪占比作为判据
  const off = document.createElement('canvas'); off.width = 64; off.height = 40;
  const octx = off.getContext('2d', { willReadFrequently: true });

  const sr = ctx.sampleRate, binHz = sr / an.fftSize;
  const b0 = Math.max(0, Math.round(1150 / binHz)), b1 = Math.round(1250 / binHz);
  const freq = new Float32Array(an.frequencyBinCount);
  const bandDb = () => {
    an.getFloatFrequencyData(freq);
    let m = -140;
    for (let i = b0; i <= b1; i++) if (freq[i] > m) m = freq[i];
    return m;
  };

  let ov = document.getElementById('avOv');
  if (!ov) {
    ov = document.createElement('div'); ov.id = 'avOv';
    ov.style.cssText = 'position:fixed;inset:0;background:#fff;opacity:0;pointer-events:none;z-index:2147483000';
    document.body.appendChild(ov);
  }

  const st = window.__avres = {
    running: true, rows: [], pend: null, lastAt: -1e9, n: 0,
    period: 2200, flashMs: 300, bandBase: -60
  };

  function startCycle(now) {
    if (now - st.lastAt < st.period) return;
    st.lastAt = now;
    const T = ctx.currentTime + 0.20;
    const osc = ctx.createOscillator(), g = ctx.createGain();
    osc.type = 'sine'; osc.frequency.value = 1200;
    g.gain.setValueAtTime(0.0001, T);
    g.gain.exponentialRampToValueAtTime(0.9, T + 0.005);
    g.gain.setValueAtTime(0.9, T + 0.09);
    g.gain.exponentialRampToValueAtTime(0.0001, T + 0.11);
    osc.connect(g).connect(ctx.destination);
    osc.start(T); osc.stop(T + 0.13);
    st.pend = { T: T, tOut: null, video: null, audio: null, n: st.n++ };
  }

  function loop() {
    if (!st.running) return;
    requestAnimationFrame(loop);
    const now = performance.now();

    octx.drawImage(cv, 0, 0, 64, 40);
    const d = octx.getImageData(0, 0, 64, 40).data;
    let white = 0;
    for (let i = 0; i < d.length; i += 4) {
      if ((d[i] + d[i + 1] + d[i + 2]) / 3 > 240) white++;
    }
    const wp = white / 2560;

    const p = st.pend;
    if (!p) { startCycle(now); return; }
    if (p.tOut === null) {
      if (ctx.currentTime >= p.T) {
        p.tOut = now;
        ov.style.opacity = '1';
        setTimeout(() => { ov.style.opacity = '0'; }, st.flashMs);
      }
      return;
    }
    const b = bandDb();
    if (b < st.bandBase + 4) st.bandBase = st.bandBase * 0.9 + b * 0.1;
    if (p.video === null && wp > 0.20) p.video = now - p.tOut;
    if (p.audio === null && b > Math.max(-22, st.bandBase + 12)) p.audio = now - p.tOut;
    if (now - p.tOut > 1100) {
      st.rows.push({ n: p.n, video: p.video, audio: p.audio });
      st.pend = null;
    }
  }
  requestAnimationFrame(loop);
  st.summary = function () {
    const ok = st.rows.filter(r => r.video !== null && r.audio !== null);
    const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? Math.round(s[Math.floor(s.length / 2)]) : null; };
    return {
      n: ok.length,
      videoRTT: med(ok.map(r => r.video)),
      audioRTT: med(ok.map(r => r.audio)),
      offset: med(ok.map(r => r.audio - r.video))
    };
  };
  return { started: true };
})();
