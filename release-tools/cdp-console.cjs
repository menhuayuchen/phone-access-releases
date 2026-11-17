// 抓某个 Chrome 页面目标的控制台输出/异常（真机排障用）。
// 用法：node release-tools/cdp-console.cjs <webSocketDebuggerUrl> [秒数]
const url = process.argv[2];
const secs = Number(process.argv[3] || 6);
if (!url) { console.error('缺少 webSocketDebuggerUrl'); process.exit(2); }
const ws = new WebSocket(url);
let id = 0;
const send = (method, params) => ws.send(JSON.stringify({ id: ++id, method, params: params || {} }));
ws.onopen = () => {
  send('Runtime.enable');
  send('Log.enable');
  // 顺便把页面当前的关键状态问一遍
  send('Runtime.evaluate', {
    expression: 'JSON.stringify({hud:(document.getElementById("hud")||{}).textContent,stat:(document.getElementById("stat")||{}).textContent,vis:document.visibilityState})',
    returnByValue: true
  });
};
ws.onmessage = (ev) => {
  let m = null;
  try { m = JSON.parse(ev.data); } catch (e) { return; }
  if (m.method === 'Runtime.consoleAPICalled') {
    const t = m.params.type;
    const args = (m.params.args || []).map((a) => (a.value !== undefined ? a.value : (a.description || a.type))).join(' ');
    if (String(args).trim()) console.log('[' + t + '] ' + String(args).slice(0, 300));
  } else if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails || {};
    console.log('[exception] ' + String((d.exception && d.exception.description) || d.text || '').slice(0, 400));
  } else if (m.method === 'Log.entryAdded') {
    const e = m.params.entry || {};
    console.log('[log:' + e.level + '] ' + String(e.text || '').slice(0, 300));
  } else if (m.result && m.result.result && m.result.result.value) {
    console.log('[state] ' + m.result.result.value);
  }
};
ws.onerror = () => { console.log('WS 错误'); process.exit(1); };
setTimeout(() => { try { ws.close(); } catch (e) { } process.exit(0); }, secs * 1000);
