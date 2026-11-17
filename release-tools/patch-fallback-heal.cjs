// 补丁：兜底模式自愈 —— 服务端重启/网络恢复后自动切回首选高清通道；服务端不可达时不要计入"高清重试次数"。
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

// 1) 健康轮询：恢复后把兜底通道拉回高清
rep(`    if (wasDown && qualityPending && Date.now() - qualityPending < 600000) {
      qualityPending = 0;
      setTimeout(() => location.reload(), 800);
    }`,
`    if (wasDown && qualityPending && Date.now() - qualityPending < 600000) {
      qualityPending = 0;
      setTimeout(() => location.reload(), 800);
    }
    // 2026-11-17（兜底自愈）：服务端重启 / 网络恢复后，如果现在停在兜底通道（低频画面 / 省流量），
    // 自动切回首选高清通道；同时清掉内存里的"HEVC 失败"判定 —— 那次失败多半只是服务端在重启，
    // 不清的话设备会一直卡在 5fps 的低频画面，直到用户手动刷新（实测就是这样）。
    if (wasDown) {
      try {
        window.__paSrvDown = 0;
        const inFallback = (state.mode === 'mjpeg') || !!state.lowBw;
        if (inFallback) {
          try { window.__paWsHevcFailed = 0; window.__paWsHevcTriedH264 = 0; } catch (e) { }
          try { h264.bootTries = 0; h264.errs = 0; } catch (e) { }
          console.log('srv 恢复：从兜底模式切回高清');
          try { btnCrisp.click(); } catch (e) { try { startH264(); } catch (e2) { } }
        } else {
          try { h264.bootTries = 0; } catch (e) { }
        }
      } catch (e) { }
    }
    try { window.__paSrvDown = 0; } catch (e) { }`, '恢复后自愈');

// 2) 轮询失败时打上"服务端不可达"标记（5s-no-init 的兜底判断要用）
rep(`    failPolls = (failPolls | 0) + 1;`,
`    failPolls = (failPolls | 0) + 1;
    try { window.__paSrvDown = 1; } catch (e) { }`, '标记服务端不可达');

// 3) 高清 5 秒没起来时：服务端本身连不上 → 只是重试，不计入"高清多次失败"
rep(`      h264.bootTries = (h264.bootTries || 0) + 1;
      if (h264.bootTries <= 2) { restartH264(); return; }   // 先重试高清，别直接掉低频`,
`      // 2026-11-17：服务端正在重启（/health 也连不上）时，这**不说明**高清通道有问题，
      // 不能计入「高清多次连不上」，否则一次部署就把所有设备打进低频画面。
      if (window.__paSrvDown === 1) { setTimeout(function () { if (state.mode === 'h264') restartH264(); }, 1500); return; }
      h264.bootTries = (h264.bootTries || 0) + 1;
      if (h264.bootTries <= 3) { restartH264(); return; }   // 先重试高清，别直接掉低频`, '不计入服务端重启');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
