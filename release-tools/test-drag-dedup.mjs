// test-drag-dedup.mjs —— 单指拖动「去重 + 必发当前点」的离线验证（2026-11-13）
//
// 为什么这样测：page.mjs 里的指针处理跑在浏览器里，但真正要验证的是**发送决策**这一个纯函数段。
// 所以直接从 app/page.mjs 里**抽出那段真实代码**（不是抄一份），用 mock 的 ptr/queue/toScreen 跑断言。
// 抽的是文本，所以代码改了这里会跟着变；如果哪天抽不到了，测试会直接失败而不是静默通过。
//
// 用法: node release-tools/test-drag-dedup.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FILE = path.join(__dirname, '..', 'app', 'page.mjs');
const src = fs.readFileSync(FILE, 'utf8');

const START = '    const _sendMove = function (sx, sy) {';
const END = '    try { const _cur = toScreen(q.x, q.y); _sendMove(_cur.x, _cur.y); } catch (e4) { }';
const a = src.indexOf(START);
const b = src.indexOf(END);
if (a < 0 || b < 0 || b < a) {
  console.log('[FAIL] 抽不到拖动发送代码块（page.mjs 结构变了），抽到的位置: start=' + a + ' end=' + b);
  process.exit(1);
}
const block = src.slice(a, b + END.length);
console.log('[OK] 抽到代码块 ' + block.split('\n').length + ' 行 / ' + block.length + ' 字符');

// 用真实代码文本构造一个小执行环境
const run = new Function('window', 'ptr', 'queue', 'e', 'layoutPoint', 'toScreen', 'q', block + '\n; return window.__inStat;');

function makeCase(coalesced) {
  const sent = [];
  const win = {};
  const ptr = {};
  const queue = (m) => sent.push(m);
  const layoutPoint = (x, y) => ({ x, y });
  const toScreen = (x, y) => ({ x, y });                 // 屏幕坐标 == 页面坐标，便于断言
  const e = coalesced === null ? {} : { getCoalescedEvents: () => coalesced };
  return { win, ptr, queue, e, layoutPoint, toScreen, sent };
}

let fail = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log((ok ? '  [OK] ' : '  [FAIL] ') + name + (ok ? '' : '  期望 ' + JSON.stringify(want) + ' 实际 ' + JSON.stringify(got)));
  if (!ok) fail++;
}

// 1) 没有 coalesced：每个不同坐标都发
{
  const c = makeCase(null);
  const stat = run(c.win, c.ptr, c.queue, {}, c.layoutPoint, c.toScreen, { x: 10, y: 20 });
  check('无补点：发 1 点', { sent: stat.sent, dup: stat.dup, n: c.sent.length }, { sent: 1, dup: 0, n: 1 });
  check('无补点：坐标正确', c.sent[0], { t: 'move', x: 10, y: 20 });
}

// 2) 相邻重复坐标：只发第一次（原来 12.8% 的重复注入就出在这）
{
  const c = makeCase(null);
  run(c.win, c.ptr, c.queue, {}, c.layoutPoint, c.toScreen, { x: 10, y: 20 });
  run(c.win, c.ptr, c.queue, {}, c.layoutPoint, c.toScreen, { x: 10, y: 20 });
  run(c.win, c.ptr, c.queue, {}, c.layoutPoint, c.toScreen, { x: 10, y: 20 });
  const stat = run(c.win, c.ptr, c.queue, {}, c.layoutPoint, c.toScreen, { x: 11, y: 20 });
  check('同坐标 4 次：只发 2 次', { n: c.sent.length, dup: stat.dup }, { n: 2, dup: 2 });
}

// 3) coalesced 已包含当前点：不重复注入，且当前点确实在队列里
{
  const pts = [{ clientX: 1, clientY: 1 }, { clientX: 2, clientY: 2 }, { clientX: 3, clientY: 3 }];
  const c = makeCase(pts);
  const stat = run(c.win, c.ptr, c.queue, c.e, c.layoutPoint, c.toScreen, { x: 3, y: 3 });
  check('补点含当前点：发 3 点、去重 1 次', { n: c.sent.length, dup: stat.dup }, { n: 3, dup: 1 });
  check('补点含当前点：最后一点=当前点', c.sent[c.sent.length - 1], { t: 'move', x: 3, y: 3 });
}

// 4) coalesced **不含**当前点（原 bug 场景）：当前点必须补发
{
  const pts = [{ clientX: 1, clientY: 1 }, { clientX: 2, clientY: 2 }];
  const c = makeCase(pts);
  const stat = run(c.win, c.ptr, c.queue, c.e, c.layoutPoint, c.toScreen, { x: 9, y: 9 });
  check('补点不含当前点：当前点被补发', { n: c.sent.length, last: c.sent[c.sent.length - 1], dup: stat.dup },
    { n: 3, last: { t: 'move', x: 9, y: 9 }, dup: 0 });
}

// 5) 新一次手势（ptr 换了）不能沿用上次坐标
{
  const c1 = makeCase(null);
  run(c1.win, c1.ptr, c1.queue, {}, c1.layoutPoint, c1.toScreen, { x: 10, y: 20 });
  const c2 = makeCase(null);                       // 新 ptr
  const stat = run(c2.win, c2.ptr, c2.queue, {}, c2.layoutPoint, c2.toScreen, { x: 10, y: 20 });
  check('新手势同坐标仍要发', { n: c2.sent.length, dup: stat.dup }, { n: 1, dup: 0 });
}

console.log(fail ? '\n==> ' + fail + ' 项不通过' : '\n==> 全部通过');
process.exit(fail ? 1 : 0);
