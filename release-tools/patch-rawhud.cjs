// 补丁：流畅模式（WebRTC raw）的 HUD 补上分辨率和码率（原来只有 fps/连接数/延迟）。
const fs = require('node:fs');
const p = 'app/page.mjs';
const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
let n = 0;
function findLine(sub, from) {
  for (let i = from || 0; i < lines.length; i++) if (lines[i].indexOf(sub) >= 0) return i;
  return -1;
}

// 1) 在 tick 循环前插入采样器（找到 "if (state.mode === 'raw') {" 那一段，在它前面加函数）
{
  const i = findLine("if (state.mode === 'raw') {");
  if (i > 0) {
    const fn = [
      "// 2026-11-17：流畅模式（WebRTC）的 HUD 补上分辨率/码率 —— 从 RTCPeerConnection 的",
      "// inbound-rtp 统计里每秒采样一次（以前只有 fps/连接数/延迟，用户看不出画质）。",
      "var PA_RAW_STATS = { w: 0, h: 0, fps: 0, mbps: 0, bytes: 0, t: 0, at: 0, busy: false };",
      "function paRawStatsTick() {",
      "  try {",
      "    var pc = window.__pc;",
      "    if (!pc || pc.connectionState === 'closed') return;",
      "    var s = PA_RAW_STATS, now = Date.now();",
      "    if (s.busy || now - s.at < 1000) return;",
      "    s.at = now; s.busy = true;",
      "    pc.getStats().then(function (rep) {",
      "      try {",
      "        rep.forEach(function (r) {",
      "          if (r.type === 'inbound-rtp' && r.kind === 'video') {",
      "            var b = Number(r.bytesReceived || 0);",
      "            if (s.bytes > 0 && b >= s.bytes && s.t > 0) {",
      "              var dt = (now - s.t) / 1000;",
      "              if (dt > 0.2) s.mbps = (b - s.bytes) * 8 / dt / 1e6;",
      "            }",
      "            s.bytes = b; s.t = now;",
      "            if (r.frameWidth) { s.w = r.frameWidth; s.h = r.frameHeight; }",
      "            if (r.framesPerSecond) s.fps = r.framesPerSecond;",
      "          }",
      "        });",
      "      } catch (e) { }",
      "      s.busy = false;",
      "    }).catch(function () { s.busy = false; });",
      "  } catch (e) { }",
      "}"
    ];
    lines.splice(i, 0, ...fn);
    n++; console.log('已加: paRawStatsTick');
  } else console.log('未命中: raw 分支');
}

// 2) 改 raw 分支的 HUD 文本
{
  const i = findLine("hud.textContent = 'WebRTC · '");
  if (i >= 0) {
    // 该赋值跨 4 行（含两个续行），找到分号结束
    let end = i;
    while (end < i + 6 && lines[end].trim().slice(-1) !== ';') end++;
    lines.splice(i, end - i + 1,
      "      paRawStatsTick();",
      "      var _rs = PA_RAW_STATS;",
      "      hud.textContent = 'WebRTC 流畅 · ' + (_rs.w && _rs.h ? (_rs.w + '×' + _rs.h) : '—')",
      "        + ' · ' + (vfcFps > 0 ? vfcFps.toFixed(1) + ' fps' : '—')",
      "        + (_rs.mbps > 0 ? (' · ' + _rs.mbps.toFixed(1) + ' Mbps') : '')",
      "        + (peers ? ' · ' + peers[1] + ' 连接' : '')",
      "        + ' · 延迟 ' + rttMs + 'ms';");
    n++; console.log('已改: raw HUD 文本');
  } else console.log('未命中: raw HUD');
}

fs.writeFileSync(p, lines.join(eol), 'utf8');
console.log('改动 ' + n + ' 处');
