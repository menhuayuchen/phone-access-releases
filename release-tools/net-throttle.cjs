// net-throttle.cjs —— 弱网模拟代理（不需要管理员，不碰系统 QoS / tc）
//
// 为什么需要它：Chrome DevTools 的 Network.emulateNetworkConditions **对 WebSocket 不生效**
// （实测：下发 200ms 仿真后，我们页面测得的 rtt 仍然 15~20ms，说明 WS 根本没被节流）。
// 所以弱网只能自己在传输层做：客户端连这个代理，代理再转发给真正的 8660，
// 在转发路径上人为加"延迟"和"带宽上限"。
//
// 用法：
//   node release-tools/net-throttle.cjs <监听地址:端口> <目标地址:端口> [延迟ms] [限速kbps(0=不限)]
//   例：node release-tools/net-throttle.cjs 100.108.92.22:8670 127.0.0.1:8660 80 3000
//
// 说明：延迟用"攒够 delayMs 再放行"实现（不是加密/协议破解，纯字节转发）；限速用每秒令牌桶。
// 平板侧打开 http://<监听地址>:<端口>/?k=... 即可（页面内所有相对地址会自动走代理）。
const net = require('node:net');

const listen = String(process.argv[2] || '127.0.0.1:8670');
const target = String(process.argv[3] || '127.0.0.1:8660');
const delayMs = Math.max(0, Number(process.argv[4] || 0));
const kbps = Math.max(0, Number(process.argv[5] || 0));

const [lh, lp] = listen.split(':'); const [th, tp] = target.split(':');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let conns = 0, bytesUp = 0, bytesDown = 0;

// 一个方向：可选延迟 + 可选限速
function pump(src, dst, dir) {
  let queue = Buffer.alloc(0);
  let timer = null;
  let carry = 0;            // 本秒剩余可用字节
  let secondAt = Date.now();

  const flush = () => {
    timer = null;
    if (!queue.length) return;
    let out = queue; queue = Buffer.alloc(0);
    if (kbps > 0) {
      const now = Date.now();
      if (now - secondAt >= 1000) { secondAt = now; carry = 0; }
      const budget = (kbps * 1024) / 8 - carry;
      if (out.length > budget) {
        const send = Math.max(0, Math.floor(budget));
        if (send > 0) { try { dst.write(out.subarray(0, send)); carry += send; } catch (e) { } }
        queue = Buffer.concat([out.subarray(Math.max(0, send)), queue]);   // 余下的下一轮
        if (!timer) timer = setTimeout(flush, 20);
        return;
      }
      carry += out.length;
    }
    try { dst.write(out); } catch (e) { }
    if (dir === 'up') bytesUp += out.length; else bytesDown += out.length;
    if (queue.length && !timer) timer = setTimeout(flush, 5);
  };

  src.on('data', (b) => {
    if (delayMs > 0) { queue = Buffer.concat([queue, b]); if (!timer) timer = setTimeout(flush, delayMs); }
    else { queue = Buffer.concat([queue, b]); if (!timer) timer = setTimeout(flush, 0); }
  });
  src.on('end', () => { try { dst.end(); } catch (e) { } });
  src.on('error', () => { try { dst.destroy(); } catch (e) { } });
}

const srv = net.createServer((c) => {
  conns++;
  c.setNoDelay(true);
  const up = net.connect(Number(tp), th);
  up.setNoDelay(true);
  pump(c, up, 'up');
  pump(up, c, 'down');
  c.on('close', () => { try { up.destroy(); } catch (e) { } conns = Math.max(0, conns - 1); });
  up.on('close', () => { try { c.destroy(); } catch (e) { } });
  up.on('error', () => { try { c.destroy(); } catch (e) { } });
});
srv.listen(Number(lp), lh, () => {
  console.log('throttle ' + listen + ' -> ' + target + ' delay=' + delayMs + 'ms rate=' + (kbps ? kbps + 'kbps' : '不限'));
});
setInterval(() => { /* 保持进程活着 */ }, 60000);
process.on('SIGTERM', () => process.exit(0));
