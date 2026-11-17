// 档位体检：把 宽×高/帧率/码率 的每个档位都请求一遍，核对服务端实际给的数值。
// 用法：node release-tools/tier-sweep.cjs http://127.0.0.1:8671 <key> [client]
const http = require('node:http');

const base = process.argv[2] || 'http://127.0.0.1:8671';
const key = process.argv[3];
const client = process.argv[4] || 'tierprobe';
const u = new URL(base);
const host = u.hostname;
const port = Number(u.port || 80);

function req(method, path, body) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host, port, path, method, headers: data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {} }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => { try { resolve(JSON.parse(b)); } catch (e) { resolve(b); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const widths = [1280, 1600, 1920, 2560];
  const fpss = [30, 60, 90, 120, 240];
  const kbpsList = [8000, 20000, 50000];
  const rows = [];
  for (const w of widths) {
    for (const f of fpss) {
      const body = { client: client, width: w, fps: f, kbps: 20000 };
      const r = await req('POST', '/h264-quality?k=' + key, body);
      await sleep(220);
      rows.push({ kind: 'res', reqW: w, reqF: f, gotW: r && r.width, gotF: r && r.fps, capped: r && r.capped, restart: r && r.restart, hot: r && r.hot });
    }
  }
  for (const kk of kbpsList) {
    const r = await req('POST', '/h264-quality?k=' + key, { client: client, width: 1920, fps: 60, kbps: kk });
    await sleep(220);
    rows.push({ kind: 'kbps', reqK: kk, gotK: r && r.kbps, capped: r && r.capped, restart: r && r.restart, hot: r && r.hot });
  }
  // 汇总
  console.log('=== 分辨率 × 帧率 ===');
  const byW = {};
  for (const r of rows.filter((x) => x.kind === 'res')) {
    byW[r.reqW] = byW[r.reqW] || [];
    byW[r.reqW].push('f' + r.reqF + '→' + r.gotF + (r.capped ? '(capped)' : '') + (r.hot ? '[hot]' : (r.restart ? '[restart]' : '')));
  }
  for (const w of Object.keys(byW)) console.log('  宽 ' + w + ': ' + byW[w].join('  '));
  console.log('=== 码率档 ===');
  for (const r of rows.filter((x) => x.kind === 'kbps')) console.log('  请求 ' + r.reqK + 'kbps → 实际 ' + r.gotK + (r.capped ? '(capped)' : '') + (r.hot ? '[hot]' : ''));
  const status = await req('GET', '/h264-status?k=' + key);
  console.log('=== 当前编码器实际 ===');
  console.log('  ' + JSON.stringify({ codec: status.codec, width: status.width, height: status.height, fps: status.fps, kbps: status.kbps }));
  const bad = rows.filter((r) => r.kind === 'res' && (r.gotW !== r.reqW || (r.gotF !== r.reqF && !r.capped)));
  console.log(bad.length ? ('⚠ 有 ' + bad.length + ' 个请求与返回不一致（见上表 capped 标记）') : '✔ 所有档位返回与请求一致（或被明确 capped）');
  process.exit(0);
})();
