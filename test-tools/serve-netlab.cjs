// 极简静态文件服务：给 motion-scene.html / latency-clock.html 用（对比测试时全屏跑）。
// 用法：node serve-netlab.cjs [端口]，默认 8099
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const PORT = Number(process.argv[2] || 8099);
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.json': 'application/json; charset=utf-8', '.mp4': 'video/mp4',
};

http.createServer((req, res) => {
  let p = decodeURIComponent((req.url || '/').split('?')[0]);
  if (p === '/') p = '/motion-scene.html';
  const file = path.join(ROOT, path.normalize(p).replace(/^([/\\])+/, ''));
  if (!file.startsWith(path.resolve(ROOT))) { res.writeHead(403); res.end('forbidden'); return; }
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) { res.writeHead(404); res.end('not found: ' + p); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
}).listen(PORT, '127.0.0.1', () => console.log('netlab static on http://127.0.0.1:' + PORT + '  root=' + ROOT));
