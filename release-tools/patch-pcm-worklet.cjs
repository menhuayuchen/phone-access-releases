// 接入 AudioWorklet：服务端提供 /pcm-worklet.js（同源，CSP 允许），页面在安全上下文优先用；
// 拿不到（http/老 WebView）就回退原来的 ScriptProcessor。
const fs = require('node:fs');
let n = 0;

// ---------------- 服务端 ----------------
{
  const p = 'app/screen-server.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  if (t.includes("'/pcm-worklet.js'")) { console.log('srv 已有 pcm-worklet 路由'); }
  else {
    const anchor = `  if (url.pathname === '/wc264-worker.js') {`;
    if (t.indexOf(anchor) < 0) { console.log('srv 未找到 wc264-worker 路由'); }
    else {
      t = t.replace(anchor, `  // 2026-11-17（音质）：PCM 播放 Worklet（在主线程之外跑，页面解 120fps 视频也不会欠载）
  if (url.pathname === '/pcm-worklet.js') {
    try {
      const js = readFileSync(join(HERE, 'pcm-worklet.js'));
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(js);
    } catch (e) { res.writeHead(404); res.end('not found'); }
    return;
  }

` + anchor);
      n++; console.log('srv 已加 /pcm-worklet.js 路由');
    }
    // 加进免鉴权白名单（Worklet 请求带不上 ?k=，和 wc264-worker 同理）
    const pub = "const PUBLIC_PATHS = new Set(['/health', '/sw.js', '/wc264-worker.js', '/ca.crt', '/icon-192.png', '/icon-512.png']);";
    if (t.indexOf(pub) >= 0) {
      t = t.replace(pub, "const PUBLIC_PATHS = new Set(['/health', '/sw.js', '/wc264-worker.js', '/pcm-worklet.js', '/ca.crt', '/icon-192.png', '/icon-512.png']);");
      n++; console.log('srv 已把 pcm-worklet 加进免鉴权白名单');
    } else console.log('srv 未找到 PUBLIC_PATHS');
  }
  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}

// ---------------- 页面 ----------------
{
  const p = 'app/page.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  if (t.includes("pcm-worklet.js")) { console.log('page 已接入 worklet'); }
  else {
    // 在创建 ScriptProcessor 之前插入 worklet 分支：成功就 return，失败往下走老路径
    const anchor = `    // 1024 帧 = 21.3ms（原来 2048 帧 = 42.7ms，一次欠载就断 43ms）
    const sp = audioCtx.createScriptProcessor(1024, 0, 2);`;
    if (t.indexOf(anchor) < 0) { console.log('page 未找到 ScriptProcessor 锚点'); }
    else {
      const worklet = `    // 2026-11-17（音质关键）：安全上下文（平板走 https）优先用 AudioWorklet —— 播放跑在
    // 音频线程，主线程解 120fps HEVC 再忙也不会欠载；这直接消除了"偶尔电声"。
    // 拿不到就落回下面的 ScriptProcessor（http/老 WebView）。
    try {
      if (window.isSecureContext && audioCtx.audioWorklet) {
        await audioCtx.audioWorklet.addModule('/pcm-worklet.js');
        const node = new AudioWorkletNode(audioCtx, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        node.connect(audioCtx.destination);
        audioNode = node;
        PCM_RING.avail = 0; PCM_RING.rd = 0; PCM_RING.wr = 0; PCM_RING.playing = false;
        const protoW = location.protocol === 'https:' ? 'wss:' : 'ws:';
        audioWs = new WebSocket(protoW + '//' + location.host + '/ws-audio?k=' + encodeURIComponent(KEY));
        audioWs.binaryType = 'arraybuffer';
        window.__pcm = { ctx: audioCtx, node: node, ws: audioWs, chunks: 0, last: null, stat: null, worklet: 1 };
        node.port.onmessage = function (ev) {
          try { if (ev.data && ev.data.stat && window.__pcm) window.__pcm.stat = ev.data.stat; } catch (e) { }
        };
        if (audioCtx.state !== 'running') {
          Promise.race([audioCtx.resume().catch(() => { }), new Promise((r) => setTimeout(r, 700))]);
        }
        audioWs.onmessage = (ev) => {
          if (typeof ev.data === 'string') return;
          if (window.__pcm) window.__pcm.chunks++;
          const i16 = new Int16Array(ev.data);
          const f32 = new Float32Array(i16.length);
          for (let i = 0; i < i16.length; i++) f32[i] = i16[i] / 32768;
          try { node.port.postMessage({ pcm: f32 }); } catch (e) { }
        };
        audioWs.onclose = () => {
          audioWs = null;
          if (state.audio && (state.mode === 'mjpeg' || state.mode === 'h264') && !stopped) {
            setTimeout(() => { if (state.audio && (state.mode === 'mjpeg' || state.mode === 'h264')) startPcmAudio(); }, 1500);
          }
        };
        setStat('声音已开（清晰模式 · Worklet）');
        return;   // 成功就不再走 ScriptProcessor
      }
    } catch (e) {
      console.log('pcm worklet 不可用，回落 ScriptProcessor: ' + (e && e.message));
      try { if (audioNode) { audioNode.disconnect(); audioNode = null; } } catch (e2) { }
      try { if (audioWs) { audioWs.close(); audioWs = null; } } catch (e2) { }
    }

`    + anchor;
      t = t.replace(anchor, worklet);
      n++; console.log('page 已加 AudioWorklet 分支');
    }
  }
  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}
console.log('改动 ' + n + ' 处');
