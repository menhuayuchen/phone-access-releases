// 体检清理（C#）：删掉三个编译器警告对应的死代码
const fs = require('node:fs');
const p = 'app/nvenc-dual.cs';
let t = fs.readFileSync(p, 'utf8');
let n = 0;
function rep(a, b, tag) {
  if (t.indexOf(a) < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) 主循环里没人用的 lastTick/tickCount
rep('        long lastTick = 0, tickCount = 0;\n', '', '删 lastTick/tickCount');
// 2) 类里残留的静态 venum（已改成每流自己的 Enc.venum）
rep('    static SharpDX.Direct3D11.VideoProcessorEnumerator venum;\n', '', '删静态 venum');

fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
