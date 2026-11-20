// serve-blob.cjs —— 给"真实拥塞"测试用的极简下载源
// 用途：让手机 curl 一个 200MB 文件，占满 Wi-Fi 空口，观察远程流在真实拥塞下的表现。
// 只监听本机 LAN IP，端口默认 8661；不碰生产服务。
const http = require('node:http');
const fs = require('node:fs');

const PORT = Number(process.argv[2] || 8661);
const FILE = process.argv[3] || 'D:\\temp\\pa-blob.bin';
if (!fs.existsSync(FILE)) { console.error('缺文件: ' + FILE); process.exit(2); }
const SIZE = fs.statSync(FILE).size;

http.createServer((req, res) => {
  if (req.url.startsWith('/size')) {
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end(String(SIZE));
  }
  res.writeHead(200, {
    'content-type': 'application/octet-stream',
    'content-length': String(SIZE),
    'cache-control': 'no-store',
  });
  const rs = fs.createReadStream(FILE);
  rs.pipe(res);
  res.on('close', () => { try { rs.destroy(); } catch { } });
  req.on('close', () => { try { rs.destroy(); } catch { } });
}).listen(PORT, '0.0.0.0', () => {
  console.log('serve-blob: http://0.0.0.0:' + PORT + '/blob (' + Math.round(SIZE / 1048576) + ' MB)');
});
