// mf-switch.cjs —— 一次性验证脚本（2026-11-20，mf-dual 后端接入验证用）
// 作用：改**生产配置**里的 screen.h264.encoders.mf 开关（默认不存在 = false），并回读校验。
// 不碰其它字段（只增/删 encoders.mf 这一个键；off 时把空 encoders 对象删掉，回到原样）。
// 用法（在仓库根目录）：
//   node release-tools\mf-switch.cjs on       # 打开
//   node release-tools\mf-switch.cjs off      # 关闭并清理键
//   node release-tools\mf-switch.cjs show     # 只看当前值
const fs = require('node:fs');
const path = require('node:path');

const prod = path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess');
const CFG = path.join(prod, 'product.config.json');
const mode = String(process.argv[2] || 'show').toLowerCase();

function read() {
  const raw = fs.readFileSync(CFG, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(raw);
}
function write(j) {
  fs.writeFileSync(CFG, JSON.stringify(j, null, 4), 'utf8');
}
function nowVal() {
  const j = read();
  const e = j && j.screen && j.screen.h264 && j.screen.h264.encoders;
  return { j, on: !!(e && e.mf === true), has: !!(e && Object.prototype.hasOwnProperty.call(e, 'mf')) };
}

if (!fs.existsSync(CFG)) { console.error('[x] 找不到生产配置: ' + CFG); process.exit(2); }

const before = nowVal();
console.log('生产配置: ' + CFG);
console.log('改前 mf=' + before.on + '（键存在=' + before.has + '）');

if (mode === 'on' || mode === 'off') {
  const j = before.j;
  j.screen = j.screen || {};
  j.screen.h264 = j.screen.h264 || {};
  if (mode === 'on') {
    j.screen.h264.encoders = Object.assign({}, j.screen.h264.encoders || {}, { mf: true });
  } else {
    const e = j.screen.h264.encoders;
    if (e && typeof e === 'object') {
      delete e.mf;
      if (Object.keys(e).length === 0) delete j.screen.h264.encoders;   // 空对象也清掉，回到"原本没有这个键"
    }
  }
  write(j);
  // 回读校验（JSON 能解析 + 值正确 + 其它关键字段没动）
  const after = nowVal();
  const sameKeys = ['nativeEncoder', 'codec', 'width', 'fps', 'kbps', 'nativeDualS2Codec'].every(function (k) {
    return JSON.stringify(before.j.screen.h264[k]) === JSON.stringify(after.j.screen.h264[k]);
  });
  console.log('改后 mf=' + after.on + '（键存在=' + after.has + '）  其它画质/编码字段未变=' + sameKeys);
  if ((mode === 'on') !== after.on) { console.error('[x] 回读校验失败'); process.exit(3); }
  if (!sameKeys) { console.error('[x] 其它字段被改动了'); process.exit(4); }
} else if (mode === 'show') {
  console.log('当前 mf=' + before.on);
} else {
  console.error('[x] 用法: mf-switch.cjs on|off|show');
  process.exit(1);
}
console.log('OK');
