// cdp-net.cjs —— 给真机页面下发 CDP 网络仿真（不需要管理员，不碰系统 QoS）
// 用法：
//   node release-tools/cdp-net.cjs <wsUrl> latency <毫秒> [下行kbps] [上行kbps] [丢包率?] 
//   node release-tools/cdp-net.cjs <wsUrl> clear
// 说明：Chrome 的 Network.emulateNetworkConditions 作用于该页面进程的网络栈，
//       用来模拟"弱网/高延迟"最省事且可复现；丢包率 Chrome 原生不提供，用 latency+吞吐代替。
const url = process.argv[2];
const cmd = String(process.argv[3] || 'clear').toLowerCase();
if (!url) { console.error('缺少 webSocketDebuggerUrl'); process.exit(2); }

const latency = Number(process.argv[4] || 0);
const downKbps = Number(process.argv[5] || 0);      // 0 = 不限
const upKbps = Number(process.argv[6] || 0);

const params = cmd === 'clear'
  ? { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }
  : {
      offline: false,
      latency: Math.max(0, latency),
      downloadThroughput: downKbps > 0 ? (downKbps * 1024) / 8 : -1,   // CDP 单位是 字节/秒
      uploadThroughput: upKbps > 0 ? (upKbps * 1024) / 8 : -1,
    };

const ws = new WebSocket(url);
const timer = setTimeout(() => { console.log('超时'); try { ws.close(); } catch (e) { } process.exit(1); }, 12000);
let id = 0;
ws.onopen = () => {
  ws.send(JSON.stringify({ id: ++id, method: 'Network.enable', params: {} }));
};
ws.onmessage = (ev) => {
  let m = null;
  try { m = JSON.parse(ev.data); } catch (e) { return; }
  if (!m) return;
  if (m.id === 1) {
    // Network.enable 完成 → 下发仿真
    ws.send(JSON.stringify({ id: 2, method: 'Network.emulateNetworkConditions', params }));
    return;
  }
  if (m.id === 2) {
    clearTimeout(timer);
    const desc = cmd === 'clear' ? '清除仿真（恢复直连）'
      : ('仿真 latency=' + params.latency + 'ms 下行=' + (downKbps || '不限') + 'kbps 上行=' + (upKbps || '不限') + 'kbps');
    if (m.error) console.log('失败: ' + JSON.stringify(m.error));
    else console.log('已下发: ' + desc);
    try { ws.close(); } catch (e) { }
    process.exit(0);
  }
};
ws.onerror = (e) => { clearTimeout(timer); console.log('WS 错误 ' + (e && e.message)); process.exit(1); };
