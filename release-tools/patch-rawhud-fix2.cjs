// 直接在模块作用域补一份 PA_RAW_STATS / paRawStatsTick（上一版插错位置，函数留在 restartRtc 里面了）。
const fs = require('node:fs');
const p = 'app/page.mjs';
const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);

if (lines.some((l) => l.indexOf('var PA_RAW_STATS') >= 0 && l.indexOf('{ w: 0') >= 0 && l.indexOf('function') < 0 && lines.indexOf(l) < 0)) {
  // 占位判断，不做事
}

const block = [
  '// 2026-11-17：流畅模式（WebRTC raw）HUD 的分辨率/码率采样（模块作用域，tick 循环要用）。',
  'var PA_RAW_STATS = { w: 0, h: 0, fps: 0, mbps: 0, bytes: 0, t: 0, at: 0, busy: false };',
  'function paRawStatsTick() {',
  '  try {',
  '    var pc = window.__pc;',
  '    if (!pc || pc.connectionState === \'closed\') return;',
  '    var s = PA_RAW_STATS, now = Date.now();',
  '    if (s.busy || now - s.at < 1000) return;',
  '    s.at = now; s.busy = true;',
  '    pc.getStats().then(function (rep) {',
  '      try {',
  '        rep.forEach(function (r) {',
  '          if (r.type === \'inbound-rtp\' && r.kind === \'video\') {',
  '            var b = Number(r.bytesReceived || 0);',
  '            if (s.bytes > 0 && b >= s.bytes && s.t > 0) {',
  '              var dt = (now - s.t) / 1000;',
  '              if (dt > 0.2) s.mbps = (b - s.bytes) * 8 / dt / 1e6;',
  '            }',
  '            s.bytes = b; s.t = now;',
  '            if (r.frameWidth) { s.w = r.frameWidth; s.h = r.frameHeight; }',
  '            if (r.framesPerSecond) s.fps = r.framesPerSecond;',
  '          }',
  '        });',
  '      } catch (e) { }',
  '      s.busy = false;',
  '    }).catch(function () { s.busy = false; });',
  '  } catch (e) { }',
  '}',
  ''
];

const at = lines.findIndex((l) => l.indexOf('async function pollStats()') >= 0);
if (at < 0) { console.log('未找到 pollStats'); process.exit(1); }
lines.splice(at, 0, ...block);
fs.writeFileSync(p, lines.join(eol), 'utf8');
console.log('已在模块作用域插入 ' + block.length + ' 行（pollStats 前）');
