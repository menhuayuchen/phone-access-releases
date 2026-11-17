// 通过 Chrome DevTools 协议在**真机页面**里求值（平板 USB + adb forward tcp:9222 之后的用法）。
// 用法：node release-tools/cdp-eval.cjs <webSocketDebuggerUrl> "<js 表达式>"
//   先 adb forward tcp:9222 localabstract:chrome_devtools_remote
//   列表：curl http://127.0.0.1:9222/json/list
// 说明：只读诊断用；表达式里的 return/await 都支持（包在 async 箭头里求值）。
const url = process.argv[2];
const expr = process.argv[3] || '1+1';
if (!url) { console.error('缺少 webSocketDebuggerUrl'); process.exit(2); }
const ws = new WebSocket(url);
const timer = setTimeout(() => { console.log('超时'); try { ws.close(); } catch (e) { } process.exit(1); }, 12000);
ws.onopen = () => {
  ws.send(JSON.stringify({
    id: 1, method: 'Runtime.evaluate',
    params: { expression: '(async () => { ' + expr + ' })()', awaitPromise: true, returnByValue: true, userGesture: true }
  }));
};
ws.onmessage = (ev) => {
  let m = null;
  try { m = JSON.parse(ev.data); } catch (e) { return; }
  if (!m || m.id !== 1) return;
  clearTimeout(timer);
  const r = m.result || {};
  if (r.exceptionDetails) console.log('异常: ' + JSON.stringify(r.exceptionDetails.exception && r.exceptionDetails.exception.description || r.exceptionDetails.text));
  else if (r.result && r.result.value !== undefined) console.log(typeof r.result.value === 'string' ? r.result.value : JSON.stringify(r.result.value));
  else console.log('无返回值');
  try { ws.close(); } catch (e) { }
  process.exit(0);
};
ws.onerror = (e) => { clearTimeout(timer); console.log('WS 错误 ' + (e && e.message)); process.exit(1); };
