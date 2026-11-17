// 补丁：低频画面（省流量/MJPEG 兜底）动态帧率 —— 有操作时提速到 12fps，静止 2 秒后回落到 5fps。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

rep(`  // 改动：500ms -> 200ms（2fps -> 5fps）。
  // 原来 2fps 是「只看一眼」的极端省流量，但用来点东西几乎没法操作（用户反馈很卡）。
  // 5fps 流量仍约为正常模式的十分之一，却能看清点击落点。
  lowTimer = setInterval(() => {
    if (stopped || state.mode !== 'mjpeg') return;
    img.src = lowBwUrl();
  }, LOWBW_MS);`,
`  // 2026-11-17（用户反馈"兜底很卡"）：改成**动态帧率**。
  //   静止：5fps（省流量，跟以前一样）
  //   刚有操作（2 秒内）：12fps —— 点东西时画面跟得上，落点看得清
  // 原来固定 5fps 的问题：手指有点下去，画面要 200ms 才动，感觉"点不动"。
  lowTimer = setTimeout(function tickLowBw() {
    if (stopped || state.mode !== 'mjpeg') return;
    img.src = lowBwUrl();
    var active = (Date.now() - (window.__paLastInputAt || 0)) < 2000;
    var ms = active ? 80 : LOWBW_MS;
    lowTimer = setTimeout(tickLowBw, ms);
  }, LOWBW_MS);`, '低频动态帧率');

// stopLowBw 用 clearInterval，setTimeout 也能被 clearInterval 清（同一个 id 语义），但显式改清楚
rep(`function stopLowBw() {
  if (lowTimer) { clearInterval(lowTimer); lowTimer = null; }
}`,
`function stopLowBw() {
  if (lowTimer) { clearTimeout(lowTimer); clearInterval(lowTimer); lowTimer = null; }
}`, 'stopLowBw 兼容');

// 输入发生处打时间戳：queue() 是所有输入事件的唯一入口，改这里最稳
rep(`function queue(ev) {
  if (!paTapDedup(ev)) return;   // 2026-11-17：WebView 重复派发导致的重复点击，丢掉`,
`function queue(ev) {
  try { window.__paLastInputAt = Date.now(); } catch (e) { }   // 低频画面据此临时提速
  if (!paTapDedup(ev)) return;   // 2026-11-17：WebView 重复派发导致的重复点击，丢掉`, '记输入时间');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
