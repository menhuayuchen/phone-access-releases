// 窄屏验证台：把页面塞进 400px 宽的 iframe，逼出手机布局（媒体查询按 iframe 视口生效）。
// 只用于本地验证 HUD 在手机宽度下是否显示完整。
const http = require('node:http');
const KEY = process.argv[2] || '';
const PORT = Number(process.argv[3] || 8701);
const SRC = 'http://127.0.0.1:8660/?k=' + encodeURIComponent(KEY);

const html = `<!doctype html><meta charset="utf-8"><title>窄屏验证台</title>
<style>
  body{margin:0;background:#0b0c10;color:#8b93a1;font:12px/1.4 system-ui;display:flex;gap:16px;padding:12px}
  .col{display:flex;flex-direction:column;gap:6px}
  .lab{font-size:11px;color:#5f6a7a}
  iframe{border:1px solid #2a2e37;border-radius:10px;background:#000}
</style>
<div class="col">
  <div class="lab">400×760（手机竖屏）</div>
  <iframe src="${SRC}" width="400" height="760"></iframe>
</div>
<div class="col">
  <div class="lab">900×600（横屏手机）</div>
  <iframe src="${SRC}" width="900" height="600"></iframe>
</div>
`;

http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end(html);
}).listen(PORT, '127.0.0.1', () => console.log('窄屏验证台 http://127.0.0.1:' + PORT + '/'));
