const fs = require('fs');
const f = process.argv[2];
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
// 配置变更 = 运维/用户的显式动作 → 直接应用（不再"只在没人手动改过时才跟随"）
const r1 = s.replace(
  "        if (Number(H264_W) === cfgH264Seen.width) {",
  "        if (true) {   // 配置是显式动作 -> 直接应用（会覆盖界面里的手动值，这是预期行为）"
);
const r2 = s.replace(
  "        if (Number(H264_FPS) === cfgH264Seen.fps) { H264_FPS = Math.max(10, Math.min(240, nf)); out.push(\"fps \" + cfgH264Seen.fps + \"->\" + nf); }",
  "        H264_FPS = Math.max(10, Math.min(240, nf)); out.push(\"fps \" + cfgH264Seen.fps + \"->\" + nf);"
);
const r3 = s.replace(
  "        if (Number(H264_KBPS) === cfgH264Seen.kbps) { H264_KBPS = Math.max(2000, Math.min(100000, nk)); out.push(\"kbps \" + cfgH264Seen.kbps + \"->\" + nk); }",
  "        H264_KBPS = Math.max(2000, Math.min(100000, nk)); out.push(\"kbps \" + cfgH264Seen.kbps + \"->\" + nk);"
);
let n = 0;
if (r1 !== s) { s = r1; n++; console.log('  ok: width 直接应用'); }
if (r2 !== s) { s = r2; n++; console.log('  ok: fps 直接应用'); }
if (r3 !== s) { s = r3; n++; console.log('  ok: kbps 直接应用'); }
if (!n) { console.log('  都没命中'); process.exit(1); }
fs.writeFileSync(f, s, 'utf8');
console.log('已改 ' + n + ' 处');