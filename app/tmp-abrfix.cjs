// 修：ABR 不要覆盖用户手动设的码率（用户要求：既能调配置又能自适应）
const fs = require('fs');
const f = process.argv[2];
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const before = s.length;

const A_old = "        const _dpcid = String(m.client || '').slice(0, 40);";
const A_new = [
  "        const _dpcid = String(m.client || '').slice(0, 40);",
  "        // 2026-11-17（用户反馈：码率像被锁死）：**手动档要能压住 ABR**。",
  "        // 以前的问题：手动把码率改成 20000 后，ABR 若还记着之前降到的 9800，下一轮就把编码器又写回 9800，",
  "        // 用户看到的就是「我明明调上去了，过一会儿自己又掉回来」。",
  "        // 现在的规则：任何手动（auto !== true）改档都立即重置 ABR，并给它 120 秒让位期；",
  "        // 让位期过后 ABR 仍可为了保帧率往下调，但**永远不会超过用户设的目标值**。",
  "        try {",
  "          if (m.auto !== true) {",
  "            h264AbrReset();",
  "            h264.abrHoldUntil = Date.now() + 120000;",
  "          }",
  "        } catch { }",
].join('\n');

const B_old = [
  "    if (!h264.proc || !h264.proc.__native) return;",
  "    if (!h264AnyViewer()) { h264AbrReset(); return; }",
].join('\n');
const B_new = [
  "    if (!h264.proc || !h264.proc.__native) return;",
  "    if (!h264AnyViewer()) { h264AbrReset(); return; }",
  "    // 用户刚手动改过档 -> 让位 120 秒，别跟用户抢",
  "    if (h264.abrHoldUntil && Date.now() < h264.abrHoldUntil) return;",
].join('\n');

let bad = 0;
for (const [name, o, n] of [['1 手动改档重置 ABR', A_old, A_new], ['2 ABR 让位期', B_old, B_new]]) {
  if (s.indexOf(o) < 0) { console.log('  未命中: ' + name); bad++; continue; }
  s = s.split(o).join(n);
  console.log('  ok: ' + name);
}
if (bad) { console.log('未写入'); process.exit(1); }
fs.writeFileSync(f, s, 'utf8');
console.log('已写入 ' + before + ' -> ' + s.length);
