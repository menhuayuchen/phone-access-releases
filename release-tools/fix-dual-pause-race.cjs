// 体检修复 1：两路 init 依赖"两条流都出过参数集"，但第二路若一开始就被暂停（没人看），
// 永远拿不到 VPS/SPS/PPS → 合并 init 发不出去 → **所有流都没画面**（实测会偶发）。
// 修法：每条流至少编出第一帧之后才允许暂停。
const fs = require('node:fs');
const p = 'app/nvenc-dual.cs';
let t = fs.readFileSync(p, 'utf8');
let n = 0;
function rep(a, b, tag) {
  if (t.indexOf(a) < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}
rep(`                        if (e.paused) continue;`,
`                        // 2026-11-17（体检修复）：暂停必须等这条流**至少编出一帧**之后再生效 ——
                        // 两条流都没出齐参数集时，合并 init 发不出去，客户端会一帧都收不到。
                        if (e.paused && e.frames > 0) continue;`, '暂停需等首帧');
fs.writeFileSync(p, t, 'utf8');
console.log('改动 ' + n + ' 处');
