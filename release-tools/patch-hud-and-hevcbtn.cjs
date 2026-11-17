// 一次性补丁：① 统一各通道的 HUD 数值显示；② 修「重连 HEVC」（原来把 rtp 当必要条件）；
// ③ 消除 WS 模式里两处 HUD 互相覆盖的闪烁。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// ---------- ① hevcCapReady：WS 通道不需要 rtp ----------
rep(
  'function hevcCapReady() {\n  return !!(__hevcCap.rtp && __hevcCap.wc && __hevcCap.hw);\n}',
  'function hevcCapReady() {\n' +
  '  // 2026-11-17：判断"这台设备能不能用 HEVC"时**不能要求 rtp**（那是 WebRTC 的 H.265 能力）。\n' +
  '  // 平板实测：rtp=0（WebView 的 WebRTC 不认 H.265），但 ws=1 的 HEVC 解得好好的；\n' +
  '  // 以前这里要 rtp → 设置里显示"本机不支持 HEVC"、"重试 HEVC"按钮也拒绝执行。\n' +
  '  return !!(__hevcCap.wc && __hevcCap.hw);\n}',
  'hevcCapReady 去掉 rtp 依赖'
);

// ---------- ② __hevcState：报告真实 codec + 通道 ----------
rep(
  '    var cur = "";\n    try { cur = (window.__rtc264 && window.__rtc264.codec) || ""; } catch (e) { }',
  '    var cur = "", chan = "";\n' +
  '    try {\n' +
  '      if (state.mode === "h264" && h264 && h264.ws) { cur = String(h264.codec || ""); chan = "ws"; }\n' +
  '      else if (window.__rtc264 && window.__rtc264.codec) { cur = String(window.__rtc264.codec); chan = "rtc"; }\n' +
  '    } catch (e) { }',
  '__hevcState 报真实通道'
);
rep(
  '      retryInMs: left > 0 ? left : 0, codec: cur\n',
  '      retryInMs: left > 0 ? left : 0, codec: cur, chan: chan, wsFailed: (window.__paWsHevcFailed === 1), native: (window.__paNativeEncoder === true)\n',
  '__hevcState 增加字段'
);

// ---------- ③ __paHevcRetry：清 WS 限制 + 按当前通道重连 ----------
rep(
  '    HEVC_OFF_AT_MEM = 0; HEVC_NEG_FAIL_AT = 0;\n' +
  '    var r = window.__rtc264;\n' +
  '    if (r && r.codec === "hevc" && r.pc && r.pc.connectionState === "connected") return { ok: true, already: true };\n' +
  '    if (typeof rtc264Retry !== "function") return { ok: false, why: "页面还没准备好，稍后再试" };\n' +
  '    rtc264Retry("manual-hevc-retry");\n' +
  '    return { ok: true };',
  '    HEVC_OFF_AT_MEM = 0; HEVC_NEG_FAIL_AT = 0;\n' +
  '    // 2026-11-17：WS 这条路的回落标记也要清（以前只清 RTC 的，按钮在 WS 模式下等于没生效）\n' +
  '    try { window.__paWsHevcFailed = 0; window.__paWsHevcTriedH264 = 0; } catch (e0) { }\n' +
  '    // 当前走 WS（WebCodecs）就重启 WS；走 RTC 才走 RTC\n' +
  '    var onWsMode = false;\n' +
  '    try { onWsMode = (state.mode === "h264" && !(window.__rtc264 && window.__rtc264.pc)); } catch (e1) { }\n' +
  '    if (onWsMode) { try { restartH264(); } catch (e2) { } return { ok: true, chan: "ws" }; }\n' +
  '    var r = window.__rtc264;\n' +
  '    if (r && r.codec === "hevc" && r.pc && r.pc.connectionState === "connected") return { ok: true, already: true };\n' +
  '    if (typeof rtc264Retry !== "function") return { ok: false, why: "页面还没准备好，稍后再试" };\n' +
  '    rtc264Retry("manual-hevc-retry");\n' +
  '    return { ok: true, chan: "rtc" };',
  '重试 HEVC 支持 WS 通道'
);

