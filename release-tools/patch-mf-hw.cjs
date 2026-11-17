// 补丁：软编（h264_mf）优化 —— 探测 Media Foundation 硬件编码（AMD/Intel 的 VCN/QuickSync），
// 可用就把设备能力上限从 1600@30/12M 提到 1920@60/20M，并在编码参数里加 -hw_encoding 1。
const fs = require('node:fs');
const p = 'app/screen-server.mjs';
let t = fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
function rep(a, b, tag) {
  const i = t.indexOf(a);
  if (i < 0) { console.log('未命中: ' + tag); return; }
  if (t.indexOf(a, i + 1) !== -1) { console.log('多处匹配（跳过）: ' + tag); return; }
  t = t.replace(a, b); n++; console.log('已改: ' + tag);
}

// 1) 探测：h264_mf 能不能走硬件（AMD/Intel）
rep(`// 零拷贝（ddagrab d3d11 直喂 nvenc）能力探测：1 帧就够，失败就禁用。`,
`// 2026-11-17（软编优化）：AMD/Intel 机器没有 NVENC，只能走 h264_mf。h264_mf 默认是
// **Media Foundation 的编码 MFT** —— 在 AMD/Intel 上它通常是**硬件编码器**（VCN/QuickSync），
// 但 ffmpeg 不主动要硬件，可能落到软件 MFT 上（CPU 编码、很吃力）。
// 这里探一次 '-hw_encoding 1'：成功 = 能吃到硬件编码 → 设备能力可以放宽到 1920@60/20M。
let H264_MF_HW = false;
if (H264_ENABLED && H264_ENCODER === 'mf') {
  try {
    execFileSync(FFMPEG_EXE, ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'color=black:s=1280x720:r=30', '-t', '0.3',
      '-pix_fmt', 'nv12', '-c:v', 'h264_mf', '-hw_encoding', '1', '-f', 'null', '-'],
      { timeout: 15000, stdio: 'ignore', windowsHide: true });
    H264_MF_HW = true;
    console.log('h264: h264_mf 硬件编码可用（AMD/Intel 的 MF 硬件 MFT）→ 设备上限放宽到 1920@60/20M');
  } catch (e) {
    H264_MF_HW = false;
    console.log('h264: h264_mf 只有软件编码（CPU）→ 保持保守上限 1600@30/12M');
  }
}

// 零拷贝（ddagrab d3d11 直喂 nvenc）能力探测：1 帧就够，失败就禁用。`, 'mf 硬件探测');

// 2) 设备上限：MF 硬件 → 1920@60/20M
rep(`  1: { maxFps: 30, maxKbps: 12000, maxWidth: 1600 },   // 软件编码：3600 万像素/秒、12Mbps、1600 宽`,
`  // 2026-11-17：能吃到 MF 硬件编码的机器（AMD/Intel）不再是"软件编码"，上限放宽一档。
  1: H264_MF_HW
    ? { maxFps: 60, maxKbps: 20000, maxWidth: 1920 }      // MF 硬件编码（AMD VCN / Intel QuickSync）
    : { maxFps: 30, maxKbps: 12000, maxWidth: 1600 },   // 纯软件编码：3600 万像素/秒、12Mbps、1600 宽`, '设备上限按 MF 硬件放宽');

// 3) 审查文案：说清楚到底为什么限
rep(`      notes.push('没有可用的显卡硬件编码，改用软件编码：帧率/码率/分辨率已自动限制');`,
`      notes.push(H264_MF_HW
        ? '本机没有 NVIDIA 硬件编码，已改用 Media Foundation 硬件编码（AMD/Intel）：上限 1920 宽 / 60 fps / 20 Mbps'
        : '没有可用的硬件编码，改用 CPU 软件编码：帧率/码率/分辨率已自动限制');`, '审查文案');

// 4) 主路 MF 参数：能硬件就强制硬件
rep(`    : ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-rate_control', 'ld_vbr', '-quality', H264_QF ? '90' : '70', '-b:v', String(H264_KBPS) + 'K', '-g', g.gop, '-bf', '0']),`,
`    : ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-rate_control', 'ld_vbr', '-quality', H264_QF ? '90' : '70',
      ...(H264_MF_HW ? ['-hw_encoding', '1'] : []),
      '-b:v', String(H264_KBPS) + 'K', '-g', g.gop, '-bf', '0']),`, '主路 MF 强制硬件');

// 5) 第二路 MF 参数
rep(`  return ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-rate_control', 'ld_vbr',
    '-quality', '70', '-b:v', String(kbps) + 'K', '-g', gop, '-bf', '0'];`,
`  return ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-rate_control', 'ld_vbr',
    ...(H264_MF_HW ? ['-hw_encoding', '1'] : []),
    '-quality', '70', '-b:v', String(kbps) + 'K', '-g', gop, '-bf', '0'];`, '第二路 MF 强制硬件');

fs.writeFileSync(p, t.replace(/\n/g, '\r\n'), 'utf8');
console.log('改动 ' + n + ' 处');
