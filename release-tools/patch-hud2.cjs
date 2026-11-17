// 补丁 v2：按行号/内容定位（兼容 CRLF），修 hevcCapReady / __hevcState / __paHevcRetry / 设置行 / HUD 闪烁。
const fs = require('node:fs');
const p = 'app/page.mjs';
const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
let n = 0;

function findLine(substr, from) {
  for (let i = from || 0; i < lines.length; i++) {
    if (lines[i].indexOf(substr) >= 0) return i;
  }
  return -1;
}

// 1) hevcCapReady 去掉 rtp 依赖
{
  const i = findLine('function hevcCapReady()');
  if (i >= 0 && lines[i + 1] && lines[i + 1].indexOf('__hevcCap.rtp && __hevcCap.wc && __hevcCap.hw') >= 0) {
    lines[i + 1] = '  // 2026-11-17：不能要求 rtp（那是 WebRTC 的 H.265 能力）。平板实测 rtp=0 但 WS+HEVC 正常，';
    lines.splice(i + 2, 0,
      '  // 以前这里要 rtp → 设置里谎报"本机不支持 HEVC"、重试按钮也拒绝执行。',
      '  return !!(__hevcCap.wc && __hevcCap.hw);');
    // 删掉原来的 return 行（现在错位到 i+4）
    if (lines[i + 4] && lines[i + 4].indexOf('return !!(__hevcCap.rtp') >= 0) lines.splice(i + 4, 1);
    n++; console.log('已改: hevcCapReady');
  } else console.log('未命中: hevcCapReady');
}

// 2) __hevcState 报真实通道
{
  const i = findLine('var cur = "";');
  if (i >= 0) {
    lines[i] = '    var cur = "", chan = "";';
    lines.splice(i + 1, 1,
      '    try {',
      '      if (state.mode === "h264" && h264 && h264.ws) { cur = String(h264.codec || ""); chan = "ws"; }',
      '      else if (window.__rtc264 && window.__rtc264.codec) { cur = String(window.__rtc264.codec); chan = "rtc"; }',
      '    } catch (e) { }');
    n++; console.log('已改: __hevcState 通道');
  } else console.log('未命中: __hevcState');
}

// 3) 返回对象加字段
{
  const i = findLine('retryInMs: left > 0 ? left : 0, codec: cur');
  if (i >= 0) {
    lines[i] = '      retryInMs: left > 0 ? left : 0, codec: cur, chan: chan, wsFailed: (window.__paWsHevcFailed === 1), native: (window.__paNativeEncoder === true)';
    n++; console.log('已改: __hevcState 字段');
  } else console.log('未命中: __hevcState 字段');
}

// 4) __paHevcRetry：清 WS 标记 + 按当前通道重连
{
  const start = findLine('window.__paHevcRetry = function () {');
  if (start >= 0) {
    const i = findLine('HEVC_OFF_AT_MEM = 0; HEVC_NEG_FAIL_AT = 0;', start);
    const j = findLine('return { ok: true };', i);
    if (i >= 0 && j > i) {
      lines.splice(i, j - i + 1,
        '    HEVC_OFF_AT_MEM = 0; HEVC_NEG_FAIL_AT = 0;',
        '    // 2026-11-17：WS 这条路的回落标记也要清（以前只清 RTC 的，WS 模式下这个按钮等于没生效）',
        '    try { window.__paWsHevcFailed = 0; window.__paWsHevcTriedH264 = 0; } catch (e0) { }',
        '    // 当前走 WS（WebCodecs）就重启 WS；走 RTC 才走 RTC',
        '    var onWsMode = false;',
        '    try { onWsMode = (state.mode === "h264" && !(window.__rtc264 && window.__rtc264.pc)); } catch (e1) { }',
        '    if (onWsMode) { try { restartH264(); } catch (e2) { } return { ok: true, chan: "ws" }; }',
        '    var r = window.__rtc264;',
        '    if (r && r.codec === "hevc" && r.pc && r.pc.connectionState === "connected") return { ok: true, already: true };',
        '    if (typeof rtc264Retry !== "function") return { ok: false, why: "页面还没准备好，稍后再试" };',
        '    rtc264Retry("manual-hevc-retry");',
        '    return { ok: true, chan: "rtc" };');
      n++; console.log('已改: __paHevcRetry');
    } else console.log('未命中: __paHevcRetry 内部');
  } else console.log('未命中: __paHevcRetry');
}

// 5) 设置行文案（通道 + 零拷贝）
{
  const i = findLine('st.textContent = cur + (s.blocked ? "（HEVC 已暂停）" : "");');
  if (i >= 0) {
    lines.splice(i, 1,
      '        var chTxt = s.chan === "ws" ? "（WebSocket）" : (s.chan === "rtc" ? "（WebRTC）" : "");',
      '        st.textContent = cur + chTxt + (s.blocked ? "（HEVC 已暂停）" : "") + (s.native ? " · 零拷贝编码" : "");');
    n++; console.log('已改: 设置行文案');
  } else console.log('未命中: 设置行文案');
}

// 6) 周期 tick 的 h264 分支：hudAt 新鲜时不要覆盖
{
  const i = findLine("} else if (state.mode === 'h264') {");
  if (i >= 0) {
    // 找到该分支里的 hud.textContent 赋值行（可能跨两行拼接），直到分号结束
    let k = i + 1;
    while (k < i + 8 && lines[k].indexOf('hud.textContent') < 0) k++;
    if (k < i + 8) {
      let end = k;
      while (end < k + 4 && lines[end].trim().slice(-1) !== ';') end++;
      const newBlock = [
        "      // 2026-11-17：WS 通道的 HUD 由 updateWsHud()（每秒、带分辨率/码率）写；",
        "      // 这里以前每轮又写一遍简化版 → 两种格式来回闪（看起来数值乱跳）。刚写过就别动。",
        "      if (Date.now() - (h264.hudAt || 0) >= 1500) {",
        "        hud.textContent = ((h264.useTrack ? (vid.videoWidth ? vid.videoWidth + '×' + vid.videoHeight : '—') : (h264.canvas && h264.canvas.width ? h264.canvas.width + '×' + h264.canvas.height : '—')))",
        "          + ' · ' + (h264.useTrack && h264.dispFps ? ('显示 ' + h264.dispFps.toFixed(1) + ' fps') : (h264.fps ? h264.fps.toFixed(1) + ' fps' : '解码中…'));",
        "      }"
      ];
      lines.splice(k, end - k + 1, ...newBlock);
      n++; console.log('已改: HUD 闪烁');
    } else console.log('未命中: HUD 赋值行');
  } else console.log('未命中: h264 分支');
}

fs.writeFileSync(p, lines.join(eol), 'utf8');
console.log('改动 ' + n + ' 处（eol=' + JSON.stringify(eol) + '）');
