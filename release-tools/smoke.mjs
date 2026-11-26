#!/usr/bin/env node
/**
 * 轻屏一键体检（smoke test）
 *
 * 为什么要有这个：这个项目的 bug 经常"修好又复现"，而每次确认都靠肉眼 + 真机 + 反复试。
 * 本脚本把"系统是否健康"变成一组可重复运行的断言，5 秒内告诉你：绿 / 红 / 坏在哪一层。
 *
 * 用法（在生产目录用自带 node 跑）：
 *   node release-tools\smoke.mjs
 *   node release-tools\smoke.mjs --no-ws        # 跳过端到端 WS 首帧（不影响正在看的人）
 *   node release-tools\smoke.mjs --base http://127.0.0.1:8660 --dir <安装目录> --repo <仓库>
 *
 * 退出码：0=全绿 1=有失败
 *
 * 断言分八层：基础 / 页面 / 采集 / 编码 / 输入 / 音频 / 组件 / 端到端
 * 每层独立，一层红不代表别的坏 —— 这本身就是"坏在哪一层"的答案。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes('--' + n);

const DIR = opt('dir', join(process.env.LOCALAPPDATA || '', 'PhoneAccess'));
const REPO = opt('repo', 'D:\\download\\办共\\phone-access-product');
const BASE = opt('base', 'http://127.0.0.1:8660');
const SKIP_WS = has('no-ws');

const rows = [];
let pass = 0, fail = 0, skip = 0;
const ok = (n, d = '') => { pass++; rows.push(['PASS', n, d]); };
const bad = (n, d = '') => { fail++; rows.push(['FAIL', n, d]); };
const skp = (n, d = '') => { skip++; rows.push(['SKIP', n, d]); };

const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';

// 绝大多数路由都要密钥（/health 本机免密钥，带了也无害）—— 统一附加，避免"缺了钥匙"被当成数据
async function http(path) {
  const sep = path.includes('?') ? '&' : '?';
  const r = await fetch(BASE + path + sep + 'k=' + encodeURIComponent(key()), { signal: AbortSignal.timeout(6000) });
  return { status: r.status, text: await r.text() };
}

function key() {
  const f = join(DIR, 'screen.key');
  if (!existsSync(f)) return '';
  return readFileSync(f, 'utf8').trim();
}

// /health 的一行文本解析（与 superivse/selfcheck 同样的字段，但这里只取需要的）
function parseHealth(t) {
  const g = (re) => { const m = re.exec(t); return m ? m[1] : null; };
  return {
    ok: /^ok /.test(t),
    viewers: Number(g(/\bviewers=(\d+)/) ?? -1),
    inFps: Number(g(/\bin=([\d.]+)/) ?? -1),
    outFps: Number(g(/\bout=([\d.]+)/) ?? -1),
    age: Number(g(/\bage=([\d.]+)/) ?? -1),
    cap: Number(g(/\bcap=(\d+)/) ?? -1),
    mode: g(/\bmode=(\w+)/),
    source: g(/\bsource=(\w+)/),
    pv: g(/\bpv=([\d.\-]+)/),
    dropped: g(/\bdropped=(\d+)/),
    raw: t,
  };
}

function countProcs(name) {
  // 用 tasklist 数进程（不依赖 WMI 权限）
  try {
    const out = execFileSync('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH'], { encoding: 'utf8' });
    return (out.match(new RegExp(name.replace('.', '\\.'), 'gi')) || []).length;
  } catch { return -1; }
}
import { execFileSync } from 'node:child_process';

// ───────────────────────────── 主流程 ─────────────────────────────
console.log('');
console.log('轻屏一键体检  ' + new Date().toLocaleString('zh-CN'));
console.log('  安装目录 ' + DIR);
console.log('  服务地址 ' + BASE);
console.log('────────────────────────────────────────────────────────────');

// ① 基础：服务存活
let H = null;
let HEALTH_RAW = '';
try {
  const r = await http('/health');
  HEALTH_RAW = String(r.text || '');
  if (r.status === 200) {
    H = parseHealth(r.text);
    ok('服务存活', `HTTP 200, ok=${H.ok}`);
  } else if (r.status === 503) {
    H = parseHealth(r.text);
    bad('服务存活', `HTTP 503（起来了但没有帧：no frame yet）`);
  } else {
    bad('服务存活', `HTTP ${r.status}`);
  }
} catch (e) {
  bad('服务存活', `连不上 ${BASE}（${e.message}）`);
}

if (!H) {
  // 服务都没有，后面全跳过 —— 但要说清楚，不能假装通过
for (const n of ['页面版本一致', '页面模板完整', '抓屏在出帧', '采集走管道', '健康字段契约', '编码器状态', '注入器连接', '音频在走', '音频管道连接', '关键组件齐全', '端到端 WS 首帧']) {
    skp(n, '服务不可达，无法检查');
  }
} else {
  // ② 页面版本一致（这是"改了没生效 / 又复现"的头号元凶）
  try {
    const r = await http('/page-ver');
    // /page-ver 返回 JSON: {"ok":true,"ver":"2026-11-18.80"}
    let served = (r.text || '').trim();
    try {
      const j = JSON.parse(served);
      if (j && typeof j.ver === 'string') served = j.ver;
    } catch { /* 不是 JSON 就按纯文本处理（老版本行为） */ }
    let repoVer = null;
    try {
      const src = readFileSync(join(REPO, 'app', 'page.mjs'), 'utf8');
      const m = /export const PAGE_VER = '([^']+)'/.exec(src);
      repoVer = m ? m[1] : null;
    } catch { /* 仓库不在本机就只比对服务端自己 */ }
    if (!served) bad('页面版本一致', '服务端没有返回版本号');
    else if (repoVer && served !== repoVer) bad('页面版本一致', `服务端 ${served} ≠ 仓库 ${repoVer}（部署没同步？）`);
    else if (H.pv && H.pv !== served) bad('页面版本一致', `/health 报 ${H.pv} ≠ /page-ver 报 ${served}（同一进程内不一致，异常）`);
    else ok('页面版本一致', `${served}${repoVer ? '（与仓库一致）' : ''}`);
  } catch (e) { bad('页面版本一致', e.message); }

  // ③ 页面模板完整 + 内嵌脚本语法（复用项目自带校验器逻辑）
  try {
    const src = readFileSync(join(REPO, 'app', 'page.mjs'), 'utf8');
    const m = src.match(/const PAGE_HTML = String\.raw`([\s\S]*?)`;\s*\n/);
    if (!m) bad('页面模板完整', '找不到 PAGE_HTML 模板');
    else if (!/<\/html>\s*$/.test(m[1])) bad('页面模板完整', '模板被提前截断（末尾不是 </html>）—— 里面混进反引号了？');
    else {
      const vm = await import('node:vm');
      const scripts = [...m[1].matchAll(/<script>([\s\S]*?)<\/script>/g)].map((x) => x[1]);
      let errs = 0;
      for (const c of scripts) { try { new vm.Script(c, { filename: 'inline.js' }); } catch { errs++; } }
      if (errs) bad('页面模板完整', `${errs}/${scripts.length} 个脚本语法错`);
      else ok('页面模板完整', `${scripts.length} 个脚本语法全通过`);
    }
  } catch (e) { skp('页面模板完整', '仓库不可读：' + e.message); }

  // ④ 抓屏在出帧（注意：viewers=0 时抓屏会主动挂起，age 变大是正常的）
  // 2026-11-21 修误报（真机踩到，有 WS 观众但 JPEG 观众为 0 → 两项假红）：
  // capture.exe 是按 **JPEG 观众数**（安装目录的 viewers.count）决定抓不抓的；
  // health 的 viewers 把 WS/HEVC 观众也算进去了 → 有 HEVC 观众、JPEG 观众 0 时 capture 按设计挂起，
  // 此时 age 变大、source=file 都是**正常**的。必须看 viewers.count 才准。
  let _jpegViewers = null;
  try { _jpegViewers = Number(String(readFileSync(join(DIR, 'viewers.count'), 'utf8')).trim()); } catch { }
  const _capParked = (H.viewers === 0) || _jpegViewers === 0;
  const _parkWhy = H.viewers === 0 ? 'viewers=0（没人看）' : ('JPEG 观众=0（capture 按设计挂起）');
  if (_capParked) {
    skp('抓屏在出帧', `${_parkWhy}，age=${H.age}s 属正常`);
  } else if (H.age >= 0 && H.age < 6) {
    ok('抓屏在出帧', `viewers=${H.viewers} age=${H.age}s in=${H.inFps}fps cap=${H.cap}ms`);
  } else {
    bad('抓屏在出帧', `有 ${H.viewers} 个观众但帧龄 ${H.age}s（>6s 说明卡住了）`);
  }

  // ⑤ 采集走管道（退回文件模式会拖慢且让守护的帧龄判断失灵）
  if (_capParked && H.source !== 'pipe') skp('采集走管道', `${_parkWhy}，写文件是设计行为`);
  else if (H.source === 'pipe') ok('采集走管道', 'source=pipe');
  else bad('采集走管道', `source=${H.source}（掉回文件模式，抓屏/守护都会变慢或误判）`);

  // ⑤b 健康字段契约：守护/自愈是靠**正则抓这些 token** 工作的，改名 = 自愈静默失效
  // （AGENTS §7：/health 字段有 12 处消费方）。2026-11-27 审计发现 audioAge 一直没人校验：
  // supervisor 的"音频管道僵死"判据同时要 viewers= / "audioChunks" / "audioAge"，缺任一个就**静默跳过**。
  // 这里只做"字段还在不在"的零副作用检查。
  try {
    const need = [
      ['viewers=', 'supervise 的观众数'],
      ['age=', 'check-health / 页面 的帧龄'],
      ['source=', '采集来源（pipe/file）'],
      ['"audioChunks"', 'supervisor 音频僵死判据①'],
      ['"audioAge"', 'supervisor 音频僵死判据②'],
      ['input={', '注入器存活判据（supervise 读 input={"connected":…}）'],
    ];
    const miss = need.filter(([t]) => HEALTH_RAW.indexOf(t) < 0).map(([t, why]) => `${t}（${why}）`);
    if (!HEALTH_RAW) skp('健康字段契约', '/health 没取到文本');
    else if (miss.length) bad('健康字段契约', '缺字段导致自愈静默失效：' + miss.join(' / '));
    else ok('健康字段契约', `${need.length} 个关键字段都在（守护/自愈的判据不会静默失效）`);
  } catch (e) { skp('健康字段契约', '检查异常：' + e.message); }

  // ⑥ 编码器状态
  try {
    const r = await http('/h264-status');
    const j = JSON.parse(r.text);
    const bits = [];
    if (j.enabled === false) bad('编码器状态', 'h264 总开关是关的');
    else {
      bits.push(`codec=${j.codec ?? '?'}`, `native=${j.nativeEncoder === true}`, `${j.width ?? '?'}x?@${j.fps ?? '?'}`, `${j.kbps ?? '?'}kbps`);
      if (!j.codec) bad('编码器状态', '拿不到 codec 字段');
      else ok('编码器状态', bits.join(' '));
    }
  } catch (e) { bad('编码器状态', '/h264-status 不可用：' + e.message); }

  // ⑦ 注入器连接（"能看不能点"的判据）
  const inputConnected = /"connected"\s*:\s*true/.test(H.raw);
  if (inputConnected) ok('注入器连接', 'input.connected=true');
  else bad('注入器连接', 'input.connected 不是 true（点了没反应多半是这里）');

  // ⑧ 音频在走（采两次，看 audioChunks 有没有涨）
  const chunks1 = Number((/"audioChunks"\s*:\s*(\d+)/.exec(H.raw) || [])[1] ?? -1);
  if (chunks1 < 0) skp('音频在走', '/health 里没有 audioChunks');
  else {
    await new Promise((r) => setTimeout(r, 2500));
    try {
      const H2 = parseHealth((await http('/health')).text);
      const chunks2 = Number((/"audioChunks"\s*:\s*(\d+)/.exec(H2.raw) || [])[1] ?? -1);
      if (chunks1 > 0 && chunks2 > chunks1) ok('音频在走', `audioChunks ${chunks1} → ${chunks2}`);
      else if (chunks1 === 0 && chunks2 === 0) skp('音频在走', '没有音频客户端连接（正常：没人开声音）');
      else bad('音频在走', `audioChunks ${chunks1} → ${chunks2}（没增长，采音停了）`);
    } catch (e) { bad('音频在走', e.message); }

  // ⑧b 2026-11-21【补】：音频**管道**是否真的连上。
  // 事故复盘：两端管道名不一致（服务端 dsh-audio / 启动脚本 pa-audio）时，服务端永远 ENOENT，
  // audioChunks 恒为 0 → 上面那条"音频在走"只会报 SKIP（"没有音频客户端连接"），**完全掩盖故障**，
  // 结果发布版装到用户机上"手机一点声音都没有"，画面/输入却全部正常。
  // 这里直接看日志里最后一次 audio 事件是「连上」还是「断开」。
  try {
    const lg = join(DIR, 'screen-server.log');
    if (!existsSync(lg)) skp('音频管道连接', '没有 screen-server.log');
    else {
      const tail = readFileSync(lg, 'utf8').slice(-80000);
      const iConn = tail.lastIndexOf('[audio] connected');
      const iDisc = tail.lastIndexOf('[audio] disconnected');
      if (iConn > iDisc) ok('音频管道连接', '最近一次事件是 connected');
      else if (iDisc > iConn) bad('音频管道连接', '最近一次是 disconnected（两端管道名不一致？日志找 ENOENT）');
      else skp('音频管道连接', '日志里还没有 audio 事件');
    }
  } catch (e) { skp('音频管道连接', e.message); }
  }

  // ⑨ 关键组件齐全
  const comps = ['capture.exe', 'input.exe', 'audio.exe', 'sources.exe', join('bin', 'nvenc.exe'), join('bin', 'ffmpeg.exe')];
  const missing = comps.filter((c) => !existsSync(join(DIR, c)));
  if (missing.length === 0) ok('关键组件齐全', `${comps.length} 个都在`);
  else bad('关键组件齐全', '缺：' + missing.join('、'));

  // ⑩ 端到端：WS 拿 init + 至少一帧（最能证明"高清链路活着"）
  if (SKIP_WS) skp('端到端 WS 首帧', '--no-ws 跳过');
  else {
    try {
      const require = createRequire(join(DIR, 'package.json'));
      const WebSocket = require('ws');
      const res = await new Promise((resolve) => {
        let init = 0, frames = 0, firstFrameMs = 0;
        const started = Date.now();
        let ws;
        const done = (why) => { try { ws && ws.close(); } catch {} resolve({ init, frames, firstFrameMs, why }); };
        const timer = setTimeout(() => done('timeout'), 15000);
        try {
          ws = new WebSocket(BASE.replace('http', 'ws') + '/ws-h264?k=' + encodeURIComponent(key()) + '&s=smoke-' + Date.now() + '&client=smoke');
        } catch (e) { clearTimeout(timer); return resolve({ init: 0, frames: 0, firstFrameMs: 0, why: 'construct: ' + e.message }); }
        ws.on('message', (data, isBinary) => {
          if (!isBinary) { init++; return; }
          frames++;
          if (!firstFrameMs) firstFrameMs = Date.now() - started;
          if (frames >= 2) { clearTimeout(timer); done('ok'); }
        });
        ws.on('error', (e) => { clearTimeout(timer); done('ws error: ' + e.message); });
        ws.on('close', (c) => { clearTimeout(timer); done('closed ' + c); });
      });
      if (res.init > 0 && res.frames > 0) ok('端到端 WS 首帧', `init=${res.init} 帧=${res.frames} 首帧 ${res.firstFrameMs}ms`);
      else if (res.init > 0) bad('端到端 WS 首帧', `拿到 init 但没有帧（${res.why}）—— 编码器没出帧或 WS 没推`);
      else bad('端到端 WS 首帧', `连 init 都没拿到（${res.why}）`);
    } catch (e) { skp('端到端 WS 首帧', 'ws 模块不可用：' + e.message); }
  }

  // ⑪ 关键帧间隔（GOP）—— 2026-11-18 加的断言：GOP 被从 2s 改成 8s 时，
  // "编译成功"完全看不出问题，但会同时触发"最小化变慢 + 花屏恢复慢"。所以让机器查。
  if (SKIP_WS) skp('关键帧间隔(GOP)', '--no-ws 跳过');
  else if (!has('gop')) skp('关键帧间隔(GOP)', '未加 --gop（改过编码参数时务必加）');
  else {
    try {
      const { execFileSync } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const here = fileURLToPath(new URL('.', import.meta.url));
      execFileSync(process.execPath, [here + 'check-gop.cjs', '14'], { encoding: 'utf8', stdio: 'pipe' });
      ok('关键帧间隔(GOP)', '≈2s（实测，符合预期）');
    } catch (e) {
      const tail = String((e.stdout || '') + (e.stderr || '')).split('\n').filter(Boolean).slice(-2).join(' | ');
      bad('关键帧间隔(GOP)', tail || 'GOP 检查失败');
    }
  }

  // ⑫ 自适应双向（ABR 降下去能不能升回来）—— 2026-11-18 加：用户要"能上下自适应"。
  // 这条**必须查**：只降不升会"越用越糊"，而"升得太勤"会变成画质忽高忽低（振荡）。
  // 耗时约 85 秒，所以默认不跑，要显式 --abr。
  // 实现用 execFileSync（和 GOP 那项同模式）—— 曾经试过 ESM `import()` 中文路径下的 CJS，
  // 结果 fetch 直接不可达（模块上下文问题），不值得踩。
  if (SKIP_WS) skp('自适应双向(ABR)', '--no-ws 跳过');
  else if (!has('abr')) skp('自适应双向(ABR)', '未加 --abr（改过 ABR / 码率逻辑时务必加，约 85 秒）');
  else {
    try {
      const { execFileSync } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const here = fileURLToPath(new URL('.', import.meta.url));
      const out = execFileSync(process.execPath,
        // hold 25 秒：先让 ABR 从底部（floor）爬回来一次，否则"降无可降"会被误判成没反应。
        // pause 8 秒：缓冲要涨过 64KB 才计 gap，8 秒常顶不爆。
        // after 50 秒（2026-11-20 改，原 20 秒）：**恢复升档实测落在 t=54~66s**，
        //   20 秒窗口几乎必然错过 → 实测 2/3 次假报"全程没升过"。放宽到 50 秒后稳定通过。
        [here + 'abr-probe.cjs', '--hold', '25', '--pause', '8', '--after', '50'],
        { encoding: 'utf8', stdio: 'pipe' });
      const m = /\[OK\][^\n]*/.exec(out);
      ok('自适应双向(ABR)', m ? m[0].replace(/^\s*\[OK\]\s*/, '') : '双向自适应正常');
    } catch (e) {
      const txt = String((e.stdout || '') + (e.stderr || ''));
      // 探针在"环境不干净"（ABR 贴底、别的设备在制造持续卡顿）时返回 exit 2 + [SKIP]，
      // 这时不该算体检失败 —— 否则一台网络差的设备连着就会让别人发版前体检变红。
      const mSkip = /\[SKIP\][^\n]*/.exec(txt);
      const mFail = /\[FAIL\][^\n]*/.exec(txt);
      if (mSkip) skp('自适应双向(ABR)', mSkip[0].replace(/^\s*\[SKIP\]\s*/, ''));
      else bad('自适应双向(ABR)', mFail ? mFail[0].replace(/^\s*\[FAIL\]\s*/, '') : (txt || 'ABR 探针失败').slice(-160));
    }
  }

  // ⑬ 静止 CPU（路线图 A1 收尾）—— 2026-11-18 加。
  // AGENTS §2 记录了"capture 0.01 + server 0.03 核，优于 UU 的 0.10"，但**没有机制防它回归**；
  // 2026-11 就出过"静止 4.53 核（是 UU 的 45 倍）"的事故。耗时约 11 秒，默认不跑，要 --cpu。
  if (!has('cpu')) skp('静止 CPU', '未加 --cpu（改过采集/编码/渲染逻辑时加，约 11 秒）');
  else {
    try {
      const { execFileSync } = await import('node:child_process');
      const { fileURLToPath } = await import('node:url');
      const here = fileURLToPath(new URL('.', import.meta.url));
      const out = execFileSync(process.execPath, [here + 'cpu-probe.cjs', '--json'], { encoding: 'utf8', stdio: 'pipe' });
      const r = JSON.parse(String(out).trim().split('\n').pop());
      // 2026-11-21：mf 后端（核显硬编）比 NVENC 多一次 NV12 回读，CPU 上限单独定（cpu-probe 里 MF_LIMIT）
      const cpuBits = r.mf
        ? (r.total + ' 核（mf 编码 ' + r.mf.cores + '/' + r.mf.limit + ' 核；其它 ' + r.otherTotal + '/' + r.limit + ' 核）')
        : (r.total + ' 核（阈值 ' + r.limit + '；记录值 capture 0.01 + server 0.03，UU 0.10）');
      ok('静止 CPU', cpuBits);
    } catch (e) {
      let detail = 'CPU 探针失败';
      try {
        const txt = String((e.stdout || '')),
          r = JSON.parse(txt.trim().split('\n').pop());
        detail = r.reason || ('合计 ' + r.total + ' 核，超过阈值 ' + r.limit);
      } catch { }
      bad('静止 CPU', detail);
    }
  }
}

// ───────────────────────────── 汇总 ─────────────────────────────
console.log('');
const w = Math.max(...rows.map((r) => [...r[1]].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0)), 10);
for (const [st, name, detail] of rows) {
  const pad = ' '.repeat(Math.max(1, w - [...name].reduce((a, c) => a + (c.charCodeAt(0) > 255 ? 2 : 1), 0) + 2));
  console.log(`  [${st}] ${name}${pad}${detail}`);
}
console.log('────────────────────────────────────────────────────────────');
const total = pass + fail + skip;
console.log(`  结果: ${pass}/${total} 通过` + (fail ? `  ❌ ${fail} 项失败` : '  ✅ 全绿') + (skip ? `  (${skip} 项跳过)` : '') + `   用时 ${elapsed()}`);
console.log('');
process.exit(fail ? 1 : 0);
