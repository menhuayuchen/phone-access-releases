// 补丁：像素率上限把 fps 压下来时，明确告诉页面（现在只写日志，用户看到下拉框自己跳回去，不知道为什么）。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
const eol = fs.readFileSync(p, 'utf8').indexOf('\r\n') >= 0 ? '\r\n' : '\n';
const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/);
let n = 0;

function findLine(sub, from) {
  for (let i = from || 0; i < lines.length; i++) if (lines[i].indexOf(sub) >= 0) return i;
  return -1;
}

// 1) 声明一个"本次请求被像素率压过"的标记变量（放在 POST 处理函数附近比较难定位，改放模块级）
{
  const i = findLine('const DEVPROF_PLAN');
  if (i >= 0) {
    lines.splice(i, 0,
      '// 2026-11-17：像素率上限压过 fps 时，把"请求值→实际值"记下来，回包给页面提示用。',
      'let H264_FPS_CLAMP = null;');
    n++; console.log('已加: H264_FPS_CLAMP 声明');
  } else console.log('未命中: DEVPROF_PLAN');
}

// 2) 在像素率 guard 里记录
{
  const i = findLine('try { console.log(\'[guard] 像素率超限 ');
  if (i >= 0) {
    lines.splice(i + 1, 0,
      '            try { H264_FPS_CLAMP = { from: H264_FPS, to: maxFps, px: px, budget: PIXEL_BUDGET, w: H264_W, h: H264_H, why: \'像素率上限\' }; } catch (e) { }');
    n++; console.log('已改: guard 记录');
  } else console.log('未命中: guard 日志行');
}

// 3) 回包里带上
{
  const i = findLine('hot: __nativeHot, width: H264_W');
  if (i >= 0) {
    lines[i] = lines[i].replace('hot: __nativeHot,', 'hot: __nativeHot, fpsCapped: H264_FPS_CLAMP ? true : false, fpsCapFrom: H264_FPS_CLAMP ? H264_FPS_CLAMP.from : 0, fpsCapTo: H264_FPS_CLAMP ? H264_FPS_CLAMP.to : 0,');
    n++; console.log('已改: 回包带 fpsCapped');
  } else console.log('未命中: 回包行');
}

// 4) /h264-status 里也带上（页面刷新后仍能看到）
{
  const i = findLine("nativeEncoder: h264NativeWanted(),\r\n      // 2026-11-17（输入阶段 0）") >= 0 ? -1 : findLine('inRecent: INPUT_RECENT.slice(-24),');
  if (i >= 0) {
    lines.splice(i + 1, 0, '      fpsClamp: H264_FPS_CLAMP,');
    n++; console.log('已改: status 带 fpsClamp');
  } else console.log('未命中: status inRecent 行');
}

fs.writeFileSync(p, lines.join(eol), 'utf8');
console.log('改动 ' + n + ' 处');
