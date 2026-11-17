// 页面补丁：原生两路 —— 启动时问一次自己该走哪一路，WS 连接带上 stream，HUD 标出来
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

// 1) startH264 里：拿到 status 后，如果服务端开了双路，问一次自己该走哪一路
rep(`  try { if (st && st.nativeEncoder === true) window.__paNativeEncoder = true; } catch (e) { }`,
`  try { if (st && st.nativeEncoder === true) window.__paNativeEncoder = true; } catch (e) { }
  // 2026-11-17（两路）：服务端原生编码器一进程编两路（主路 + 更小更轻的第二路）。
  // 这里问一次"我该走哪一路"：吃得下主路 → 1；吃不下 → 2。连不上就算了（默认主路）。
  try {
    if (st && st.dual) {
      h264.pickDual = true;
      const _dc = (typeof __devCapPick === 'function') ? __devCapPick(120, 20000, 0) : null;
      const _pk = await (await fetch('/h264-stream-pick', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          client: CID, width: _dc ? _dc.w : 0, fps: _dc ? _dc.fps : 0, kbps: 0,
          codec: (String(h264.codec || '').toLowerCase() === 'hevc') ? 'hevc' : 'h264',
          pv: PA_PAGE_VER,
          devCap: _dc ? { max: { w: _dc.w, h: _dc.h, f: _dc.fps }, hz: (window.screen && screen.height) ? 0 : 0, n: 1 } : null
        })
      }, { cache: 'no-store' })).json().catch(function () { return null; });
      h264.stream = (_pk && Number(_pk.stream) === 2) ? 2 : 1;
      try { window.__paStream = h264.stream; } catch (e) { }
      if (h264.stream === 2 && _pk && _pk.profile) {
        try { setNote('这台设备走第二路：' + _pk.profile.w + '×' + _pk.profile.h + '@' + _pk.profile.fps + '（更省解码）', 5000); } catch (e) { }
      }
    }
  } catch (e) { }`, '启动问分路');

// 2) WS 连接带 stream
rep(`  const sock = new WebSocket(proto + '//' + location.host + '/ws-h264?k=' + encodeURIComponent(KEY) + '&s=' + SID);`,
`  // 2026-11-17（两路）：带上自己那一路，服务端据此发对应的 init、只喂对应的帧
  const sock = new WebSocket(proto + '//' + location.host + '/ws-h264?k=' + encodeURIComponent(KEY) + '&s=' + SID
    + '&stream=' + (h264.stream === 2 ? 2 : 1));`, 'WS 带 stream');

// 3) HUD 标出第二路
rep(`    hud.textContent = _codecTag + (window.__paNativeEncoder ? ' 零拷贝 · ' : ' 直连 · ') + (w && h ? (w + 'x' + h) : '连接中') + ' · '`,
`    hud.textContent = _codecTag + (window.__paNativeEncoder ? ' 零拷贝 · ' : ' 直连 · ') + ((h264.stream === 2) ? '流2 · ' : '') + (w && h ? (w + 'x' + h) : '连接中') + ' · '`,
  'HUD 标流2');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
