// 体检修复 2：原生编码器的退出没有重试/回退（今天实测偶发 MapInputResource rc=8 → 直接没画面）。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) 原生退出：区分主动停/故障退/分辨率要求重启，故障时有限重试，连败则 2 分钟回退 ffmpeg
rep(`  proc.on('exit', (code) => {
    if (h264.proc === proc) { h264.proc = null; h264.killPending = false; }
    console.log('h264: [native] exit code=' + code);
  });`,
`  proc.on('exit', (code) => {
    const wasCurrent = (h264.proc === proc);
    if (wasCurrent) { h264.proc = null; h264.killPending = false; }
    const aliveMs = Date.now() - (h264.startedAt || 0);
    console.log('h264: [native] exit code=' + code + (wasCurrent ? ('（存活 ' + Math.round(aliveMs) + 'ms）') : '（已脱钩，忽略）'));
    if (!wasCurrent) return;            // 主动停/被替换：不重试
    // 2026-11-17（体检）：原生编码器也会因为**瞬时** GPU 资源起不来（实测 MapInputResource rc=8，
    // 上一个编码器刚被杀、显存没回收）。以前这里直接退出 → 页面 5 秒没画面 → 掉兜底。
    // 现在：有限重试；连续失败则 2 分钟内改用 ffmpeg，避免反复黑屏。
    if (code === 3) {                   // 编码器自己要求重启（分辨率变了）
      setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, 300);
      return;
    }
    if (!h264AnyViewer()) return;
    if (aliveMs > 5000) h264.nativeRetry = 0;      // 正常跑过一段时间 → 重新计数
    h264.nativeRetry = (h264.nativeRetry | 0) + 1;
    if (h264.nativeRetry <= 3) {
      const delay = 600 * h264.nativeRetry;
      console.log('h264: [native] 故障退出，' + delay + 'ms 后重试（第 ' + h264.nativeRetry + ' 次）');
      setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, delay);
      return;
    }
    h264.nativeRetry = 0;
    h264.nativeDownUntil = Date.now() + 120000;
    console.log('h264: [native] 连续 ' + 4 + ' 次失败 → 2 分钟内改用 ffmpeg');
    setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, 500);
  });`, '原生退出重试');

// 2) 熔断窗口内不要再选原生
rep(`function h264NativeWanted() {
  if (!H264_ENABLED) return false;`,
`function h264NativeWanted() {
  if (!H264_ENABLED) return false;
  // 2026-11-17（体检）：连续起不来就冷却 2 分钟，避免和 ffmpeg 抢同一块桌面复制反复抖动
  try { if (h264.nativeDownUntil && Date.now() < h264.nativeDownUntil) return false; } catch { }`, '熔断窗口');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
