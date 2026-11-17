// 一次性补丁脚本：给 screen-server.mjs 加"输入事件留痕"（排查单点被当成双击）。
const fs = require('node:fs');
const path = process.argv[2] || 'app/screen-server.mjs';
let t = fs.readFileSync(path, 'utf8');
let changed = 0;

function rep(oldS, newS, tag) {
  if (t.indexOf(oldS) < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(oldS, newS);
  changed++;
  console.log('已改: ' + tag);
}

// 1) 留痕设施（放在 INPUT_STATS 定义后面）
rep(
  'const INPUT_STATS = { http: 0, ws: 0, since: Date.now() };',
  'const INPUT_STATS = { http: 0, ws: 0, since: Date.now() };\n' +
  '// 2026-11-17（排查单点被当成双击）：记录最近 24 条输入事件（类型/来源/批次号），\n' +
  '// 通过 /h264-status 的 inRecent 字段读出来 —— 一次点击到底收到几个 click，一目了然。\n' +
  'const INPUT_RECENT = [];\n' +
  'let INPUT_BATCH = 0;\n' +
  'function inputNote(ev, src, batch) {\n' +
  '  try {\n' +
  '    INPUT_RECENT.push({ t: String((ev && ev.t) || \'?\'), src: src, batch: batch, b: (ev && ev.b), n: (ev && ev.n), at: Date.now() });\n' +
  '    if (INPUT_RECENT.length > 24) INPUT_RECENT.shift();\n' +
  '  } catch { }\n' +
  '}',
  '留痕设施'
);

// 2) HTTP /input
rep(
  '        for (const ev of evs) { input.send(ev); }\n        INPUT_STATS.http += evs.length;',
  '        const __b = ++INPUT_BATCH;\n        for (const ev of evs) { input.send(ev); inputNote(ev, \'http\', __b); }\n        INPUT_STATS.http += evs.length;',
  'HTTP 记账'
);

// 3) WS 输入
rep(
  '        for (const ev of evs) { try { input.send(ev); } catch (e) { } }\n        INPUT_STATS.ws += evs.length;',
  '        const __bw = ++INPUT_BATCH;\n        for (const ev of evs) { try { input.send(ev); } catch (e) { } inputNote(ev, \'ws\', __bw); }\n        INPUT_STATS.ws += evs.length;',
  'WS 记账'
);

// 4) status 暴露
rep(
  '      nativeEncoder: h264NativeWanted(),',
  '      nativeEncoder: h264NativeWanted(),\n      inRecent: INPUT_RECENT.slice(-24),',
  'status 暴露'
);

fs.writeFileSync(path, t, 'utf8');
console.log('完成，改动 ' + changed + ' 处');