// ---------- ④ 设置行文案：区分 WS/RTC，不再谎报"不支持" ----------
rep(
  '        var cur = s.codec === "hevc" ? "HEVC" : (s.codec === "h264" ? "H.264" : "未连接");\n' +
  '        st.textContent = cur + (s.blocked ? "（HEVC 已暂停）" : "");',
  '        var cur = s.codec === "hevc" ? "HEVC" : (s.codec === "h264" ? "H.264" : "未连接");\n' +
  '        var chTxt = s.chan === "ws" ? "（WebSocket）" : (s.chan === "rtc" ? "（WebRTC）" : "");\n' +
  '        st.textContent = cur + chTxt + (s.blocked ? "（HEVC 已暂停）" : "") + (s.native ? " · 零拷贝编码" : "");',
  '设置行显示通道'
);

// ---------- ⑤ WS HUD：标出零拷贝 ----------
rep(
  "    hud.textContent = _codecTag + ' 直连 · ' + (w && h ? (w + 'x' + h) : '连接中') + ' · '",
  "    hud.textContent = _codecTag + (window.__paNativeEncoder ? ' 零拷贝 · ' : ' 直连 · ') + (w && h ? (w + 'x' + h) : '连接中') + ' · '",
  'WS HUD 标零拷贝'
);

// ---------- ⑥ 周期 tick 的 h264 分支：别覆盖刚写的 WS HUD（原来是两种格式来回闪） ----------
rep(
  "    } else if (state.mode === 'h264') {\n" +
  "\n" +
  "      hud.textContent = '' + ((h264.useTrack ? (vid.videoWidth ? vid.videoWidth + '×' + vid.videoHeight : '—') : (h264.canvas && h264.canvas.width ? h264.canvas.width + '×' + h264.canvas.height : '—')))\n" +
  "        + ' · ' + (h264.useTrack && h264.dispFps ? ('显示 ' + h264.dispFps.toFixed(1) + ' fps') : (h264.fps ? h264.fps.toFixed(1) + ' fps' : '解码中…'));",
  "    } else if (state.mode === 'h264') {\n" +
  "      // 2026-11-17：WS 通道的 HUD 由 updateWsHud()（每秒、带码率/分辨率）写；\n" +
  "      // 这里以前每轮又写一遍简化版 → 两种格式来回闪，看起来数值乱跳。刚写过就别动。\n" +
  "      if (Date.now() - (h264.hudAt || 0) >= 1500) {\n" +
  "        hud.textContent = ((h264.useTrack ? (vid.videoWidth ? vid.videoWidth + '×' + vid.videoHeight : '—') : (h264.canvas && h264.canvas.width ? h264.canvas.width + '×' + h264.canvas.height : '—')))\n" +
  "          + ' · ' + (h264.useTrack && h264.dispFps ? ('显示 ' + h264.dispFps.toFixed(1) + ' fps') : (h264.fps ? h264.fps.toFixed(1) + ' fps' : '解码中…'));\n" +
  "      }",
  'WS 模式 HUD 不再被覆盖'
);

// ---------- ⑦ MJPEG HUD 加前缀，便于区分通道 ----------
rep(
  "      hud.textContent = (out ? out[1] : '?') + ' fps'",
  "      hud.textContent = 'MJPEG 低频 · ' + (out ? out[1] : '?') + ' fps'",
  'MJPEG HUD 前缀'
);

// ---------- ⑧ 模式标签不再写死 H.264 ----------
rep(
  "  setStat('高清模式（H.264/WebCodecs）');",
  "  setStat('高清 · ' + (String(h264.codec || '').toLowerCase() === 'hevc' ? 'HEVC' : 'H.264') + '（WebSocket）');",
  'WS 模式标签'
);
rep(
  "  setStat('高清模式（H.264）');",
  "  setStat('高清 · 连接中…');",
  '切清晰模式标签'
);

fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
