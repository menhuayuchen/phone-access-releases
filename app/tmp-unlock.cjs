// 一次性补丁：拆掉我加的 1920 宽度锁（用户要求「配置不许锁死」）
// 用法：node tmp-unlock.cjs <screen-server.mjs 路径>
const fs = require('fs');
const f = process.argv[2];
if (!f) { console.error('缺少路径'); process.exit(2); }
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
const before = s;

// ① 请求级 1920 硬上限 → 默认不限制；只有配置 screen.h264.maxWidth 且是自动档才封顶
const A_old = [
  '      // 2026-11-17（紧急兜底·先保可用）：除显式 forceW，宽度一律不超过 1920。',
  '      // 现场：页面链上还有别处在把宽度顶回 2560（H264_REQ 复原、另一条 applyCaps 路径），',
  '      // 而平板的 MediaCodec 在 2560 上解 0 帧 = 黑屏。宽度的"单一权威"下一轮统一收口，',
  '      // 这一轮先用硬上限保证永远有画面。',
  '      try {',
  '        if (Number(m.width) > 1920 && !Number(m.forceW)) {',
  "          console.log('h264: 宽度 ' + m.width + ' 超过当前上限 1920（未带 forceW）→ 压到 1920');",
  '          m.width = 1920;',
  '          if (Number(m.fps) > 120) m.fps = 120;',
  '        }',
  '      } catch { }',
].join('\n');
const A_new = [
  '      // 2026-11-17（用户要求：配置不许锁死）：**手动档一律不做宽度封顶**。',
  '      // 这里原来写死 1920（为防"页面要 2560 → 平板解 0 帧黑屏"），但那等于把用户的手动选择锁死。',
  '      // 现在：默认不限制（上限 = 采集宽 CAP_W）；运维要封顶就配 screen.h264.maxWidth，且只作用于自动档；',
  '      // 手动档（auto:false）一律按用户给的来，超出设备能力由客户端自己降档（paWsCapSet），不在这里拦。',
  '      try {',
  '        const __maxW = Number(cfgH264 && cfgH264.maxWidth) || 0;',
  '        if (m.auto === true && __maxW >= 640 && Number(m.width) > __maxW) {',
  "          console.log('h264: 自动档宽度 ' + m.width + ' 超过配置上限 ' + __maxW + ' → 压回');",
  '          m.width = __maxW;',
  '        }',
  '      } catch { }',
].join('\n');

// ② 设备档位钳制只作用于自动档
const B_old = [
  '        if (_dpcid && Number(m.width) > 0 && !Number(m.forceW)) {',
  '          const _lim = devProfCeiling(_dpcid);',
].join('\n');
const B_new = [
  '        // 只约束自动档：手动档是用户的显式选择，不能被设备记忆压回去（用户要求「不许锁死」）。',
  '        if (m.auto === true && _dpcid && Number(m.width) > 0 && !Number(m.forceW)) {',
  '          const _lim = devProfCeiling(_dpcid);',
].join('\n');

// ③ 起编码器前的硬夹：只按物理上限（采集宽 / 配置 maxWidth），不再写死 1920
const C_old = [
  '      // 2026-11-17（紧急兜底·最终防线）：**起编码器之前**再夹一次宽度。',
  '      // 现场：页面/其他路径会把 H264_W 顶到 2560，而平板的 MediaCodec 在 2560 上解 0 帧 = 黑屏；',
  '      // 前面几道闸（请求级上限、设备档位上限）都被绕过了，所以在这一处做绝对保证：',
  '      // 除非显式设了 PA_ALLOW_HIGH_RES=1，任何 >1920 的宽度都不许进编码器。',
  '      try {',
  "        const __maxW = process.env.PA_ALLOW_HIGH_RES === '1' ? 4096 : 1920;",
  '        if (H264_W > __maxW) {',
  "          console.log('h264: [guard] 宽度 ' + H264_W + ' 超过上限 ' + __maxW + ' → 起编码器前压回（防黑屏）');",
  '          H264_W = evenDown(__maxW);',
  '          H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));',
  '        }',
  '      } catch { }',
].join('\n');
const C_new = [
  '      // 2026-11-17（用户要求：配置不许锁死）：起编码器前**只按物理能力**兜底 ——',
  '      // 上限 = 采集宽 CAP_W（以及可选的 screen.h264.maxWidth），不再写死 1920。',
  '      // 用户选多大就编多大；设备解不动由客户端自己降档，不在这里替用户做决定。',
  '      try {',
  '        const __cfgMax = Number(cfgH264 && cfgH264.maxWidth) || 0;',
  '        const __hardMax = __cfgMax >= 640 ? Math.min(CAP_W, __cfgMax) : CAP_W;',
  '        if (H264_W > __hardMax) {',
  "          console.log('h264: [guard] 宽度 ' + H264_W + ' 超过物理上限 ' + __hardMax + '（采集宽）→ 压回');",
  '          H264_W = evenDown(__hardMax);',
  '          H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));',
  '        }',
  '      } catch { }',
].join('\n');

// ④ 匿名拦截只针对自动档
const D_old = '          if (!_dpcid && !Number(m.forceW)) {';
const D_new = [
  '          // 只拦「自动档」的匿名降档（防后台脚本/旧标签循环乱改）；手动档一律放行 —— 不能锁死用户的显式操作。',
  '          if (!_dpcid && m.auto === true && !Number(m.forceW)) {',
].join('\n');

const steps = [
  ['① 请求级 1920 锁', A_old, A_new],
  ['② 设备档位钳制', B_old, B_new],
  ['③ 起编码器硬夹', C_old, C_new],
  ['④ 匿名拦截范围', D_old, D_new],
];
let failed = 0;
for (const [name, o, n] of steps) {
  if (s.indexOf(o) < 0) { console.log('  !! 未命中: ' + name); failed++; continue; }
  s = s.split(o).join(n);
  console.log('  ok: ' + name);
}
if (failed) { console.log('有 ' + failed + ' 处未命中，未写文件（避免半改）'); process.exit(1); }
fs.writeFileSync(f, s, 'utf8');
console.log('已写入，长度 ' + before.length + ' -> ' + s.length);
