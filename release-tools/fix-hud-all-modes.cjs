// 修"数值显示不全"：
//  根因：手机/平板（max-width:960px）下 CSS 把 #stat 隐藏、#hud 变成 nowrap+ellipsis ——
//        数值一长就被截断成 "…"，而且模式标签（清晰/RTC/MJPEG）整个看不见。
//  修法：
//   1) 手机端 HUD 允许换行（最多两行），不再 ellipsis；
//   2) 每个模式的 HUD 都以**模式+编码**开头（补回被隐藏的 #stat），并统一成
//      「1920×1200 · 115fps · 17.6M · 附加」这种紧凑口径，保证换行后每一段都完整；
//   3) 关键字段只在有值时才显示，避免出现 "·  · " 这种空档。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b);
  n++; console.log('已改: ' + tag);
}

// ---------- 1) CSS：手机端允许换行，不截断 ----------
rep(`@media (max-width: 960px) {
  #hud { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
}`,
`@media (max-width: 960px) {
  /* 2026-11-17（数值显示不全）：原来 nowrap + ellipsis 会把长数值截成 "…"，
     而且 #stat 被隐藏后模式标签也看不到。改成允许换行（通常仍是一行），
     每个模式的 HUD 自己带"模式+编码"前缀。 */
  #hud { white-space: normal; overflow: visible; text-overflow: clip; line-height: 1.35; }
}`, 'CSS 允许换行');

rep(`  #stat { display: none !important; }
  #hint { display: none !important; }
  #hud { position: fixed; left: 8px; bottom: 8px; z-index: 9998; max-width: 92vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font`,
`  #stat { display: none !important; }
  #hint { display: none !important; }
  #hud { position: fixed; left: 8px; bottom: 8px; z-index: 9998; max-width: 92vw; overflow: visible; text-overflow: clip; white-space: normal; line-height: 1.35; font`, 'CSS 底部 HUD 允许换行');

// ---------- 2) WS 模式（WebCodecs） ----------
rep(`    hud.textContent = _codecTag + (window.__paNativeEncoder ? ' 零拷贝 · ' : ' 直连 · ') + ((h264.stream === 2) ? '流2 · ' : '') + (w && h ? (w + 'x' + h) : '连接中') + ' · '
      + (fps > 0.05 ? fps.toFixed(1) + ' fps' : '…') + (mbps > 0 ? ' · ' + mbps.toFixed(1) + ' Mbps' : '');`,
`    // 2026-11-17：统一口径「模式/编码 · 分辨率 · 帧率 · 码率」，手机端换行也不丢字段
    const _parts = [];
    _parts.push(_codecTag + (window.__paNativeEncoder ? ' 零拷贝' : ' 直连') + ((h264.stream === 2) ? ' 流2' : ''));
    _parts.push(w && h ? (w + '×' + h) : '连接中');
    _parts.push(fps > 0.05 ? (Math.round(fps) + 'fps') : '…');
    if (mbps > 0) _parts.push(mbps.toFixed(1) + 'M');
    hud.textContent = _parts.join(' · ');`, 'WS HUD 统一格式');

// ---------- 3) WS 尚未出帧时的短提示（原来只有 W×H · 解码中…） ----------
rep(`        hud.textContent = ((h264.useTrack ? (vid.videoWidth ? vid.videoWidth + '×' + vid.videoHeight : '—') : (h264.canvas && h264.canvas.width ? h264.canvas.width + '×' + h264.canvas.height : '—')))
          + ' · ' + (h264.useTrack && h264.dispFps ? ('显示 ' + h264.dispFps.toFixed(1) + ' fps') : (h264.fps ? h264.fps.toFixed(1) + ' fps' : '解码中…'));`,
`        const _cw = (h264.useTrack ? (vid.videoWidth || 0) : (h264.canvas ? h264.canvas.width : 0));
        const _chh = (h264.useTrack ? (vid.videoHeight || 0) : (h264.canvas ? h264.canvas.height : 0));
        const _cf = (h264.useTrack && h264.dispFps) ? h264.dispFps : (h264.fps || 0);
        hud.textContent = (String(h264.codec || '').toLowerCase() === 'hevc' ? 'HEVC' : 'H.264')
          + (window.__paNativeEncoder ? ' 零拷贝' : '')
          + ' · ' + (_cw && _chh ? (_cw + '×' + _chh) : '连接中')
          + ' · ' + (_cf > 0.05 ? (Math.round(_cf) + 'fps') : '解码中…');`, 'WS 兜底 HUD 格式');

// ---------- 4) RTC264 模式：带上模式+编码，压缩缓冲字段 ----------
rep(`    RTC264.hudText = 'WebRTC264 ' + (R.codec === 'hevc' ? 'HEVC ' : '') + how + ' · ' + res + ' · ' + fpsTxt
      + (mbpsTxt ? ' · ' + mbpsTxt : '')
      + ' · 缓' + ((_wcBufOverride >= 0 ? _wcBufOverride : bufMs)) + 'ms' + (_wcBufOverride >= 0 ? '(WC)' : '');`,
`    // 2026-11-17：统一口径（手机端换行不丢字段）：HEVC/H.264 直连|中继 · 分辨率 · fps · M · 缓Nms
    RTC264.hudText = (R.codec === 'hevc' ? 'HEVC' : 'H.264') + ' ' + how + ' · ' + res + ' · ' + fpsTxt
      + (mbpsTxt ? ' · ' + mbpsTxt : '')
      + ' · 缓' + ((_wcBufOverride >= 0 ? _wcBufOverride : bufMs)) + 'ms' + (_wcBufOverride >= 0 ? '(WC)' : '');`, 'RTC264 HUD 格式');

// ---------- 5) 流畅 WebRTC（raw） ----------
rep(`      hud.textContent = 'WebRTC 流畅 · ' + (_rs.w && _rs.h ? (_rs.w + '×' + _rs.h) : '—')
        + ' · ' + (vfcFps > 0 ? vfcFps.toFixed(1) + ' fps' : '—')
        + (_rs.mbps > 0 ? (' · ' + _rs.mbps.toFixed(1) + ' Mbps') : '')
        + (peers ? ' · ' + peers[1] + ' 连接' : '')
        + ' · 延迟 ' + rttMs + 'ms';`,
`      hud.textContent = 'WebRTC 流畅 · ' + (_rs.w && _rs.h ? (_rs.w + '×' + _rs.h) : '连接中')
        + ' · ' + (vfcFps > 0 ? (Math.round(vfcFps) + 'fps') : '…')
        + (_rs.mbps > 0 ? (' · ' + _rs.mbps.toFixed(1) + 'M') : '')
        + (rttMs > 0 ? (' · ' + rttMs + 'ms') : '');`, 'raw HUD 格式');

// ---------- 6) MJPEG 低频 ----------
rep(`      hud.textContent = 'MJPEG 低频 · ' + (out ? out[1] : '?') + ' fps'`,
`      hud.textContent = 'MJPEG 低频 · ' + (out ? Math.round(Number(out[1])) : '?') + 'fps'`, 'MJPEG HUD 帧率');

// ---------- 7) 省流量（lowBw） ----------
rep(`      hud.textContent = '省流量模式 · ' + Math.round(1000 / LOWBW_MS) + ' 帧/秒 · ' + lowBwWidth() + ' 宽 q45';`,
`      hud.textContent = '省流量 · ' + lowBwWidth() + '宽 · ' + Math.round(1000 / LOWBW_MS) + 'fps（操作时提速）· q45';`, 'lowBw HUD 格式');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
