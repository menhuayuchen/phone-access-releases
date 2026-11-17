// 画质面板与自适应重做：
//  ① 下拉框不再在自动模式下禁用 —— 改哪一项，那一项就切手动（UU 式），立即生效；
//  ② 自动档不再被"设备探测的猜测值"压小 —— 以**配置**为基准，只有"证据"（服务端 step）才降；
//  ③ 顺带把自动档的 kbps 上限从探测猜测值改成配置值（ABR 的上限跟着上去）。
const fs = require('fs');
const f = process.argv[2];
let s = fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
let n = 0;
const must = (name, o, nn) => {
  if (s.indexOf(o) < 0) { console.log('  未命中: ' + name); return false; }
  s = s.split(o).join(nn); n++; console.log('  ok: ' + name); return true;
};

// ① 两处禁用逻辑 -> 全部启用（并在提示里说明"改哪项 = 该项转手动"）
must('①a 禁用逻辑（paintAuto）',
  "  if (kSel) kSel.disabled = !!HQMODE.autoKbps;\n  if (fpsSel) fpsSel.disabled = !!HQMODE.autoFps;",
  "  // 2026-11-18（用户反馈：全自动下改不动）——**不再禁用**下拉框：\n" +
  "  // 改哪一项，那一项就自动转成手动（UU 也是这样）。提示文案见 modeRow。\n" +
  "  if (kSel) kSel.disabled = false;\n  if (fpsSel) fpsSel.disabled = false;");

must('①b 禁用逻辑（modeRow）',
  "  if (fpsSel) fpsSel.disabled = !!HQMODE.autoFps;\n  if (kSel) kSel.disabled = !!HQMODE.autoKbps;",
  "  if (fpsSel) fpsSel.disabled = false;\n  if (kSel) kSel.disabled = false;");

// ② 自动档帧率：不再被探测值压小（探测只是猜测）；只有服务端有"证据降档"(step>0)才服从
must('②a 自动帧率',
  "    if (_dev && Number(_dev.fps) > 0 && Number(_dev.fps) < _f) _f = Math.max(30, Number(_dev.fps));\n    if (_sp && Number(_sp.fps) > 0 && Number(_sp.fps) < _f) _f = Math.max(30, Number(_sp.fps));",
  "    // 2026-11-18：**不再用设备探测的 fps 猜测值压自动档**（那会让自动档永远停在探测值上）。\n" +
  "    // 只有\"真失败过\"的证据（服务端 profile 的 step>0）才降帧率。\n" +
  "    if (_sp && Number(_sp.step) > 0 && Number(_sp.fps) > 0 && Number(_sp.fps) < _f) _f = Math.max(30, Number(_sp.fps));");

// ②b 自动档宽度
must('②b 自动宽度（hqApplyMode 主分支）',
  "    if (_dev && Number(_dev.w) > 0) {\n      var _w = Number(_dev.w);\n      if (capW && _w > capW) _w = capW;\n      if (_sp && Number(_sp.w) > 0 && Number(_sp.w) < _w) _w = Number(_sp.w);\n      HQMODE.autoStartW = Math.round(_w);\n    }",
  "    // 2026-11-18：自动档宽度 = **配置允许的上限**（capW），不再被探测猜测值压小；\n" +
  "    // 只有证据（step>0）才降到服务端记住的档位。\n" +
  "    {\n      var _w = capW > 0 ? capW : (Number(_dev && _dev.w) || 1920);\n      if (_sp && Number(_sp.step) > 0 && Number(_sp.w) > 0 && Number(_sp.w) < _w) _w = Number(_sp.w);\n      HQMODE.autoStartW = Math.round(_w);\n    }");

// ②c 自动档码率（两处：autoKbps 分支里的探测 clamp）
must('②c 自动码率',
  "      if (_dev && Number(_dev.kbps) > 0) _k = Math.max(6000, Math.min(_k, Number(_dev.kbps)));\n      if (_sp && Number(_sp.kbps) > 0) _k = Math.max(6000, Math.min(_k, Number(_sp.kbps)));",
  "      // 2026-11-18：自动档码率只受\"配置上限\"与\"证据降档(step>0)\"约束，不再被探测猜测值压到 20M。\n" +
  "      if (_sp && Number(_sp.step) > 0 && Number(_sp.kbps) > 0) _k = Math.max(6000, Math.min(_k, Number(_sp.kbps)));");

// ②d 手动宽度分支里同样的探测 clamp
must('②d 手动画质宽度记忆',
  "    if (_dev && Number(_dev.w) > 0) _wAlways = Number(_dev.w);",
  "    if (Number(_dev && _dev.w) > 0 && !(capW > 0)) _wAlways = Number(_dev.w);   // 只在没有配置上限时才用探测值");

// ③ 下拉框 change：改哪项就把那项转成手动（避免"自动模式下手动值被忽略"）
must('③ 下拉 change 语义',
  "  wSel.addEventListener('change', apply);\n  fpsSel.addEventListener('change', apply);\n  kSel.addEventListener('change', apply);",
  "  // 2026-11-18（UU 式）：在某个下拉框里选了值 = 这一项转手动，其余保持原样。\n" +
  "  const applyManual = (dim) => async () => {\n" +
  "    try {\n" +
  "      if (dim === 'fps') HQMODE.autoFps = false;\n" +
  "      if (dim === 'kbps') HQMODE.autoKbps = false;\n" +
  "      HQMODE.pin = true;\n" +
  "      try { localStorage.setItem('hqPin', '1'); localStorage.setItem('hqAutoFps', HQMODE.autoFps ? '1' : '0'); localStorage.setItem('hqAutoKbps', HQMODE.autoKbps ? '1' : '0'); } catch (e) { }\n" +
  "    } catch (e) { }\n" +
  "    paintAuto();\n" +
  "    await apply();\n" +
  "  };\n" +
  "  wSel.addEventListener('change', applyManual('w'));\n" +
  "  fpsSel.addEventListener('change', applyManual('fps'));\n" +
  "  kSel.addEventListener('change', applyManual('kbps'));");

if (n < 5) { console.log('只命中 ' + n + ' 处，未写入（避免半改）'); process.exit(1); }
fs.writeFileSync(f, s, 'utf8');
console.log('已写入 ' + n + ' 处');
