// 设置面板 = 配置：手动改画质时，把 width/fps/kbps 写回 product.config.json（防抖 1.5s）
const fs = require('fs');
const f = process.argv[2];
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
let n = 0;

// ① 新增持久化函数（放在配置热重载旁边）
const A_anchor = "  setInterval(() => { try { h264CfgReload(); } catch { } }, 5000);";
const A_add = [
  '',
  '  // 2026-11-18（用户要求：设置面板里画质那一栏能直接改配置）：',
  '  // 以前面板改画质只写内存 + h264-quality.state.json，配置文件不动 —— 于是"面板 ↔ 配置"两套值，',
  '  // 重启后又回到配置文件的值，用户会觉得"面板改了没用"。',
  '  // 现在：手动改画质（auto !== true）就把 width/fps/kbps **写回 product.config.json**，',
  '  // 面板从此就是配置本身；配置热重载仍然工作（外部改文件也会同步到面板）。',
  '  let cfgSaveTimer = null;',
  '  function persistQualityToConfig(why) {',
  '    try {',
  '      if (cfgSaveTimer) clearTimeout(cfgSaveTimer);',
  '      cfgSaveTimer = setTimeout(() => {',
  '        cfgSaveTimer = null;',
  '        try {',
  "          const j = JSON.parse(readFileSync(CFG_FILE, 'utf8').replace(/^\\uFEFF/, ''));",
  '          j.screen = j.screen || {};',
  '          j.screen.h264 = j.screen.h264 || {};',
  '          j.screen.h264.width = H264_W;',
  '          j.screen.h264.fps = H264_FPS;',
  '          j.screen.h264.kbps = H264_KBPS;',
  '          writeFileSync(CFG_FILE, JSON.stringify(j, null, 4), \'utf8\');',
  '          // 让热重载别把我们自己写的当成"外部改动"',
  '          cfgH264Seen = { width: H264_W, fps: H264_FPS, kbps: H264_KBPS };',
  '          cfgH264.width = H264_W; cfgH264.fps = H264_FPS; cfgH264.kbps = H264_KBPS;',
  '          try { cfgMtime = statSync(CFG_FILE).mtimeMs; } catch { }',
  "          console.log('h264: 画质已写回配置文件 → width=' + H264_W + ' fps=' + H264_FPS + ' kbps=' + H264_KBPS + '（' + (why || '手动改档') + '）');",
  "        } catch (e) { console.log('h264: 写配置文件失败: ' + String((e && e.message) || e)); }",
  '      }, 1500);',
  '    } catch { }',
  '  }',
].join('\n');

// ② 手动改档时调用它
const B_old = [
  '        // 2026-11-17（用户要的是 UU 式自适应）：手动改码率 = 改**上限**，不是"锁定"。',
  '        // 所以这里只重置一次让 ABR 立刻以新上限起算，不再"让位 120 秒"（那样用户设了 50M 也上不去）。',
  '        if (m.auto !== true) { h264AbrReset(); }',
].join('\n');
const B_new = [
  '        // 2026-11-17（UU 式自适应）：手动改码率 = 改**上限**，只重置一次让 ABR 立刻按新上限起算。',
  '        // 2026-11-18：同时把这次选择**写回配置文件** —— 设置面板就是配置本身，重启后仍是这个值。',
  '        if (m.auto !== true) {',
  '          h264AbrReset();',
  "          try { persistQualityToConfig('画质面板'); } catch { }",
  '        }',
].join('\n');

for (const [name, o, nn] of [['① 持久化函数', A_anchor, A_anchor + '\n' + A_add], ['② 手动改档时写回', B_old, B_new]]) {
  if (s.indexOf(o) < 0) { console.log('  未命中: ' + name); continue; }
  s = s.split(o).join(nn);
  n++;
  console.log('  ok: ' + name);
}
if (n < 2) { console.log('未写入（需要两处都改）'); process.exit(1); }
fs.writeFileSync(f, s, 'utf8');
console.log('已写入');
