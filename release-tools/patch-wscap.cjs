// 一次性补丁：给页面加"WebSocket HEVC 解码宽度记忆"（2560 解失败后自动降到下一档再试，别掉 MJPEG）。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8');
let n = 0;
function rep(a, b, tag) {
  const first = t.indexOf(a);
  if (first < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, first + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

const helpers = [
  '',
  '// 2026-11-17（平板实测回归）：这台平板 devcap 自报 2560x1600，但真机解 2560 的 HEVC 会持续报',
  '// "worker: dec: Decoding error"（1920 正常）。以前失败后一路重试，最后掉到 MJPEG（低频画面）。',
  '// 现在记一个客户端侧的解码宽度上限：某档解失败就把上限压到下一档，下次直接请求低档。',
  '// 清 localStorage.paWsCapW 即可恢复。',
  'var PA_WS_WIDTHS = [2560, 1920, 1600, 1280];',
  'function paWsCapW() {',
  '  try { var v = Number(localStorage.getItem(\'paWsCapW\') || 0); return (v >= 640) ? v : 0; } catch (e) { return 0; }',
  '}',
  'function paWsNextLower(w) {',
  '  var cur = Math.max(640, Math.round(Number(w) || 0));',
  '  for (var i = 0; i < PA_WS_WIDTHS.length; i++) { if (PA_WS_WIDTHS[i] < cur - 1) return PA_WS_WIDTHS[i]; }',
  '  return 640;',
  '}',
  'function paWsCapSet(w) {',
  '  try {',
  '    var nv = paWsNextLower(w);',
  '    var cur = paWsCapW();',
  '    if (!cur || nv < cur) localStorage.setItem(\'paWsCapW\', String(nv));',
  '  } catch (e) { }',
  '}'
].join('\n');

rep('function __devCapPick(capF, capK, capW) {', helpers + '\nfunction __devCapPick(capF, capK, capW) {', '宽度记忆工具函数');

rep(
  '    if (w < 1920 && wMax >= 1920) w = 1920;',
  '    if (w < 1920 && wMax >= 1920) w = 1920;\n' +
  '    // 2026-11-17：这台设备之前在更宽的解码上失败过 → 按记忆上限来（避免又掉 MJPEG）\n' +
  '    try { var _capw = paWsCapW(); if (_capw && w > _capw) w = _capw; } catch (e) { }',
  '应用解码宽度上限'
);

rep(
  '      if (h264.errs >= 8) {',
  '      if (h264.errs >= 8) {\n' +
  '        // 2026-11-17：这一档真解不了 → 记住"再低一档"，下次直接请求低档（别一路崩到 MJPEG）\n' +
  '        try { paWsCapSet((h264.streamW | 0) || 2560); } catch (e0) { }',
  '解码失败记上限'
);

fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
