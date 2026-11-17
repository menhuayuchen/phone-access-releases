// 补丁：① 每次画质请求前清掉 fpsClamp 记录；② 页面显示"像素率上限"提示。
const fs = require('node:fs');
let n = 0;

// ---------- 服务端 ----------
{
  const p = 'app/screen-server.mjs';
  const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].indexOf('const __before = {') >= 0) {
      lines.splice(i, 0, '      // 2026-11-17：每次请求先清掉"像素率压过 fps"的记录，避免上一次的提示串到这次', '      H264_FPS_CLAMP = null;');
      n++; console.log('已改: 请求前清 fpsClamp');
      break;
    }
  }
  fs.writeFileSync(p, lines.join(eol), 'utf8');
}

// ---------- 页面 ----------
{
  const p = 'app/page.mjs';
  const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
  const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].indexOf("else if (rj && rj.capped === true) _hqSay(") >= 0) {
      lines.splice(i + 1, 0,
        "  // 2026-11-17：像素率上限把帧率压下来时，说清楚原因（否则用户看到下拉框自己跳回 120 会以为坏了）",
        "  else if (rj && rj.fpsCapped === true && rj.fpsCapTo > 0) _hqSay('这个分辨率下最高 ' + rj.fpsCapTo + 'fps（像素率上限：' + (rj.width || '') + ' 宽），已自动调整', '#ffb454');");
      n++; console.log('已改: 页面 fps 上限提示');
      break;
    }
  }
  fs.writeFileSync(p, lines.join(eol), 'utf8');
}

console.log('改动 ' + n + ' 处');
