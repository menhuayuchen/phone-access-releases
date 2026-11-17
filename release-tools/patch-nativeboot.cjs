// 修复补丁：原生模式下首次启动必须走 WS（原来 startH264 一进门就判 rtc264Wanted，标志还没读出来 → 先走 RTC）。
const fs = require('node:fs');
let t = fs.readFileSync('app/page.mjs', 'utf8');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) 启动阶段（hqGet 那次 status 拉取）就置标志
rep(
  '  const hs = await (await fetch(\'/h264-status?k=\' + encodeURIComponent(KEY), { cache: \'no-store\' })).json();',
  '  const hs = await (await fetch(\'/h264-status?k=\' + encodeURIComponent(KEY), { cache: \'no-store\' })).json();\n' +
  '  // 2026-11-17：原生编码器模式必须在**任何 RTC/WS 选择之前**就知道，否则首次启动会先走 RTC。\n' +
  '  try { if (hs && hs.nativeEncoder === true) window.__paNativeEncoder = true; } catch (e) { }',
  '启动阶段置 native 标志'
);

// 2) rtc264Wanted() 尊重原生模式（WS 没失败过就别走 RTC）
rep(
  '  try { if (window.__paWsHevc === 1) return false; } catch (e) { }',
  '  try { if (window.__paWsHevc === 1) return false; } catch (e) { }\n' +
  '  // 2026-11-17：服务端开了原生编码器（只喂 WS 通道）—— 只要 WS 这条路还没失败过，就**不要**走 RTC。\n' +
  '  // 原生编码器和 ffmpeg 抢同一个桌面复制，走 RTC 会两头打架；而且 WebView 的 RTC 根本不认 H.265。\n' +
  '  try { if (window.__paNativeEncoder === true && window.__paWsHevcFailed !== 1) return false; } catch (e) { }',
  'rtc264Wanted 尊重原生模式'
);

fs.writeFileSync('app/page.mjs', t, 'utf8');
console.log('改动 ' + n + ' 处');
