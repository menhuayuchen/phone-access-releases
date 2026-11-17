// 一次性补丁：/health 末尾带上页面版本（pv=），页面据此自动更新。
// 注意：所有换行必须用 \n（JS 转义），不要写 PowerShell 的 `n。
const fs = require('node:fs');
let n = 0;

function patch(file, a, b, tag) {
  let t = fs.readFileSync(file, 'utf8');
  if (t.indexOf(a) < 0) { console.log('未命中: ' + tag); return; }
  t = t.replace(a, b);
  fs.writeFileSync(file, t, 'utf8');
  n++; console.log('已改: ' + tag);
}

// 服务端
patch('app/screen-server.mjs',
  "        + ' rtc=' + JSON.stringify(rtc.stats()) + ' input=' + JSON.stringify(inForOut));",
  "        + ' rtc=' + JSON.stringify(rtc.stats()) + ' input=' + JSON.stringify(inForOut)\n        + ' pv=' + PAGE_VER);",
  'health 带 pv');

// 页面：自动更新（可见 + 空闲 8 秒才刷）
const pageBlock = [
  "    const t = await r.text();",
  "    // 2026-11-17：服务端 /health 带 pv=<页面版本>。装到主屏幕/长期开着的页面不会自己更新，",
  "    // 这里发现版本不一致就自动刷新一次（页面可见且最近 8 秒没输入才刷，避免打断操作）。",
  "    try {",
  "      var _pvm = /(?:^| )pv=([0-9][0-9.\\-]+)/.exec(t);",
  "      if (_pvm && _pvm[1] && _pvm[1] !== PA_PAGE_VER && document.visibilityState === 'visible') {",
  "        if (Date.now() - lastInputAt > 8000 && !window.__paReloading) {",
  "          window.__paReloading = 1;",
  "          setTimeout(function () { location.reload(); }, 600);",
  "        }",
  "      }",
  "    } catch (e) { }"
].join('\n');
patch('app/page.mjs', "    const t = await r.text();", pageBlock, '页面版本自更新');

console.log('改动 ' + n + ' 处');
