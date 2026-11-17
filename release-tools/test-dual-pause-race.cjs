// 验证：两路模式下**立刻暂停第二路**，合并 init 还能不能发出去（修 bug 前会卡住：没人收到画面）。
const { spawn } = require('node:child_process');
const path = require('node:path');

const exe = path.join(process.env.TEMP, 'nvdual', 'nvenc-dual.exe');
const args = ['ws', '1920', '1200', '4', '60', '12000', 'hevc', 'vbr', 'ws', 'dual', '1280', '800', '60', '7680'];
const child = spawn(exe, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

let out = Buffer.alloc(0);
let err = '';
child.stdout.on('data', (d) => { out = Buffer.concat([out, d]); });
child.stderr.on('data', (d) => { err += String(d); });

// 立刻暂停第二路（模拟"没人看第二路"）
child.stdin.write('{"s2on":0}\n');

child.on('exit', (code) => {
  const nl = out.indexOf(0x0a);
  let initOk = false, streams = [];
  if (nl > 0) {
    try {
      const j = JSON.parse(out.slice(0, nl).toString('utf8'));
      initOk = j.dual === true;
      streams = (j.streams || []).map((s) => s.stream + ':' + s.width + 'x' + s.height);
    } catch (e) { }
  }
  // 统计各流帧数
  let off = nl > 0 ? nl + 1 : 0, c1 = 0, c2 = 0;
  while (off + 10 <= out.length) {
    const sid = out[off];
    const len = out.readUInt32BE(off + 6);
    if (off + 10 + len > out.length) break;
    if (sid === 1) c1++; else if (sid === 2) c2++;
    off += 10 + len;
  }
  console.log('init 已发出: ' + (initOk ? 'YES ' + streams.join(' + ') : 'NO ← 这就是 bug'));
  console.log('流1 帧=' + c1 + ' 流2 帧=' + c2 + '（暂停生效后流2应明显少于流1）');
  const pauseLogged = /流2 暂停编码/.test(err);
  console.log('暂停命令被处理: ' + (pauseLogged ? 'YES' : 'NO'));
  console.log(initOk && c1 > 50 ? 'PASS：即使一开始就暂停第二路，两路 init 正常、主流有画面' : 'FAIL');
  process.exit(0);
});
setTimeout(() => { try { child.kill(); } catch (e) { } }, 6000);
