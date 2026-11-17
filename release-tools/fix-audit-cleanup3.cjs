// 体检清理 3：计数器复位漏了双路计数、页面里两个只用一次的标记
const fs = require('node:fs');
let n = 0;

// 服务端：h264ResetCounters 补上双路计数
{
  const p = 'app/screen-server.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const a = `function h264ResetCounters() {
  h264.initInfo = null;
  h264.pending = Buffer.alloc(0);
  h264.bytes = 0;
  h264.tsUs = 0;
  h264.frames = 0;
}`;
  if (t.indexOf(a) < 0) console.log('srv 未命中');
  else {
    t = t.replace(a, `function h264ResetCounters() {
  h264.initInfo = null;
  h264.pending = Buffer.alloc(0);
  h264.bytes = 0;
  h264.tsUs = 0;
  h264.frames = 0;
  // 2026-11-17（体检）：双路的每流计数也要一起复位，否则重启后旧数字会一直累加（排障时误导）
  h264.frames1 = 0;
  h264.frames2 = 0;
  h264.dualInit = null;
  h264.dualMode = false;
}`);
    n++; console.log('srv 已改: 复位双路计数');
  }
  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}

// 页面：删掉只用一次的 h264.pickDual 标记（读起来像开关，其实是死值）
{
  const p = 'app/page.mjs';
  let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
  const a = '      h264.pickDual = true;\n';
  if (t.indexOf(a) < 0) console.log('page 未命中');
  else { t = t.replace(a, ''); n++; console.log('page 已删: h264.pickDual'); }
  fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
}
console.log('改动 ' + n + ' 处');
