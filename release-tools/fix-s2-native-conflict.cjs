// 老代码 vs 新逻辑冲突修复：原生编码器（DXGI 桌面复制单消费者）在跑时，
// S2 的"独立第二路 ffmpeg"绝对不能再抓同一块桌面 —— 否则两边都掉（E_ACCESSDENIED / 抢源）。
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

rep(`function s2StartEncoder() {
  if (!S2.profile) return;`,
`function s2StartEncoder() {
  if (!S2.profile) return;
  // 2026-11-17（老代码冲突）：原生编码器已经占了 DXGI 桌面复制（单消费者），
  // 这里再起一只 ddagrab 的 ffmpeg 会两边都抓不到画面（静默黑屏）。
  // 原生模式下第二路由**编码器内部**的第二条流提供（h264NativeDualProfile），不需要 S2 进程。
  try {
    if (h264NativeWanted()) {
      if (!S2.__nativeSkipLogged) {
        S2.__nativeSkipLogged = 1;
        console.log('rtc264: [第二路] 原生编码器正在跑 → 跳过 S2 独立编码器（第二路由原生两路提供）');
      }
      return;
    }
  } catch { }`, 'S2 原生守卫');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
