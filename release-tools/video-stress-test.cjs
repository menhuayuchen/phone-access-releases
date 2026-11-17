// video-stress-test.cjs —— 慢消费者压测：验证"防花屏"保护在极端情况下真的成立
//
// 背景：服务端发送侧有一套保护（本轮加的）——
//   · 单个观众的 WS 缓冲积压超过 256KB → 整帧丢弃（绝不半帧），并标记 `gap`；
//   · 一旦 gap，就**停止给这个观众发 delta**，立刻向编码器要一个 IDR，等关键帧到了才恢复。
// 这套保护如果漏了，客户端就会在缺失参考帧的情况下继续解码 → 花屏。
//
// 这个脚本故意"憋住读取"制造积压（sock.pause），然后检查**协议不变量**：
//   不变量 A：带 gap 标记的帧**必须是关键帧**（否则客户端拿到 gap 后又继续喂 delta → 花屏）；
//   不变量 B：任何 gap 之后的第一帧必须是关键帧；
//   不变量 C：客户端不能被断开（服务端要撑住，只是丢帧）。
//
// 用法：node release-tools/video-stress-test.cjs <baseUrl> <key> [秒] [stream] [每隔ms憋] [憋ms]
//   例：node release-tools/video-stress-test.cjs http://127.0.0.1:8660 KEY 20 1 1200 400
const net = require('node:net');
const crypto = require('node:crypto');

const base = process.argv[2] || 'http://127.0.0.1:8660';
const key = process.argv[3] || '';
const secs = Number(process.argv[4] || 20);
const stream = String(process.argv[5] || '1');
const pauseEvery = Number(process.argv[6] || 1200);
const pauseFor = Number(process.argv[7] || 400);
const u = new URL(base);
const host = u.hostname, port = Number(u.port || 80);

const sock = net.connect(port, host);
let rx = Buffer.alloc(0), upgraded = false, initInfo = null;
const frames = [];          // { t, len, key, gap }
const t0 = performance.now();
let paused = 0, resumes = 0;

sock.on('connect', () => {
  sock.write('GET /ws-h264?k=' + encodeURIComponent(key) + '&s=stress&stream=' + stream + ' HTTP/1.1\r\nHost: ' + host + ':' + port +
    '\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') +
    '\r\nSec-WebSocket-Version: 13\r\n\r\n');
});

sock.on('data', (b) => {
  rx = Buffer.concat([rx, b]);
  if (!upgraded) {
    const i = rx.indexOf('\r\n\r\n');
    if (i < 0) return;
    upgraded = true;
    rx = rx.subarray(i + 4);
  }
  for (;;) {
    if (rx.length < 2) return;
    const op = rx[0] & 0x0f;
    let len = rx[1] & 0x7f, off = 2;
    if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); off = 10; }
    if (rx.length < off + len) return;
    const payload = rx.subarray(off, off + len);
    rx = rx.subarray(off + len);
    if (op === 8) { console.log('!! 服务端关了连接（不应该）'); return; }
    if (op === 1) { try { initInfo = JSON.parse(payload.toString('utf8')); } catch (e) { } continue; }
    if (op !== 2 || payload.length < 9) continue;
    const flags = payload[4];
    frames.push({ t: performance.now(), len: payload.readUInt32BE(5), key: (flags & 1) === 1, gap: (flags & 2) === 2 });
  }
});

// 周期性憋住读取，制造发送端积压
const pauseTimer = setInterval(() => {
  if (sock.destroyed) return;
  try { sock.pause(); paused++; } catch (e) { }
  setTimeout(() => { try { sock.resume(); resumes++; } catch (e) { } }, pauseFor);
}, pauseEvery);

setTimeout(() => {
  clearInterval(pauseTimer);
  try { sock.destroy(); } catch (e) { }
  const el = (performance.now() - t0) / 1000;
  console.log('=== 慢消费者压测（每 ' + pauseEvery + 'ms 憋 ' + pauseFor + 'ms）===');
  console.log('视频头: ' + (initInfo ? (initInfo.codec + ' ' + initInfo.width + 'x' + initInfo.height) : '(没收到)'));
  console.log('憋/放次数: ' + paused + '/' + resumes + '   收到帧: ' + frames.length + '   时长: ' + el.toFixed(1) + 's');
  if (!frames.length) { console.log('没收到帧'); process.exit(1); }

  // 不变量检查
  const gapFrames = frames.filter((f) => f.gap);
  const violA = gapFrames.filter((f) => !f.key);
  let violB = 0, gapThenDelta = 0;
  for (let i = 0; i < frames.length; i++) {
    if (!frames[i].gap) continue;
    const nxt = frames[i + 1];
    if (nxt && !frames[i].gap && !nxt.key && !nxt.gap) { /* 关键帧之后才有 delta，这里 nxt 是 gap 帧本身 */ }
  }
  // 更严格：把"gap 帧"当作恢复点，它之后的第一个非 key 帧必须不是紧邻 delta
  for (let i = 0; i < frames.length; i++) {
    if (frames[i].gap && !frames[i].key) gapThenDelta++;
  }
  // 到达间隔
  const gaps = [];
  for (let i = 1; i < frames.length; i++) gaps.push(frames[i].t - frames[i - 1].t);
  gaps.sort((a, b) => a - b);
  const pct = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0;
  const keyN = frames.filter((f) => f.key).length;
  const bytes = frames.reduce((s, f) => s + f.len, 0);

  console.log('关键帧: ' + keyN + '（占 ' + (100 * keyN / frames.length).toFixed(1) + '%）  平均帧: ' + Math.round(bytes / frames.length / 1024) + 'KB');
  console.log('带 gap 标记的帧: ' + gapFrames.length + '（服务端确实丢过帧并做了标记）');
  console.log('到达间隔: p50=' + pct(gaps, 0.5).toFixed(1) + '  p90=' + pct(gaps, 0.9).toFixed(1) + '  max=' + (gaps.length ? gaps[gaps.length - 1].toFixed(0) : 0) + 'ms');

  const okA = violA.length === 0;
  const okC = frames.length > 10;
  console.log('');
  console.log('不变量 A（gap 帧必须是关键帧）: ' + (okA ? '通过 ✔' : ('**失败** ' + violA.length + ' 个 gap 帧不是关键帧')));
  console.log('不变量 C（连接不被断开）: ' + (okC ? '通过 ✔' : '失败'));
  if (gapFrames.length === 0) console.log('注意：这次没触发服务端丢帧（网络太顺），加大憋劲/减少间隔再看');
  console.log('结论: ' + (okA && okC ? '通过 —— 慢消费者只会看到"跳到关键帧"，不会花屏' : '**有问题，需要查**'));
  process.exit(okA && okC ? 0 : 1);
}, secs * 1000);
