// 重做 ABR：UU 那种「上限 + 双向自适应」
//   用户设的码率 = **上限**（开了 50M 就是 50M 的天花板）
//   实际码率在上限之下自主调节：环境好就往上爬到上限附近，环境差就快速降下来保帧率
const fs = require('fs');
const f = process.argv[2];
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const before = s.length;

// ---------- ① 整段替换 h264AbrTick ----------
const A_old = [
  '  function h264AbrTick() {',
  '    try {',
  '      if (!h264.proc || !h264.proc.__native) return;',
  '      if (!h264AnyViewer()) { h264AbrReset(); return; }',
  '      // 用户刚手动改过档 -> 让位 120 秒，ABR 这期间不跟用户抢（见画质请求处的 abrHoldUntil）',
  '      if (h264.abrHoldUntil && Date.now() < h264.abrHoldUntil) return;',
  '      const now = Date.now();',
  '      const target = Math.max(3000, Number(H264_KBPS) || 0);',
  '      if (!ABR.at) { ABR.at = now; ABR.gaps0 = h264WsGapCount; ABR.target = target; ABR.kbps = target; return; }',
  '      if (now - ABR.at < 5000) return;',
  '      const dGap = h264WsGapCount - ABR.gaps0;',
  '      ABR.at = now; ABR.gaps0 = h264WsGapCount;',
  '      // 用户改了画质目标 → 从新目标重来（不与用户的选择打架）',
  '      if (ABR.target !== target) { ABR.target = target; ABR.kbps = target; ABR.calm = 0; return; }',
  '      const floor = Math.max(3000, Math.round(target * 0.35));',
  '      const apply = (next, why) => {',
  '        const v = Math.max(floor, Math.min(target, Math.round(next)));',
  '        if (v === ABR.kbps) return;',
  '        ABR.kbps = v;',
  "        try { h264.proc.stdin.write(JSON.stringify({ kbps: v, fps: H264_FPS }) + '\\n'); } catch { }",
  "        console.log('h264: [abr] ' + why + ' → 码率 ' + v + 'kbps（目标 ' + target + '，不重启）');",
  '      };',
  '      if (dGap >= 2) {',
  '        ABR.calm = 0;',
  "        apply(ABR.kbps * 0.7, '5 秒内 ' + dGap + ' 次跟不上');",
  '      } else if (dGap === 1) {',
  '        ABR.calm = 0;',
  "        apply(ABR.kbps * 0.85, '5 秒内 1 次跟不上');",
  '      } else {',
  '        ABR.calm++;',
  "        if (ABR.calm >= 6 && ABR.kbps < target) { apply(ABR.kbps * 1.12, '30 秒无卡顿'); ABR.calm = 0; }",
  '      }',
  '    } catch { }',
  '  }',
].join('\n');

const A_new = [
  '  // 2026-11-17（用户要的「UU 式自适应」）：用户设的码率是**上限**，不是固定值。',
  '  //   · 环境好（不丢帧/不 gap）→ 逐窗口往上爬，逼近上限（每 5 秒涨剩余差距的 1/3，约 15~25 秒到顶）；',
  '  //   · 环境差（有 gap）      → 快速下降保帧率（0.65 / 0.85 两档）；',
  '  //   · 语义：开了 50M 不代表一直发 50M —— 内容静止时 VBR 本来就只发 0.6M；',
  '  //           链路扛不住就自动降到能扛的水平；链路一好又自己爬回 50M 附近。',
  '  function h264AbrTick() {',
  '    try {',
  '      if (!h264.proc || !h264.proc.__native) return;',
  '      if (!h264AnyViewer()) { h264AbrReset(); return; }',
  '      const now = Date.now();',
  '      const ceiling = Math.max(3000, Number(H264_KBPS) || 0);   // 上限 = 用户/配置设的值',
  '      const floor = Math.max(2000, Math.round(ceiling * 0.3));  // 下限：别压成马赛克',
  '      if (!ABR.at) { ABR.at = now; ABR.gaps0 = h264WsGapCount; ABR.target = ceiling; ABR.kbps = ceiling; return; }',
  '      if (now - ABR.at < 5000) return;',
  '      const dGap = h264WsGapCount - ABR.gaps0;',
  '      ABR.at = now; ABR.gaps0 = h264WsGapCount;',
  '      // 用户改了码率上限 → 以新上限为准重新起算（不跟用户的选择打架）',
  '      if (ABR.target !== ceiling) { ABR.target = ceiling; ABR.kbps = ceiling; ABR.calm = 0; return; }',
  '      const apply = (next, why) => {',
  '        const v = Math.max(floor, Math.min(ceiling, Math.round(next)));',
  '        if (v === ABR.kbps) return;',
  '        ABR.kbps = v;',
  "        try { h264.proc.stdin.write(JSON.stringify({ kbps: v, fps: H264_FPS }) + '\\n'); } catch { }",
  "        console.log('h264: [abr] ' + why + ' → 码率 ' + v + 'kbps（上限 ' + ceiling + '，不重启）');",
  '      };',
  '      if (dGap >= 2) {',
  '        ABR.calm = 0;',
  "        apply(ABR.kbps * 0.65, '5 秒内 ' + dGap + ' 次跟不上');",
  '      } else if (dGap === 1) {',
  '        ABR.calm = 0;',
  "        apply(ABR.kbps * 0.85, '5 秒内 1 次跟不上');",
  '      } else {',
  '        ABR.calm++;',
  '        // 无卡顿 → 往上爬：每次吃掉剩余差距的 1/3（至少 8%），约 3~5 个窗口到上限',
  '        if (ABR.kbps < ceiling) {',
  '          const step = Math.max(ABR.kbps * 1.08, ABR.kbps + (ceiling - ABR.kbps) / 3);',
  "          apply(step, '无卡顿，向上自适应（' + ABR.calm + '×5 秒）');",
  '          ABR.calm = 0;',
  '        }',
  '      }',
  '    } catch { }',
  '  }',
].join('\n');

// ---------- ② 手动改档不再"让位 120 秒"，只做一次重置（让 ABR 立刻按新上限工作） ----------
const B_old = [
  '      try {',
  '        if (m.auto !== true) {',
  '          h264AbrReset();',
  '          h264.abrHoldUntil = Date.now() + 120000;',
  '        }',
  '      } catch { }',
].join('\n');
const B_new = [
  '      try {',
  '        // 2026-11-17（用户要的是 UU 式自适应）：手动改码率 = 改**上限**，不是"锁定"。',
  '        // 所以这里只重置一次让 ABR 立刻以新上限起算，不再"让位 120 秒"（那样用户设了 50M 也上不去）。',
  '        if (m.auto !== true) { h264AbrReset(); }',
  '      } catch { }',
].join('\n');

let bad = 0;
for (const [name, o, n] of [['① ABR 双向自适应', A_old, A_new], ['② 手动改档语义=改上限', B_old, B_new]]) {
  if (s.indexOf(o) < 0) { console.log('  未命中: ' + name); bad++; continue; }
  s = s.split(o).join(n);
  console.log('  ok: ' + name);
}
if (bad) { console.log('未写入'); process.exit(1); }
fs.writeFileSync(f, s, 'utf8');
console.log('已写入 ' + before + ' -> ' + s.length);
