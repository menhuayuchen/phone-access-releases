// 打包缺口修复：把 nativeEncoder 显式写进 product.config.json（默认开）。
// 背景：仓库里的配置一直没有这个键 —— 生产机是当初手工在 %LOCALAPPDATA% 改的，
// 于是**打出来的安装包原生编码器默认关闭**，客户机全部退回 ffmpeg 路径（CPU 5.96 核、切档要重启）。
const fs = require('node:fs');
const p = 'app/product.config.json';
const raw = fs.readFileSync(p, 'utf8');
const j = JSON.parse(raw);
if (j.screen.h264.nativeEncoder === true) { console.log('已经是 true，跳过'); process.exit(0); }

const doc = '自研原生编码器（2026-11-17）：true 且机器有 NVENC + bin\\nvenc.exe 时，'
  + '清晰模式走零拷贝 DXGI+NVENC（CPU ≈0.06 核、换档不重启、同进程两路编码）；'
  + '没有 NVENC/缺 exe 会自动回退 ffmpeg（AMD/Intel 走 Media Foundation 硬件编码）。';

// 用字符串插入（保持原文件格式与键顺序），插在 "codec" 之前
const anchor = '"codec": "hevc"';
const idx = raw.indexOf(anchor);
if (idx < 0) { console.error('找不到 codec 锚点'); process.exit(2); }
const indent = raw.lastIndexOf('\n', idx) + 1;
const linePrefix = raw.slice(indent, idx);
const inserted = linePrefix + '"_nativeEncoder说明": ' + JSON.stringify(doc) + ',\r\n'
  + linePrefix + '"nativeEncoder": true,\r\n'
  + linePrefix;
let out = raw.slice(0, indent) + inserted + raw.slice(idx);

// 校验仍是合法 JSON 且键值正确
const chk = JSON.parse(out);
if (chk.screen.h264.nativeEncoder !== true) { console.error('写入后校验失败'); process.exit(3); }
fs.writeFileSync(p, out, 'utf8');
console.log('已写入 nativeEncoder=true（JSON 校验通过，其他键未动）');
