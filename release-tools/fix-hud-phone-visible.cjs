// 修"手机上一个数字都不显示"的根因：
//   手机（max-width:960px）的样式里写着 `#hud { display: none !important }`，
//   注释理由是"#stat 和 #hud 内容重复，只留 #stat 一个" —— 但 #stat 只被 setStat() 写模式名，
//   分辨率/帧率/码率全在 #hud 里，于是手机上只剩 "高清 · HEVC（WebSocket）" 一个数字都没有。
// 修法：
//   1) 手机端显示 #hud（数字回来了），并让顶部胶囊允许换行（最长两行）；
//   2) 去掉后置样式里的 `white-space: nowrap !important`（它会把胶囊撑高/截断）；
//   3) 胶囊内两个 span 不再各自 ellipsis（换行由容器处理）。
const fs = require('node:fs');
const p = 'app/page.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) 手机端：把 #hud 显示出来 + 胶囊允许换行
rep(`@media (max-width: 960px) {
  #stat { display: inline !important; }
  /* 手机上 #stat 和 #hud 的内容是重复的（都是"分辨率 · 帧率 · 码率"），
     两个都显示会让顶部胶囊拉得特别长，只留 #stat 一个。设置里的开关仍然两者一起控制。 */
  #hud { display: none !important; }`,
`@media (max-width: 960px) {
  #stat { display: inline !important; }
  /* 2026-11-17（数值显示不全）：原来这里把 #hud 藏了，以为 #stat 会带着数值 ——
     但 #stat 只有模式名，分辨率/帧率/码率全在 #hud 里，结果手机上**一个数字都没有**。
     现在 #hud 一律显示；顶部胶囊改成可换行（最多两行），长数值不会被截断。 */
  #hud { display: inline !important; }
  #paTop { white-space: normal !important; flex-wrap: wrap !important; row-gap: 2px !important; }
  #paTop #stat, #paTop #hud { overflow: visible !important; text-overflow: clip !important; }`, '手机端显示 #hud + 胶囊可换行');

// 2) 后置样式里的 nowrap !important 去掉
rep(`  /* 第 3 批：#hud 已经住进顶部状态胶囊，不能再按 " · " 拆成多行（会把胶囊撑高挡住画面） */
  #hud { white-space: nowrap !important; text-align: left !important; }`,
`  /* 第 3 批：#hud 已经住进顶部状态胶囊。2026-11-17：改成允许换行 ——
     手机上一行放不下全部数值时宁可占两行，也不能截断（用户反馈"数值显示不全"）。 */
  #hud { white-space: normal !important; text-align: left !important; }`, '后置样式允许换行');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
