// 一次性补丁：解码失败后除了记宽度上限，还要"立刻按新上限重新申请画质"（否则仍按旧宽度重启）。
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

// 解码失败：记上限 + 立刻按新上限重新申请（hqApplyMode 会读 __devCapPick，从而带上新上限）
rep(
  "        try { paWsCapSet((h264.streamW | 0) || 2560); } catch (e0) { }",
  "        try { paWsCapSet((h264.streamW | 0) || 2560); } catch (e0) { }\n" +
  "        // 立刻按新的宽度上限重新申请画质，让下一次 init 就是低一档（否则还会按旧宽度重来）\n" +
  "        try { if (typeof hqApplyMode === 'function') hqApplyMode(true, !!(HQMODE && HQMODE.autoKbps), null, null); } catch (e1) { }",
  '解码失败后重新申请画质'
);

// configure 失败（这台设备解不了这一档）：也记上限
rep(
  "            try { window.__paWsHevcFailed = 1; } catch (e2) { }\n            try { wsFailReport(_why1); } catch (e2) { }",
  "            try { window.__paWsHevcFailed = 1; } catch (e2) { }\n" +
  "            try { paWsCapSet((m && m.width) || (h264.streamW | 0) || 2560); } catch (e2b) { }\n" +
  "            try { wsFailReport(_why1); } catch (e2) { }",
  'configure 失败记上限'
);

fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
