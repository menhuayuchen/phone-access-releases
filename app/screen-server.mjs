import { PAGE, PAGE_VER } from './page.mjs';
import { decide as policyDecide, nextTier, relayStartTier, RELAY_AUTO_LADDER, MANUAL_LINK_HINT, frameBudgetBytes, pickLinkPeer } from './policy.mjs';
import os from 'node:os';
import { initWebApps, startStatusLoop, listWebApps, addWebApp, removeWebApp, setWebAppEnabled, findWebApp, probeWebApp, proxyHttp, proxyUpgrade, appIdFromUrl, scanLocalWebApps, upsertWebApp } from './webapps.mjs';
// Screen viewer for the phone/tablet: serves the JPEG frames written by capture.exe as a
// multipart MJPEG stream, bound ONLY to private interfaces (Tailscale / LAN), never 0.0.0.0.
//
// usage: node screen-server.mjs <hosts csv> <port> <frameFile> <keyFile> [viewersFile] [geometry]
//   node screen-server.mjs 100.x.y.z,192.168.1.10 8660 screen-latest.jpg screen.key viewers.count 2560x1600
//
// viewersFile: number of live /stream connections. capture.exe parks itself at 0, so an
// unwatched viewer costs no CPU/battery.
//
// geometry（第 6 个参数，可选，格式 "宽x高"）：实际抓屏尺寸。改动（P0-3）：以前宽度在本文件里写死
// 2560（encodeStream / publishViewers / /stream / /frame.jpg 四处），流畅模式宽度又写死在 decode.mjs、
// rtc.mjs 的 1280。换到非 2560 宽的机器后这几处判断集体偏掉，表现为清晰度错/莫名降档/RTC 比例怪且不报错。
// 现在由启动脚本按主显示器物理分辨率算好传进来；没传就读 product.config.json；都没有才用 2560×1600 兜底。

// 网络抖动（客户端强退/断网）会触发 Socket 'error'（ECONNRESET/EPIPE）。
// 以前没有护栏会直接抛到进程级 → 整个画面服务退出（表现为手机长时间黑屏、随后掉省流量）。
process.on('uncaughtException', (e) => {
  const code = e && e.code;
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') {
    console.log('net: ignored ' + code);
    return;
  }
  console.error('uncaught: ' + ((e && e.stack) || e));
});
process.on('unhandledRejection', (e) => {
  console.error('unhandledRejection: ' + ((e && e.message) || e));
});
import http, { createServer } from 'node:http';
import https from 'node:https';
import { readFileSync, writeFileSync, statSync, unlinkSync, appendFileSync, renameSync, mkdirSync, readdirSync, createReadStream, createWriteStream, openSync, closeSync, ftruncateSync, existsSync, rmSync, statfsSync } from 'node:fs';
import { randomBytes, createPublicKey, createVerify, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import net from 'node:net';
import dgram from 'node:dgram';
import dns from 'node:dns';
import { execFileSync, execFile, spawn } from 'node:child_process';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import sharp from 'sharp';

const HERE = dirname(fileURLToPath(import.meta.url));
// 2026-11-24：网页应用门户（用户自由添加本机 Web 服务，反代到 /app/<id>/）
try { initWebApps(HERE); startStatusLoop(); } catch { }
// 2026-11-24：网页应用功能开关（screen.webApps.enabled）。关掉 = 整条路由 404、UI 显示已关闭。
let WEBAPPS_ON = true;
try { const _waCfg = ((cfg && cfg.screen) || {}).webApps || {}; WEBAPPS_ON = (_waCfg.enabled !== false); } catch { }

import { createRtc } from './rtc.mjs';
import wrtcNs from '@roamhq/wrtc';
const RTCPeerConnection = wrtcNs.RTCPeerConnection;
import { createInput } from './input.mjs';
import { startAudio } from './audio.mjs';
import { createDecoder } from './decode.mjs';

// ---- 改动（P0-3 分辨率链 / P0-4 端口）：启动参数与配置 ------------------------------
// 配置文件 product.config.json 是产品唯一配置源（.ps1 那边用 ConvertFrom-Json 读同一个文件）。
// 这里用 JSON.parse 读，只取三样：端口默认值、抓屏几何、流畅模式宽度。读不到/坏了就用内置默认值，不崩。
function readProductConfig() {
  try {
    const txt = readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(txt);
  } catch {
    return {};
  }
}
const productConfig = readProductConfig() || {};
const cfgPorts = productConfig.ports || {};
const cfgScreen = productConfig.screen || {};
// 可选组件（Sunshine 高性能模式）：单独下载后安装（GPL-3.0 独立程序）
const cfgComponents = productConfig.components || {};
const sunshineComp = cfgComponents.sunshine || {};
const cfgMaxW = Number(cfgScreen.maxCaptureWidth);

const [hostsArg = '127.0.0.1', portArg = String(Number(cfgPorts.screen) || 8660), frameFile = 'screen-latest.jpg',
  keyFile = 'screen.key', viewersFile = 'viewers.count', geometryArg = ''] = process.argv.slice(2);

const hostsArgRaw = hostsArg;
const port = Number(portArg);

// ---- 绑定地址白名单（独立审查 U3；2026-10-31 再收紧）--------------------------
// 只允许回环 + Tailscale 的 100.64.0.0/10。用户明确要求「不管是否同一 Wi-Fi 都必须走 Tailscale」，
// 所以这里**连 RFC1918 局域网地址也不再允许绑定**，杜绝以后有人把 LAN 加回监听。
// 拒绝一切 IPv6：防火墙规则只写了 IPv4 网段，绑 IPv6 等于绕过它。
const PRIVATE_V4 = [
  /^127\./,                                     // 回环
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./    // Tailscale / CGNAT（100.64.0.0/10）
];
// 离线模式（product.config.json → screen.offline）：没有互联网/Tailscale 时允许绑 RFC1918 局域网/热点地址
const OFFLINE_MODE = !!(cfgScreen && cfgScreen.offline === true);
// 2026-11-07：screen.lan=true 时允许直接监听局域网（不用开整个离线模式）；发布版默认 false
const ALLOW_LAN = OFFLINE_MODE || !!(cfgScreen && cfgScreen.lan === true);
// 2026-11-07 18:2x（安全收紧后的统一口径）：
//   screen.lan=true 只额外开 **8662 的 HTTPS 监听**（局域网专用；密钥仍然必填），
//   8660 永远只给「回环 + Tailscale」—— **不碰** 那条「拒绝局域网 8660」的防火墙规则。
//   这样"局域网直连"不会把 tailnet 入口的姿态一起放宽。
//   screen.offline=true 是旧路子（额外把 8660/8661/8662 绑到所有网卡、需要停用防火墙拦截），保留兼容。
const LAN_ONLY = !OFFLINE_MODE && !!(cfgScreen && cfgScreen.lan === true);
const LAN_V4 = /^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/;
const badHosts = [];
const hosts = hostsArg.split(',').map((h) => h.trim()).filter(Boolean).filter((h) => {
  const isV4 = /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
  if (!isV4) { badHosts.push(h + '(非 IPv4)'); return false; }
  if (h === '0.0.0.0') { badHosts.push(h + '(通配全部网卡)'); return false; }
  if (!PRIVATE_V4.some((re) => re.test(h)) && !(ALLOW_LAN && LAN_V4.test(h))) { badHosts.push(h + '(非回环/非 Tailscale/局域网未允许)'); return false; }
  return true;
});
if (badHosts.length) {
  console.error('screen-server: [安全] 拒绝绑定这些地址：' + badHosts.join('、'));
  console.error('screen-server: 只允许回环 127.0.0.1 和 Tailscale 的 100.64.0.0/10；局域网地址需要先开启「离线模式」（screen.offline=true）。');
}
if (hosts.length === 0) {
  console.error('screen-server: [安全] 没有可绑定的地址了（原始入参：' + hostsArgRaw + '），退出。');
  process.exit(1);
}

// "宽x高" 解析；非法就返回兜底值
function parseGeometry(spec, fallbackW, fallbackH) {
  const m = /^(\d{2,5})\s*[xX*]\s*(\d{2,5})$/.exec(String(spec || '').trim());
  if (m) {
    const w = Number(m[1]), h = Number(m[2]);
    if (w >= 320 && h >= 200) return { width: w, height: h };
  }
  return { width: fallbackW, height: fallbackH };
}
const cfgW = Number(cfgScreen.captureWidth) || 0;
const cfgH = Number(cfgScreen.captureHeight) || 0;
const CAP = parseGeometry(
  geometryArg,
  cfgW >= 320 ? cfgW : 2560,
  cfgH >= 200 ? cfgH : (cfgW >= 320 ? Math.round(cfgW * 1600 / 2560) : 1600),
);
// ---- 抓屏宽度 与 发送宽度（2026-10-30 画质修复）-----------------------------------
// capture.exe 只按显示器原生宽度抓（上限 2560），**不再按画质档位缩**：
//   实测同一台机器（2560×1600）：原生抓屏 24.7fps（间隔 40ms）/ 29.7fps（间隔 33ms）；
//   让 capture.exe 缩到 1440 反而只有 18.6fps，而且 GDI+ Bilinear 缩放会让小字发虚。
// 所以画质档位改成「发送宽度」：CAP_W = 用户选的 1440/1920/2560，缩放在服务端用 sharp(Lanczos) 做。
// 好处：① 三档都不掉帧（抓屏永远原生）② 缩小后比抓屏侧缩放清晰 ③ CAP_W 是 let，切档立即生效、不用重启。
const CAPTURE_W = CAP.width;
const CAPTURE_H = CAP.height;
let CAP_W = (cfgMaxW > 0 && CAPTURE_W > cfgMaxW) ? cfgMaxW : CAPTURE_W;
let CAP_H = CAP_W === CAPTURE_W ? CAPTURE_H : Math.round(CAPTURE_H * CAP_W / CAPTURE_W);
function setDeliveryWidth(w) {
  const n = Math.round(Number(w));
  if (!Number.isFinite(n) || n < 320) return CAP_W;
  CAP_W = Math.min(CAPTURE_W, n);
  CAP_H = Math.round(CAPTURE_H * CAP_W / CAPTURE_W);
  return CAP_W;
}

// 流畅模式（WebRTC）输出宽度：默认取"发送宽度"的一半（2560→1280，与改动前完全一致）。
// RTC 轨道尺寸建连时锁定，所以取启动时的档位；之后切画质不影响流畅模式（避免黑屏）。
const evenDown = (n) => Math.max(2, n - (n % 2));
const cfgRtcW = Number(cfgScreen.rtcWidth) || 0;
const RTC_W = cfgRtcW >= 320 ? evenDown(cfgRtcW) : evenDown(Math.max(320, Math.round(CAP_W * 0.625)));   // 流畅模式默认 1600 宽（原 1280）
const RTC_H = evenDown(Math.max(180, Math.round(RTC_W * CAP_H / CAP_W)));

let rawStamp = 0;
// prime（预置帧）必须和实际喂帧同尺寸：libwebrtc 在建轨时锁尺寸，改动前 decode.mjs 与 rtc.mjs
// 各自写死 1280 / 1280×800，非 16:10 屏上两者会不一致。
const rtc = createRtc({ log: (m) => console.log('rtc: ' + m), rawStampFn: () => rawStamp, prime: { width: RTC_W, height: RTC_H } });
// 2026-11-22 深夜：光标回传改成**事件驱动**（见 attachExpWs 里的 EXP_CURSOR_HOOK）。
let EXP_CURSOR_HOOK = null;
const input = createInput({
  log: (m) => console.log('input: ' + m),
  onCursor: () => { try { if (EXP_CURSOR_HOOK) EXP_CURSOR_HOOK(); } catch (e) { } },
});
// 2026-11-17（输入延迟阶段 0）：输入事件的来源计数（http = 老 /input 通道，ws = 复用视频 WS 的新通道）。
// 只做可观测性，不参与逻辑；/h264-status 里能看到 http/ws 各发了多少。
const INPUT_STATS = { http: 0, ws: 0, key: 0, mm: 0, move: 0, since: Date.now() };   // 2026-11-21：按类型计数，键盘排障用
// 2026-11-17（排查单点被当成双击）：记录最近 24 条输入事件（类型/来源/批次号），
// 通过 /h264-status 的 inRecent 字段读出来 —— 一次点击到底收到几个 click，一目了然。
const INPUT_RECENT = [];
let INPUT_BATCH = 0;
function inputNote(ev, src, batch) {
  try {
    INPUT_RECENT.push({ t: String((ev && ev.t) || '?'), src: src, batch: batch, b: (ev && ev.b), n: (ev && ev.n), at: Date.now() });
    if (INPUT_RECENT.length > 24) INPUT_RECENT.shift();
  } catch { }
}
const decoder = createDecoder({ onFrame: (i420, w, h) => rtc.video(i420, w, h), log: (m) => console.log(m), width: RTC_W });
let rtcMode = false;   // 流畅模式：MJPEG 帧解码后推给 WebRTC
let rtcActiveAt = 0;   // 最近一次有 RTC 观众/刚开启的时间（用于没人看时让抓屏休息）

// ---- 网页端 H.264（MSE 播放，2026-11-04）------------------------------------
// 为什么单独一条管线：MJPEG 带宽太大（2560 宽约 64–160 Mbps），手机解码也费电。
// 这里用 ffmpeg（bin\ffmpeg.exe，h264_mf 编码）产出 fragmented MP4，手机用 MSE 硬解，
// 同画质带宽降到 10–20 Mbps。ffmpeg 缺失或页面不支持 MSE 时自动回落到 MJPEG。
const cfgH264 = cfgScreen.h264 || {};
// 2026-11-17（码率自适应 P0-A）：默认从"固定 CBR"改成 **VBR + CQ（内容自适应）**。
// 实测（本机 1920x1200@60，ddagrab 实拍）：
//   CBR 20M  ：静止 **17.5Mbps**（烧满） / 动画 18.2Mbps
//   VBR cq28 ：静止 **4.6Mbps**（−74%） / 动画 18.4Mbps（maxrate 还能冲到 1.5 倍预算）
// 这就是 UU 那种"静止 2.4M ↔ 滚动几十 M"的曲线，而延迟参数（p1/ull/zerolatency）完全不变。
// 想回老的固定码率：product.config.json → screen.h264.rateControl = "cbr"（不用改代码、不用重打包）。
const H264_RC = (String(cfgH264.rateControl || 'vbr').toLowerCase() === 'cbr') ? 'cbr' : 'vbr';
// 2026-11-25【回滚 CQ 24 → 28】：白天为治"文字发黄"把默认 CQ 收到 24，用户实测**拖动画面延迟明显变高、
// 不如之前**（CQ 越低 = 运动帧越大 = 发送队列越容易堆 → 手感变差；手动档 30M 上限下尤其明显）。
// 结论：**不要用"全局降 CQ"去换文字清晰度** —— 它同时把运动场景的码率抬上去了，和低延迟直接冲突。
// 文字清晰度改走不涨码率的路子（preset/分辨率，见 docs/待发布改动-2026-11-25.md §7 的"未做"项）。
// 想再试低 CQ：product.config.json → screen.h264.cq = 24（单机实验，不改进默认）。
const H264_CQ = Math.max(10, Math.min(40, Number(cfgH264.cq) || 28));
// 2026-11-20：**新编码后端开关** screen.h264.encoders.mf（默认 false）。
// 语义：nvenc（自研零拷贝）可用 → 仍用 nvenc（一行都不动）；nvenc 不可用但本开关 true 且
// bin\mf-dual.exe 在 → 用自研 Media Foundation 编码器起流；再不行 → 现有 ffmpeg 路径。
// **false 时行为与改动前完全一致**（连 bin\mf-dual.exe 是否存在都不看）。
// 可以在运行中热改（h264CfgReload 会刷新），但只在**下次起流**时生效，不会打断当前编码器。
let H264_MF_CFG = (function () {
  try { const e = cfgH264.encoders; return !!(e && e.mf === true); } catch { return false; }
})();
const FFMPEG_EXE = join(HERE, 'bin', 'ffmpeg.exe');
const H264_ENABLED = cfgH264.enabled !== false && fileExists(FFMPEG_EXE);
// 2026-11-09 自用实验版：解除帧率/码率上限。实测本机 ddagrab 能抓 210fps、NVENC 理论 1000+fps。
// 安全：只认 h264.experiment.enabled===true；发布版由 mark-release.ps1 强制关掉，客户拿不到这条路径。
const expCfg = (cfgH264 && cfgH264.experiment && typeof cfgH264.experiment === 'object') ? cfgH264.experiment : {};
// 2026-11-10（1.0.21）：画质上限不再按"自用/发布"分流 —— 两条轨道读同一份配置。
// 客户机器扛不住的问题改由下面的**设备审查**（DEVICE）兜底：硬件不够就自动封顶，
// 而不是靠"发布版偷偷把上限降到 60fps/40000kbps"。
// 发布通道依旧不挂 /exp/* 实验接口（那是另一件事，跟画质上限无关）。
// 注意 cap 仍然保留，供下面各处 clamp 用。
const fpsCap = Math.min(240, Math.max(10, Number(expCfg.fps) || 240));
const kbpsCap = Math.min(200000, Math.max(2000, Number(expCfg.kbps) || 100000));
let H264_FPS = Math.max(10, Math.min(fpsCap, Number(cfgH264.fps) || 30));
let H264_KBPS = Math.max(2000, Math.min(kbpsCap, Number(cfgH264.kbps) || 12000));
let H264_RECT = null;
// 画质优先（可选，默认关）：p4+hq、VBR+CQ，静态更清晰，流量会波动
let H264_QF = cfgH264.qualityFirst === true;
// 2026-11-12（intra-refresh，渐进式刷新）：周期内不一次性刷整帧，而是把帧内块摊到每一帧。
//
// 为什么需要（离线实测，release-tools/enc-ab.mjs，1920x1200@120 20Mbps）：
//   现状 -g 60 → 每 0.5 秒一个 IDR，单帧 330~490KB（p99 371KB，>300KB 的帧 9 个/5 秒），
//   而普通帧中位数只有 10KB —— **关键帧是 30~40 倍的单帧突发**，等于每半秒往链路上
//   倒 3000 个 RTP 包，无线/Tailscale 段一乱就丢包、NACK 重传，表现就是"规律性顿一下"。
//   换 -intra-refresh 后（IDR 间隔保持不变）：
//   关键帧 max 187KB、p99 118KB、>300KB 的帧 1 个/5 秒，平均码率与帧率完全不变。
//   真机：关键帧 310KB→114KB，浏览器 PLI（要关键帧）29 次→2 次。
//
// 单位是**毫秒**（默认 500 = 每 0.5 秒刷完一轮、同时每 0.5 秒强制一个真 IDR）。
// 为什么用时间而不是帧数：帧数语义会随帧率变化 —— 60 帧在 120fps 是 0.5 秒、在 30fps 是 2 秒，
// 低帧率档的新连入/丢包恢复会被拖慢 4 倍。用毫秒，任何帧率下关键帧间隔都稳定 0.5 秒。
// 0 = 关闭（走原来的周期性 IDR，行为完全不变）。
let H264_IR_MS = Math.max(0, Math.min(5000, Math.round(Number(cfgH264.intraRefreshMs) || 0)));
// 兼容旧键名 intraRefresh（单位是**帧**）：按启动时的帧率换算成毫秒，避免老配置失效。
if (!H264_IR_MS && Number(cfgH264.intraRefresh) > 0) {
  H264_IR_MS = Math.max(100, Math.min(5000, Math.round(Number(cfgH264.intraRefresh) / Math.max(10, H264_FPS) * 1000)));
}
// 2026-11-06 已移除 GPU 侧缩放实验（ddagrab video_size 是裁剪、scale_d3d11 在本机创建 NV12 纹理失败）。
// 单窗口采集（实验）：>0 时用 win-capture.exe 抓这个窗口，0 = 普通全屏 ddagrab
let H264_WIN = 0;
// 采集的显示器序号（ddagrab output_idx）：0=主屏；副屏必须切到对应 output_idx，
// 否则抓的是主屏、只把副屏的坐标当裁剪区 → 画面和操控对不上（2026-11-05 用户报的副屏 bug）
let H264_MON = 0;
let wtSrv = null;
// B 方案：Pion 侧车（可选，默认关闭；开启后把帧转 Annex-B 通过 TCP 喂侧车）
const CFG264 = (cfgH264.rtc264 || {});
let side264 = null, conn264 = null, conn264Retry = 0;

let H264_W = evenDown(Math.max(640, Math.min(CAP_W, Number(cfgH264.width) || CAP_W)));
let H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));

// 2026-11-10：上次生效的画质落盘 / 恢复。
// 线上实测的问题：服务一重启就回到 product.config.json 的默认画质（这台机器是 90fps/50Mbps），
// 而手机端只能解 ~30fps —— 每次升级/部署/崩溃自愈都把客户重新喂爆（解码队列堆积 → 反复冻）。
// 现在：POST /h264-quality 生效后写盘，启动时优先恢复；配置默认值只在"从没调过"时用。
const H264Q_STATE = join(HERE, 'h264-quality.state.json');
function saveH264QualityState() {
  try {
    // 2026-11-18（清理）：**只存 irMs**。
    // 历史上这里还存 width/fps/kbps，但 2026-11-17 起配置文件的这三项已经优先，
    // loadH264QualityState() 也**只读 irMs** —— 留着它们只会误导（看文件的人以为还在生效，
    // 实际改了配置却看到状态文件里是别的值，会以为"配置没生效"）。
    // 2026-11-26【补 autoTier】：中继自动档的阶梯位置也落盘 —— 否则每次重启服务都归 0，
    // 真中继的用户每次重启都要从第 1 级（1280@20/2M）重新爬（要靠"一整场干净会话"才能+1）。
    // 只存这一个整数，不碰 width/fps/kbps（那三项仍然只认配置）。
    const o = { irMs: H264_IR_MS, at: Date.now() };
    try { if (typeof AUTO_TIER === 'number' && AUTO_TIER >= 0) o.autoTier = AUTO_TIER; } catch { }
    writeFileSync(H264Q_STATE, JSON.stringify(o), 'utf8');
  } catch { }
}
function loadH264QualityState() {
  try {
    const s = JSON.parse(readFileSync(H264Q_STATE, 'utf8').replace(/^\uFEFF/, ''));
    let used = false;
    const f = Number(s && s.fps), k = Number(s && s.kbps), w = Number(s && s.width);
    // 2026-11-17：配置文件的帧率优先 —— 状态文件不再覆盖（用户改配置要生效）
    // 2026-11-17：配置文件的码率优先 —— 状态文件不再覆盖（否则改配置看不到效果）
    // 2026-11-17：配置文件的宽度优先 —— 状态文件不再覆盖
    // intra-refresh 也随画质落盘：改过之后重启服务不该悄悄退回周期性 IDR。
    // 单位毫秒（irMs）；老状态文件里的 ir 是"帧"，按当前帧率换算，避免升级后语义错位。
    if (s && s.irMs !== undefined && Number.isFinite(Number(s.irMs))) {
      H264_IR_MS = Math.max(0, Math.min(5000, Math.round(Number(s.irMs))));
      used = true;
    } else if (s && s.ir !== undefined && Number.isFinite(Number(s.ir))) {
      H264_IR_MS = Math.max(0, Math.min(5000, Math.round(Number(s.ir) / Math.max(10, H264_FPS) * 1000)));
      used = true;
    }
    if (used) { try { console.log('h264: 恢复上次画质 ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps'
      + (H264_IR_MS > 0 ? ('（渐进刷新 ' + H264_IR_MS + 'ms/轮）') : '') + '（来自 h264-quality.state.json）'); } catch { } }
  } catch { }
}
// 启动时立刻恢复（deviceAudit 1.2 秒后还会按设备能力再封一次顶，只降不升）
loadH264QualityState();
// 2026-11-11：把"用户显式选择的档位"和"实际生效的档位"分开。
// 设备审查/临时限制只压生效值；落盘的永远是用户的选择 —— 否则一次熄屏误判
// 就会把用户的 2560x1600@120 永久覆盖成 1280x800@30（实测已经发生过）。
let H264_REQ = { width: H264_W, fps: H264_FPS, kbps: H264_KBPS };
// 2026-11-12（透明化）：最近一次"自动降档"的记录。页面用它解释"为什么现在不是我要的档"。
// 只在 auto:true 的请求里写；用户显式改档（不带 auto）时清空 —— 这条规则保证：
// **自动调整永远不冒充用户的选择**。
let H264_AUTO = { at: 0, from: 0, to: 0 };
// 2026-11-26【兜底编码上限·如实告知】：走到 ffmpeg 分支后，宽被压到 1600 是**静默**的 ——
// 用户在设置里选了 2560，画面却是 1600×686，面板还显示 2560（现场视频就是这么回事）。
// 这里记一条"这次起流为什么被压"，随 /h264-quality 与 /h264-status 回给页面去解释。
// 只在**真的压了**（用户要的比 1600 宽 / 30fps 大）时写；换到 native/mf 后端时清零。
// 字段：{ at, enc, width, height, fps, askedW, askedFps, why }
let H264_FB_CAP = null;
// 2026-11-21（用户定的策略）：**只在「全自动」档**给一个"视觉无损"的码率上限；
// 用户在设置里手动选的档位**一律照旧**（手动档有绝对权威，配置里的 kbps 就是它的上限）。
// 判断依据：最近一次生效的画质请求是 auto:true 还是 auto:false。
let H264_MODE_AUTO = true;
// 2026-11-27【F36 分维度自动】：页面的四种模式是「全自动 / 帧率自动 / 码率自动 / 全手动」，
// 但服务端以前只认一个 H264_MODE_AUTO —— 页面把混合模式发成 auto:false，服务端就当成手动，
// 于是"帧率自动"没有服务端自适、"码率自动"连 ABR 都不跑（实测 /h264-status 里 mode=manual）。
// 现在页面按维度上报 autoFps / autoKbps；null = 老客户端没报，沿用 H264_MODE_AUTO 的旧语义。
let H264_AUTO_FPS = null;
let H264_AUTO_KBPS = null;
function h264FpsAutoNow() { return (H264_AUTO_FPS === null) ? H264_MODE_AUTO : !!H264_AUTO_FPS; }
function h264KbpsAutoNow() { return (H264_AUTO_KBPS === null) ? H264_MODE_AUTO : !!H264_AUTO_KBPS; }
// 2026-11-24【中继自适应·面向普通用户】----------------------------------------
// 现实：不少用户在家里宽带（CGNAT）+ 手机流量的组合下，Tailscale 打不通直连 → 走 DERP 中继，
// 延迟 200ms+（现场实测客户走纽伦堡中继，rtt 948ms）。这种情况下 2K@90 只会把缓冲堆满、手感崩，
// 而"全自动"用户并不知道自己该降档。所以在**全自动档**下主动压到 1080p@30/8M
// （2026-11-25 晚：白天试过 12M，实测"太卡"，已回滚 —— 中继上抬码率只会把发送队列顶住）；
// 手动档一律不动（AGENTS：画质优化只许作用在全自动档），直连后就自动放开（缓存 30 秒刷新）。
// ⚠ 本常量**未被引用**（真正生效的是 app/policy.mjs 的 RELAY_AUTO_LADDER / RELAY_CAP_KBPS），保留仅作说明。
const RELAY_CAP = { w: 1920, fps: 30, kbps: 8000 };
// 2026-11-24【策略收口】：链路/模式层的决策全部走 app/policy.mjs（纯函数，可测、可回显）。
// 自动档在中继上不是"一刀切 1080p"，而是「保守起点 + 干净会话逐级抬到设备上限」；
// 手动档**绝不强制降档**（用户 2026-11-24 明确要求：手动挡不能被锁死上限）。
let AUTO_TIER = 0;             // 中继自动档当前阶梯（0 最保守，进到最后一格=设备上限）
// 2026-11-26【阶梯落盘】：重启服务不再归 0。**只读取回一个整数**，其它一律不改；
// 文件里没有/非法/越界 → 保持 0（等价于"没这机制"，fail-open）。
function loadAutoTierState() {
  try {
    const s = JSON.parse(readFileSync(H264Q_STATE, 'utf8').replace(/^\uFEFF/, ''));
    const t = Number(s && s.autoTier);
    if (Number.isInteger(t) && t >= 0 && t < RELAY_AUTO_LADDER.length) {
      AUTO_TIER = t;
      try { console.log('h264: [policy] 恢复中继自动档第 ' + (AUTO_TIER + 1) + '/' + RELAY_AUTO_LADDER.length + ' 级（来自 h264-quality.state.json）'); } catch { }
    }
  } catch { }
}
try { loadAutoTierState(); } catch { }
// 2026-11-26【口径不一修复 · 真机排障时抓到】：同一个链路策略有两处调用，输入却不一样 ——
//   `relayAutoCap()` 用 max(AUTO_TIER, relayStartTier(rtt))（按实测 RTT 选起点），
//   而 `/h264-quality` 的 auto 夹子与 `/h264-status` 的回显只用了裸 AUTO_TIER（永远从第 1 级起）。
// 后果：RTT 明明是"正常中继"（该从第 3 级 1920@30 起），自动档仍被夹在第 1 级 1280@20；
//       而且状态里报的等级 ≠ 实际生效的等级（现场：全自动 1280×548@10fps，用户以为档位坏了）。
// 现在收口成一个只读函数，三处统一用它。**只读现状，不改任何参数。**
function currentAutoTier() {
  try {
    const _rtt = (Date.now() - (Number(h264.clientRttAt) || 0) < 60000) ? (Number(h264.clientRtt) || 0) : 0;
    const _t = Math.max(Number(AUTO_TIER) || 0, relayStartTier(_rtt));
    return Math.max(0, Math.min(RELAY_AUTO_LADDER.length - 1, _t));
  } catch { return Math.max(0, Number(AUTO_TIER) || 0); }
}
// 只验证不执行（排障/灰度用）：PA_POLICY_VERIFY=1 时策略只回显、不改任何参数
const POLICY_VERIFY = process.env.PA_POLICY_VERIFY === '1';
// 2026-11-26【起流宽限期·Tailscale 语义】用户指出并当场复现：Tailscale 是「先 DERP 保底，
// 有了流量之后才升级到直连」。而**观众连上之前那条链路是空闲的**，空闲时 Tailscale 会把直连收回、
// 只留 DERP —— 于是我们"起流时判一次链路"几乎必然判成中继（实测本机：手机 CurAddr 为空、
// 握手 122 秒前，切过去就是 relay；一分钟前它还是 10.120.54.40 直连）。
// 结论：**起流那一刻的判定不可信**。给每个观众会话一个宽限窗口：窗口内不压宽/帧（只压码率护队列），
// 窗口结束时用强制刷新后的新鲜判定（观众接入 0/5/15 秒各刷一次）再决定。
const LINK_GRACE_MS = 10000;
let LINK_GRACE_UNTIL = 0;
let PEER_LINK = { at: 0, kind: '', relay: '', selfDerp: '', selfDerpCity: '', peerRelay: '', peerDirect: null, peerHost: '', peerAddrCount: 0, peerCurAddr: '', why: '', peerHsAgeMs: null };
let __peerLinkBusy = false;
// 2026-11-26【force 参数真的实现了】：原来函数签名是 `peerLinkRefresh()`（**不收参数**），
// 而三处调用写的是 `peerLinkRefresh(true)`（"连上就重查"）→ 参数被无视、全部撞上 30 秒守卫变成空操作。
// 后果：手机接入后 Tailscale 在 1~10 秒内完成 DERP→直连升级，我们却最长要等 30 秒才看见，
// 这段时间里全自动档一直被按在中继档上（客户看到的就是"刚连上很糊，过一会儿才好"）。
// 现在：force=true 时绕过 30 秒守卫，但仍保留 1.5 秒最小间隔（防抖 + 防 spawn 风暴）。
function peerLinkRefresh(force) {
  if (__peerLinkBusy) return;
  const _minGap = force ? 1500 : 30000;
  if (Date.now() - (PEER_LINK.at || 0) < _minGap) return;
  __peerLinkBusy = true;
  PEER_LINK.at = Date.now();
  // 2026-11-24【测试钩子】：h264-force-link.json 存在时强制链路判定（{"kind":"relay","relay":"测试中继"}），
  // 用于在直连环境下验证"中继压档/阶梯/队列"这套逻辑，验完删文件即恢复。绝不参与发布逻辑。
  try {
    const __f = join(HERE, 'h264-force-link.json');
    if (fileExists(__f)) {
      const __j = JSON.parse(String(readFileSync(__f, 'utf8')).replace(/^\uFEFF/, ''));
      const __k = String(__j && __j.kind || '').toLowerCase();
      if (__k === 'relay' || __k === 'direct') {
        const __prev = PEER_LINK.kind;
        PEER_LINK.kind = __k;
        PEER_LINK.relay = String((__j && __j.relay) || '测试中继');
        if (__prev !== __k) { try { console.log('h264: [link] 测试钩子强制链路=' + __k + '（' + PEER_LINK.relay + '）'); } catch { } }
        __peerLinkBusy = false;
        return;
      }
    }
  } catch { }
  Promise.resolve()
    .then(function () { return tailscaleSummary(); })
    .then(function (ts) {
      const peers = (ts && Array.isArray(ts.peers)) ? ts.peers : [];
      // 2026-11-26【判据换成纯函数 pickLinkPeer（app/policy.mjs，带 12 例单测）】：
      //   只认"≤150 秒内真有握手/写入"的移动端（WireGuard 每 120 秒重握手，所以窗口必须 >120）；
      //   其中任一已升级直连 → 直连；否则才是中继。**没有活跃移动端 = 没有证据 = 不判、不压档。**
      // 旧逻辑的两个误伤点（本机现场都踩到了）：
      //   ① 把"control 面 online"当"在走流量" —— 一台从未握手的息屏平板（小新平板11）也在 online 里；
      //   ② 先找 direct 再退回 mob[0] —— 会被"闲置的直连设备"骗成直连，也会被"闲置的中继设备"骗成中继。
      const lp = pickLinkPeer(peers);
      const pick = lp.pick || null;
      const prev = PEER_LINK.kind;
      // 2026-11-27【F21：状态滞后会让"直连"被误判成中继】
      // 现场：`tailscale status --json` 报 peer `CurAddr=''` + `Relay=tok`（像中继），
      // 但 `tailscale ping neo8` 明确是 **direct [2409:8900:…]:60396，71ms**。
      // 状态里的 CurAddr 是懒更新的：连上后可能长时间为空 → 我们判 relay → 起流时按中继压档
      // → 用户"明明是直连，画质却一直 1280×800"。
      // 交叉校验：客户端每 5 秒上报 rtt；**中继（东京/新加坡）不可能 60~70ms**。
      // 只有"状态说中继 + 实测 rtt<120ms + 数据新鲜"才翻成直连，方向保守（反过来不动）。
      let _kindNow = String(lp.kind || '');
      let _whyNow = String(lp.why || '');
      let _override = '';
      try {
        const _freshRtt = (Date.now() - (Number(h264.clientRttAt) || 0) < 60000);
        const _rttNow = _freshRtt ? (Number(h264.clientRtt) || 0) : 0;
        if (_kindNow === 'relay' && _freshRtt && _rttNow > 0 && _rttNow < 120) {
          _override = 'status=relay 但客户端实测 rtt=' + Math.round(_rttNow) + 'ms → 按直连';
          _kindNow = 'direct';
          _whyNow = 'Tailscale 状态滞后（CurAddr 为空），但实测 RTT 只有 ' + Math.round(_rttNow) + 'ms（中继不可能这么低）→ 按直连处理';
        }
      } catch { }
      PEER_LINK.override = _override;
      PEER_LINK.kind = _kindNow;
      PEER_LINK.why = _whyNow;
      PEER_LINK.relay = (PEER_LINK.kind === 'relay') ? String(pick.relayZh || pick.relay || '') : '';
      // 2026-11-24：记下"两端各自的家中继" —— 用户问"为什么电脑和手机走的不是同一个中继"，
      // 答案就在这两个字段：家不同 → 流量要 DERP→DERP 转发 → 往返是两段之和（现场 500~800ms）。
      PEER_LINK.selfDerp = String((ts && ts.selfDerp) || '');
      PEER_LINK.selfDerpCity = String((ts && ts.selfDerpCity) || '');
      PEER_LINK.peerRelay = pick ? String(pick.relayZh || pick.relay || '') : '';
      PEER_LINK.peerDirect = pick ? !!pick.direct : null;
      PEER_LINK.peerHost = pick ? String(pick.host || '') : '';
      PEER_LINK.peerAddrCount = pick ? (Number(pick.addrCount) || 0) : 0;
      PEER_LINK.peerCurAddr = pick ? String(pick.curAddr || '') : '';
      PEER_LINK.peerHsAgeMs = pick ? (Number(pick.hsAgeMs) || 0) : null;
      if (PEER_LINK.kind !== prev) {
        try {
          console.log('h264: [link] 手机↔电脑链路=' + (PEER_LINK.kind || '未知')
            + (PEER_LINK.kind === 'relay' ? ('（走中继 ' + (PEER_LINK.relay || '?') + '，全自动档会主动降档）') : '')
            + '　依据：' + PEER_LINK.why
            + (pick ? ('；peer=' + String(pick.host || '').slice(0, 12) + ' 握手 ' + Math.round((Number(pick.hsAgeMs) || 0) / 1000) + 's 前') : ''));
        } catch { }
      }
    })
    .catch(function () {
      // 2026-11-24【逻辑收口】：tailscale status 失败（服务停了/被杀软拦）时**必须清空**链路判定，
      // 否则上一次的 'relay' 会一直留着 → 全自动档被永久压在 1080p（客户会以为"画质再也回不去了"）。
      PEER_LINK.kind = ''; PEER_LINK.relay = '';
      PEER_LINK.why = 'tailscale 状态读不到（服务没在跑/被拦）→ 不判链路、不压档';
      PEER_LINK.at = Date.now() - 25000;   // 25 秒后允许再试（不要等满 30 秒）
    })
    .finally(function () { __peerLinkBusy = false; });
}
// 返回 null = 不压（手动档 / 直连 / 还没探到）；返回对象 = 全自动档在中继上的上限
// ⚠ 2026-11-24【收口】：这个函数只读缓存，**绝不在请求路径里触发子进程** ——
// 原来它会顺手 peerLinkRefresh()（spawn tailscale），结果页面每秒轮询 /h264-status 都可能碰一次
// 子进程/磁盘，服务端一忙客户就"三个接口全超时"。刷新改由独立的定时器负责（见下面的 setInterval）。
// 返回 null = 不干预（手动档 / 直连 / 还没探到）；返回对象 = 自动档在中继上的**起步**上限
function relayAutoCap() {
  try {
    // 2026-11-24：起点由**实测 RTT** 决定（远中继直接 720p@20/2M），跑干净了再由阶梯往上抬。
    const _rtt = (Date.now() - (Number(h264.clientRttAt) || 0) < 60000) ? (Number(h264.clientRtt) || 0) : 0;
    const _tier = currentAutoTier();
    const d = policyDecide({
      mode: H264_MODE_AUTO ? 'auto' : (h264FpsAutoNow() || h264KbpsAutoNow() ? 'mixed' : 'manual'),
      autoFps: h264FpsAutoNow() ? 1 : 0, autoKbps: h264KbpsAutoNow() ? 1 : 0,
      link: PEER_LINK.kind || 'unknown',
      tier: _tier,
      devCap: (DEVICE && DEVICE.caps) || null,
      verifyOnly: POLICY_VERIFY,
    });
    if (!d || !d.enforce || !d.caps) return null;
    // 2026-11-26【宽限窗口】：观众刚连上的 10 秒内，链路判定还停在"空闲期的 DERP"上（见 LINK_GRACE_MS），
    // 这时**不压宽度/帧率**（把判定权留给窗口内 0/5/15 秒的强制刷新），只保留码率上限护住发送队列。
    // w/fps 返回 0 = 调用方按"这一项不设限"处理（/h264-quality 的夹子本来就判 >0）。
    try {
      if (Date.now() < LINK_GRACE_UNTIL) {
        return {
          w: 0, fps: 0, kbps: Number(d.caps.kbps) || 0,
          relay: PEER_LINK.relay || '', tier: d.tier, rtt: _rtt, grace: 1,
        };
      }
    } catch { }
    return { w: d.caps.w, fps: d.caps.fps, kbps: Number(d.caps.kbps) || 0, relay: PEER_LINK.relay || '', tier: d.tier, rtt: _rtt };
  } catch { return null; }
}
// 每 30 秒自己刷一次（异步 execFile + 6 秒超时，绝不阻塞请求路径）；先等 8 秒，避开启动时的探针争抢
try { setTimeout(function () { try { peerLinkRefresh(); } catch { } }, 8000); } catch { }
try { setInterval(function () { try { peerLinkRefresh(); } catch { } }, 30000).unref?.(); } catch { }
function abrAutoCeiling() {
  // 自动档上限 = 像素率 x bpp。0.12 bpp 对桌面/文字类画面已经"看不出差别"：
  //   1920x1200@90 → ~25M；2560x1600@60 → ~29.5M；1280x800@60 → ~7.4M
  // 夹在 6M~40M：太小会让大屏发糊，太大又回到今天的问题。
  try {
    const px = Math.max(1, Number(H264_W) || 0) * Math.max(1, Number(H264_H) || 0);
    const fps = Math.max(1, Number(H264_FPS) || 0);
    // 2026-11-27【口径修正 P1-4 / P2-6】：
    //  ① fps>30 时用 0.09 bpp —— 60fps 要 2 倍码率，但观感收益远小于 2 倍
    //     （2560x1600@60 按 0.12 要 29.5M，中继/蜂窝根本给不了）；
    //  ② 下限不再写死 6000：1280x800@20 只需 2.5M，写死 6M 等于让自动档在小分辨率上白占带宽。
    const _bpp = (fps > 30) ? 0.09 : 0.12;
    const cap = Math.round(px * fps * _bpp / 1000);
    const _floor = Math.max(2500, Math.min(6000, Math.round(px * fps * 0.08 / 1000)));
    let out = Math.max(_floor, Math.min(40000, cap));
    // 2026-11-24：走中继时进一步压到 8M（全自动档；手动档 relayAutoCap 返回 null）
    try { const rc = relayAutoCap(); if (rc && rc.kbps < out) out = rc.kbps; } catch { }
    return out;
  } catch { return 40000; }
}
// 原生分辨率：ddagrab 直喂 NVENC（零拷贝，不经过滤器）。2026-11-07 实测踩坑：
// 这台机器（当前显卡 + 当前 ffmpeg）做不了 d3d11→nv12 的自动转换，零拷贝路径直接
// `-40 Function not implemented`，ffmpeg 秒退重试，画面全黑（2560 宽时必现，1920 走过滤器所以正常）。
// 所以这里不再按宽度猜，改成**启动时探测**：探测失败就永远走 hwdownload+scale 的过滤器路径。
let H264_NATIVE = false;
let H264_ZEROCOPY = false;
// 编码器：优先 NVENC（硬编，延迟低、CPU 几乎为 0），不可用时回退 h264_mf（软编）
// 注意（2026-11-05 修）：这里的探测帧原来用 64x64，比 NVENC 的最小尺寸还小，
// 于是「探测永远失败」→ 所有机器都退回 h264_mf 软编（1920x1200@60 吃满 CPU，延迟也高）。
// 用 640x480 探测才测得出真实可用性；h264_mf 只在真的没有 N 卡/驱动时兜底。
let H264_ENCODER = 'mf';
// 2026-11-17（测试用）：PA_FORCE_MF=1 强制走 h264_mf —— 在有 N 卡的机器上也能验证 AMD/Intel 那条路
const FORCE_MF = process.env.PA_FORCE_MF === '1';
try {
  if (H264_ENABLED) {
    // windowsHide 必须写：服务若在“没有控制台”的形态下运行（隔离测试实例就是
    // detached+windowsHide 起的，没有自己的控制台），子进程会拿到一个新的控制台窗口，
    // 而本机默认终端是 Windows Terminal → 每跑一次探测/枚举就弹一个终端窗口。
    execFileSync(FFMPEG_EXE, ['-hide_banner','-loglevel','error','-f','lavfi','-i','color=black:s=640x480:r=1','-t','0.2','-c:v','h264_nvenc','-f','null','-'], { timeout: 8000, stdio: 'ignore', windowsHide: true });
    H264_ENCODER = FORCE_MF ? 'mf' : 'nvenc';
  }
} catch { H264_ENCODER = 'mf'; }
// 2026-11-17（软编优化）：AMD/Intel 机器没有 NVENC，只能走 h264_mf。h264_mf 默认是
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

// 零拷贝（ddagrab d3d11 直喂 nvenc）能力探测：1 帧就够，失败就禁用。
// 2026-11-17（关键修复）：探测必须写 `-pix_fmt d3d11`！
//   历史注释里那句 "`-40 Function not implemented`" 就是因为它写的是 nv12 ——
//   ffmpeg 会插 auto_scale 去做 d3d11→nv12 的转换，那一步不支持，于是探测必失败、
//   H264_ZEROCOPY 永远是 false，零拷贝路径从来没真正跑过（一直在用 CPU 下载+缩放）。
//   实测验：`-pix_fmt d3d11` 探测通过，编码 2560x1600@60 的 CPU 从 2.7 核降到 **0.18 核**。
if (H264_ENABLED && H264_ENCODER === 'nvenc') {
  try {
    execFileSync(FFMPEG_EXE, ['-hide_banner','-loglevel','error','-nostdin',
      '-f','lavfi','-i','ddagrab=framerate=30:draw_mouse=0:output_idx=0',
      '-frames:v','1','-pix_fmt','d3d11','-c:v','h264_nvenc','-f','null','-'], { timeout: 10000, stdio: 'ignore', windowsHide: true });
    H264_ZEROCOPY = true;
  } catch (e) { H264_ZEROCOPY = false; }
}
H264_NATIVE = H264_ZEROCOPY && H264_W >= CAP_W && H264_W >= 2560;
console.log('h264: encoder=' + H264_ENCODER + (H264_ENABLED ? '' : '（h264 未启用）') + ' 零拷贝=' + (H264_ZEROCOPY ? '可用' : '不可用（走过滤器）')
  + ' 码率控制=' + (H264_RC === 'vbr' ? ('vbr(cq' + H264_CQ + '，内容自适应)') : 'cbr(固定)'));

// ---- HEVC（H.265）P1 灰度开关（2026-11-12）--------------------------------
// 默认必须是 H.264：只有 screen.h264.codec === "hevc" 才启用这条编码路径，
// 或页面用 ?codec=hevc 显式请求（服务端仍会再验一遍能力，能上才上）。
// 之所以要单独探测 hevc_nvenc：生产自带的精简 ffmpeg（4.32MB）**完全没有 HEVC**，
// 直接按配置起 hevc_nvenc 会秒退 → 清晰模式整条挂掉。探测不到就回落 H.264，只留一行日志。
// 2026-11-25【产品策略改】：原来"配置里必须显式写 codec=hevc 才用 HEVC"，
// 于是配置没写这个键的机器（含那位 3070 Ti 客户）永远只能 H.264。
// 现在分三种情况：
//   ① 显式 "hevc" → 用 HEVC（用户/安装包的明确选择）
//   ② 显式 "h264" → 尊重，不自动改
//   ③ **没写** → 先按 h264 保守起步，等"实测真编出过 HEVC 帧"后自动启用（见 maybePromoteHevc）
// 老卡保护：自动启用还要求 桌面在 N 卡 + 显卡名不像 Maxwell/Kepler 老卡（见函数内）。
let H264_CODEC_CFG = (String(cfgH264.codec || '').toLowerCase() === 'hevc') ? 'hevc' : 'h264';
const H264_CODEC_EXPLICIT = /^(hevc|h264)$/.test(String((cfgH264 && cfgH264.codec) || '').toLowerCase());
let H264_CODEC = H264_CODEC_CFG;
let H264_WANT_CODEC = H264_CODEC_CFG;   // 下一次 h264Start 使用的编码器 codec
let HEVC_AVAIL = false;
let HEVC_WHY = '';
try {
  if (!H264_ENABLED) {
    HEVC_WHY = '清晰模式（编码器）未启用';
  } else if (H264_ENCODER !== 'nvenc') {
    HEVC_WHY = '没有 NVENC 硬件编码（HEVC 只有 hevc_nvenc 这一条硬编路）';
  } else {
    const encOut = execFileSync(FFMPEG_EXE, ['-hide_banner', '-encoders'], {
      timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore']
    }).toString();
    if (/hevc_nvenc/.test(encOut)) HEVC_AVAIL = true;
    else HEVC_WHY = '当前 ffmpeg 不含 hevc_nvenc（需要换含 HEVC 的 ffmpeg）';
  }
} catch (e) {
  HEVC_WHY = 'ffmpeg 能力探测失败：' + ((e && (e.message || e)) || e);
}
if (H264_CODEC_CFG === 'hevc' && !HEVC_AVAIL) {
  H264_CODEC = 'h264';
  H264_WANT_CODEC = 'h264';
  console.log('h264: 配置要求 HEVC，但本机不可用（' + HEVC_WHY + '）→ 已回落 H.264');
} else if (HEVC_AVAIL) {
  console.log('h264: HEVC 可用（hevc_nvenc 已就绪），当前编码器 codec=' + H264_CODEC);
}

// ---- 2026-11-24【HEVC 真实编码能力探针】------------------------------------
// 为什么需要：上面的 HEVC_AVAIL 只是"这个 ffmpeg 编译了 hevc_nvenc"，**不代表这台 GPU 能编 HEVC**：
//   · GTX 750（Maxwell 一代）列表里也有 hevc_nvenc，真编必失败（init stream / rc=8）→ 旧口径把它显示成"可用"；
//   · 反过来，真能编的机器（客户 RTX 3070 Ti）因为我们只认"自研 nvenc.exe"，wsHevc 一直是 0，
//     页面永远只要 H.264 —— 现场 12:46:07 的「启动: codec=hevc」就是我们自己 30 秒后换掉的。
// 做法：用合成源（不碰桌面复制）让 ffmpeg 真编 3 帧 HEVC，缓存到进程内；
//   结果只影响两件事：① wsHevc 判据 ② 定位页/体检里的"HEVC 编码能力"文案。
let HEVC_ENC_OK = null;        // null=还没探到；true=真能编；false=编不出来
let HEVC_ENC_WHY = '';
let HEVC_ENC_AT = 0;
let __hevcEncProbe = null;     // 并发只跑一只
// 2026-11-24【AMD / Intel 的 HEVC 能力】------------------------------------------------
// 生产 ffmpeg 精简版只有 h264_mf / h264_nvenc / hevc_nvenc —— **没有 hevc_mf**，
// 所以 A/I 想编 HEVC 只有自研 mf-dual（Media Foundation HEVC MFT：AMDh265Encoder / Intel QSV /
// Microsoft HEVC DX12）。这里用 mf-dual 的 test 模式真编 1 秒 Annex-B，作为 A/I 的 HEVC 判据。
// 代价与安全：test 模式会短暂拿一次 DXGI 桌面复制（单消费者）→ 只在「没有编码器进程」时跑；
// 被占用/失败一律当"不可用"（保持 H.264），绝不打断正在看的画面。
let MF_HEVC_OK = null;         // null=没探到；true=真能编；false=编不了
let MF_HEVC_WHY = '';
let __mfHevcProbe = null;
function h264MfHevcProbe() {
  if (MF_HEVC_OK !== null) return Promise.resolve(MF_HEVC_OK);
  if (__mfHevcProbe) return __mfHevcProbe;
  __mfHevcProbe = new Promise((resolve) => {
    let fin = false;
    // transient=true 表示"这次没结论"（比如编码器正在跑，不能抢 DXGI）—— 不写缓存，下次还能再探
    const done = (ok, why, transient) => {
      if (fin) return;
      fin = true;
      if (!transient) { MF_HEVC_OK = !!ok; MF_HEVC_WHY = ok ? '' : String(why || ''); }
      try { console.log('h264: MF HEVC 真实编码能力=' + (transient ? ('本次未判定（' + (why || '') + '）') : (ok ? '可用' : ('不可用（' + (why || '未知') + '）')))); } catch { }
      resolve(!!ok);
    };
    try {
      if (!H264_ENABLED) return done(false, '清晰模式未启用');
      if (H264_ENCODER !== 'mf') return done(false, '不是 MF 后端');
      if (!mfExeOk()) return done(false, '缺 bin\\mf-dual.exe');
      // 有观众正在看 → 不要抢桌面复制（test 模式也要 DuplicateOutput）。这是"本次不判定"，不缓存。
      if (h264AnyViewer && h264AnyViewer()) return done(false, '有观众正在看，不抢桌面复制', true);
      if (h264.proc) return done(false, '编码器正在跑，不能抢桌面复制', true);
      const out = join(os.tmpdir(), 'pa-hevc-probe-' + process.pid + '.h265');
      try { unlinkSync(out); } catch { }
      const child = execFile(MF_ENC_EXE, ['test', '640', '480', '30', '2000', out, '1'],
        { timeout: 20000, windowsHide: true },
        (err, so, se) => {
          let size = 0;
          try { size = statSync(out).size; } catch { size = 0; }
          try { unlinkSync(out); } catch { }
          if (err) {
            const _se = String(se || err.message || '');
            // 桌面复制被别人占了（capture.exe / 另一只编码器）→ 这次没结论，下次再探
            if (/DuplicateOutput|被拒绝|被占用|duplication/i.test(_se)) done(false, '桌面复制被占用，本次不判定', true);
            else done(false, _se.trim().slice(0, 160) || 'mf-dual test 失败');
          }
          else if (size < 1000) done(false, 'mf-dual test 没写出数据（' + size + ' B）');
          else done(true, '');
        });
      const t = setTimeout(() => { try { child && child.kill(); } catch { } done(false, 'MF HEVC 探针超时（20s）'); }, 21000);
      if (t.unref) t.unref();
    } catch (e) { done(false, String((e && e.message) || e)); }
  }).finally(() => { __mfHevcProbe = null; });
  return __mfHevcProbe;
}
function h264HevcEncProbe() {
  // 2026-11-24：NVENC 走 ffmpeg hevc_nvenc；A/I（mf 后端）走 mf-dual 的 MF HEVC MFT
  if (H264_ENCODER !== 'nvenc') {
    return h264MfHevcProbe().then((ok) => {
      // 本次未判定（MF_HEVC_OK 仍是 null）→ 不写 HEVC_ENC_OK，留待下次再探
      if (MF_HEVC_OK === null) return null;
      HEVC_ENC_OK = !!ok;
      HEVC_ENC_WHY = ok ? '' : (MF_HEVC_WHY || 'MF HEVC 编不出来');
      HEVC_ENC_AT = Date.now();
      if (ok) {
        h264.mfHevcOk = true;
        // A/I 一旦证明能编 HEVC，就解禁 HEVC（HEVC_AVAIL 原来因为"没有 NVENC"被一票否决）
        HEVC_AVAIL = true; HEVC_WHY = '';
        try { console.log('h264: A/I 走 MF HEVC（bin\\mf-dual.exe）→ HEVC 已解禁'); } catch { }
        try {
          if (H264_CODEC_CFG === 'hevc' && !h264.proc) {
            setTimeout(function () {
              try {
                if (h264AnyViewer() && !h264.proc && H264_CODEC !== 'hevc') {
                  console.log('h264: [mf-hevc] 探针通过 → 下一次起编码器用 HEVC');
                  H264_WANT_CODEC = 'hevc';
                }
              } catch { }
            }, 400).unref?.();
          }
        } catch { }
      }
      return HEVC_ENC_OK;
    });
  }
  if (HEVC_ENC_OK !== null) return Promise.resolve(HEVC_ENC_OK);
  if (__hevcEncProbe) return __hevcEncProbe;
  __hevcEncProbe = new Promise((resolve) => {
    let fin = false;
    const done = (ok, why) => {
      if (fin) return;
      fin = true;
      HEVC_ENC_OK = !!ok; HEVC_ENC_WHY = ok ? '' : String(why || ''); HEVC_ENC_AT = Date.now();
      // 2026-11-24【真机问题：明明能编 HEVC 却一直是 H.264】：
      // "连续 3 次 init 失败 → 冷却 30 分钟"只写了**到期**恢复，而且到期恢复还挂着 `!hevcEverWorked` 条件，
      // 于是"曾经成功过"的机器一旦被误判就再也回不到 HEVC（现场就是 hevcEncOk=1 但 codec=h264）。
      // 规则：**探针证明能编码** = 最高可信证据 → 立刻解除冷却，并让下一次起流回到 HEVC。
      if (ok) {
        try {
          var _wasDown = !!h264.hevcDownUntil;
          h264.hevcDownUntil = 0;
          h264.nativeRetry = 0;
          HEVC_AVAIL = true; HEVC_WHY = '';
          if (String(H264_CODEC_CFG || '') === 'hevc') H264_WANT_CODEC = 'hevc';
          if (_wasDown) {
            console.log('h264: [HEVC 冷却] 真实编码能力探针通过 → 立即解除冷却（不再等 30 分钟）');
            try { h264LogEvent('HEVC 探针通过 → 解除冷却，恢复 HEVC'); } catch { }
            try { if (h264AnyViewer() && H264_CODEC !== 'hevc') setTimeout(function () { try { h264Start(); } catch { } }, 300); } catch { }
          }
        } catch (eHb) { }
      }
      try { console.log('h264: HEVC 真实编码能力=' + (ok ? '可用' : ('不可用（' + (why || '未知') + '）'))); } catch { }
      resolve(HEVC_ENC_OK);
    };
    try {
      if (!H264_ENABLED) return done(false, '清晰模式未启用');
      if (H264_ENCODER !== 'nvenc') return done(false, '没有 NVENC（HEVC 只有 hevc_nvenc 一条硬编路）');
      if (!fileExists(FFMPEG_EXE)) return done(false, '缺 bin/ffmpeg.exe');
      const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
        '-f', 'lavfi', '-i', 'color=black:s=640x480:r=30', '-t', '0.5',
        '-pix_fmt', 'nv12', '-c:v', 'hevc_nvenc', '-preset', 'p1', '-zerolatency', '1',
        '-b:v', '2000K', '-frames:v', '3', '-f', 'null', '-'];
      const child = execFile(FFMPEG_EXE, args, { windowsHide: true, timeout: 8000 }, (err, so, se) => {
        if (err) done(false, String((se || err.message || '')).trim().slice(0, 160) || 'hevc_nvenc 实测失败');
        else done(true, '');
      });
      const t = setTimeout(() => { try { child && child.kill(); } catch { } done(false, 'HEVC 探针超时（8s）'); },
        9000);
      if (t.unref) t.unref();
    } catch (e) { done(false, String((e && e.message) || e)); }
  }).finally(() => { __hevcEncProbe = null; });
  return __hevcEncProbe;
}

// ---- 设备审查（2026-11-10，1.0.21）-----------------------------------------
// 为什么要有：1.0.21 起发布版和自用版用**同一套**画质上限（帧率/码率/分辨率）。
// "客户机器扛不住"不能再靠发布版偷偷降档来兜，必须由这台机器自己判断能跑多高：
//   · 没有可用的硬件编码 → 只能软件编码，帧率/码率/宽度都要往下压，否则一开清晰模式就卡死；
//   · 桌面复制采集不可用（虚拟机 / 远程桌面 / 锁屏 / 旧显卡驱动）→ 干脆别启动编码器，
//     让页面走低频画面；否则就是反复 ffmpeg 秒退、黑屏、等很久才恢复（这个坑踩过很多次）。
// 原则：**只降档、不阻断**。所有探针都有超时、全部包在 try 里，任何一条探不通只会降档，
// 绝不会让服务起不来；审查本身抛异常就按 good 处理、什么都不改。
const DEVICE = {
  at: 0,
  done: false,
  level: 0,                 // 0=good（硬件编码+采集都可用） 1=basic（只能软件编码） 2=fallback（采集/组件不可用）
  name: 'good',
  caps: { maxFps: 0, maxKbps: 0, maxWidth: 0 },
  probes: {},
  notes: [],
  // 2026-11-10：被审查压低之前的原值。审查可能误判（开机锁屏/远程桌面/采集被占），
  // 误判后靠"真实出帧"把等级修回来，同时要把这里记的原值还回去 —— 否则客户要重启才恢复画质。
  clamped: null
};
const DEVICE_CAPS = {
  0: null,                                             // good：用配置里的上限
  // 2026-11-17：能吃到 MF 硬件编码的机器（AMD/Intel）不再是"软件编码"，上限放宽一档。
  1: H264_MF_HW
    ? { maxFps: 60, maxKbps: 20000, maxWidth: 1920 }      // MF 硬件编码（AMD VCN / Intel QuickSync）
    : { maxFps: 30, maxKbps: 12000, maxWidth: 1600 },   // 纯软件编码：3600 万像素/秒、12Mbps、1600 宽
  2: { maxFps: 30, maxKbps: 8000, maxWidth: 1280 }     // 采集不可用 / 缺组件
};
function deviceCapsFor(level) {  // 2026-11-13（2560 选不了的第二个坑）：原来 maxWidth 用的是 **CAP_W（当前发送宽度）**，
  // 于是"发送宽度一旦被压到 1920，设备上限就变成 1920，之后请求 2560 永远被 clamp 回 1920"，
  // 自己把自己锁死。设备上限应该看**物理采集宽度** CAPTURE_W（能抓多大），
  // 发送宽度只是当前选择（CAP_W 仍然是它的上界）。
  if (level <= 0) return { maxFps: fpsCap, maxKbps: kbpsCap, maxWidth: CAPTURE_W };
  return DEVICE_CAPS[level] || DEVICE_CAPS[2];
}
// 把当前画质压回设备能承受的范围（只在超限时动，返回是否改过）
function deviceApplyCaps() {
  const c = (DEVICE.caps && DEVICE.caps.maxFps) ? DEVICE.caps : deviceCapsFor(DEVICE.level);
  let changed = false;
  if (!DEVICE.clamped) DEVICE.clamped = {};
  if (c.maxFps && H264_FPS > c.maxFps) {
    if (DEVICE.clamped.fps === undefined) DEVICE.clamped.fps = H264_FPS;
    H264_FPS = c.maxFps;
    changed = true;
  }
  if (c.maxKbps && H264_KBPS > c.maxKbps) {
    if (DEVICE.clamped.kbps === undefined) DEVICE.clamped.kbps = H264_KBPS;
    H264_KBPS = c.maxKbps;
    changed = true;
  }
  if (c.maxWidth && H264_W > c.maxWidth) {
    if (DEVICE.clamped.width === undefined) DEVICE.clamped.width = H264_W;
    H264_W = evenDown(c.maxWidth);
    H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
    changed = true;
  }
  // 2026-11-11：设备恢复正常（比如屏幕被点亮/从锁屏恢复）→ 把临时封顶撤掉，
  // 自动回到用户自己选的档位，而不是永远停在低档。
  if (DEVICE.level === 0 && DEVICE.clamped && Object.keys(DEVICE.clamped).length) {
    try {
      const q = H264_REQ || {};
      if (q.fps && q.fps > H264_FPS) { H264_FPS = Math.max(10, Math.min(fpsCap, Math.round(q.fps))); changed = true; }
      if (q.kbps && q.kbps > H264_KBPS) { H264_KBPS = Math.max(2000, Math.min(kbpsCap, Math.round(q.kbps))); changed = true; }
      if (q.width && q.width > H264_W) {
        H264_W = evenDown(Math.max(640, Math.min(CAP_W, Math.round(q.width))));
        H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
        changed = true;
      }
      DEVICE.clamped = {};
      console.log('[device] 设备已恢复，画质回到你选的档位：' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps');
    } catch { }
  }
  if (changed) {
    try { console.log('[device] 画质已按设备能力封顶：' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps（设备等级 ' + DEVICE.name + '）'); } catch { }
  }
  return changed;
}

// ---- 2026-11-16（弱设备适配 P0-3）：每台终端的档位记忆 + 阶梯降级 -----------------
// 为什么需要（docs/改进方案-弱设备适配-2026-11-16.md 的 R3/P0-3）：设备审查只看**电脑**，
// 页面侧的能力探测（P0-1）又只是"平台自称能解"。真解不动时表现是"有会话但 8 秒没帧" →
// 看门狗重启编码器 → 页面重新 offer/answer（用户看到的就是黑屏重连循环）。
// 这里按 client 记住"这台设备在哪一档失败过"，页面下次 GET /h264-quality?client= 时带回
// 一个上限，P0-1 的自动起步档会用它（只降不升），于是下一次直接落在低一档，不再反复重连。
// 规则（保守）：连续 2 次"有会话但 8 秒没帧"才降一档；稳定 120 秒没新失败才升回一档。
const DEVPROF_FILE = join(HERE, 'device-profiles.json');
// 2026-11-27【F46 固定选择·服务端记忆】：页面把「固定」存在 localStorage，但 App 换了入口 URL（http/https 不同源）
// 或清过缓存时就读不到 —— 用户感受就是"固定这个选择不总是生效"。这里按**设备指纹**（UA+屏幕+DPR 的哈希）
// 在服务端记一份：换入口、清缓存、换浏览器都能恢复。
const MODE_PIN_FILE = join(HERE, 'mode-pins.json');
let MODE_PINS = {};
let __modePinsLoaded = false;
function modePinsLoad() {
  if (__modePinsLoaded) return;
  __modePinsLoaded = true;
  try {
    const o = JSON.parse(String(readFileSync(MODE_PIN_FILE, 'utf8')).replace(/^\uFEFF/, ''));
    if (o && o.pins && typeof o.pins === 'object') MODE_PINS = o.pins;
  } catch { }
}
function modePinsSave() {
  try {
    const ks = Object.keys(MODE_PINS);
    if (ks.length > 200) { ks.slice(0, ks.length - 200).forEach(function (k) { delete MODE_PINS[k]; }); }
    writeFileSync(MODE_PIN_FILE, JSON.stringify({ v: 1, at: Date.now(), pins: MODE_PINS }), 'utf8');
  } catch { }
}
const DEVPROF_FPS_STEPS = [120, 90, 60, 30];
const DEVPROF_W_STEPS = [2560, 2368, 2048, 1920, 1600, 1280];
let DEVPROF = {};
function devProfSave() {
  try { writeFileSync(DEVPROF_FILE, JSON.stringify({ v: 1, at: Date.now(), clients: DEVPROF }), 'utf8'); } catch { }
}
function devProfLoad() {
  try {
    const o = JSON.parse(readFileSync(DEVPROF_FILE, 'utf8').replace(/^\uFEFF/, ''));
    const src = (o && o.clients) ? o.clients : (o || {});
    let n = 0;
    for (const k of Object.keys(src)) {
      if (!k || k.length > 40) continue;
      const v = src[k];
      if (!v || typeof v !== 'object') continue;
      DEVPROF[k] = {
        step: Math.max(0, Math.min(8, Number(v.step) || 0)),
        fails: 0, okSince: 0, lastStepAt: Number(v.lastStepAt) || 0, lastStepDownAt: Number(v.lastStepDownAt) || 0,
        cap: (v.cap && typeof v.cap === 'object') ? v.cap : null,
        // 2026-11-20：**这两个字段必须保住**。这里是白名单式重建，漏掉就会被静默丢弃 ——
        // 而服务每次更新/重启都会重新 load 一次，等于"带宽上限一到重启就失效"。
        bwCapW: Math.max(0, Number(v.bwCapW) || 0), bwCapAt: Number(v.bwCapAt) || 0,
        // 2026-11-27【写配置的证据计数】：devProfNoteFail 想改 product.config.json 时，要求
        // "跨两次独立故障"（downSessions≥2 且跨度≥5 分钟）。这两个字段必须一起持久化 ——
        // 白名单重建漏掉就会每次重启归零，等于这个门槛永远过不去（配置再也修不回来）。
        downSessions: Math.max(0, Number(v.downSessions) || 0), firstDownAt: Number(v.firstDownAt) || 0,
        at: Number(v.at) || 0, devAt: Number(v.devAt) || 0
      };
      n++;
    }
    if (n) console.log('[devprof] 已恢复 ' + n + ' 台终端的档位记忆（' + DEVPROF_FILE + '）');
  } catch { }
}
devProfLoad();
function devProfEntry(cid) {
  const k = String(cid || '').slice(0, 40);
  if (!k) return null;
  let p = DEVPROF[k];
  if (!p) {
    p = DEVPROF[k] = { step: 0, fails: 0, okSince: 0, lastStepAt: 0, lastStepDownAt: 0, cap: null, at: 0, devAt: 0, downSessions: 0, firstDownAt: 0 };
    // 防无界增长：超过 200 台就丢最久没来过的
    const keys = Object.keys(DEVPROF);
    if (keys.length > 200) {
      keys.sort((a, b) => (DEVPROF[a].at || 0) - (DEVPROF[b].at || 0));
      for (let i = 0; i < keys.length - 200; i++) delete DEVPROF[keys[i]];
    }
  }
  return p;
}
// 屏幕刷新率 → 标准帧率档（P0-B 帧率跟屏）。和页面侧 __devCapStepHz 用**同一套台阶**，
// 否则会出现"页面要 90、服务端按 hz+3 压回 60"的自相矛盾（平板 90Hz 屏的 rAF 实测只有 78Hz）。
function fpsForHz(hz, maxFps) {
  const h = Number(hz) || 60;
  let f = 60;
  if (h >= 100) f = 120; else if (h >= 70) f = 90; else if (h >= 48) f = 60; else f = 30;
  const cap = Number(maxFps) > 0 ? Number(maxFps) : fpsCap;
  return Math.max(30, Math.min(f, cap));
}
// 由页面上报的 devCap 推算"这台终端能吃的最大档"（没有 devCap → null，一切照旧）
function devProfCapFromDevCap(dc, pcMaxW, pcMaxF) {
  try {
    if (!dc || !dc.max || !(Number(dc.max.w) > 0)) return null;
    // 2026-11-17（真机踩到的"莫名变慢"根因之一）：探测偶发不全（实测 App 上报 `max=2560x?@90 hz=0`，
    // 帧率和刷新率都缺）时，下面的 `|| 30` 会把上限算成 30/60 并且**落盘记住**，
    // 于是这台设备从此被压在 60fps（页面"只降不升"就再也回不去）。
    // 现在：探测数据里 fps 和 hz **都没有** → 认为这次探测无效，直接不动既有上限。
    if (!(Number(dc.max.f) > 0) && !(Number(dc.hz) > 0)) return null;
    const maxW = Number(pcMaxW) > 0 ? Number(pcMaxW) : CAPTURE_W;
    const maxF = Number(pcMaxF) > 0 ? Number(pcMaxF) : fpsCap;
    let w = Math.min(Number(dc.max.w) || 1280, maxW);
    // 帧率 = min(设备解码上限, 屏幕刷新台阶, 服务端上限)；解码上限缺失时用服务端上限兜底（不要用 30）
    const _devF = Number(dc.max.f) > 0 ? Number(dc.max.f) : maxF;
    // 2026-11-17（真机踩到的"莫名变慢"第二个根因）：**刷新率没测到时不能拿它封顶**。
    // `fpsForHz(0)` 会回落成 60Hz 档 → 一台能跑 90fps 的平板被记成 60fps 上限并落盘，
    // 之后页面"只降不升"就再也回不到 90/120（实测 App 就是这样被压到 60fps 的）。
    const _hzF = Number(dc.hz) > 0 ? fpsForHz(dc.hz, maxF) : maxF;
    let f = Math.min(_devF, _hzF);
        // 2026-11-19（真机实测 · 90Hz 平板被压在 60fps 的根因）：WebView 里**测不到刷新率**（hz=0），
        // 于是探测把 fps 报成 60；旧代码只在"fps 和 hz 都缺"时才判无效，这种"hz 缺、fps 有但只有 60"
        // 的情况会照单全收 → 上限记成 60 → 之后页面怎么调都回不到 90（"只降不升"）。
        // 规则：hz 没测到，且报上来的 ≤60 → 视为"帧率未知"，用服务端上限兜底（别拿 60 封顶）。
        if (!(Number(dc.hz) > 0) && _devF <= 60) f = maxF;
    w = evenDown(Math.max(640, Math.round(w)));
    // 2026-11-16（保守修正）：WebCodecs 的能力探测并非所有实现都按分辨率查硬件
    // （本机桌面浏览器 9 个候选全部 supported），所以**探测最多把宽度降到 1920**；
    // 1280/1600 这类更低档只由阶梯降级（真失败才降）决定，避免误判把好设备压成低清。
    if (w < 1920 && maxW >= 1920) w = 1920;
    f = Math.max(30, Math.round(f));
    // 2026-11-18（用户定："自动档码率是优化时没做好，现在得改"）：
    // 原来这里写死 `min(20000, w*f*0.12)` —— 等于**把配置架空**：配置 50M，自动档永远只给 20M。
    // 现在：**以配置的 kbps 为准**，公式只在配置没写时兜底。
    // 真跑不动由 ABR（每 5 秒看 gap 降码率）+ 阶梯降档负责 —— 有证据才降，不预先猜。
    const kbps = Math.max(8000, Number(cfgH264.kbps) > 0 ? Number(cfgH264.kbps) : Math.round(w * f * 0.12));
    return { w, h: evenDown(Math.max(360, Math.round(w * CAPTURE_H / CAPTURE_W))), fps: f, kbps };
  } catch { return null; }
}
// 记录/更新"这台终端能吃的最大档"（两个入口都用它：/h264-quality POST 与 /h264-stream-pick）
function devProfNoteCap(cid, devCap) {
  try {
    const id = String(cid || '').slice(0, 40);
    if (!id || !devCap || typeof devCap !== 'object') return;
    const p0 = devProfEntry(id);
    // 2026-11-19（重连死循环）：把"本次上报"单独记下来 —— 它与历史 cap 是两个概念：
    //   cap     = 这台设备**曾经**跑稳过的最高档（记忆，只按证据调整）
    //   lastCap = **这一次**它自己说的能力上限（决策时优先，见 /h264-quality 的压制逻辑）
    try {
      const w0 = Number(devCap.w) || Number((devCap.max || {}).w) || 0;
      const f0 = Number(devCap.fps) || Number((devCap.max || {}).f) || 0;
      if (w0 > 0) { p0.lastCap = { w: w0, fps: f0 || 0, at: Date.now() }; devProfSave(); }
    } catch { }
    return devProfNoteCapInner(id, devCap, p0);
  } catch { }
}

function devProfNoteCapInner(id, devCap, p0) {
  try {
    const k = String(id || '').slice(0, 40);
    if (!k || !devCap || typeof devCap !== 'object' || !devCap.max) return null;
    const e = devProfEntry(k);
    if (!e) return null;
    const cap = devProfCapFromDevCap(devCap, CAPTURE_W, fpsCap);
    if (!cap) return null;
    // 2026-11-18（收敛闭环·步2 · 最后一环）：**实测提升过的上限不能被探测值降回去**。
    // isConfigSupported 偏保守（平板报 1920、实测稳定 2368），而这里每次请求都按探测重算并覆盖
    // → 上一环 devProfNoteOk 刚把上限提到 2368，这里立刻又冲回 1920（本次实测确认，日志里一前一后出现）。
    // 规则：**只升不降**。真要降，走 devProfNoteFail（连续 2 次真没画面）的阶梯降档。
    const _oldW = Number(e.cap && e.cap.w) || 0;
    if (_oldW > (Number(cap.w) || 0) && _oldW <= Number(CAPTURE_W)) {
      e.devAt = Date.now(); e.at = Date.now();
      // 2026-11-19（fps 被永久压在 60 的根因）：这里**提前 return** 了，于是新的帧率上限一起被丢掉 ——
      // 现象：宽度保留实测值（对），但 cap.fps 永远停在 60（错），90Hz 屏从此"怎么调都回不到 90"。
      // 现在：宽度保留实测值，帧率只向上修（与"只升不降"同一口径）。
      try {
        const _fOld = Number(e.cap && e.cap.fps) || 0;
        const _fNew = Number(cap.fps) || 0;
        if (_fNew > _fOld) {
          e.cap.fps = _fNew;
          devProfSave();
          console.log('[devprof] ' + k.slice(0, 24) + ' 帧率上限 ' + _fOld + ' → ' + _fNew + '（宽度仍保留实测 ' + _oldW + '）');
        }
      } catch { }
      try { console.log('[devprof] ' + k.slice(0, 24) + ' 探测报 ' + cap.w + ' 宽，但实测上限已是 ' + _oldW + ' → 保留实测值（不被探测降回）'); } catch { }
      return e.cap;
    }
    const before = JSON.stringify(e.cap || null);
    e.cap = cap; e.devAt = Date.now(); e.at = Date.now();
    devProfSave();
    if (before !== JSON.stringify(cap)) {
      const dm = devCap.max || {};
      console.log('[devprof] ' + k.slice(0, 24) + ' 能力上限 ' + cap.w + 'x' + cap.h + '@' + cap.fps
        + ' ' + cap.kbps + 'kbps（终端探测 max=' + (dm.w || '?') + 'x' + (dm.h || '?') + '@' + (dm.f || '?')
        + ' hz=' + (Number(devCap.hz) | 0) + ' 探测次数=' + (Number(devCap.n) | 0) + '）');
    }
    return cap;
  } catch { return null; }
}
// 这台设备**当前该用的上限** = devCap 推算档，再按阶梯降级往下压。没有记录 → null（照旧）。
// 降档顺序（2026-11-17 P0-B 修正）：**先降帧率，再降分辨率**。
// 原因：帧率跟屏（90/120）是这一轮新放开的，解码器最先扛不住的就是"帧率"而不是"尺寸"，
// 而分辨率掉一档是用户一眼可见的画质损失。所以：
//   step1 = 只把帧率封到 60（宽度不动）→ step2 = 宽度降一档 + 60 → step3 = 30fps → 再继续降宽。
// PLAN 里每项 = [宽度降几档, 帧率上限]。
// 2026-11-17：像素率上限压过 fps 时，把"请求值→实际值"记下来，回包给页面提示用。
let H264_FPS_CLAMP = null;
// 2026-11-17（真机调优）：客户端渲染路径开关。1 = MediaStreamTrackGenerator → <video>（默认，
// GPU 合成、省电）；0 = canvas + rAF 自绘（每拍画最新帧，能精确控节奏，代价是主线程绘制）。
// 做成服务端开关是为了能在**真机 App 里**A/B —— 手机上的 URL 不好带参数，
// 页面每 5 秒会拉一次 /h264-quality，读到 ui.track 变化就自己重启视频通道。
let H264_UI_TRACK = 1;
const DEVPROF_PLAN = [[0, 0], [0, 60], [1, 60], [1, 30], [2, 30], [3, 30], [3, 30], [3, 30], [3, 30]];
function devProfCeiling(cid) {
  const p = DEVPROF[String(cid || '').slice(0, 40)];
  if (!p || !p.cap) return null;
  const cap = p.cap;
  let w = Number(cap.w) > 0 ? Number(cap.w) : 1920;
  let fps = Number(cap.fps) > 0 ? Number(cap.fps) : 60;
  const step = Math.max(0, Math.min(DEVPROF_PLAN.length - 1, Number(p.step) || 0));
  const pl = DEVPROF_PLAN[step];
  const wi = DEVPROF_W_STEPS.indexOf(w);
  if (wi >= 0) {
    w = DEVPROF_W_STEPS[Math.min(DEVPROF_W_STEPS.length - 1, wi + pl[0])];
  } else {
    // 非标准档（例如用户手动选过 1440）：按 0.8 比例缩，别硬套标准档
    for (let i = 0; i < pl[0]; i++) w = evenDown(Math.max(1280, Math.round(w * 0.8)));
  }
  if (pl[1] > 0) fps = Math.min(fps, pl[1]);
  // 2026-11-18（同 devProfCapFromDevCap）：以配置 kbps 为准，公式只作兜底。
  // 2026-11-27【P2-5】：原来恒等于配置 kbps（45563），表达不了"这个分辨率该给多少码率"。
  // 现在取 min(配置, 0.12bpp 应需)，下限 4000 —— 页面据此请求的码率才跟分辨率相关。
  const _cfgKbps2 = Number(cfgH264.kbps) > 0 ? Number(cfgH264.kbps) : 0;
  const _needKbps2 = Math.round(w * fps * 0.12);
  const kbps = Math.max(4000, Math.min(_cfgKbps2 > 0 ? _cfgKbps2 : _needKbps2, _needKbps2));
  // 2026-11-20（带宽维度 · 用户要求"能上也能下、绝对不能影响体验"）：
  // **只在"当前没有任何观众"时**才把带宽上限压进来 —— 因此这条永远不可能在会话中途改宽度
  // （改宽度=重建编码器=黑屏高发区）。运行中的会话行为与改动前完全一致。
  // fail-open：任何异常都退回未压制的 w，等价于"这个机制不存在"。
  try {
    if (!h264AnyViewer()) {
      const bw = bwCapW(cid);
      if (bw > 0 && bw < w) w = bw;
    }
  } catch { }
  return { w, h: evenDown(Math.max(360, Math.round(w * CAPTURE_H / CAPTURE_W))), fps, kbps, step };
}
// 2026-11-19（设备多样 · 解码能力自证）：客户端报"这一路我解不动"时，**只降这台设备的档位记忆**。
// 为什么不复用 devProfNoteFail：那个要连续两次才降一档、语义是"服务端看不到帧"；
// 这里的证据来自客户端自己（连续 5 秒解不出帧），一次就该生效。
// **绝不碰 product.config.json** —— 那会把"一台设备不行"变成"所有设备永久降级"（当天刚修过的教训）。
const DEV_WIDTH_LADDER = [2560, 2432, 2368, 2304, 2048, 1920, 1600, 1440, 1280];

// ── 2026-11-20：带宽维度的宽度上限（"网差就少发点像素"，必须双向、必须有恢复路径）──
// 依据（release-tools\tier-lab.cjs 实测 5Mbps）：
//   1280x800@60 → 输出 46fps、帧超时 p95 30ms、bpp 0.0785
//   2560x1600@120 → 输出 86fps 但 bpp 0.013（马赛克）
//   2560x1600@30  → **只有 2.4fps、超时 1222ms**（保清晰度掉帧是反效果：
//     码率被钉死时降帧率只是把每帧变大，大帧更容易被 96KB 发送队列卡住）
// 三条硬约束（用户明确要求）：
//   ① 只在"没有观众"时生效（见 devProfCeiling）→ 永不重建编码器；
//   ② **双向且自动**：网好就清空，不用等 TTL，也不需要用户手动；
//   ③ fail-open：任何异常 → 等价于没有这个机制（宁可少降，也不能因为机制 bug 把画面搞崩）。
const BWCAP_TTL_MS = 30 * 60 * 1000;   // 兜底过期：万一"网好"没被识别出来，30 分钟后也会自己放开
const BWCAP_FLOOR_W = 1280;            // 再低就真没法看了，到此为止
function bwCapW(cid) {
  try {
    // 2026-11-24【中继链路不算"手机网差"】：走 DERP 中继时 ABR 本来就跑不高（RTT 200ms+、
    // 带宽被中继限速），这时候按"峰值低"去永久降宽等于把中继的锅扣到设备头上。
    // 中继的降档由 relayAutoCap 负责（链路级、直连即恢复），这里直接不参与。
    if (PEER_LINK.kind === 'relay') return 0;
    const p = DEVPROF[String(cid || '').slice(0, 40)];
    if (!p) return 0;
    const w = Number(p.bwCapW) || 0;
    if (!(w > 0)) return 0;
    if (Date.now() - (Number(p.bwCapAt) || 0) > BWCAP_TTL_MS) {
      p.bwCapW = 0; p.bwCapAt = 0;
      try { devProfSave(); } catch { }     // 过期要落盘，否则文件里一直留着一个"看起来还有效"的值
      return 0;
    }
    return w;
  } catch { return 0; }
}
function bwCapNotePinned(cid, peakKbps, fpsIn) {
  try {
    // 同上：中继链路的低峰值不代表设备/手机网络差，不写设备记忆
    if (PEER_LINK.kind === 'relay') {
      try { console.log('[bwcap] 走中继（' + (PEER_LINK.relay || '?') + '）→ 不按带宽降宽（降档交给链路级中继策略）'); } catch { }
      return 0;
    }
    const p = devProfEntry(cid);
    if (!p) { try { console.log('[bwcap] pinned: 没有档案，放弃'); } catch { } return 0; }
    const lim = devProfCeiling(cid);
    const cur = bwCapW(cid) || (lim && Number(lim.w)) || 0;
    if (!(cur > 0)) { try { console.log('[bwcap] pinned: cur=0（没有设备 cap），放弃'); } catch { } return 0; }
    // 2026-11-20：**不能按"降一档"来** —— 宽度阶梯从 2560 下一档是 2432，只小 5%，等于没降。
    // 改成按实测峰值反推：清晰度 bpp = 码率 / (宽 × 高 × 帧率)，取 bpp ≈ 0.05 作保守下限
    // （tier-lab 实测：5M 链路上 1280x800@60 是 0.0785 明显可看；0.05 宁可比实测稍宽一点）。
    const fps = Math.max(24, Number(fpsIn) || 60);
    const px = (Math.max(500, Number(peakKbps) || 0) * 1000) / (fps * 0.05);
    const targetW = Math.min(Math.floor(Math.sqrt(px * (CAPTURE_W / CAPTURE_H))), cur - 1, 2560);
    let next = BWCAP_FLOOR_W;
    for (const t of DEV_WIDTH_LADDER) { if (t <= targetW && t > next) next = t; }
    try { console.log('[bwcap] pinned: cur=' + cur + ' peak=' + Math.round(peakKbps) + ' fps=' + fps + ' targetW=' + targetW + ' → next=' + next); } catch { }
    if (next >= cur || next < BWCAP_FLOOR_W) return cur;   // 已经到底，不再降
    p.bwCapW = next; p.bwCapAt = Date.now();
    devProfSave();
    try {
      console.log('[bwcap] ' + String(cid).slice(0, 24) + ' 整场峰值只有 ' + Math.round(peakKbps) + 'kbps（上限 ' + Math.round(Number(H264_KBPS) || 0) + '）'
        + ' → 下次连接宽度上限 ' + next + '（按 bpp 0.05 @ ' + fps + 'fps 反推；会自动回弹）');
    } catch { }
    return next;
  } catch { return 0; }
}
function bwCapNoteGood(cid) {
  try {
    const p = DEVPROF[String(cid || '').slice(0, 40)];
    if (!p || !(Number(p.bwCapW) > 0)) return;
    p.bwCapW = 0; p.bwCapAt = 0;
    devProfSave();
    try { console.log('[bwcap] ' + String(cid).slice(0, 24) + ' 带宽充足 → 清空宽度上限（恢复满档）'); } catch { }
  } catch { }
}
// 2026-11-20：会话结束时的带宽判定（在这里改，最安全 —— 已经没有人在看，改档位不会重建任何流）。
//   峰值 ≥ 上限 60% → 网好 → 清空（立刻恢复满档）
//   峰值 <  上限 30% → 网差 → 降一档（只在"这次会话确实一次都没跑起来"时才降）
// 中间区间（30%~60%）**什么都不做** —— 不确定就不要动，这是"绝对不影响体验"的底线。
function bwCapSessionEnd(st) {
  try {
    const cid = String((st && st.sessCid) || '').slice(0, 40);
    const arr = (st && Array.isArray(st.samples)) ? st.samples.slice() : [];
    const sustained = arr.length
      ? arr.sort((a, b) => a - b)[Math.floor(arr.length / 2)]
      : (Number(st && st.peak) || 0);
    if (!cid || !(sustained > 0)) {
      try {
        let n = -1; try { n = h264.clients ? (h264.clients.size !== undefined ? h264.clients.size : h264.clients.length) : -1; } catch { }
        if (st && st.startedAt) {
          console.log('[bwcap] 无法判定：cid=' + (cid || '(空)') + ' 中位=' + Math.round(sustained)
            + ' 样本数=' + arr.length + ' clients=' + n);
        }
      } catch { }
      return;
    }
    if (Number(st && st.maxSess) > 1) {
      try {
        console.log('[bwcap] 无法判定：cid=' + cid + ' 本场有 ' + st.maxSess
          + ' 个并发会话（同设备多标签/多客户端）→ 峰值码率不代表链路，不动宽度上限');
      } catch { }
      return;
    }
    // 2026-11-23（**固化陷阱**：修"原生永远回到 1440 就再也上不去"）
    // 原来这里比的是**配置上限**（50M）：自动档在 1440x900@120 的视觉无损上限只有 18662kbps，
    // 于是本场中位码率 ≈18662 < 0.6×50000 又不 < 0.3×50000 → 判"中间区间（不动）"。
    // 而 `[bwcap] pinned` 之前已经把宽度上限压到 1440 → **永远清不掉**（只有 30 分钟 TTL 兜底）。
    // 实测现场：`[bwcap] 请求 2354 宽 → 压到上次这条链路撑不住的 1440`，而同一台机器网页版能跑 2368。
    // 判定口径改成"**相对本次真正被允许的上限**"：自动档 = min(配置, 自动档视觉无损上限)。
    // 真拥塞时 ABR 会掉到地板附近（< 0.3×effCeil），照样能判"网差（降宽）"，这条不放松安全性。
    const hardCeil0 = Math.max(3000, Number(H264_KBPS) || 0);
    let effCeil = hardCeil0;
    try { if (H264_MODE_AUTO) effCeil = Math.max(3000, Math.min(hardCeil0, abrAutoCeiling())); } catch { }
    const ceil = effCeil;
    try {
      console.log('[bwcap] 会话结束 cid=' + cid + ' 中位码率=' + Math.round(sustained) + 'kbps（峰值 ' + Math.round(Number(st && st.peak) || 0)
        + '）上限=' + Math.round(ceil)
        + ' → ' + (sustained >= ceil * 0.6 ? '网好（清空）' : (sustained < ceil * 0.3 ? '网差（降宽）' : '中间区间（不动）')));
    } catch { }
    if (sustained >= ceil * 0.6) bwCapNoteGood(cid);
    else if (sustained < ceil * 0.3) bwCapNotePinned(cid, sustained, Number(H264_FPS) || 60);
    // 2026-11-24【自动档阶梯·用户要求"自动挡尽可能发挥设备上限"】：
    // 干净的一整场（中位码率达到允许上限的 60%）→ 自动档抬一级（下次连接生效，不中途重建）；
    // 上一场拥塞 → 退一级。只在自动档 + 中继生效 —— **手动档绝不改用户的选择**。
    try {
      if (H264_MODE_AUTO && PEER_LINK.kind === 'relay') {
        const clean = sustained >= ceil * 0.6;
        // 2026-11-26【别和"运行中抬档"叠成一场 +2】：本场已经由 h264TierTick 抬过一级的话，
        // 会话结束这一下**不再抬**（否则一场干净会话能连升两级，重建两次、还容易升过头）。
        // 降档不受影响（拥塞该退就退）。
        const _climbedThisSession = !!(
          h264.tierAdvancedAt && (Date.now() - Number(h264.tierAdvancedAt) < 30 * 60 * 1000)
        );
        if (clean && _climbedThisSession) {
          try { console.log('h264: [policy] 上一场跑满，但本场已由「运行中抬档」升过一级 → 不再重复抬档（防一场 +2）'); } catch { }
        } else {
          const before = AUTO_TIER;
          AUTO_TIER = nextTier(AUTO_TIER, clean);
          if (AUTO_TIER !== before) {
            try { saveH264QualityState(); } catch { }
            const s = RELAY_AUTO_LADDER[AUTO_TIER];
            console.log('h264: [policy] 中继自动档' + (clean ? '抬档' : '退档') + '：第 ' + (before + 1) + ' → 第 ' + (AUTO_TIER + 1)
              + ' 级（' + (clean ? '上一场跑满' : '上一场拥塞') + '，下次连接生效；' + (s ? (s.w + 'x?@' + s.fps) : '') + '）');
            try { h264LogEvent('策略: 中继自动档 ' + (before + 1) + '→' + (AUTO_TIER + 1) + ' 级'); } catch { }
          }
        }
      }
    } catch { }
  } catch { }
}
function devProfNoteDecodeFail(cid, failedW) {
  try {
    const p = devProfEntry(cid);
    if (!p) return 0;
    const capW = Number(p.cap && p.cap.w) || 0;
    // 2026-11-19（实测修正）：只降一档常常不够 —— 主路 2560、容差线 2355 时，
    // "降到 2432" 仍然 ≥ 容差线 → 下次还是主路、还是解不动（真机跑出来的）。
    // 规则：按"失败宽度 × 0.85"留出余量，取不超过它的最大档位（最低 1280）。
    const failed = Number(failedW) || capW || 2560;
    const target = Math.max(1280, Math.round(failed * 0.85));
    let next = 1280;
    for (const t of DEV_WIDTH_LADDER) { if (t <= target && t > next) next = t; }
    if (capW > 0 && capW <= next) return capW;   // 记忆已经更低，不动
    p.cap = { w: next, h: Math.round(next * 0.625), fps: Math.min(60, Number(p.cap && p.cap.fps) || 60) };
    p.capAt = Date.now();
    // 30 分钟内不许 devProfNoteOk 再把它抬回失败过的宽度（否则每次启动都撞一次）
    p.noProbeUntil = Date.now() + 30 * 60 * 1000;
    p.probeUp = 0;
    p.capBefore = null;
    try { devProfSave(); } catch { }
    try { console.log('[devprof] ' + String(cid).slice(0, 24) + ' 客户端报「解不动 ' + failedW + ' 宽」→ 只把这台的档位记忆降到 ' + next); } catch { }
    return next;
  } catch { return 0; }
}
function devProfNoteFail(cid, lastFrameMs) {
  // 2026-11-29【手动档超载不记成"设备缺陷"】用户定：手动档 = 尽量跑配置值，是**用户的显式选择**。
  // 现场：把 120fps@2560 拉满 → 连续没帧 → 这里把 step 抬到 1，之后自动档/重规划被永久压一档
  //（`devProfCeiling` 变低），等于"你要的值"被记成了"这台设备不行"。
  // 规则：非自动档时只记日志，不降 step、不动 cap、不改配置；自动档一切照旧（它本来就是系统自己选的档）。
  try {
    if (!H264_MODE_AUTO) {
      if (!h264.__manualFailLogAt || Date.now() - h264.__manualFailLogAt > 60000) {
        h264.__manualFailLogAt = Date.now();
        try {
          console.log('[devprof] 手动档下解码端没画面（最后一次 ' + lastFrameMs + 'ms 无帧）→ 只记日志，'
            + '不降设备记忆、不改配置（手动档是用户显式选择；要降请在面板里改）');
        } catch { }
      }
      return;
    }
  } catch { }
  const p = devProfEntry(cid);
  if (!p) return;
  p.fails = (Number(p.fails) || 0) + 1;
  p.at = Date.now();
  if (p.fails < 2) { devProfSave(); return; }
  p.fails = 0; p.okSince = 0;
  p.step = Math.min(8, (Number(p.step) || 0) + 1);
  p.lastStepDownAt = Date.now();
  // 2026-11-27【跨故障证据计数】：给"要不要动配置文件"用（见下面那段）。只在真的降档时 +1。
  try {
    p.downSessions = (Number(p.downSessions) || 0) + 1;
    if (!Number(p.firstDownAt)) p.firstDownAt = Date.now();
  } catch { }
  // 2026-11-18（S0 验证）：如果这次失败发生在"试探性提档"期间 → 把 cap 回滚到提档前的值。
  // 否则 cap 会永远停在设备跑不动的档位（只加 step 不改 cap，step 自愈后又会撞一次）。
  if (p.probeUp && p.capBefore) {
    try { console.log('[devprof] ' + String(cid).slice(0, 24) + ' 试探失败 → cap 回滚到 ' + p.capBefore.w); } catch { }
    p.cap = { w: Number(p.capBefore.w) || 1280, h: Number(p.capBefore.h) || 800, fps: Number(p.capBefore.fps) || 30 };
    p.probeUp = 0; p.capBefore = null; p.probeUpSince = 0;
  }
  devProfSave();
  const lim = devProfCeiling(cid);
  try {
    console.log('[devprof] ' + String(cid).slice(0, 24) + ' 连续 2 次解码端没画面（最后一次 ' + lastFrameMs + 'ms 无帧）→ 降一档'
      + (lim ? ('：' + lim.w + 'x' + lim.h + '@' + lim.fps + ' ' + lim.kbps + 'kbps') : '') + '（页面下次拉档位时生效）');
  } catch { }
  // 2026-11-18（交接里的已知债）：**配置里的宽度也要跟着降** —— 否则配置文件仍写着解不动的档位，
  // 下次开机还会先撞一次（观感就是'一启动黑一下再恢复'）。只在'配置 > 新天花板'且有证据时才动。
  // 2026-11-27【加证据门槛 + 备份】：原来只要"连续 2 次没帧"就改配置，而那 2 次可能来自同一次瞬时故障
  // （编码器重建 / 熄屏 / HDR 预处理器起流慢 —— h264RescueTick 只要唯一观众 8 秒没帧就调这里）。
  // 一次抖动就把客户配置永久改小，和 AGENTS §6「配置被服务端写回」是同一个坑。
  // 现在要求：**至少 2 次独立降档，且跨度 ≥ 5 分钟**（跨会话证据）；改之前先备份，并把这件事写进事件环。
  try {
    const _lim2 = devProfCeiling(cid);
    const _cw = Number(cfgH264.width) || 0;
    const _episodes = Number(p.downSessions) || 0;
    const _span = Date.now() - (Number(p.firstDownAt) || 0);
    if (_lim2 && Number(_lim2.w) > 0 && _cw > Number(_lim2.w)) {
      if (_episodes < 2 || _span < 5 * 60 * 1000) {
        console.log('[devprof] 配置宽度 ' + _cw + ' > 这台设备上限 ' + _lim2.w
          + '，但证据不足（降档 ' + _episodes + ' 次 / 跨度 ' + Math.round(_span / 1000) + ' 秒）→ **不改配置**，只降设备记忆');
      } else {
        const _j = JSON.parse(readFileSync(CFG_FILE, 'utf8').replace(/^\uFEFF/, ''));
        const _bak = CFG_FILE + '.bak-devprof-' + new Date().toISOString().replace(/[:.]/g, '-');
        try { writeFileSync(_bak, JSON.stringify(_j, null, 4), 'utf8'); } catch { }
        _j.screen = _j.screen || {};
        _j.screen.h264 = _j.screen.h264 || {};
        _j.screen.h264.width = Number(_lim2.w);
        writeFileSync(CFG_FILE, JSON.stringify(_j, null, 4), 'utf8');
        cfgH264.width = Number(_lim2.w);
        cfgH264Seen.width = Number(_lim2.w);
        try { cfgMtime = statSync(CFG_FILE).mtimeMs; } catch { }
        console.log('[devprof] 配置宽度 ' + _cw + ' 超过这台设备上限 ' + _lim2.w + '（跨 ' + _episodes
          + ' 次独立降档、跨度 ' + Math.round(_span / 60000) + ' 分钟）→ 已同步降到配置（备份 ' + String(_bak).split(/[\\/]/).pop() + '）');
        try { h264LogEvent('降档同步配置：width ' + _cw + ' → ' + _lim2.w + '（' + _episodes + ' 次降档/跨度 ' + Math.round(_span / 60000) + ' 分钟）'); } catch { }
      }
    }
  } catch (e) { try { console.log('[devprof] 同步配置宽度失败: ' + String((e && e.message) || e)); } catch { } }
}
function devProfNoteOk(cid) {
  const p = DEVPROF[String(cid || '').slice(0, 40)];
  if (!p) return;
  const now = Date.now();
  // 2026-11-18（收敛闭环·步2 · 关键）：**上限要能向上修正**。
  // 现状：cap 只按页面 devCap 算（isConfigSupported 偏保守），平板报 1920 但实测能稳解 2368
  // → 自动档永远拿不到 2368，只能靠 ?forcew 手动实验（见 AGENTS.md §2）。
  // 规则（保守，只认"用户手动留下的证据"，不做自动试探）：
  //   · 编码器当前实际跑在比 cap.w 更宽、且不超采集宽；
  //   · 已经连续稳定 ≥120 秒（用 p.okSince 判定，第一次进来只记时间）；
  //   · 只升不降（降档走 devProfNoteFail）。
  try {
    const curW = Number(H264_W) || 0;
    const capW = Number(p.cap && p.cap.w) || 0;
    if (curW > capW && capW > 0 && curW <= Number(CAPTURE_W)) {
      // 2026-11-19（防"每次启动都撞一次"）：如果这台设备刚被客户端证过"解不动 curW"，
      // 30 分钟内不要再把它抬回这个宽度 —— 否则每次打开 App 都要黑一下再降回来。
      if (p.noProbeUntil && now < Number(p.noProbeUntil)) { p.capUpSince = 0; return; }
      if (!p.capUpSince) { p.capUpSince = now; }
      else if (now - Number(p.capUpSince) >= 120000) {
        // 2026-11-19（"边界诚实" · 重连死循环的另一半）：这台设备**自己报过**它能吃多少（lastCap），
        // 抬高上限绝不许离它太远（1.25 倍以内；探测偏保守，留点余量）。
        // 事故现场：客户端自报 1920，却因为"进程连了 120 秒"被抬到 2560 → 之后每次重连都要 2560
        // → 解不动 → 断 → 再要 = 无限重连（用户看到的"反复重连"）。
        const _lc = p.lastCap;
        const _limit = _lc && Number(_lc.w) > 0 && (now - Number(_lc.at || 0)) < 30 * 60 * 1000
          ? Math.round(Number(_lc.w) * 1.25) : 0;
        const _cur = _limit > 0 ? Math.min(curW, _limit) : curW;
        if (_cur < curW) {
          try { console.log('[devprof] ' + String(cid).slice(0, 24) + ' 提档被限：现场在跑 ' + curW
            + '，但自报只有 ' + _lc.w + '（允许到 ' + _limit + '）→ 最多记到 ' + _cur); } catch { }
        }
        const oldW = capW;
        const ratio = Number(CAPTURE_W) > 0 ? Number(CAPTURE_H) / Number(CAPTURE_W) : 0.625;
        p.cap = p.cap || {};
        p.cap.w = _cur;
        p.cap.h = Math.round(_cur * ratio);
        p.capUpSince = 0;
        p.at = now;
        try { devProfSave(); } catch { }
        try { console.log('[devprof] ' + String(cid).slice(0, 24) + ' 实测稳定 ≥120s 在 ' + curW + ' 宽（原上限 ' + oldW + '）→ 已把这档记成这台设备的上限（自动档下次就能用上）'); } catch { }
      }
    } else {
      p.capUpSince = 0;   // 掉回低档 / 没跑在更高档 → 重新计时
    }
  } catch { }
  if (!(Number(p.step) > 0)) return;
  if (!p.okSince) { p.okSince = now; return; }
  // 2026-11-18（S0 验证发现 · 重要）：**坏 cap 不会自愈**。
  // 实测：把 cap 注入成 1280 后，宽度被压在 1280 —— 上面那段"实测提升"的条件是
  // `curW > capW`，而宽度正是被 capW 压着的 → **永远不成立 → 死锁**。
  // 所以必须额外给一条"试探性提档"路径：
  //   · step=0（没降过档，说明当前档位是稳的）+ 稳定 ≥120 秒；
  //   · cap 提**一档**（DEVPROF_W_STEPS 里往上一个），并记下 capBefore；
  //   · 如果之后连续 2 次失败，devProfNoteFail 会把 cap 回滚（见那里）。
  // 这样坏记忆最多 2 分钟就开始自己往上爬，而不是永久压死。
  try {
    const capW2 = Number(p.cap && p.cap.w) || 0;
    const curW2 = Number(H264_W) || 0;
    if (capW2 > 0 && curW2 > 0 && curW2 <= capW2 && (Number(p.step) || 0) === 0 && !p.probeUp) {
      if (!p.probeUpSince) { p.probeUpSince = now; }
      else if (now - Number(p.probeUpSince) >= 120000) {
        const idx = DEVPROF_W_STEPS.indexOf(capW2);
        const nextW = idx > 0 ? DEVPROF_W_STEPS[idx - 1] : 0;
        if (nextW && nextW > capW2) {
          p.capBefore = { w: capW2, h: Number(p.cap.h) || 0, fps: Number(p.cap.fps) || 0 };
          p.cap.w = nextW;
          p.cap.h = Math.round(nextW * ((Number(CAPTURE_H) / Number(CAPTURE_W)) || 0.625));
          p.probeUp = 1;
          p.probeUpSince = 0;
          p.okSince = 0;
          devProfSave();
          try { console.log('[devprof] ' + String(cid).slice(0, 24) + ' 试探性提档 ' + capW2 + ' → ' + nextW + '（稳定 120s；若连败 2 次会自动回滚）'); } catch { }
        }
        p.probeUpSince = 0;
      }
    } else {
      p.probeUpSince = 0;
    }
  } catch { }
  if (now - p.okSince < 120000) return;
  // 2026-11-17（防振荡）：刚降过档的 10 分钟内不自动升回 —— 否则"90fps 解不动 → 降 60 → 稳定 → 升 90
  // → 又解不动"会变成每几分钟卡一次的死循环。要升就等用户重新打开页面（页面会重新探测上报）。
  if (p.lastStepDownAt && now - Number(p.lastStepDownAt) < 10 * 60 * 1000) return;
  p.okSince = now;
  p.step = Math.max(0, Number(p.step) - 1);
  devProfSave();
  const lim = devProfCeiling(cid);
  try { console.log('[devprof] ' + String(cid).slice(0, 24) + ' 稳定 120 秒 → 升回一档' + (lim ? ('：' + lim.w + 'x' + lim.h + '@' + lim.fps) : '')); } catch { }
}

// 采集探针：只验证"能不能抓到并编出一帧"，走的是**生产同款过滤器路径**（hwdownload+scale+NvENC），
// 低分辨率（640 宽）跑 3 帧，6 秒硬超时。
// 踩过的坑：一开始写 `-frames:v 1 -f null -` 不带编码器，本机这版 ffmpeg 把 wrapped_avframe 编码器
// 裁掉了，于是 null 输出选不到编码器 → 探针**永远失败** → 所有客户都被判成"采集不可用"。
// 所以这里必须显式指定编码器。
function deviceProbeDdagrab() {
  return new Promise((resolve) => {
    if (!H264_ENABLED) return resolve({ ok: false, why: '清晰模式未启用或缺编码组件' });
    const enc = (H264_ENCODER === 'nvenc')
      ? ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-rc', 'cbr_ld_hq', '-b:v', '2000K']
      : ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-b:v', '2000K'];
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'ddagrab=framerate=30:draw_mouse=0:output_idx=0',
      '-filter_complex', '[0:v]hwdownload,format=bgra,scale=640:-2[v]', '-map', '[v]',
      '-pix_fmt', 'nv12', ...enc, '-frames:v', '3', '-f', 'null', '-'];
    let fin = false;
    let child = null;
    let timer = null;
    const done = (v) => {
      if (fin) return;
      fin = true;
      try { if (timer) clearTimeout(timer); } catch { }
      resolve(v);
    };
    try {
      child = execFile(FFMPEG_EXE, args, { windowsHide: true, timeout: 6000 }, (err, so, se) => {
        if (err) done({ ok: false, why: String((se || err.message || '')).trim().slice(0, 160) || 'ffmpeg 采集失败' });
        else done({ ok: true, why: '' });
      });
    } catch (e) { done({ ok: false, why: String((e && e.message) || e) }); }
    timer = setTimeout(() => {
      try { if (child) child.kill(); } catch { }
      done({ ok: false, why: '采集探针超时（6s）' });
    }, 6500);
    try { timer.unref(); } catch { }
  });
}
// 2026-11-23（A/I 卡误判修复）：把「采集」和「编码」拆成两段独立探测。
// 原实现 deviceProbeDdagrab() 是一条联合链（ddagrab → hwdownload → scale → h264_mf），
// 所以"编码器不可用"会被记成"桌面复制采集不可用"——客户看到的原因因此是错的。
// 现场（纯 AMD/Intel 核显）就卡在这里：采集正常，只是 h264_mf 选不到 MFT。
function deviceProbeCapture() {
  return new Promise((resolve) => {
    if (!H264_ENABLED) return resolve({ ok: false, why: '清晰模式未启用或缺编码组件' });
    // 2026-11-23【严重踩坑，已修】：这里**不能**用 `-f null -`。生产 ffmpeg 是精简版，
    // 没有 wrapped_avframe 编码器 → null 输出自动选编码器必失败 →
    // 所有机器都会被判成"桌面复制采集不可用"（我刚改完就把生产打成了 fallback）。
    // 纯采集验证必须用 rawvideo 编码器输出到 NUL（实测 exit=0），完全不碰 h264_mf/nvenc。
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'ddagrab=framerate=30:draw_mouse=0:output_idx=0',
      '-filter_complex', '[0:v]hwdownload,format=bgra,scale=640:-2[v]', '-map', '[v]',
      '-frames:v', '3', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-y', 'NUL'];
    let fin = false, child = null, timer = null;
    const done = (v) => { if (fin) return; fin = true; try { if (timer) clearTimeout(timer); } catch { } resolve(v); };
    try {
      child = execFile(FFMPEG_EXE, args, { windowsHide: true, timeout: 6000 }, (err, so, se) => {
        if (err) done({ ok: false, why: String((se || err.message || '')).trim().slice(0, 160) || '抓屏失败' });
        else done({ ok: true, why: '' });
      });
    } catch (e) { done({ ok: false, why: String((e && e.message) || e) }); }
    timer = setTimeout(() => { try { if (child) child.kill(); } catch { } done({ ok: false, why: '抓屏探针超时（6s）' }); }, 6500);
    try { timer.unref(); } catch { }
  });
}
function deviceProbeEncode() {
  return new Promise((resolve) => {
    if (!H264_ENABLED) return resolve({ ok: false, why: '清晰模式未启用或缺编码组件' });
    // 合成源，完全不碰桌面复制 —— 只验"这台机器现在能不能编出帧"
    const enc = (H264_ENCODER === 'nvenc')
      ? ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', '-rc', 'cbr_ld_hq', '-b:v', '2000K']
      : ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-b:v', '2000K'];
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'lavfi', '-i', 'color=black:s=640x480:r=30', '-t', '0.5',
      '-pix_fmt', 'nv12', ...enc, '-frames:v', '3', '-f', 'null', '-'];
    let fin = false, child = null, timer = null;
    const done = (v) => { if (fin) return; fin = true; try { if (timer) clearTimeout(timer); } catch { } resolve(v); };
    try {
      child = execFile(FFMPEG_EXE, args, { windowsHide: true, timeout: 12000 }, (err, so, se) => {
        if (err) done({ ok: false, why: String((se || err.message || '')).trim().slice(0, 160) || '编码器探测失败' });
        else done({ ok: true, why: '' });
      });
    } catch (e) { done({ ok: false, why: String((e && e.message) || e) }); }
    timer = setTimeout(() => { try { if (child) child.kill(); } catch { } done({ ok: false, why: '编码探针超时（12s）' }); }, 12500);
    try { timer.unref(); } catch { }
  });
}
// 2026-11-23：上面两个拆分探针取代原来的联合探针；保留本函数只为兼容旧调用点。
async function deviceAudit() {
  try {
    const p = {
      os: process.platform + ' ' + os.release(),
      cores: (os.cpus() || []).length,
      ramGB: Math.round(((os.totalmem() || 0) / 1073741824) * 10) / 10,
      ffmpeg: fileExists(FFMPEG_EXE),
      // 2026-11-23【审查口径修正·系统性问题】：原来只看"探测时说 nvenc 能用"，但**运行时**它会失效
      // （冷却/退出码 4/6、桌面不在 N 卡、HEVC 编不了）。后者才是真实能力 —— 否则审查给 good
      // （上限 2560/60/50M），实际在拿 CPU 软编 2368×1014@60 跑，CPU 打满、连 HTTP 都变慢。
      // h264NativeWanted() 是纯读（含冷却判断），无副作用，可以安全用于审查。
      nvenc: (H264_ENCODER === 'nvenc') && h264NativeWanted(),
      zerocopy: !!H264_ZEROCOPY,
      captureW: CAP_W,
      captureH: CAP_H,
      ddagrab: null
    };
    let level = 0;
    const notes = [];
    if (!p.ffmpeg) {
      level = 2;
      notes.push('缺少编码组件（bin/ffmpeg.exe），清晰模式已停用');
    } else if (!p.nvenc) {
      level = (p.cores > 0 && p.cores < 4) ? 2 : 1;
      notes.push(H264_MF_HW
        ? '本机没有 NVIDIA 硬件编码，已改用 Media Foundation 硬件编码（AMD/Intel）：上限 1920 宽 / 60 fps / 20 Mbps'
        : '没有可用的硬件编码，改用 CPU 软件编码：帧率/码率/分辨率已自动限制');
    }
    if (level < 2) {
      // 2026-11-23：拆成两段 —— 采集与编码分别判定，失败原因各自如实记录。
      const busy = !!(h264 && h264.proc);
      let cap = await deviceProbeCapture();
      // 2026-11-23【审查修复】：DXGI 桌面复制是单消费者 —— capture.exe 正在抓屏时会与
      // 这个探针互抢，偶发 E_ACCESSDENIED 会被误判成"这台机器采集坏了"。
      // 失败就隔 1.2 秒重试一次，两次都失败才算真坏（成本 1.2 秒，只在失败路径上付）。
      if (!cap.ok) {
        await new Promise((r) => setTimeout(r, 1200));
        const cap2 = await deviceProbeCapture();
        if (cap2.ok) cap = cap2;
        else cap = { ok: false, why: (cap.why || '') + (cap2.why ? (' | 重试：' + cap2.why) : '') };
      }
      const enc = await deviceProbeEncode();
      // 2026-11-23【审查修复】：编码器在跑时探针会被 DXGI/NVENC 占用而失败 —— 这时**不能**
      // 把结果写成 false，否则 /clarity-diag 会把"未判定"显示成"采集/编码坏了"。
      // 用 null 表示"本次未判定"，原文仍存在 captureWhy/encodeWhy 里给诊断看。
      p.capture = busy ? null : cap.ok;
      p.encode = busy ? null : enc.ok;
      p.captureWhy = cap.why || '';
      p.encodeWhy = enc.why || '';
      p.ddagrab = busy ? null : cap.ok;
      p.ddagrabWhy = cap.why || '';
      // 2026-11-24【硬件编码判据修正·现场事故】：
      // 以前只有"自研 nvenc 想要"（p.nvenc）才算硬件编码 → 「自研 nvenc 没起来，但 ffmpeg 的
      // h264_nvenc/h264_mf 明明能硬编」的机器（客户 RTX 3070 Ti）被判成"没有可用的硬件编码"，
      // 等级压成 basic（1600 宽/30fps/12M），3070 Ti 白跑、画质白亏。
      // 判据改成：探针**真编出帧**就算"能编码"。
      // 2026-11-25【补一个洞·别把"能出帧"当"硬件编码"】：
      // deviceProbeEncode() 的 mf 分支**不带 -hw_encoding 1**，ffmpeg 会选到系统自带的**软件** MFT
      // （2026-11-25 实测：不带该参数时 MFT name = 'H264 Encoder MFT'（软件），exit=0；带上才选硬件 MFT）。
      // 于是纯软编机器（老核显 / 老卡 / 无硬编）也会被判成"硬件编码可用"、抬到 good
      // （2560 / 240fps / 100M），DEVICE_CAPS[1] 的两档保护（1600@30/12M、1920@60/20M）形同虚设。
      // 现在只有**真硬件**才抬：nvenc 机器（h264_nvenc 本身是硬编），或 H264_MF_HW
      // （启动时用 `-hw_encoding 1` 探通过 = 有 AMD VCN / Intel QuickSync 的硬件 MFT）。
      try {
        // 2026-11-26【混合显卡误判修复·真机事故】：ffmpeg 的 `h264_mf -hw_encoding 1` 探针在 AMD 机器上
        // 会失败，但 **mf-dual 自己的 MFT 探测是成功的**（实测 MFT[0]=AMDh265Encoder）。
        // 原来只认 H264_MF_HW → 混合显卡机器被判成"没有可用的硬件编码"→ 退到 CPU 软编 + 无 HDR tonemap，
        // 用户看到的是"1600×30 又慢 + 画面过曝"。
        // 现在补一条：**桌面在核显 + 我们的 mf-dual 在 → 就是硬件编码**（谁驱动桌面谁编码，AGENTS §9 已定论）。
        let _mfDualHw = false;
        try { _mfDualHw = mfExeOk() && h264AdapterState().optimus === true; } catch { }
        const _hwProven = !busy && enc.ok && (H264_ENCODER === 'nvenc' || H264_MF_HW || _mfDualHw);
        if (level === 1 && _hwProven) {
          level = 0;
          const _ni = notes.findIndex(function (n) { return /没有可用的硬件编码/.test(String(n)); });
          if (_ni >= 0) notes.splice(_ni, 1);
          notes.push('实测硬件编码可用（' + (H264_ENCODER === 'nvenc' ? 'h264_nvenc' : (_mfDualHw ? '混合显卡 → mf-dual 核显硬编' : 'h264_mf -hw_encoding 1')) + ' 能编出帧）→ 等级按 good 处理');
        }
      } catch { }
      // 2026-11-24：顺手探一次 HEVC 真编能力（约 1 秒，异步不阻塞审查结论）
      try { h264HevcEncProbe(); } catch { }
      // 2026-11-11：熄屏/锁屏/刚唤醒时，桌面复制会报 access denied 或直接超时 ——
      // 这是**临时**状态，不是设备能力不足。这种情况绝不降档（以前会永久压成 fallback，
      // 用户的 2560x1600@120 就这么被覆盖掉了）。改成：记一笔、顺手点亮屏幕、稍后重试。
      const transient = !cap.ok && /access denied|denied|not permitted|超时|timeout|挂起/i.test(String(cap.why || ''));
      if (transient) {
        // 2026-11-23【审查修复】：这里**不许**拼 ffmpeg 原文（客户会看到英文报错）。
        // 原文已存在 p.captureWhy，只给 /clarity-diag 与日志用。
        notes.push('抓屏暂时不可用（屏幕关闭/锁屏中）；不降档，点亮屏幕后自动恢复');
        try { wakeDisplay('抓屏暂时不可用'); } catch { }
      } else if (!cap.ok && !busy) {
        level = 2;
        notes.push('桌面复制采集不可用（' + (humanizeEncoderError(cap.why) || '原因未知') + '），清晰模式已自动停用');
      } else if (!cap.ok && busy) {
        notes.push('采集探针被运行中的编码器占用，本次未判定（不降档）');
      } else if (!enc.ok && !busy) {
        // 采集正常、只有编码器不行 —— 纯 AMD/Intel 核显最常见的真因
        level = 2;
        notes.push('视频编码器不可用（' + (humanizeEncoderError(enc.why) || '原因未知') + '），清晰模式已自动停用');
      } else if (!enc.ok && busy) {
        notes.push('编码探针被运行中的编码器占用，本次未判定（不降档）');
      }
    }
    const forced = Number(process.env.PA_DEVICE_LEVEL);
    if (Number.isFinite(forced) && forced >= 0 && forced <= 2) {
      level = Math.round(forced);
      notes.push('PA_DEVICE_LEVEL 指定等级 ' + level);
    }
    DEVICE.at = Date.now();
    DEVICE.done = true;
    DEVICE.level = level;
    DEVICE.name = (level === 0 ? 'good' : (level === 1 ? 'basic' : 'fallback'));
    DEVICE.caps = deviceCapsFor(level);
    DEVICE.probes = p;
    DEVICE.notes = notes;
    try {
      console.log('[device] 审查完成：' + DEVICE.name + ' ' + JSON.stringify({ nvenc: p.nvenc, ffmpeg: p.ffmpeg, ddagrab: p.ddagrab, cores: p.cores, ramGB: p.ramGB })
        + (notes.length ? ' 说明：' + notes.join('；') : ''));
    } catch { }
    deviceApplyCaps();
    if (level >= 2) {
      try { h264MarkUnavailable('设备审查：' + (notes[0] || '这台电脑的采集/编码能力不足')); } catch { }
    }
  } catch (e) {
    DEVICE.at = Date.now();
    DEVICE.done = true;
    DEVICE.level = 0;
    DEVICE.name = 'good';
    DEVICE.caps = deviceCapsFor(0);
    DEVICE.notes = ['设备审查异常，已跳过（按 good 处理）：' + String((e && e.message) || e)];
    try { console.log('[device] ' + DEVICE.notes[0]); } catch { }
  }
}

// 2026-11-08（虚拟机实测后修正）：**不要**用启动探测给清晰模式判死刑 ——
// 锁屏、远程桌面、刚开机时 ddagrab 都会短暂失败，一探就禁用会误伤正常机器（本机复现过）。
// 改成按真实运行结果判定：
//   · ffmpeg 连续 2 次在 2 秒内退出 → 暂不可用（60 秒后自动重试），/h264-status 带原因
//   · 解码到第一帧 → 可用，清掉原因
let H264_CAPABLE = null;              // null=还没结论；true=可用；false=暂不可用
let H264_REASON = '';
let H264_REASON_RAW = '';             // 2026-11-23：给诊断用的原始错误（不展示给客户）
let H264_DISABLED_UNTIL = 0;
// 2026-11-23：ffmpeg 的英文报错不许直接给客户看。现场（1.0.27）客户手机上就显示过
// "清晰模式启动失败：[out#0/mp4@...] Nothing was written into output file..."。
// 这里翻译成一句人话；原文留在 H264_REASON_RAW，只给 /clarity-diag 与日志。
function humanizeEncoderError(raw) {
  const s = String(raw || '');
  if (!s) return '';
  // 安装包不完整（精简 ffmpeg 缺某个编码器）—— 这类错误我们自己的探针也可能撞到。
  // 2026-11-27【第一个匹配不许是良性横幅】：原来这条里带 `wrapped_avframe`，而它是 ffmpeg 对
  // lavfi/滤镜源的**常见横幅行**，几乎任何失败的 stderr 都可能带着它 → 第一匹配命中，把"桌面复制
  // 被拒/驱动异常"等原因统统翻成"请重新安装"，客户照做就是白折腾（和 §9"检查器不许扫正文"同类）。
  // 只认这三类**明确**的组件缺失信号。
  if (/Automatic encoder selection failed|Unknown encoder|Cannot find encoder|Encoder [^ ]* not found/i.test(s)) return '安装包缺少编码组件，请重新安装';
  if (/Nothing was written into output file|received no packets/i.test(s)) return '采集或编码器没有产出画面';
  if (/Error while opening encoder|Could not open encoder/i.test(s)) return '视频编码器初始化失败（这台电脑的显卡编码器不可用）';
  if (/Cannot load nvcuda|OpenEncodeSessionEx|no capable devices|Failed to setup NVENC/i.test(s)) return 'NVIDIA 编码器不可用（驱动或会话问题）';
  if (/Device creation failed|Failed to initialise|Could not create device|d3d11|DXGI|ddagrab/i.test(s)) return '显卡采集设备创建失败（驱动或显示状态异常）';
  if (/access denied|denied|not permitted|Impossible to open the device/i.test(s)) return '桌面复制被拒绝（锁屏 / 远程桌面 / 被其他程序占用）';
  if (/No such file|not found|ENOENT/i.test(s)) return '缺少编码组件';
  return '编码器启动失败';
}
// 2026-11-23【现场定位·编码器事件环】：客户那边"画面不出"时，光看设备审查和探针不够 ——
// 真正要看的是"编码器最近启动了几次、每次为什么退出"。这里存最近 20 条关键事件，
// 由 /clarity-diag 直接展示，客户截图就能看到 nvenc/ffmpeg 的原始失败原因。
const H264_EVENTS = [];
function h264LogEvent(s) {
  try {
    H264_EVENTS.push({ t: Date.now(), s: String(s || '').slice(0, 200) });
    while (H264_EVENTS.length > 20) H264_EVENTS.shift();
  } catch { }
}
function h264MarkUnavailable(reason, raw) {
  H264_CAPABLE = false;
  H264_REASON_RAW = String(raw || '');
  if (reason) {
    H264_REASON = reason;
  } else {
    const h = humanizeEncoderError(raw);
    H264_REASON = '清晰模式启动失败：' + (h || '这台电脑的采集或编码器暂时不可用') + '，60 秒后自动重试';
  }
  H264_DISABLED_UNTIL = Date.now() + 60 * 1000;
  try { h264LogEvent('不可用: ' + H264_REASON + (H264_REASON_RAW ? (' | 原文: ' + String(H264_REASON_RAW).slice(0, 120)) : '')); } catch { }
  console.log('h264: 暂不可用 -> ' + H264_REASON + (H264_REASON_RAW ? ('（原始：' + String(H264_REASON_RAW).slice(0, 160) + '）') : ''));
}
function h264MarkAvailable() {
  if (H264_CAPABLE === false) console.log('h264: 已恢复可用');
  h264.lastError = '';   // 2026-11-08：恢复后清掉旧错误，否则界面会一直显示上一次的失败
  H264_CAPABLE = true;
  H264_REASON = '';
  H264_REASON_RAW = '';
  H264_DISABLED_UNTIL = 0;
  // 2026-11-10（1.0.21）：设备审查可能误判（探针那一刻采集被占用/锁屏/远程桌面）。
  // 只要真实出过帧，就说明采集+编码确实能用 —— 把等级修正回来，别让客户一直被压在 30fps。
  // 只修等级，不主动调高已经生效的画质（那是用户的选择），所以观感不会被突然改变。
  try {
    if (DEVICE && DEVICE.level >= 2) {
      const oldCaps = DEVICE.caps || {};
      const lv = (H264_ENCODER === 'nvenc') ? 0 : 1;
      DEVICE.level = lv;
      DEVICE.name = (lv === 0 ? 'good' : 'basic');
      DEVICE.caps = deviceCapsFor(lv);
      DEVICE.notes = (DEVICE.notes || []).concat(['实际出帧成功，采集判定已自动修正为 ' + DEVICE.name]);
      // 2026-11-10：把误判时压低的画质还回去 —— 只还"还没被用户/页面改过"的字段
      // （当前值仍等于我们强制写进去的那个值才还原，避免覆盖用户的选择）。
      // 注意：还原的上界必须是**自愈后的新设备上限** DEVICE.caps，不是配置上限 ——
      // 无硬件编码的机器自愈目标是 basic(30fps/12Mbps/1600 宽)，用配置上限(240/100000)
      // 会把它还原成 90fps/50Mbps 软编，正好是设备审查要阻止的事（审查员验出来的）。
      const nc = DEVICE.caps || deviceCapsFor(lv);
      const cl = DEVICE.clamped;
      let restored = false;
      try {
        if (cl) {
          if (cl.fps !== undefined && H264_FPS === oldCaps.maxFps) { H264_FPS = Math.min(nc.maxFps, cl.fps); restored = true; }
          if (cl.kbps !== undefined && H264_KBPS === oldCaps.maxKbps) { H264_KBPS = Math.min(nc.maxKbps, cl.kbps); restored = true; }
          if (cl.width !== undefined && H264_W === oldCaps.maxWidth) {
            H264_W = evenDown(Math.min(nc.maxWidth, cl.width));
            H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
            restored = true;
          }
          DEVICE.clamped = null;
        }
      } catch { }
      console.log('[device] 实际出帧成功：设备等级从 fallback 修正为 ' + DEVICE.name
        + (restored ? ('，画质已恢复为 ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps') : ''));
    }
  } catch { }
}
function h264TemporarilyUnavailable() { return H264_DISABLED_UNTIL > Date.now(); }

const h264 = {
  proc: null,
  init: null,
  pending: Buffer.alloc(0),
  clients: new Set(),
  bytes: 0,
  frames: 0,
  stopTimer: null,
  lastError: '',
  startedAt: 0,
  killPending: false,
  startQueued: false
};

// 2026-11-17（两路）：只有真的有人在看第二路，才让编码器编第二路（省 GPU/带宽）。
// 有人连上/断开时调用 —— 状态变化才发命令，避免刷屏。
function h264SyncDualDemand() {
  try {
    if (!h264.proc || !h264.proc.__native || !h264.proc.stdin) return;
    if (!h264.dualMode) return;
    let want2 = false;
    for (const ws of h264.clients) { if (ws.__stream === 2) { want2 = true; break; } }
    if (h264.s2Demand === want2) return;
    h264.s2Demand = want2;
    h264.proc.stdin.write(want2 ? '{"s2on":1}\n' : '{"s2on":0}\n');
    console.log('h264: [native] 第二路需求 ' + (want2 ? '有（恢复编码）' : '无（暂停编码）'));
  } catch { }
}

function h264SendInit(ws) {
  // 2026-11-17（两路）：每台设备只该收到自己那一路的 init（hvcC/分辨率都不同）
  const __want = (ws && ws.__stream === 2) ? 2 : 1;
  const ii = (h264.dualInit && h264.dualInit[__want]) || h264.initInfo;
  if (!ii || !ws) return;
  // 2026-11-21（「点重试 HEVC 一点反应都没有」）：页面要的是 HEVC 却只能给 avc1 时，
  // 必须把"想要什么/为什么没给"一起发下去，否则页面只能静默接受 avc1，用户看到的就是没反应。
  let __wantCodec = '';
  try { __wantCodec = String(ws.__wantCodec || ''); } catch { __wantCodec = ''; }
  const __kind = String(ii.kind || 'h264');
  let __why = '';
  if (__wantCodec === 'hevc' && __kind === 'hevc') {
    // 切换成功：清掉失败冷却与原因
    h264.codecSwitchFailAt = 0; h264.codecSwitchWhy = ''; h264.codecSwitchTried = false;
  } else if (__wantCodec === 'hevc' && __kind !== 'hevc') {
    __why = String(h264.codecSwitchWhy || (H264_CODEC_CFG !== 'hevc' ? 'config-h264' : (!HEVC_AVAIL ? 'no-hevc' : 'encoder-h264')));
    // 真的试过切换、但编码器起来还是 H.264 → 记 10 分钟冷却，别每次重连都重启一遍编码器（避免重连风暴）
    if (!h264.codecSwitchWhy && h264.codecSwitchTried) {
      __why = 'encoder-h264';
      h264.codecSwitchWhy = 'encoder-h264';
      h264.codecSwitchFailAt = Date.now();
      h264.codecSwitchTried = false;
      try { console.log('h264: 切 HEVC 后编码器仍是 H.264 → 10 分钟内不再自动切（页面会显示原因）'); } catch { }
    }
  }
  try {
    const desc = ii.hvcC || ii.avcC;
    ws.send(JSON.stringify({
      type: 'h264-init',
      codec: ii.codec,
      kind: __kind,
      want: __wantCodec,
      why: __why,
      description: desc ? desc.toString('base64') : '',
      timescale: ii.timescale,
      width: ii.width,
      height: ii.height
    }));
    // 2026-11-23：标记"这条连接已拿到 init" —— 给切 codec 的 3 秒兜底判断用（见 attachH264Ws）
    try { ws.__gotInit = 1; } catch { }
  } catch { }
}
// ---- fMP4 解析：取出 avcC 与每帧数据，直接发给 WebCodecs 解码（不用 MSE）----
function mp4Boxes(buf, start, end) {
  const out = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    let header = 8;
    if (size === 1) { if (off + 16 > end) break; size = Number(buf.readBigUInt64BE(off + 8)); header = 16; }
    else if (size === 0) { size = end - off; }
    if (size < header || off + size > end) break;
    out.push({ type, start: off, end: off + size, size, header });
    off += size;
  }
  return out;
}

function h264ParseMoov(buf) {
  // 找 moov → trak → mdia → minf → stbl → stsd → avc1/hvc1 → avcC/hvcC，以及 mdhd timescale
  // 2026-11-12 HEVC P1：HEVC 的 sample entry 是 hvc1（ffmpeg -tag:v hvc1）或 hev1；
  // 结构位置与 avc1 完全一样（VisualSampleEntry 固定 78 字节后才挂子 box）。
  let avcC = null, hvcC = null, sampleEntry = '', timescale = 1000, width = 0, height = 0;
  for (const moov of mp4Boxes(buf, 0, buf.length)) {
    if (moov.type !== 'moov') continue;
    for (const trak of mp4Boxes(buf, moov.start + moov.header, moov.end)) {
      if (trak.type !== 'trak') continue;
      for (const mdia of mp4Boxes(buf, trak.start + trak.header, trak.end)) {
        if (mdia.type !== 'mdia') continue;
        for (const child of mp4Boxes(buf, mdia.start + mdia.header, mdia.end)) {
          if (child.type === 'mdhd') {
            const p = child.start + child.header + 4;   // version/flags
            const ver = buf[child.start + child.header];
            timescale = ver === 1 ? buf.readUInt32BE(p + 16) : buf.readUInt32BE(p + 8);
          }
          if (child.type !== 'minf') continue;
          for (const minf of mp4Boxes(buf, child.start + child.header, child.end)) {
            if (minf.type !== 'stbl') continue;
            for (const stbl of mp4Boxes(buf, minf.start + minf.header, minf.end)) {
              if (stbl.type !== 'stsd') continue;
              for (const stsd of mp4Boxes(buf, stbl.start + stbl.header + 8, stbl.end)) {
                if (stsd.type !== 'avc1' && stsd.type !== 'hvc1' && stsd.type !== 'hev1') continue;
                sampleEntry = stsd.type;
                const w = buf.readUInt16BE(stsd.start + 32), h = buf.readUInt16BE(stsd.start + 34);
                if (w) width = w;
                if (h) height = h;
                for (const c of mp4Boxes(buf, stsd.start + stsd.header + 78, stsd.end)) {
                  if (c.type === 'avcC') avcC = Buffer.from(buf.subarray(c.start + c.header, c.end));
                  else if (c.type === 'hvcC') hvcC = Buffer.from(buf.subarray(c.start + c.header, c.end));
                }
              }
            }
          }
        }
      }
    }
  }
  return { avcC, hvcC, sampleEntry, timescale, width, height };
}

function h264CodecString(avcC) {
  if (!avcC || avcC.length < 4) return 'avc1.4D4032';
  const hex = (n) => n.toString(16).padStart(2, '0').toUpperCase();
  return 'avc1.' + hex(avcC[1]) + hex(avcC[2]) + hex(avcC[3]);
}

// ---- HEVC 辅助（2026-11-12 P1）---------------------------------------------
// hvcC = HEVCDecoderConfigurationRecord（ISO/IEC 14496-15 §8.3.3.1）。
// 解析出 VPS/SPS/PPS 三组参数集，并推出 WebCodecs 需要的 codec 字符串
// （RFC 6381：hvc1.<profile_space><profile_idc>.<compat_flags>.<tier><level>[.<constraint>]）。
function hevcHvcCInfo(rec) {
  if (!rec || rec.length < 23) return null;
  const out = {
    profile: rec[1] & 0x1f,
    tier: (rec[1] >> 5) & 1,
    level: rec[12],
    arrays: [],
    vps: [], sps: [], pps: [],
  };
  let o = 23;
  const numArrays = rec[22];
  for (let a = 0; a < numArrays; a++) {
    if (o + 3 > rec.length) break;
    const nalType = rec[o] & 0x3f; o += 1;
    const num = rec.readUInt16BE(o); o += 2;
    const list = [];
    for (let i = 0; i < num; i++) {
      if (o + 2 > rec.length) break;
      const l = rec.readUInt16BE(o); o += 2;
      if (l <= 0 || o + l > rec.length) break;
      list.push(Buffer.from(rec.subarray(o, o + l))); o += l;
    }
    out.arrays.push({ nalType, list });
    if (nalType === 32) out.vps = list;
    else if (nalType === 33) out.sps = list;
    else if (nalType === 34) out.pps = list;
  }
  return out;
}

function hevcRev32(v) {
  let r = 0;
  for (let i = 0; i < 32; i++) { r = (r << 1) | ((v >>> i) & 1); }
  return r >>> 0;
}

function hevcCodecString(rec) {
  const info = hevcHvcCInfo(rec);
  if (!info) return 'hvc1.1.6.L120.90';
  const space = ['', 'A', 'B', 'C'][(rec[1] >> 6) & 3] || '';
  const compat = hevcRev32(rec.readUInt32BE(2)).toString(16).toUpperCase();
  const tier = info.tier ? 'H' : 'L';
  let s = 'hvc1.' + space + info.profile + '.' + compat + '.' + tier + info.level;
  // 约束字节（general_constraint_indicator_flags，6 字节）：去掉尾部 0，非空才拼
  const cons = rec.subarray(6, 12);
  let end = cons.length;
  while (end > 0 && cons[end - 1] === 0) end--;
  if (end > 0) s += '.' + cons.subarray(0, end).toString('hex').toUpperCase();
  return s;
}

// HEVC NAL 头 2 字节：type = (b>>1)&0x3f；IRAP = 16~21（19/20 是 IDR）
function hevcNalType(b) { return (b >> 1) & 0x3f; }
function hevcIsIrap(t) { return t >= 16 && t <= 21; }

function h264ExtractSamples(moof, mdat, kind) {
  // 逐帧切 mdat（ffmpeg 单流样本是连续的；不依赖 base_data_offset）
  const isHevc = kind === 'hevc';
  const out = [];
  for (const t of mp4Boxes(moof, 0, moof.length)) {
    if (t.type !== 'moof') continue;
    for (const traf of mp4Boxes(moof, t.start + t.header, t.end)) {
      if (traf.type !== 'traf') continue;
      let defSize = 0;
      const truns = [];
      for (const g of mp4Boxes(moof, traf.start + traf.header, traf.end)) {
        if (g.type === 'tfhd') {
          const flags = moof.readUInt32BE(g.start + 8) & 0xffffff;
          let q = g.start + 16;   // version/flags(4) + track_id(4)
          if (flags & 0x1) q += 8;
          if (flags & 0x2) q += 4;
          if (flags & 0x8) q += 4;
          if (flags & 0x10) { defSize = moof.readUInt32BE(q); }
        } else if (g.type === 'trun') {
          truns.push(g);
        }
      }
      const mdatPayload = mdat.subarray(8);
      let off = 0;
      for (const g of truns) {
        const flags = moof.readUInt32BE(g.start + 8) & 0xffffff;
        let q = g.start + 12;
        const count = moof.readUInt32BE(q); q += 4;
        if (flags & 0x1) q += 4;      // data_offset（这里不用）
        let firstFlags = 0;
        if (flags & 0x4) { firstFlags = moof.readUInt32BE(q); q += 4; }
        const hasDur = !!(flags & 0x100), hasSize = !!(flags & 0x200), hasFlags = !!(flags & 0x400), hasCto = !!(flags & 0x800);
        for (let i = 0; i < count; i++) {
          if (hasDur) q += 4;
          const size = hasSize ? (q += 4, moof.readUInt32BE(q - 4)) : defSize;
          let sflags = firstFlags;
          if (hasFlags) { sflags = moof.readUInt32BE(q); q += 4; }
          if (hasCto) q += 4;
          const data = mdatPayload.subarray(off, off + size);
          off += size;
          // 判断关键帧：sample flags 的 sync 位，或扫 NAL。
          // 2026-11-12 实测（ffmpeg 8.1.3 + hevc_nvenc + intra-refresh）：trun 的 sync 位**一直是 0**，
          // HEVC 关键帧只能靠 NAL 类型判断（16~21），跟 H.264 的 IDR(5) 一个道理。
          let key = !!(sflags & 0x10000);
          if (!key) {
            for (let k = 0; k + 4 <= data.length;) {
              const len = data.readUInt32BE(k);
              if (len <= 0 || k + 4 + len > data.length) break;
              if (isHevc) {
                if (len < 2) break;
                if (hevcIsIrap(hevcNalType(data[k + 4]))) { key = true; break; }
              } else if ((data[k + 4] & 0x1f) === 5) { key = true; break; }
              k += 4 + len;
            }
          }
          out.push({ key, data });
        }
      }
    }
  }
  return out;
}
// 2026-11-17（花屏根因）：WS 发送侧原来 `bufferedAmount > 1MB` 就 **静默丢帧**——
// 丢掉的还是 P 帧，后面的帧全缺参考帧，接收端从这一帧起一直花屏到下一个关键帧（原来是 0.5 秒一个，
// 现在关键帧改成 2 秒，更不能这么丢）。而且 1MB 这个阈值本身就意味着"先攒 1MB 延迟再丢"。
// 现在的规则（和 WebRTC 那条路 2026-11-21 定下的"丢帧必须让侧车等关键帧"一致）：
//   ① 阈值降到 256KB（约 80ms 的排队）；
//   ② 一旦丢帧，这一路进入 **gap 状态**：后续 delta 帧全部不发，只等关键帧；
//   ③ 同时（限频 400ms）让编码器立刻吐一个 IDR，别让用户等满一个 GOP；
//   ④ 关键帧允许穿过阈值（否则"缓冲高 → 不发达标关键帧 → 又要再等一个 GOP"会锁死）；
//   ⑤ 计数进 /h264-status 的 wsDrops / wsGaps，以后能直接看还发不发生。
// 2026-11-17（延迟优先·实测重估）：256KB → 96KB。
// 现场数据：这条链路的单程约 7ms（Wi-Fi 唤醒是主项，隧道只占很小一部分；实测"局域网直连 18ms"
// 反而比"Tailscale 常热通道 13ms"更慢，因为新建连接要等射频唤醒）。
// 既然如此，**延迟的敌人是排队而不是带宽**：256KB 在 13Mbps 下能堆 157ms 的陈旧帧，
// 而客户端永远只显示"最新一帧"——堆着只会让每次触摸的回应晚半拍。
// 96KB ≈ 58ms 上限，超了就走既有的 gap 机制（整帧丢弃 + 等关键帧），画面不会花。
const H264_WS_HIGH = (() => {
  try { const v = Number(cfgH264 && cfgH264.wsHighBytes); return (v >= 16384 && v <= 1048576) ? Math.round(v) : 96 * 1024; }
  catch { return 96 * 1024; }
})();
// 2026-11-21（实测：App 退到后台/通知栏后面时 WebView 被系统节流 → 不读 socket →
// 发送队列塞满 → 每一帧都触发 gap → ABR 被压到地板 2000，用户切回来时画面又花又慢，
// 恢复要 30 秒级。现场数据：abr=2000、gaps1=234、60 丢/秒）。
// 低水位 = 恢复阈值；暂停中不计 gap、不发帧，让 ABR 保持干净。
const H264_WS_LOW = Math.max(8192, Math.round(H264_WS_HIGH * 0.2));
let h264WsPausedCount = 0;    // 判定为"客户端暂停/被节流"的次数
let h264WsPausedNow = 0;      // 当前处于暂停态的观众数
let h264WsDropCount = 0;      // 因为客户端跟不上而丢掉的帧数
let h264WsGapCount = 0;       // 触发 gap（进入"等关键帧"）的次数（总数，保留给 /h264-status）
// 2026-11-19：**gap 要按流分开计**。以前只有一个全局计数，第二路的设备一卡，
// 主路的 ABR 会跟着降码率 —— 这正是"第二路影响主路"的耦合点。
let h264WsGap1 = 0;           // 主路（stream=1）的 gap 次数
// 2026-11-27【重连风暴熔断的常量】：日志/注释必须从这里派生。
// 历史坑：2026-11-21 把"3 次/90 秒"调成"4 次/60 秒"、禁升 3 分钟之后，日志仍写
// "90 秒内重连 4 次 / 10 分钟内不许再升" → 看日志的人会算错阈值，照注释改代码也会错。
const LOOPBREAK_WINDOW_MS = 60000;    // 多久内数重连次数
const LOOPBREAK_MAX = 4;              // 几次算"风暴"
const LOOPBREAK_BAN_MS = 180000;      // 禁升多久（稳定 60 秒会提前解除）
const LOOPBREAK_WIN_S = Math.round(LOOPBREAK_WINDOW_MS / 1000);
const LOOPBREAK_BAN_S = Math.round(LOOPBREAK_BAN_MS / 1000);
// 2026-11-21（用户实测「切网恢复后 0.5 秒正常、接着 2 秒走调」）：
// 观众全部走光时 ABR 会被 reset；重连后从 70%（比如 21Mbps）重新起步 → 刚恢复的链路立刻被打崩，
// 服务端成批丢音频块（实测一次 250 块 ≈ 2.5 秒）→ 客户端不停 reset/裁样 → 听感就是「走调」。
// 所以记住 5 分钟内收敛到的码率，重连直接沿用（不再重新撞一次）。
let abrKeepKbps = 0, abrKeepAt = 0;
let h264WsGap2 = 0;           // 第二路（stream=2）的 gap 次数
let h264WsKeyReqAt = 0;       // 上次向编码器请求 IDR 的时刻（限频用）

// 2026-11-21（用户实测「画面恢复后声音走调 2 秒」）：**音频是链路的哨兵** —— 视频能把
// 96KB 发送队列堆满，音频只要 1.5Mbps 都过不去就说明链路真的满了。原来要等 ABR 的 5 秒窗口
// 才反应，这 5 秒里服务端会成批丢音频块（实测一次 250 块 ≈ 2.5 秒）→ 客户端不停 reset = 走调。
// 这里加一条**独立的 1 秒紧急通道**：一个窗口内音频块被丢 ≥5 个 → 立刻压 30%（限流 2 秒一次）。
let abrSosAt = 0, abrAudioSeen = 0;
try {
  setInterval(function () {
    try {
      if (!h264.proc || !h264.proc.__native) { abrAudioSeen = audioDropChunks; return; }
      if (!h264AnyViewer()) { abrAudioSeen = audioDropChunks; return; }
      const dA = Math.max(0, audioDropChunks - abrAudioSeen);
      abrAudioSeen = audioDropChunks;
      if (dA < 5) return;
      const nowS = Date.now();
      if (nowS - abrSosAt < 2000) return;
      abrSosAt = nowS;
      const ceilS = Math.max(3000, Number(H264_KBPS) || 0);
      const floorS = Math.max(2000, Math.min(4000, Math.round(ceilS * 0.1)));
      const curS = Math.max(floorS, Number(ABR.kbps) || ceilS);
      const nextS = Math.max(floorS, Math.round(curS * 0.7));
      if (nextS >= curS) return;
      ABR.kbps = nextS; ABR.soft = nextS; ABR.softAt = nowS;
      if (h264.proc.__mf) {
        /* mf-dual 不认热改，只记录 */
      } else {
        try { h264.proc.stdin.write(JSON.stringify({ kbps: nextS, fps: H264_FPS }) + "\n"); } catch (e) { }
      }
      try { console.log("h264: [abr] 音频成批被丢（1 秒内 " + dA + " 块）→ 紧急压到 " + nextS + "kbps"); } catch (e) { }
    } catch (e) { }
  }, 1000);
} catch (e) { }

// 2026-11-21（局域网模式验证发现的真 bug）：/offline/on|off 原来在**响应后 800ms 就 process.exit()**，
// 而防火墙提权（UAC + Start-Process）需要 1~3 秒才真正起来 —— 服务一退出，那条提权链就被收走了，
// 结果"开关打开了、配置写对了、端口也监听了，但防火墙规则一直没放行"（真机实测：allowLan=none、
// 拒绝局域网 8660 仍 Enabled=True，手机就连不上）。
// 修法：端点只写一个"待办标记"，由**重启后长驻的服务**在启动时执行提权 —— 那时候进程不会被收。
const FW_PENDING = join(HERE, "firewall-pending.json");
// 2026-11-21 实测（第二轮）：改成启动时执行后，标记被消费、日志也打了，但**规则仍然没变** ——
// 说明从这个服务进程（计划任务 RunLevel=Limited）里 `-Verb RunAs` 提权拿不到可用的桌面/被收走。
// 正解（待 1.0.28）：安装时注册一个 RunLevel=Highest 的计划任务（安装器本来就是提权的），
// 运行期 /offline/on|off 只 `schtasks /run` 触发它 —— 用户永远不用点 UAC。下面的提权分支保留作兜底。
function fwWritePending(action) {
  try {
    writeFileSync(FW_PENDING, JSON.stringify({ action: String(action), at: Date.now() }), "utf8");
    return true;
  } catch (e) { try { console.log("screen-server: [fw] 写待办失败 " + String(e && e.message || e)); } catch { } return false; }
}
function fwRunPending() {
  try {
    if (!fileExists(FW_PENDING)) return;
    const rec = JSON.parse(String(readFileSync(FW_PENDING, "utf8") || "{}").replace(/^\uFEFF/, ""));
    const action = rec && rec.action === "off" ? "off" : "on";
    const fresh = rec && Number(rec.at) > 0 && (Date.now() - Number(rec.at)) < 600000;   // 10 分钟内有效
    // 2026-11-21：**不要在这里删标记** —— 真正执行动作的是计划任务里的 firewall-apply.ps1，
    // 它读完再删。服务端先删会让任务看到 no pending file（实测踩到）。
    if (!fresh) { try { unlinkSync(FW_PENDING); } catch { } try { console.log("screen-server: [fw] 待办已过期，忽略（action=" + action + "）"); } catch { } return; }
    const fw = join(HERE, "offline-firewall.ps1");
    if (!fileExists(fw)) { try { console.log("screen-server: [fw] offline-firewall.ps1 不存在，跳过"); } catch { } return; }
    // 2026-11-21（真机实测）：优先用安装时注册的「最高权限」计划任务 —— 服务进程里提权拿不到桌面，
    // 那条路从来就没成功过。任务名由安装器写在 firewall-task.txt（品牌名被 scrub 也不影响）。
    try {
      const taskFile = join(HERE, "firewall-task.txt");
      let taskName = "";
      try { if (fileExists(taskFile)) taskName = String(readFileSync(taskFile, "utf8") || "").replace(/^\uFEFF/, "").trim(); } catch { }
      if (taskName) {
        const sch = "C:\\Windows\\System32\\schtasks.exe";
        spawn(sch, ["/run", "/tn", taskName], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        try { console.log("screen-server: [fw] 已用计划任务触发防火墙放行（" + taskName + "，无需 UAC）"); } catch { }
        return;
      }
    } catch (e) { try { console.log("screen-server: [fw] 计划任务触发失败 " + String(e && e.message || e)); } catch { } }
    const psExe = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";
    // 数组形式传参，避免把长路径+参数拼成字符串时的引号地狱
    const inner = "Start-Process -FilePath '" + psExe + "' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','" + fw + "','-Action','" + action + "') -Verb RunAs -WindowStyle Hidden";
    spawn(psExe, ["-NoProfile", "-Command", inner], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    try { console.log("screen-server: [fw] 启动时补做防火墙放行（-Action " + action + "；若弹 UAC 请点「是」）"); } catch { }
  } catch (e) { try { console.log("screen-server: [fw] 待办执行失败 " + String(e && e.message || e)); } catch { } }
}
function h264WsNeedKey(ws) {
  try {
    const now = Date.now();
    if (now - h264WsKeyReqAt < 400) return;
    h264WsKeyReqAt = now;
    if (h264.proc && h264.proc.__native && h264.proc.stdin) {
      const which = (h264.dualMode && ws.__stream === 2) ? 2 : 1;
      h264.proc.stdin.write('{"key":' + which + '}\n');
    }
    // ffmpeg 路径没有 stdin 关键帧请求（它的 GOP/irMs 自己管）：不做，靠原生编码器的按需 IDR。
  } catch { }
}
// 2026-11-22 深夜：高水位自适应。固定 96KB 在 2560×1600@120 / 50M 下只够放 ~1.8 帧，
// 一有突发就 gap + 等关键帧（实测 wsDrops 涨到 2.6 万）。按"3 帧的字节数"取，夹在 96~320KB。
function h264WsHighNow() {
  try {
    const fps = Math.max(15, Number(H264_FPS) || 60);
    const kbps = Math.max(2000, Number(ABR && ABR.kbps ? ABR.kbps : H264_KBPS) || 20000);
    const per = (kbps * 1000 / 8) / fps;        // 平均每帧字节
    // 2026-11-23【低延迟·高 RTT 链路】：客户实测 rtt=3808ms。这种链路下按"3 帧字节"排队
    // 等于几百毫秒~秒级的交付延迟（手感：鼠标动了半天才动）。
    // rtt > 800ms 时把高水位压到 64KB（宁可丢帧也少排队），并让 ABR 更快看见拥塞。
    const _rtt = (Date.now() - (Number(h264.clientRttAt) || 0) < 30000) ? (Number(h264.clientRtt) || 0) : 0;
    // 2026-11-24：走中继（DERP）也要按"高延迟链路"对待 —— 中继的 rtt 经常只有 200~400ms，
    // 但它有抖动/排队，按 3 帧字节排队会让"全屏/最小化"这种突变明显迟到。同样压到 64KB。
    const _slowLink = (_rtt > 800) || (PEER_LINK.kind === 'relay');
    const _hiCap = _slowLink ? 64 * 1024 : 320 * 1024;
    const _hiFloor = _slowLink ? 32 * 1024 : 96 * 1024;
    // 2026-11-29【已回退】曾把水位抬到"放得下一个关键帧"（keyMax×1.25）——真机复测反而更糟
    // （录屏峰-峰 9.2% → 56%，抽帧看到的是**整块画面重影/半帧**，不是编码发软）。
    // 结论：关键帧不是被队列/单帧上限压坏的，而是**它本身解码/合成太重**，放大它只会更糟。
    // 关键帧体积只保留做计量（h264.keyMaxBytes → /h264-status），不再参与预算。
    return Math.min(_hiCap, Math.max(_hiFloor, Math.round(per * 3)));
  } catch { return 96 * 1024; }
}
function h264SendFrame(ws, tsUs, key, data) {
  // 2026-11-24【单帧上限·B 的计量】：记录本场最大单帧字节，供 /h264-status 与验收使用
  try {
    const _n = (data && (data.length || data.byteLength)) || 0;
    if (_n > (Number(h264.maxFrameBytes) || 0)) h264.maxFrameBytes = _n;
    // 2026-11-29【关键帧单独记账】：实测每 2 秒一个 IDR 是平均帧的 3 倍（1728×1080 时 81~116KB），
    // 而 WS 高水位 = 3 个平均帧（≈112KB）→ 关键帧一帧就能顶满队列 → 每 2 秒一次"发不出去→丢帧→等关键帧"
    // ＝用户录屏里看到的"每 2 秒软一下"（锐度峰-峰 9.2%，而 UU 只有 0.3%）。
    // 这里记住关键帧真实体积，供 h264WsHighNow() 把水位抬到"放得下一个关键帧"。
    if (key && _n > (Number(h264.keyMaxBytes) || 0)) h264.keyMaxBytes = _n;
    // 2026-11-29【已回退自愈】：曾经在这里"关键帧超过单帧上限就立刻放宽 vbv"，
    // 真机复测证明方向错了（关键帧变大反而让每 2 秒的重影更明显）。
    // 关键帧体积只保留做计量，不改预算。
  } catch { }
  // 2026-11-21：**暂停的观众不许拖垮自适应**。
  // 缓冲退到低水位 → 解除暂停，请求一个 IDR 再放行（避免花屏）。
  if (ws.__paused) {
    const bwP = ws.bufferedAmount | 0;
    if (bwP <= H264_WS_LOW) {
      ws.__paused = false;
      h264WsPausedNow = Math.max(0, h264WsPausedNow - 1);
      ws.__gap = true;
      ws.__gapAt = Date.now();
      h264WsNeedKey(ws);
      try { console.log('h264: 客户端恢复（缓冲 ' + Math.round(bwP / 1024) + 'KB）→ 请求关键帧'); } catch { }
    } else {
      return;   // 暂停期间：不发、不计数（关键：不喂 ABR 的 gap 信号）
    }
  }
  // 2026-11-22 深夜（实测抓到）：暂停判定原来放在下面的 else-if 里，一旦进入 __gap（等关键帧）
  // 就永远执行不到 → 客户端不读时 buffer 会一路涨到 19MB、丢 2.6 万帧，ABR 也被拖死。
  // 现在**先**检查"缓冲持续超阈值"，不论是否在等关键帧。
  // 2026-11-24【止损·决定性】缓冲一超阈值就**立即停止写入本帧**。
  // 原来要等 1500ms 才判暂停，那 1.5 秒里 8Mbps 链路会再灌进 ~1.5MB ——
  // 现场就是 100KB → 9.5MB，然后手机端缓冲爆掉主动断开、再重连 → switch-to-h264 刷几十次。
  // 「暂停 + 冻结 ABR」仍保留 1.5s 判定（区分网络抖动与真暂停），但**写不进去就不写**。
  if (!ws.__paused && ws.bufferedAmount > h264WsHighNow()) {
    h264WsDropCount++;
    ws.__dropN = (ws.__dropN | 0) + 1;
    if (!ws.__gapAt) ws.__gapAt = Date.now();
    // 2026-11-29【丢掉一帧就必须补关键帧】用户现场：码率调高 + 画面变化快 → 桌面残影成一块块方块，
    // 要等偶然来个 IDR 才恢复。真因：这个分支丢了帧只计数、**没有请求 IDR**，
    // 而下面那条"缓冲超阈值 → h264WsNeedKey"的分支永远走不到（这里已经 return）。
    // 于是解码器一直在收引用了"已丢帧"的 P 帧 → 参考链断 → 永久残影/方块。
    // 现在：丢帧立刻进入"等关键帧"态并请求 IDR（h264WsNeedKey 内部 400ms 节流），
    // 关键帧到之前 delta 帧一律不发（走下面 ws.__gap 分支），画面最多停顿一次刷新。
    if (!ws.__gap) {
      ws.__gap = true;
      h264WsGapCount++;
      if (ws.__stream === 2) h264WsGap2++; else h264WsGap1++;
    }
    h264WsNeedKey(ws);
    if (Date.now() - ws.__gapAt > 1500) {
      ws.__paused = true;
      h264WsPausedNow++;
      h264WsPausedCount++;
      try {
        console.log('h264: 判定客户端暂停（缓冲 ' + Math.round(ws.bufferedAmount / 1024) + 'KB 持续 '
          + (Date.now() - ws.__gapAt) + 'ms，client=' + String(ws.__cid || '-').slice(0, 12) + '）'
          + ' → 停止发送、冻结自适应');
      } catch { }
    }
    return;   // 本帧丢弃（不发、不排队）；恢复时靠 h264WsNeedKey 补关键帧
  }
  // 2026-11-22：死客户端硬保护。2026-11-24：阈值 8MB→2MB、持续 5s→2s（9.5MB 那种堆积必须更早掐断）
  try {
    if (ws.bufferedAmount > 2 * 1024 * 1024) {
      if (!ws.__kickAt) ws.__kickAt = Date.now();
      else if (Date.now() - ws.__kickAt > 2000) {
        console.log('h264: 客户端缓冲 ' + Math.round(ws.bufferedAmount / 1024) + 'KB 持续 2s → 断开重连（client=' + String(ws.__cid || '-').slice(0, 12) + '）');
        try { ws.terminate(); } catch { }
        return;
      }
    } else { ws.__kickAt = 0; }
  } catch { }
  if (ws.__gap) {
    // 等关键帧期间：delta 帧一律不发（发了就是花屏）
    if (!key) { h264WsDropCount++; ws.__dropN = (ws.__dropN | 0) + 1; return; }
  } else if (ws.bufferedAmount > h264WsHighNow()) {
    // 连续塞满超过 1.5 秒 → 不是"网络抖一下"，是客户端根本不在读（退后台/被节流）→ 判暂停
    if (ws.__gapAt && (Date.now() - ws.__gapAt) > 1500 && !ws.__paused) {
      ws.__paused = true;
      h264WsPausedNow++;
      h264WsPausedCount++;
      try {
        console.log('h264: 判定客户端暂停（缓冲 ' + Math.round(ws.bufferedAmount / 1024) + 'KB 持续 '
          + (Date.now() - ws.__gapAt) + 'ms，client=' + String(ws.__cid || '-').slice(0, 12) + '）'
          + ' → 停止发送、冻结自适应（不把 ABR 拖到地板）');
      } catch { }
      return;
    }
    if (!ws.__gapAt) ws.__gapAt = Date.now();
    ws.__gap = true;
    ws.__gapAt = Date.now();
    h264WsGapCount++;
    if (ws.__stream === 2) h264WsGap2++; else h264WsGap1++;
    h264WsDropCount++;
    // 2026-11-17（可观测性）：**谁**在掉队、掉了多少、缓冲多大。
    // 现场只看到 /h264-status 里一个总 wsDrops，根本定位不到是哪台设备在拖（限频 10 秒一条）。
    try {
      ws.__dropN = (ws.__dropN | 0) + 1;
      const __now = Date.now();
      if (!ws.__dropLogAt || __now - ws.__dropLogAt > 10000) {
        ws.__dropLogAt = __now;
        console.log('h264: 观众跟不上 → 丢弃并等关键帧（client=' + String(ws.__cid || '-').slice(0, 12)
          + ' stream=' + (ws.__stream || 1) + ' 累计丢=' + ws.__dropN + ' 缓冲=' + Math.round(ws.bufferedAmount / 1024) + 'KB'
          + ' 阈值=' + Math.round(H264_WS_HIGH / 1024) + 'KB）');
      }
    } catch { }
    h264WsNeedKey(ws);
    return;
  }
  try {
    const head = Buffer.alloc(9);
    head.writeUInt32BE(Math.max(0, Math.floor(Number(tsUs) || 0)) >>> 0, 0);   // 无符号：单调 µs 的低 32 位
    // bit0=关键帧，bit1=这一帧之前丢过（接收端据此立刻等关键帧，双保险）
    head[4] = (key ? 1 : 0) | (ws.__gap ? 2 : 0);
    head.writeUInt32BE(data.length, 5);
    ws.send(Buffer.concat([head, data]), { binary: true });
    ws.__gap = false;
    ws.__gapAt = 0;
  } catch { }
}

// ---- 2026-11-17（弱网自适应 ABR）：链路扛不住时**降码率**，而不是只丢帧 ----
// 为什么：如果链路只能扛 10Mbps 却请求了 20Mbps，现在的行为是"丢帧 + 每次丢帧要一个 IDR"，
// 而 IDR 一次 200KB+ —— **越弱越糟**（正反馈）。正解是把编码器码率降下来；原生编码器支持
// 热改码率（`reconfigure ok ...（未重启）`），所以整个过程**不重启、画面不中断**。
//
// 信号选择：用 **gap 事件数**（`wsGaps`）而不是丢帧数（`wsDrops`）。
// 原因：进入"等关键帧"状态后，每一帧 delta 都会被计一次 drop，一次 gap 能累计几百 —— 用它做信号
// 会在一次抖动后直接把码率砸到地板。
//
// 策略（不对称，防抖）：
//   · 5 秒窗口内 gap ≥ 2 次 → 码率 ×0.7；
//   · 5 秒窗口内 gap == 1 次 → 码率 ×0.85（温和）；
//   · 连续 6 个窗口（30 秒）零 gap 且低于目标 → 码率 ×1.12（不超过目标）；
//   · 用户手动改画质（目标变化）→ 从新目标重新开始。
// 下限 max(3000, 目标×0.35)，避免把画面压成马赛克。
const ABR = { at: 0, gaps0: 0, calm: 0, kbps: 0, target: 0, soft: 0, softAt: 0, fastAt: 0, fastTo: 0, fastCap: 0, fastCapAt: 0, startedAt: 0, peak: 0, sessCid: '', samples: [],
  // 2026-11-20（软顶按"拥塞持续多久"过期）：badFrom=本轮拥塞开始时刻，badLast=最近一次降档时刻，
  // softMs=本轮软顶的过期窗口。默认 180 秒 = 旧行为，量到本轮持续时间就按 30~180 秒算。
  badFrom: 0, badLast: 0, softMs: 180000 };
// 2026-11-19（第二路独立自适应）：第二路有自己的 gap 信号和码率状态，**不再和主路共用一套**。
// 以前 gap 是全局计数、apply 只写主流 → 第二路设备一卡，主路跟着降码率（用户明确要求：不要影响主路）。
const ABR2 = { at: 0, gaps0: 0, calm: 0, kbps: 0, target: 0, soft: 0, softAt: 0 };
function h264AbrResetOne(st) { st.at = 0; st.calm = 0; st.kbps = 0; st.target = 0; st.gaps0 = 0; st.drops0 = 0; st.audioDrops0 = 0; st.soft = 0; st.softAt = 0; st.fastAt = 0; st.fastTo = 0; st.fastCap = 0; st.fastCapAt = 0; st.startedAt = 0; st.peak = 0; st.sessCid = ''; st.samples = []; st.maxSess = 0; st.cleanPeak = 0; st.limitedAt = 0; }
function h264AbrReset() { h264AbrResetOne(ABR); h264AbrResetOne(ABR2); }

// ---- 2026-11-19（客户端"到达空档"上报 → 让自动档真正收敛到不卡的码率）----
// 为什么必须新增这条信号：服务端唯一的弱网信号是 `bufferedAmount > wsHighBytes` 触发的 gap，
// 那是**迟到信号** —— 等它出现，帧已经堆在 socket 里了；而且一小时内它可能只有零星几十次，
// 在 5 秒窗口里常常是 0 → ABR 一直以为"链路很好"，继续往 50M 上限爬。
// 2026-11-19 平板实测（2368×1480@90）：码率上限 45M/40M/30M 时，客户端「帧到达空档」p50 = 106~139ms、
// 出现 ≥80ms 空档的窗口占 3~4/7；降到 25M/20M 后 p50 = 55~66ms、**0/7**。
// 也就是说：**该被压下去的不是分辨率，是码率**，而能最早看见这件事的只有客户端。
const CLIENT_HEALTH = new Map();   // cid -> { at, arrGapMs, arrJank, presentFps, dropFps }
const CLIENT_HEALTH_TTL_MS = 8000; // 超过这个时间的上报算过期（客户端每 5 秒发一次）
const CLIENT_GAP_BAD_MS = 80;      // ≥80ms 才算"用户能感觉到的一下卡"（90Hz 下约 7 帧空洞）
function h264ClientHealthNote(cid, m) {
  try {
    const id = String(cid || '').slice(0, 40);
    if (!id) return;
    CLIENT_HEALTH.set(id, {
      at: Date.now(),
      arrGapMs: Math.max(0, Math.min(5000, Number(m.arrGapMs) || 0)),
      badSec: Math.max(0, Math.min(60, Number(m.badSec) || 0)),
      // 这条流开始多久了（秒）。<12 秒的上报不参与降档判定：
      // 编码器重启/等关键帧会造出 1 秒以上的假空档（实测 1286ms），当真就会"一进就糊"。
      upSec: Math.max(0, Math.min(86400, Number(m.upSec) || 0)),
      arrJank: Math.max(0, Math.min(1000, Number(m.arrJank) || 0)),
      presentFps: Math.max(0, Math.min(1000, Number(m.presentFps) || 0)),
      dropFps: Math.max(0, Math.min(10000, Number(m.dropFps) || 0)),
      // 2026-11-22（协议 v2）：延迟分段 + 客户端类型/流号。旧客户端不报这些字段，值为 0。
      arriveMs: Math.max(0, Math.min(5000, Number(m.arriveMs) || 0)),
      decMs: Math.max(0, Math.min(2000, Number(m.decMs) || 0)),
      presentMs: Math.max(0, Math.min(2000, Number(m.presentMs) || 0)),
      decFps: Math.max(0, Math.min(1000, Number(m.decFps) || 0)),
      dispFps: Math.max(0, Math.min(1000, Number(m.dispFps) || 0)),
      mode: String(m.mode || '').slice(0, 8),
      stream: Number(m.stream) === 2 ? 2 : 1
    });
    if (CLIENT_HEALTH.size > 64) {
      const cut = Date.now() - 60000;
      for (const [k, v] of CLIENT_HEALTH) { if (v.at < cut) CLIENT_HEALTH.delete(k); }
    }
  } catch { }
}
// 返回最近 8 秒内**最严重**的客户端状态。level: 0=很好 / 1=偶发卡 / 2=持续卡。
// 2026-11-19（第一次调参的真实教训）：最初只看"5 秒内最大空档 ≥80ms"就降档，
// 结果在 22M 上偶发一次 90~104ms 也会被扣 → 码率一路掉到 16M（画质白降）。
// 现在改成**抗噪口径**：客户端同时报"最近 5 秒最大空档"和"其中 ≥120ms 的秒数"，
// 只有当"持续卡"（多数秒都卡 或 单次特别长）才降，且降幅温和。
function h264ClientHealthState() {
  try {
    const now = Date.now();
    let worst = { gap: 0, badSec: 0, jank: 0, level: 0, cid: '' };
    for (const [cid, v] of CLIENT_HEALTH) {
      if (now - v.at > CLIENT_HEALTH_TTL_MS) continue;
      if (v.upSec < 12) continue;   // 启动瞬态（编码器重启/等关键帧）不参与判定，见 CLIENT_HEALTH 注释
      let lv = 0;
      // 2026-11-19（第二次调参教训）：**不要拿 arrJank 当触发条件** —— 它统计"所有 >33ms 的到达间隔"，
      // 正常播放每秒都会有几次（实测 2368×1480@90 上恒有 0~2/秒），拿它判定会一路降到地板（真跑过：一路掉到 5000）。
      // 只看"真正能让用户看到一下卡"的指标：≥120ms 的秒数、以及特别长的单次空档。
      if (v.badSec >= 3 || v.arrGapMs >= 600) lv = 2;
      else if (v.badSec >= 2 || v.arrGapMs >= 250) lv = 1;
      if (lv > worst.level || (lv === worst.level && v.arrGapMs > worst.gap)) {
        worst = { gap: v.arrGapMs, badSec: v.badSec, jank: v.arrJank, level: lv, cid };
      }
    }
    return worst;
  } catch { return { gap: 0, badSec: 0, jank: 0, level: 0, cid: '' }; }
}
function h264ClientHealthWorstGap() { return h264ClientHealthState().gap; }
  // 2026-11-17（用户要的「UU 式自适应」）：用户设的码率是**上限**，不是固定值。
  //   · 环境好（不丢帧/不 gap）→ 逐窗口往上爬，逼近上限（每 5 秒吃掉剩余差距的 1/3，约 3~5 个窗口到顶）
  //   · 环境差（有 gap）      → 快速下降保帧率（0.65 / 0.85 两档）
  //   · 语义：开 50M 不代表一直发 50M —— 画面静止时 VBR 本来就只发 0.6M；
  //           链路扛不住自动降；链路一好又自己爬回上限附近。
  function h264AbrTick() {
    // 2026-11-27【F38 手动码率必须钉死】：全手动 / 帧率自动时码率是用户选的，ABR 不许自己爬 ——
    // 实测"全手动 kbps=30000"时 ABR 从沿用值 14746 一路爬到 25225，用户看到的码率与选择不符。
    // 这里直接钉回 H264_KBPS（只下发一次），之后完全跳过自适应逻辑。
    try {
      if (!h264KbpsAutoNow()) {
        const _want = Math.max(2000, Number(H264_KBPS) || 0);
        if (_want > 0 && Number(ABR.kbps) !== _want) {
          ABR.kbps = _want; ABR.target = _want; ABR.calm = 0; ABR.consec = 0;
          ABR.gaps0 = Number(h264WsGap1) || 0; ABR.drops0 = Number(h264WsDropCount) || 0; ABR.audioDrops0 = Number(audioDropChunks) || 0;
          try { h264.proc.stdin.write(JSON.stringify({ kbps: _want, fps: H264_FPS }) + '\n'); } catch { }
          try { console.log('h264: [abr] 手动档：码率钉住 ' + _want + 'kbps（不参与自适应）'); } catch { }
        }
        return;
      }
    } catch { }
    try {
      // 2026-11-20（关键修正）：**观众数判断必须放在 h264.proc 之前**。
      // 原来先判 proc：最后一个观众走了之后编码器被拆掉（proc=null）→ 直接 return →
      // 既不会做"会话结束的带宽判定"，也不会 h264AbrReset()（状态一直留着，下次连上还接着算）。
      if (!h264AnyViewer()) {
        try { bwCapSessionEnd(ABR); } catch { }
        // 2026-11-21：走之前记住"刚才稳定在多少"，重连时从这里起步（见下面 init 分支）
        // 2026-11-21：用**最近 10 个样本的中位数**而不是当前值 —— 峰值（30M）会把刚恢复的链路立刻打崩，
        // 中位数反映的是"这段时间实际稳定在多少"。
        try {
          const _s = Array.isArray(ABR.samples) ? ABR.samples.slice(-10).filter(function (x) { return Number(x) > 0; }) : [];
          let _keep = Number(ABR.kbps) || 0;
          if (_s.length >= 3) { _s.sort(function (a, b) { return a - b; }); _keep = _s[Math.floor(_s.length / 2)]; }
          // 2026-11-26【C】：再和"本场干净跑过的最高码率"取大 —— 会话经常在"刚被降下来"时断开，
          // 只取中位数会把重连后的起点钉在低谷（用户看到的就是"重连后又糊、再爬一遍"）。
          try { _keep = Math.max(_keep, Number(ABR.cleanPeak) || 0); } catch { }
          if (_keep > 0) { abrKeepKbps = _keep; abrKeepAt = Date.now(); }
        } catch { }
        h264AbrReset();
        return;
      }
      if (!h264.proc || !h264.proc.__native) return;
      const now = Date.now();
      // 2026-11-27【F24：重启后的"假拥塞"不能算账】
      // 每次重建编码器（F22 自动抬档、切 codec、看门狗）都会产生一次 1~5 秒的断帧，
      // ABR 会把它当成"5 秒内 2 次跟不上"→ 立刻 ×0.7/×0.9 砍码率（实测：抬到 2560 后
      // 10.3M 被砍到 9.3M，白砍）。重建后 6 秒内的窗口直接跳过，并把基线对齐到当前计数器。
      try {
        if (h264.restartAt && now - Number(h264.restartAt) < 6000) {
          ABR.gaps0 = Number(h264WsGap1) || 0;
          ABR.drops0 = Number(h264WsDropCount) || 0;
          ABR.audioDrops0 = Number(audioDropChunks) || 0;
          ABR.at = now; ABR.calm = 0; ABR.consec = 0;
          if (!h264.__postRestartNotedAt || now - h264.__postRestartNotedAt > 20000) {
            h264.__postRestartNotedAt = now;
            try { console.log('h264: [abr] 刚重建编码器（' + (h264.restartWhy || '?') + '）→ 本轮跳过，不把断帧当拥塞'); } catch { }
          }
          return;
        }
      } catch { }
      // 2026-11-21：**天花板分两种**（用户定的策略）：
      //   · 全自动档 → 视觉无损上限（bpp），避免"冲到 50M 再大跌 30% x2 → 17M"的来回横跳；
      //   · 手动档   → 完全按配置值（用户在设置里选的就是权威，不做任何暗改）。
      // 2026-11-27【F28】：全自动档的码率天花板不再取 H264_KBPS（它来自旧配置 kbps=6000 或旧手动档位）
      // → 那会让全自动永远到不了 0.12bpp 该有的码率。自动档用产品上限（kbpsCap）+ abrAutoCeiling 决定；
      // 手动档仍按配置值。
      // 2026-11-27【F36】：码率是否自动由 h264KbpsAutoNow() 决定（帧率自动模式下码率是用户固定值，不跑 ABR 上限）
      const hardCeil = h264KbpsAutoNow() ? Math.max(3000, Number(kbpsCap) || 100000) : Math.max(3000, Number(H264_KBPS) || 0);
      const autoCeil = abrAutoCeiling();
      const ceiling = h264KbpsAutoNow() ? Math.min(hardCeil, autoCeil) : hardCeil;
      try {
        if (h264KbpsAutoNow() && ceiling < hardCeil && ABR.kbps >= ceiling - 500 && (!ABR.__autoCeilLogAt || Date.now() - ABR.__autoCeilLogAt > 60000)) {
          ABR.__autoCeilLogAt = Date.now();
          console.log('h264: [abr] 自动档已到视觉无损上限 ' + ceiling + 'kbps（配置上限 ' + hardCeil + '，手动档不受此限）');
        }
      } catch { }
      // 2026-11-18（用户实测"流量下浏览器很卡、APP 端还好"→ 定位到两个原因）：
      // ① 两端的档位记忆不同：浏览器 2368×1480(3.5M 像素) / APP 1920×1200(2.3M 像素)，
      //    同样带宽下浏览器要多扛 52% 像素 → 更容易卡（这是"同一网络两端表现不同"的直接原因）。
      // ② 地板太高：原来 floor = 上限×0.3（50M 就是 **15000kbps**）。实测手机切移动数据后
      //    ABR 降到 15000 就停住，而 gap/wsDrops 仍在涨 → 15Mbps 移动网络照样扛不住。
      // 改成 ×0.1（50M → 5000kbps ≈ 5Mbps），弱网时才真能降到"能跑"的码率。
      // 代价：低码率下 2368 会很糊 —— 但"糊但流畅"远好于"清晰但卡死"。
      // 2026-11-20（限速台架实测，工具 release-tools\limit-lab.cjs）：×0.1 **仍然跟着上限走** ——
      //    上限 100M 时地板就是 10000，被限到 5M 的链路永远降不下去 → 恒定 2 倍过载 →
      //    实测持续丢帧 **2765 帧**（画面卡顿，而不是"糊但流畅"）。
      //    所以把比例**封顶在 4000**：小上限照旧按 ×0.1 自适应，大上限不再把地板拖高。
      //    **注意：只动了"能降到多低"，ceiling（上限）一个数字都没动** ——
      //    好链路上照样能冲满用户设的码率，这条不构成任何画质上限。
      // 2026-11-27【F33】：地板原来只有上限的 10%（1280@30 时会掉到 2000kbps = 0.06bpp，字都糊）。
      // 抬到 55%（仍有 4000 的封顶，避免大上限把地板拖高）：弱链路上宁可少降一点码率、多留清晰度，
      // 真的拥塞时由"硬信号"（丢帧 ≥30/窗口）继续往下压，不靠这个地板。
      const floor = Math.max(2000, Math.min(4000, Math.round(ceiling * 0.55)));
      const apply = (next, why) => {
        const v = Math.max(floor, Math.min(ceiling, Math.round(next)));
        if (v === ABR.kbps) return;
        const prev = ABR.kbps;
        ABR.kbps = v;
        // 2026-11-26【死区 · 治低码率下的可见下探】：小幅"抬升"先攒着，攒够 8%（且 ≥400kbps）再重配编码器。
        // 实测 1600×1000@30 / 8M 档：慢通道每 15 秒 +8% 都会重配一次，12 次采样里有 3 次出现
        // 12~15% 的短暂下探，节奏与 5600→6000→6333 的抬升一致。**下降一律立即生效**（保流畅），只有"涨"才攒。
        const applied = Number(ABR.applied) || prev;
        const isUp = v > prev;
        const delta = Math.abs(v - applied);
        const needWrite = (!isUp) || delta >= Math.max(400, applied * 0.08);
        if (!needWrite) {
          try { console.log('h264: [abr] ' + why + ' → 目标 ' + v + 'kbps（距上次下发 ' + Math.round(delta) + 'kbps <8%，先攒着不动编码器）'); } catch { }
          return;
        }
        ABR.applied = v;
        // 2026-11-20：mf-dual 不认热更新命令（只认 {"key":1}）→ 别往它 stdin 里灌无效 JSON，
        // 免得 stderr 每次刷一行"忽略控制"。ABR 数值照常记录（/h264-status 的 abr 仍可观测）。
        if (h264.proc.__mf) {
          if (!ABR.__mfNoHot) { ABR.__mfNoHot = 1; console.log('h264: [mf] mf-dual 不支持运行中改码率/帧率 → ABR 只记录数值，实际码率不变'); }
        } else {
          try { h264.proc.stdin.write(JSON.stringify({ kbps: v, fps: H264_FPS }) + '\n'); } catch { }
        }
        console.log('h264: [abr] ' + why + ' → 码率 ' + v + 'kbps（上限 ' + ceiling + '，不重启）');
      };
      if (!ABR.at) {
        ABR.at = now; ABR.gaps0 = h264WsGap1; ABR.target = ceiling;
        // 2026-11-26【实测吞吐】基线：本窗口实际发出多少字节（约束"一次跳"用，见快恢复那段）
        ABR.bytes0 = Number(h264.bytes) || 0; ABR.winAt = now; ABR.throughKbps = 0;
        // 2026-11-26【跨会话残留 · 台架实测坑】：limitedAt 是"这条链路最近拥塞过"的标记，
        // 它**不应该跨会话保留** —— 台架上上一轮限速结束留下的时间戳，让下一轮"不限"基线
        // 第一个快恢复被当成受限链路（只涨 1.3×）→ 基线只到 25~26M（无残留时 64M）。
        // 重连"别又撞墙"由 abrKeepKbps 继承负责，与这个标记无关。
        ABR.limitedAt = 0;
        // 2026-11-21：丢帧/丢音频块的基线也要在这里起算（见下面 dDrops/dAudio 的注释）
        ABR.drops0 = h264WsDropCount; ABR.audioDrops0 = audioDropChunks;
        ABR.kbps = ceiling;                       // 先记目标值，好让 apply 判断"确实要改"
        // 2026-11-27【F24】：刚连上/刚重建的头两个窗口一定含断帧，跳过，别当拥塞
        ABR.skipUntil = now + 8000;
        ABR.startedAt = now; ABR.peak = 0; ABR.sessCid = ''; ABR.maxSess = 0; ABR.cleanPeak = 0;   // 2026-11-20：带宽维度会话统计从这里开始（11-26 加 cleanPeak）
        // 2026-11-18（用户批准"按你的"）：**缓启动** —— 起步只用 70%，稳定后靠向上自适应爬满。
        // 为什么：自动档现在按配置值起（比如 50M），弱设备/弱网第一次连上就吃紧，
        // 用户会先撞一次卡顿才看到降档。先给 70%，稳了 15 秒后就自己爬上去。
        // 2026-11-21：断线重连**沿用上次收敛码率**（5 分钟内有效），不要又从 70% 重新撞墙 ——
        // 每次重连都按 21Mbps 起步的话，刚恢复的链路会被立刻打崩，音频首当其冲（成批丢块）。
        const keepFresh = abrKeepKbps > 0 && (Date.now() - abrKeepAt) < 300000;
        const startKbps = keepFresh ? Math.min(ceiling, Math.max(floor, abrKeepKbps)) : ceiling * 0.7;
        apply(startKbps, keepFresh ? ('断线重连：沿用上次收敛码率 ' + Math.round(startKbps) + 'kbps（5 分钟内有效）') : '缓启动（起步 70%，稳定后升满）');
        return;
      }
      if (now - ABR.at < 5000) return;
      // 2026-11-27【F24】重建/重连后的头几个窗口：断帧是"我们重启"造成的，不是链路拥塞。
      // 直接跳过并对齐基线（原来会把 5000ms 的断档算成拥塞 → 白砍 10%）。
      if (now < (Number(ABR.skipUntil) || 0)) {
        ABR.at = now; ABR.gaps0 = h264WsGap1; ABR.drops0 = h264WsDropCount; ABR.audioDrops0 = audioDropChunks;
        ABR.calm = 0; ABR.consec = 0;
        if (!h264.__skipNotedAt || now - h264.__skipNotedAt > 20000) {
          h264.__skipNotedAt = now;
          try { console.log('h264: [abr] 重建/重连后的观察窗 → 本轮跳过（断帧不算拥塞）'); } catch { }
        }
        return;
      }
      const dGap = h264WsGap1 - ABR.gaps0;
      ABR.at = now; ABR.gaps0 = h264WsGap1;
      // 2026-11-26【实测吞吐】本窗口实际发出多少 kbps（指数平滑）。用途：
      // "一次跳 0.8×上限"在受限链路上会冲过头（台架：限 10M 先冲到 68M → 丢 1438 帧），
      // 所以快恢复的目标要受它约束 —— 好链路吞吐≈上限，照样一次到顶。
      try {
        const _b = Number(h264.bytes) || 0;
        const _db = Math.max(0, _b - (Number(ABR.bytes0) || 0));
        const _sec = Math.max(0.5, (now - (Number(ABR.winAt) || now)) / 1000);
        ABR.bytes0 = _b; ABR.winAt = now;
        const _kb = Math.round(_db * 8 / _sec / 1000);
        if (_kb > 0) ABR.throughKbps = Math.round((Number(ABR.throughKbps) || 0) * 0.4 + _kb * 0.6);
      } catch { }
      // 2026-11-21（用户实测「网差了画面卡很久、自适应像没生效」）：**丢帧 / 丢音频块才是硬证据**。
      // 原来只数"进入等关键帧的次数"：一次持续拥塞只 +1 → ABR 看不到正在发生的事，继续往上爬。
      // 手机端现场：abrKbps 顶满 30000，服务端 wsDrops=1394、audioDropChunks=912，
      // 客户端 worklet ur≈5175 / sk≈4806（音频被饿死 → 微小电音 / 开声音瞬间变形）。
      // 现在把这两类"已经丢了的数据"并进同一个拥塞信号：
      //   ≥30 帧（≈1/3 秒）或 ≥20 个音频块（≈200ms）→ 当重降处理；只要丢过 → 至少温和降。
      const dDrops = Math.max(0, h264WsDropCount - (ABR.drops0 | 0));
      const dAudio = Math.max(0, audioDropChunks - (ABR.audioDrops0 | 0));
      ABR.drops0 = h264WsDropCount; ABR.audioDrops0 = audioDropChunks;
      // 2026-11-27【F32】：重建编码器后的头 12 秒，客户端上报里的"最大空档 / 连续卡顿秒数"其实是
      // **我们自己重启造成的断流**（与 F24/F29 同一类假信号）。这段窗口按"无客户端信号"处理，
      // 否则每次重建都会把码率白砍一刀（实测重建后 12617 → 2000）。
      const _justRestartedAbr = (Date.now() - (Number(h264.restartAt) || 0) < 12000);
      const cli = _justRestartedAbr ? { gap: 0, badSec: 0, jank: 0, level: 0, cid: "" } : h264ClientHealthState();
      const hardBad = dDrops >= 30 || dAudio >= 20;
      const softBad = dDrops > 0 || dAudio > 0;
      const effGap = Math.max(dGap, cli.level, hardBad ? 2 : (softBad ? 1 : 0));
      // 2026-11-26：这条链路**最近发生过拥塞** → 快恢复走小步（见快恢复那段）。
      // 好链路从来不进这里，所以照样"一次到 0.8×上限"。
      // 2026-11-26【回滚·台架实测】：曾把门控放宽成"只有硬信号才标记受限"，想让重连后恢复更快；
      // 但台架 30M 档立刻从 0 丢帧变成 **566 丢帧**（不标记 → 一次跳到 0.8×上限 → 冲过头）。
      // 结论：**只要链路可能受限，就必须先标记再小步**；恢复速度的代价可以接受，成批丢帧不行。
      try { if (effGap > 0) ABR.limitedAt = now; } catch { }
      const whyCli = (cli.level > 0 ? ('（客户端：5 秒内最大空档 ' + cli.gap + 'ms，≥120ms 的秒数 ' + cli.badSec + '）') : '')
        + ((dDrops || dAudio) ? ('（本窗口丢帧 ' + dDrops + ' / 丢音频块 ' + dAudio + '）') : '');
      // 用户改了码率上限 → 以新上限为准重新起算（不跟用户的选择打架）
      if (ABR.target !== ceiling) { ABR.target = ceiling; ABR.kbps = ceiling; ABR.calm = 0; return; }
      // 2026-11-20：快恢复的"学习型软天花板"。
      // 第一版做成了**时间锁**（过头就锁 2 分钟）—— 实测证明太粗：limit-lab 连跑 20M 三档时，
      // 第 1 档在 19M→28M 打了一次过头 → 锁 2 分钟 → **第 2、3 档恢复全被冻住**，
      // 20M 档利用率从 87.7% 掉到 36.5%/40.1%（越跑越差）。
      // 改成只记住"那一步迈到多高才打的过头"，之后快跳最多跳到它的 85%：
      //   过头只限制"别再跳那么高"，**不冻结整条恢复路径**（从 9M 爬到 24M 照样快）。
      // 3 分钟后忘掉，允许重新试探（链路可能在变好）。
      const noteFastOvershoot = () => {
        if (ABR.fastAt && now - ABR.fastAt < 120000 && ABR.fastTo > 0) {
          ABR.fastCap = Math.max(Math.round(ABR.fastTo * 0.85), 2000);
          ABR.fastCapAt = now;
          ABR.fastAt = 0; ABR.fastTo = 0;
          try { console.log('h264: [abr] 快恢复打过头 → 记住软天花板 ' + ABR.fastCap + 'kbps（3 分钟内不再超过它）'); } catch { }
        }
      };
      // 2026-11-20：带宽维度的证据采集（**只记录，绝不动当前正在跑的流**）。
      // 判据用"会话级峰值"，不用"贴地板" —— 实测（5Mbps）ABR 的平衡点在 ~7M 附近，
      // **并不会长期贴在地板上**，所以"贴地板才算网差"根本收不到信号。
      //   记录：这个会话见过谁（只在恰好一个观众时采信，多设备无法归属）+ 排除开局 20 秒
      //   （缓启动会先给上限的 70%，不能算"网好"）之后 ABR 达到过的最高码率。
      //   判定在会话结束时做（bwCapSessionEnd），那时候改档位最安全。
      try {
        // 2026-11-20（修正）：归因不能要求"恰好一个连接" —— 实测有个残留/探针连接时 vs.length=2，
        // 结果 sessCid 一直为空 → 会话结束判定直接早退 → "网好自动回弹"永远不触发（差点让上限被锁死）。
        // 改成看 **cid 集合**：只有一个不同的 cid 就采信；有多个不同 cid（真多设备）则无法归属，宁可不动。
        const cids = new Set();
        let raw = 0;
        for (const x of h264.clients) { if (x && x.__stream !== 2) { raw++; if (x.__cid) cids.add(String(x.__cid)); } }
        if (cids.size === 1) ABR.sessCid = [...cids][0];
        else if (cids.size > 1) ABR.sessCid = '';      // 多设备 → 不归属（fail-open）
        // 2026-11-22（真机教训：平板"一下糊一下清晰"的根因）：
        // 同一台设备的**多个标签页/多客户端**会各自收一份全码流，平板解码器撑不住 →
        // 每 5 秒丢 500+ 帧 → ABR 砍到地板 → 会话结束被判"网差"、宽度上限永久压到 1280
        // → 下次一进来就糊。这种场次的峰值码率**不能代表链路**，所以要记下并发数，整场判定作废。
        if (cids.size === 1 && raw > 1) ABR.maxSess = Math.max(Number(ABR.maxSess) || 0, raw);
        if (ABR.startedAt && now - ABR.startedAt > 30000) {
          ABR.peak = Math.max(Number(ABR.peak) || 0, Number(ABR.kbps) || 0);
          // 2026-11-20：除了峰值，再收一组"中后段码率样本"。判"网差"必须用**中位数**而不是峰值 ——
          // 实测：从 70M 降到 5M 要 30 秒，20 秒时峰值还停在 34300（下降途中），
          // 用它判会永远落在"中间区间"→ 机制等于不生效。
          if (!Array.isArray(ABR.samples)) ABR.samples = [];
          ABR.samples.push(Number(ABR.kbps) || 0);
          if (ABR.samples.length > 60) ABR.samples.shift();
        }
      } catch { }
      if (effGap >= 2) {
        ABR.calm = 0;
        // 2026-11-21（用户定的职责分工：码率只为流畅）：**分级降**。
        // 真拥塞（本窗口丢帧 ≥30 / 丢音频块 ≥20）立刻 ×0.7，保流畅不打折；
        // 但"只是跟不上/客户端报卡"这类软信号按连续窗口递进：1 次 ×0.9、2 次 ×0.82、≥3 次 ×0.7。
        // 原来一律 ×0.7 —— 一次噪声就能把码率砍掉 30%，随后又慢慢爬回来，用户看到的就是"一下糊一下清晰"。
        const _consec = (ABR.consec | 0) + 1;
        ABR.consec = _consec;
        const _f = hardBad ? 0.7 : (_consec >= 3 ? 0.7 : (_consec === 2 ? 0.82 : 0.9));
        apply(ABR.kbps * _f, '5 秒内 ' + effGap + ' 次跟不上（连续第 ' + _consec + ' 个窗口 → ×' + _f + '）' + whyCli);
        ABR.soft = ABR.kbps; ABR.softAt = now;
        if (!ABR.badFrom) ABR.badFrom = now;      // 2026-11-20：本轮拥塞开始
        ABR.badLast = now;
        noteFastOvershoot();
      } else if (effGap === 1) {
        // 2026-11-18：单次 gap 从 ×0.85 改成 ×0.9 —— 偶发一次就砍 15% 太狠，
        // 会让"偶尔抖一下"直接掉一档画质，而且更容易触发上面的升（振荡）。
        // 2026-11-19：客户端"偶发卡"这一档再放缓到 ×0.92（实测 22M 上偶发 90~104ms 属噪声，
        // 用 0.9 会累积成"一路掉到 16M"）。
        ABR.calm = 0;
        ABR.consec = (ABR.consec | 0) + 1;
        apply(ABR.kbps * (cli.level >= 1 && dGap < 1 ? 0.92 : 0.9), '5 秒内 1 次跟不上（温和降）' + whyCli);
        ABR.soft = ABR.kbps; ABR.softAt = now;
        if (!ABR.badFrom) ABR.badFrom = now;      // 2026-11-20：本轮拥塞开始
        ABR.badLast = now;
        noteFastOvershoot();
      } else {
        ABR.calm++;
        // 2026-11-26【C 的上半段】：记住"干净跑过"的最高码率。
        // 会话往往是在"刚被降下来"的那一刻断开的 —— 如果重连只继承收敛值（中位数），
        // 用户会看到"重连后又糊、再爬一遍"。这里记录本场连续 15 秒干净时的最高码率，
        // 会话结束时和收敛值取大，作为下次起步（见 h264AbrTick 开头）。
        try {
          const _cp = Number(ABR.cleanPeak) || 0;
          const _kv = Number(ABR.kbps) || 0;
          if (ABR.calm >= 3 && _kv > _cp) ABR.cleanPeak = _kv;
        } catch { }
        // 2026-11-21：干净窗口 → 连续拥塞计数清零（分级降只惩罚"连续"）
        ABR.consec = 0;
        // 2026-11-20（软顶按"本轮拥塞持续多久"过期）：
        // 起因（真机实测，2026-11-20）：同一 Tailscale 隧道灌 3 路大文件 6 秒 → 码率 50000→35000，
        // 之后软顶把它钉在 37800，**要等满 180 秒**才允许再往上爬。用户的感受就是
        // "就卡了 10 秒，接下来三四分钟画质只有 76%，而链路早就好了"。
        // 所以改成：拥塞持续 10 秒 → 软顶 40 秒过期；持续 45 秒以上 → 仍是 180 秒（避免在
        // 同一段弱网里反复试探）。只在"第一个平静窗口"结算一次。
        if (ABR.badFrom) {
          const durMs = Math.max(0, (ABR.badLast || ABR.badFrom) - ABR.badFrom);
          ABR.softMs = Math.min(180000, Math.max(30000, durMs * 4));
          try {
            console.log('h264: [abr] 本轮拥塞持续 ' + Math.round(durMs / 1000) + ' 秒 → 软顶 '
              + Math.round(ABR.softMs / 1000) + ' 秒后过期（当前 ' + ABR.kbps + 'kbps）');
          } catch { }
          ABR.badFrom = 0; ABR.badLast = 0;
        }
        // 2026-11-20（宗旨：让用户用得舒服）—— **快恢复通道**。
        // 起因（release-tools\limit-lab.cjs 实测）：被限速到 5M 后再放开 90 秒，
        // 码率只从 6383 爬到 7183（+12%），两遍都爬不到基线的 25%；
        // 用户从电梯/地铁/弱 Wi-Fi 出来，要等十几分钟画面才回到原画质。
        // 慢通道（连续 15 秒零空档 → +8%/软顶）**原样保留**，它管"轻微富余"；
        // 这里只在**明显有余量**时走快通道：连续 15 秒零空档 **且** 码率还不到上限的一半。
        // 一旦这么升上去又掉回来 → noteFastOvershoot() 锁 3 分钟，退回慢通道，不会来回抖。
        if (ABR.fastCap > 0 && now - ABR.fastCapAt > 180000) ABR.fastCap = 0;   // 3 分钟忘掉软天花板
        if (ABR.calm >= 3 && ABR.kbps < ceiling * 0.5) {
          // 2026-11-26【A · 用户实测"一下清晰一下模糊"】：原来是 ×1.5 每 15 秒连跳 6 次
          // （日志实测 5.0→7.6→11.3→17.0→25.5→38.3→57.4M），用户肉眼看到 6 次"变清楚"。
          // 改成**一次**跳到 0.8×上限，之后交给慢通道微调：只出现 1 次可见过渡。
          // 跳过头仍由 noteFastOvershoot() 学到软天花板兜住；>=0.5 上限时不走这条。
          const learnCap = ABR.fastCap > 0 ? ABR.fastCap : ceiling;
          // 2026-11-26【台架第二轮修正】：上一版用"实际吞吐"当上限 → 实际吞吐被当前目标限制 → 自我锁死
          // （台架：基线从 64M 掉到 25.4M、放开后恢复 68 秒才到 25%）。正解：按"链路最近是否打过拥塞"分流 ——
          //   · 90 秒内没拥塞（好链路）→ 照旧一次到 0.8×上限（用户要的"只过渡一次"）；
          //   · 90 秒内拥塞过（受限链路）→ 只涨 1.3×（受限时过冲 = 成批丢帧：台架 1438/1385 帧）。
          const _limited = Number(ABR.limitedAt) > 0 && (now - Number(ABR.limitedAt)) < 90000;
          const want = _limited
            ? Math.min(Math.round(ceiling * 0.8), Math.max(Math.round(ABR.kbps * 1.3), Math.round((Number(ABR.throughKbps) || 0) * 1.3)))
            : Math.round(ceiling * 0.8);
          const fast = Math.min(ceiling, learnCap, want);
          if (fast > ABR.kbps) {
            apply(fast, '连续 ' + (ABR.calm * 5) + ' 秒零空档且离上限还远 → 一次恢复到 ' + fast + 'kbps'
              + (fast >= Math.round(ceiling * 0.8) ? '（0.8×上限，只过渡一次）' : '（软天花板 ' + learnCap + '）') + '（解除软顶）');
            ABR.soft = 0; ABR.softAt = 0;
            ABR.calm = 0;
            ABR.fastAt = now; ABR.fastTo = fast;
            return;
          }
        }
        // 2026-11-18（上下自适应 · 修振荡）：原来这里**一个窗口没 gap 就升**，
        // 而且 `ABR.calm` 累加后立刻清零 —— 等于这个"连续平静"计数根本没当门槛用。
        // 后果：升 8% → 下一窗口卡一下 → 降 15% → 再升 …… 用户看到的就是"画质忽高忽低"。
        // 改成**不对称**（这是 ABR 的标准做法）：
        //   · 降：立刻、幅度大（0.9 / 0.65）—— 保流畅优先；
        //   · 升：必须**连续 3 个窗口（15 秒）零 gap**，且每次只吃掉剩余差距的 1/4。
        // 这样一次网络抖动换来的是一次干净下降 + 15 秒后才慢慢爬，不会再抖。
        // 2026-11-21（死区 · 用户定的职责分工）：**离上限越近，试探越慢、步子越小**。
        // 原来每 15 秒 +8% 会一路顶到上限 → 一次抖动掉 30% → 再爬，这就是"横跳"本身。
        // 现在 70% 以上只在连续 30 秒（6 个窗口）完全干净时 +5%；以下仍走 15 秒 / +8%。
        const _nearTop = ABR.kbps >= ceiling * 0.7;
        // 2026-11-26【低码率放慢】：低码率下 8% 只值几百 kbps，却要重配一次编码器 —— 不划算。
        // 实测 1600×1000@30 / 8M 档：每次 +8% 都伴随一次可见下探。改成 <12M 时 **+5% / 30 秒**。
        const _lowRate = ABR.kbps < 12000;
        const _calmNeed = (_lowRate || _nearTop) ? 6 : 3;
        if (ABR.calm >= _calmNeed && ABR.kbps < ceiling) {
          // 2026-11-19（收敛 · 修"每两分钟又卡一次"）：别直接冲回上限。
          // 上一次卡顿时的码率记在 ABR.soft（软顶）里，只在它上面**小步试探**（+8%），
          // 3 分钟没再卡才允许忘掉软顶、重新冲上限 —— 这样"偶尔探一下"能保留向上收敛的能力，
          // 又不会像以前那样每爬满一次就撞一次卡。
          // 平静窗口保持 3 个（15 秒）：实测 4 个窗口（20 秒）会让 `abr-probe.cjs` 的
          // "卡完能不能自己升回来"窗口刚好错过，恢复手感也偏慢。
          // 实测（平板 2368×1480@90）：这套参数下码率稳定在 31~35M 之间小幅震荡，
          // 帧率 85~95fps，偶发单次 120~170ms 空档；而贴 50M 时是"每秒都可能有 ≥80ms 空档"。
          let upTo = ceiling;
          if (ABR.soft > 0) {
            // 2026-11-20：过期窗口不再是常数 180 秒，而是按"本轮拥塞持续多久"算出来的 softMs
            const _softWin = Number(ABR.softMs) > 0 ? Number(ABR.softMs) : 180000;
            if (now - ABR.softAt > _softWin) { ABR.soft = 0; ABR.softMs = 180000; }
            else upTo = Math.min(ceiling, Math.max(Math.round(ABR.soft * 1.08), Math.round(ABR.soft) + 800));
          }
          if (ABR.kbps < upTo) {
            const _gain = (_lowRate || _nearTop) ? 1.05 : 1.08;
            // 低码率只走纯 +5%（不让"追差距"的大步子把一次抬升变成大跳）
            const step = _lowRate
              ? ABR.kbps * 1.05
              : Math.max(ABR.kbps * _gain, ABR.kbps + (upTo - ABR.kbps) / (_nearTop ? 6 : 4));
            apply(Math.min(step, upTo), '连续 ' + ABR.calm + ' 个窗口无卡顿，向上自适应'
              + (_lowRate ? '（低码率：+5%/30 秒）' : (_nearTop ? '（近上限：慢试探 +5%）' : ''))
              + (ABR.soft > 0 ? ('（软顶 ' + upTo + '）') : ''));
            ABR.calm = 0;
          }
        }
      }
    } catch { }
  }
  // 2026-11-19（第二路独立自适应）：只在"有人在看第二路 + 编码器在双路模式"时跑。
  // 信号用第二路自己的 gap 计数（h264WsGap2），上限 = 当前第二路档位的 kbps，地板 10%（最低 2000）。
  // 与主路完全隔离：不读主路的 gap、不写主路的码率。
  function h264Abr2Tick() {
    try {
      if (!h264.proc || !h264.proc.__native || !h264.dualMode) { h264AbrResetOne(ABR2); ABR2.gaps0 = h264WsGap2; return; }
      let n = 0;
      try { for (const ws of h264.clients) { if (ws.__stream === 2) n++; } } catch { }
      if (!n) { h264AbrResetOne(ABR2); ABR2.gaps0 = h264WsGap2; return; }
      const p2 = h264.dualProfile || (typeof h264EffectiveDualProfile === 'function' ? h264EffectiveDualProfile() : null);
      if (!p2 || !(Number(p2.kbps) > 0)) return;
      const ceiling = Math.max(3000, Number(p2.kbps) || 0);
      const floor = Math.max(2000, Math.round(ceiling * 0.1));
      const now = Date.now();
      const apply = (next, why) => {
        const v = Math.max(floor, Math.min(ceiling, Math.round(next)));
        if (v === ABR2.kbps) return;
        ABR2.kbps = v;
        try {
          h264.proc.stdin.write(JSON.stringify({ kbps: v, fps: Math.max(1, Number(p2.fps) || 60), s2: true }) + '\n');
        } catch { }
        console.log('h264: [abr2] ' + why + ' → 第二路码率 ' + v + 'kbps（上限 ' + ceiling + '，不重启）');
      };
      if (!ABR2.at) {
        ABR2.at = now; ABR2.gaps0 = h264WsGap2; ABR2.target = ceiling; ABR2.kbps = ceiling;
        apply(ceiling * 0.7, '缓启动（起步 70%）');
        return;
      }
      if (now - ABR2.at < 5000) return;
      const dGap = h264WsGap2 - ABR2.gaps0;
      ABR2.at = now; ABR2.gaps0 = h264WsGap2;
      if (ABR2.target !== ceiling) { ABR2.target = ceiling; ABR2.kbps = ceiling; ABR2.calm = 0; return; }
      if (dGap >= 2) { ABR2.calm = 0; apply(ABR2.kbps * 0.65, '5 秒内 ' + dGap + ' 次跟不上'); }
      else if (dGap === 1) { ABR2.calm = 0; apply(ABR2.kbps * 0.9, '5 秒内 1 次跟不上（温和降）'); }
      else {
        ABR2.calm++;
        if (ABR2.calm >= 3 && ABR2.kbps < ceiling) {
          apply(Math.max(ABR2.kbps * 1.08, ABR2.kbps + (ceiling - ABR2.kbps) / 4), '连续 ' + ABR2.calm + ' 个窗口无卡顿，向上自适应');
          ABR2.calm = 0;
        }
      }
    } catch { }
  }
setInterval(() => { try { h264AbrTick(); } catch { } }, 2000);
// 2026-11-26【自动档按内容调帧率 · 1 秒一次】：
//   探针（nvenc 的 [motion] 帧差）分开得很好：静止 0.0009~0.0013、动态 0.066~0.279。
//   · 静止 ≥30 秒 且 分<0.005 → 降到 30fps（静态锐度不变，省 2/3 的帧与电）；
//   · 一旦有变化（分>0.03）→ **1 秒内**恢复客户端请求的帧率（不给"拖动第一秒就卡"的机会）。
//   只作用于「自动档 + 自研 nvenc 后端」；手动档、mf、ffmpeg 一律不动。
function h264AutoFpsTick() {
  try {
    if (!h264FpsAutoNow()) { h264.autoFpsCap = 0; return; }
    // 2026-11-26【真机踩到】：mf 探针是有的，但 **mf-dual 只认 {"key":1}，不支持运行中改帧率/码率**
    // —— 在 mf 上改 H264_FPS 只改了我们自己的状态显示，编码器还是按启动时的帧率跑（客户端 HUD 也不会变），
    // 等于"假降帧"。所以自动降帧暂时只对 nvenc 生效；等 mf-dual 支持热改帧率（重建 MFT 输出类型）再放开。
    // 2026-11-26（同日）：mf-dual 现在支持热改帧率（stdin {"fps":N} → 改节拍 + sample duration），
    // ⚠ 教训：第一版写成"等到确认（mfHotFpsOk）才启用"，而确认恰恰要靠发一次命令 —— **自己把自己锁死**
    //    （60 秒都没降帧，日志只有"等一下"）。改成直接发；mf-dual 不支持时会回一行"忽略控制"，不影响编码。
    if (!h264.proc || !h264.proc.__native) return;
    if (!h264.motionAt || (Date.now() - h264.motionAt) > 3000) return;
    const score = Number(h264.motionScore) || 0;
    if (score > 0.03) {
      h264.stillSince = 0;
      if (h264.autoFpsCap) { h264.autoFpsCap = 0; h264AutoFpsApply('画面在动 → 恢复帧率'); }
      return;
    }
    if (score < 0.005) {
      if (!h264.stillSince) h264.stillSince = Date.now();
      if (!h264.autoFpsCap && (Date.now() - h264.stillSince) > 30000 && H264_FPS > 30) {
        h264.autoFpsCap = 30;
        h264AutoFpsApply('静止 30 秒 → 降到 30fps（省电/省带宽，静态锐度不变）');
      }
    } else {
      h264.stillSince = 0;
    }
  } catch { }
}
function h264AutoFpsApply(why) {
  try {
    const want = h264.autoFpsCap > 0 ? Math.min(Number(h264.autoFpsBase) || H264_FPS, 30) : (Number(h264.autoFpsBase) || H264_FPS);
    if (!(want > 0)) return;
    if (want === H264_FPS) return;
    // 2026-11-27【P2-7】：取 max —— 原来直接用当前值；若当时已被中继压到 30，就永远回不到 60
    if (h264.autoFpsCap > 0) h264.autoFpsBase = Math.max(Number(h264.autoFpsBase) || 0, Number(H264_FPS) || 0);
    H264_FPS = Math.round(want);
    try { h264.proc.stdin.write(JSON.stringify({ kbps: Number((typeof ABR !== 'undefined' && ABR.kbps) || H264_KBPS), fps: H264_FPS }) + '\n'); } catch { }
    try { console.log('h264: [auto-fps] ' + why + ' → 帧率 ' + H264_FPS + 'fps（自动档，手动档不受影响）'); } catch { }
  } catch { }
}
try { setInterval(function () { try { h264AutoFpsTick(); } catch { } }, 1000).unref?.(); } catch { }
// 2026-11-27【F37 帧率自动（混合模式：宽度/码率由用户定，只调帧率）】
// 以前"帧率自动"在服务端等于手动（页面发 auto:false）→ 除了静止降 30fps 之外没有任何自适应。
// 这里补：动态内容 + 直连 + 装得下用户固定码率 + 不超面板/解码预算 → **热切换**升帧率（不重建编码器）。
// 静态降档由 h264AutoFpsTick 负责（30 秒静止 → 30fps）。
try {
  setInterval(function () {
    try {
      if (H264_MODE_AUTO || !h264FpsAutoNow() || !h264AnyViewer() || !h264.proc) return;
      if (String(PEER_LINK.kind || '') === 'relay') return;
      // 2026-11-27【F47 帧率自动的压力刹车】：这个模式里码率被用户钉死（ABR 不跑）、宽度也由用户定，
      // 一旦链路/设备吃不下就只剩"丢帧"一条路（实测会一直丢）。这里用服务端丢帧做判据：
      //   · 最近 15 秒丢帧 ≥3 → **不升帧率**；
      //   · 连续 2 次压力 → 降一档帧率（热切换，不动宽度/码率），并暂停升档 90 秒；
      //   · 压力消失 → 计数清零。
      try {
        const _dropNowF = Number(h264WsDropCount) || 0;
        const _prevDropF = Number(h264.__fpsDropPrev);
        const _dDropF = Number.isFinite(_prevDropF) ? Math.max(0, _dropNowF - _prevDropF) : 0;
        h264.__fpsDropPrev = _dropNowF;
        const _justRestartF = (Date.now() - (Number(h264.restartAt) || 0) < 15000);
        // 2026-11-27【F49·真背压实测修正】：一次"不读数据"的背压就让服务端在 15 秒窗口里丢了 199 帧，
        // 但旧逻辑按"每窗口 +1 次"记 —— 下一窗口没有新丢帧就把计数清零 → 刹车永远踩不下去（实测帧率一直 120）。
        // 现在：①大突发（≥30 帧/窗口，约 1/3 秒）直接算 2 次；②压力记忆保持 60 秒，安静窗口不清零。
        // 2026-11-27【F50 人味修正】：帧率自动里码率由用户钉死，**降帧率并不能减少网络占用**（每帧更大），
        // 只对"设备解不动"有帮助。所以先分侧别：
        //   · 客户端健康里有"解码帧率明显低于目标 / 解码耗时高" → 设备侧 → 允许降帧率；
        //   · 只有"到达空档大但解码正常" → 网络侧 → 只停止升档 + 给提示，**不降帧率**（降了更糟）；
        //   · 没有客户端健康（原始客户端/旧页面）→ 未知 → 只停止升档，不擅自降。
        let _devSide = false, _netSide = false;
        try {
          const _hd = h264.fpsHealthAt && (Date.now() - Number(h264.fpsHealthAt) < 45000) ? h264.fpsHealth : null;
          if (_hd) {
            const _tgt = Number(H264_FPS) || 60;
            const _dec = Number(_hd.decFps) || 0;
            if (_dec > 0 && _dec < _tgt * 0.85) _devSide = true;
            if (!_devSide && Number(_hd.arrGapMs) >= 600) _netSide = true;
          } else { _netSide = true; }
        } catch { }
        if (!_justRestartF && _dDropF >= 3) {
          h264.fpsPressUntil = Date.now() + 60000;
          // 只有设备侧证据才累计"可降"次数；网络侧/未知只算"停止升档"
          try { h264.fpsBrake = { side: _devSide ? "device" : "network", why: "丢帧 " + _dDropF, at: Date.now() }; } catch { }
          if (_devSide) h264.fpsPressN = (Number(h264.fpsPressN) || 0) + ((_dDropF >= 30) ? 2 : 1);
          else {
            h264.fpsPressN = 0;
            if (!h264.__fpsNetHintAt || Date.now() - h264.__fpsNetHintAt > 120000) {
              h264.__fpsNetHintAt = Date.now();
              try { console.log('h264: [fps] 链路吃紧（丢帧 ' + _dDropF + '）但解码正常 → 不降帧率（降了每帧更大、更堵）；建议改用「码率自动」'); } catch { }
            }
          }
          try { if (_devSide) console.log("h264: [fps] 设备跟不上（15 秒丢帧 " + _dDropF + "，解码帧率低）→ 本轮不升帧率（第 " + h264.fpsPressN + "/2 次）"); } catch { }
          if (h264.fpsPressN >= 2) {
            const _curF = Number(H264_FPS) || 30;
            const _nextF = (_curF > 60) ? 60 : ((_curF > 30) ? 30 : 0);
            if (_nextF > 0 && _nextF < _curF) {
              const _oldFp = _curF;
              H264_FPS = _nextF;
              try { h264.proc.stdin.write(JSON.stringify({ kbps: Number(H264_KBPS) || 0, fps: H264_FPS }) + "\n"); } catch { }
              try { console.log("h264: [fps] 连续 2 次压力 → 帧率降一档 " + _oldFp + " → " + H264_FPS + "fps（热切换，宽度/码率不动，90 秒内不再升）"); } catch { }
              try { h264LogEvent("帧率自动: 压力降帧率 " + _oldFp + "→" + H264_FPS); } catch { }
              h264.__fpsHoldUntil = Date.now() + 90000;
            }
            h264.fpsPressN = 0;
          }
          return;
        } else if (!_justRestartF && h264.fpsPressN) {
          // 2026-11-27【F49】：只有"压力记忆过期"才清零（安静 60 秒），不再一个安静窗口就清。
          if (Date.now() > (Number(h264.fpsPressUntil) || 0)) h264.fpsPressN = 0;
        }
      } catch { }
      try { if (Date.now() < (Number(h264.__fpsHoldUntil) || 0)) return; } catch { }
      const _freshM = h264.motionAt && (Date.now() - Number(h264.motionAt)) < 5000;
      const _mo = _freshM ? (Number(h264.motionScore) || 0) : null;
      if (!(_mo !== null && _mo >= 0.01)) return;            // 只有动态内容才升
      const _px = (Number(H264_W) || 0) * (Number(H264_H) || 0);
      if (!(_px > 0)) return;
      const _cfgK = Number(H264_KBPS) || 0;
      const _decPix = Number(h264.clientDecPix) || 0;
      const _panel = Number(h264.panelHz) || 0;
      // 2026-11-27【F48 体验优先】：帧率上限 60 → 设备能力（改帧率走热切换，不黑屏）
      let _ceilF = Math.min(120, Number(fpsCap) || 120, _panel >= 30 ? _panel : 120);
      if (_decPix > 0) { while (_ceilF > 30 && _ceilF * _px > _decPix) _ceilF = (_ceilF === 60) ? 30 : Math.floor(_ceilF / 2); }
      let _target = 30;
      for (const _s of [120, 90, 60, 30]) { if (_s <= _ceilF) { _target = _s; break; } }
      if (_target <= 30) return;
      const _bpp = (_target > 30) ? 0.09 : 0.12;
      const _need = Math.round(_px * _target * _bpp / 1000);
      if (_cfgK > 0 && _need > _cfgK) {
        // 2026-11-27【F41】：原来每 15 秒刷一条"装不下 60fps → 维持 60fps"（自相矛盾且刷屏）。
        // 现在：文案说清"保持当前帧率"，并且同一原因 1 分钟内只打一次。
        try {
          const _whyF = "need>" + _target + "@" + _need + "/" + _cfgK;
          const _nowF = Date.now();
          if (h264.__fpsLogWhy !== _whyF || !h264.__fpsLogAt || _nowF - h264.__fpsLogAt > 60000) {
            h264.__fpsLogWhy = _whyF; h264.__fpsLogAt = _nowF;
            console.log('h264: [fps] 动态内容，但用户固定码率 ' + _cfgK + 'kbps 装不下 ' + _target + 'fps（要 ' + _need + 'kbps）→ 保持当前 ' + H264_FPS + 'fps');
          }
        } catch { }
        return;
      }
      if (_target !== H264_FPS) {
        const _oldF3 = H264_FPS;
        H264_FPS = _target;
        try { h264.proc.stdin.write(JSON.stringify({ kbps: _cfgK || H264_KBPS, fps: H264_FPS }) + '\n'); } catch { }
        try { console.log('h264: [fps] 帧率自动（动态 ' + _mo.toFixed(3) + '）' + _oldF3 + ' → ' + H264_FPS + 'fps（热切换，宽度/码率不动）'); } catch { }
        h264.__fpsUpAt = Date.now(); h264.fpsUpFrom = _oldF3; h264.fpsUpAt = Date.now();
      }
    } catch { }
  }, 15000).unref?.();
} catch { }

// 2026-11-22【弱后端自动降档 · 混合显卡真机实测】核显（mf）和 ffmpeg 兜底路的瓶颈**不是 CPU**，
// 而是"等 GPU/回读"：AMD 610M + HDR 实测 2304×1440 只能 25~54fps（map 10~25ms/帧），1280×800 能到 59。
// 这类机器光靠"客户端报解码失败"收敛太慢（用户先卡好几秒），所以这里直接看**编码器实际出帧**：
// 连续两个 5 秒窗口低于目标 70% → 自动降一档（内部请求：不落盘、也不受"共享主路不许降宽"的限制）。
// 恢复（升档）不在这里做：等页面自己请求，或用户手动选。
let _fpsProbeAt = 0, _fpsProbeFrames = 0, _fpsLowWin = 0, _fpsCoolUntil = 0;
// 2026-11-22（真机补）：核显上"分辨率越低越快"并不成立 —— HDR tonemap 是**每帧固定开销**
// （AMD 610M 实测：2304 时 29fps、1440 时 47~51fps、1080 时只有 32~39fps）。
// 所以降档要像爬山：记住"最好的一档"，降下去如果反而更差就退回去并锁一段时间，别一路走到 1280。
let _autoBest = { w: 0, fps: 0, at: 0 };
// 上一次是「自动降档」改的宽度：只有这种情况才允许退回去。客户端自己选的档位不抢。
let _autoLastW = 0;
const AUTO_TIER_STEPS = [2560, 2432, 2368, 2304, 2048, 1920, 1600, 1440, 1280];
setInterval(() => {
  try {
    if (!h264.proc || !h264AnyViewer()) {
      _fpsProbeAt = 0; _fpsLowWin = 0;
      _autoBest = { w: 0, fps: 0, at: 0 }; _autoLastW = 0;   // 没人看了：下次会话重新爬山
      return;
    }
    let backend = '';
    try { backend = h264EncBackend(); } catch (e) { backend = ''; }
    if (backend === 'nvenc') { _fpsProbeAt = 0; _fpsLowWin = 0; return; }   // NVENC 不是这个瓶颈
    const now = Date.now();
    const frames = Number(h264.frames) || 0;
    if (!_fpsProbeAt) { _fpsProbeAt = now; _fpsProbeFrames = frames; _fpsLowWin = 0; return; }
    const dt = (now - _fpsProbeAt) / 1000;
    if (dt < 4.5) return;
    // 计数器在"编码器重建/切换后端"时会归零或跳变 → 只接受合理区间，避免算出负 fps 或天文数字。
    if (frames < _fpsProbeFrames) { _fpsProbeFrames = frames; return; }
    const fps = (frames - _fpsProbeFrames) / dt;
    _fpsProbeAt = now; _fpsProbeFrames = frames;
    const target = Number(H264_FPS) || 60;
    if (!(fps >= 0) || fps > target * 1.6) { _fpsLowWin = 0; return; }
    // 爬起来：哪一档跑得最顺就记下来（后面降过头可以用来退回去）
    if (fps > _autoBest.fps) { _autoBest = { w: H264_W, fps: fps, at: now }; }
    if (fps >= target * 0.7) { _fpsLowWin = 0; return; }
    _fpsLowWin++;
    try {
      console.log('h264: [autotier] 实际出帧 ' + Math.round(fps) + 'fps（目标 ' + target
        + '，后端 ' + backend + '，' + H264_W + 'px）→ 连续低 ' + _fpsLowWin + ' 个窗口'
        + (_autoBest.w ? ('；最佳 ' + _autoBest.w + 'px/' + Math.round(_autoBest.fps) + 'fps') : ''));
    } catch (e) { }
    if (_fpsLowWin < 2 || now < _fpsCoolUntil) return;
    // 降过头了：当前这档比"最佳档"差 >10% → 退回最佳档，并锁 10 分钟不再折腾
    if (_autoBest.w > H264_W && _autoLastW === H264_W && _autoBest.fps > fps * 1.1 && (now - _autoBest.at) < 300000) {
      _fpsCoolUntil = now + 600000;
      _fpsLowWin = 0;
      try {
        console.log('h264: [autotier] 现在 ' + H264_W + 'px/' + Math.round(fps) + 'fps 比之前 '
          + _autoBest.w + 'px/' + Math.round(_autoBest.fps) + 'fps 更差 → 退回 ' + _autoBest.w + 'px 并锁 10 分钟');
      } catch (e) { }
      try {
        fetch('http://127.0.0.1:' + port + '/h264-quality?k=' + encodeURIComponent(KEY), {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ width: _autoBest.w, auto: true, internal: true, persist: false }),
        }).catch(() => { });
      } catch (e) { }
      return;
    }
    let next = 0;
    for (let i = 0; i < AUTO_TIER_STEPS.length; i++) {
      if (AUTO_TIER_STEPS[i] < H264_W) { next = AUTO_TIER_STEPS[i]; break; }
    }
    if (!next) { _fpsLowWin = 0; return; }
    _fpsCoolUntil = now + 20000;
    _fpsLowWin = 0;
    _autoLastW = next;
    try {
      console.log('h264: [autotier] ' + H264_W + 'px → ' + next + 'px（后端 ' + backend
        + ' 撑不住，自动降一档；不写配置）');
    } catch (e) { }
    try {
      fetch('http://127.0.0.1:' + port + '/h264-quality?k=' + encodeURIComponent(KEY), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ width: next, auto: true, internal: true, persist: false }),
      }).catch(() => { });
    } catch (e) { }
  } catch (e) { }
}, 5000).unref?.();
setInterval(() => { try { h264Abr2Tick(); } catch { } }, 2000);

// 2026-11-26【中继自动档 · 运行中抬档】（用户定：阶梯落盘 + 稳定 60 秒抬一档；
// 接受"抬档要重建编码器、画面冻结 1~2 秒"这一次代价）
// 为什么需要：阶梯原来只在**会话结束时**按"整场是否干净"抬一级，而手机用户一场常常只有几十秒
// → 真中继的机器可能连坐十几场都停在最低级（客户看到的就是"永远这么糊"）。现在补上"运行中也能升"，
// 并且保证升坏了能退回去。
// 证据（缺一不抬）：①全自动档 ②链路判定=relay（直连本来就不限制，不用抬）③有观众 + 编码器在跑
// ④最近 60 秒 wsGap / wsDrop / 丢音频块 **零增长** ⑤不在起流宽限内 ⑥不在冷却期
// 抬档后 20 秒观察窗（前 3 秒不计，避开重建本身的抖动）：一出现坏信号 → **立刻回退一档并锁 10 分钟**
// （防"升上去就卡"的振荡，也防把用户当试验田）。冷却到期自动解除；会话结束的整场判定照旧，两者不冲突。
const TIER_COOL_MS = 10 * 60 * 1000;
const TIER_CLEAN_MS = 60 * 1000;
const TIER_PROBE_MS = 20 * 1000;
let TIER_COOL_UNTIL = 0;
let TIER_PROBE = null;                                   // { at, gap, drop, audio }
let TIER_CLEAN = { at: 0, gap: 0, drop: 0, audio: 0 };
function h264TierTick() {
  try {
    if (!H264_MODE_AUTO) { TIER_CLEAN.at = 0; return; }
    if (!h264AnyViewer() || !h264.proc) { TIER_CLEAN.at = 0; TIER_PROBE = null; return; }
    if (PEER_LINK.kind !== 'relay') { TIER_CLEAN.at = 0; return; }
    if (Date.now() < LINK_GRACE_UNTIL) { TIER_CLEAN.at = 0; return; }
    const now = Date.now();
    const gap = Number(h264WsGap1) || 0, drop = Number(h264WsDropCount) || 0, audio = Number(audioDropChunks) || 0;
    const worse = (p) => (gap > p.gap) || (drop > p.drop) || (audio > p.audio);
    if (TIER_PROBE) {
      if (now < TIER_PROBE.at) return;                   // 重建抖动期不计
      if (now - TIER_PROBE.at < TIER_PROBE_MS) {
        if (!worse(TIER_PROBE)) return;
        const dg = gap - TIER_PROBE.gap, dd = drop - TIER_PROBE.drop, da = audio - TIER_PROBE.audio;
        const before = AUTO_TIER;
        AUTO_TIER = Math.max(0, AUTO_TIER - 1);
        TIER_PROBE = null; TIER_CLEAN.at = 0; TIER_COOL_UNTIL = now + TIER_COOL_MS;
        try { saveH264QualityState(); } catch { }
        try {
          console.log('h264: [policy] 抬档后卡顿（gap+' + dg + ' 丢帧+' + dd + ' 丢音频+' + da
            + '）→ 退回第 ' + (AUTO_TIER + 1) + '/' + RELAY_AUTO_LADDER.length + ' 级，锁 10 分钟不再自动抬');
        } catch { }
        try { h264LogEvent('策略: 中继自动档 ' + (before + 1) + '→' + (AUTO_TIER + 1) + ' 级（抬档失败已回退，锁 10 分钟）'); } catch { }
        return;
      }
      TIER_PROBE = null;                                 // 观察通过
    }
    if (now < TIER_COOL_UNTIL) { TIER_CLEAN.at = 0; return; }
    if (!TIER_CLEAN.at) { TIER_CLEAN = { at: now, gap: gap, drop: drop, audio: audio }; return; }
    if (worse(TIER_CLEAN)) { TIER_CLEAN = { at: now, gap: gap, drop: drop, audio: audio }; return; }
    if (now - TIER_CLEAN.at < TIER_CLEAN_MS) return;
    if (AUTO_TIER >= RELAY_AUTO_LADDER.length - 1) { TIER_CLEAN.at = 0; return; }
    const before = AUTO_TIER;
    AUTO_TIER = Math.min(RELAY_AUTO_LADDER.length - 1, AUTO_TIER + 1);
    TIER_CLEAN.at = 0;
    TIER_PROBE = { at: now + 3000, gap: gap, drop: drop, audio: audio };
    try { h264.tierAdvancedAt = now; } catch { }     // 本场已运行中抬过档（会话结束不再重复抬）
    try { saveH264QualityState(); } catch { }
    const s = RELAY_AUTO_LADDER[AUTO_TIER];
    try {
      console.log('h264: [policy] 中继自动档抬档：第 ' + (before + 1) + ' → ' + (AUTO_TIER + 1) + '/' + RELAY_AUTO_LADDER.length
        + ' 级（60 秒零卡顿）→ 目标 ' + s.w + '@' + s.fps + '/' + Math.round(s.kbps / 1000) + 'M（重建一次，画面停 1~2 秒）');
    } catch { }
    try { h264LogEvent('策略: 中继自动档 运行中抬档 ' + (before + 1) + '→' + (AUTO_TIER + 1) + ' 级'); } catch { }
    try {
      let _cid = String(h264.activeCid || '');
      if (!_cid) { try { for (const _w of h264.clients) { if (_w && _w.__cid) { _cid = String(_w.__cid); break; } } } catch { } }
      fetch('http://127.0.0.1:' + port + '/h264-quality?k=' + encodeURIComponent(KEY), {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ width: s.w, fps: s.fps, kbps: s.kbps, auto: true, internal: true, persist: false, client: _cid }),
      }).catch(() => { });
    } catch { }
  } catch { }
}
try { setInterval(function () { try { h264TierTick(); } catch { } }, 5000).unref?.(); } catch { }

  // ---- 2026-11-17（配置热重载）：改 product.config.json 不用重启就生效 ----
  // 用户反馈「我能改配置但好像不生效」：原来配置只在进程启动时 readFileSync 一次。
  // 现在的规则（只跟随，不抢用户的手动选择）：
  //   · 配置里的 width/fps/kbps 变了 → 如果**当前运行值等于旧配置值**（说明没人手动改过），就跟着改；
  //   · 如果当前是有人手动设过的值，只记一条日志提示「配置已改但未覆盖手动值」，不打断用户；
  //   · kbps/fps 变化走热更新（不重启）；width 变化才重启编码器（分辨率必须重建）。
  const CFG_FILE = join(HERE, 'product.config.json');
  let cfgMtime = 0;
  let cfgH264Seen = { width: Number(cfgH264.width) || 0, fps: Number(cfgH264.fps) || 0, kbps: Number(cfgH264.kbps) || 0 };
  try { cfgMtime = statSync(CFG_FILE).mtimeMs; } catch { }
  function h264CfgReload() {
    try {
      let st = null;
      try { st = statSync(CFG_FILE); } catch { return; }
      if (st.mtimeMs === cfgMtime) return;
      cfgMtime = st.mtimeMs;
      paPhase('config:reload');
      let j = null; try { j = JSON.parse(readFileSync(CFG_FILE, 'utf8').replace(/^\uFEFF/, '')); } catch (e) { console.log('h264: 配置热重载失败（JSON 解析错误）: ' + String(e && e.message || e)); return; }
      const h = (j && j.screen && j.screen.h264) || {};
      // 2026-11-20：mf 开关也参与热重载（省一次重启就能验/回滚）。
      // 只改"下次起流选谁"，**不会**打断当前正在跑的编码器（避免热改把用户画面掐断）。
      try {
        const mfNext = !!(h.encoders && h.encoders.mf === true);
        if (mfNext !== H264_MF_CFG) {
          H264_MF_CFG = mfNext;
          cfgH264.encoders = Object.assign({}, h.encoders || {});
          console.log('h264: [mf] 配置开关 screen.h264.encoders.mf → ' + mfNext
            + '（' + (mfNext ? '下次起流用 mf-dual' : '下次起流回到 nvenc/ffmpeg') + '；不打断当前编码器）');
        }
      } catch { }
      const num = (v) => (Number(v) > 0 ? Number(v) : 0);
      const nw = num(h.width), nf = num(h.fps), nk = num(h.kbps);
      const out = [];
      let needRestart = false;
      if (nw && nw !== cfgH264Seen.width) {
        // 配置是运维/用户的显式动作 -> 一律应用（会覆盖界面里的手动值，这是预期行为）
        H264_W = evenDown(Math.max(640, Math.min(CAP_W, nw)));
        H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
        out.push('width ' + cfgH264Seen.width + '->' + nw);
        needRestart = true;
        cfgH264Seen.width = nw; cfgH264.width = nw;
      }
      if (nf && nf !== cfgH264Seen.fps) {
        H264_FPS = Math.max(10, Math.min(240, nf)); out.push("fps " + cfgH264Seen.fps + "->" + nf);
        cfgH264Seen.fps = nf; cfgH264.fps = nf;
      }
      if (nk && nk !== cfgH264Seen.kbps) {
        H264_KBPS = Math.max(2000, Math.min(100000, nk)); out.push("kbps " + cfgH264Seen.kbps + "->" + nk);
        cfgH264Seen.kbps = nk; cfgH264.kbps = nk;
      }
      if (h.maxWidth != null) cfgH264.maxWidth = num(h.maxWidth);
      if (h.intraRefreshMs != null) { try { H264_IR_MS = Math.max(0, Number(h.intraRefreshMs) || 0); } catch { } }
      if (!out.length) { console.log('h264: 配置文件有改动，但画质相关字段没变（或被手动值占着），不动作'); return; }
      console.log('h264: 配置热重载 → ' + out.join('；'));
      // 让 ABR 以新的上限重新起算
      try { h264AbrReset(); } catch { }
      if (h264.proc && !needRestart) {
        if (h264.proc.__mf) {
          console.log('h264: [mf] mf-dual 不认热更新命令 → 码率/帧率改动要等下次起流才生效');
        } else {
          try { h264.proc.stdin.write(JSON.stringify({ kbps: H264_KBPS, fps: H264_FPS }) + '\n'); console.log('h264: 配置热重载已热更新到编码器（不重启）'); } catch { }
        }
      }
      if (needRestart && h264AnyViewer()) { console.log('h264: 配置热重载改了分辨率 → 重启编码器生效'); try { h264ForceRestart('config-reload'); } catch { } }
    } catch (e) { try { console.log('h264: 配置热重载异常: ' + String(e && e.message || e)); } catch { } }
  }
  setInterval(() => { try { h264CfgReload(); } catch { } }, 5000);

  // 2026-11-18（用户要求：设置面板里画质那一栏能直接改配置）：
  // 手动改画质（auto !== true）时，把 width/fps/kbps **写回 product.config.json** ——
  // 这样"界面上看到的值"和"配置文件"永远一致，重启后也还是这个值。
  // 防抖 1.5 秒：用户连点下拉框时只写一次文件。
  let cfgSaveTimer = null;
  function persistQualityToConfig(why) {
    try {
      if (cfgSaveTimer) clearTimeout(cfgSaveTimer);
      cfgSaveTimer = setTimeout(() => {
        cfgSaveTimer = null;
        try {
          const j = JSON.parse(readFileSync(CFG_FILE, 'utf8').replace(/^\uFEFF/, ''));
          j.screen = j.screen || {};
          j.screen.h264 = j.screen.h264 || {};
          // 2026-11-18（面板审计结论）：**用户选什么就持久化什么** —— 面板就是配置。
          // 不做"按设备探测上限钳制"：探测值是保守的（这台平板报 1920，实际能解 2304/2368），
          // 用它钳制会让"面板选了 2304、配置写 1920"，等于又回到"面板不等于配置"。
          // 真解不动时由**证据驱动**降档：客户端报 devFail / paWsCapSet 时才把配置改成低一档。
          j.screen.h264.width = H264_W;
          // 2026-11-18（现场：配置被写成 240fps → 看门狗连续失败）：屏幕最高 120Hz，240 会把编码器拖死。
          j.screen.h264.fps = Math.min(120, Number(H264_FPS) || 90);
          j.screen.h264.kbps = H264_KBPS;
          writeFileSync(CFG_FILE, JSON.stringify(j, null, 4), 'utf8');
          // 自己写的不算"外部改动"，把基线同步掉，免得热重载重复处理
          cfgH264Seen = { width: H264_W, fps: H264_FPS, kbps: H264_KBPS };
          cfgH264.width = H264_W; cfgH264.fps = H264_FPS; cfgH264.kbps = H264_KBPS;
          try { cfgMtime = statSync(CFG_FILE).mtimeMs; } catch { }
          console.log('h264: 已写回配置文件 → ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps（' + (why || '设置面板') + '）');
        } catch (e) { console.log('h264: 写配置文件失败: ' + String((e && e.message) || e)); }
      }, 1500);
    } catch { }
  }

// ---- 2026-11-17（真机现场抓到）：编码器**进程活着但不再出帧** ----
// 现场证据：nvenc 进程 CPU 完全归零、`dualFrames.s1` 三秒不长、平板画面定格，
// 而服务端因为 `h264.proc` 还在，**完全不知道**（`h264.lastFrameAt` 以前只写不读）。
// 页面那一侧的看门狗只会"重建接收端"——编码器没帧，重建一百次也没用。
// 这里补服务端兜底：有观众 + 进程在 + 超过 5 秒没新帧 → 杀掉它，让既有的 exit 逻辑重新拉起；
// 连续 3 次还是不行 → 2 分钟内改用 ffmpeg（和编码器自己故障退出的降级口径一致）。
let h264WdogStrikes = 0;
let h264WdogLastAct = 0;
setInterval(() => {
  try {
    if (!h264.proc || h264.killPending) return;
    if (!h264AnyViewer()) return;                                  // 没人看就不管（停编码器是正常行为）
    const startedAt = Number(h264.startedAt) || 0;
    if (!startedAt || Date.now() - startedAt < 12000) return;       // 启动/初始化期不判（NVENC 建会话要几秒）
    if (Date.now() - h264WdogLastAct < 15000) return;               // 刚动过手，给它 15 秒观察期
    const base = Number(h264.lastFrameAt) || startedAt;
    const stale = Date.now() - base;
    if (stale < 2000) { h264WdogStrikes = 0; return; }               // 帧是新的：清零计数
    if (stale < 5000) return;                                        // 2~5 秒：观察，不动手
    // F16：侧车拉起窗口内不判（Windows CreateProcess 同步阻塞，主线程读不到帧是"我们卡了"，
    // 不是"编码器死了"）。窗口 3 秒，只观察不动手，且日志限流 10 秒一次。
    if (Date.now() < Number(sidecarSpawnUntil || 0)) {
      if (!h264.__wdogSpawnNotedAt || Date.now() - h264.__wdogSpawnNotedAt > 10000) {
        h264.__wdogSpawnNotedAt = Date.now();
        try { console.log('[h264-wdog] 侧车正在拉起（主线程会卡几秒）→ 本轮不判编码器，避免误重启'); } catch { }
      }
      return;
    }
    h264WdogLastAct = Date.now();
    h264WdogStrikes++;
    console.log('[h264-wdog] 编码器 ' + Math.round(stale) + 'ms 没有出帧（进程在、观众在）→ 强制重启（第 ' + h264WdogStrikes + ' 次）');
    try { h264.proc.kill(); } catch { }                             // exit 处理器会负责重拉
    if (h264WdogStrikes >= 3) {
      h264WdogStrikes = 0;
      h264.nativeDownUntil = Date.now() + 120000;
      console.log('[h264-wdog] 连续 3 次没救回来 → 2 分钟内改用 ffmpeg');
    }
  } catch { }
}, 4000).unref?.();
function processH264Buffer() {
  // 安全阀（2026-11-05）：fMP4 分片很小，正常不会堆到几 MB；一旦解析卡住，
  // Buffer.concat 会让内存 O(n²) 涨上去（实测把 node 吃到 1.5GB 后接口全超时）。
  if (h264.pending && h264.pending.length > 8 * 1024 * 1024) {
    h264.pending = Buffer.alloc(0);
    h264.initInfo = null;
    console.log('h264: 解析缓冲异常堆积（>8MB），已重置');
  }
  for (;;) {
    if (!h264.pending || h264.pending.length < 8) return;
    const boxes = mp4Boxes(h264.pending, 0, h264.pending.length);
    if (!boxes.length) return;
    if (!h264.initInfo) {
      // 等 ftyp+moov 齐全
      let ftyp = null, moov = null;
      for (const b of boxes) { if (b.type === 'ftyp') ftyp = b; if (b.type === 'moov') moov = b; }
      if (!ftyp || !moov) {
        if (h264.pending.length > 2 * 1024 * 1024) h264.pending = Buffer.alloc(0);
        return;
      }
      const initBuf = h264.pending.subarray(0, moov.end);
      const info = h264ParseMoov(initBuf);
      const isHevcInit = !!info.hvcC;
      h264.initInfo = {
        avcC: info.avcC || null,
        hvcC: info.hvcC || null,
        kind: isHevcInit ? 'hevc' : 'h264',
        sampleEntry: info.sampleEntry || (isHevcInit ? 'hvc1' : 'avc1'),
        timescale: info.timescale || 1000,
        width: info.width || H264_W,
        height: info.height || H264_H,
        codec: isHevcInit ? hevcCodecString(info.hvcC) : h264CodecString(info.avcC),
        sprop: null
      };
      if (isHevcInit) {
        // 2026-11-23【误判修复·我造成的】：只要解析出过 HEVC 参数集，就证明这台机器**真的能编 HEVC**。
        // 之后即使偶发 `init stream 1` 失败，也绝不能再判成"老卡不支持 HEVC"而永久降级
        // （本机 RTX 5070 就被这样误杀过：两次瞬时失败 → 永久 H.264，手机跟着被压）。
        try { h264.hevcEverWorked = true; } catch { }
        const hi = hevcHvcCInfo(info.hvcC);
        if (hi && hi.vps.length && hi.sps.length && hi.pps.length) {
          h264.initInfo.sprop = {
            vps: hi.vps[0].toString('base64'),
            sps: hi.sps[0].toString('base64'),
            pps: hi.pps[0].toString('base64'),
            profile: String(hi.profile),
            level: String(hi.level),
            tier: String(hi.tier),
            vpsLen: hi.vps[0].length, spsLen: hi.sps[0].length, ppsLen: hi.pps[0].length,
          };
        }
      }
  console.log('h264: init ' + h264.initInfo.codec + ' ' + h264.initInfo.width + 'x' + h264.initInfo.height
    + (isHevcInit ? (' [hevc ' + h264.initInfo.sampleEntry + ' VPS/SPS/PPS='
      + (h264.initInfo.sprop ? (h264.initInfo.sprop.vpsLen + '/' + h264.initInfo.sprop.spsLen + '/' + h264.initInfo.sprop.ppsLen) : '缺失')
      + ' level=' + (h264.initInfo.sprop ? h264.initInfo.sprop.level : '?') + ']')
      : ''));
      for (const ws of h264.clients) h264SendInit(ws);
      h264.pending = h264.pending.subarray(moov.end);
      continue;
    }
    // 一段：moof + mdat
    const moof = boxes.find((b) => b.type === 'moof');
    if (!moof) {
      // 没有 moof 说明是残片/未知盒：丢掉到下一个 moof 之前
      const next = boxes.find((b) => b.type === 'moof');
      h264.pending = Buffer.alloc(0);
      return;
    }
    const moofEndIdx = boxes.indexOf(moof);
    const mdat = boxes.slice(moofEndIdx + 1).find((b) => b.type === 'mdat');
    if (!mdat) return;   // 等 mdat 到齐
    const moofBuf = h264.pending.subarray(moof.start, moof.end);
    const mdatBuf = h264.pending.subarray(mdat.start, mdat.end);
    let samples = [];
    try { samples = h264ExtractSamples(moofBuf, mdatBuf, h264.initInfo.kind); } catch { samples = []; }
    for (const s of samples) {
      h264.tsUs = (h264.tsUs || 0) + Math.round(1e6 / H264_FPS);
      for (const ws of h264.clients) h264SendFrame(ws, h264.tsUs, s.key, s.data);
      h264RtcSendFrame({ ts: h264.tsUs, key: s.key, data: s.data });
      if (wtSrv) { try { h264.frameSeq = (h264.frameSeq || 0) + 1; wtSrv.broadcast({ id: h264.frameSeq, key: s.key, data: s.data }); } catch { } }
      feed264(s.key, s.data);
      // 送达侧帧率：MJPEG 流退役后，帧只通过「WebCodecs 客户端」或「B 方案侧车」交给手机，
      // 这里按"这一帧确实有人要"记一次（同一帧推给多路只算一帧，靠 tsUs 去重）。
      if (h264.clients.size || rtc264Status.sessions > 0) notePush(h264.tsUs);
    }
    h264.frames += samples.length;
    // 2026-11-20（真 bug，接入 mf-dual 时发现）：这里**从来没写过 h264.lastFrameAt** ——
    // 只有 native 解析器写。于是 ffmpeg 兜底路径下看门狗每约 16 秒就判定"编码器没出帧（进程在、观众在）"
    // 并强制重启 ffmpeg（日志 [h264-wdog] ... 没有出帧 + ffmpeg exit null）。
    // 影响面：所有走 ffmpeg 兜底的机器（AMD/Intel 核显、混合显卡模式、无 NVENC 的 PC）都会周期性卡一下。
    if (samples.length) h264.lastFrameAt = Date.now();
    // 2026-11-17（②的验收计量）：切档会重建编码器，用户会看到 1~2 秒画面停住。
    // 这里在"重建后第一帧回来"时打一行，把**实际中断时长**记下来 —— 有了数字才能验收
    // "切档中断 <1s"，也才能在以后调参数时看到变好还是变坏。
    if (h264.restartAt && samples.length) {
      const _gap = Date.now() - h264.restartAt;
      console.log('[switch] 切档中断 ' + _gap + 'ms（' + (h264.restartWhy || '画质变更') + ' → 首帧回来 '
        + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps codec=' + H264_CODEC + '）');
      h264.restartAt = 0; h264.restartWhy = '';
    }
    if (h264.frames > 0 && H264_CAPABLE !== true) h264MarkAvailable();
    h264.pending = h264.pending.subarray(mdat.end);
    continue;
  }
}
// ---- WebRTC DataChannel 传输（UDP 语义：无序、不重传）--------------------
const h264RtcChannels = new Set();

function h264RtcSendFrame(frame) {
  if (h264RtcChannels.size === 0) return;
  const CHUNK = 8000;
  const total = frame.data.length;
  let off = 0;
  while (off < total) {
    const part = frame.data.subarray(off, Math.min(off + CHUNK, total));
    const head = Buffer.alloc(14);
    head[0] = off === 0 ? (part.length === total ? 0 : 1) : (off + part.length >= total ? 3 : 2);
    head.writeInt32BE(frame.ts, 1);
    head[5] = frame.key ? 1 : 0;
    head.writeUInt32BE(total, 6);
    head.writeUInt32BE(off, 10);
    const msg = Buffer.concat([head, part]);
    for (const ch of h264RtcChannels) {
      try { if (ch.readyState === 'open' && ch.bufferedAmount < 256 * 1024) ch.send(msg); } catch { }
    }
    off += part.length;
  }
}
// 2026-11-17：同 attachH264Ws 的问题 —— wireServer 跑 3 次，单例 wss 会挂 3 个 connection 处理器。
let __h264RtcConnBound = false;
function attachH264Rtc(server, key) {
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { try { socket.destroy(); } catch { } return; }
    if (url.pathname !== '/h264-rtc') return;
    if (!sourceAllowed(req) || !authorized(req, url)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    try { socket.setNoDelay(true); } catch { }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });
  if (__h264RtcConnBound) return;
  __h264RtcConnBound = true;
  wss.on('connection', (ws) => {
    let pc = null;
    let channels = [];
    const cleanup = () => {
      for (const ch of channels) { try { h264RtcChannels.delete(ch); } catch { } }
      channels = [];
      try { if (pc) pc.close(); } catch { }
      pc = null;
    };
    ws.on('close', cleanup);
    ws.on('message', async (raw) => {
      let msg = null;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (!msg || msg.type !== 'offer' || !msg.sdp) return;
      try {
        pc = new RTCPeerConnection({ iceServers: [] });
        pc.ondatachannel = (ev) => {
          const ch = ev.channel;
          if (ch.label !== 'frames') return;
          ch.binaryType = 'arraybuffer';
          ch.onopen = () => { h264RtcChannels.add(ch); h264Start(); };
          ch.onclose = () => { h264RtcChannels.delete(ch); };
          channels.push(ch);
        };
        await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        try { ws.send(JSON.stringify({ type: 'answer', sdp: pc.localDescription.sdp })); } catch { }
      } catch (e) {
        try { ws.send(JSON.stringify({ type: 'answer-error', error: String(e.message || e) })); } catch { }
        cleanup();
      }
    });
    ws.on('error', () => { });
    setTimeout(function () { try { console.log('[ws-conn] msgListeners=' + ws.listenerCount('message') + ' connListeners=' + h264Wss.listenerCount('connection') + ' upgradeListeners=' + server.listenerCount('upgrade')); } catch (e) { } }, 200);
  });
}
// 采集链的滤镜（hwdownload → 可选裁剪 → 缩放到指定宽度）。
// 2026-11-11（B2）：抽成"带宽度参数"，因为两路模式要给每一路各接一份、各自缩放到自己的宽度。
function h264FilterChain(width) {
  let vf = 'hwdownload,format=bgra';
  if (H264_RECT && H264_RECT.w >= 16 && H264_RECT.h >= 16) {
    const x = Math.max(0, Math.round(H264_RECT.x / 2) * 2);
    const y = Math.max(0, Math.round(H264_RECT.y / 2) * 2);
    const w = Math.max(16, Math.round(H264_RECT.w / 2) * 2);
    const h = Math.max(16, Math.round(H264_RECT.h / 2) * 2);
    vf += ',crop=' + w + ':' + h + ':' + x + ':' + y;
  }
  // 2026-11-06：不再显式接 format=nv12 —— 交给编码器声明 -pix_fmt nv12，
  // swscale 在缩放的同一次 pass 里就把 BGRA 转成 NV12（实测 1920×1200@60 少约 25% CPU，输出完全一致）。
  vf += ',scale=' + width + ':-2:flags=lanczos+accurate_rnd';
  return vf;
}
function h264Filter() {
  return '[0:v]' + h264FilterChain(H264_W) + '[v]';
}

// 2026-11-12（intra-refresh）：GOP 与关键帧间隔。
// 关闭时（H264_IR_MS<=0）返回原样：GOP = fps/2（0.5 秒），由编码器周期性插 IDR。
// 打开时：GOP = 一个刷新周期折合的帧数（按**时间**算，任何帧率下都是 0.5 秒），
//   同时按同样的时间间隔强制真关键帧 —— 这样"新设备连入 / 丢包恢复"等待关键帧的时间
//   在任何帧率下都是 0.5 秒（用帧数会走样：60 帧在 30fps 是 2 秒）；关键帧体积实测
//   从 330~490KB 降到 ~110KB。
//   注意 -forced-idr 1 必须给：ffmpeg 默认把强制关键帧当成 FORCEINTRA，
//   在 -intra-refresh 模式下不会产生真正的 IDR（实测 5 秒里一个 IDR 都没有）。
function h264GopArgs(fps) {
  const f = Math.max(1, Math.round(Number(fps) || H264_FPS));
  if (!(H264_IR_MS > 0) || H264_ENCODER !== 'nvenc') {
    return { gop: String(Math.max(1, Math.round(f / 2))), extra: [] };
  }
  const gopN = Math.max(1, Math.min(600, Math.round(f * H264_IR_MS / 1000)));
  const sec = (gopN / f).toFixed(3);
  return {
    gop: String(gopN),
    extra: ['-intra-refresh', '1', '-forced-idr', '1', '-force_key_frames', 'expr:gte(t,n_forced*' + sec + ')'],
  };
}

// 2026-11-17（码率自适应）：NVENC 的码率控制参数。vbr = 内容自适应（CQ 定质量、maxrate 封顶），
// cbr = 老行为（固定码率）。延迟相关参数（p1/ull/zerolatency/lookahead 0/surfaces 2）两边一致。
function nvencRcArgs(kbps, kind) {
  const k = Math.max(2000, Math.round(Number(kbps) || 20000));
  if (H264_RC !== 'vbr') {
    if (kind === 'hevc') return ['-rc', 'cbr', '-rc-lookahead', '0', '-delay', '0', '-surfaces', '2', '-b:v', String(k) + 'K'];
    return ['-rc', 'cbr_ld_hq', '-rc-lookahead', '0', '-delay', '0', '-surfaces', '2', '-b:v', String(k) + 'K'];
  }
  // 2026-11-24【单帧上限·B】：bufsize 收紧到"单帧上限"（原来 k*0.5K 是 0.5 秒预算，允许巨帧）
  let _bsK = Math.round(k * 0.5);
  try {
    const _fb = frameBudgetBytes({ kbps: k, fps: H264_FPS, queueBytes: h264WsHighNow(), link: PEER_LINK.kind });
    const _fbK = Math.max(16, Math.round(_fb * 8 / 1000));
    if (_fbK < _bsK) _bsK = _fbK;
  } catch { }
  return ['-rc', 'vbr', '-cq', String(H264_CQ), '-b:v', String(k) + 'K',
    '-maxrate', String(Math.round(k * 1.5)) + 'K', '-bufsize', String(_bsK) + 'K'];
}

// 编码参数（ddagrab 全屏采集和单窗口采集共用）。只含编码器部分，不含封装尾巴。
function h264EncOnly() {
  const g = h264GopArgs(H264_FPS);
  // 2026-11-12 HEVC P1：hevc_nvenc 与 h264_nvenc 用同一套低延迟语义。
  // 实测这台机器的 hevc_nvenc 支持 -intra-refresh/-forced-idr/-force_key_frames（0.5 秒一个真 IDR），
  // 所以 GOP 直接复用 h264GopArgs；rc 不能用 cbr_ld_hq —— hevc_nvenc 会报 "rc mode is deprecated"，
  // 按 NVIDIA 的建议改 -rc cbr + -tune ull。
  if (H264_CODEC === 'hevc') {
    if (H264_QF) {
      return ['-c:v', 'hevc_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '22',
        '-b:v', String(H264_KBPS) + 'K', '-maxrate', String(H264_KBPS) + 'K', '-bufsize', String(Math.round(H264_KBPS * 0.5)) + 'K',
        '-g', g.gop, '-bf', '0', '-profile:v', 'main', '-tag:v', 'hvc1', ...g.extra];
    }
    return ['-c:v', 'hevc_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1',
      ...nvencRcArgs(H264_KBPS, 'hevc'),
      '-profile:v', 'main', '-g', g.gop, '-bf', '0', '-tag:v', 'hvc1', ...g.extra];
  }
  return [
    // 编码器：NVENC（硬编，延迟低、CPU 几乎为 0）优先；不可用时回退 h264_mf（软编低延迟档）
    ...(H264_ENCODER === 'nvenc'
      ? (H264_QF
        // 画质优先：p4 + hq（编码延迟多 1 帧左右），VBR+CQ 让静态桌面吃满质量、动态时封顶 maxrate。
        // 代价：码率不再恒定（流量会波动），所以做成设置里的可选开关。
        ? ['-c:v', 'h264_nvenc', '-preset', 'p4', '-tune', 'hq', '-rc', 'vbr', '-cq', '22',
           '-b:v', String(H264_KBPS) + 'K', '-maxrate', String(H264_KBPS) + 'K', '-bufsize', String(Math.round(H264_KBPS * 0.5)) + 'K',
           '-g', g.gop, '-bf', '0', ...(H264_NATIVE ? ['-profile:v', 'high', '-level', '5.2'] : []), ...g.extra]
        : ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1', ...nvencRcArgs(H264_KBPS, 'h264'), ...(H264_NATIVE ? ['-profile:v', 'high', '-level', '5.2'] : []), '-g', g.gop, '-bf', '0', ...g.extra])
      : ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-rate_control', 'ld_vbr', '-quality', H264_QF ? '90' : '70',
      ...(H264_MF_HW ? ['-hw_encoding', '1'] : []),
      '-b:v', String(H264_KBPS) + 'K', '-g', g.gop, '-bf', '0']),
  ];
}
// fMP4 封装尾巴（主路走 stdout；两路模式下第二路走命名管道，用的是同一套尾巴）
const H264_MP4_TAIL = ['-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+separate_moof', '-frag_duration', '5000', '-flush_packets', '1'];
function h264EncArgs() {
  return [...h264EncOnly(), ...H264_MP4_TAIL, 'pipe:1'];
}

function h264ResetCounters() {
  h264.initInfo = null;
  h264.pending = Buffer.alloc(0);
  h264.bytes = 0;
  h264.tsUs = 0;
  h264.frames = 0;
  // 2026-11-24：单帧上限验收用的"本场最大单帧"也要按场清零
  h264.maxFrameBytes = 0;
  h264.keyMaxBytes = 0;   // 2026-11-29：关键帧体积也按场清零（队列/单帧上限要用它，不能跨场沿用旧值）
  // 2026-11-17（体检）：双路的每流计数也要一起复位，否则重启后旧数字会一直累加（排障时误导）
  h264.frames1 = 0;
  h264.frames2 = 0;
  h264.dualInit = null;
  h264.dualMode = false;
}

// ============================================================================
// 2026-11-17（阶段 2 / N2 试接）：**原生编码器通道**（零拷贝 DXGI+NVENC，nvenc.exe）。
// 它的输出格式故意做成和 /ws-h264 完全一致：第一行 init JSON，之后
//   [ts uint32BE][key u8][len uint32BE][data=4 字节长度前缀的 NAL]
// 所以这里只需要拼 initInfo + 逐帧 h264SendFrame，其它（WS 广播、诊断、看门狗）全部复用现成的。
// 默认关闭：配置 screen.h264.nativeEncoder = true 才走；失败/缺文件自动回退 ffmpeg。
// ============================================================================
const NATIVE_ENC_EXE = join(HERE, 'bin', 'nvenc.exe');
// ============================================================================
// 2026-11-21【A 的落地 · 跨适配器"两全其美"】先问「谁在驱动桌面」，再决定用哪个后端。
//
// 为什么**不做**"跨适配器共享纹理"（原计划 A）：
//   · NVENC 只能编 NVIDIA 显存里的帧；而"跨适配器共享"在 D3D11 的资源 misc 标志里**没有**这一项
//     （D3D12 才有 D3D12_HEAP_FLAG_SHARED_CROSS_ADAPTER / D3D12_RESOURCE_FLAG_ALLOW_CROSS_ADAPTER），
//     要用就得再叠 D3D12 + D3D11On12 + NVENC 注册，层数多、驱动差异大；
//   · 就算通了，每帧还要多一次跨 PCIe 拷贝 + keyed mutex 同步（2560x1600@90 大约 0.55GB/s），
//     做不好就是花屏/卡死（原计划里自己写的风险）。
// 改成**谁驱动桌面谁编码**，一台机器两种世界都能用：
//   · 桌面在 NVIDIA（独显直连 / MUX）→ nvenc.exe（零拷贝，最快）
//   · 桌面在核显（混合显卡 / Optimus）→ mf-dual.exe（在**驱动桌面的那块卡**上做硬件 MFT 编码，
//     只需要一次 NV12 回读，完全不跨适配器）
// 探测 = nvenc.exe --probe：只枚举适配器（EnumOutputs + 桌面尺寸），**不复制、不建会话**，
// 所以绝不打搅正在跑的编码器；结果缓存 30 秒。
// ============================================================================
const NVENC_PROBE_TTL = 300000   // 2026-11-23：30 秒 -> 5 分钟。适配器归属不会 30 秒变一次，而每次 --probe 实测要 1.8 秒，观众断开重连时频繁超期 → 事件循环反复卡 1.7 秒 → 连接抖 → 又断（现场 51 次 viewer connected/closed 的推手之一）;
// 2026-11-21：**测试钩子**（不是功能）—— 这个文件存在时，用它的内容替代真实探测结果。
// 目的：不用切显卡模式、不用重启服务，就能在本机验证"混合显卡 → 自动改走 mf"这条分流。
// 生产环境不该有这个文件；用它时日志会大声提示。验完必须删掉。
const NVENC_PROBE_OVERRIDE = join(HERE, 'h264-probe-override.json');
let nvencProbeCache = { at: 0, info: null, err: '' };
let nvencProbeSig = '';
let nvencProbePending = false;
// 2026-11-26：上一次已知的「HDR 桌面」状态（落盘几十字节）。探针缓存为空（刚起服务）时给 h264PreWanted 兜底，
// 避免第一次起流走 ddagrab 无 tonemap → HDR 画面过曝。
let h264LastHdr = null;
try {
  const _hf = join(HERE, 'hdr-probe.json');
  // ⚠ 2026-11-26 审出：没有过期时间 —— 用户把 HDR 关掉后，若探针恰好还没缓存，
  // 会照着旧值多走一次 `mf-dual --pre`（白花 CPU，SDR 内容还可能被二次转换）。
  // 10 分钟内才信，过期就当"未知"（探查针）。
  if (fileExists(_hf)) {
    const _j = JSON.parse(readFileSync(_hf, 'utf8'));
    const _age = Date.now() - Number(_j.at || 0);
    if (typeof _j.hdr === 'boolean' && _age >= 0 && _age < 10 * 60 * 1000) h264LastHdr = _j.hdr;
  }
} catch { }
function h264NvencProbeReset() { nvencProbeCache = { at: 0, info: null, err: '' }; nvencProbeSig = ''; }
// 2026-11-21【不许阻塞事件循环】：探测**异步**跑。
// 第一版用了 execFileSync —— 起编码器那一刻日志里出现 `[lag] 事件循环卡了 2043ms`（音频管道/视频 feed
// 一起停）。这正是 AGENTS 记过的老坑（同步子进程会把实时链路拖死）。
// 所以：这里只返回**缓存值**（可能是 null），过期了就 fire-and-forget 刷新一次；
// 判断慢半拍没关系 —— 真判错了 nvenc.exe 会退 4（桌面不在 NVIDIA），服务端立刻改走 mf。
function h264NvencProbe(allowRun) {
  const now = Date.now();
  const stale = (now - nvencProbeCache.at) >= NVENC_PROBE_TTL;
  if (!stale) return nvencProbeCache.info;
  if (!allowRun) return nvencProbeCache.info;
  // override 是小文件，同步读没关系（微秒级）；它存在时也不必起子进程。
  try {
    if (fileExists(NVENC_PROBE_OVERRIDE)) {
      const j = JSON.parse(readFileSync(NVENC_PROBE_OVERRIDE, 'utf8'));
      if (j && j.probe === 1) {
        nvencProbeCache = { at: now, info: j, err: '' };
        console.log('h264: [probe] !! 读 h264-probe-override.json（测试钩子，不是真实探测）：nvidiaOwnsDesktop='
          + j.nvidiaOwnsDesktop + '，桌面=' + (j.desktop ? j.desktop.name : '无'));
        return j;
      }
    }
  } catch (e) { console.log('h264: [probe] override 文件无效，忽略：' + String((e && e.message) || e)); }
  if (nvencProbePending) return nvencProbeCache.info;
  if (!fileExists(NATIVE_ENC_EXE)) { nvencProbeCache = { at: now, info: null, err: '缺 bin\\nvenc.exe' }; return null; }
  nvencProbePending = true;
  const t0 = Date.now();
  try {
    execFile(NATIVE_ENC_EXE, ['--probe'], { timeout: 3000, windowsHide: true, encoding: 'utf8' }, (err, out) => {
      nvencProbePending = false;
      const dt = Date.now() - t0;
      if (dt > 150) console.log('h264: [probe] nvenc --probe 用了 ' + dt + 'ms（偏慢，可能驱动没热）');
      const at = Date.now();
      if (err) {
        nvencProbeCache = { at: at, info: null, err: String((err && err.message) || err).slice(0, 160) };
        return;
      }
      try {
        const lines = String(out || '').split(/\r?\n/).filter(function (s) { return s.trim().length > 0; });
        const info = JSON.parse(lines[lines.length - 1] || '{}');
        if (!info || info.probe !== 1) throw new Error('probe 输出不是预期 JSON');
        nvencProbeCache = { at: at, info: info, err: '' };
        // 2026-11-26：把 HDR 状态落盘，供下次起服务第一次起流时参考（见 h264PreWanted）
        try { h264LastHdr = (info.desktopHdr === true); writeFileSync(join(HERE, 'hdr-probe.json'), JSON.stringify({ hdr: h264LastHdr, at: at })); } catch { }
        const sig = info.nvidia + '/' + info.nvidiaOwnsDesktop + '/' + (info.desktop ? info.desktop.vendor : '');
        if (sig !== nvencProbeSig) {      // 只在"结论变化"时打日志，免得每 30 秒刷一行
          nvencProbeSig = sig;
          console.log('h264: [probe] 适配器：nvidia=' + (info.nvidia ? '有' : '无')
            + '，桌面主人=' + (info.desktop ? (info.desktop.name + '（' + info.desktop.vendor + ' ' + info.desktop.w + 'x' + info.desktop.h + '）') : '无')
            + ' → NVENC ' + (info.nvidiaOwnsDesktop ? '可用' : '不可用'));
        }
      } catch (e2) {
        nvencProbeCache = { at: at, info: null, err: String((e2 && e2.message) || e2).slice(0, 160) };
      }
    });
  } catch (e) {
    nvencProbePending = false;
    nvencProbeCache = { at: now, info: null, err: String((e && e.message) || e).slice(0, 160) };
  }
  return nvencProbeCache.info;
}
// 适配器状态（后端选择 + /h264-status 共用）。known=false = 没探过/探测失败 →
// **绝不能**据此禁用 nvenc（宁可按老路试一次）。
function h264AdapterState() {
  const info = nvencProbeCache.info;
  if (!info) return { known: false, err: nvencProbeCache.err };
  return {
    known: true,
    nvidia: !!info.nvidia,
    nvidiaOwnsDesktop: !!info.nvidiaOwnsDesktop,
    desktop: info.desktop || null,
    adapters: Array.isArray(info.adapters) ? info.adapters : [],
    // 真混合显卡：机器里有 NVIDIA 卡，但桌面是别的适配器在驱动 → NVENC 物理上编不了
    optimus: !!(info.nvidia && !info.nvidiaOwnsDesktop && info.desktop),
  };
}
// 混合显卡上自动启用 mf（这是那类机器**唯一**的硬件编码路径）；显式关掉用 encoders.mfAuto=false
function mfAutoOk() {
  try { const e = cfgH264 && cfgH264.encoders; return !(e && e.mfAuto === false); } catch { return true; }
}
// 服务刚起来时先把探测预热一次（异步，2 秒后），这样第一个观众连进来时
// wsHevc / backend 判定已经是准的，页面不会因为"探测还没跑"掉到 RTC。
try { setTimeout(function () { try { h264NvencProbe(true); } catch { } }, 2000); } catch { }
// 2026-11-24：HEVC 真实能力也一起预热（约 1 秒），否则第一个观众连进来时 wsHevc 还是"探测中"
try { setTimeout(function () { try { h264HevcEncProbe(); } catch { } }, 2500); } catch { }
function h264NativeWanted() {
  if (fileExists(join(HERE, 'h264-force-ffmpeg.json'))) return false;   // 测试钩子（2026-11-21 夜）
  if (!H264_ENABLED) return false;
  // 2026-11-17（体检）：连续起不来就冷却 2 分钟，避免和 ffmpeg 抢同一块桌面复制反复抖动
  try { if (h264.nativeDownUntil && Date.now() < h264.nativeDownUntil) return false; } catch { }
  // 2026-11-22：**不再把 H.264 设备推去 ffmpeg**。实测 nvenc.exe 主路编 H.264 完全没问题
  // （`x 1280 800 5 60 8000 h264 vbr ws` → h264-init avc1.640028、2.7MB 帧正常；双路的第二路
  // 本来就一直在编 h264）。以前这里只放 hevc，于是"单台设备只收 h264 → 主路切 h264 → 原生被门禁挡掉
  // → ffmpeg 的 CPU hwdownload+scale 那条路"——用户体感就是"ff 下延迟和跟手明显不如 nvenc"。
  if (H264_ENCODER !== 'nvenc') return false;
  if (!fileExists(NATIVE_ENC_EXE)) return false;
  // 2026-11-27【F27 旧默认值迁移·真机事故】客户诊断包（RTX 3070 Ti / 1.0.28）：
  //   product.config.json 里 `nativeEncoder: false`（1.0.27 某个发布包写成 false，升级又保留客户配置）
  //   → 一直走 ffmpeg 兜底（≤1600 宽、CPU 回读），而日志里 `[probe] NVENC 可用`、`零拷贝=可用` 全绿。
  // 处理：配置为 false 但硬件探针确认 NVENC 可用时，**运行期按启用处理**（不改客户配置）；
  // 真要强制关闭的机器写 `screen.h264.nativeForceOff: true`。
  try {
    if (!(cfgH264 && cfgH264.nativeEncoder === true)) {
      if (!(cfgH264 && cfgH264.nativeForceOff === true) && H264_ENCODER === 'nvenc') {
        if (!h264.__nativeCfgNote) {
          h264.__nativeCfgNote = 1;
          try { console.log('h264: [native] 配置 nativeEncoder=false（旧版本默认值），但硬件探针 NVENC 可用 → 本次按启用处理（不改配置）'); } catch { }
        }
        h264.nativeWhy = '配置 nativeEncoder=false（旧版本遗留）→ 已按硬件探针自动启用';
        return true;
      }
      return false;
    }
  } catch { return false; }
  // 2026-11-21：桌面不在 NVIDIA 卡上 → NVENC 物理上编不了（真机 2026-11-20：混合模式下
  // OpenEncodeSessionEx 全版本失败 → 100% 黑屏）。探测没跑过/失败时不拦，按老路试一次。
  try {
    const ad = h264AdapterState();
    if (ad.known && !ad.nvidiaOwnsDesktop) {
      h264.nativeWhy = ad.optimus
        ? ('桌面输出在 ' + ((ad.desktop && ad.desktop.name) || '核显') + '（' + ((ad.desktop && ad.desktop.vendor) || '?')
           + ' ' + ((ad.desktop && ad.desktop.w) || '?') + 'x' + ((ad.desktop && ad.desktop.h) || '?')
           + '），NVENC 只能编 NVIDIA 显存里的帧')
        : '桌面不在 NVIDIA 适配器上，NVENC 用不了';
      return false;
    }
    h264.nativeWhy = '';
  } catch { }
  return true;
}

// ============================================================================
// 2026-11-20：**第二个自研编码后端** —— Media Foundation（bin\mf-dual.exe，mf-dual.cs）。
// 它的 WS 模式协议与 nvenc-dual **字节级一致**（首行 init JSON + 每帧 ts u32BE|flags u8|len u32BE），
// 所以输出解析**完全复用** h264AttachNative（同一个 proc 处理函数），只额外打两个标记：
//   proc.__native = true  → 复用解析/ABR/看门狗那条现成通道
//   proc.__mf     = true  → 把"这只进程是 mf 不是 nvenc"讲清楚，给状态和双路逻辑判据
// 选择顺序（在 h264Start 里）：nvenc 可用 → nvenc；否则 mf 开关 true 且 exe 在 → mf；否则 ffmpeg。
// 本机实测（2026-11-20）：2368×1480@90 = 88.8fps / 0.34 核；2560×1600@60 = 59.3fps / 0.20 核；GOP 由 exe 内部设 2 秒。
// ============================================================================
const MF_ENC_EXE = join(HERE, 'bin', 'mf-dual.exe');

// 2026-11-21 夜【ffmpeg 兜底路的 HDR】
// 问题：ffmpeg 这条路的帧是它自己用 ddagrab 抓的，而生产那只 7.16MB 精简版 ffmpeg **没有**
//   tonemap/zscale 滤镜（实测 Unknown filter），8bit ddagrab 在 HDR 桌面上会削高光。
// 做法：HDR 桌面 + 非双路时，先起 `mf-dual.exe --pre W H fps`（D3D11 抓 FP16 + 软肩/sRGB +
//   缩到 NV12，全在 GPU），把 NV12 原始帧写 stdout，ffmpeg 用 `-f rawvideo -pix_fmt nv12` 吃。
// 体积：0 个新文件（mf-dual.exe 多一个分支，约 +2KB）；数据量 1.5B/px，比本文件里已有的
//   screen-capture.exe → BGRA rawvideo（4B/px）先例还小 2.7×。
// 只在这条兜底路上生效；SDR 桌面 / 双路 / 预处理起不来 → 一律维持原来的 ddagrab（fail-open）。
let h264PreOff = false;        // 兼容旧名：等价于 h264PreDownUntil（这里保留给别处读）
// 2026-11-27【审计 F10：从"永久判死"改成有界冷却】
// 旧实现：HDR 预处理器（mf-dual --pre）**退出一次**就 `h264PreOff = true`，本进程内再也不做色调映射、
// 只能重启服务 —— 而 HDR 机器退回 ddagrab 8bit 就是**过曝/洗白**（AGENTS §9 记过"太阳炸成一片白"）。
// 四问：谁设=pre 的 exit；怎么恢复=**没有路径**；多久=到进程结束；手动入口=无。直接违反 §0-5。
// 现在：按"这次有没有真的干过活"给不同冷却，到期自动再试：
//   · 起过作用（出过帧）→ 30 秒（等下一次编码器重启自然复用它）
//   · 一帧没出（失败）  → 5 分钟（避免和 ffmpeg 反复折腾）
// 逃生阀仍是 PA_HDR_PRE=0（彻底不用预处理）。
const HDR_PRE_COOL_OK_MS = 30000;
const HDR_PRE_COOL_FAIL_MS = 5 * 60 * 1000;
let h264PreDownUntil = 0;
function h264PreWanted() {
  // 2026-11-27：冷却期内不用（到期自动再试），不再"本进程永久放弃"
  try {
    const left = Number(h264PreDownUntil) - Date.now();
    if (left > 0) {
      if (!h264.__preCoolLoggedAt || Date.now() - h264.__preCoolLoggedAt > 60000) {
        h264.__preCoolLoggedAt = Date.now();
        try { console.log('h264: [pre] HDR 预处理器冷却中（剩 ' + Math.ceil(left / 1000) + ' 秒）→ 本轮退回 ddagrab 8bit'); } catch { }
      }
      return false;
    }
  } catch { }
  if (process.env.PA_HDR_PRE === '0') return false;          // 逃生阀：出问题可一键关掉
  try { if (!fileExists(MF_ENC_EXE)) return false; } catch { return false; }
  try {
    // allowRun=true：它**只返回缓存**并异步刷新（fire-and-forget，绝不阻塞事件循环 —— §9 铁律）。
    // ⚠ 2026-11-26【真机事故】：第一次起流时缓存还是空的 → 这条返回 false → ffmpeg 走 ddagrab
    // 且**没有 tonemap** → HDR 桌面直接过曝（用户截图"太阳炸成一片白"就是这么来的）。
    // 现在：探针未知时回落到"上一次已知的 HDR 状态"（落盘 hdr-probe.json，几十字节），
    // 宁可多走一次 --pre（多花 2KB 包体），也不让任何一次起流出现"没映射的 HDR 画面"。
    const info = h264NvencProbe(true);
    let _hdr;
    if (info) { _hdr = (info.desktopHdr === true); h264LastHdr = _hdr; }
    else _hdr = (h264LastHdr === true);
    if (!_hdr) return false;   // 只有 HDR 桌面才需要；SDR 保持 ddagrab 零拷贝
  } catch { return false; }
  return true;
}
// exe 存在性缓存 5 秒：/h264-status 每秒被页面拉一次，不想每次都 statSync
let mfExeCache = { at: 0, ok: false };
function mfExeOk() {
  const now = Date.now();
  if (now - mfExeCache.at < 5000) return mfExeCache.ok;
  mfExeCache.at = now;
  let ok = false;
  try { ok = fileExists(MF_ENC_EXE); } catch { ok = false; }
  mfExeCache.ok = ok;
  return ok;
}
function mfCfgOn() { try { return H264_MF_CFG === true; } catch { return false; } }
// 这个后端"这次能不能用"（不含 nvenc 优先级，优先级由 h264Start 的顺序体现）。
// 返回 false 时把**具体原因**写进 h264.mfWhy，/h264-status 的 mfWhy 直接读它。
function h264MfWanted() {
  if (fileExists(join(HERE, 'h264-force-ffmpeg.json'))) return false;   // 测试钩子（2026-11-21 夜）
  try {
    if (!H264_ENABLED) { h264.mfWhy = 'H.264 通道未启用'; return false; }
    h264.mfAutoReason = '';
    // 2026-11-22：mf-dual 同样支持 H.264（实测 `x 1280 800 5 60 8000 h264 vbr ws` →
    // h264-init avc1.4D4028、MFT = NVIDIA H.264 Encoder MFT、3.9MB 帧正常）→ 不再把 H.264 设备推去 ffmpeg。
    if (H264_WIN > 0) { h264.mfWhy = '单窗口采集模式不使用 mf-dual'; return false; }
    if (!mfExeOk()) { h264.mfWhy = '缺 bin\\mf-dual.exe'; return false; }
    // 2026-11-21【混合显卡自动启用】：这类机器上 NVENC 物理上不可能，核显硬编是唯一能把画面
    // 从 GDI 兜底（~20fps）里救出来的路 —— 所以不等人工开开关。其它机器仍按开关（默认关）走。
    const __ad = h264AdapterState();
    const __auto = mfAutoOk() && __ad.known && __ad.optimus;
    // 2026-11-24【A/I 自动启用】：mf 探针证明这台机器能编 HEVC → 自动用 mf-dual（ffmpeg 没有 hevc_mf，
    // 只有它能给 AMD/Intel 的 HEVC）。探不通就不动，保持现有的 ffmpeg 路线。
    const __autoHevc = mfAutoOk() && h264.mfHevcOk === true;
    if (!mfCfgOn() && !__auto && !__autoHevc) { h264.mfWhy = '开关 screen.h264.encoders.mf 未开（默认 false）'; return false; }
    if (__autoHevc && !mfCfgOn() && !__auto) {
      h264.mfAutoReason = '实测这台机器的 MF 能编 HEVC（AMD/Intel 硬编）→ 自动启用 mf-dual 吃 HEVC';
    }
    if (__auto && !mfCfgOn()) {
      h264.mfAutoReason = '混合显卡自动启用：桌面在 ' + ((__ad.desktop && __ad.desktop.name) || '核显')
        + ('（' + ((__ad.desktop && __ad.desktop.vendor) || '?') + '），NVENC 只能编 NVIDIA 显存里的帧');
    }
    const until = Number(h264.mfDownUntil) || 0;
    if (until > Date.now()) {
      h264.mfWhy = '失败冷却，还剩 ' + Math.ceil((until - Date.now()) / 1000) + ' 秒'
        + (h264.mfLastWhy ? ('（上次：' + h264.mfLastWhy + '）') : '');
      return false;
    }
    h264.mfWhy = '';
    return true;
  } catch (e) {
    try { h264.mfWhy = '判断异常: ' + String((e && e.message) || e); } catch { }
    return false;
  }
}
// mf 为什么没在用（'' = 正在用）。给 /h264-status 的 mfWhy 用。
function h264MfWhy() {
  try {
    if (h264.proc && h264.proc.__mf) return '';
    if (h264NativeWanted()) return 'nvenc 可用（优先用 nvenc，mf 不参与）';
    h264MfWanted();
    return String(h264.mfWhy || '');
  } catch (e) { return '无法判断: ' + String((e && e.message) || e); }
}
// 当前**实际在用的编码后端**：nvenc（自研零拷贝）| mf（自研 MF）| ffmpeg（现有兜底）。
// 有进程就按进程判定（最真实）；没有进程就按"下次会选谁"判定（/h264-status 在没人看时也有意义）。
function h264EncBackend() {
  try {
    if (h264.proc && h264.proc.__mf) return 'mf';
    if (h264.proc && h264.proc.__native) return 'nvenc';
    if (h264.proc) return 'ffmpeg';
    if (h264NativeWanted()) return 'nvenc';
    if (h264MfWanted()) return 'mf';
    return 'ffmpeg';
  } catch { return 'ffmpeg'; }
}
// 2026-11-21【混合显卡·关键一环】：这台机器的 HEVC 能不能走 **WS 通道**（自研后端 = nvenc 零拷贝 或 mf 核显硬编）。
// 为什么必须有这个字段：页面原来只认 nativeEncoder（= nvenc）才走 WS；混合显卡上 nvenc 物理上不可用，
// 页面于是走了 RTC —— 而 **WebRTC/浏览器根本不认 H.265** → 只能退 H.264 低分辨率，mf 的 HEVC 等于白搭。
// 注意：这里回答的是**能力**，不看当前 codec / 进程状态 —— 否则会死锁：
//   编码器正因为某个只收 H.264 的观众切成了 h264 → mfWanted=false → 页面永远不试 WS+HEVC → 永远回不到 HEVC。
function h264MfCapable() {
  try {
    if (!H264_ENABLED) return false;
    if (!mfExeOk()) return false;
    if (mfCfgOn()) return true;
    // 2026-11-24：探针证明能编 HEVC 的 A/I 机器也算（自动启用 mf-dual）
    if (h264.mfHevcOk === true) return true;
    const ad = h264AdapterState();
    return !!(mfAutoOk() && ad.known && ad.optimus);
  } catch { return false; }
}
function h264WsHevcCapable() {
  try {
    if (!H264_ENABLED || !HEVC_AVAIL) return false;
    // 2026-11-24【远中继先保低延迟】：现场两端各走一个中继（东京 78ms + 纽伦堡 224ms），
    // 往返 500~800ms；这种链路上要 HEVC 会先黑 5~6 秒（等 RTP/init 超时）再退回 H.264，
    // 而且退回后编码器还在按 8Mbps 推 → 发送缓冲爆掉。全自动档下干脆不主动要 HEVC。
    try {
      const _rtt = (Date.now() - (Number(h264.clientRttAt) || 0) < 60000) ? (Number(h264.clientRtt) || 0) : 0;
      if (H264_MODE_AUTO && PEER_LINK.kind === 'relay' && _rtt > 600) return false;
    } catch { }
    if (h264NativeWanted()) return true;
    if (h264MfCapable()) return true;
    // 2026-11-24【关键修复】：ffmpeg 的 hevc_nvenc 也是硬件编码，不能只认自研后端。
    // 但必须是"真编出过一帧"（HEVC_ENC_OK）—— 否则 GTX 750 这种"列表里有、实际编不了"的机器
    // 会被告知能 HEVC，然后黑屏重试。所以这里用实测结果，不用 HEVC_AVAIL 的字面能力。
    return HEVC_ENC_OK === true;
  } catch { return false; }
}
// 2026-11-25【A/I 的 HEVC 只有 mf-dual 能编】：判断"**这一轮**实际能不能编出 HEVC"，
// 与上面的 h264WsHevcCapable()（回答"这台机器有没有这个能力"）是两件事，别混。
// 为什么要它：生产 ffmpeg 精简版只有 h264_mf / h264_nvenc / hevc_nvenc，**没有 hevc_mf**；
// 而 h264EncOnly() 在 codec=hevc 时写死 `-c:v hevc_nvenc`。于是"MF 探针证明能编 HEVC 的 AMD/Intel 机器"
// 一旦 mf 冷却 10 分钟（或缺 exe / 被开关关掉），ffmpeg 会拿 hevc_nvenc 去起 → 秒退 →
// 连续 2 次 <2 秒退出 → 清晰模式禁用 60 秒 → 空转整个冷却期（设计上本应回落到 H.264）。
// 三条可用来源：①自研 nvenc.exe（桌面在 N 卡上）②自研 mf-dual ③ffmpeg 的 hevc_nvenc（同样要求桌面在 N 卡）。
function h264HevcEncodableNow() {
  try {
    if (h264NativeWanted()) return true;
    if (h264MfWanted()) return true;
    if (H264_ENCODER !== 'nvenc') return false;            // 没有 NVENC → ffmpeg 也编不了 HEVC（无 hevc_mf）
    const ad = h264AdapterState();
    if (ad.known && !ad.nvidiaOwnsDesktop) return false;   // 混合显卡：ffmpeg 的 hevc_nvenc 同样打不开会话
    return true;
  } catch { return true; }   // 判断异常时不拦：宁可试一次，也别把 HEVC 直接关掉
}
// 2026-11-21：为什么在用这个后端（混合显卡/适配器归因）。排障、用户沟通只看这一条。
// 2026-11-25【自动启用 HEVC·保守版】
// 目的：配置里**没写** screen.h264.codec 的机器，不再永远卡在 H.264；但只在证据充分时启用。
// 五道门槛（少一道就保持 H.264）：
//   ① 配置没显式写 codec（写了就尊重用户/安装包的选择）；
//   ② HEVC_ENC_OK === true —— **实测真编出过一帧**，不是"ffmpeg 列表里有 hevc_nvenc"；
//   ③ 适配器已知且桌面在 NVIDIA（混合显卡/Optimus 下 ffmpeg 的 hevc_nvenc 打不开会话）；
//   ④ 显卡名不像老卡（Maxwell 之前 / GTX 5·6·7 系）—— 老卡探针能过但真编会 init 失败；
//   ⑤ 当前没有编码器在跑（绝不打断正在看的会话），下一轮起流才生效。
// 即使误判，也有既有兜底：连续 3 次 HEVC 失败 → 冷却 30 分钟自动回 H.264，且不黑屏。
function maybePromoteHevc(why) {
  try {
    if (H264_CODEC_EXPLICIT) return false;      // ①
    if (H264_CODEC_CFG === 'hevc') return false;
    // ①b 试运行失败过 → 12 小时内不再自动碰它（实测「一帧探针」不足以证明稳定）
    if (Number(h264.autoHevcOffUntil || 0) > Date.now()) return false;
    if (HEVC_ENC_OK !== true) return false;      // ② 必要但不充分
    if (h264.proc) return false;                 // ⑤
    const ad = h264AdapterState();
    if (ad.known && !ad.nvidiaOwnsDesktop) return false;   // ③
    // ④ 老卡黑名单（名字拿不准就按"可疑"处理 → 不启用，宁可 H.264）
    try {
      const dname = String((ad.desktop && ad.desktop.name) || '');
      if (/GTX\s*(4|5|6|7)\d\d|Maxwell|Kepler|Fermi|Quadro\s*K/i.test(dname)) {
        try { console.log('h264: [codec] 显卡看起来是老卡（' + dname + '）→ 不自动启用 HEVC'); } catch { }
        return false;
      }
    } catch { }
    H264_CODEC_CFG = 'hevc';
    H264_WANT_CODEC = 'hevc';
    // 2026-11-25【试运行】：真跑一段才算数。启用后第一场 HEVC 会话会被量 45 秒：
    // 出帧 < 60 → 判定"这卡跑不稳"，立刻回 H.264 并**冷却 2 小时**（2026-11-27：原 12 小时，见下面的重做）。
    // 2026-11-27：状态对象补齐"累计测量"字段（accMs/accFrames/lastFrames/lastAt/restarts）。
    h264.autoHevc = { promotedAt: Date.now(), tested: false, running: false, at: 0, f0: 0, accMs: 0, accFrames: 0, lastFrames: 0, lastAt: 0, restarts: 0 };
    try { console.log('h264: [codec] 配置没写 codec + 实测能编 HEVC + 桌面在 N 卡 → 试运行 HEVC（45 秒验收，出帧不足就自动回 H.264）' + (why ? ('　触发：' + why) : '')); } catch { }
    try { h264LogEvent('HEVC 试运行（配置未写 codec；45 秒内出帧不足将自动回 H.264）'); } catch { }
    return true;
  } catch { return false; }
}

function h264BackendWhy(backend, mfWhy) {
  try {
    if (backend === 'nvenc') return '桌面输出在 NVIDIA 适配器上 → 零拷贝 NVENC';
    if (backend === 'mf') {
      if (h264.mfAutoReason) return h264.mfAutoReason + ' → 核显硬编';
      return '配置开关启用了 Media Foundation 后端（核显/独显的硬件 MFT）';
    }
    const ad = h264AdapterState();
    if (!ad.known) return '适配器探测未跑（下次起编码器时探测）';
    if (ad.optimus) return (h264.nativeWhy || '桌面不在 NVIDIA') + '；mf 不可用：' + (mfWhy || '未知');
    // 2026-11-25【补洞·纯读】：ffmpeg 分支原来一律返回空串，于是"能硬编却走了 ffmpeg"的机器
    // 在体检里看到的是**空原因**，只能靠猜。这里把真实原因逐条写出来，不改任何编码行为。
    try {
      const _left = Math.max(0, Number(h264.nativeDownUntil || 0) - Date.now());
      if (H264_ENCODER === 'nvenc') {
        if (_left > 0) {
          return 'ffmpeg 管线（内部 h264_nvenc 硬编）；没用自研零拷贝：NVENC 冷却中，还剩 '
            + Math.round(_left / 1000) + ' 秒' + (H264_REASON ? ('（上次：' + H264_REASON + '）') : '');
        }
        const _why = h264.nativeWhy || '零拷贝未启用（下次起流会重试）';
        return 'ffmpeg 管线（内部 h264_nvenc 硬编）；没用自研零拷贝：' + _why + (mfWhy ? ('；mf：' + mfWhy) : '');
      }
      if (H264_MF_HW) {
        return 'ffmpeg 管线（Media Foundation 硬件编码）；没用自研零拷贝：'
          + (h264.nativeWhy || '桌面不在 NVIDIA 或零拷贝不可用');
      }
      return 'ffmpeg 管线（CPU 软件编码）：这台机器没有可用的硬件编码'
        + (mfWhy ? ('；mf：' + mfWhy) : '') + (H264_REASON ? ('；上次失败：' + H264_REASON) : '');
    } catch (eW) { return ''; }
  } catch { return ''; }
}
function h264AdapterJson() {
  try {
    const ad = h264AdapterState();
    if (!ad.known) return null;
    return {
      nvidia: ad.nvidia,
      nvidiaOwnsDesktop: ad.nvidiaOwnsDesktop,
      optimus: ad.optimus,
      desktop: ad.desktop ? (ad.desktop.name + ' ' + ad.desktop.w + 'x' + ad.desktop.h) : null,
      desktopVendor: ad.desktop ? ad.desktop.vendor : null,
      adapters: ad.adapters.length,
    };
  } catch { return null; }
}
// mf 起不来/不出帧时的统一冷却：10 分钟 + 写清原因，然后回落 ffmpeg。
function h264MfDown(why) {
  try {
    // 2026-11-26【冷却分级】：原来第一次失败就锁 10 分钟 —— 真机实测 mf-dual 跑到 181 秒以 code=-1 退出后，
    // 用户被扔到 CPU 软编 2560×1600（约 15fps）+ 画面又糊又卡，而且整整 10 分钟不试硬件。
    // 改成：第 1 次 60 秒、第 2 次 3 分钟、第 3 次起才 10 分钟（瞬时崩溃不该惩罚这么久）。
    const _n = (h264.mfFailCount | 0) + 1;
    const _downMs = _n >= 3 ? 10 * 60 * 1000 : (_n === 2 ? 3 * 60 * 1000 : 60 * 1000);
    h264.mfDownUntil = Date.now() + _downMs;
    h264.mfLastWhy = String(why || '未知原因');
    h264.mfFailCount = (h264.mfFailCount | 0) + 1;
    console.log('h264: [mf] 冷却 10 分钟 → 回落 ffmpeg；原因：' + h264.mfLastWhy);
  } catch { }
}

// 2026-11-17（阶段 3·两路）：原生编码器一次采集、两路编码。
// 为什么必须一个进程：DXGI 桌面复制是单消费者，第二个进程再抓会失败。
// 第二路目标：喂"解不动主路"的设备 —— 宽度压到 1920 以内、帧率压到 60。
function h264NativeDualOn() {
  try {
    if (!h264NativeWanted()) return false;
    // 2026-11-22【真机 bug 隔离】：主路 codec = **h264 + dual** 时 nvenc 初始化必失败
    // （`[s1] MapInputResource rc=8` ×8 → FAIL: init stream 1 → exit code=6；单路 h264 和
    // hevc+h264 双路都正常）。而设计上主路已经是 H.264 时**根本不需要第二路**
    // （所有设备都能共享主路，见 h264Start 里那句"S2.codecFallback=false"）→ 这里直接单路。
    try { if (H264_CODEC !== 'hevc') return false; } catch { }    if (!(cfgH264 ? cfgH264.nativeDual !== false : false)) return false;
    // 2026-11-19（真机故障护栏 · 当天踩到）：**二路刚失败过就别再试**。
    // 现场：主路 2560×1600@90 时，第二路 1920×1200@60 的 MapInputResource 连续 8 次 rc=8（显存/资源），
    // 回退成 single 之后主路也 15 秒不吐帧，看门狗反复重启（用户侧就是黑屏+抖动）。
    // 教训：不要在"已经证明会失败"的环境里反复重建 —— 冷却期内只跑单路，主路优先。
    if (Number(h264.dualFailUntil) > Date.now()) {
      try {
        if (!h264.__dualCoolLogged) {
          h264.__dualCoolLogged = 1;
          console.log('h264: [native] 第二路失败冷却中（还剩 '
            + Math.round((Number(h264.dualFailUntil) - Date.now()) / 1000) + ' 秒）→ 只跑单路');
        }
      } catch { }
      return false;
    }
    h264.__dualCoolLogged = 0;
    const p2 = h264NativeDualProfile();
    // 主路本来就不重（宽 ≤ 目标宽且 fps ≤ 目标 fps）→ 开两路纯属浪费，保持单路
    return (p2.w < (H264_W || 0)) || (p2.fps < (H264_FPS || 0));
  } catch { return false; }
}
function h264NativeDualProfile() {
  // 第二路 = "家里最弱那台设备"能吃的安全档：宽度取最近 24 小时登记过的设备里最小的那个，
  // 再 snap 到标准档位（2560/1920/1600/1280），并保证严格小于主路（否则不值得开第二路）。
  // 没有弱设备记录时按 1920 以内给一个安全档。
  const TIERS = [2560, 1920, 1600, 1280];
  const curW = H264_W || 1920;
  let want = 0;
  try {
    const now = Date.now();
    for (const k of Object.keys(DEVPROF)) {
      const e = DEVPROF[k];
      if (!e || !e.cap) continue;
      if (now - (e.devAt || e.at || 0) > 24 * 3600 * 1000) continue;
      const w = Number(e.cap.w) || 0;
      if (w > 0 && w < curW && (want === 0 || w < want)) want = w;
    }
  } catch { }
  if (!want) want = Math.min(1920, curW);
  let w2 = 1280;
  // 2026-11-19：同 dualTierFromCap —— 降序数组里不能用"最后一次赋值"，要取最大满足档。
  for (const tw of TIERS) { if (tw <= want && tw > w2) w2 = tw; }
  // 同上：与主路相等时只退一档，别掉到 1280
  if (w2 >= curW) {
    let fb = 1280;
    for (const tw of TIERS) { if (tw < curW && tw > fb) fb = tw; }
    w2 = fb;
  }
  const ratio = (H264_W && H264_H) ? (H264_H / H264_W) : 0.625;
  const h2 = evenDown(Math.max(360, Math.round(w2 * ratio)));
  const fps2 = Math.max(30, Math.min(60, H264_FPS || 60));
  const kbps2 = Math.max(4000, Math.min(16000, Math.round(w2 * fps2 * 0.1)));
  return { w: w2, h: h2, fps: fps2, kbps: kbps2 };
}

// ============================================================================
// 2026-11-17（第二路换档）：第二路的档位要跟着**当前真正在看第二路的设备**走。
// 老逻辑是"24 小时内登记过的最弱设备" —— 只要家里来过一台弱设备，所有人的第二路都被它
// 永久压在 1280，哪怕今天在看的是一台能吃 1920@60 的平板。而按观众算档位的 `s2PlanFor()`
// 早就写好了，只是没接到原生双路上。
// 现在的策略：
//   · 有第二路观众 → 取"这几台里最弱的那一档"（多台同时看第二路时谁都不能糊）；
//   · 没人看 → 沿用上一次实际生效的档位（不重启、不乱跳），没有历史才回落到老启发式；
//   · 档位真变了才重启编码器（防抖 12 秒，且重启后排 4 秒再动手，避免连接风暴）。
// ============================================================================
const DUAL_TIERS = [2560, 1920, 1600, 1280];
// 2026-11-17（第二路改 H.264）：第二路编 H.264 —— H.264 天下所有设备都能解，
// 所以第二路既能喂"解不动主路的弱设备"，也能喂"根本不吃 HEVC 的设备"（这类以前只能掉 5fps 兜底）。
// 想回到老行为（第二路也编 HEVC）把配置 screen.h264.nativeDualS2Codec 设成 "hevc"。
function h264DualS2Codec() {
  // 2026-11-19 **更正历史结论**：之前记的是"本机 API 11 编不了 H.264"——错的。
  // 真因是手搓 NV_ENC_CONFIG 时 H.264 的 codec 段按 HEVC 布局写，漏了 chromaFormatIDC（H.264 结构
  // 偏移 192，必须=1），驱动才报 rc=8 "Unsupported color format"。补上后实测：
  //   init ok → init avc1.640028 1280x800 → 第二路 62.8fps（主路 87fps 不受影响）。
  // 现在默认编 H.264（全设备可解）；要省带宽/回到老行为可配成 "hevc"。
  try { return String((cfgH264 && cfgH264.nativeDualS2Codec) || '').toLowerCase() === 'hevc' ? 'hevc' : 'h264'; }
  catch { return 'h264'; }
}
function dualTierFromCap(cap, curW) {
  const mainW = Number(curW) > 0 ? Number(curW) : (H264_W || 1920);
  const mainF = Math.min(120, Number(H264_FPS) || 60);
  const cw = Number(cap && cap.w) > 0 ? Number(cap.w) : 1280;
  const cf = Number(cap && cap.fps) > 0 ? Number(cap.fps) : 60;
  // 宽度：取设备能吃的最接近的标准档，且必须**严格小于主路**（否则开第二路没意义）
  // 2026-11-19（真 bug）：以前写 `for (tw of DUAL_TIERS) if (tw <= cw) w2 = tw` —— DUAL_TIERS 是
  // **降序**，最后赋值的永远是 1280，于是第二路不管设备多强都被锁在 1280×800。
  // 现在取"不超过设备上限的最大档"。
  let w2 = 1280;
  for (const tw of DUAL_TIERS) { if (tw <= cw && tw > w2) w2 = tw; }
  // 必须严格小于主路；相等时**只退一档**（主路 1920 → 1600 / 主路 2368 → 1920），不再直接掉到 1280
  if (w2 >= mainW) {
    let fb = 1280;
    for (const tw of DUAL_TIERS) { if (tw < mainW && tw > fb) fb = tw; }
    w2 = fb;
  }
  // 帧率：设备上限、60、主路帧率 三者取小（第二路只喂解不动主路的设备）
  const fps2 = Math.max(30, Math.min(60, cf, mainF || 60));
  const ratio = (H264_W && H264_H) ? (H264_H / H264_W) : 0.625;
  const h2 = evenDown(Math.max(360, Math.round(w2 * ratio)));
  const kbps2 = Math.max(4000, Math.min(16000, Math.round(w2 * fps2 * 0.1)));
  return { w: w2, h: h2, fps: fps2, kbps: kbps2 };
}
// 当前在看第二路的设备里，最弱的那一档；没人看 → null
function h264DualAudience() {
  try {
    let weakest = null;
    let any = false;
    for (const ws of h264.clients) {
      if (ws.__stream !== 2) continue;
      any = true;
      let lim = null;
      try { lim = ws.__cid ? devProfCeiling(ws.__cid) : null; } catch { lim = null; }
      // 2026-11-19（二路护栏 ③）：**查不到档位的客户端不许拖低第二路**。
      // 原来这里兜底成 {w:1280} —— 于是任何"没有设备档案"的观众（临时探针、刚装的新设备、
      // 甚至别的标签页）一进第二路，就把档位压到 1280 并触发一次编码器重启，
      // 正在看的设备跟着黑屏一下。现在：不认识就按主路宽度算（等于"不因为未知而降低"）。
      const cap = lim || { w: (H264_W || 1920), fps: Math.min(60, H264_FPS || 60) };
      if (!weakest) { weakest = cap; continue; }
      if ((Number(cap.w) || 0) < (Number(weakest.w) || 0)
        || ((Number(cap.w) || 0) === (Number(weakest.w) || 0) && (Number(cap.fps) || 0) < (Number(weakest.fps) || 0))) {
        weakest = cap;
      }
    }
    if (!any || !weakest) return null;
    return dualTierFromCap(weakest, H264_W);
  } catch { return null; }
}
function h264EffectiveDualProfile() {
  const aud = h264DualAudience();
  if (aud) return h264FitDualProfile(aud);
  if (h264.lastDualProfile) return h264FitDualProfile(h264.lastDualProfile);   // 没人看：沿用上次实际生效的档位
  return h264FitDualProfile(h264NativeDualProfile());                          // 从没跑过：老的启发式（保证首次可用）
}
/**
 * 2026-11-19（用户现场：HUD 显示"流2 1600×1000"，画面被切/变形）：
 * 第二路的**高度也必须按目标比例算** —— 否则同一块裁剪（2.18:1）被缩放到 1.6:1 的第二路，
 * 就变成"拉伸变形"；客户端再 cover 一次就"画面跑到屏幕外面"。
 * 这里只改高度（宽度仍由阶梯决定），并保证偶数、且不低于 360。
 */
function h264FitDualProfile(p) {
  if (!p) return p;
  try {
    const a = H264_FIT && H264_FIT.aspect;
    if (!(a >= 0.8 && a <= 5)) return p;
    const w = evenDown(Number(p.w) || 0);
    if (!(w > 0)) return p;
    let h = evenDown(Math.round(w / a));
    h = Math.max(360, Math.min(h, evenDown(Number(CAP_H) || 1600)));
    if (h === Number(p.h)) return p;
    return Object.assign({}, p, { h: h, fittedH: true });
  } catch { return p; }
}
let h264DualReplanAt = 0;
// 2026-11-19（第二路不许影响主路）：换档分三种情况
//   · 只变帧率 → 热改第二路（{...s2:true}），不重启、主路零影响；
//   · 变宽度 + 主路没人看 → 重启编码器（只影响第二路自己）；
//   · 变宽度 + 主路有人看 → **推迟**，等主路观众走了再应用（绝不打断正在看主路的人）。
function h264DualReplan(why) {
  try {
    if (!h264NativeWanted()) return;
    if (!(cfgH264 ? cfgH264.nativeDual !== false : false)) return;
    if (!h264.proc || !h264.proc.__native) return;          // 编码器没在跑：下次启动自然会用新档
    const want = h264EffectiveDualProfile();
    if (!want) return;
    const cur = h264.dualProfile;
    if (!cur) return;
    const sameW = Number(cur.w) === Number(want.w);
    const sameF = Number(cur.fps) === Number(want.fps);
    const now = Date.now();
    if (now - h264DualReplanAt < 12000) return;             // 防抖：12 秒内最多换一次
    if (sameW && !sameF) {
      // 只换帧率：热改（编码器支持 reconfigure，不重启）
      // 码率用 ABR2 当前值（如果第二路正在自适应降码率，别把它抬回名义值）
      const kbpsNow = Number(ABR2.kbps) || Number(cur.kbps) || 0;
      h264DualReplanAt = now;
      h264.dualProfile = Object.assign({}, cur, { fps: want.fps });
      h264.lastDualProfile = h264.dualProfile;
      try {
        h264.proc.stdin.write(JSON.stringify({ kbps: kbpsNow, fps: want.fps, s2: true }) + '\n');
        console.log('h264: [native] 第二路热改帧率 ' + cur.fps + '→' + want.fps + '（不重启，主路不受影响）');
      } catch { }
      return;
    }
    if (sameW && sameF) return;
    // 宽度变了：要重建编码器。主路有人看就推迟，绝不为第二路打断主路。
    let mainViewers = 0;
    try { for (const ws of h264.clients) { if (ws.__stream !== 2) mainViewers++; } } catch { }
    if (mainViewers > 0) {
      h264.dualPending = want;
      if (!h264.dualPendingLogAt || now - h264.dualPendingLogAt > 30000) {
        h264.dualPendingLogAt = now;
        console.log('h264: [native] 第二路换宽 ' + cur.w + '→' + want.w + ' 推迟：主路还有 ' + mainViewers + ' 个观众（不动主路；等他们走了再应用）');
      }
      return;
    }
    h264DualReplanAt = now;
    h264.dualPending = null;
    h264.lastDualProfile = want;
    console.log('h264: [native] 第二路换档 ' + (cur ? (cur.w + 'x' + cur.h + '@' + cur.fps) : '未开')
      + ' → ' + want.w + 'x' + want.h + '@' + want.fps + '（' + why + '）');
    if (h264.dualRestartTimer) clearTimeout(h264.dualRestartTimer);
    h264.dualRestartTimer = setTimeout(() => {
      try { if (h264AnyViewer()) h264ForceRestart('dual-profile:' + why); } catch { }
    }, 4000);
    if (h264.dualRestartTimer.unref) h264.dualRestartTimer.unref();
  } catch { }
}
// 主路观众走光后，把推迟的第二路换档补上（只有确认没有主路观众时才会真正重启）
function h264DualApplyPending(why) {
  try {
    if (!h264.dualPending) return;
    let mainViewers = 0;
    try { for (const ws of h264.clients) { if (ws.__stream !== 2) mainViewers++; } } catch { }
    if (mainViewers > 0) return;
    const p = h264.dualPending;
    h264.dualPending = null;
    console.log('h264: [native] 主路观众已走，应用推迟的第二路档位 ' + p.w + 'x' + p.h + '@' + p.fps);
    h264DualReplan('pending:' + why);
  } catch { }
}

function h264AttachNative(proc) {
  // 2026-11-29【单帧上限必须跟着码率走】：原来 `--vbv-bits` 只在 spawn 时算一次
  // （frameBudgetBytes → h264.frameBudgetBits），之后所有热改码率只发 kbps/fps、**不重发 vbv**，
  // 而 nvenc-dual.cs 的 VbvBits() 把它当"绝对上限且只许缩小" → 一旦某个低码率时刻起过编码器，
  // 后面升到 100Mbps 仍然带着那个小 VBV 在跑（现场实测：2000kbps@30 时算出 266664bit=33KB，
  // 热改到 100000kbps@120 后每帧平均 53KB、IDR 157KB，全是"超出上限再还债"）。
  // 修法：所有控制命令都从 proc.stdin.write 这一个出口走 → 在这里按**当前** kbps 重算并附上 vbv。
  // 只在单帧上限真的变了时打一行日志（避免每秒刷屏）。
  try {
    if (proc.stdin && !proc.__vbvCtl) {
      const __vw = proc.stdin.write.bind(proc.stdin);
      proc.__vbvCtl = 1;
      proc.stdin.write = function (chunk, a, b) {
        try {
          if (typeof chunk === 'string' && chunk.indexOf('"kbps"') >= 0) {
            let o = null;
            try { o = JSON.parse(chunk.trim()); } catch (e) { o = null; }
            if (o && Number(o.kbps) > 0) {
              const _fps = Math.max(10, Number(o.fps) || Number(H264_FPS) || 30);
              const _fb = frameBudgetBytes({
                kbps: Number(o.kbps), fps: _fps, queueBytes: h264WsHighNow(), link: PEER_LINK.kind,
              });
              const _bits = Math.round(_fb * 8);
              if (_bits > 0) {
                const _prev = Number(h264.frameBudgetBits) || 0;
                o.vbv = _bits;
                h264.frameBudget = _fb;
                h264.frameBudgetBits = _bits;
                chunk = JSON.stringify(o) + '\n';
                if (Math.abs(_bits - _prev) > Math.max(131072, _prev * 0.15)) {
                  console.log('h264: [frame-cap] 跟随码率重算单帧上限 ' + Math.round(_bits / 1000) + 'kbit（原 '
                    + Math.round(_prev / 1000) + 'kbit；' + o.kbps + 'kbps@' + _fps + '，队列 '
                    + Math.round(h264WsHighNow() / 1024) + 'KB）');
                }
              }
            }
          }
        } catch (e) { }
        return __vw(chunk, a, b);
      };
    }
  } catch (e) { }
  // 2026-11-27【F53】：同一进程被 attach 两次时 stderr 监听会挂两遍 → 日志每行重复两次
  // （实测诊断包 2023 行里只有 422 行唯一，重复率 79%，几乎没法读）。
  try { if (proc.__encLogAttached) return; proc.__encLogAttached = 1; } catch (e) { }
  const isCurrent = () => h264.proc === proc;
  // 2026-11-20：日志前缀按进程类型区分（nvenc → [native]，mf-dual → [mf]）；
  // 解析逻辑完全共用，只是把"这是哪只进程"打进日志，排障时一眼能看出后端。
  const __tag = proc.__mf ? 'mf' : 'native';
  // 2026-11-20：子进程的 stderr 必须有人读。不读会攒满 64KB 管道让编码器**写阻塞**；
  // 而且「dup rebuilt after ACCESS_LOST」这类关键诊断只走 stderr，不落到日志等于没打。
  try {
    if (proc.stderr) proc.stderr.on('data', (d) => {
      const s = String(d).trim();
      if (!s) return;
      const lines = s.split('\n').filter(Boolean);
      console.log('h264: [' + __tag + '] ' + lines.slice(-3).join(' | ').slice(0, 400));
    });
  } catch { }
  let buf = Buffer.alloc(0);
  let inited = false;
  proc.stdout.on('data', (d) => {
    if (!isCurrent()) return;
    h264.bytes += d.length;
    buf = Buffer.concat([buf, d]);
    if (!inited) {
      const nl = buf.indexOf(0x0a);
      if (nl < 0) { if (buf.length > 64 * 1024) { buf = Buffer.alloc(0); } return; }
      let j = null;
      try { j = JSON.parse(buf.slice(0, nl).toString('utf8')); } catch { j = null; }
      buf = buf.slice(nl + 1);
      if (!j || j.type !== 'h264-init') {
        // 第一行不是 init：可能是旧格式/异常，直接当失败处理（交给上层回退）
        h264.lastError = 'native: 首行不是 h264-init';
        try { proc.kill(); } catch { }
        return;
      }
      // 2026-11-17（两路）：双路 init 形如 {dual:true, streams:[{stream,W,H,description}]}
      if (j.dual === true && Array.isArray(j.streams) && j.streams.length >= 1) {
        // 2026-11-17（第二路改 H.264）：每条流按**自己上报的编码**建 init（主路 hvc1 / 第二路 avc1），
        // 以前这里写死 hevc，第二路一旦编 H.264 就会把 avcC 当成 hvcC 解析 → 客户端 configure 失败。
        const mk = (s) => {
          const desc = s.description ? Buffer.from(String(s.description), 'base64') : null;
          const kindStr = String(s.kind || '').toLowerCase();
          const codecStr = String(s.codec || '');
          const isAvc = (kindStr === 'h264') || /^avc1/i.test(codecStr);
          return {
            avcC: isAvc ? desc : null,
            hvcC: isAvc ? null : desc,
            kind: isAvc ? 'h264' : 'hevc',
            sampleEntry: isAvc ? 'avc1' : 'hvc1',
            timescale: Number(s.timescale) || 90000,
            width: Number(s.width) || H264_W, height: Number(s.height) || H264_H,
            codec: codecStr || (isAvc ? 'avc1.42E01E' : 'hvc1.1.6.L153.90'), sprop: null
          };
        };
        h264.dualInit = {};
        for (const s of j.streams) {
          const info = mk(s);
          const sid = Number(s.stream) === 2 ? 2 : 1;
          h264.dualInit[sid] = info;
          try {
            const hi = info.hvcC ? hevcHvcCInfo(info.hvcC) : null;
            if (hi && hi.vps.length && hi.sps.length && hi.pps.length) {
              info.sprop = { vps: hi.vps[0].toString('base64'), sps: hi.sps[0].toString('base64'), pps: hi.pps[0].toString('base64'), profile: String(hi.profile), level: String(hi.level), tier: String(hi.tier) };
            }
          } catch { }
        }
        h264.initInfo = h264.dualInit[1] || null;
        h264.dualMode = true;
        inited = true;
        console.log('h264: [native] 双路 init ' + j.streams.map((s) => s.stream + ':' + s.width + 'x' + s.height).join(' + '));
        for (const ws of h264.clients) { try { h264SendInit(ws); } catch { } }
        // 编码器起来后立刻同步一次「第二路要不要编」——连接时 proc 还没起来，那次同步是空转
        try { h264.s2Demand = null; setTimeout(() => { try { h264SyncDualDemand(); } catch { } }, 100); } catch { }
        return;
      }
      h264.dualMode = false;
      h264.dualInit = null;
      // 单路原生：同样按上报的编码建 init（老行为是 hevc；H.264 只在第二路用，这里为一致性也支持）
      {
        const _desc = j.description ? Buffer.from(String(j.description), 'base64') : null;
        const _kind = String(j.kind || '').toLowerCase();
        const _codec = String(j.codec || '');
        const _avc = (_kind === 'h264') || /^avc1/i.test(_codec);
        h264.initInfo = {
          avcC: _avc ? _desc : null,
          hvcC: _avc ? null : _desc,
          kind: _avc ? 'h264' : 'hevc',
          sampleEntry: _avc ? 'avc1' : 'hvc1',
          timescale: Number(j.timescale) || 90000,
          width: Number(j.width) || H264_W,
          height: Number(j.height) || H264_H,
          codec: _codec || (_avc ? 'avc1.42E01E' : 'hvc1.1.6.L153.90'),
          sprop: null
        };
      }
      try {
        const hvcC = h264.initInfo.hvcC;
        const hi = hvcC ? hevcHvcCInfo(hvcC) : null;
        if (hi && hi.vps.length && hi.sps.length && hi.pps.length) {
          h264.initInfo.sprop = {
            vps: hi.vps[0].toString('base64'),
            sps: hi.sps[0].toString('base64'),
            pps: hi.pps[0].toString('base64'),
            profile: String(hi.profile), level: String(hi.level), tier: String(hi.tier)
          };
        }
      } catch { }
      inited = true;
      console.log('h264: [' + __tag + '] init ' + h264.initInfo.codec + ' ' + h264.initInfo.width + 'x' + h264.initInfo.height
        + ' desc=' + ((h264.initInfo.hvcC || h264.initInfo.avcC || { length: 0 }).length) + 'B');
      for (const ws of h264.clients) { try { h264SendInit(ws); } catch { } }
    }
    // 逐帧：单路 [ts][key][len][data]（9 字节头）；双路 [stream][ts][key][len][data]（10 字节头）
    let off = 0;
    const hdr = h264.dualMode ? 10 : 9;
    while (buf.length - off >= hdr) {
      const sid = h264.dualMode ? buf[off] : 0;
      const base = h264.dualMode ? off + 1 : off;
      const ts = buf.readUInt32BE(base);   // 2026-11-17：无符号（单调 µs 的低 32 位，回绕交给客户端展开）
      const key = buf[base + 4] === 1;
      const len = buf.readUInt32BE(base + 5);
      if (len <= 0 || len > 32 * 1024 * 1024) { buf = Buffer.alloc(0); break; }
      if (buf.length - off < hdr + len) break;
      const data = buf.subarray(base + 9, base + 9 + len);
      off += hdr + len;
      h264.frames++;
      if (h264.dualMode) { if (sid === 2) h264.frames2 = (h264.frames2 | 0) + 1; else h264.frames1 = (h264.frames1 | 0) + 1; }
      // 2026-11-17：关键帧体积统计原来只在 RTC 侧的 feed264() 里做，WS+原生编码器这条主路
      // 一直是空的（/h264-status 的 kf 恒为 0）。主路才是现在真正在用的那条，这里补上（只算流 1）。
      if (!h264.dualMode || sid !== 2) {
        try { kfBuf.push({ kb: data.length / 1024, key: !!key }); if (kfBuf.length > 4000) kfBuf.shift(); } catch { }
      }
      h264.tsUs = ts;
      h264.lastFrameAt = Date.now();
      touchProbeConsume();   // 触摸→编出这一帧的间隔（/h264-status 的 touchMs）
      for (const ws of h264.clients) {
        if (h264.dualMode && (ws.__stream === 2 ? 2 : 1) !== sid) continue;
        try { h264SendFrame(ws, ts, key, data); } catch { }
      }
      // 2026-11-22【让 HTTP/RTC 也吃上原生零拷贝】：RTC 的两条进料口（Pion 侧车 feed264 /
      // DataChannel h264RtcSendFrame）以前**只挂在 ffmpeg 的 fMP4 解析分支**上，原生编码器
      // （nvenc/mf）的帧只进 WS —— 所以只收 H.264 的设备（尤其 http 入口走 WebRTC）永远吃不到
      // 零拷贝，必须让 ffmpeg 起来。这里把原生帧也喂进去：参数集取自 init（spsPpsPrefix 按
      // hvcC/avcC 拼），AVCC→Annex-B 由 feed264 内部的 annXB 负责。只喂主路（第二路走 S2 通道）。
      if (!h264.dualMode || sid === 1) {
        try { h264RtcSendFrame({ ts: ts, key: key, data: data }); } catch { }
        try { feed264(key, data); } catch { }
      }
    }
    if (off > 0) buf = buf.subarray(off);
  });
  proc.stderr.on('data', (d) => {
    if (!isCurrent()) return;
    const s = String(d).trim();
    if (!s) return;
    const lines = s.split('\n');
    h264.lastError = lines.slice(-1)[0];
    // 2026-11-17：**每一行都要记** —— 之前只记最后一行，init 失败时的具体 rc 全被吞掉，只能靠猜
    for (const ln of lines) {
      if (!ln.trim()) continue;
      console.log('h264: [' + __tag + '] ' + ln.trim().slice(0, 200));
      // 2026-11-26【运动探针】：nvenc-dual 每 15 帧打一行 `[motion] 0.0123`（96×58 帧差/255）。
      // 实测分离度：静止桌面 0.0009~0.0013，动态场景 0.066~0.279。自动档用它决定"该不该降帧/升帧"。
      try {
        const mm = /\[motion\]\s+([0-9]*\.?[0-9]+)/.exec(ln);
        if (mm) { h264.motionScore = Number(mm[1]) || 0; h264.motionAt = Date.now(); }
      } catch { }
      // 2026-11-26：mf-dual 确认"帧率热改"生效 → 放行 mf 上的自动降帧
      try { if (/帧率已热改为/.test(ln)) h264.mfHotFpsOk = true; } catch { }
      // 2026-11-20（真机事故：混合显卡模式 100% 黑屏）：
      // 现象：Legion Zone 切「智能/混合」后显示输出来到核显（AMD 610M 驱动 2560x1600、RTX 5070 无输出），
      //   零拷贝链路是"DXGI 复制显示输出的帧 -> 直接喂 NVENC"，帧在 iGPU 上 ->
      //   OpenEncodeSessionEx 全版本失败（api13/12/10/9 -> rc=15，api11 -> rc=1），编码器 217ms 退出，
      //   用户"没画面但能操控"（输入通道独立）。
      // 关键判断：这类失败是**确定性设备不匹配**，不是 MapInputResource 那种瞬时资源问题 -> 重试无意义。
      // 所以：第一次见到就立刻上层冷却 10 分钟并改用 ffmpeg（用户马上有画面），原因写进 lastError 便于归因。
      try {
        // 2026-11-20（审计自查发现）：strikes 只在失败时 +1、从不重置 →
        // 两次相隔很久的偶发失败（各自都已恢复）会累加到 2，让第二次误触发 10 分钟冷却。
        // 见到成功标志就清零。
        if (/session ok|nvenc init ok|PASS|resource mapped ok/.test(ln)) h264.nativeFailStrikes = 0;
        if (/FAIL: init stream|OpenEncodeSessionEx|FAIL: init/.test(ln)) {
          // 2026-11-20（我自己的过判 · 实测纠正）：NVENC 会话在"连续快速启停"时可能短暂失败
          // （实测：同一 exe 连续跑 4 次，第 4 次 rc=15；等几秒再跑就 PASS）。
          // 所以**不能一次失败就判 10 分钟不可用** —— 要求 60 秒内连续 2 次。
          h264.nativeFailStrikes = (h264.nativeFailStrikes | 0) + 1;
          if (h264.nativeFailStrikes < 2) {
            try { console.log('h264: [native] 初始化失败（第 ' + h264.nativeFailStrikes + ' 次，可能是会话未回收）→ 走短重试，不判定设备不匹配'); } catch { }
          } else if (!h264.nativeFailAt || Date.now() - h264.nativeFailAt > 60000) {
            h264.nativeFailAt = Date.now();
            h264.nativeDownUntil = Date.now() + 10 * 60 * 1000;
            // 2026-11-27【归因不许写死】：原来这里固定写"显示输出可能不在 NVIDIA：混合显卡模式"，
            // 但同一个正则也命中 `FAIL: init stream`（可能是驱动/会话/资源）→ 界面会一直是错的结论，
            // 真排障的人被带偏。改成按**实测适配器状态**拼，测不到就如实写"未识别"。
            let _av = null;
            try { _av = h264AdapterState(); } catch { }
            const _deskName = (_av && _av.known && _av.desktop && _av.desktop.name) ? String(_av.desktop.name) : '未识别';
            const _onNv = (_av && _av.known) ? (_av.nvidiaOwnsDesktop ? '是' : '否') : '未识别';
            h264.lastError = '自研零拷贝 NVENC 连续 2 次初始化失败（桌面适配器：' + _deskName + '；在 NVIDIA 上：' + _onNv
              + '）→ 10 分钟内改用 ffmpeg';
            h264.nativeDeviceFail = (h264.nativeDeviceFail | 0) + 1;
            console.log('h264: [native] 初始化失败且属设备不匹配类 -> 10 分钟冷却，改用 ffmpeg（第 ' + h264.nativeDeviceFail + ' 次；桌面适配器=' + _deskName + '，在 NVIDIA=' + _onNv + '）');
            setTimeout(() => { try { h264ForceRestart('native-device-mismatch'); } catch { } }, 200);
          }
        }
      } catch { }
      // 2026-11-19（真机故障护栏 · 第二路）：MapInputResource/InitializeEncoder rc=8 时说明这次环境
      // 开不了两路（显存/资源）。记录 10 分钟冷却，避免每 3 秒重试一次把主路也拖崩。
      try {
        if (/\[s2\]\s*(FAIL|MapInputResource|InitializeEncoder)/.test(ln)) {
          h264.dualFailUntil = Date.now() + 10 * 60 * 1000;
          if (!h264.__dualFailLogged) {
            h264.__dualFailLogged = 1;
            console.log('h264: [native] 第二路初始化失败 → 冷却 10 分钟（期间只跑单路，主路优先）');
            // 二路失败的那几次尝试可能留下坏资源，主路跟着不吐帧 → 5 秒内没出帧就**干净重启一次**
            // （比等看门狗 15 秒再重启快得多，用户少黑 10 秒）。
            const framesAt = Number(h264.frames) || 0;
            const t = setTimeout(() => {
              try {
                if (h264.proc !== proc) return;                  // 进程已换，不用管
                if ((Number(h264.frames) || 0) > framesAt) return; // 主路在出帧 → 正常
                console.log('h264: [native] 二路失败后主路 5 秒没出帧 → 干净重启（不带着坏资源继续）');
                h264ForceRestart('dual-fail-stall');
              } catch { }
            }, 5000);
            if (t.unref) t.unref();
          }
        }
      } catch { }
    }
  });
  proc.on('exit', (code) => {
    const wasCurrent = (h264.proc === proc);
    if (wasCurrent) { h264.proc = null; h264.killPending = false; }
    const aliveMs = Date.now() - (h264.startedAt || 0);
    console.log('h264: [' + __tag + '] exit code=' + code + (wasCurrent ? ('（存活 ' + Math.round(aliveMs) + 'ms）') : '（已脱钩，忽略）'));
    if (!wasCurrent) return;            // 主动停/被替换：不重试
    try { h264LogEvent((proc.__mf ? 'mf' : 'native') + ' 退出 code=' + code + ' 存活=' + Math.round(aliveMs) + 'ms'
      + (h264.lastError ? (' 错误=' + String(h264.lastError).slice(0, 100)) : '')); } catch { }
    // 2026-11-20（mf 后端）：mf-dual 自己退了 → **不重试 mf**（已证明起不来），
    // 冷却 10 分钟 + 写清原因，让下一次 h264Start 直接走 ffmpeg（用户马上有画面）。
    if (proc.__mf) {
      h264MfDown('进程退出 code=' + code + '（存活 ' + Math.round(aliveMs) + 'ms）');
      if (h264AnyViewer()) setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, 400);
      return;
    }
    // 2026-11-17（体检）：原生编码器也会因为**瞬时** GPU 资源起不来（实测 MapInputResource rc=8，
    // 上一个编码器刚被杀、显存没回收）。以前这里直接退出 → 页面 5 秒没画面 → 掉兜底。
    // 现在：有限重试；连续失败则 2 分钟内改用 ffmpeg，避免反复黑屏。
    if (code === 4) {
      // 2026-11-21【混合显卡】：桌面输出不在 NVIDIA 适配器（Optimus / 用户切了显示模式）。
      // 这不是"重试能好"的错误 —— 3 次 3/6/9 秒的重试期用户看到的是黑屏。
      // 立刻重置探测、短冷却，让下一轮直接改走核显硬编（mf），失败再退 ffmpeg/GDI。
      h264NvencProbeReset();
      h264.nativeDownUntil = Date.now() + 60000;
      h264.nativeRetry = 0;
      h264.lastError = 'NVENC 用不了：桌面输出不在 NVIDIA 适配器（混合显卡模式）→ 改用核显硬编（mf）';
      console.log('h264: [native] exit=4（桌面不在 NVIDIA）→ 重置探测，立即改走 mf/ffmpeg');
      // 2026-11-23：后端从 nvenc 掉到 mf/ffmpeg → 触发重审，让档位上限跟着实际能力走
      try { deviceReauditSoon('native exit=4（桌面不在 NVIDIA）'); } catch { }
      if (h264AnyViewer()) setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, 300);
      return;
    }
    if (code === 3) {                   // 编码器自己要求重启（分辨率变了）
      setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, 300);
      return;
    }
    if (!h264AnyViewer()) return;
    if (aliveMs > 5000) h264.nativeRetry = 0;      // 正常跑过一段时间 → 重新计数
    h264.nativeRetry = (h264.nativeRetry | 0) + 1;
    // 2026-11-23【老显卡适配·最重要的一条】：GTX 750 这类 Maxwell 一代卡，
    // ffmpeg 的 hevc_nvenc 探针**能过**（驱动声明支持），但 nvenc.exe 实际用 HEVC 初始化必失败
    // （init stream / rc=8）→ 主路永远起不来 → 客户看到"清晰模式启动失败 + 黑屏 + 3fps 流畅"。
    // 连续 2 次在 HEVC 模式下失败 = 这台机器的 NVENC 编不了 HEVC，直接标记能力不可用，
    // 从此主路走 H.264（清晰模式立刻可用），不再每 60 秒白试一次 HEVC。
    // 备注：换显卡/更新驱动后重启服务会重新探测，能力自动恢复。
    if (H264_CODEC === 'hevc' && h264.nativeRetry >= 3 && HEVC_AVAIL
        && !h264.hevcEverWorked && !(h264.hevcDownUntil && Date.now() < h264.hevcDownUntil)) {
      HEVC_AVAIL = false;
      HEVC_WHY = '这一轮连续 ' + h264.nativeRetry + ' 次编 HEVC 失败（30 分钟后会自动再试一次）';
      H264_CODEC = 'h264';
      H264_WANT_CODEC = 'h264';
      // 2026-11-23【关键】：只冷却 **30 分钟**，不是永久 —— 瞬时故障（显存没回收/GPU 忙）会自己好，
      // 永久降级会让一台本来支持 HEVC 的机器永远用 H.264。真老卡每 30 分钟白试一次，代价可接受。
      h264.hevcDownUntil = Date.now() + 30 * 60 * 1000;
      try { h264LogEvent('HEVC 连续失败×' + h264.nativeRetry + ' → 暂改 H.264（30 分钟后自动重试，非永久）'); } catch { }
      try { console.log('h264: [HEVC 冷却] 连续 ' + h264.nativeRetry + ' 次失败 → 暂用 H.264，30 分钟后自动再试（曾编成功过则不降级）'); } catch { }
      h264.nativeRetry = 0;
      if (h264AnyViewer()) setTimeout(function () { try { if (h264AnyViewer()) h264Start(); } catch { } }, 300);
      return;
    }
    if (h264.nativeRetry <= 3) {
      const delay = 3000 * h264.nativeRetry;   // 2026-11-18：给 MapInputResource 留回收时间（原 600ms 太快）
      console.log('h264: [native] 故障退出，' + delay + 'ms 后重试（第 ' + h264.nativeRetry + ' 次）');
      setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, delay);
      return;
    }
    h264.nativeRetry = 0;
    h264.nativeDownUntil = Date.now() + 120000;
    console.log('h264: [native] 连续 ' + 4 + ' 次失败 → 2 分钟内改用 ffmpeg');
    // 2026-11-23：硬件编码器确定用不了了 → 让审查把等级也降下来（否则档位仍按硬编给，软编会吃满 CPU）
    try { deviceReauditSoon('native 连续失败，改用 ffmpeg'); } catch { }
    setTimeout(() => { try { if (h264AnyViewer()) h264Start(); } catch { } }, 500);
  });
}

// ffmpeg 输出/退出都走这里：旧进程（被 h264Stop 脱钩的）一律忽略，避免把解析器搅烂
function h264AttachEncoder(proc) {
  const isCurrent = () => h264.proc === proc;
  proc.stdout.on('data', (d) => {
    if (!isCurrent()) return;
    h264.bytes += d.length;
    h264.pending = Buffer.concat([h264.pending, d]);
    // 2026-11-12（压测后加）：这个解析函数是**同步**的，而且 mp4Boxes 会整段扫描 pending。
    // 2026-11-11 压测在 churn 场景抓到一次 2819ms 事件循环卡顿 → 音频管道写超时 → 丢 3.5 秒声音。
    // 卡顿期间日志是空白的，无法定位。这里记录耗时与缓冲大小，下次复现就能知道是不是解析器。
    const _pt0 = process.hrtime.bigint();
    processH264Buffer();
    try {
      const _ms = Number(process.hrtime.bigint() - _pt0) / 1e6;
      const _pend = h264.pending ? h264.pending.length : 0;
      if (_ms > 50 || _pend > 1024 * 1024) {
        const _t = Date.now();
        if (_t - (h264._parseLogAt || 0) > 5000) {
          h264._parseLogAt = _t;
          console.log('[h264-parse] 耗时 ' + _ms.toFixed(0) + 'ms，输入 ' + d.length + 'B，缓冲余 ' + _pend + 'B');
        }
      }
    } catch { }
  });
  proc.stderr.on('data', (d) => {
    if (!isCurrent()) return;
    const s = String(d).trim();
    // 2026-11-17：过滤掉调试统计行，别让 STATS 污染 lastError（/h264-status 会显示它）
    if (s && s.indexOf('STATS') !== 0) { h264.lastError = s.split('\n').slice(-1)[0]; }
  });
  proc.on('exit', (code) => {
    const wasCurrent = isCurrent();
    if (wasCurrent) { h264.proc = null; h264.killPending = false; }
    console.log('h264: ffmpeg exit ' + code + (wasCurrent ? '' : '（旧进程，忽略）'));
    if (!wasCurrent) return;
    try { h264LogEvent('ffmpeg 退出 code=' + code + ' 存活=' + Math.round(Date.now() - (h264.startedAt || 0)) + 'ms'
      + (h264.lastError ? (' 错误=' + String(h264.lastError).slice(0, 100)) : '')); } catch { }
    // 2026-11-18（现场：连上了但黑屏）：ffmpeg 若起来就死（exit null 或存活 < 3 秒），这条路就是坏的，
    // 必须立刻放回原生重试 —— 否则会停在一条永远不出帧的链上。
    try {
      const __alive = Date.now() - (h264.startedAt || 0);
      if (__alive < 3000) {
        h264.nativeDownUntil = 0;
        h264.nativeRetry = 0;
        console.log('[h264] ffmpeg 只活了 ' + Math.round(__alive) + 'ms → 判定这条路不可用，放回原生重试');
      }
    } catch { }
    // 2026-11-11（B2）：两路模式熔断。这台机器如果做不了「一次采集两路编码」（驱动/编码器限制），
    // **绝不能让主路跟着死** —— 立刻退回单路，2 分钟内不再尝试，并把第二路降级回"共享主路"。
    // 不 return：让下面的秒退保护照常接管，它会重排一次 h264Start，那次就会走单路。
    if (h264DualOn) {
      const aliveMs = Date.now() - (h264.startedAt || 0);
      if (aliveMs < 3000) {
        h264DualOn = false;
        dualFailUntil = Date.now() + 120000;
        h264.quickFails = 0;   // 给单路重试一个干净的起点，别被"秒退两次"误判成机器不支持
        h264.lastError = '两路模式启动失败，已回退单路（2 分钟内不再尝试）';
        console.log('h264: ' + h264.lastError);
        try { s2DegradeToShared('两路模式启动失败'); } catch { }
      }
    }
    // 2026-11-07：秒退保护。零拷贝路径在个别机器上会立刻失败（-40 Function not implemented），
    // 以前会无限重试、画面永远黑。这里连续 2 次在 2 秒内退出就判定该路径不可用，
    // 永久退回过滤器路径再重启，保证用户至少能看到画面。
    try {
      const alive = Date.now() - (h264.startedAt || 0);
      if (alive < 2000) {
        h264.quickFails = (h264.quickFails || 0) + 1;
        if (h264.quickFails >= 2 && H264_NATIVE) {
          H264_ZEROCOPY = false;
          H264_NATIVE = false;
          h264.quickFails = 0;
          h264.lastError = 'zero-copy 连续秒退，已回退过滤器路径';
          console.log('h264: ' + h264.lastError);
        } else if (h264.quickFails >= 2) {
          // 非零拷贝路径也连续秒退：桌面复制/编码器不可用（虚拟机、远程桌面、锁屏）→ 暂不可用，60 秒后重试
          // 2026-11-23：只把"原始错误"传进去，由 h264MarkUnavailable 翻成人话给客户看
          h264MarkUnavailable('', h264.lastError || '桌面复制采集不可用');
          h264.quickFails = 0;
        }
      } else {
        h264.quickFails = 0;
      }
    } catch (e) { }
    // 单窗口模式下编码器死了，采集端也要一起收掉，否则 h264Start 会被 h264.cap 挡住
    if (h264.cap) { const c = h264.cap; h264.cap = null; try { c.kill(); } catch { } }
    if (h264AnyViewer()) {
      setTimeout(() => { if (h264AnyViewer()) h264Start(); }, 1500);
    }
  });
  proc.on('error', (e) => { if (isCurrent()) h264.lastError = String(e.message || e); });
}

// ================= 2026-11-19：按客户端屏幕比例出流（A 方案） =================
// 目标：客户端用 object-fit:contain 就正好满屏 —— 没有黑边、也没有拉伸变形。
// 做法：把"输出尺寸"改成客户端屏幕比例，并让编码器对**源画面做保比例居中裁剪**
//       （DXVA VideoProcessor 的 SetStreamSourceRect，不碰手搓的 NV_ENC_CONFIG）。
// 设备多样：优先级只认"最近真正在用/在请求的那台"，且带 3% 阈值 + 20 秒冷却，避免互相抢。
const H264_FIT = { aspect: 0, at: 0, by: '', lastChangeAt: 0, crop: null };
function h264FitPlan(width, aspect) {
  // 返回 { outW, outH, crop: {x,y,w,h} | null }
  const wRaw = Number(width) || 0;
  if (!(aspect >= 0.8 && aspect <= 5)) return null;      // 比例异常就当没报（竖屏/桌面都合法）
  const capW = Number(CAP_W) || 2560, capH = Number(CAP_H) || 1600;
  const outW = evenDown(Math.min(wRaw || capW, capW));
  let outH = evenDown(Math.round(outW / aspect));
  outH = Math.max(360, Math.min(outH, evenDown(capH)));
  if (!(outW > 0) || !(outH > 0)) return null;
  // 源裁剪：在 CAP_W×CAP_H 里取一个**同比例**的最大居中矩形
  let cw = Math.round(capH * (outW / outH));
  let ch = capH;
  if (cw > capW) { cw = capW; ch = Math.round(capW * (outH / outW)); }
  cw = evenDown(Math.min(cw, capW));
  ch = evenDown(Math.min(ch, capH));
  const cx = evenDown((capW - cw) / 2);
  const cy = evenDown((capH - ch) / 2);
  const crop = (cw >= capW - 2 && ch >= capH - 2) ? null : { x: cx, y: cy, w: cw, h: ch };
  return { outW, outH, crop, aspect };
}
/** 客户端上报自己的屏幕比例（视口/物理屏都行，只取比例）。带防抖与"谁在说话"的记录。 */
function h264NoteClientAspect(cid, vw, vh, why) {
  const w = Number(vw) || 0, h = Number(vh) || 0;
  if (!(w >= 200 && h >= 200)) return null;
  const a = w / h;
  if (!(a >= 0.8 && a <= 5)) return null;
  // 2026-11-19（紧急回退开关）：用户当场要求"不要铺满了，要全屏就得了"，
  // 且担心按比例出流引起抖动。这里加配置闸门：只有 screen.h264.fitClients === true 才启用；
  // 默认关闭 = 出流尺寸只跟档位走（老行为），不切比例、不裁剪、不额外重启。
  try { if (!(cfgH264 && cfgH264.fitClients === true)) { return null; } } catch { return null; }
  // 2026-11-19（设备多样，防"两台不同比例互相抢"）：同时有多台在看时，**不**因为新请求就换比例，
  // 只在"只有一台在看"（或本来没有比例）时才接受 —— 否则手机 20:9 和平板 16:10 会来回切，画面一直在变。
  let _viewers = 0;
  try { _viewers = (h264 && Number(h264.viewers)) || 0; } catch { }
  const prev = H264_FIT.aspect;
  if (prev && _viewers > 1) {
    try { console.log('[fit] 当前有 ' + _viewers + ' 台在看，忽略 ' + String(cid || '').slice(0, 24) + ' 的 ' + a.toFixed(3) + '（保持 ' + prev.toFixed(3) + '，避免两台不同比例互相抢）'); } catch { }
    H264_FIT.by = String(cid || '').slice(0, 24); H264_FIT.at = Date.now();
    return { applied: false, aspect: prev, multi: true };
  }
  const changed = !prev || Math.abs(a - prev) / prev > 0.03;
  const now = Date.now();
  H264_FIT.by = String(cid || '').slice(0, 24);
  H264_FIT.at = now;
  if (!changed) return { applied: false, aspect: prev };
  if (now - H264_FIT.lastChangeAt < 20000 && prev) {
    try { console.log('[fit] ' + H264_FIT.by + ' 报比例 ' + a.toFixed(3) + '，但 20 秒内已切换过（' + prev.toFixed(3) + '）→ 这次不切'); } catch { }
    return { applied: false, aspect: prev, cooldown: true };
  }
  H264_FIT.aspect = a;
  H264_FIT.lastChangeAt = now;
  try { console.log('[fit] 目标比例 ' + (prev ? prev.toFixed(3) + ' → ' : '') + a.toFixed(3) + '（来自 ' + H264_FIT.by + (why ? ' · ' + why : '') + '）'); } catch { }
  return { applied: true, aspect: a };
}
/** 起编码器前把它落到 H264_W/H264_H 与裁剪矩形上（幂等：比例没变就不动）。 */
function h264ApplyAspectToOutSize() {
  const a = H264_FIT.aspect;
  if (!(a >= 0.8 && a <= 5)) { H264_FIT.crop = null; return false; }
  const plan = h264FitPlan(H264_W, a);
  if (!plan) { H264_FIT.crop = null; return false; }
  const changed = plan.outH !== H264_H;
  if (changed) {
    try { console.log('[fit] 输出尺寸 ' + H264_W + 'x' + H264_H + ' → ' + plan.outW + 'x' + plan.outH + '（比例 ' + a.toFixed(3) + '）'); } catch { }
    H264_W = plan.outW; H264_H = plan.outH;
  }
  H264_FIT.crop = plan.crop;
  if (plan.crop) {
    try { console.log('[fit] 源裁剪 ' + plan.crop.x + ',' + plan.crop.y + ' ' + plan.crop.w + 'x' + plan.crop.h + '（居中，无拉伸）'); } catch { }
  }
  return true;
}

// 2026-11-20 新增（DXGI 不可用机器的兜底）：把 capture.exe 已经在产的 JPEG 帧喂给 ffmpeg。
// 这类机器（虚拟机 / 云主机 / 旧驱动 / 远程会话）DXGI 桌面复制拿不到，capture.exe 会自动退 GDI
// 仍然能出画面，但 ffmpeg 的 ddagrab 是纯 DXGI → 清晰模式直接不可用，用户只剩 12fps 的 MJPEG。
// 这里复用 capture.exe 的管道（服务端本来就在读），把每帧 JPEG 写进 ffmpeg 的 stdin，
// ffmpeg 用 -f mjpeg 解码再交给 h264_mf 编码 —— 像素链路完全不碰 DXGI。
function h264PipeCaptureAllowed() {
  // 单窗口采集有自己的链路（win-capture.exe），两种不要叠加
  if (H264_WIN > 0) return false;
  // 两路编码依赖 ddagrab 一次采集两路，管道兜底不参与
  try { if (h264NativeDualOn()) return false; } catch { }
  // 用户可在配置里关掉：screen.h264.pipeCapture = false
  try { if (cfgH264 && cfgH264.pipeCapture === false) return false; } catch { }
  return true;
}

// 2026-11-23【删除平行机制】：这里原来有个 h264SoftGuard()，在每次 h264Start 前把
// 「后端=ffmpeg 但等级还是 good」硬压成 basic。那是**绕过审查**的补丁（审查职责被拆成两处）。
// 正确做法已收敛回 deviceAudit：它现在用 h264NativeWanted()（实际可用性）判 nvenc，
// 再由 deviceReauditSoon() 在编码器降级时触发重审 —— 单一职责，不再各写一套。
// 2026-11-26【日志如实】：ffmpeg 这条兜底路的**实际编码器**（别再把整条路都叫"CPU 软编"）。
// 现场教训：`[cap] CPU 软编` 是写死文案，客户机器上其实跑的是 hevc_nvenc 硬编 →
// 对面的 AI 据此断言"没上 NVENC、编码器是 CPU 软编"，整条排障方向跑偏。
function h264FfEncName() {
  try {
    if (H264_CODEC === 'hevc') return 'hevc_nvenc';        // 生产 ffmpeg 没有 hevc_mf，hevc 只能 nvenc
    if (H264_ENCODER === 'nvenc') return 'h264_nvenc';
    return 'h264_mf' + (H264_MF_HW ? '（硬件 MFT）' : '（软件 MFT = CPU 编码）');
  } catch { return 'ffmpeg'; }
}
function h264Start() {
  // killPending：上一只 ffmpeg 还没退干净。**这时绝不能再 spawn**，
  // 否则会同时跑多只编码器、共用一个解析缓冲（2026-11-05 晚就是这样卡死 node 的）。
  // h264.cap：单窗口采集端正在启动（还没起 ffmpeg），也不能重复 spawn。
  if (!H264_ENABLED || h264.proc || h264.killPending || h264.cap) return;
  H264_FB_CAP = null;   // 这次起流重新判定（走 native/mf 时自然保持 null）
  // 2026-11-19（用户要 A 方案：按客户端屏幕比例出流，做到"无黑边且不变形"）：
  // 把"目标比例"落到这一路的**输出尺寸**上，并算出源裁剪矩形交给编码器。
  // 关键设计（设备多样 + 防抖）：
  //   · 比例来自最有"话语权"的那台设备（见 h264NoteClientAspect），**不是**写死某台机器；
  //   · 变化阈值 3% + 最短 20 秒一次，避免两个不同比例的设备互相抢；
  //   · 只在**起编码器**时应用，运行中不重建（换比例靠下一次自然重启或用户点重新连接）。
  try { h264ApplyAspectToOutSize(); } catch { }
  // 2026-11-24【中继自适应】：全自动档 + 手机↔电脑走中继 → 主动压到 1080p@30/8M（手动档不动）
  try {
    const _rc = relayAutoCap();
    if (_rc) {
      // 2026-11-26：w/fps 为 0 = 宽限窗口内"这两项不设限"（起流时 peer 还停在空闲期的 DERP，
      // 判定不可信，见 LINK_GRACE_MS）。**只认正的 w/fps**，否则会把帧率写成 0。
      const _nw = (Number(_rc.w) > 0) ? Math.min(H264_W, _rc.w) : 0;
      if (_nw > 0 && _nw !== H264_W) {
        H264_W = evenDown(_nw);
        H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
      }
      if (Number(_rc.fps) > 0 && Number(H264_FPS) > _rc.fps) H264_FPS = _rc.fps;
      if (_rc.kbps > 0 && Number(H264_KBPS) > _rc.kbps) H264_KBPS = _rc.kbps;
      if (_rc.grace) {
        if (!h264.__relayGraceAt || Date.now() - h264.__relayGraceAt > 60000) {
          h264.__relayGraceAt = Date.now();
          try { console.log('h264: [link] 起流宽限 ' + Math.round(LINK_GRACE_MS / 1000) + ' 秒（判定=中继 ' + (_rc.relay || '?') + '，但这是空闲期状态）→ 先不压宽/帧，只压码率 ' + (_rc.kbps || 0) + 'kbps'); } catch { }
        }
      } else if (!h264.__relayCapAt || Date.now() - h264.__relayCapAt > 60000) {
        h264.__relayCapAt = Date.now();
        console.log('h264: [link] 走中继（' + (_rc.relay || '未知') + '）→ 全自动档压到 '
          + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps');
        try { h264LogEvent('链路: 走中继（' + (_rc.relay || '未知') + '）→ 自动档 ' + H264_W + 'x' + H264_H + '@' + H264_FPS); } catch { }
      }
    }
  } catch { }
  // 2026-11-23【HEVC 判死的恢复路径】：上面只冷却 30 分钟，这里到期后自动重新尝试 HEVC。
  // 这样"瞬时故障"能自己恢复；只有真正每次都失败的机器才会长期停在 H.264（每 30 分钟白试一次）。
  try {
    if (h264.hevcDownUntil && Date.now() >= h264.hevcDownUntil) {
      h264.hevcDownUntil = 0;
      if (String(H264_CODEC_CFG || '') === 'hevc') {
        HEVC_AVAIL = true; HEVC_WHY = ''; H264_WANT_CODEC = 'hevc';
        try { h264LogEvent('HEVC 冷却结束 → 重新尝试 HEVC'); } catch { }
        try { console.log('h264: [HEVC 冷却] 30 分钟到期 → 重新尝试 HEVC'); } catch { }
      }
    }
  } catch { }
  // 2026-11-23【自愈·用户实测「改服务后又变 h264」】：H264_WANT_CODEC 会被"临时 H.264"污染
  // （某个观众只要 H.264 → 主路切 h264），而恢复依赖 h264Stop 里一个条件分支
  // （__h264Temporary && !startQueued）。那条路径一旦没走到（被标 startQueued、标志被别处清掉），
  // 就会**永久卡在 h264** —— 而且诊断页看起来一切都正常（hevcAvail=true / wsHevc=1），极难发现。
  // 现在改成按**当前真实需求**重算（单一真相源）：没有"只收 H.264"的观众 + 配置是 hevc + 能力可用
  // → 一律用 HEVC。不再依赖任何历史标志位。
  try {
    let _wantH264Viewers = 0;
    try {
      for (const _w of h264.clients) {
        if (_w && String(_w.__wantCodec || '') === 'h264') _wantH264Viewers++;
      }
    } catch { }
    if (_wantH264Viewers === 0 && H264_CODEC_CFG === 'hevc' && HEVC_AVAIL) {
      if (H264_WANT_CODEC !== 'hevc' || h264.__h264Temporary) {
        H264_WANT_CODEC = 'hevc';
        h264.__h264Temporary = 0;
        try { console.log('h264: [自愈] 当前没有只收 H.264 的观众 → 恢复 HEVC'); } catch { }
      }
    }
  } catch { }
  // 2026-11-25【自动启用 HEVC】：放在所有 codec 判定之前 —— 配置没写 codec 的机器在这里补上。
  // 内部五道门槛；不满足就原样保持 H.264。
  try { maybePromoteHevc('起流'); } catch { }
  // 2026-11-12 HEVC P1：每一次真正起编码器都按"当前请求的 codec"落地。
  if (H264_WANT_CODEC === 'hevc' && !HEVC_AVAIL) H264_WANT_CODEC = 'h264';
  // 2026-11-25【HEVC 的"这一轮能不能编"兜底】：见 h264HevcEncodableNow() 的注释。
  // 典型现场：AMD/Intel 机器 MF 探针证明能编 HEVC（HEVC_AVAIL=true）→ 之后 mf-dual 冷却 10 分钟，
  // ffmpeg 兜底却拿着 hevc_nvenc 起 → 秒退 → 清晰模式空转。这里把 codec 压回 H.264，
  // 保证"冷却期仍然能看"；mf 恢复后下一次起流会按 HEVC_AVAIL 自动回到 HEVC（不需要人管）。
  try {
    if (H264_WANT_CODEC === 'hevc' && !h264HevcEncodableNow()) {
      H264_WANT_CODEC = 'h264';
      console.log('h264: [codec] 这一轮没有能编 HEVC 的后端（nvenc/mf 都不可用）→ 压回 H.264，保证画面还在');
    }
  } catch { }
  H264_CODEC = H264_WANT_CODEC;
  // 2026-11-25【HEVC 试运行·开始计时】：自动启用后，第一场 HEVC 会话从这里开始被量。
  try {
    if (h264.autoHevc && !h264.autoHevc.tested && !h264.autoHevc.running && H264_CODEC === 'hevc') {
      const _t = h264.autoHevc;
      _t.running = true;
      _t.at = Date.now();
      _t.f0 = Number(h264.frames) || 0;
      _t.accMs = 0; _t.accFrames = 0; _t.restarts = 0;
      _t.lastFrames = Number(h264.frames) || 0;
      _t.lastAt = Date.now();
      console.log('h264: [codec] HEVC 试运行开始计时（要凑满 45 秒**有效**测量、出帧 ≥60；编码器重建会把窗口重开，不算失败）');
    }
  } catch { }
  // 2026-11-23：事件日志挪到**赋值之后** —— 原来记的是上一次的旧 codec，诊断页会误导
  // （曾出现"事件环全是 hevc 启动、/h264-status 却报 h264"的假矛盾）。
  try { h264LogEvent('启动: codec=' + H264_CODEC + ' ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps'); } catch { }
  // 2026-11-12：主路都退回 H.264 了，就不需要"codec 回落第二路"（省一份 GPU 编码）；
  // 真正有第二路观众时 h264Ensure 不会走到这里（会把 S2 会话算作其他人）。
  if (H264_CODEC !== 'hevc' && S2.codecFallback) {
    S2.codecFallback = false;
    S2.profile = null;
  }
  // 2026-11-21：每次起编码器前**先探一次适配器**（缓存 30 秒，纯枚举、不打搅桌面复制）。
  // 后面的 "用 nvenc 还是 mf" 全靠它；探测失败就按老路试（known=false 不禁用 nvenc）。
  try { h264NvencProbe(true); } catch { }
  // 2026-11-08：桌面复制不可用（虚拟机等）时不要再起 ffmpeg，否则会无限秒退重试
  if (h264TemporarilyUnavailable()) {
    // 2026-11-21【混合显卡例外】：ffmpeg 的 ddagrab 按**默认适配器**取输出，在混合模式下必然失败，
    // 会把这条路标记成"不可用"并一路进 GDI 兜底 —— 但 mf-dual 自己会找"有桌面的那块适配器"，
    // 必须让它先试（否则混合显卡用户永远停在 20fps 的 GDI 上）。
    const __adG = h264AdapterState();
    if (!__adG.optimus) {
      // 2026-11-20：不再直接放弃 —— 设备能抓到画面（capture.exe 走 GDI）就还有救：
      // 改走"管道喂帧"链路，绕开 ddagrab/DXGI 依赖。真抓不到时才按原逻辑放弃。
      if (h264PipeCaptureAllowed()) return h264StartScreenGdi();
      h264.lastError = H264_REASON; return;
    }
  }
  if (h264.stopTimer) { clearTimeout(h264.stopTimer); h264.stopTimer = null; }
  if (H264_WIN > 0) return h264StartWindow();
  // 2026-11-06 结论（记录一下，别再试错）：GPU 侧缩放这条路在这台机器上不通 ——
  //   · ddagrab 的 video_size 是「裁剪采集区域」不是缩放，用它会让手机只看到画面左上角；
  //   · scale_d3d11 在某些显卡 + 驱动组合上创建 NV12 纹理直接 E_INVALIDARG。
  // 所以全屏缩小仍走 CPU（hwdownload → swscale lanczos），但把「缩放 + 转 NV12」合成一次 pass：
  // 由编码器声明 -pix_fmt nv12，filter 里不再接 format=nv12（实测少约 25% CPU，输出保持一致）。
  // ⚠ 这里必须用 h264DualOn（已经过"命名管道 listening"门控的状态），**不能**直接算 h264WantDual()。
  // 踩过的坑（2026-11-11，本轮实测）：观众连接会走 h264Ensure → h264Start，如果这里重算
  // h264WantDual()，就会出现"管道还没 listening 就 spawn 带管道输出的 ffmpeg"——
  // ffmpeg 报 Error opening output files: No such file or directory，秒退两次后
  // 整条清晰模式被标记不可用 60 秒，页面直接回落到 WS。
  const dual = h264DualOn && h264WantDual();
  // 2026-11-17（阶段 2 / N2）：原生编码器优先。它自己抓屏+缩放+编码（零拷贝），
  // 不支持两路输出，所以只在单路 HEVC 且配置开启时走；任何异常都回退到下面的 ffmpeg 路径。
  if (!dual && h264NativeWanted() && !H264_WIN) {
    try {
      h264ResetCounters();
      // 2026-11-17（用户要求：配置不许锁死）：起编码器前**只按物理能力**兜底 ——
      // 上限 = 采集宽 CAP_W（以及可选的 screen.h264.maxWidth），不再写死 1920。
      // 用户选多大就编多大；设备解不动由客户端自己降档，不在这里替用户做决定。
      try {
        const __cfgMax = Number(cfgH264 && cfgH264.maxWidth) || 0;
        const __hardMax = __cfgMax >= 640 ? Math.min(CAP_W, __cfgMax) : CAP_W;
        if (H264_W > __hardMax) {
          console.log('h264: [guard] 宽度 ' + H264_W + ' 超过物理上限 ' + __hardMax + '（采集宽）→ 压回');
          H264_W = evenDown(__hardMax);
          H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
        }
      } catch { }
      const nargs = ['x', String(H264_W), String(H264_H), '86400', String(H264_FPS), String(H264_KBPS), String(H264_CODEC),
        (H264_RC === 'cbr' ? 'cbr' : 'vbr'), 'ws'];
      // 2026-11-24【单帧上限·B】：按"当前队列 + 平均帧字节"算出单帧上限，交给 NVENC 的 VBV。
      // 全屏/最小化这类整屏变化会吐巨帧 —— 一帧就能堵满 64KB 的中继队列（客户体感"卡几秒"）。
      // 只缩小、不放大：编码器内部的 kbps/4 预算更大时以这个为准。
      try {
        const _fb = frameBudgetBytes({ kbps: H264_KBPS, fps: H264_FPS, queueBytes: h264WsHighNow(), link: PEER_LINK.kind });
        const _fbBits = Math.round(_fb * 8);
        if (_fbBits > 0) {
          h264.frameBudget = _fb;
          h264.frameBudgetBits = _fbBits;
          try { console.log('h264: [frame-cap] 单帧上限 ' + Math.round(_fb / 1024) + 'KB（' + Math.round(_fbBits / 1000) + 'kbit；队列 ' + Math.round(h264WsHighNow() / 1024) + 'KB，' + H264_KBPS + 'kbps@' + H264_FPS + '）'); } catch { }
        }
      } catch { }
      // 2026-11-17（两路）：同一进程再开一路编码（不同分辨率/帧率），帧在同一条 stdout 上打 stream 标签
      const __dualNat = h264NativeDualOn();
      // 2026-11-17（第二路换档）：启动时用"当前第二路观众的最弱档"，没人看就沿用上次的档位
      const __p2 = __dualNat ? h264EffectiveDualProfile() : null;
      if (__p2) { h264.lastDualProfile = __p2; }
      if (__p2) nargs.push('dual', String(__p2.w), String(__p2.h), String(__p2.fps), String(__p2.kbps), h264DualS2Codec());
      // 2026-11-24【真故障修复】：--vbv-bits 原来插在 dual 参数**前面**，把位置参数全错位：
      // args[9] 不再是 'dual'（dualMode=false）、args[10] 变成 '--vbv-bits' 会被当 w2 解析 →
      // 双路配置全乱 → [s1] init stream 1 失败 → HEVC 连败 3 次进冷却 → 永远 H.264。
      // 附加参数只能放**最后**（位置参数固定在 0..14）。
      try { if (Number(h264.frameBudgetBits) > 0) nargs.push('--vbv-bits', String(h264.frameBudgetBits)); } catch { }
      // 2026-11-29【滚动刷新】：`screen.h264.nativeIntraRefreshMs` > 0 时让原生编码器开 intra-refresh
      // （不再是每 2 秒一个真 IDR）。真机录屏实测：周期性 IDR 会让这台手机每 2 秒"整块画面重影/半帧"
      // （锐度峰-峰 9~56%，UU 是 0.3%）。参数 = 刷完一整帧所需的毫秒数 = 丢包/新观众的恢复时间。
      // 必须放在**位置参数之后**（AGENTS：附加参数只能放最后，前面加会错位成 dual 参数）。
      try {
        const _irMs = Math.max(0, Math.min(2000, Math.round(Number(cfgH264 && cfgH264.nativeIntraRefreshMs) || 0)));
        if (_irMs > 0) { nargs.push('--intra-refresh', String(_irMs)); console.log('h264: [ir] 启用滚动刷新 ' + _irMs + 'ms（不再每 2 秒插 IDR）'); }
      } catch { }
      h264.dualProfile = __p2 || null;
      console.log('h264: [native] start ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps（零拷贝 DXGI+NVENC）');
      // 2026-11-19（A 方案）：把源裁剪矩形交给编码器（具名参数，位置无关）
      try {
        var _fc = H264_FIT && H264_FIT.crop;
        if (_fc && _fc.w > 0 && _fc.h > 0) {
          nargs.push('--crop=' + _fc.x + ',' + _fc.y + ',' + _fc.w + ',' + _fc.h);
        }
      } catch { }
      console.log('h264: [native] args=' + nargs.join(' '));
      const np = spawn(NATIVE_ENC_EXE, nargs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      // 2026-11-17（N3）：stdin 留一条控制通道 —— 码率/帧率变化时热更新，不重启（换档中断 0ms）
      np.__native = true;
      h264.proc = np;
      h264.startedAt = Date.now();
      h264AttachNative(np);
      // 2026-11-19（第二路跟随主路）：第二路档位是在 spawn 之前算的，而这次重启可能正是因为
      // 主路宽度变了（换档/配置热重载/设备降档）。等编码器起来再算一次：
      // 主路变窄 → 第二路要跟着降；主路有观众时走"推迟"（不打断主路），没有才真正换档。
      setTimeout(() => { try { h264DualReplan('post-start'); } catch { } }, 2500);
      return;
    } catch (e) {
      console.log('h264: [native] 启动失败，回退 ffmpeg：' + String(e && e.message || e));
      h264.proc = null;
    }
  }
  // 2026-11-20：**第二个自研后端** —— mf-dual（Media Foundation）。默认关闭。
  // 只有"nvenc 不想要/不可用"（缺 nvenc.exe、nativeDownUntil 冷却、nativeEncoder 未开等）
  // 且 screen.h264.encoders.mf===true 且 bin\mf-dual.exe 在 时才走到这里。
  // 它的输出协议与 nvenc 字节级一致 → 直接复用 h264AttachNative（同一套解析/广播/ABR/看门狗）。
  if (!dual && h264MfWanted() && !H264_WIN) {
    try {
      h264ResetCounters();
      // 起编码器前的物理上限兜底（与 nvenc 分支同口径：只按采集宽 + 可选 maxWidth，不替用户降档）
      try {
        const __cfgMax = Number(cfgH264 && cfgH264.maxWidth) || 0;
        const __hardMax = __cfgMax >= 640 ? Math.min(CAP_W, __cfgMax) : CAP_W;
        if (H264_W > __hardMax) {
          console.log('h264: [mf] 宽度 ' + H264_W + ' 超过物理上限 ' + __hardMax + '（采集宽）→ 压回');
          H264_W = evenDown(__hardMax);
          H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
        }
      } catch { }
      // 2026-11-20：**双路（第二路）先不支持** —— mf-dual 的 ws 模式只出一条流。
      // h264WantDual() 里已经对 mf 返回 false，这里再兜一层并留日志（免得后人以为漏了）。
      if (h264DualOn || h264.dualMode || h264WantDual()) {
        console.log('h264: [mf] 双路（第二路）暂不支持 → 强制单路（所有观众看同一条流）');
      }
      h264.dualMode = false;   // 单路：解析器按 9 字节帧头走
      h264.dualProfile = null;
      const margs = ['x', String(H264_W), String(H264_H), '86400', String(H264_FPS), String(H264_KBPS), String(H264_CODEC),
        (H264_RC === 'cbr' ? 'cbr' : 'vbr'), 'ws'];
      console.log('h264: [mf] start ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps（自研 Media Foundation 编码器）');
      console.log('h264: [mf] args=' + margs.join(' '));
      const mp = spawn(MF_ENC_EXE, margs, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      mp.__native = true;   // 复用现有 native 解析器（init JSON + 9 字节帧头 → h264SendFrame 广播）
      mp.__mf = true;       // 但必须带这个标记：h264NativeWanted()/双路/状态都靠它区分 nvenc
      h264.proc = mp;
      h264.startedAt = Date.now();
      h264.mfStartedAt = Date.now();
      h264AttachNative(mp);
      // 2026-11-20：**5 秒无帧就算失败**（要求：起不来或 5 秒无帧 → 冷却 10 分钟 → 回落 ffmpeg）。
      // 注意不能只看 lastFrameAt（可能是上一只编码器留下的旧值），用帧计数有没有长过来判。
      const __mfFrames0 = Number(h264.frames) || 0;
      const __mfTimer = setTimeout(function () {
        try {
          if (h264.proc !== mp) return;                          // 进程已换/已停：不管
          if ((Number(h264.frames) || 0) > __mfFrames0) return;   // 有帧了 → 正常
          if (Number(h264.mfDownUntil) > Date.now()) return;      // 已经判过失败（别重复冷却）
          console.log('h264: [mf] 启动后 5 秒没有出帧 → 判定不可用');
          h264MfDown('启动后 5 秒没有出帧');
          try { h264ForceRestart('mf-no-frames'); } catch { }
        } catch { }
      }, 5000);
      if (__mfTimer.unref) __mfTimer.unref();
      return;
    } catch (e) {
      console.log('h264: [mf] 启动失败，回落 ffmpeg：' + String((e && e.message) || e));
      h264.proc = null;
      h264MfDown('spawn 失败: ' + String((e && e.message) || e));
    }
  }
  // 2026-11-26【软编能力上限·真机实测】：走到这里 = 自研后端（native/mf）都没起来、用 ffmpeg 兜底。
  // 实测 2560×1600 走 ffmpeg 的 CPU hwdownload+scale 只有 ~15fps、CPU 0.36 核，还会害 ABR 把码率砍到地板。
  // 按能力压到 1600 宽 / ≤30fps（与 DEVICE_CAPS 的 basic 档一致）—— 宁可糊一点，也不要卡成 PPT。
  // ⚠ 2026-11-26：这条压制**必须让用户看见**（他被静默压了档），记录写进 H264_FB_CAP。
  try {
    const _encN = h264FfEncName();
    const _askedW = Number(H264_W) || 0, _askedF = Number(H264_FPS) || 0;
    let _capped = false;
    if (_askedW > 1600) {
      const _ar = (Number(H264_H) > 0 && Number(H264_W) > 0) ? (Number(H264_H) / Number(H264_W)) : 0.625;
      H264_W = 1600;
      H264_H = Math.max(2, Math.round((1600 * _ar) / 2) * 2);
      if (Number(H264_FPS) > 30) H264_FPS = 30;
      _capped = true;
      try {
        console.log('h264: [cap] 兜底编码（ffmpeg + ' + _encN + '）→ 压到 ' + H264_W + 'x' + H264_H + '@' + H264_FPS
          + '（你要的是 ' + _askedW + 'x@' + _askedF + '；2560 宽在这条路上实测 ~15fps）');
      } catch { }
    }
    // 无论压没压都记一条"这轮走的是兜底编码"，供状态页/自检读；页面只在 capped=true 时提示用户。
    H264_FB_CAP = {
      at: Date.now(), enc: _encN, width: H264_W, height: H264_H, fps: H264_FPS,
      askedW: _askedW, askedFps: _askedF, capped: _capped,
      why: _capped ? '零拷贝/核显硬编后端没起来，走的是 ffmpeg（' + _encN + '）：2560 宽在 CPU 回读+缩放下只有 ~15fps' : '',
    };
  } catch { }
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    // 2026-11-11（B2）：-y 是给「两路模式下第二路写命名管道」用的 —— ffmpeg 的 file 协议会把已存在的
    // 命名管道当成"文件已存在"而拒绝写（实测报 File already exists. Exiting.）。
    // 主路走 stdout，加 -y 对它没有任何影响。
    '-y',
    // 低延迟输入：不探测/不缓存
    '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0',
    '-f', 'lavfi', '-i', `ddagrab=framerate=${H264_FPS}:draw_mouse=0:output_idx=${H264_MON}`,
  ];
  // 2026-11-21 夜【ffmpeg 兜底路的 HDR】：HDR 桌面 + 非双路 → 输入改成 mf-dual --pre 的 NV12 原始流。
  // 双路模式共用一个 ddagrab 给两路编码，没法掺预处理器 → 双路时保持原样（HDR 下 8bit）。
  const preOn = !dual && h264PreWanted();
  let preProc = null;
  if (preOn) {
    args.length = 0;      // 丢掉 ddagrab 那串，换 rawvideo
    args.push('-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
      '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0',
      '-f', 'rawvideo', '-pix_fmt', 'nv12', '-s', H264_W + 'x' + H264_H, '-r', String(H264_FPS), '-i', 'pipe:0');
  }
  if (dual) {
    // 一次 ddagrab、两个输出：每路各自 hwdownload → scale → NVENC，第二路写命名管道回 Node。
    // 注意：这里**不能保留零拷贝**（H264_NATIVE 那条路）—— 实测这只 ffmpeg（8.1.3 裁剪版）
    // 无法在保留 d3d11 帧的同时给第二个消费者做格式转换，会直接
    // "Impossible to convert between the formats supported by the filter"。
    // 所以两路模式一律走 hwdownload；单路模式完全不受影响，仍是原来的零拷贝路径。
    args.push('-filter:v', h264FilterChain(H264_W), '-pix_fmt', 'nv12', '-r', String(H264_FPS), ...h264EncOnly());
    args.push(...H264_MP4_TAIL, 'pipe:1');
    const p2 = S2.profile || { w: 1280, fps: 30, kbps: 8000 };
    args.push('-filter:v', h264FilterChain(p2.w), '-pix_fmt', 'nv12', '-r', String(p2.fps), ...s2EncArgs(p2.fps, p2.kbps));
    args.push(...H264_MP4_TAIL, 'file:' + S2_FMP4_PIPE);
  } else if (preOn) {
    // 帧已经是 NV12、尺寸就是流分辨率 → 不需要滤镜链，也**不能**写 d3d11（输入是内存 rawvideo）
    args.push('-pix_fmt', 'nv12', '-r', String(H264_FPS));
    args.push(...h264EncArgs());
  } else {
    args.push(...(H264_NATIVE ? [] : ['-filter_complex', h264Filter(), '-map', '[v]']));
    // 2026-11-17（真机/本机实测）：零拷贝路径下必须显式写 **d3d11**（ddagrab 出的就是 d3d11 帧）。
    // 之前这里固定写 nv12 → ffmpeg 会插 auto_scale 去转换 → 报
    // "Impossible to convert between the formats supported by the filter 'Parsed_null_0'"
    // → quickFails 累计把 H264_NATIVE 自动关掉，所以这条零拷贝路一直没真正生效。
    // 实测（本机 2560x1600@60, 12M HEVC）：nv12 路径 2.7 核 → d3d11 零拷贝 **0.18 核**。
    args.push('-pix_fmt', H264_NATIVE ? 'd3d11' : 'nv12');
    // 2026-11-10：强制恒定帧率（CFR）。ddagrab 是 VFR（桌面变才出帧），
    // 不补帧的话帧间隔忽长忽短，浏览器判定为抖动 → jitter buffer 自动膨胀 → 「缓」一路涨到 300ms。
    // 实测 iPhone 17 Pro 也一样涨，说明问题在发送端不是设备解码。
    args.push('-r', String(H264_FPS));
    args.push(...h264EncArgs());
  }
  console.log('h264: start ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps'
    + (H264_CODEC === 'hevc' ? ' codec=hevc' : '')
    + (H264_IR_MS > 0 ? (' 渐进刷新(' + H264_IR_MS + 'ms/轮)') : '')
    + (dual ? (' + 第二路 ' + (S2.profile ? S2.profile.w : '?') + 'x@' + (S2.profile ? S2.profile.fps : '?') + ' 一次采集两路编码') : ''));
  h264ResetCounters();
  let proc = null;
  try {
    // 2026-11-13：spawn 在 Windows 上是同步的（libuv CreateProcess），冷启动/杀软扫描时
    // 可能把事件循环卡住几百毫秒到 1 秒多；这里专门计时，方便和 [lag] 对照。
    paPhase('encoder:spawn');
    const _spawnT0 = Date.now();
    if (preOn) {
      // 先起预处理器，再把它的 stdout 接到 ffmpeg 的 stdin（与 GDI 兜底那条路同一个套路）
      if (h264.preProc && !h264.preProc.killed) { try { h264.preProc.kill(); } catch { } }   // 上一只先收掉
      preProc = spawn(MF_ENC_EXE, ['--pre', String(H264_W), String(H264_H), String(H264_FPS)],
        { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let preErr = '';
      h264.preProc = preProc;
      preProc.stderr.on('data', (d) => {
        const s = String(d).trim();
        if (!s) return;
        preErr = s.split('\n').slice(-1)[0];
        if (/^\[(pre|hdr)\]|^=== mf-dual --pre/.test(s)) console.log('h264: [pre] ' + s);
      });
      preProc.on('exit', (code) => {
        if (h264.proc !== proc) return;                     // 已经在重启/已换：不管
        const frames = Number(h264.frames) || 0;
        // 2026-11-27【审计 F10】：按"这次有没有真干过活"给不同冷却，**不再是本进程永久放弃**。
        const _cool = frames > 0 ? HDR_PRE_COOL_OK_MS : HDR_PRE_COOL_FAIL_MS;
        h264PreDownUntil = Date.now() + _cool;
        h264PreOff = true;                                  // 兼容旧读取方（等价于"现在处于冷却"）
        console.log('h264: [pre] 预处理器退出 code=' + code + '，帧计数=' + frames
          + (frames > 0 ? '（起过作用 → 退回 ddagrab 8bit，' + Math.round(_cool / 1000) + ' 秒后再试）'
            : '（一帧没出 → 退回 ddagrab 8bit，' + Math.round(_cool / 60000) + ' 分钟后再试）') + ' ' + preErr);
        try { proc.kill(); } catch { }                      // 让看门狗按原有节奏重启（这次不带 pre）
      });
      proc = spawn(FFMPEG_EXE, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      // ⚠ 本文件的编码器热更新会往 `h264.proc.stdin` 写 JSON 命令；预处理器模式下
      //   那根 stdin 是**视频管道**，掺进文本就整段花屏。这里统一拦掉字符串写入，
      //   只放行预处理器写的 Buffer 帧（pipe() 走的是同一个 write）。
      const __realWrite = proc.stdin.write.bind(proc.stdin);
      proc.stdin.write = function (chunk, a, b) {
        if (typeof chunk === 'string' || (chunk && chunk.__h264cmd)) {
          console.log('h264: [pre] 丢弃热更新命令（预处理器模式下 ffmpeg stdin 是视频管道）');
          const cb = (typeof a === 'function') ? a : (typeof b === 'function' ? b : null);
          if (cb) { try { cb(); } catch { } }
          return true;
        }
        return __realWrite(chunk, a, b);
      };
      preProc.stdout.pipe(proc.stdin);
      // ⚠ 泄漏坑（2026-11-21 夜实测踩到）：ffmpeg 死了但本进程还捏着它的 stdin 写端，
      //   预处理器的 write 永远不会失败 → 它会**永久阻塞**在一根满管道上，白占 D3D 资源
      //   （实测留下两个 mf-dual 僵尸，父进程都是 node）。所以 ffmpeg 一退就主动收尾。
      proc.on('exit', () => {
        try { proc.stdin.destroy(); } catch { }
        if (preProc && !preProc.killed) { try { preProc.kill(); } catch { } }
      });
      preProc.stdout.on('error', () => { });
      proc.stdin.on('error', () => { });
      console.log('h264: [pre] HDR 桌面 → mf-dual --pre ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' 喂 ffmpeg');
    } else {
      proc = spawn(FFMPEG_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    }
    const _spawnMs = Date.now() - _spawnT0;
    if (_spawnMs > 100) console.log('[h264-spawn] spawn 阻塞 ' + _spawnMs + 'ms（事件循环会被一起卡住）');
  } catch (e) {
    h264.lastError = String(e.message || e);
    console.log('h264: spawn failed ' + h264.lastError);
    h264.proc = null;
    return;
  }
  h264.proc = proc;
  paPhase('encoder:running');
    h264.startedAt = Date.now();
  h264AttachEncoder(proc);
}

// 2026-11-20：GDI 采集兜底 —— 给"拿不到 DXGI 桌面复制"的机器（虚拟机 / 云主机 / 旧驱动）用。
// 链路：screen-capture.exe（GDI StretchBlt → BGRA stdout）→ ffmpeg(-f rawvideo) → h264_mf。
// 完全不碰 DXGI；代价是 GDI 抓屏 + swscale 的 CPU（这台实测 1280 宽约 21fps）。
function h264StartScreenGdi() {
  const helper = join(HERE, 'bin', 'screen-capture.exe');
  if (!fileExists(helper)) { h264.lastError = '缺 bin/screen-capture.exe，无法用 GDI 兜底'; console.log('h264: [gdi] ' + h264.lastError); return; }
  h264ResetCounters();
  const capFps = Math.max(5, Math.min(30, H264_FPS));
  const outW = evenDown(Math.min(H264_W, 1920));      // GDI 缩放 + 软件编码，别一上来就 2560
  let cap = null;
  try {
    cap = spawn(helper, [String(capFps), String(outW)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    h264.lastError = 'GDI 采集启动失败: ' + String((e && e.message) || e);
    console.log('h264: [gdi] ' + h264.lastError);
    return;
  }
  h264.cap = cap;
  h264.startedAt = Date.now();
  console.log('h264: [gdi] 桌面复制不可用 → 改用 GDI 采集喂 ffmpeg（目标宽 ' + outW + ' @' + capFps + 'fps）');
  let started = false, errBuf = '';
  const startEncoder = (w, h) => {
    if (started || h264.cap !== cap) return;
    started = true;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', w + 'x' + h, '-r', String(capFps), '-i', 'pipe:0',
      '-pix_fmt', 'nv12',
      '-r', String(H264_FPS),                 // 输出强制 CFR（输入是尽力而为的节流帧率）
      ...h264EncArgs(),
    ];
    let ff = null;
    try { ff = spawn(FFMPEG_EXE, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }); }
    catch (e) {
      h264.lastError = String((e && e.message) || e);
      try { cap.kill(); } catch { }
      return;
    }
    h264.proc = ff;
    try { cap.stdout.pipe(ff.stdin); } catch { }
    h264AttachEncoder(ff);
    console.log('h264: [gdi] encoder ' + w + 'x' + h);
  };
  cap.stderr.on('data', (d) => {
    if (h264.cap !== cap) return;
    errBuf += String(d);
    const m = errBuf.match(/SIZE (\d+) (\d+)/);
    if (m && !started) { errBuf = errBuf.replace(m[0], ''); startEncoder(Number(m[1]), Number(m[2])); }
  });
  cap.on('exit', (code) => {
    if (h264.cap !== cap) return;
    h264.cap = null;
    console.log('h264: [gdi] capture exit ' + code);
    if (h264.proc) { try { h264.proc.kill(); } catch { } }
    if (h264AnyViewer()) { h264ForceRestart('gdi-capture-exit'); }
  });
}
// 单窗口采集：win-capture.exe 把窗口客户区以 BGRA 原始帧写到 stdout，
// 直接喂 ffmpeg 的 rawvideo（PrintWindow 即使窗口被挡也能拿到它自己的画面）。
// 帧率封顶 30：PrintWindow 每帧约 20–60ms，再高也跑不满。
function h264StartWindow() {
  const helper = join(HERE, 'bin', 'win-capture.exe');
  if (!fileExists(helper)) { console.log('h264: 缺 win-capture.exe，回退全屏采集'); H264_WIN = 0; return h264Start(); }
  const capFps = Math.max(5, Math.min(30, H264_FPS));
  h264ResetCounters();
  let cap = null;
  try {
    cap = spawn(helper, [String(H264_WIN), String(capFps)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  } catch (e) {
    h264.lastError = String(e.message || e);
    H264_WIN = 0;
    return h264Start();
  }
  h264.cap = cap;
  h264.startedAt = Date.now();
  console.log('h264: window capture hwnd=' + H264_WIN + ' @' + capFps + 'fps');
  let started = false, errBuf = '';
  const startEncoder = (w, h) => {
    if (started || h264.cap !== cap) return;
    started = true;
    const args = [
      '-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', w + 'x' + h, '-r', String(capFps), '-i', 'pipe:0',
      // 窗口尺寸可能是奇数（NVENC 要求偶数），且过大的窗口缩到 1280 宽再编码
      // 2026-11-27[F56]：上限 1920 → 1280。实测 2560 宽的大窗口经 PrintWindow+BGRA 管道只有 ~6fps，
      // 缩到 1280 后 CPU/带宽压力都降下来；小窗口本来就不受影响（只缩不放）。
      // 2026-11-06：format=nv12 去掉，改成 -pix_fmt nv12，让 swscale 一次 pass 完成缩放+转换
      '-vf', 'scale=min(iw\\,1280):-2:flags=lanczos+accurate_rnd',
      '-pix_fmt', 'nv12',
    // 2026-11-10：强制恒定帧率（CFR）。ddagrab 是 VFR（桌面变才出帧），
    // 不补帧的话帧间隔忽长忽短，浏览器判定为抖动 → jitter buffer 自动膨胀 → 「缓」一路涨到 300ms。
    // 实测 iPhone 17 Pro 也一样涨，说明问题在发送端不是设备解码。
    // 2026-11-27[F55]：窗口采集只有 capFps（≤30），原来输出仍按 H264_FPS（可能 90）→
    // ffmpeg 把 30 帧补成 90 帧（实测 7 秒收 517 帧≈74fps，白占码率/CPU）。输出必须跟采集一致。
    '-r', String(capFps),
      ...h264EncArgs()
    ];
    let ff = null;
    try {
      ff = spawn(FFMPEG_EXE, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      h264.lastError = String(e.message || e);
      H264_WIN = 0;
      try { cap.kill(); } catch { }
      return;
    }
    h264.proc = ff;
    // 2026-11-27[F55]：窗口模式的实际出流尺寸/帧率与全屏不同，单独记下来给 /h264-status 用
    try {
      const _sw = Math.min(w, 1280);
      const _sh = Math.max(2, evenDown(Math.round(_sw * h / w)));
      h264.winStream = { hwnd: H264_WIN, w: _sw, h: _sh, srcW: w, srcH: h, fps: capFps, at: Date.now() };
    } catch (e) { h264.winStream = { hwnd: H264_WIN, w: w, h: h, fps: capFps, at: Date.now() }; }
    try { cap.stdout.pipe(ff.stdin); } catch (e) { }
    h264AttachEncoder(ff);
    console.log('h264: window encoder ' + w + 'x' + h);
  };
  cap.stderr.on('data', (d) => {
    if (h264.cap !== cap) return;
    errBuf += String(d);
    // 客户区在屏幕上的物理矩形：页面用它做输入坐标换算（单窗口采集比窗口边框精确）
    const rm = errBuf.match(/RECT (-?\d+) (-?\d+) (\d+) (\d+)/);
    if (rm) {
      h264.winRect = { x: Number(rm[1]), y: Number(rm[2]), w: Number(rm[3]), h: Number(rm[4]) };
      errBuf = errBuf.replace(rm[0], '');
    }
    if (!started) {
      const m = errBuf.match(/SIZE (\d+) (\d+)/);
      if (m) { errBuf = errBuf.replace(m[0], ''); startEncoder(Number(m[1]), Number(m[2])); }
    } else {
      const s = errBuf.trim();
      if (s) h264.lastError = s.split('\n').slice(-1)[0];
    }
    if (errBuf.length > 4096) errBuf = errBuf.slice(-1024);
  });
  cap.on('exit', (code) => {
    if (h264.cap !== cap) return;
    h264.cap = null;
    console.log('h264: window capture exit ' + code);
    if (code === 2) {            // 客户区尺寸变了：重启整条管线
      h264.startQueued = true;
      h264Stop();
      setTimeout(() => { if (h264AnyViewer() && !h264.proc && !h264.killPending) h264Start(); }, 1200);
    } else if (code === 3) {     // 窗口关了：回退全屏采集
      H264_WIN = 0;
      h264.startQueued = true;
      h264Stop();
      setTimeout(() => { if (h264AnyViewer() && !h264.proc && !h264.killPending) h264Start(); }, 1200);
    } else {
      if (h264.proc) { try { h264.proc.kill(); } catch { } }
      // 采集端起来就挂了（没等到 SIZE）：稍后重试一次，别让画面一直黑着
      if (h264AnyViewer()) {
        setTimeout(() => { if (h264AnyViewer() && !h264.proc && !h264.cap && !h264.killPending) h264Start(); }, 1500);
      }
    }
  });
}

function h264Stop() {
  paPhase('encoder:stop');
  if (h264.stopTimer) { clearTimeout(h264.stopTimer); h264.stopTimer = null; }
  // 2026-11-17（非 HEVC 设备的临时切档）：为了给"吃不动 HEVC 的设备"临时切到 ffmpeg H.264 之后，
  // 编码器一停就把 codec 愿望**恢复成配置默认（HEVC）** —— 否则下一次启动还会是 H.264，
  // 你平板（能解 HEVC）就再也回不到零拷贝原生编码了。
  try {
    // 2026-11-22【真 bug】：切 codec 的路径是 h264Ensure → 置 startQueued → h264Stop → 退出后重启。
    // 而这里原来无条件把 WANT 复位成 HEVC，于是"刚设好的 h264"在重启前被抹掉 → 重启出来还是 HEVC
    // → RTC 侧车等 5 秒拿不到 h264 init → `codec-init-timeout` / 503（http 入口那台就永远吃不到 h264）。
    // 判据：本次停是为了**重启切换**（startQueued=true）时不要复位，只有真正收工才恢复配置默认。
    if (h264.__h264Temporary && !h264.startQueued) {
      h264.__h264Temporary = 0;
      H264_WANT_CODEC = H264_CODEC_CFG;
      console.log('h264: 临时 H.264 结束，编码器下次启动恢复成 ' + H264_CODEC_CFG);
    }
  } catch { }
  // 单窗口模式：采集端必须一起收掉，否则 h264Start 会被 h264.cap 挡住
  if (h264.cap) { const c = h264.cap; h264.cap = null; try { c.kill(); } catch { } }
  h264.winRect = null;   // 停止采集后旧的客户区矩形不再可信
  const proc = h264.proc;
  if (proc) {
    // 先脱钩：这只进程的输出/退出都不再影响状态；等它真退出了才允许再 spawn
    h264.proc = null;
    h264.killPending = true;
    try { proc.kill(); } catch { }
    const t = setTimeout(() => {
      if (!h264.killPending) return;
      try { proc.kill('SIGKILL'); } catch { }
      h264.killPending = false;
      if (h264.startQueued && (h264AnyViewer() || (h264.offerPending | 0) > 0)) { h264.startQueued = false; h264Start(); }
    }, 2500);
    proc.once('exit', () => {
      clearTimeout(t);
      h264.killPending = false;
      // 只有"确实有观众在等"才兑现排队的那次启动；否则会出现
      // stop→exit→start→stop 每 5 秒空转一轮（2026-11-05 晚踩过）
      if (h264.startQueued && (h264AnyViewer() || (h264.offerPending | 0) > 0)) { h264.startQueued = false; h264Start(); }
    });
  }
  h264.initInfo = null;
  h264.pending = Buffer.alloc(0);
  // 2026-11-27【F31】：重启后**不再**从"上限 ×0.7"重新起算 —— 记住重启前的实际码率，
  // 下次 init 走 keepFresh 分支沿用。实测：每次重建编码器都会冲一次再被砍（12617 → 2000，
  // 1280 宽都被砍到 0.06bpp 糊掉）。
  try {
    if (typeof h264AbrReset === "function") {
      if (Number(ABR.kbps) > 0) { abrKeepKbps = Number(ABR.kbps); abrKeepAt = Date.now(); }
      h264AbrReset();
    }
  } catch { }
  console.log('h264: stopped' + (proc ? '（等进程退出）' : ''));
}

// 需要"保证在编码"时统一走这里：上一只还没退干净就排队，等它退完立刻起，
// 不要盲目 spawn（多只 ffmpeg 同时喂一个解析器 = 2026-11-05 晚的卡死）。
// 2026-11-12 HEVC P1：参数是"这次希望用哪个编码器 codec"（h264/hevc），
// 编码器已经在跑且 codec 不同时，只有在没有其他观众的情况下才重启切换。
function h264Ensure(wantCodec, force) {
  if (!H264_ENABLED) return;
  // 2026-11-17（两路必修）：原生编码器模式锁定 HEVC —— **一台设备回落 H.264 不能把全家拖下水**。
  // 现场：平板一次 WS 失败 → 走 RTC 并请求 h264 → 全局编码器被切成 H.264 → 其他设备全跟着降级，
  // 而且编码器一变成 h264，原生/两路全部失效（自锁）。这类设备应当走 MJPEG/低频兜底。
  try {
    const __locked = (H264_CODEC_CFG === 'hevc') && !!(cfgH264 && cfgH264.nativeEncoder === true) && fileExists(NATIVE_ENC_EXE);
    if (__locked && wantCodec === 'h264') {
      // 2026-11-17（给"吃不动 HEVC 的设备"一条高清路）：锁的本意是"一台设备回落 H.264 不能把
      // 全家人拖下水"。所以判据不该是"锁死"，而是**还有其他观众吗**：
      //   · 只有它一个人在看（或压根没人看）→ 允许整体切到 ffmpeg H.264，让它也能有高清
      //     （以前一律忽略 → 这类设备只能掉 5fps 的 MJPEG 兜底，实测 Android WebView 老版本/Linux Chrome 都这样）。
      //   · 还有别人在看 → 保持 HEVC 不动，它继续走兜底，绝不让别人的画面跟着降级。
      let __others = 0;
      try {
        __others = (h264.clients ? h264.clients.size : 0)
          + (rtc264Status.sessions || 0)
          + ((typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0);
      } catch { __others = 0; }
      // 注意：offer 这一侧"正要开始看"的那台设备还没被算进任何计数里，所以这里的 __others
      // 就是**其他观众**的人数。必须是 0 才允许切（哪怕只剩 1 个 WS 观众，也不能拉着它一起降级）。
      // 2026-11-22【策略更新】：以前"还有别人在看就绝不切 H.264"，是因为当年切过去等于让所有人
      // 落到 ffmpeg（2.7 核、延迟更差）。现在 H.264 也能跑原生零拷贝（nvenc/mf），代价只是
      // 一次 1~2 秒的编码器重建 —— 比让这台设备掉到 5fps MJPEG 低频好得多。
      // 因此：**只要切过去仍然是原生编码器**，有人在看也允许切；ffmpeg-only 的机器维持老规矩。
      const __h264NativeOk = (wantCodec === 'h264') && (function () { try { return h264NativeWanted(); } catch (e) { return false; } })();
      if (__others === 0 || __h264NativeOk) {
        if (!h264.__lockWarnedAt || Date.now() - h264.__lockWarnedAt > 60000) {
          h264.__lockWarnedAt = Date.now();
          console.log('h264: 切 H.264（其他观众 ' + __others + ' 个，切后仍是原生零拷贝 → 允许；他们会经历一次重建）');
        }
      } else {
        if (!h264.__lockWarnedAt || Date.now() - h264.__lockWarnedAt > 60000) {
          h264.__lockWarnedAt = Date.now();
          console.log('h264: 原生编码器模式锁定 HEVC（还有 ' + (__others - 1) + ' 个其他观众），忽略这台设备的 H.264 请求（它走兜底通道）');
        }
        wantCodec = 'hevc';
      }
    }
  } catch { }
  if (wantCodec === 'hevc') {
    if (HEVC_AVAIL) H264_WANT_CODEC = 'hevc';
  } else if (wantCodec === 'h264') {
    H264_WANT_CODEC = 'h264';
  }
  if (h264.proc) {
    if (H264_CODEC === H264_WANT_CODEC) return;
    // 2026-11-27【F18-A 切换闸门】：8 秒内刚发起过一次 codec 切换 → **不再重启**，本次请求按当前 codec 走。
    // 现场（10:0x，手机流量/中继东京，长时间黑屏）：WS 页面要 HEVC、RTC 侧车要 H.264（App 的 WebView
    // 不支持 H.265），每来一个请求就 force 重启编码器；旧进程还没退完，另一个请求又把它切回去
    // → 每次 `codec-init-timeout`、页面 3.5 秒等不到 init → 转 RTC → 再触发一次切换……死循环，
    // 直到「HEVC 冷却」把需求钉成 H.264 才稳定。调用方都能自适应 H.264，所以宁可按现状走。
    const _swAge = Date.now() - (Number(h264.switchAt) || 0);
    if (h264.switchAt && _swAge < 8000) {
      const _pendingTo = String(h264.switchTo || '?');
      H264_WANT_CODEC = H264_CODEC;
      if (!h264.__gateNotedAt || Date.now() - h264.__gateNotedAt > 8000) {
        h264.__gateNotedAt = Date.now();
        try { console.log('h264: [codec] 切换中（' + Math.round(_swAge / 1000) + ' 秒前刚发起 → ' + _pendingTo + '）→ 本次不重启，按当前 ' + H264_CODEC + ' 建会话'); } catch { }
      }
      return;
    }
    h264.switchAt = Date.now();
    h264.switchTo = H264_WANT_CODEC;
    h264.switchFrom = H264_CODEC;
    let otherViewers = 0;
    if (!force) {
      try {
        otherViewers = (h264.clients ? h264.clients.size : 0)
          + (rtc264Status.sessions || 0)
          + ((typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0);
      } catch { }
    }
    if (otherViewers > 0) {
      // 别人正在看：不打断，本次请求按当前编码器 codec 走（页面/侧车会按响应里的 codec 解码）
      H264_WANT_CODEC = H264_CODEC;
      return;
    }
    console.log('h264: 请求 codec=' + H264_WANT_CODEC + '，重启编码器切换（当前 ' + H264_CODEC + (force ? '，force' : '') + '）');
    h264.startQueued = true;
    h264Stop();
    // 2026-11-12：codec 切换本身来自一个正在建立的 offer（此刻侧车还没有会话，
    // h264Stop 的 exit 回调会按"有没有观众"决定不启动，于是 offer 等到 503）。
    // 这里在旧 ffmpeg 退干净后主动兑现这次切换；若 offer 最终没成，编码器空闲 45 秒会被看门狗收掉。
    let _switchTries = 0;
    const _kickSwitch = () => {
      if (h264.proc || h264.killPending) {
        if (++_switchTries < 25) setTimeout(_kickSwitch, 250);
        return;
      }
      if (h264.startQueued) { h264.startQueued = false; h264Start(); }
    };
    setTimeout(_kickSwitch, 250);
    return;
  }
  if (h264.killPending) {
    h264.startQueued = true;
    // 2026-11-13：切帧率/切 codec 后旧 ffmpeg 还没退干净时页面就发 offer。以前这里只排队，
    // 而 h264Stop 的 exit 回调要“有观众”才启动 → 页面等 init 超时 → 503，手机一直连不上。
    // 现在主动等旧进程退出后兑现这次启动（即使侧车会话还没建立）；offer 最终没成的话，
    // 编码器空闲仍由 45 秒看门狗收掉。
    let _kickTries = 0;
    const _kickStart = () => {
      if (h264.proc || h264.killPending) {
        if (++_kickTries < 25) setTimeout(_kickStart, 250);
        return;
      }
      if (h264.startQueued) { h264.startQueued = false; h264Start(); }
    };
    setTimeout(_kickStart, 250);
    return;
  }
  h264Start();
}

// 2026-11-12 HEVC P1：为新会话决定"侧车该按哪个 codec 谈"，并把 hvcC 里的参数集
// 作为 sprop 带给侧车（SDP fmtp 用）。
// 铁律：**侧车会话的 codec 必须等于编码器实际产出的 codec**，否则就是 hvc1 里塞 H.264 帧，
// 表现为黑屏而且不报错。所以这里等 fMP4 的初始化段（moov）出来，以它里面的 sample entry 为准。
async function offerSessionCodec(desired) {
  // 2026-11-22（http 黑屏重连的真因之一）：原来等的是"**任意** init"，于是编码器还在 HEVC 时
  // 会把**旧的 HEVC init** 当成结果，给一个"只要 H.264"的客户端建了 HEVC 会话 ——
  // 浏览器必拒（codec is not supported by remote）→ 页面重试 → 看起来就是黑屏重连。
  // 现在只认**目标 codec** 的 init：要 h264 就等 avc1，要 hevc 就等 hvc1/hev1。
  const _wantH264Init = String(desired) === 'h264';
  const _initOk = (x) => {
    if (!x) return false;
    const c = String(x.codec || '');
    if (_wantH264Init) return /^avc1/i.test(c) || String(x.kind || '') === 'h264';
    return /^(hvc1|hev1)/i.test(c) || String(x.kind || '') === 'hevc';
  };
  const waitInit = async (ms) => {
    const t0 = Date.now();
    for (;;) {
      if (_initOk(h264.initInfo)) return h264.initInfo;
      if (Date.now() - t0 >= ms) return null;
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  // 编码器没在跑（或 codec 不对）→ 交给 h264Ensure 决定：没观众就切换，有观众就保持现状。
  // 2026-11-12：不能用 rtc264Status.sessions 判断"有没有别人在看"——它是 5 秒轮询的，
  // 自己刚断开的会话还会被算进去，导致该切的 codec 切不过去（实测：页面回落 H.264 时
  // 服务端仍按 HEVC 建会话）。这里直接问侧车 /health，拿的是当下真实会话数。
  let liveSessions = -1;
  try {
    const side = await http264('/health', 'GET', null, 800);
    if (side && typeof side.sessions === 'number') liveSessions = side.sessions;
  } catch { }
  // 2026-11-17：原生模式下主路只有 HEVC —— 要 h264 的客户端在 RTC 这条路上没东西可谈。
  // 但"一律拒绝"会让这类设备直接掉进 5fps 的 MJPEG 兜底（实测 Android 老 WebView / Linux Chrome）。
  // 现在按观众数区分：
  //   · 没有别的观众（liveSessions==0 且没有 WS 观众）→ 允许切 ffmpeg H.264（硬编，画质/帧率都正常）；
  //   · 还有别人在看 → 维持 HEVC 和 409，绝不把别人的画面拖下水。
  let __allowH264Switch = false;
  try {
    const __locked2 = (H264_CODEC_CFG === 'hevc') && !!(cfgH264 && cfgH264.nativeEncoder === true) && fileExists(NATIVE_ENC_EXE);
    if (__locked2 && String(desired) === 'h264') {
      const __others2 = Math.max(0, liveSessions) + ((h264.clients && h264.clients.size) || 0);
      // 2026-11-22【逻辑修补】：主路**本来就是 h264** 时，再拒 h264 设备毫无意义 ——
      // 切无可切（H264_CODEC===desired），也不会让任何 HEVC 观众降级。原来的判据只看
      // "有没有别的观众"，于是典型坏场景：一台 http/RTC 手机把主路切到 h264 之后自己重连，
      // 侧车还会短暂把它自己的旧会话算进 readers → others>0 → 409 → 掉 MJPEG 低频。
      // 2026-11-22：主路已是 h264 → 切无可切，放行；否则只要切过去仍是原生零拷贝（h264NativeWanted）
      // 也放行 —— 其他观众最多经历一次 1~2 秒重建，远好过这台掉 5fps MJPEG。ffmpeg-only 机器维持老规矩。
      let __h264NativeOk2 = false;
      try { __h264NativeOk2 = h264NativeWanted(); } catch (e) { }
      if (__others2 === 0 || H264_CODEC === 'h264' || __h264NativeOk2) {
        __allowH264Switch = true;
        try { h264.__h264Temporary = 1; } catch (e) { }   // 编码器一停就回 HEVC（见 h264Stop）
        console.log('[rtc264-offer] 客户端要 h264，且没有其他观众 → 主路切 H.264（2026-11-22 起原生编码器也支持 H.264，且原生帧已喂 RTC 侧车 → 零拷贝不再让位给 ffmpeg）');
      } else {
        console.log('[rtc264-offer] native-hevc-only：客户端要 h264，但还有 ' + __others2 + ' 个其他观众 → 让页面走兜底');
        // 2026-11-21 修（真机日志抓到 TypeError）：这里原来写的是
        //   res.writeHead(409, …); res.end(…); return;
        // 但 **res 不在本函数作用域里**（本函数只返回结果，由调用方写响应），
        // 于是 writeHead 抛 ReferenceError 被裸 catch 吞掉，接着 `return;` 不带值 →
        // 调用方 pick.error 抛 TypeError → 页面拿到 500 而不是本该的 409，
        // 日志还多一条 "offer 处理异常 TypeError: Cannot read properties of undefined"。
        // 正解：把状态码和 reason 一起交给调用方去写。
        return { error: 'native-hevc-only', status: 409, reason: 'native-hevc-only' };
      }
    }
  } catch { }
  const noOtherViewer = liveSessions === 0 && (!h264.clients || h264.clients.size === 0);
  const needSwitch = !h264.proc || (H264_CODEC !== desired);
  // 这次 offer 本身就是"马上要有人看"：立刻清空空闲计时，别让 5 秒轮询把刚起的编码器停掉。
  rtc264IdleSince = 0;
  // 2026-11-13：切帧率/切 codec 时 offer 会撞上 h264Stop 的退出窗口。给这次 offer 记一个
  // pending 标记：h264Stop 的 exit 回调看到它就会兑现排队的启动，不再出现 503。
  // 2026-11-22【真 bug 补丁】：帧输入 socket 只在"侧车进程被本进程 spawn 时"连一次
  // （start264 的 child.on('spawn') 里）。服务端重启后，上一只侧车进程可能还活着 →
  // start264 直接复用/跳过 → conn264 永远是 null → **feed264 静默丢弃每一帧**
  // （症状：RTC 协商成功、codec 也对，但客户端 vid=0x0、侧车 framesIn=0）。
  // 这里在每次建会话前补一次，和 5 秒轮询里的那条补连逻辑一致。
  try { if ((!conn264 || conn264.destroyed) && side264) connect264Feed(); } catch { }
  h264.offerPending = (h264.offerPending | 0) + 1;
  let ii = null;
  try {
    // __allowH264Switch 已经确认"没有别的观众"，这时必须 force —— 否则 h264Ensure 里那条用
    // **5 秒轮询的** rtc264Status.sessions 做的守卫会把刚断开的自己也数进去 → 拒绝切换 → 又回到 HEVC。
    // 2026-11-22：把"切过去仍是原生零拷贝"也算进 force —— 否则 h264Ensure 里第二道判据
    // （!force 时有别人看就不切）会把这次切换挡掉，RTC 侧车只能等到 codec-init-timeout / 503。
    try { h264Ensure(desired, noOtherViewer || __allowH264Switch || __h264NativeOk2); } catch { }
    // 切 codec 要 kill+重启 ffmpeg，耗时长一些；同 codec 只要等第一段 moov。
    ii = await waitInit(needSwitch ? 5000 : 2500);
  } finally {
    h264.offerPending = Math.max(0, (h264.offerPending | 0) - 1);
  }
  if (!ii) {
    return { error: (h264.proc || h264.killPending) ? 'codec-init-timeout' : 'encoder-unavailable' };
  }
  // 要 H.264 却只拿到 HEVC：宁可回 409 让页面立刻重试，也不要建一个"必被浏览器拒绝"的会话
  // （拒绝后页面要黑屏等超时才重连，用户看到的就是每十几秒黑一次）。
  if (_wantH264Init && String(ii.kind || '') === 'hevc') {
    console.log('rtc264: [codec-mismatch] 要 h264 但编码器还是 hevc → 回 409 让页面重试（不建必失败的会话）');
    return { error: 'codec-mismatch', status: 409, reason: 'want-h264-got-hevc' };
  }
  if (ii.kind === 'hevc') {
    if (!ii.sprop) return { error: 'hevc-sprop-missing' };
    return {
      codec: 'hevc',
      body: {
        codec: 'hevc',
        spropVps: ii.sprop.vps,
        spropSps: ii.sprop.sps,
        spropPps: ii.sprop.pps,
        profileId: ii.sprop.profile,
        levelId: ii.sprop.level,
        // 2026-11-13：SDP 里**只报 Main tier（tier-flag=0）**，即使 NVENC 的 SPS 是 High tier。
        // 为什么：这台机器的 NVENC 在 1920x1200@60/20Mbps 下会自动选 L5.0 + **High tier**
        // （日志里的 hvc1.1.6.**H**150.90），而 hvcC 的 tier 位会被原样写进 fmtp → tier-flag=1。
        // 实测（安卓 Chrome 155 + App 的 WebView，同机）：对 tier-flag=1 的 H265 offer，
        // 浏览器直接回 `m=video 0`（整条视频 m-line 拒掉）+ `codec is not supported by remote`；
        // 同一个浏览器对 tier-flag=0 的同码流 offer 全部接受并能解出帧（隔离探针，见
        // .p1-avsync/hevc-neg/report-*.json）。桌面 Chrome 两种都接受，所以只在手机上发作。
        // 影响面：tier 只是 SDP 里的协商提示，真正的解码参数来自 SPS/hvcC（WebCodecs 的
        // description 和码流里的参数集），SDP 报 Main 不会让解码器按 Main 去解 High 的流。
        // 想从根上改成 Main tier 得给 NVENC 显式指定 -level（只给 -tier main 会被 NVENC 忽略，
        // 实测仍然出 High），但固定 level 会让 2560x1600@120 这类高档位直接 "Invalid Level"，
        // 所以这里只在 SDP 层收敛，编码器不动。
        tierFlag: '0',
      },
    };
  }
  return { codec: 'h264', body: { codec: 'h264' } };
}

// 为什么必须在服务端量：手机上只能看到"卡不卡"，看不到"是不是关键帧突发造成的"。
// 这里直接量"单帧峰值 / 关键帧均值 / >300KB 的帧数"，改任何编码参数都能立刻对比。
const kfBuf = [];
let kfStat = { n: 0, keyN: 0, keyAvgKB: 0, keyMaxKB: 0, maxKB: 0, over200: 0, over300: 0 };
setInterval(() => {
  if (!kfBuf.length) return;
  let sum = 0, keyMax = 0, max = 0, o2 = 0, o3 = 0;
  for (const e of kfBuf) {
    const k = e.kb;
    if (k > max) max = k;
    if (k > 200) o2++;
    if (k > 300) o3++;
    if (e.key) { sum += k; if (k > keyMax) keyMax = k; }
  }
  const keyN = kfBuf.filter((e) => e.key).length;
  kfStat = {
    n: kfBuf.length,
    keyN,
    keyAvgKB: keyN ? Math.round(sum / keyN) : 0,
    keyMaxKB: Math.round(keyMax),
    maxKB: Math.round(max),
    over200: o2,
    over300: o3,
  };
  kfBuf.length = 0;
}, 5000).unref?.();

const h264Wss = new WebSocketServer({ noServer: true });

// ---- B 方案：把帧转 Annex-B 并喂给 Pion 侧车 -------------------------------
function annxB(avcc) {
  const parts = [];
  let o = 0;
  while (o + 4 <= avcc.length) {
    const n = avcc.readUInt32BE(o);
    o += 4;
    if (n <= 0 || o + n > avcc.length) break;
    parts.push(Buffer.from([0, 0, 0, 1]));
    parts.push(avcc.subarray(o, o + n));
    o += n;
  }
  return Buffer.concat(parts);
}
// 2026-11-11：投递节奏观测的缓冲（feed264 里写入，定时器算百分位，/h264-status 暴露）
const feedCadBuf = [];
let feedCadLast = 0n;
let feedCad = { n: 0, avg: 0, p50: 0, p90: 0, max: 0 };
setInterval(() => {
  if (feedCadBuf.length < 2) return;
  const s = feedCadBuf.slice().sort((a, b) => a - b);
  let sum = 0;
  for (const v of s) sum += v;
  feedCad = {
    n: s.length,
    avg: Math.round((sum / s.length) * 10) / 10,
    p50: Math.round(s[Math.floor(s.length * 0.5)] * 10) / 10,
    p90: Math.round(s[Math.floor(s.length * 0.9)] * 10) / 10,
    max: Math.round(s[s.length - 1] * 10) / 10,
  };
  feedCadBuf.length = 0;
}, 5000).unref?.();

function spsPpsPrefix() {
  // 2026-11-12 HEVC P1：HEVC 的关键帧要拼 VPS/SPS/PPS（32/33/34）。
  // 为什么必须由 Node 拼：ffmpeg 的 fMP4 不把参数集写进 mdat（只在 hvcC 里），
  // 而侧车的 H265Payloader 是 SkipAggregation（不做参数集缓存），
  // 接收端（浏览器）要靠码流里的参数集才能建解码器。
  const ii = h264.initInfo;
  if (!ii) return Buffer.alloc(0);
  const out = [];
  const pushNal = (b) => {
    if (!b || !b.length) return;
    out.push(Buffer.from([0, 0, 0, 1]));
    out.push(b);
  };
  if (ii.kind === 'hevc') {
    const hi = hevcHvcCInfo(ii.hvcC);
    if (!hi) return Buffer.alloc(0);
    for (const n of hi.vps) pushNal(n);
    for (const n of hi.sps) pushNal(n);
    for (const n of hi.pps) pushNal(n);
    return Buffer.concat(out);
  }
  const b = ii.avcC;
  if (!b || b.length < 8) return Buffer.alloc(0);
  let o = 5;
  const ns = b[o] & 0x1f; o += 1;
  for (let i = 0; i < ns; i++) {
    const l = b.readUInt16BE(o); o += 2;
    pushNal(b.subarray(o, o + l)); o += l;
  }
  const np = b[o]; o += 1;
  for (let i = 0; i < np; i++) {
    const l = b.readUInt16BE(o); o += 2;
    pushNal(b.subarray(o, o + l)); o += l;
  }
  return Buffer.concat(out);
}
// 2026-11-12：**触屏反馈延迟**探针（用户要求测"单指拖动画面变化是否正常"）。
// 原理：从"收到触摸事件"到"编码器产出下一帧"的间隔，就是手指动到画面开始变的核心延迟
// （不含网络传输）。单指拖动时会连续出事件，取每段连续拖动的第一次事件做样本，
// 避免同一次拖动里几十个事件反复计入。
const TOUCH_PROBE = { at: 0, lastEventAt: 0, samples: [], acc: 0 };
// 2026-11-17（延迟测量）：打点/结算抽成函数。
// 以前打点只挂在 HTTP `/input`、结算只挂在 RTC 侧车的 feed264() —— 而现在的生产主路是
// **WS 输入通道 + 原生编码器**，两条都不经过上面那两处，于是 /h264-status 的 touchMs 一直是空的。
function touchProbeMark() {
  try {
    const t = Date.now();
    if (t - TOUCH_PROBE.lastEventAt > 120) TOUCH_PROBE.at = t;   // 间隔 >120ms 视为新一段操作
    TOUCH_PROBE.lastEventAt = t;
  } catch { }
}
function touchProbeConsume() {
  try {
    if (!TOUCH_PROBE.at) return;
    const d = Date.now() - TOUCH_PROBE.at;
    TOUCH_PROBE.at = 0;
    if (d >= 0 && d < 2000) {
      TOUCH_PROBE.samples.push(d);
      if (TOUCH_PROBE.samples.length > 200) TOUCH_PROBE.samples.shift();
      TOUCH_PROBE.acc += d;
    }
  } catch { }
}
function feed264(key, data) {
  // 关键帧体积统计（5 秒窗口，见 kfStat）：编码器产出的每一帧都算，供"关键帧突发"对比。
  try {
    if (data && data.length) { kfBuf.push({ kb: data.length / 1024, key: !!key }); if (kfBuf.length > 4000) kfBuf.shift(); }
  } catch { }
  // 触屏反馈探针结算：有未结算的触摸点 → 记录"触摸到出帧"的间隔
  try {
    if (TOUCH_PROBE.at) {
      const _d = Date.now() - TOUCH_PROBE.at;
      TOUCH_PROBE.at = 0;
      if (_d >= 0 && _d < 2000) {
        TOUCH_PROBE.samples.push(_d);
        if (TOUCH_PROBE.samples.length > 200) TOUCH_PROBE.samples.shift();
        TOUCH_PROBE.acc += _d;
      }
    }
  } catch { }
  if (!conn264 || conn264.destroyed || !conn264.writable) return;
  // 2026-11-11：投递节奏观测（查"画面间断感"用）。
  // 这里量的是 Node 把帧交侧车的时刻间隔，跟手机端 cad= 一起看就能定位抖动发生在
  // 上游（ffmpeg/Node 产帧成簇）还是下游（侧车发出/浏览器接收成簇）。
  try {
    const _t = process.hrtime.bigint();
    if (feedCadLast) {
      const _d = Number(_t - feedCadLast) / 1e6;
      if (_d >= 0 && _d < 2000) { feedCadBuf.push(_d); if (feedCadBuf.length > 1200) feedCadBuf.shift(); }
    }
    feedCadLast = _t;
  } catch { }
  // 侧车写不动（进程卡住/系统卡）时丢帧，绝不让 Node 的内存无限涨
  if (conn264.writableLength > 4 * 1024 * 1024) {
    rtc264FeedDrops++;
    // 2026-11-10：丢的这一帧必须让侧车知道 —— 否则它照旧往下推 P 帧，
    // 而这些 P 帧全缺参考帧（侧车不推进 RTP 序号，接收端也发现不了），
    // 表现就是连着花屏直到下一个 IDR。这里只打标记，下一帧真正写出去时带上。
    rtc264PendingGap = true;
    noteDrop(Date.now());
    return;
  }
  try {
    const payload = key ? Buffer.concat([spsPpsPrefix(), annxB(data)]) : annxB(data);
    const head = Buffer.alloc(5);
    head.writeUInt32BE(payload.length, 0);
    // flags: bit0=关键帧，bit1=gap（这一帧之前上游丢过帧，侧车据此让会话等下一个关键帧）
    head[4] = (key ? 1 : 0) | (rtc264PendingGap ? 2 : 0);
    rtc264PendingGap = false;
    conn264.write(Buffer.concat([head, payload]));
    rtc264Frames++;
  } catch { }
}

// ---- B 方案侧车进程管理（2026-11-05 稳定性改造）-----------------------------
// 旧版问题：Node 被 supervisor 重启时子进程不会跟着退，新进程再去 bind 同一个端口失败，
// 留下一个"旧版本、旧 TURN 凭据"的侧车在服侍新页面。现在先请残留进程自己退出，再拉起。
const RTC264_PORT = Number(CFG264.port) || 9800;
const RTC264_FEED_PORT = Number(CFG264.feedPort) || 9900;
const RTC264_AUDIO_PORT = RTC264_FEED_PORT + 2;   // 2026-11-08 P1：音频帧输入（带 µs 时间戳）
let conn264Audio = null;
let conn264AudioRetry = 0;   // 音频帧输入的重连次数（侧车刚起来时端口还没 listen）
// 2026-11-10：Node 侧刚丢过帧（feed 缓冲满），下一帧写出去时带 gap 标志让侧车等关键帧
let rtc264PendingGap = false;
const RTC264_EXE = join(HERE, 'rtc-h264', 'rtc-h264.exe');
// 2026-11-11：服务进程的 PATH 里没有 powershell.exe（spawn 直接 ENOENT），
// 导致"背光控制/点亮屏幕"静默失败。统一用绝对路径。
const PS_EXE = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const RTC264_TURN_PORT = CFG264.turn === false ? 0 : (Number(CFG264.turnPort) || 3478);
let rtc264Spawning = false;
// 2026-11-27【审计 F16】：Windows 上 spawn() 最终走 libuv 的**同步** CreateProcess，拉起 15.7MB 的
// rtc-h264.exe 时被 Defender 扫一遍，实测主线程卡 2024ms（S4 慢跑抓到：卡 2 秒 → 看门狗判"6 秒没帧"
// → 重启编码器 → 丢 46 帧 → ABR 降档）。这里记一个"侧车拉起窗口"，窗口内看门狗只观察不动手。
let sidecarSpawnUntil = 0;
let rtc264FeedDrops = 0;
let rtc264Frames = 0;
let rtc264IdleSince = 0;
let rtc264RestartAt = 0;
const rtc264Status = { at: 0, ok: false, sessions: 0, pending: 0, lastFrameMs: -1, framesIn: 0, turnOk: false, version: '' };

function rtc264Alive() {
  return rtc264Status.ok && rtc264Status.sessions > 0 && Date.now() - rtc264Status.at < 15000;
}

// 2026-11-11（B2）：统一的"还有没有人在看画面"判据。
// 原来这个判断散落在十几处、而且**只算了主路**（h264.clients + 主路侧车会话）。
// 结果是：只有第二台设备在看时主路会话数是 0，15 秒后"没人看就停编码器"把 ffmpeg 杀掉，
// 第二路画面直接冻住（实测 p1ses=0 / p2ses=1，20 秒后 ffmpeg 消失、framesIn 停在 1783）。
// 现在把第二路侧车的会话也算进来，并且所有"要不要保活"的地方都走这一个函数。
function h264AnyViewer() {
  try { if (h264.clients.size > 0) return true; } catch { }
  try { if (rtc264Alive()) return true; } catch { }
  try { if (S2.status.sessions > 0) return true; } catch { }
  return false;
}

// 2026-11-11（C 方案副作用修正）：**只看主路**有没有人在看。
// 用途是判断"现在拆两路会不会打断别人"：拆两路必须重建主编码器（输出个数 2→1），
// 正在看主路的人会断流 1~4 秒。所以第二路空了以后不能立刻拆，要等主路也没人看。
//
// 为什么要有 30 秒记忆窗口（实测）：rtc264Status 由 5 秒一次的 /health 轮询刷新，
// 只要有一次请求超时/失败就 ok=false，"主路有人看"会**瞬间变假**。
// 实测那一瞬间刚打印完"先不拆"，5 秒后就把两路拆了 —— 在真有第二路时会重建主编码器、
// 打断正在看的主路，等于修复失效。加了窗口后偶发抖动不会误拆；
// 观众真的走了最多晚 30 秒收摊，没有任何副作用。
let primarySeenAt = 0;
function h264PrimaryViewer() {
  let seen = false;
  try { if (h264.clients.size > 0) seen = true; } catch { }
  try { if (rtc264Alive()) seen = true; } catch { }
  if (seen) primarySeenAt = Date.now();
  return seen || (Date.now() - primarySeenAt < 30000);
}

function http264(reqPath, method, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: RTC264_PORT, path: reqPath, method: method || 'GET',
      headers: body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}
    }, (res) => {
      let d = '';
      res.on('data', (c) => { d += c; if (d.length > 65536) { try { req.destroy(); } catch { } } });
      res.on('end', () => { try { resolve(JSON.parse(d || '{}')); } catch { resolve({}); } });
    });
    req.on('error', reject);
    req.setTimeout(timeoutMs || 3000, () => { try { req.destroy(); } catch { } reject(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

async function shutdownStale264() {
  try {
    const j = await http264('/health', 'GET', null, 1200);
    if (!j || !j.ok) return;
    try { await http264('/shutdown', 'POST', '{}', 1200); } catch { }
    await new Promise((r) => setTimeout(r, 600));
  } catch { }
}

// ── 2026-11-25【C：UPnP 直连兜底】────────────────────────────────
// 目标：给"路由器支持 UPnP"的客户多开一条直连路（不换掉现有任何一条）。
//   · 侧车固定 ICE UDP 端口 → 路由器上映射同一个端口（1:1）→ 把公网 IPv4 一起当 host 候选广播
//   · 手机能直连 publicIP:port 就直连，连不上就照旧回落 Tailscale/DERP —— 失败不会更差
// 三条硬约束（都是踩过的坑）：
//   ① 绝不阻塞起流：SSDP/SOAP 全部带超时，整体 8 秒内必返回；
//   ② 绝不影响现状：拿不到映射就一个参数都不传，行为与以前逐字节一致；
//   ③ 绝不静默成功：建完必须回读校验（GetSpecificPortMappingEntry）才算 ok。
// 开关：product.config.json 的 rtc264.publicDirect === false 才关闭（**默认开**，失败自动静默）
// 为什么默认开：这是个"多出来的候选"，拿不到映射就一个参数都不传，所以对所有人零风险；
// 反过来若默认关，每遇到一个支持 UPnP 的客户都要人工开一次 —— 那就不叫交付。
const RTC264_PUBLIC_ON = CFG264.publicDirect !== false;
// 端口候选：41800 首选；443/5000 这类常用段能穿过部分运营商过滤
const RTC264_ICE_PORT = Number(CFG264.icePort) || 41800;
const RTC264_PORT_TRIES = (() => {
  const list = [RTC264_ICE_PORT, 41800, 34790, 50000, 443];
  const out = [];
  // 2026-11-25 修：原来写 `n > 1024`，把 443 直接过滤掉了 —— 而 443 恰恰是
  // 部分运营商唯一放行的常用段，"兜底端口"等于从来没生效。
  for (const p of list) {
    const n = Number(p) || 0;
    if ((n > 1024 || n === 443) && !out.includes(n)) out.push(n);
  }
  return out.slice(0, 4);
})();
const RTC264_PUBLIC = { at: 0, ok: false, ip: '', port: 0, err: '', busy: false, tries: 0 };

// 2026-11-26【多网卡 SSDP】：原来只从默认网卡发一次广播。机器上有 VMware/Hyper-V/Tailscale
// 这类虚拟网卡时，广播可能从错的那张出去 → 明明路由器支持 UPnP，却报"没搜到网关"（假阴性）。
// 现在每张非虚拟 IPv4 网卡各发一次，并记下是哪张网卡收到的响应（给诊断用）。
function upnpDiscover(timeoutMs) {
  return new Promise((resolve) => {
    const found = [];
    let list = [];
    try {
      const n = os.networkInterfaces();
      for (const k of Object.keys(n)) {
        for (const a of (n[k] || [])) {
          if (a.family === 'IPv4' && !a.internal) list.push({ iface: k, ip: a.address });
        }
      }
    } catch { }
    // 虚拟网卡优先级最低：有物理网卡就只发物理的，没有才退回全部
    const VIRT = /vmware|virtualbox|hyper-?v|vethernet|tailscale|wsl|loopback|bluetooth|docker/i;
    const phys = list.filter((x) => !VIRT.test(x.iface));
    const use = (phys.length ? phys : list).slice(0, 6);
    if (!use.length) return resolve(found);
    const msg = 'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 1\r\n'
      + 'ST: urn:schemas-upnp-org:device:InternetGatewayDevice:1\r\n\r\n';
    let pending = use.length;
    const doneOne = () => { pending -= 1; if (pending <= 0) resolve(found); };
    for (const entry of use) {
      let sock;
      try { sock = dgram.createSocket({ type: 'udp4', reuseAddr: true }); } catch { doneOne(); continue; }
      let closed = false;
      const close = () => { if (closed) return; closed = true; try { sock.close(); } catch { } doneOne(); };
      sock.on('error', close);
      sock.on('message', (m) => {
        const text = m.toString('utf8');
        const loc = (text.match(/LOCATION:\s*(\S+)/i) || [])[1];
        if (loc && !found.some((f) => f.location === loc)) found.push({ location: loc, via: entry.iface, viaIp: entry.ip });
      });
      try {
        sock.bind({ address: entry.ip, port: 0 }, () => {
          try { sock.setBroadcast(true); } catch { }
          // 2026-11-26【补两个缺口】：①只 bind 不够，多播还要显式指定出口网卡；
          // ②有些家用路由器只应答广播（255.255.255.255）不应答多播（239.255.255.250）。
          // 两个都发一次，代价是 1 个包，能消掉一大类"明明支持却搜不到"。
          try { sock.setMulticastInterface(entry.ip); } catch { }
          try { sock.setMulticastTTL(2); } catch { }
          try { sock.send(Buffer.from(msg), 1900, '239.255.255.250', () => { }); } catch { }
          setTimeout(() => {
            try { sock.send(Buffer.from(msg), 1900, '255.255.255.255', () => { }); } catch { }
          }, 250);
        });
      } catch { close(); }
      setTimeout(close, timeoutMs);
    }
    setTimeout(() => { if (pending > 0) resolve(found); }, timeoutMs + 800);
  });
}

function upnpHttp(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(e); }
    const isPost = !!body;
    const req = http.request({
      host: u.hostname, port: u.port || 80, path: u.pathname + (u.search || ''),
      method: isPost ? 'POST' : 'GET', timeout: timeoutMs,
      headers: isPost ? body.headers : undefined
    }, (res) => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { b += c; if (b.length > 512 * 1024) req.destroy(); });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    if (isPost) req.write(body.data);
    req.end();
  });
}

const upnpTag = (xml, name) => {
  const m = String(xml).match(new RegExp('<' + name + '[^>]*>([\\s\\S]*?)</' + name + '>', 'i'));
  return m ? m[1].trim() : '';
};

// 返回 { ok, ip, err, via }：成功=已建映射且回读校验通过
async function upnpMapPort(port, leaseSec) {
  const hits = await upnpDiscover(2500);
  if (!hits.length) return { ok: false, err: '没搜到网关（路由器没开 UPnP / 不支持 / 广播被拦）' };
  for (const hit of hits.slice(0, 4)) {
    const loc = String((hit && hit.location) || hit || '');
    if (!loc) continue;
    try {
      const d = await upnpHttp(loc, null, 3000);
      if (d.status >= 400) continue;
      const base = new URL(loc);
      let ctrl = '', stype = '';
      const re = /<service>([\s\S]*?)<\/service>/gi;
      let m;
      while ((m = re.exec(d.body)) !== null) {
        const t = upnpTag(m[1], 'serviceType');
        const c = upnpTag(m[1], 'controlURL');
        if (t && c && /WANIPConnection|WANPPPConnection/i.test(t)) { stype = t; ctrl = new URL(c, base).toString(); break; }
      }
      if (!ctrl) continue;
      // 内网地址：取与本机同网段的那个
      const gwHost = base.hostname;
      let localIp = '';
      const ifs = os.networkInterfaces();
      for (const k of Object.keys(ifs)) {
        for (const a of (ifs[k] || [])) {
          if (a.family !== 'IPv4' || a.internal) continue;
          const p4 = a.address.split('.').map(Number);
          const g4 = gwHost.split('.').map(Number);
          if (p4.length === 4 && g4.length === 4 && p4[0] === g4[0] && p4[1] === g4[1] && p4[2] === g4[2]) { localIp = a.address; break; }
        }
        if (localIp) break;
      }
      if (!localIp) continue;
      const soap = (action, inner) => {
        const payload = '<?xml version="1.0"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" '
          + 's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:' + action
          + ' xmlns:u="' + stype + '">' + inner + '</u:' + action + '></s:Body></s:Envelope>';
        return upnpHttp(ctrl, {
          headers: {
            'content-type': 'text/xml; charset="utf-8"',
            'content-length': Buffer.byteLength(payload),
            'soapaction': '"' + stype + '#' + action + '"'
          },
          data: payload
        }, 4000);
      };
      const ext = await soap('GetExternalIPAddress', '');
      const ip = upnpTag(ext.body, 'NewExternalIPAddress');
      // 2026-11-25 修：原来只认 10./192.168./0.0.0.0，漏了 172.16/12 和运营商 CGNAT 的 100.64/10。
      // 漏判的后果是把 CGNAT 地址当公网地址去建映射，然后广播一个外面根本连不到的候选。
      if (!ip || /^(0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\.)/.test(ip)) {
        return { ok: false, err: '网关没有公网 IP（' + (ip || '空') + '，多半是 CGNAT）' };
      }
      await soap('AddPortMapping', '<NewRemoteHost></NewRemoteHost><NewExternalPort>' + port + '</NewExternalPort>'
        + '<NewProtocol>UDP</NewProtocol><NewInternalPort>' + port + '</NewInternalPort>'
        + '<NewInternalClient>' + localIp + '</NewInternalClient><NewEnabled>1</NewEnabled>'
        + '<NewPortMappingDescription>LightScreen</NewPortMappingDescription>'
        + '<NewLeaseDuration>' + (leaseSec || 600) + '</NewLeaseDuration>');
      // 回读校验：请求成功 ≠ 真的能用
      const v = await soap('GetSpecificPortMappingEntry', '<NewRemoteHost></NewRemoteHost><NewExternalPort>' + port
        + '</NewExternalPort><NewProtocol>UDP</NewProtocol>');
      if (v.status >= 400 || !upnpTag(v.body, 'NewInternalClient')) {
        return { ok: false, err: '映射回读为空（路由器没真正生效）' };
      }
      return { ok: true, ip, err: '', via: String((hit && hit.via) || '') };
    } catch (e) {
      continue;
    }
  }
  return { ok: false, err: '找到网关但映射失败（不支持/被锁/端口被占）' };
}

// 状态机：成功 → 每 4 分钟续租（租期 600 秒，续租失败自动降级）；
//         失败 → 10 分钟后再试，绝不每分钟刷日志、绝不影响画面。
function rtc264PublicTick(force) {
  if (!RTC264_PUBLIC_ON || RTC264_PUBLIC.busy) return;
  const now = Date.now();
  if (force && RTC264_PUBLIC.at && now - RTC264_PUBLIC.at < 45000) return;   // 手动催也别太密
  if (!force) {
    if (RTC264_PUBLIC.ok && now - RTC264_PUBLIC.at < 240000) return;                      // 还新鲜
    if (!RTC264_PUBLIC.ok && RTC264_PUBLIC.at && now - RTC264_PUBLIC.at < 600000) return;  // 失败退避
  }
  RTC264_PUBLIC.busy = true;
  const ports = RTC264_PUBLIC.port ? [RTC264_PUBLIC.port] : RTC264_PORT_TRIES;
  (async () => {
    let lastErr = '';
    for (const port of ports) {
      RTC264_PUBLIC.tries++;
      const r = await upnpMapPort(port, 600);
      if (r.ok) return { ok: true, ip: r.ip, port };
      lastErr = r.err || '';
      // CGNAT / 没公网 IP：换端口也没用，直接收手
      if (/CGNAT|公网 IP|没公网/.test(lastErr)) break;
    }
    return { ok: false, ip: '', port: 0, err: lastErr };
  })().then((r) => {
    const wasOk = RTC264_PUBLIC.ok;
    const wasErr = RTC264_PUBLIC.err;
    RTC264_PUBLIC.at = Date.now();
    RTC264_PUBLIC.ok = !!r.ok;
    RTC264_PUBLIC.ip = r.ok ? r.ip : '';
    RTC264_PUBLIC.port = r.ok ? r.port : 0;   // 失败就清空端口：下一轮重试全部候选，别死守一个失败的口
    RTC264_PUBLIC.err = r.ok ? '' : (r.err || '未知');
    if (r.ok && (!wasOk || RTC264_PUBLIC.port !== r.port)) {
      console.log('rtc264: [upnp] 直连候选就绪 ' + r.ip + ':' + r.port + '/udp（每 4 分钟续租）');
      // 【立刻生效】：侧车只在启动时读参数。若它正在跑且**没有观众**，就让它重启一次；
      // 有观众时绝不打断（宁可等下次起流），这条是铁律。
      // 2026-11-25 修（重要）：原来用 `rtc264Status.sessions` 判断"有没有人在看"——
      // 而本文件 4672 行自己写着"不能用它，这是 5 秒轮询的"。轮询延迟期间观众正在看，
      // sessions 仍是 0 → 会把人家的会话踢掉。必须用实时的客户端集合。
      try {
        if (side264) {
          const liveViewers = (h264.clients ? h264.clients.size : 0);
          if (liveViewers === 0 && !rtc264Alive()) {
            console.log('rtc264: [upnp] 侧车空闲 → 重启一次以带上公网候选');
            try { side264.kill(); } catch { }
          } else {
            console.log('rtc264: [upnp] 有 ' + liveViewers + ' 个实时观众 → 不打断，下次起流生效');
          }
        }
      } catch { }
    } else if (r.ok) {
      // 续租成功：只在从"坏"恢复时喊一声，平时静默
      if (!wasOk) console.log('rtc264: [upnp] 续租成功 ' + r.ip + ':' + r.port + '/udp');
    } else if (wasOk || wasErr !== RTC264_PUBLIC.err) {
      console.log('rtc264: [upnp] 直连候选不可用（已静默回落中继）：' + RTC264_PUBLIC.err);
    }
  }).catch((e) => {
    RTC264_PUBLIC.at = Date.now();
    RTC264_PUBLIC.ok = false;
    RTC264_PUBLIC.err = String((e && e.message) || e);
    console.log('rtc264: [upnp] 探测异常（已忽略）：' + RTC264_PUBLIC.err);
  }).finally(() => { RTC264_PUBLIC.busy = false; });
}
// 启动 5 秒后探一次（避开启动时的探针争抢）；之后每分钟看一次要不要续租/重试
if (RTC264_PUBLIC_ON) {
  setTimeout(() => { try { rtc264PublicTick(true); } catch { } }, 5000);
  try { setInterval(() => { try { rtc264PublicTick(false); } catch { } }, 60000).unref?.(); } catch { }
}

// ── 2026-11-25【画质上限自愈·保守版】────────────────────────────
// 现场：客户 RTX 3070 Ti 的 caps 变成 {maxFps:12, maxKbps:6000, maxWidth:2560}，
// 而且是**启动时就是 12fps**（事件环第一条 21:05:38 就是 12），说明不是运行中降的，
// 是某个持久化来源把"能力上限"写成了运行值 —— 然后自己把自己锁死。
// 这条自愈只做一件事：把**配置里**低到不合理的 fps/kbps 抬回下限，其余一律不动。
// 五道闸门（少一道就不许执行）：
//   ① 开关：screen.h264.selfHeal === false 时完全不做；
//   ② 无观众：h264.clients.size===0 且侧车没有活会话（绝不在有人看时动）；
//   ③ 值异常：fps < 15 或 kbps < 6000 才算"被污染"；
//   ④ 频率：6 小时内最多一次（marker 文件，防循环）；
//   ⑤ 只写配置、不重启、不碰运行时 —— 下一次自然起流才生效。
function qualityCapSelfHeal(why) {
  try {
    if (cfgH264 && cfgH264.selfHeal === false) return;
    const now = Date.now();
    const markerPath = join(HERE, 'h264-selfheal.json');
    try {
      const m = JSON.parse(String(readFileSync(markerPath, 'utf8')).replace(/^\uFEFF/, ''));
      if (m && Number(m.at) && now - Number(m.at) < 6 * 3600 * 1000) return;
    } catch { }
    // ② 有观众就绝不执行
    let viewers = 0;
    try { viewers += (h264.clients ? h264.clients.size : 0); } catch { }
    try { viewers += (rtc264Status && rtc264Status.sessions) || 0; } catch { }
    if (viewers > 0) { console.log('h264: [heal] 有 ' + viewers + ' 个观众 → 本次跳过画质上限自愈'); return; }
    const p = join(HERE, 'product.config.json');
    const j = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
    const h = (j && j.screen && j.screen.h264) || {};
    const ex = (h.experiment && typeof h.experiment === 'object') ? h.experiment : null;
    const cfgFps = Number(h.fps) || 0;
    const cfgKbps = Number(h.kbps) || 0;
    const exFps = ex ? (Number(ex.fps) || 0) : 0;
    const exKbps = ex ? (Number(ex.kbps) || 0) : 0;
    // ③ 值没异常就不动（避免"为了修而改"）
    const bad = (v) => (v > 0 && (v < 15));
    // 2026-11-27【阈值与 UI 对齐】：原来是 `v < 6000` → 抬到 10000，而页面码率下拉**最低就是 8000**
    // （page.mjs 的 hqKbps 选项）。也就是说：一个把码率调成 8M 以下（或老版本遗留 4000）的客户，
    // 会被"自愈"悄悄抬到 10M —— 流量涨 1.25~5 倍，还只有 6 小时节流、没有任何告知。
    // 现在：只修**明显坏掉**的值（< 2000，低于任何 UI/档位能产生的值），且抬到 8000（UI 下限）；
    // 8M 这种"低但有意义"的选择一律不动。每次动手都进编码器事件环，售后能看到。
    const badK = (v) => (v > 0 && (v < 2000));
    if (!bad(cfgFps) && !badK(cfgKbps) && !bad(exFps) && !badK(exKbps)) return;
    // 先备份，再改（改坏了能一眼回滚）
    const bak = join(HERE, 'product.config.heal-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json');
    try { writeFileSync(bak, JSON.stringify(j, null, 4), 'utf8'); } catch { }
    const FLOOR_FPS = 30, FLOOR_KBPS = 8000;
    if (bad(cfgFps)) { console.log('h264: [heal] 配置 fps ' + cfgFps + ' → ' + FLOOR_FPS); h.fps = FLOOR_FPS; }
    if (badK(cfgKbps)) { console.log('h264: [heal] 配置 kbps ' + cfgKbps + ' → ' + FLOOR_KBPS); h.kbps = FLOOR_KBPS; }
    if (ex) {
      if (bad(exFps)) { console.log('h264: [heal] experiment.fps ' + exFps + ' → ' + FLOOR_FPS); ex.fps = FLOOR_FPS; }
      if (badK(exKbps)) { console.log('h264: [heal] experiment.kbps ' + exKbps + ' → ' + FLOOR_KBPS); ex.kbps = FLOOR_KBPS; }
    }
    // 2026-11-27：写进编码器事件环 —— 这是"我们改过客户配置"的自证，售后必须能查到。
    try {
      h264LogEvent('画质自愈：配置 fps ' + cfgFps + '→' + (bad(cfgFps) ? FLOOR_FPS : cfgFps)
        + ' kbps ' + cfgKbps + '→' + (badK(cfgKbps) ? FLOOR_KBPS : cfgKbps) + '（备份见 ' + String(bak).split(/[\\/]/).pop() + '）');
    } catch { }
    j.screen = j.screen || {}; j.screen.h264 = h;
    try { writeFileSync(p, JSON.stringify(j, null, 4), 'utf8'); } catch (e) {
      console.log('h264: [heal] 写配置失败（已放弃，不影响画面）：' + ((e && e.message) || e));
      return;
    }
    try { writeFileSync(markerPath, JSON.stringify({ at: now, why: String(why || ''), bak: bak }), 'utf8'); } catch { }
    console.log('h264: [heal] 已把画质上限抬回下限（下次起流生效，不重启、不打断任何人）' + (why ? ('　原因：' + why) : ''));
  } catch (e) {
    try { console.log('h264: [heal] 跳过（异常已忽略）：' + ((e && e.message) || e)); } catch { }
  }
}
// 启动 90 秒后跑一次（避开启动争抢），之后每 30 分钟看一眼（内部还有 6 小时闸门）
try { setTimeout(() => { try { qualityCapSelfHeal('启动自检'); } catch { } }, 90000); } catch { }
// 2026-11-25【HEVC 自动启用也按两次定时补跑（容量探测是异步的，起流时可能还没探完）
try { setTimeout(() => { try { maybePromoteHevc('启动 45 秒'); } catch { } }, 45000); } catch { }
try { setTimeout(() => { try { maybePromoteHevc('启动 150 秒'); } catch { } }, 150000); } catch { }
// 2026-11-25【HEVC 试运行验收】；2026-11-27【重做：判据从"一次性差值"改成"累计有效测量"】
// 旧判据的三个误杀（审计 F1）：
//   ① 用 `frames - f0` 一次性算 —— 而 `h264.frames` 在**每次起流**被 h264ResetCounters() 清零，
//      45 秒窗内任何编码器重建（切档 / loopbreaker / 中继档调整 / 单窗口切换）都让 got 变负 → 判"跑不稳"；
//   ② 观众走了/手机息屏 → 帧不再增长 → 同样判负（其实是"没测成"）；
//   ③ 判负后 `autoHevcOffUntil = +12h`，且**没有任何手动恢复入口**（违反 AGENTS §0-5 第④问）。
// 现在：
//   · 只累计"有观众 + 帧计数正常前进"的时间；计数倒退 = 编码器重建 → **窗口重开**，不判负；
//   · 总共 10 分钟还凑不满 45 秒有效测量 → **放弃测量、保持 HEVC**（fail-open，不惩罚）；
//   · 真测满 45 秒有效时间且出帧 <60 → 判"跑不稳"，冷却缩到 **2 小时**；
//   · 页面点「重试 HEVC」（WS URL &codec=hevc）会清掉这个冷却并重新测量 —— 这就是手动入口。
try {
  setInterval(() => {
    try {
      const t = h264.autoHevc;
      if (!t || t.tested || !t.running) return;
      const now = Date.now();
      const frames = Number(h264.frames) || 0;
      const lastFrames = Number(t.lastFrames) || 0;
      const lastAt = Number(t.lastAt) || 0;
      if (frames < lastFrames) {
        // 编码器重建：计数归零 → 本窗口作废、重开（绝不据此判负）
        t.accMs = 0; t.accFrames = 0;
        t.restarts = (Number(t.restarts) | 0) + 1;
        try { console.log('h264: [codec] HEVC 试运行：编码器重建（计数归零）→ 测量窗口重开（第 ' + t.restarts + ' 次）'); } catch { }
      } else if (lastAt && h264AnyViewer()) {
        const dt = Math.min(15000, Math.max(0, now - lastAt));
        t.accMs = (Number(t.accMs) || 0) + dt;
        t.accFrames = (Number(t.accFrames) || 0) + Math.max(0, frames - lastFrames);
      }
      t.lastFrames = frames; t.lastAt = now;
      if ((Number(t.accMs) || 0) >= 45000) {
        const got = Number(t.accFrames) || 0;
        const secs = Math.round((Number(t.accMs) || 0) / 1000);
        t.tested = true; t.running = false;
        if (got >= 60) {
          h264.hevcEverWorked = true;
          console.log('h264: [codec] HEVC 试运行通过（有效 ' + secs + ' 秒出帧 ' + got + '）→ 正式启用');
          try { h264LogEvent('HEVC 试运行通过（有效 ' + secs + ' 秒出帧 ' + got + '）'); } catch { }
        } else {
          H264_CODEC_CFG = 'h264';
          H264_WANT_CODEC = 'h264';
          h264.autoHevcOffUntil = Date.now() + 2 * 3600 * 1000;   // 2 小时（原 12 小时；可手动手动重试清除）
          console.log('h264: [codec] HEVC 试运行没跑稳（有效 ' + secs + ' 秒只出帧 ' + got + '）→ 回 H.264，2 小时内不再自动启用（点「重试 HEVC」可立即再试）');
          try { h264LogEvent('HEVC 试运行未通过（有效 ' + secs + ' 秒出帧 ' + got + '）→ 回 H.264，冷却 2 小时'); } catch { }
        }
        return;
      }
      // 总数超时仍没凑够有效测量 → 放弃测量，**保持 HEVC**（不把"没测成"当"跑不稳"）
      if (now - (Number(t.promotedAt) || now) > 10 * 60 * 1000) {
        t.tested = true; t.running = false;
        console.log('h264: [codec] HEVC 试运行：10 分钟内没凑够 45 秒有效测量（观众不足/反复重建）→ 保持 HEVC，不做判定');
        try { h264LogEvent('HEVC 试运行未测成（观众不足/反复重建）→ 保持 HEVC，不惩罚'); } catch { }
      }
    } catch { }
  }, 10000).unref?.();
} catch { }
try { setInterval(() => { try { qualityCapSelfHeal('定时自检'); } catch { } }, 30 * 60 * 1000).unref?.(); } catch { }

function start264() {
  if (!CFG264.enabled || side264 || rtc264Spawning) return;
  if (!fileExists(RTC264_EXE)) { console.log('rtc264: 侧车 exe 不存在，已停用'); return; }
  // 【自愈】有人要看的时候才值得再试一次 UPnP。失败退避是 10 分钟，对"刚换了网络/刚开了 UPnP"
  // 的客户太慢；这里只在"还没成功"时催一次，且 tick 内部有 45 秒闸门，不会把探测刷爆。
  try { if (!RTC264_PUBLIC.ok) rtc264PublicTick(true); } catch { }
  rtc264Spawning = true;
  shutdownStale264().finally(() => {
    rtc264Spawning = false;
    if (side264) return;
    const args = ['-port', String(RTC264_PORT), '-tcp', '127.0.0.1:' + RTC264_FEED_PORT];
    if (CFG264.audioSync) args.push('-audio', '127.0.0.1:' + RTC264_AUDIO_PORT, '-opus-dll', join(HERE, 'rtc-h264', 'opus.dll'));
    // 2026-11-08 P1b：发送端音频延迟（毫秒）。画面本来就比声音慢时，把声音整轨推后去对齐，
    // 不依赖浏览器支持音频 jitterBufferTarget（老内核/老手机只能这样）。默认 0 = 不动。
    const aDelay = Number(CFG264.audioDelayMs) || 0;
    if (aDelay > 0) args.push('-audio-delay', String(aDelay));
    // 2026-11-08 P1c：自动对齐（默认开）。它按"视频到达 − 音频内容"的实测差值把音频压后，
    // 让同一个真实时刻的两轨同时发出去——Pion 的时间戳锚在发包时刻，浏览器自己修不了"画面晚"。
    if (CFG264.audioAutoAlign === true) args.push('-audio-align=true');
    if (RTC264_TURN_PORT > 0) args.push('-turn-port', String(RTC264_TURN_PORT));
    // 【C】只有映射真的建成功才传这两个参数；拿不到就与以前完全一致
    if (RTC264_PUBLIC.ok && RTC264_PUBLIC.ip) {
      args.push('-ice-port', String(RTC264_PUBLIC.port), '-public-ip', RTC264_PUBLIC.ip);
      console.log('rtc264: 侧车带公网候选启动 ' + RTC264_PUBLIC.ip + ':' + RTC264_PUBLIC.port + '/udp');
    }
    const logPath = join(HERE, 'rtc-h264', 'sidecar.log');
    try { if (statSync(logPath).size > 1024 * 1024) renameSync(logPath, logPath + '.1'); } catch { }
    let outFd = -1;
    try { outFd = openSync(logPath, 'a'); } catch { outFd = -1; }
    try {
      paPhase('sidecar:spawn');
      // F16：拉起窗口 = 现在起 3 秒（spawn 本身同步阻塞，之后 1~2 秒还要等它 listen）
      sidecarSpawnUntil = Date.now() + 3000;
      side264 = spawn(RTC264_EXE, args, { stdio: ['ignore', outFd >= 0 ? outFd : 'ignore', outFd >= 0 ? outFd : 'ignore'], windowsHide: true });
      sidecarSpawnUntil = Date.now() + 3000;
      console.log('rtc264: 侧车已拉起 pid=' + side264.pid + ' port=' + RTC264_PORT + ' turn=' + RTC264_TURN_PORT);
    } catch (e) {
      console.log('rtc264: 拉起失败 ' + e.message);
      try { if (outFd >= 0) closeSync(outFd); } catch { }
      return;
    }
    const child = side264;
    child.on('exit', (code) => {
      console.log('rtc264: 侧车退出 code=' + code + '，2 秒后重启');
      try { if (outFd >= 0) closeSync(outFd); } catch { }
      if (side264 === child) side264 = null;
      if (conn264) { try { conn264.destroy(); } catch { } conn264 = null; }
      rtc264Status.ok = false;
      if (CFG264.enabled) setTimeout(start264, 2000);
    });
    connect264Feed();
    if (CFG264.audioSync) connect264Audio();
  });
}

function connect264Audio() {
  if (!side264 || conn264Audio) return;
  const c = net.connect(RTC264_AUDIO_PORT, '127.0.0.1');
  conn264Audio = c;
  try { c.setNoDelay(true); } catch { }
  c.on('connect', () => { conn264AudioRetry = 0; console.log('rtc264: 音频帧输入已连接'); });
  c.on('error', () => { });
  c.on('close', () => {
    if (conn264Audio === c) conn264Audio = null;
    // 2026-11-08：侧车刚拉起来时端口还没 listen，第一次连必然被拒。
    // 原来这里没有重连，音频就永远连不上（P1 实测：画面正常、没声音）。
    if (CFG264.audioSync && side264 && conn264AudioRetry < 600) {
      conn264AudioRetry++;
      setTimeout(connect264Audio, Math.min(400 * conn264AudioRetry, 5000));
    }
  });
}
function send264Audio(pcm) {
  if (!CFG264.audioSync || !pcm || !pcm.length) return;
  const hdr = Buffer.allocUnsafe(16);
  hdr.write('PAAU', 0, 'ascii');
  hdr.writeBigUInt64LE(BigInt(Math.round(Number(process.hrtime.bigint() / 1000n))), 4);
  hdr.writeUInt32LE(pcm.length, 12);
  if (conn264Audio && !conn264Audio.destroyed) {
    try { conn264Audio.write(hdr); conn264Audio.write(pcm); } catch (e) { }
  }
  // C 方案（2026-11-11）：第二路也要声音，否则被分到第二路的设备只有画面没声音。
  // 同一条 PCM 同时喂两个侧车，由各自的 Pion 独立编码，互不影响。
  if (S2.audio && !S2.audio.destroyed && S2.audio.writable) {
    try { S2.audio.write(hdr); S2.audio.write(pcm); } catch (e) { }
  }
}

function connect264Feed() {
  if (!side264 || conn264) return;
  const c = net.connect(RTC264_FEED_PORT, '127.0.0.1');
  conn264 = c;
  try { c.setNoDelay(true); } catch { }
  c.on('connect', () => { conn264Retry = 0; rtc264PendingGap = false; console.log('rtc264: 帧输入已连接'); });
  c.on('error', () => { });
  c.on('close', () => {
    if (conn264 === c) conn264 = null;
    if (side264 && conn264Retry < 600) {
      conn264Retry++;
      setTimeout(connect264Feed, Math.min(400 * conn264Retry, 5000));
    }
  });
}

// 侧车 /health 轮询：按会话数启停编码器，并在"有会话但长时间没帧"时重启编码器。
function poll264() {
  if (!CFG264.enabled) return;
  http264('/health', 'GET', null, 2500).then((j) => {
    if (!j || !j.ok) { rtc264Status.ok = false; return; }
    rtc264Status.ok = true;
    rtc264Status.at = Date.now();
    rtc264Status.sessions = Number(j.sessions) || 0;
    rtc264Status.pending = Number(j.pending) || 0;
    // 2026-11-22【完整性·真机发现】：RTC 空了、主路还停在"临时 H.264"时，把它恢复成配置默认（HEVC）。
    // 以前只在 h264Stop（编码器真的停）里恢复；但只要还有 WS 观众在看，编码器永远不会停 ——
    // 于是"一台只收 h264 的手机来过一次"会让之后所有观众一直吃 h264（HEVC 设备被无声降级）。
    try {
      const s2Sess = (typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0;
      // 只在**一个 WS 观众都没有**时恢复：此时没有任何画面会被重建打搅，也不会和不支持 HEVC
      // 的观众来回抖（那种设备连着看时本就该给 h264）。恢复后下一个连进来的设备按自己的请求定 codec。
      const wsN = (h264.clients && h264.clients.size) || 0;
      if (rtc264Status.sessions === 0 && wsN === 0 && rtc264IdleSince
        && (Date.now() - rtc264IdleSince) > 12000 && H264_CODEC === 'h264'
        && H264_CODEC_CFG === 'hevc' && HEVC_AVAIL && s2Sess === 0) {
        h264.__h264Temporary = 0;
        H264_WANT_CODEC = H264_CODEC_CFG;
        console.log('rtc264: RTC 空闲 >12 秒且无人观看，主路从 H.264 恢复配置默认 ' + H264_CODEC_CFG);
        if (h264.proc) { try { h264Ensure(H264_CODEC_CFG, true); } catch { } }
        rtc264IdleSince = Date.now();   // 防每 5 秒重复触发
      }
    } catch { }    rtc264Status.lastFrameMs = typeof j.lastFrameMs === 'number' ? j.lastFrameMs : -1;
    rtc264Status.framesIn = Number(j.framesIn) || 0;
    rtc264Status.turnOk = !!j.turnOk;
    rtc264Status.version = String(j.version || '');
    onHealth264();
  }).catch(() => { rtc264Status.ok = false; });
}

function onHealth264() {
  const now = Date.now();
  // 2026-11-18（收敛闭环·步2 的最后一环）：**这段必须放在 `sessions > 0` 外面**。
  // 原来整块被 `if (rtc264Status.sessions > 0)` 包着 —— 而平板主路走 /ws-h264、侧车 sessions=0，
  // 于是 devProfNoteOk 从来没被调用过：稳定/升档/上限向上修正三条全都不生效（本次实测确认）。
  // 判据：侧车在出帧 或 编码器本身在出帧（h264.lastFrameAt 由所有路径共用），都算"这台设备稳定"。
  // 判据：侧车在出帧 或 编码器本身在出帧（h264.lastFrameAt 由所有路径共用），都算"这台设备稳定"。
  const _frameFlowing = (rtc264Status.lastFrameMs >= 0 && rtc264Status.lastFrameMs < 1000)
    || (Number(h264.lastFrameAt) > 0 && now - Number(h264.lastFrameAt) < 1000);
  try {
    if (_frameFlowing) {
      const _cid = (h264.watchCid && (now - Number(h264.watchAt || 0) < 120000))
        ? h264.watchCid
        : LAST_WATCH.client;
      devProfNoteOk(_cid);
    }
  } catch { }
  if (rtc264Status.sessions > 0) {
    rtc264IdleSince = 0;
    // 有人看但没帧（或帧很旧）：大概率是屏幕还黑着 → 点一下屏幕
    if (rtc264Status.lastFrameMs < 0 || rtc264Status.lastFrameMs > 2000) {
      try { wakeDisplay('有观众但没画面'); } catch { }
    }
    h264Ensure();                     // 有会话就必须有编码器（上一只在退就排队）
    // 帧输入断了先补帧输入：重启 ffmpeg 也喂不进侧车，只会白折腾
    if ((!conn264 || conn264.destroyed) && side264) connect264Feed();
    // 音频帧输入同理（P1 打开音频时；侧车重启后这一条必须补）
    if (CFG264.audioSync && (!conn264Audio || conn264Audio.destroyed) && side264) connect264Audio();
    const feedOk = !!conn264 && !conn264.destroyed && conn264.writable;
    const ranFor = h264.startedAt ? now - h264.startedAt : 0;
    if (_frameFlowing) {
      // 2026-11-18（收敛闭环·步2）：优先用"正在看 WS 的那台设备"（平板主路），RTC 的 LAST_WATCH 作为备选。
      const _cid = (h264.watchCid && (now - Number(h264.watchAt || 0) < 120000))
        ? h264.watchCid
        : LAST_WATCH.client;
      try { devProfNoteOk(_cid); } catch { }
    }
    if (feedOk && h264.proc && ranFor > 15000 && rtc264Status.lastFrameMs > 8000 && now - rtc264RestartAt > 30000) {
      rtc264RestartAt = now;
      // 2026-11-16（P0-3）：这一路观众**解码端没画面**。记一次失败；连续两次就把这台设备的
      // 记忆档位降一档（页面 8 秒内会拉到新上限并自动跟下来），不再无限"重启编码器 → 黑屏重连"。
      try { devProfNoteFail(LAST_WATCH.client, rtc264Status.lastFrameMs); } catch { }
      console.log('rtc264: ' + rtc264Status.sessions + ' 路会话但 ' + rtc264Status.lastFrameMs + 'ms 没帧（编码器已跑 ' + Math.round(ranFor / 1000) + 's），重启编码器');
      h264Stop();
      setTimeout(() => { if (h264AnyViewer()) h264Ensure(); }, 1200);
      setTimeout(() => { if (h264AnyViewer()) h264Ensure(); }, 4000);
    }
    return;
  }
  if (!rtc264IdleSince) rtc264IdleSince = now;
  // 2026-11-12 HEVC P1（首次手机灰度踩到）：页面刚发 offer、侧车 session 还没 answer（pending>0）时
  // rtc264Status.sessions 仍是 0。如果此时"空闲计时"已经超过 45 秒，下面的空闲判断会把**刚开始的
  // 编码器停掉** → 手机端一帧都收不到 → 2.8 秒后回落 H.264。这里把 pending 也当成"马上有人看"。
  if (rtc264Status.pending > 0) {
    rtc264IdleSince = 0;
    h264Ensure();
    return;
  }
  // 2026-11-11（B2）：主路没人、但**第二路有成活的观众** → 编码器必须继续跑、而且要保证它在跑。
  // 两路现在是同一只 ffmpeg：停主路 = 第二路一起冻。实测 p1ses=0 / p2ses=1 时会走到下面那条
  // "停编码器"，第二路 framesIn 立刻卡住不动（画面冻结在最后一帧）。
  if (S2.status.sessions > 0) { h264Ensure(); return; }
  // 空闲 45 秒才停编码器（原来 15 秒）：再打开页面/刷新时首帧更快，不用等 ffmpeg 重新拉起 
  if (now - rtc264IdleSince > 45000 && !h264AnyViewer() && h264.proc) {
    console.log('rtc264: 没有 WebRTC 会话也没有 WS 观众，停编码器');
    h264Stop();
    rtc264IdleSince = now;      // 重置：避免每 5 秒重复 kill（也让排队启动的条件失效）
  }
}
if (CFG264.enabled) setInterval(poll264, 5000);

// ============================================================================
// C 方案（2026-11-11）：第二路编码 —— 让第二台设备跑自己的画质档位
// ----------------------------------------------------------------------------
// 设计原则：**一行都不改主路**。第二路是一整套独立的东西：
//   · 独立 ffmpeg 进程（自己的 宽/帧率/码率）
//   · 独立侧车进程（HTTP 9810 / 帧 9910 / 音频 9912，-**不**开 TURN）
//   · 独立解析状态 S2（不复用 h264.*，避免互相踩）
// 只有"确实有第二台设备、且它的档位和主路不同、且这台机器吃得下"时才启动；
// 任何一步失败都回落到「共享主路」，绝不让用户黑屏。
// ============================================================================
// 2026-11-11 傍晚：两路（每台设备各自画质）实测会导致编码器反复重启 → 花屏复发。
// 先加一个总开关，默认关闭：关闭时所有设备共享主路（幂等，不互相打断），行为回到稳定版。
// 需要时在 product.config.json 里设 screen.h264.rtc264.perSessionQuality=true 再启用。
const PER_SESSION_Q = CFG264.perSessionQuality === true;

const S2_PORT = RTC264_PORT + 10;
const S2_FEED_PORT = RTC264_FEED_PORT + 10;
const S2_AUDIO_PORT = RTC264_AUDIO_PORT + 10;
// 2026-11-11 修正：第二路上限不再硬压到 1920/90 —— 那会让"第二台设备"选不了 2560/120，
// 用户看到的就是"画质选项被搞坏了"。现在上限跟主路同尺寸、帧率留一档余量；
// 真正的保护换成下面的"两路合计像素预算"。
const S2_MAX_W = 2560;
const S2_MAX_FPS = 120;
const S2_MAX_KBPS = 50000;
// 两路合计的像素预算（主路 2560x1600@120 ≈ 4.9 亿；再给第二路留约 2 亿）
const S2_PIXEL_BUDGET = 800000000;
const S2 = {
  side: null, spawning: false,
  feed: null, feedRetry: 0,
  audio: null, audioRetry: 0,
  proc: null, pending: Buffer.alloc(0), initInfo: null, startedAt: 0, killPending: false,
  profile: null,                 // { w, h, fps, kbps }
  // 2026-11-12：第二路是"codec 回落专用"时置 true —— 主路 HEVC 不动，H.264-only 设备走这路。
  codecFallback: false,
  status: { ok: false, sessions: 0, framesIn: 0, at: 0 },
  idleSince: 0, lastError: '', frames: 0
};

// ---- B2（2026-11-11）：一次采集、两路编码 -------------------------------------
// 为什么要改：原来第二路是**另一只 ffmpeg 自己 ddagrab 同一块屏**。两个桌面复制客户端互相拖死，
// 主路跟着没帧 → "没帧就重启编码器"的看门狗每 30 秒重启一次 → 花屏复发（实测 dropped=1321）。
// 现在：主 ffmpeg 只做一次 ddagrab，fan-out 成两个输出，各自 scale + NVENC；
// 第二路经 **Windows 命名管道** 回到 Node，喂给原来的 S2 解析器/侧车（解析、喂帧、profile 全复用）。
//
// 实测结论（PoC 已验证，别再重复试错）：
//   · 这只 ffmpeg 是裁剪版（8.1.3，--disable-everything）：**没有 split 滤镜、没有 tcp 协议、没有 tee 复用器**。
//     但 ffmpeg 原生支持"一路输入 fan-out 到多个输出"（每路用自己的 -filter:v），所以不需要 split。
//   · 命名管道能当输出用（file 协议认 \\.\pipe\xxx），但**必须加 -y**，否则报 "File ... already exists. Exiting."。
//   · 两路模式**保不住零拷贝**：保留 d3d11 帧的同时再给第二个消费者做格式转换会直接报
//     "Impossible to convert between the formats supported by the filter"。所以两路态一律 hwdownload；
//     单路态原样不动（仍是零拷贝）。
const S2_FMP4_PIPE = '\\\\.\\pipe\\dsh-screen-h264s2-' + RTC264_PORT;
let s2PipeSrv = null;
let s2PipeSock = null;
let h264DualOn = false;        // 当前这只 ffmpeg 是否带着第二路输出
let dualFailUntil = 0;         // 两路模式熔断到期时间
let dualSwitchTimer = null;

// 现在该不该跑两路？
function h264WantDual() {
  // 2026-11-17（阶段 2）：原生编码器只出一条零拷贝流，不能和两路并存 → 原生模式下一律不开两路。
  if (h264NativeWanted()) return false;
  // 2026-11-20：mf-dual 也只出一条流（WS 模式单路）→ 双路（第二路）**先不支持**，mf 模式强制单路。
  if (h264MfWanted()) return false;
  // 2026-11-12：codec 回落例外 —— 主路 HEVC、有 H.264-only 设备要第二路时，
  // 即使 perSessionQuality 没开也要跑"一次采集两路编码"（主 HEVC + 第二路 H.264）。
  if (!PER_SESSION_Q && !S2.codecFallback) return false;
  if (!H264_ENABLED) return false;
  if (!S2.profile) return false;                    // 没有第二台设备要独立档位/独立 codec
  if (h264TemporarilyUnavailable()) return false;
  if (H264_WIN > 0) return false;                   // 单窗口采集不支持两路，退回共享主路
  if (Date.now() < dualFailUntil) return false;     // 刚失败过，熔断中
  return true;
}

// 2026-11-13：第二路"现在真的能不能跑"。和 h264WantDual() 的区别：这里**不要求 S2.profile**
// （调用方刚准备设它），只看硬条件。返回空串=能跑，否则是"不能跑的原因"。
function s2WhyNot() {
  if (!H264_ENABLED) return 'H.264 通道未启用';
  if (H264_WIN > 0) return '单窗口采集不支持两路';
  if (h264TemporarilyUnavailable()) return '编码器暂时不可用';
  if (Date.now() < dualFailUntil) return '两路刚失败过，熔断中 ' + Math.ceil((dualFailUntil - Date.now()) / 1000) + 's';
  return '';
}
function s2CanRun() { return !s2WhyNot(); }

function s2EnsureFmp4Pipe(cb) {
  if (s2PipeSrv && s2PipeSrv.listening) { try { if (cb) cb(); } catch { } return; }
  if (s2PipeSrv) { try { if (cb) s2PipeSrv.once('listening', () => { try { cb(); } catch { } }); } catch { } return; }
  try {
    s2PipeSrv = net.createServer((sock) => {
      s2PipeSock = sock;
      S2.pending = Buffer.alloc(0);
      S2.initInfo = null;
      sock.on('data', (d) => {
        if (s2PipeSock !== sock) return;
        S2.pending = Buffer.concat([S2.pending, d]);
        s2ProcessBuffer();
      });
      sock.on('error', () => { });
      sock.on('close', () => { if (s2PipeSock === sock) s2PipeSock = null; });
    });
    s2PipeSrv.on('error', (e) => {
      console.log('rtc264: [第二路] 命名管道出错 ' + ((e && e.message) || e));
      try { s2PipeSrv.close(); } catch { }
      s2PipeSrv = null;
    });
    s2PipeSrv.listen(S2_FMP4_PIPE, () => {
      console.log('rtc264: [第二路] 命名管道就绪 ' + S2_FMP4_PIPE);
      try { if (cb) cb(); } catch { }
    });
  } catch (e) {
    s2PipeSrv = null;
    console.log('rtc264: [第二路] 命名管道创建失败 ' + ((e && e.message) || e));
  }
}

function s2DropFmp4Pipe() {
  try { if (s2PipeSock) s2PipeSock.destroy(); } catch { }
  s2PipeSock = null;
  try { if (s2PipeSrv) s2PipeSrv.close(); } catch { }
  s2PipeSrv = null;
  S2.pending = Buffer.alloc(0);
  S2.initInfo = null;
}

// 两路不可用时，把第二路降级回"共享主路"——让设备重新分配到 stream 1，而不是黑屏。
function s2DegradeToShared(why) {
  console.log('rtc264: [第二路] 降级为共享主路（' + why + '）');
  S2.profile = null;
  S2.codecFallback = false;
  S2.ownerClient = '';
  S2.ownerAt = 0;
  S2.initInfo = null;
  S2.pending = Buffer.alloc(0);
  try { if (S2.proc) { const p = S2.proc; S2.proc = null; try { p.kill(); } catch { } } } catch { }
  s2DropFmp4Pipe();
}

// 等第二路侧车真的能接 HTTP 请求（= 已经 bind 好端口）。
// 为什么必须等（2026-11-11 实测踩过）：/h264-stream-pick 一旦告诉页面"你走第二路"，
// 页面会**立刻**发 offer；而侧车从 spawn 到 bind 大约要 0.2~0.4 秒，赶不上就是 ECONNREFUSED
// → 代理回 502 → 页面卡在「连接中…」。当时 sidecar2.log 里连一行 offer 都没有，就是这个竞态。
// 注意：侧车的健康检查是 **/health**（不是 /status —— /status 是 404，我第一次就写错了，
// 于是探测永远"没就绪"，把第二路一直降级成共享主路）。
function s2WaitReady(timeoutMs) {
  const t0 = Date.now();
  return new Promise((resolve) => {
    const tick = () => {
      s2Http('/health', 'GET', null, 400).then((j) => {
        if (j && j.ok) return resolve(true);
        if (Date.now() - t0 >= timeoutMs) return resolve(false);
        setTimeout(tick, 150);
      }).catch(() => {
        if (Date.now() - t0 >= timeoutMs) return resolve(false);
        setTimeout(tick, 150);
      });
    };
    tick();
  });
}

// 切换"单路 / 两路"必须重建 ffmpeg（输出个数变了）。做成脱抖 + 幂等，避免来回抖。
// 关键顺序：**开两路一定等命名管道进入 listening 之后再让 ffmpeg 打开它**，
// 否则 ffmpeg 打开管道失败 → 秒退 → 误触发熔断（白等 2 分钟）。
function h264RestartForDual(why) {
  let want = false;
  try { want = h264WantDual(); } catch { want = false; }
  if (want === h264DualOn) return;            // 已经是要的状态
  if (dualSwitchTimer) return;
  const apply = () => {
    let w2 = false;
    try { w2 = h264WantDual(); } catch { w2 = false; }
    if (w2 === h264DualOn) return;
    if (w2) {
      s2EnsureFmp4Pipe(() => {
        let w3 = false;
        try { w3 = h264WantDual(); } catch { w3 = false; }
        if (!w3 || w3 === h264DualOn) return;
        h264DualOn = true;
        console.log('h264: 切换两路（一次采集两路编码）（' + why + '）');
        if (h264.proc || h264.killPending) { h264.startQueued = true; h264Stop(); }
        else h264Ensure();
      });
    } else {
      h264DualOn = false;
      console.log('h264: 切换单路（' + why + '）');
      s2DropFmp4Pipe();
      if (h264.proc || h264.killPending) { h264.startQueued = true; h264Stop(); }
    }
  };
  dualSwitchTimer = setTimeout(() => { dualSwitchTimer = null; apply(); }, 350);
}

// 2026-11-11：定时唤醒（或电源策略）把电脑叫醒后，屏幕往往还是黑的。
// 屏幕关着时 DXGI 桌面复制会直接 "access denied"（实测还会挂住），于是看不了画面。
// 远控产品的核心场景就是"人不在电脑前"，所以有观众连上来时主动把屏幕点亮。
let lastWakeAt = 0;
function wakeDisplay(why) {
  const now = Date.now();
  if (now - lastWakeAt < 20000) return;
  lastWakeAt = now;
  try {
    const script = [
      '$sig = \'[DllImport("user32.dll")] public static extern IntPtr SendMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);\'',
      '$k = Add-Type -MemberDefinition $sig -Name ScrOn -Namespace W32 -PassThru',
      '$k::SendMessage([IntPtr]0xffff, 0x0112, [IntPtr]0xF170, [IntPtr](-1)) | Out-Null',
      '$k::SendMessage([IntPtr]0xffff, 0x0112, [IntPtr]0xF170, [IntPtr](-1)) | Out-Null'
    ].join('; ');
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    const ch = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, stdio: 'ignore' });
    ch.on('error', () => { });
    try { ch.unref(); } catch { }
    console.log('[wake] 尝试点亮屏幕（' + why + '）');
  } catch (e) { }
}

// ---- 真息屏：控制显示器背光（2026-11-11）-------------------------------------
// 为什么不用 SC_MONITORPOWER：那是"关屏"，桌面复制会失败 → 手机看不到画面。
// 背光调到 0 是另一条路：**显示通路还活着**，抓屏正常，但屏幕真的不发光（省电、无光污染）。
// 本机实测：背光 0 时 ddagrab 抓帧 OK。
const BACKLIGHT_STATE = join(HERE, 'screen-backlight.state.json');
let backlightSaved = 0;         // 关之前的亮度（0 表示没记录）
let backlightOff = false;

function psRun(script, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const fin = (v) => { if (!done) { done = true; resolve(v); } };
    try {
      const enc = Buffer.from(script, 'utf16le').toString('base64');
      // stdin 必须给 'ignore'：从服务里 spawn 时，如果 stdin 是管道又没人写，powershell 会一直等着（实测 15 秒超时）
      const ch = spawn(PS_EXE, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      ch.stdout.on('data', (d) => { out += String(d); });
      ch.stderr.on('data', () => { });
      ch.on('error', (e) => { console.log('[ps] 启动失败 ' + ((e && e.message) || e) + '（' + PS_EXE + '）'); fin(''); });
      ch.on('exit', (code) => { if (code !== 0) console.log('[ps] 退出码 ' + code + ' 输出=' + JSON.stringify(out.slice(0, 80))); fin(out.trim()); });
      const tm = setTimeout(() => { try { ch.kill(); } catch { } console.log('[ps] 超时'); fin(''); }, timeoutMs || 15000);
      try { tm.unref(); } catch { }
    } catch (e) { fin(''); }
  });
}
// 2026-11-11：从服务进程里 spawn powershell 时拿不到 stdout（实测一直超时/空），
// 改成"powershell 把结果写进临时文件，Node 再读文件"——绕开控制台输出这条路。
const BL_TMP = join(HERE, '.bl-tmp.txt');
function psViaFile(script, timeoutMs) {
  try { unlinkSync(BL_TMP); } catch { }
  const full = script.replace(/__OUT__/g, BL_TMP.replace(/\\/g, '\\\\'));
  return psRun(full, timeoutMs || 15000).then(() => {
    try { return String(readFileSync(BL_TMP, 'utf8')).trim(); } catch { return ''; }
  });
}
function psBrightnessGet() {
  return psViaFile([
    '$b = Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorBrightness -OperationTimeoutSec 4 -ErrorAction SilentlyContinue',
    'if ($b) { Set-Content -LiteralPath "__OUT__" -Value ([string]$b.CurrentBrightness) -Encoding ascii } else { Set-Content -LiteralPath "__OUT__" -Value "-1" -Encoding ascii }'
  ].join('; '), 12000).then((s) => { const n = Number(String(s).trim()); return Number.isFinite(n) ? n : -1; });
}
function psBrightnessSet(v) {
  return psViaFile([
    '$m = Get-CimInstance -Namespace root\\wmi -ClassName WmiMonitorBrightnessMethods -OperationTimeoutSec 4 -ErrorAction SilentlyContinue',
    'if ($m) { Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = 0; Brightness = ' + Math.max(0, Math.min(100, Math.round(v))) + ' } -OperationTimeoutSec 4 | Out-Null; Set-Content -LiteralPath "__OUT__" -Value "OK" -Encoding ascii } else { Set-Content -LiteralPath "__OUT__" -Value "NOSUP" -Encoding ascii }'
  ].join('; '), 12000).then((s) => String(s).trim() === 'OK');
}
function backlightLoadState() {
  try {
    const s = JSON.parse(readFileSync(BACKLIGHT_STATE, 'utf8').replace(/^\uFEFF/, ''));
    if (s && Number.isFinite(Number(s.saved))) backlightSaved = Number(s.saved);
    backlightOff = !!(s && s.off);
  } catch { }
}
function backlightSaveState() {
  try { writeFileSync(BACKLIGHT_STATE, JSON.stringify({ saved: backlightSaved, off: backlightOff, at: Date.now() }), 'utf8'); } catch { }
}
backlightLoadState();

// 息屏状态（保持型）：{ on: true } 存在磁盘，服务重启也保持
const SLEEP_STATE = join(HERE, 'screen-sleep.state.json');
function sleepStateSet(on) {
  try { writeFileSync(SLEEP_STATE, JSON.stringify({ on: !!on, at: Date.now() }), 'utf8'); } catch { }
}
function sleepStateGet() {
  try { return JSON.parse(readFileSync(SLEEP_STATE, 'utf8').replace(/^\uFEFF/, '')).on === true; } catch { return false; }
}

async function screenOff() {
  if (!backlightOff) {
    const cur = await psBrightnessGet();
    // 这块 HDR 屏的 WMI 亮度读数不可靠（屏幕亮着也可能读成 0）。
    // 所以 0 不能当"原值"用，否则"关背光→恢复"会恢复成 0，屏幕永远是黑的。
    backlightSaved = (cur > 0) ? cur : (backlightSaved > 0 ? backlightSaved : 80);
  }
  const ok = await psBrightnessSet(0);
  if (!ok) return { ok: false, message: '这台电脑的屏幕不支持调背光（外接显示器常见），改用下面的「防窥屏」遮罩' };
  backlightOff = true;
  backlightSaveState();
  console.log('[screen] 已真息屏（背光 0，恢复值 ' + backlightSaved + '）');
  return { ok: true, brightness: 0, saved: backlightSaved };
}
async function screenOn() {
  const v = (backlightSaved > 0) ? backlightSaved : 80;
  const ok = await psBrightnessSet(v);
  backlightOff = false;
  backlightSaveState();
  console.log('[screen] 已恢复亮屏（背光 ' + v + '）');
  return { ok, brightness: v };
}

// 息屏：纯黑遮罩 + 背光 0 + 保持型。恢复：两者一起撤。
async function screenSleep(sid) {
  let cover = { ok: false };
  try { cover = privacyStart(String(sid || 'sleep').slice(0, 40), false, true); } catch (e) { cover = { ok: false, error: String((e && e.message) || e) }; }
  privacy.hold = true;
  const bl = await screenOff();
  sleepStateSet(true);
  console.log('[sleep] 息屏：遮罩=' + (cover && cover.ok) + ' 背光=' + (bl && bl.ok));
  return { ok: true, sleeping: true, cover: !!(cover && cover.ok), backlight: !!(bl && bl.ok), brightness: (bl && bl.brightness) };
}
async function screenWake(why) {
  privacy.hold = false;
  try { privacyStop(why || '恢复亮屏'); } catch { }
  const bl = await screenOn();
  sleepStateSet(false);
  console.log('[sleep] 恢复亮屏（' + (why || '手动') + '）背光=' + (bl && bl.brightness));
  return { ok: true, sleeping: false, brightness: (bl && bl.brightness) };
}

function s2StartSidecar() {
  if (!CFG264.enabled || S2.side || S2.spawning) return;
  if (!fileExists(RTC264_EXE)) return;
  S2.spawning = true;
  const args = ['-port', String(S2_PORT), '-tcp', '127.0.0.1:' + S2_FEED_PORT];
  if (CFG264.audioSync) args.push('-audio', '127.0.0.1:' + S2_AUDIO_PORT, '-opus-dll', join(HERE, 'rtc-h264', 'opus.dll'));
  // TURN 只由主路提供：显式 -turn-port 0，别让它再去 bind 3478（主路占着，会刷一条失败日志）
  args.push('-turn-port', '0');
  const logPath = join(HERE, 'rtc-h264', 'sidecar2.log');
  let outFd = -1;
  try { outFd = openSync(logPath, 'a'); } catch { outFd = -1; }
  try {
    S2.side = spawn(RTC264_EXE, args, { stdio: ['ignore', outFd >= 0 ? outFd : 'ignore', outFd >= 0 ? outFd : 'ignore'], windowsHide: true });
    console.log('rtc264: [第二路] 侧车已拉起 pid=' + S2.side.pid + ' port=' + S2_PORT);
  } catch (e) {
    console.log('rtc264: [第二路] 拉起失败 ' + e.message);
    try { if (outFd >= 0) closeSync(outFd); } catch { }
    S2.spawning = false;
    return;
  }
  S2.spawning = false;
  const child = S2.side;
  child.on('exit', (code) => {
    console.log('rtc264: [第二路] 侧车退出 code=' + code);
    try { if (outFd >= 0) closeSync(outFd); } catch { }
    if (S2.side === child) S2.side = null;
    if (S2.feed) { try { S2.feed.destroy(); } catch { } S2.feed = null; }
    if (S2.audio) { try { S2.audio.destroy(); } catch { } S2.audio = null; }
    S2.status.ok = false;
    // 侧车死了但还有第二路观众 → 2 秒后重拉
    if (S2.profile) setTimeout(() => { if (S2.profile && !S2.side) s2StartSidecar(); }, 2000);
  });
  s2ConnectFeed();
  if (CFG264.audioSync) s2ConnectAudio();
}

function s2ConnectFeed() {
  if (!S2.side || S2.feed) return;
  const c = net.connect(S2_FEED_PORT, '127.0.0.1');
  S2.feed = c;
  try { c.setNoDelay(true); } catch { }
  c.on('connect', () => { S2.feedRetry = 0; console.log('rtc264: [第二路] 帧输入已连接'); });
  c.on('error', () => { });
  c.on('close', () => {
    if (S2.feed === c) S2.feed = null;
    if (S2.side && S2.feedRetry < 600) { S2.feedRetry++; setTimeout(s2ConnectFeed, Math.min(400 * S2.feedRetry, 5000)); }
  });
}

function s2ConnectAudio() {
  if (!S2.side || S2.audio) return;
  const c = net.connect(S2_AUDIO_PORT, '127.0.0.1');
  S2.audio = c;
  try { c.setNoDelay(true); } catch { }
  c.on('connect', () => { S2.audioRetry = 0; console.log('rtc264: [第二路] 音频帧输入已连接'); });
  c.on('error', () => { });
  c.on('close', () => {
    if (S2.audio === c) S2.audio = null;
    if (S2.side && S2.audioRetry < 600) { S2.audioRetry++; setTimeout(s2ConnectAudio, Math.min(400 * S2.audioRetry, 5000)); }
  });
}

// 第二路的编码参数（与主路同样的低延迟取向，但用 S2 自己的数值）
function s2EncArgs(fps, kbps) {
  const gop = String(Math.max(1, Math.round(fps / 2)));
  if (H264_ENCODER === 'nvenc') {
    // 2026-11-17：第二路也走同一套码率控制（静止时同样掉下来，别再固定烧 13.8M）
    return ['-c:v', 'h264_nvenc', '-preset', 'p1', '-tune', 'ull', '-zerolatency', '1',
      ...nvencRcArgs(kbps, 'h264'),
      '-g', gop, '-bf', '0'];
  }
  return ['-c:v', 'h264_mf', '-scenario', 'display_remoting', '-rate_control', 'ld_vbr',
    ...(H264_MF_HW ? ['-hw_encoding', '1'] : []),
    '-quality', '70', '-b:v', String(kbps) + 'K', '-g', gop, '-bf', '0'];
}

function s2SpsPps() {
  const b = S2.initInfo && S2.initInfo.avcC;
  if (!b || b.length < 8) return Buffer.alloc(0);
  const out = [];
  let o = 5;
  const ns = b[o] & 0x1f; o += 1;
  for (let i = 0; i < ns; i++) { const l = b.readUInt16BE(o); o += 2; out.push(Buffer.from([0, 0, 0, 1])); out.push(b.subarray(o, o + l)); o += l; }
  const np = b[o]; o += 1;
  for (let i = 0; i < np; i++) { const l = b.readUInt16BE(o); o += 2; out.push(Buffer.from([0, 0, 0, 1])); out.push(b.subarray(o, o + l)); o += l; }
  return Buffer.concat(out);
}

function s2FeedFrame(key, data) {
  const c = S2.feed;
  if (!c || c.destroyed || !c.writable) return;
  if (c.writableLength > 4 * 1024 * 1024) return;    // 侧车写不动就丢，别把内存堆爆
  try {
    const payload = key ? Buffer.concat([s2SpsPps(), annxB(data)]) : annxB(data);
    const head = Buffer.alloc(5);
    head.writeUInt32BE(payload.length, 0);
    head[4] = key ? 1 : 0;
    c.write(Buffer.concat([head, payload]));
    S2.frames++;
  } catch { }
}

// 第二路的 fMP4 解析：结构照抄主路，但状态全在 S2.*（互不影响）
function s2ProcessBuffer() {
  if (S2.pending && S2.pending.length > 8 * 1024 * 1024) {
    S2.pending = Buffer.alloc(0); S2.initInfo = null;
    console.log('rtc264: [第二路] 解析缓冲异常堆积，已重置');
  }
  for (;;) {
    if (!S2.pending || S2.pending.length < 8) return;
    const boxes = mp4Boxes(S2.pending, 0, S2.pending.length);
    if (!boxes.length) return;
    if (!S2.initInfo) {
      let ftyp = null, moov = null;
      for (const b of boxes) { if (b.type === 'ftyp') ftyp = b; if (b.type === 'moov') moov = b; }
      if (!ftyp || !moov) { if (S2.pending.length > 2 * 1024 * 1024) S2.pending = Buffer.alloc(0); return; }
      const info = h264ParseMoov(S2.pending.subarray(0, moov.end));
      S2.initInfo = { avcC: info.avcC, timescale: info.timescale || 1000, width: info.width, height: info.height };
      console.log('rtc264: [第二路] init ' + h264CodecString(info.avcC) + ' ' + info.width + 'x' + info.height);
      S2.pending = S2.pending.subarray(moov.end);
      continue;
    }
    const moof = boxes.find((b) => b.type === 'moof');
    if (!moof) { S2.pending = Buffer.alloc(0); return; }
    const moofIdx = boxes.indexOf(moof);
    const mdat = boxes.slice(moofIdx + 1).find((b) => b.type === 'mdat');
    if (!mdat) return;
    let samples = [];
    try { samples = h264ExtractSamples(S2.pending.subarray(moof.start, moof.end), S2.pending.subarray(mdat.start, mdat.end), 'h264'); } catch { samples = []; }
    for (const s of samples) s2FeedFrame(s.key, s.data);
    S2.pending = S2.pending.subarray(mdat.end);
    continue;
  }
}

// 强制重建主编码器（档位变化、需要换第二路参数时用）
function h264ForceRestart(why) {
  try { ABR.skipUntil = Date.now() + 8000; } catch { }
  console.log('h264: 重建编码器（' + why + '）');
  // 2026-11-17（②计量）：记下重建起点，首帧回来时打 [switch] 中断时长
  try { h264.restartAt = Date.now(); h264.restartWhy = String(why || ''); } catch { }
  if (h264.proc || h264.killPending) { h264.startQueued = true; h264Stop(); }
  else h264Ensure();
}

// 2026-11-23【超级兜底·用户手动配置超限时自动救回来】
// 背景（关键缺口）：WS 路径**从来没有人调用 devProfNoteFail**（只有 RTC 路径 4759 调过一次），
// 所以「用户手动设了超出这台设备/网络能力的档位（例如 2K@90）→ 黑屏 / 无限重连」时，
// 设备档位天花板永远是最大值，/h264-quality 里那道「超出就压回天花板」的闸也就永远不生效。
// 这里只补这一环：服务端自己观察「有观众但持续出不了帧」，复用现成的降档机制
// （devProfNoteFail = step+1 + 降该设备天花板 + 同步配置宽度），再把当前编码参数压到新天花板并重建。
// 约束（防误伤/连降）：只在**唯一 WS 观众**时动手；5 分钟冷却；走设备记忆，5 分钟重审可以升回。
let h264RescueAt = 0;
function h264RescueTick() {
  try {
    if (!DEVICE || !DEVICE.done) return;
    if (!h264.proc) return;
    if (!h264.clients || h264.clients.size !== 1) return;
    if ((rtc264Status && rtc264Status.sessions) > 0) return;
    if (typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions > 0) return;
    const ws = Array.from(h264.clients)[0];
    const cid = String((ws && ws.__cid) || '');
    if (!cid) return;
    // 2026-11-23【防误判】：不能直接拿 lastFrameAt 算 —— 编码器刚重建时它还停在几分钟前的旧值，
    // age 会虚高，把「刚起来的正常编码器」误判成黑屏。取**两个时间差里更小的那个**：
    //   sinceStart = 本只编码器已经活了多久（给首帧留时间）
    //   sinceFrame = 距离上一次真出帧多久
    const sinceStart = Date.now() - (Number(h264.startedAt) || 0);
    const sinceFrame = Date.now() - (Number(h264.lastFrameAt) || 0);
    const age = Math.min(sinceStart, sinceFrame);
    let rcBad = false;
    let rcN = 0;
    try {
      const r = h264.rcCount && h264.rcCount[cid];
      rcN = (r && r.n) | 0;
      rcBad = !!(r && r.n >= 3 && (Date.now() - r.at) < 60000);
    } catch { rcBad = false; }
    // 2026-11-24【别把"网络抖动"记成"设备能力不足"】：两种触发要分开处理 ——
    //   starved = 真有观众却持续出不了帧（编码/设备问题）→ 才允许写设备记忆（永久降这台设备天花板）
    //   rcBad   = 60 秒内重连 ≥3 次（现场：948ms 中继链路、3.1 秒的接口延迟就很常见）→ 只记日志，
    //            既不写 device-profiles，也不强制重建（重建只会让弱链路更糟）。
    const starved = age >= 8000;
    if (!starved && !rcBad) return;
    if (Date.now() - h264RescueAt < 5 * 60 * 1000) return;
    h264RescueAt = Date.now();
    const _why = '无帧 ' + Math.round(age / 1000) + 's' + (rcBad ? ('，60 秒内重连 ' + rcN + ' 次') : '');
    try {
      console.log('h264: [兜底] 唯一观众 ' + cid.slice(0, 12) + ' 持续失败（' + _why + '）→ '
        + (starved ? '降一档并重建' : '只记日志（链路抖动，不动设备记忆、不重建）'));
    } catch { }
    try { h264LogEvent('兜底判定：' + _why + (starved ? ' → 降一档' : '（链路抖动，仅记录）')); } catch { }
    if (!starved) return;
    try { devProfNoteFail(cid, age); } catch { }
    try {
      const lim = devProfCeiling(cid);
      if (lim && Number(lim.w) > 0) {
        const nw = evenDown(Math.max(640, Math.min(H264_W, Number(lim.w) || H264_W)));
        const nf = Math.max(10, Math.min(H264_FPS, Number(lim.fps) || H264_FPS));
        const nk = Math.max(2000, Math.min(H264_KBPS, Number(lim.kbps) || H264_KBPS));
        const changed = (nw !== H264_W) || (nf !== H264_FPS) || (nk !== H264_KBPS);
        if (nw !== H264_W) {
          H264_H = evenDown(Math.max(2, Math.round(H264_H * nw / Math.max(2, H264_W))));
          H264_W = nw;
        }
        H264_FPS = nf;
        H264_KBPS = nk;
        try {
          console.log('h264: [兜底] 新档位 ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps'
            + (changed ? '' : '（已在天花板，多半是网络问题而非档位）'));
        } catch { }
      }
    } catch { }
    try { h264ForceRestart('兜底降档'); } catch { }
  } catch { }
}
setInterval(h264RescueTick, 10000).unref?.();

function s2StopEncoder() {
  const p = S2.proc;
  if (p) {
    S2.proc = null;
    S2.initInfo = null;
    S2.pending = Buffer.alloc(0);
    try { p.kill(); } catch { }
    console.log('rtc264: [第二路] 独立编码器已停');
  }
  // 2026-11-11（B2）：两路模式下"第二路编码器"其实是主 ffmpeg 的第二个输出 ——
  // 停它 = 让主编码器退回单路（幂等：本来就不是两路就直接返回，不重建）。
  try { h264RestartForDual('第二路不再需要'); } catch { }
}

function s2StartEncoder() {
  if (!S2.profile) return;
  // 2026-11-17（老代码冲突）：原生编码器已经占了 DXGI 桌面复制（单消费者），
  // 这里再起一只 ddagrab 的 ffmpeg 会两边都抓不到画面（静默黑屏）。
  // 原生模式下第二路由**编码器内部**的第二条流提供（h264NativeDualProfile），不需要 S2 进程。
  try {
    // 2026-11-17（老代码冲突）：DXGI 桌面复制是**单消费者** —— 主路已经在整屏抓屏时，
    // 这里再起一只 ddagrab 的 ffmpeg 会两家都抓不到（静默黑屏）。第二路正确做法是
    // 主编码器 fan-out（h264DualOn）或原生两路（编码器内第二会话），不是再开一个进程。
    const __mainCapturing = (H264_WIN === 0) && (h264.proc || h264.killPending);
    if (h264NativeWanted() || __mainCapturing) {
      if (!S2.__nativeSkipLogged) {
        S2.__nativeSkipLogged = 1;
        console.log('rtc264: [第二路] 主路正在整屏抓屏（' + (h264NativeWanted() ? '原生编码器' : 'ffmpeg') +
          '）→ 跳过 S2 独立编码器（第二路应由 fan-out 或原生两路提供）');
      }
      return;
    }
  } catch { }

  // 2026-11-11（B2）：首选「一次采集两路编码」——主 ffmpeg 顺带出第二路，不再自己抓屏。
  // 走到这里说明第二台设备要独立档位；让主编码器加上第二路输出即可。
  if (h264WantDual()) {
    s2EnsureFmp4Pipe();
    S2.lastError = '';
    if (h264DualOn) return;                     // 已经在两路输出，无需动作
    try { h264RestartForDual('第二路需要独立档位'); } catch { }
    return;
  }

  // 回退路径：两路不支持的场景（单窗口采集、熔断中）才用独立 ffmpeg —— 也就是老行为。
  if (S2.proc) return;
  const { w, h, fps, kbps } = S2.profile;
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-fflags', 'nobuffer', '-flags', 'low_delay', '-probesize', '32', '-analyzeduration', '0',
    '-f', 'lavfi', '-i', 'ddagrab=framerate=' + fps + ':draw_mouse=0:output_idx=' + (H264_MON || 0),
    '-filter_complex', '[0:v]hwdownload,format=bgra,scale=' + w + ':-2:flags=lanczos+accurate_rnd[v]',
    '-map', '[v]', '-pix_fmt', 'nv12', '-r', String(fps),
    ...s2EncArgs(fps, kbps),
    '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+separate_moof',
    '-frag_duration', '5000', '-flush_packets', '1', 'pipe:1'
  ];
  let proc = null;
  try { proc = spawn(FFMPEG_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (e) {
    S2.lastError = String(e.message || e);
    console.log('rtc264: [第二路] ffmpeg 启动失败 ' + S2.lastError);
    return;
  }
  S2.proc = proc;
  S2.startedAt = Date.now();
  console.log('rtc264: [第二路] start ' + w + 'x' + h + '@' + fps + ' ' + kbps + 'kbps');
  proc.stdout.on('data', (d) => {
    if (S2.proc !== proc) return;
    S2.pending = Buffer.concat([S2.pending, d]);
    s2ProcessBuffer();
  });
  proc.stderr.on('data', (d) => {
    if (S2.proc !== proc) return;
    const s = String(d).trim();
    if (s) S2.lastError = s.split('\n').slice(-1)[0];
  });
  proc.on('exit', (code) => {
    const was = S2.proc === proc;
    if (was) { S2.proc = null; S2.initInfo = null; S2.pending = Buffer.alloc(0); }
    console.log('rtc264: [第二路] ffmpeg exit ' + code + (was ? '' : '（旧进程，忽略）'));
    if (was && S2.profile && (S2.status.sessions > 0)) {
      setTimeout(() => { if (!S2.proc && S2.profile && S2.status.sessions > 0) s2StartEncoder(); }, 1500);
    }
  });
}

function s2ApplyProfile(w, fps, kbps) {
  // 2026-11-16（bug 修）：原来缺字段时用 1280/30/12000 兜底 —— 页面手动改帧率/码率时不带 width，
  // 结果把第二路从 2560 悄悄打成 **1280x800**（平板就被锁在 1280，见日志
  // "[第二路] 档位变化 1280x120@50000"）。现在缺哪个字段就**保留当前值**，只有真给了才改。
  const cur = S2.profile || null;
  const baseW = Number(cur && cur.w) > 0 ? Number(cur.w) : Math.min(1920, S2_MAX_W);
  const baseFps = Number(cur && cur.fps) > 0 ? Number(cur.fps) : 60;
  const baseKbps = Number(cur && cur.kbps) > 0 ? Number(cur.kbps) : 12000;
  const nw = Number(w), nf = Number(fps), nk = Number(kbps);
  const p = {
    w: evenDown(Math.max(640, Math.min(S2_MAX_W, Math.round((Number.isFinite(nw) && nw >= 640) ? nw : baseW)))),
    fps: Math.max(10, Math.min(S2_MAX_FPS, Math.round((Number.isFinite(nf) && nf >= 10) ? nf : baseFps))),
    kbps: Math.max(2000, Math.min(S2_MAX_KBPS, Math.round((Number.isFinite(nk) && nk >= 2000) ? nk : baseKbps)))
  };
  p.h = evenDown(Math.max(360, Math.round(p.w * CAP_H / CAP_W)));
  const key = s2Key(p);
  if (S2.profile && s2Key(S2.profile) === key) return p;      // 幂等：没变不重启
  S2.profile = p;
  s2StartSidecar();
  if (S2.proc) s2StopEncoder();
  // 2026-11-11（B2）：两路模式下第二路的参数在**主 ffmpeg 的输出参数**里，
  // 所以档位变了必须重建主编码器，否则第二路还按旧的分辨率/帧率在编。
  else if (h264DualOn) h264ForceRestart('第二路档位变化 ' + key);
  setTimeout(() => { if (S2.profile && !S2.proc && S2.status.sessions > 0) s2StartEncoder(); }, 300);
  return p;
}
// 2026-11-16：给"这台设备"算第二路该用什么档（设备请求 ∩ 设备能力上限 ∩ 两路像素预算）。
// 为什么要能力上限：页面 stream-pick 里的 fps 来自 localStorage（用户以前手选过 120），
// 平板在 1920@120 H.264 上解不动；不压的话第二路又会把它喂爆。
function s2PlanFor(cid, w, fps, kbps) {
  let lim = null;
  try { lim = devProfCeiling(cid); } catch { lim = null; }
  const reqW = Number(w) >= 640 ? Math.round(Number(w)) : 0;
  const reqF = Number(fps) >= 10 ? Math.round(Number(fps)) : 0;
  let wantW = Math.min(S2_MAX_W, reqW || (lim ? lim.w : Math.min(1920, H264_W)));
  let wantF = Math.min(S2_MAX_FPS, reqF || (lim ? lim.fps : 60));
  if (lim) { wantW = Math.min(wantW, lim.w); wantF = Math.min(wantF, lim.fps); }
  wantF = Math.min(wantF, s2BudgetFps(wantW, wantF));
  const wantK = lim ? lim.kbps : (Number(kbps) > 0 ? Math.round(Number(kbps)) : 0);
  return { w: wantW, fps: wantF, kbps: wantK };
}

function s2StopAll(why) {
  console.log('rtc264: [第二路] 关闭（' + why + '）');
  S2.profile = null;
  S2.codecFallback = false;
  s2StopEncoder();
  if (S2.feed) { try { S2.feed.destroy(); } catch { } S2.feed = null; }
  if (S2.audio) { try { S2.audio.destroy(); } catch { } S2.audio = null; }
  if (S2.side) {
    const s = S2.side;
    S2.side = null;
    try { s2Http('/shutdown', 'POST', '{}', 800).catch(() => { }); } catch { }
    setTimeout(() => { try { s.kill(); } catch { } }, 800);
  }
  S2.status.ok = false;
  S2.status.sessions = 0;
  S2.ownerClient = '';
  S2.ownerAt = 0;
}

function s2Poll() {
  if (!S2.side) {
    // 没有第二路观众时，停掉残留编码器
    if (S2.proc && !S2.profile) s2StopEncoder();
    return;
  }
  s2Http('/health', 'GET', null, 2000).then((j) => {
    if (!j || !j.ok) { S2.status.ok = false; return; }
    S2.status.ok = true;
    S2.status.at = Date.now();
    S2.status.sessions = Number(j.sessions) || 0;
    S2.status.framesIn = Number(j.framesIn) || 0;
    if (S2.status.sessions > 0) {
      S2.idleSince = 0;
      if (S2.profile && !S2.proc) s2StartEncoder();
      if (!S2.feed || S2.feed.destroyed) s2ConnectFeed();
      if (CFG264.audioSync && (!S2.audio || S2.audio.destroyed)) s2ConnectAudio();
    } else {
      if (!S2.idleSince) S2.idleSince = Date.now();
      const _idleMs = Date.now() - S2.idleSince;
      // 2026-11-11 修正：第二路没人看了，但**先别急着拆**。
      // 拆两路一定会重建主编码器（输出个数 2→1），正在看主路的人会断流 1~4 秒 ——
      // 实测这就是"第二台设备一进一出，第一台就不停重连、画面静止"的根源。
      // 规则：主路还有人看 → 保持两路（多一个 NVENC 会话，代价可接受，且 rejoin 时零重建）；
      //       主路也没人看了 → 才真正收摊（那时重建谁也打扰不到）。
      if (_idleMs > 45000) {
        // 2026-11-12：加**保留上限**。原策略是"主路有人看就一直保留第二路"，
        // 好处是第二台设备回来时零重建；坏处是它走了以后永远占着一份 GPU 编码
        // （实测 ffmpeg 内存 240MB 单路 → 380MB 两路）。所以最多保留 10 分钟。
        const S2_HOLD_MAX_MS = 10 * 60 * 1000;
        if (h264PrimaryViewer() && _idleMs < S2_HOLD_MAX_MS) {
          if (!S2.deferLogAt || Date.now() - S2.deferLogAt > 10 * 60 * 1000) {
            S2.deferLogAt = Date.now();
            console.log('rtc264: [第二路] 已空 ' + Math.round(_idleMs / 1000) + ' 秒，但主路有观众在看 —— 先不拆（拆会重建主编码器、打断主路）');
          }
        } else if (h264PrimaryViewer()) {
          s2StopAll('第二路空置超过 10 分钟（主路还在看，但继续保留等于白烧一份 GPU 编码）');
        } else {
          s2StopAll('45 秒没有观众，且主路也没人看');
        }
      }
    }
  }).catch(() => { S2.status.ok = false; });
}
if (CFG264.enabled) setInterval(s2Poll, 5000);

// 给页面用：决定这台设备走哪一路（1=主路共享，2=自己的第二路）
// 主路归属：谁先来（或谁是主设备）就归谁；断线 90 秒后才释放
const PRIMARY_OWNER = { client: '', at: 0 };
// 2026-11-12：最近一次**真正建立观看会话**的客户端（来自 /rtc264/offer?client=…）。
// 主路归属只认这个信号，不认"反复调用 /h264-stream-pick"。
const LAST_WATCH = { client: '', at: 0 };
function claimPrimary(cid) {
  const prev = PRIMARY_OWNER.client;
  if (cid) PRIMARY_OWNER.client = cid;
  const isNew = !prev || prev !== PRIMARY_OWNER.client;
  const watching = (LAST_WATCH.client === PRIMARY_OWNER.client) && (Date.now() - LAST_WATCH.at < 60000);
  // 首次认领、或确实在观看 → 刷新归属时间；只认领不观看的不刷新，让它自然过期
  if (isNew || watching) PRIMARY_OWNER.at = Date.now();
  // 2026-11-27：换主人 = 自动/手动模式的"口径"也要跟着换（见 h264ModeSync）
  if (isNew) { try { h264ModeSync(); } catch { } }
  return PRIMARY_OWNER.client;
}
// 2026-11-27【模式跟主路主人走 · 审计 F5】
// 现状问题：`H264_MODE_AUTO` 是**全局单值**，任何设备的最后一次请求都能把它翻成 manual ——
// 多设备场景（产品明确支持）里 A 设备切手动，B 设备的中继压缩 / ABR 自动上限 / 自动降帧就**静默失效**，
// 而 B 的界面还写着"全自动"。这不是用户的选择，是"最后请求者说了算"。
// 现在：模式按 client 记账（modeSel），**生效值取自当前主路主人的选择**；主人没表过态时用最近一次请求。
// 主人的手动选择仍然有绝对权威（符合 AGENTS §1），只是不再去改别人的自动策略。
let H264_MODE_SEL = {};        // cid -> 'auto' | 'manual'
let H264_MODE_LAST = 'auto';   // 没有主人时用的兜底（最近一次请求）
function h264ModeSync() {
  try {
    const owner = String(PRIMARY_OWNER.client || '').slice(0, 40);
    let sel = owner ? H264_MODE_SEL[owner] : '';
    if (!sel) sel = H264_MODE_LAST || 'auto';
    H264_MODE_AUTO = (sel !== 'manual');
    return H264_MODE_AUTO;
  } catch { return H264_MODE_AUTO; }
}
function h264ModeNote(cid, isAuto) {
  try {
    const c = String(cid || '').slice(0, 40);
    const sel = isAuto ? 'auto' : 'manual';
    if (c) {
      H264_MODE_SEL[c] = sel;
      const ks = Object.keys(H264_MODE_SEL);
      if (ks.length > 200) { for (const k of ks) { if (!H264_MODE_SEL[k] || k === c) continue; delete H264_MODE_SEL[k]; if (Object.keys(H264_MODE_SEL).length <= 200) break; } }
    }
    H264_MODE_LAST = sel;
    return h264ModeSync();
  } catch { return H264_MODE_AUTO; }
}
// 2026-11-13（C 方案实测问题修复）：
// 主人租约原来只认"60 秒内有过 offer"，但页面**稳定观看时不会重复发 offer** →
// 60 秒后租约过期，新设备一进来就能把主路抢走。实测两台 HEVC 设备会互相抢主人，
// 每次抢到都要重设档位（不同就重启编码器），原来那位画面卡一下。
// 现在加一条**心跳**：页面每 2~3 秒带 client 请求一次（/hb 或任意带 client 的请求），
// 这里只记"最近见过这台设备"，归属判定不变；租约窗口放宽到 10 分钟。
const CLIENT_SEEN = new Map();      // clientId -> 最后一次心跳时间
function noteClientSeen(cid) {
  const c = String(cid || '').slice(0, 40);
  if (!c) return;
  const now = Date.now();
  if (CLIENT_SEEN.size > 64) { for (const [k, v] of CLIENT_SEEN) { if (now - v > 3600 * 1000) CLIENT_SEEN.delete(k); } }
  CLIENT_SEEN.set(c, now);
}
// 2026-11-21（画质横跳的第二层根因）：**主人身份不能因为一次 WS 断开就立刻作废**。
// 实测：平板每几分钟断一次 WS，断开那一刻 PRIMARY_OWNER 被清空 → 另一台设备的自动请求立刻合法，
// 把主路改成 1496x934/17M；平板重连后又改回 1920 —— 一来一回就是用户看到的"糊一下清晰一下"。
// 现在：主人身份保留到"心跳 30 秒没来"为止（租约），短暂缝隙里其它设备仍然不能改主路。
function primaryOwnerExpected() {
  try {
    const c = String(PRIMARY_OWNER.client || '');
    if (!c) return false;
    if (primaryOwnerAlive()) return true;
    const seen = CLIENT_SEEN.get(c) || 0;
    return (Date.now() - seen) < 30000;
  } catch { return false; }
}
function primaryOwnerAlive() {
  if (!PRIMARY_OWNER.client) return false;
  // ① 心跳优先：**30 秒**内见过主人 = 它在看。
  //    页面每 3 秒心跳一次，30 秒足够宽松；不能用太长——实测：一个已经关掉的页面（或任何人
  //    拿它的 id 调一次 /hb）会让"死主人"显得还活着 → HEVC-capable 的新设备被挤到第二路(H264)，
  //    主路反而空着。30 秒窗口能把死主人及时释放。
  const seen = CLIENT_SEEN.get(PRIMARY_OWNER.client) || 0;
  if (Date.now() - seen < 30 * 1000) return true;
  // ② 原有判据：最近 60 秒内真的建过观看会话
  const watching = (LAST_WATCH.client === PRIMARY_OWNER.client) && (Date.now() - LAST_WATCH.at < 60000);
  if (watching) return true;
  // ③ 只认领不观看的"主人"：最多 20 秒就失效，让真正在看的设备能接管
  return Date.now() - PRIMARY_OWNER.at < 20 * 1000;
}
// 2026-11-13：**走第二路的设备不可能是主路主人**。实测踩到：一台只能收 H264 的设备曾拿过主路
// 归属，后来被分到第二路，但它仍占着"主人"身份 → 后面 HEVC-capable 的设备来要主路时被判成
// "主人还在"，只能拿第二路（H264），主路反而空着没人用。凡是分到第二路/走回落路径的，先撤掉认领。
function releasePrimaryIf(cid) {
  try {
    if (cid && PRIMARY_OWNER.client === cid) {
      PRIMARY_OWNER.client = '';
      PRIMARY_OWNER.at = 0;
      try { h264ModeSync(); } catch { }   // 2026-11-27：主人撤了 → 模式回退到"最近一次请求"的口径
    }
  } catch { }
}

// 2026-11-21（用户实测「画质一下糊一下清晰，反复横跳」的根因修法）：
// 主路只有一条共享流，原来**最后一条 /h264-quality 请求说了算** —— 平板/手机/电脑标签谁后轮询到
// 就按谁的档位重建（实测：第二台设备一连上，主路立刻从 1920x1200/45M 掉到 1496x934/17M），
// 而且那台走了也不会还回来（实测 40 秒仍停在 1496x934）—— 用户看到的就是横跳 + 长期发糊。
// 现在的规则：
//   · 主路档位只由「主路主人」决定；非主人的自动请求一律忽略（记日志）；
//   · 观众连上/断开、主人闲置、有人开始操作 → 都重新协商一次主人与主路档位；
//   · 第二路（H.264）逻辑不动：它是"设备解不了主流"时的兜底，不随便分流。
let h264MainReplanAt = 0;
function h264MainActiveCids() {
  const out = [];
  try {
    for (const c of h264.clients) {
      if (!c || c.__stream === 2 || !c.__cid) continue;
      if (!out.includes(c.__cid)) out.push(c.__cid);
    }
  } catch { }
  return out;
}
function h264ReplanMain(why) {
  try {
    const now = Date.now();
    if (now - h264MainReplanAt < 1500) return;           // 防抖：观众进出是成串事件
    h264MainReplanAt = now;
    const act = h264MainActiveCids();
    if (!act.length) return;                              // 没人看：不动
    let owner = String(PRIMARY_OWNER.client || '');
    const ownerOk = !!owner && primaryOwnerExpected() && act.includes(owner);
    let _ownerChanged = false;
    if (!ownerOk) {
      _ownerChanged = true;
      // 2026-11-21（用户批准 C3/C4）：主人不再"谁先连谁当"，改成
      //   ① 正在操作的那台优先（60 秒内有输入）；
      //   ② 否则**能力更高**（cap/前一次请求的宽度最大）的那台优先；
      //   ③ 都差不多才按连接顺序。
      // 理由：能力更低的那台当主人，会把共享主路压到它的大小，另一台永远看得糊。
      const _actC = String(h264.activeCid || '');
      const _actFresh = !!_actC && act.includes(_actC) && (now - Number(h264.activeAt || 0) < 60000);
      let _bestC = act[0], _bestW = -1;
      for (const _c of act) {
        let _w = 0;
        try {
          const _p = DEVPROF[String(_c).slice(0, 40)];
          if (_p && _p.cap) _w = Number(_p.cap.w) || 0;
          if (_p && _p.lastCap && Number(_p.lastCap.w) > _w) _w = Number(_p.lastCap.w) || 0;
        } catch { }
        if (_w > _bestW) { _bestW = _w; _bestC = _c; }
      }
      let pick = _bestC;
      if (_actFresh) {
        // 正在用的那台优先 —— 但前提是它别比最强者差太多（差太多就用能力更高的，免得画面被压低）
        let _actW = 0;
        try { const _pa = DEVPROF[String(_actC).slice(0, 40)]; if (_pa && _pa.cap) _actW = Number(_pa.cap.w) || 0; } catch { }
        if (_actW >= _bestW * 0.7) pick = _actC;
      }
      claimPrimary(pick);
      owner = pick;
      try { console.log('h264: [replan] 主路主人 -> ' + String(pick).slice(0, 12) + '（' + why + '）'); } catch { }
    }
    let lim = null;
    try { lim = devProfCeiling(owner); } catch { }
    if (!lim || !(Number(lim.w) > 0)) return;
    // 2026-11-21（**事故修复**）：设备的**实时请求**优先于任何档案记忆。
    // 现场：平板每 8 秒请求 1920x1200@60（它能解的上限），replan 每次观众变化都用档案里的 2560x1600@90
    // 把它顶掉 → 解不动 → 掉线 → 重连 → 又 replan（反复重连的真凶）。
    const _live = (h264.liveReq && h264.liveReq[String(owner).slice(0, 40)]) || null;
    // 2026-11-23：被"非主人"回绝过的请求（refused）= **从来没生效过**，不能拿它当"已经按你设了"。
    // 现场（网页版点进原生）：原生请求被拒 → 网页版断开 → replan 跳过（以那条被拒的 liveReq 为准）
    // → 原生永远停在网页版那一档。所以 refused 的 liveReq 必须让 replan 真的按它重设一次。
    const _liveRefused = !!(_live && _live.refused === true);
    if (_live && _live.at && (now - _live.at) < 15000 && !_liveRefused) {
      try { if (!h264.__replanSkipAt || now - h264.__replanSkipAt > 300000) { h264.__replanSkipAt = now; console.log('h264: [replan] 跳过：主人 ' + String(owner).slice(0, 12) + ' 刚在 ' + Math.round((now - _live.at) / 1000) + ' 秒前实时请求过（以它为准）'); } } catch { }
      return;
    }
    if (_liveRefused) {
      try { console.log('h264: [replan] 主人 ' + String(owner).slice(0, 12) + ' 上次请求被拒过（未生效）→ 这次按它重设：' + (Number(_live.w) || 0) + 'x@' + (Number(_live.fps) || 0)); } catch { }
    }
    const curW = Number(H264_W) || 0, curF = Number(H264_FPS) || 0;
    // 2026-11-21（实测纠正）：**不能拿纸面 devCap 当目标**。刚刚实测 replan 把主路从 1920x@60 推到
    // 2560x@90（该设备 cap 写着 2560，但它上次真实请求是 1920）→ 平板解不动/发糊。
    // 规则：目标取"这台设备**上次真实请求**（lastCap）"，没有才退回档案上限；
    //      并且 replan **只降不升**（升档只由设备自己发请求来做，避免来回拉锯）。
    let _wantW = 0, _wantF = 0;
    try {
      const _p = DEVPROF[String(owner || '').slice(0, 40)];
      const _lc = _p && _p.lastCap;
      if (_lc && Number(_lc.w) > 0) { _wantW = Number(_lc.w); _wantF = Number(_lc.fps) || 0; }
    } catch { }
    if (!(_wantW > 0)) { _wantW = Number(lim.w); _wantF = Number(lim.fps) || 0; }
    // 2026-11-23：被拒过的那条 liveReq 就是"这台设备**这次**真正要的档"，直接采用它
    // （否则会被 lastCap 里的旧值压住 → 1728 还是 1728 → "已在位：不重建" → 白跑一趟）。
    if (_liveRefused && Number(_live.w) > 0) {
      _wantW = Number(_live.w);
      if (Number(_live.fps) > 0) _wantF = Number(_live.fps);
    }
    // 2026-11-21：设备实时请求过的值 = 它的真实能力上限，replan 不得越过
    if (_live) {
      if (Number(_live.w) > 0 && _wantW > Number(_live.w)) _wantW = Number(_live.w);
      if (Number(_live.fps) > 0 && _wantF > Number(_live.fps)) _wantF = Number(_live.fps);
    }
    const cfgWRe = Number((cfgH264 && cfgH264.width) || 0), cfgFRe = Number((cfgH264 && cfgH264.fps) || 0);
    if (cfgWRe >= 640) _wantW = Math.min(_wantW, cfgWRe);
    if (cfgFRe > 0) _wantF = Math.min(_wantF || cfgFRe, cfgFRe);
    if (_wantW > curW) {
      if (!_ownerChanged) { try { console.log('h264: [replan] 只降不升：不做 ' + curW + 'x -> ' + _wantW + 'x（升档由设备自己请求）'); } catch { } return; }
      // 2026-11-21（事故修复 2）：**主人刚换**时允许升 —— 新主人有自己的能力，采用它的尺寸才合理。
      // 不修这条的现场：我的测试标签把流压到 1496 后关掉，replan 换回平板却因"只降不升"卡在 1496 上不去。
      try { console.log('h264: [replan] 主人已换 → 采用新主人尺寸 ' + curW + 'x -> ' + _wantW + 'x'); } catch { }
    }
    // 2026-11-21（事故修复）：帧率同样**只降不升**（实测 replan 每 8 秒把 60 顶回 90，编码器跟着重建）
    let _wF = _wantF || curF;
    if (_wF > curF && !_ownerChanged) _wF = curF;
    // 2026-11-29【两套权威打架·现场实锤】：自动档的宽度/帧率由 F22/F26 规划器负责，
    // 而这里又按"设备档案 lastCap"重设一次 → 实测日志：
    //   `[link] 直连+自动档+干净 -> 1728x@60 -> 2048x1280@30（预算宽 2252）`（规划器往上）
    //   紧接着 `[replan] 按主人 cgr6dio 的档案重设主路: 2048x@30 -> 1728x@30（viewer-leave）`（又拉回）
    // 每来/走一个观众就换一次分辨率 = 用户看到的"一下清晰一下模糊"。
    // 规则：**自动档且主人没换**时，replan 只管主人交棒，不碰宽度/帧率（主人换了仍要采用新主人的尺寸）。
    if (H264_MODE_AUTO && !_ownerChanged) {
      try {
        if (Math.abs(wantW - curW) >= 32 || Math.abs(wantF - curF) >= 2) {
          if (!h264.__autoReplanSkipAt || Date.now() - Number(h264.__autoReplanSkipAt) > 60000) {
            h264.__autoReplanSkipAt = Date.now();
            console.log('h264: [replan] 自动档：跳过档案重设 ' + curW + 'x@' + curF + ' → ' + wantW + 'x@' + wantF + '（宽度/帧率归规划器）');
          }
        }
      } catch { }
      return;
    }
    const wantW = _wantW, wantF = _wF;
    if (Math.abs(wantW - curW) < 32 && Math.abs(wantF - curF) < 2) return;   // 已在位：不重建
    try { console.log('h264: [replan] 按主人 ' + String(owner).slice(0, 12) + ' 的档案重设主路: ' + curW + 'x@' + curF + ' -> ' + wantW + 'x@' + wantF + '（' + why + '）'); } catch { }
    // 复用 /h264-quality 的完整夹取/重启逻辑（本机自调用；异步不阻塞）
    try {
      const body = JSON.stringify({ width: wantW, fps: wantF, kbps: Number(lim.kbps) || 0, client: owner, auto: true, persist: false });
      fetch('http://127.0.0.1:' + port + '/h264-quality?k=' + encodeURIComponent(KEY), {
        method: 'POST', headers: { 'content-type': 'application/json' }, body,
      }).catch(() => { });
    } catch { }
  } catch (e) { try { console.log('h264: [replan] 失败 ' + String((e && e.message) || e)); } catch { } }
}
// 10 秒巡检：主人闲置/断线但还有人在看 -> 交棒（防止"设备关了还霸占主路"）
try {
  setInterval(() => {
    try {
      if (!h264AnyViewer()) return;
      const act = h264MainActiveCids();
      if (!act.length) return;
      const _oc = String(PRIMARY_OWNER.client || '');
      if (!_oc) { h264ReplanMain('owner-empty'); return; }
      // 2026-11-21（熔断解除）：某台设备 60 秒没再重连 = 当前档位它跑得住 → 解除禁升
      // 2026-11-27【审计：三张按设备的表没有上限】：liveReq/reconn/loopBan 只会按 cid 增加
      // （rcCount 早就有 200 条 + 10 分钟清理，这三张漏了）。长驻服务 + 大量一次性 cid
      // （浏览器标签、诊断工具、临时 id）会把它们慢慢堆起来。这里统一做一次有界清理。
      try {
        const _cap = 200;
        for (const [name, obj, extra] of [
          ['liveReq', h264.liveReq, true],
          ['reconn', h264.reconn, false],
          ['loopBan', h264.loopBan, false],
        ]) {
          if (!obj) continue;
          const _ks = Object.keys(obj);
          if (_ks.length <= _cap) continue;
          const _old = Date.now() - 30 * 60 * 1000;
          let _removed = 0;
          for (const _k of _ks) {
            const v = obj[_k];
            const at = extra ? (Number(v && v.at) || 0) : (Array.isArray(v) ? (Number(v[v.length - 1]) || 0) : (Number(v && v.until) || 0));
            const stale = extra ? (at < _old) : (Array.isArray(v) ? (at < _old) : (Date.now() > Number(v && v.until || 0)));
            if (stale) { delete obj[_k]; _removed++; }
          }
          const _left = Object.keys(obj);
          if (_left.length > _cap) {
            const _sorted = _left.sort(function (a, b) {
              const ga = extra ? (Number(obj[a] && obj[a].at) || 0) : 0;
              const gb = extra ? (Number(obj[b] && obj[b].at) || 0) : 0;
              return ga - gb;
            });
            for (let i = 0; i < _sorted.length - _cap; i++) { delete obj[_sorted[i]]; _removed++; }
          }
          if (_removed > 0) { try { console.log('h264: [gc] ' + name + ' 清理 ' + _removed + ' 条（剩余 ' + Object.keys(obj).length + '）'); } catch { } }
        }
      } catch { }
      // 2026-11-27【预热侧车（用户拍板做）】
      // 为什么：Windows 上 spawn() 是同步 CreateProcess，冷启动拉起 15.7MB 的 rtc-h264.exe 时
      // Defender 扫一遍会卡主线程 ~2 秒（S4 慢跑实测 2024ms，把编码器看门狗都带崩过一次）。
      // 做法：服务起来后**空闲窗口**里主动把它拉起来，把成本移到没人看的时候；只在
      // ①配置开了 rtc264 ②侧车还没起 ③当前没有任何观众 ④起来超过 20 秒 时尝试，
      // 最多 3 次、每次间隔 30 秒 —— 不会在有人看的时候卡画面，也不会无限重启。
      try {
        if (CFG264 && CFG264.enabled && typeof start264 === 'function' && !side264 && !h264AnyViewer()
          && process.uptime() > 20 && (Number(h264.sidecarWarmTries) || 0) < 3
          && (!h264.sidecarWarmAt || Date.now() - Number(h264.sidecarWarmAt) > 30000)) {
          h264.sidecarWarmAt = Date.now();
          h264.sidecarWarmTries = (Number(h264.sidecarWarmTries) || 0) + 1;
          try { console.log('[rtc264] 预热侧车（空闲期，第 ' + h264.sidecarWarmTries + '/3 次）→ 首次连接就不会再为 CreateProcess 卡 2 秒'); } catch { }
          try { start264(); } catch (e) { try { console.log('[rtc264] 预热失败：' + ((e && e.message) || e)); } catch { } }
        }
      } catch { }
      // 2026-11-27【F22 统一决策：宽度 + 帧率一次算、一次重启】
      // 原来 F19（宽度）和 F20（帧率）各算各的：先抬宽重启一次、再抬帧率又重启一次；
      // 而每次重启都是 1~2 秒黑屏（用户视角=闪一下）。这里合成一个决策：
      //   ① 先定帧率：面板刷新率 / 设备档案 / 解码像素预算，封顶 60；
      //   ② 再用"目标帧率 + 码率预算"定宽度（预算 = 当前自动档上限 ×1.6，避免与当前分辨率互相锁死）；
      //   ③ 两者有变化才重启**一次**；抬完 120 秒内 ABR 连续 2 个窗口拥塞 → 两个都退回（一次性）。
      try {
        const _swOnU = !!((Number(h264.switchAt) || 0) && Date.now() - Number(h264.switchAt) < 8000);
        if (H264_MODE_AUTO && h264AnyViewer() && !_swOnU && String(PEER_LINK.kind || '') !== 'relay') {
          const _cleanU = (Number(ABR && ABR.consec) || 0) === 0 && (Date.now() - (Number(ABR && ABR.badLast) || 0) > 10000);
          if (h264.upFrom && h264.upAt && Date.now() - Number(h264.upAt) < 120000 && (Number(ABR && ABR.consec) || 0) >= 2) {
            const _bw = Number(h264.upFromW) || 0, _bf = Number(h264.upFromF) || 0;
            h264.upFrom = 0;
            if ((_bw > 0 && _bw < H264_W) || (_bf > 0 && _bf < H264_FPS)) {
              // 2026-11-27【F23】：记住"这个宽度撑不住"，10 分钟内不再往它上面爬（避免每 2 分钟闪一次）
              const _badW = Number(H264_W) || 0;
              if (_badW > 0) { h264.upBadW = _badW; h264.upBadAt = Date.now(); }
              try { console.log('h264: [link] 升档后仍拥塞 -> 退回 ' + (_bw || '?') + 'x / ' + (_bf || '?') + 'fps（一次性；记住 ' + _badW + ' 撑不住，10 分钟内不再往上爬）'); } catch { }
              if (_bw > 0) { H264_W = evenDown(_bw); H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W))); }
              if (_bf > 0) H264_FPS = _bf;
              try { h264ForceRestart('auto-down-backoff'); } catch { }
            }
          } else if (_cleanU && (!h264.__qcAt || Date.now() - Number(h264.__qcAt) > 60000)) {

            let _owner = ''
            try { for (const w of h264.clients) { if (w && w.__cid && w.__stream !== 2) _owner = String(w.__cid); } } catch { }
            let _ceilW = Math.min(2560, Number(CAPTURE_W) || 2560);
            // 2026-11-27【按设备自报能力放开帧率】：原来硬封 60，且拿"当前面板刷新率"当上限 ——
            // 但自适应刷新面板（LTPO）在静态时会报低值（用户机器实测 hz=52，设备自报 @120），
            // 于是 120Hz 设备被锁在 30fps。现在：
            //   · 历史档位（devProfCeiling.fps）只作下限参考，至少给 60；
            //   · 本次自报能力 lastCap.fps（5 分钟内有效）如果是 90/120，就允许到那个值；
            //   · 面板测量值 <60 时不再当上限（那是自适应降频的结果），≥60 才采信。
            let _ceilF = Math.min(120, Number(fpsCap) || 120);
            try {
              const p = _owner ? devProfCeiling(_owner) : null;
              if (p) { if (Number(p.w) > 0) _ceilW = Math.min(_ceilW, Number(p.w)); if (Number(p.fps) > 0) _ceilF = Math.min(_ceilF, Math.max(60, Number(p.fps))); }
            } catch { }
            try {
              const _e = _owner ? DEVPROF[String(_owner).slice(0, 40)] : null;
              const _lc = _e && _e.lastCap ? _e.lastCap : null;
              if (_lc && (Date.now() - (Number(_lc.at) || 0) < 300000) && Number(_lc.fps) >= 90) {
                _ceilF = Math.max(_ceilF, Math.min(120, Number(_lc.fps)));
              }
            } catch { }
            const _panel2 = Number(h264.panelHz) || 0;
            if (_panel2 >= 60) _ceilF = Math.min(_ceilF, _panel2);
            const _decPix2 = Number(h264.clientDecPix) || 0;
            const _STEPS_F3 = [30, 60, 90, 120];
            // 2026-11-27【F26 内容自适应：静态保清晰、动态保帧率】
            // 固定"宽度优先"会让 120Hz 设备玩游戏也只有 30fps；固定"帧率优先"又会让看文档的人一直
            // 吃低分辨率。对"广大用户 + 复杂设备"的最优解是按**画面运动量**决定取舍：
            //   · 静止/文字桌面（实测 motion 0.0009~0.0013）→ 30fps，预算全给分辨率；
            //   · 动态内容（motion ≥ 0.01；实测动态 0.066~0.279）→ 先取尽量高的帧率（60/90/120），
            //     宽度按"该帧率下的可用预算"反算。
            // 两道硬约束始终生效：① 设备解码像素预算 decPix；② 链路实测容量（ABR 实际码率）。
            let _motion = null;
            try { if (h264.motionAt && (Date.now() - Number(h264.motionAt)) < 5000) _motion = Number(h264.motionScore) || 0; } catch { }
            const _dynamic = (_motion !== null && _motion >= 0.01);
            // 2026-11-27【F48】：动态内容优先在当前宽度上升帧率（热切换），不为升帧率降分辨率。
            const _keepW = _dynamic && Number(H264_W) >= 1280;
            // 预算基准（与当前帧率无关）：min(当前像素@30fps 的 0.12bpp 需求, ABR 实测) × 1.6
            let _allowU = 0, _pxBudgetBase = 0;
            try {
              // 2026-11-27【关键修正】：容量基准必须是 **ABR 实测吞吐**，不能用"当前像素的 30fps 需求"。
              // 台架上后者会把 22M 的链路算成 5.8M 预算（因为它按当前 1280 宽算），等于自己把自己锁死。
              // ABR 还没跑起来（刚起流）时才退回"当前像素的 30fps 需求"。
              let _baseKbps = 0;
              try { _baseKbps = Number((ABR && ABR.kbps) || 0) || 0; } catch { }
              if (!(_baseKbps > 0)) {
                try { _baseKbps = Math.round((Number(H264_W) || 1280) * (Number(H264_H) || 800) * 30 * 0.12 / 1000); } catch { }
              }
              // 2026-11-29【规划预算的下限：别被"静止降帧的码率天花板"和"旧档位的历史"锁死】
              // 现场实测两次降档都死在这：`[link] 直连+自动档+干净 -> 1728x@60 -> 1600x1000@120（预算宽 1728）`
              // 和 `-> 2560x@60 -> 2048x1280@30（预算宽 2048）`。原因：自动档的码率天花板是
              // **当前帧率**×像素×bpp（静止降到 30fps 时只剩 0.12bpp×30fps），而"选宽度"又拿这个码率当容量
              // → 一旦静止/切档（ABR 刚 reset 成 0、capHist 里全是低档位）就按 5~6M 规划，
              // 一路降到 1600/2048；一有运动再爬回 2560 = 用户看到的"一下清晰一下模糊"。
              // 下限取"当前像素在 **60fps**、0.12bpp 下该有的码率"（封顶 30M，与近端直连的 _allowCap 同量级）。
              // 它只是**规划的容量假设**：真链路撑不住时 ABR 会在几秒内把实际码率压下来，档位也由 decPix/阶梯管。
              try {
                const _floor60 = Math.min(30000, Math.round((Number(H264_W) || 1280) * (Number(H264_H) || 800) * 60 * 0.12 / 1000));
                if (_floor60 > _baseKbps) {
                  if (!h264.__planFloorLogAt || Date.now() - Number(h264.__planFloorLogAt) > 60000) {
                    h264.__planFloorLogAt = Date.now();
                    try { console.log('h264: [plan] 容量假设抬到 60fps 口径 ' + _floor60 + 'kbps（原 ' + Math.round(_baseKbps) + 'kbps；防"静止→运动"降档抖动）'); } catch { }
                  }
                  _baseKbps = _floor60;
                }
              } catch { }
              // 2026-11-27【F30 防抖】：ABR 在同一链路上会 ±10% 抖动（实测 10322→11380→9632），
              // 拿瞬时值当容量会让分辨率每 60 秒换一次档（2560↔2368↔2048，每次都重建编码器）。
              // 改成"最近 3 分钟（最多 18 个 10 秒样本）的中位数"，抖动被吃掉。
              try {
                if (!Array.isArray(h264.capHist)) h264.capHist = [];
                if (_baseKbps > 0) {
                  h264.capHist.push(Math.round(_baseKbps));
                  while (h264.capHist.length > 18) h264.capHist.shift();
                }
                const _med = h264.capHist.slice().sort(function (a, b) { return a - b; });
                if (_med.length >= 5) _baseKbps = Number(_med[Math.floor(_med.length / 2)]) || _baseKbps;
              } catch { }
              _baseKbps = Math.max(2500, _baseKbps);
              let _rttNow2 = 0;
              try { _rttNow2 = (Date.now() - (Number(h264.clientRttAt) || 0) < 60000) ? (Number(h264.clientRtt) || 0) : 0; } catch { }
              // 近端直连（<40ms）放 30M：高刷 + 高分辨率需要；远中继仍 20M，由 ABR 实测决定用不用得上
              const _allowCap = (_rttNow2 > 0 && _rttNow2 < 40) ? 30000 : 20000;
              _allowU = Math.min(Math.max(_baseKbps, 2500) * 1.6, _allowCap);
              _pxBudgetBase = (_allowU * 1000) / (0.12 * 30);
            } catch { }
            // 逐档尝试：动态从高帧率往低试，静态直接 30fps；每档反算"能用的宽度"，取第一个 ≥1280 的组合
            let _tF = 30;
            let _tW = Math.max(1280, Math.min(_ceilW, Math.floor(Math.sqrt(_pxBudgetBase / (CAP_H / CAP_W)))));
            try {
              const _order = _dynamic ? [120, 90, 60, 30] : [30];
              for (const _s of _order) {
                if (_s > _ceilF) continue;
                const _bppS = (_s > 30) ? 0.09 : 0.12;
                const _pxS = (_allowU * 1000) / (_bppS * Math.max(15, _s));
                let _wS = Math.floor(Math.sqrt(_pxS / (CAP_H / CAP_W)));
                _wS = Math.min(_ceilW, _wS);
                // 取不超过 _wS 的最大标准档（DEVPROF_W_STEPS 从高到低）
                let _swBest = 0;
                try { for (const sw of DEVPROF_W_STEPS) { if (sw <= _wS && sw > _swBest) _swBest = sw; } } catch { _swBest = 0; }
                if (_swBest < 1280) continue;
                // 解码像素预算：这台设备解不动就换下一档
                // 2026-11-27【F48】：动态内容不为了帧率牺牲分辨率（保持当前宽度）
            try { if (_keepW && Number(H264_W) > 0 && Number(H264_W) <= _ceilW && _tW < Number(H264_W)) _tW = Number(H264_W); } catch { }
            if (_decPix2 > 0) {
                  const _pxTotal = Math.round(_swBest * (_swBest * (CAP_H / CAP_W)));
                  if (_pxTotal * _s > _decPix2) continue;
                }
                _tF = _s; _tW = _swBest;
                break;
              }
            } catch { }
            // 2026-11-27【F48】：动态内容不为了帧率牺牲分辨率（保持当前宽度）
            try { if (_keepW && Number(H264_W) > 0 && Number(H264_W) <= _ceilW && _tW < Number(H264_W)) _tW = Number(H264_W); } catch { }
            if (_decPix2 > 0) {
              const _aspect2 = CAP_H / CAP_W;
              while (_tF > 30 && Math.round(_tW * (_tW * _aspect2)) * _tF > _decPix2) { _tF = (_tF <= 30) ? 30 : (_tF === 60 ? 30 : Math.floor(_tF / 2)); }
              // 2026-11-27：连 30fps 都超解码预算时（小预算设备 + 我们仍想给高分辨率），把宽度压下来，
              // 而不是让页面去解"解不动"的尺寸（那会变成 decode error → 黑屏/重连）。
              if (_tF <= 30) {
                while (_tW > 1280 && Math.round(_tW * (_tW * _aspect2)) * 30 > _decPix2) { _tW = evenDown(Math.max(1280, Math.round(_tW * 0.9))); }
              }
            }
            // 2026-11-27【F45 清晰度保护】：链路码率有限时，硬撑高分辨率只会让画面发糊（bpp 掉到 0.06）。
            // 按 AGENTS 的结论「极弱链路的正解是降分辨率」：当前 bpp 连续两次明显低于目标（<75%）→ 降一档宽度。
            // 目标 bpp：30fps 用 0.12、>30fps 用 0.09（与 abrAutoCeiling 同口径）。
            try {
              const _pxN = (Number(H264_W) || 0) * (Number(H264_H) || 0);
              const _avN = Number((ABR && ABR.kbps) || 0);
              const _fN = Math.max(15, Number(H264_FPS) || 30);
              const _bppN = (_pxN > 0 && _avN > 0) ? ((_avN * 1000) / (_pxN * _fN)) : 0;
              const _bppT = (_fN > 30) ? 0.09 : 0.12;
              // 2026-11-27【F48 体验优先】：阈值 0.75 → 0.60（少降一次分辨率=少一次重建）
              if (_bppN > 0 && _bppN < _bppT * 0.60) {
                h264.clarityN = (Number(h264.clarityN) || 0) + 1;
                if (h264.clarityN >= 2) {
                  let _dw = 0;
                  try { for (const sw of DEVPROF_W_STEPS) { if (sw < H264_W && sw > _dw) _dw = sw; } } catch { _dw = 0; }
                  if (_dw >= 1280) {
                    const _capW2 = evenDown(_dw);
                    if (_tW > _capW2) _tW = _capW2;
                    if (!h264.__clarityLogAt || Date.now() - Number(h264.__clarityLogAt) > 60000) {
                      h264.__clarityLogAt = Date.now();
                      try { console.log('h264: [清晰度] 当前 ' + Math.round(_bppN * 1000) / 1000 + 'bpp 低于目标 ' + _bppT + '（' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' / ' + _avN + 'kbps）→ 目标宽度压到 ' + _capW2); } catch { }
                    }
                  }
                  h264.clarityN = 0;
                }
              } else {
                h264.clarityN = 0;
              }
            } catch { }
            // 2026-11-27【F23】：10 分钟内学到的"撑不住的宽度"要压住目标 —— 允许继续往上爬，
            // 但**不许越过它**（失败在 2560，就最多爬到 2048），避免每 2 分钟闪一次。
            try {
              const _badW0 = Number(h264.upBadW) || 0;
              if (_badW0 > 0 && Date.now() - (Number(h264.upBadAt) || 0) < 10 * 60 * 1000) {
                const _capW = evenDown(Math.max(1280, Math.round(_badW0 * 0.88)));
                if (_tW > _capW) _tW = _capW;
              }
            } catch { }
            let _sW = 0;
            try { for (const sw of DEVPROF_W_STEPS) { if (sw <= _tW && sw > _sW) _sW = sw; } } catch { _sW = 0; }
            // 2026-11-27【F29 设备压力刹车·真机现场】14:21-14:31 干净复测：宽度 1280↔2560 来回跳、
            // wsDrops 10 分钟 +199（约 20/分钟）。原因：F26 只按网络容量（ABR）决定宽度，**没读客户端健康**
            // —— 爬到 2560 后这台手机解不动/画不出来，服务端只能丢帧，然后又被降回来，往复。
            // 规则（复用现成的 CLIENT_HEALTH，页面每 5 秒上报一次）：
            //   · 客户端自报"上屏帧率 < 目标的 90%" 或 "丢帧 > 2/秒" → 视为设备压力：**不许再往上爬**；
            //   · 连续 2 次决策（≈2 分钟）都压力 → 主动降一档宽度，并把该宽度记为"撑不住"（10 分钟内不再爬回去）；
            //   · 压力消失 → 计数清零。
            // 这与 AGENTS 的职责分工一致：**分辨率只按设备压力变**，码率才按网络变。
            let _devPress = false, _devWhy = '';
            try {
              const _h = _owner ? CLIENT_HEALTH.get(String(_owner).slice(0, 40)) : null;
              const _fresh = _h && (Date.now() - Number(_h.at || 0)) < 45000;
              // 2026-11-27【F29 修正·后台假信号】：最初用"客户端上屏帧率 < 目标 90%"当压力，
              // 结果手机页面切到后台时 rAF 被浏览器限流 → presentFps 假性降到 17~21 → 一路把宽度降到 1280（实测）。
              // 改成**不看上屏帧率**，只看"真实消费不动/真实卡顿"的证据：
              //   ① 服务端最近 10 秒丢帧数 ≥3（队列被顶住 = 这台设备/这条链路真吃不下）；
              //   ② 客户端自报连续卡顿秒数 ≥3 或单次空档 ≥600ms。
              // 后台页面仍然照常收帧 → 不会丢帧 → 不会误降（这是关键区别）。
              const _dropNow = Number(h264WsDropCount) || 0;
              const _prevDrop = Number(h264.__devDropPrev);
              const _dropDelta = Number.isFinite(_prevDrop) ? Math.max(0, _dropNow - _prevDrop) : 0;
              h264.__devDropPrev = _dropNow;
              // 2026-11-27【F29 补充】：刚重建编码器/刚连上时，客户端那一次上报里的"最大空档 5000ms /
              // 连续卡 5 秒"其实是**我们自己重启造成的断流**（与 F24 同一类假信号）。重启后 15 秒内不采信。
              const _justRestarted = (Date.now() - (Number(h264.restartAt) || 0) < 15000);
              if (_fresh && Number(_h.upSec) >= 12 && !_justRestarted) {
                if (_dropDelta >= 3) { _devPress = true; _devWhy = '服务端 10 秒丢帧 ' + _dropDelta; }
                else if (Number(_h.badSec) >= 3) { _devPress = true; _devWhy = '客户端连续卡 ' + Number(_h.badSec) + ' 秒'; }
                else if (Number(_h.arrGapMs) >= 600) { _devPress = true; _devWhy = '客户端最大空档 ' + Math.round(Number(_h.arrGapMs)) + 'ms'; }
              }
            } catch { }
            if (_devPress) {
              h264.devPressN = (Number(h264.devPressN) || 0) + 1;
              try { console.log('h264: [dev] 设备跟不上（' + _devWhy + '）→ 本轮不抬档（第 ' + h264.devPressN + '/2 次）'); } catch { }
              if (h264.devPressN >= 2) {
                let _downW = 0;
                try { for (const sw of DEVPROF_W_STEPS) { if (sw < H264_W && sw > _downW) _downW = sw; } } catch { _downW = 0; }
                if (_downW >= 1280) {
                  const _wasW = H264_W;
                  H264_W = evenDown(_downW);
                  H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
                  h264.__qcAt = Date.now(); h264.upBadW = _wasW; h264.upBadAt = Date.now(); h264.upFrom = 0; h264.devPressN = 0;
                  try { console.log('h264: [dev] 连续 2 次设备压力 → 宽度降一档 ' + _wasW + ' → ' + H264_W + '（该宽度记为撑不住，10 分钟内不再爬）'); } catch { }
                  try { h264LogEvent('设备压力: 宽度 ' + _wasW + '→' + H264_W); } catch { }
                  try { h264ForceRestart('dev-down:' + _wasW + '->' + H264_W); } catch { }
                } else { h264.devPressN = 0; }
              }
            } else {
              if (h264.devPressN) h264.devPressN = 0;
              // 2026-11-27【F30 防抖】：候选目标档必须**连续两次决策一致**才真正切换，
            // 避免 ABR 抖动把 2368/2560/2048 每分钟来回切（每次切换=一次编码器重建=1~2 秒黑）。
            let _applyOk = true;
            if (_sW > 0 && (_sW !== H264_W || _tF !== H264_FPS)) {
              const _pw = Number(h264.pendW) || 0;
              const _pf = Number(h264.pendF) || 0;
              if (_pw === _sW && _pf === _tF) {
                h264.pendW = 0; h264.pendF = 0;
              } else {
                h264.pendW = _sW; h264.pendF = _tF;
                _applyOk = false;
                try { console.log('h264: [link] 候选档 ' + _sW + '@' + _tF + '（下次决策再确认，防抖）'); } catch { }
              }
            }
            // 2026-11-27【F48 体验优先·宽度变更节流】：一次观看会话里宽度最多变 3 次。
            // 每次换宽度都要重建编码器（黑 1~2 秒），观看久了 ABR/内容波动会让它反复触发。
            // 额度用完后只允许调帧率（热切换）和码率，下一场重新给。
            try { if (!(Date.now() - Number(h264.lastViewerAt || 0) < 120000)) h264.widthChgN = 0; } catch { }
            try { if (h264AnyViewer()) h264.lastViewerAt = Date.now(); } catch { }
            let _widthOk = true;
            try {
              if (_sW > 0 && _sW !== H264_W && Number(h264.widthChgN || 0) >= 3) {
                _widthOk = false;
                if (!h264.__wcLogAt || Date.now() - h264.__wcLogAt > 60000) {
                  h264.__wcLogAt = Date.now();
                  try { console.log('h264: [体验] 本场已重建 3 次（宽度 ' + H264_W + '）→ 本次不换分辨率，只调帧率/码率'); } catch { }
                }
                _sW = H264_W;
              }
            } catch { }
            if (_applyOk && _widthOk && _sW > 0 && (_sW !== H264_W || _tF !== H264_FPS)) {
              const _oldW2 = H264_W, _oldF2 = H264_FPS;
              const _fpsOnly = (_sW === _oldW2) && (_tF !== _oldF2);
              if (_sW !== _oldW2) { h264.widthChgN = (Number(h264.widthChgN) || 0) + 1; }
              H264_W = evenDown(_sW);
              H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
              H264_FPS = _tF;
              h264.__qcAt = Date.now(); h264.upFrom = 1; h264.upFromW = _oldW2; h264.upFromF = _oldF2; h264.upAt = Date.now();              try { h264.upBadW = 0; } catch { }

              try { console.log('h264: [link] 直连+自动档+干净 -> ' + _oldW2 + 'x@' + _oldF2 + ' -> ' + H264_W + 'x' + H264_H + '@' + H264_FPS + '（预算宽 ' + _tW + '，设备上限 ' + _ceilW + 'x@' + _ceilF + '）'); } catch { }
              try { h264LogEvent('链路: 直连自动档 ' + _oldW2 + '@' + _oldF2 + '→' + H264_W + '@' + H264_FPS); } catch { }
              if (_fpsOnly) {
                // 2026-11-27【F34】：只改帧率时不重建编码器 —— nvenc/mf 都支持 stdin 热更新 {kbps,fps}，
                // 而重建要黑 1~2 秒（用户最烦"看着看着黑一下"）。帧率变化本来也不需要重建。
                try { h264.proc.stdin.write(JSON.stringify({ kbps: Number((ABR && ABR.kbps) || H264_KBPS), fps: H264_FPS }) + "\n"); } catch { }
                try { console.log('h264: [fps] 热切换 ' + _oldF2 + ' → ' + H264_FPS + 'fps（不重建编码器）'); } catch { }
                h264.__fpsUpAt = Date.now(); h264.fpsUpFrom = _oldF2; h264.fpsUpAt = Date.now();
              } else {
              try { h264ForceRestart('auto-up:' + _oldW2 + 'x@' + _oldF2 + '->' + H264_W + 'x@' + H264_FPS); } catch { }
              }
              }
            }
          }
        }
      } catch { }
      // 2026-11-27【审计 F14：H.264 降级的自动回升（有界）】
      // 现状：主路被"只收 H.264 的观众"切成 H.264 后（temporary），只要还有人在看，
      // 运行中的编码器就**不会**自己回到 HEVC —— 恢复只发生在下次 h264Start（按当前真实需求重算）
      // 或"没人看"时的 RTC 空闲自愈。两台设备的现场（HD 设备看、H.264 设备来一下就走）会一直吃 H.264。
      // 这里补一条有界回升：**没有**任何观众要 H.264 + 配置本来是 hevc + HEVC 可用 + 有人还在看
      // → 每 60 秒最多主动重建一次回 HEVC（只重建一次，不振荡；观众要 H.264 时永不动）。
      try {
        if (H264_CODEC === 'h264' && H264_CODEC_CFG === 'hevc' && HEVC_AVAIL && h264.__h264Temporary && h264AnyViewer()) {
          let _hv = 0;
          try { for (const _w of h264.clients) { if (_w && String(_w.__wantCodec || '') === 'h264') _hv++; } } catch { _hv = 99; }
          if (_hv === 0 && (!h264.__h264RestoreAt || Date.now() - Number(h264.__h264RestoreAt) > 60000)) {
            h264.__h264RestoreAt = Date.now();
            h264.__h264Temporary = 0;
            H264_WANT_CODEC = 'hevc';
            try { console.log('h264: [codec] 已没有"只收 H.264"的观众 → 主动切回 HEVC（重建一次，画面停 1~2 秒）'); } catch { }
            try { h264LogEvent('codec 回升：没有 H.264-only 观众 → 切回 HEVC'); } catch { }
            try { h264ForceRestart('no-h264-viewers'); } catch { }
          }
        }
      } catch { }
      try {
        if (h264.loopBan) {
          for (const _bc of Object.keys(h264.loopBan)) {
            const _rs = (h264.reconn && h264.reconn[_bc]) || [];
            const _lastRe = _rs.length ? _rs[_rs.length - 1] : 0;
            if (!_lastRe || (Date.now() - _lastRe) > 60000) {
              delete h264.loopBan[_bc];
              try { console.log('h264: [loopbreaker] 解除 ' + _bc.slice(0, 12) + ' 的禁升（60 秒稳定）'); } catch { }
            }
          }
        }
      } catch { }
      if (!primaryOwnerExpected()) { h264ReplanMain('owner-idle'); return; }        // 真闲置 → 交棒
      if (!act.includes(_oc)) { h264ReplanMain('owner-not-watching'); return; }   // 不在观众集合 → 交棒
    } catch { }
  }, 10000);
} catch { }
function s2BudgetFps(w, fps) {
  // 两路合计像素预算：主路当前的像素率 + 第二路请求的像素率不能超预算
  const px2 = Math.max(1, w * evenDown(Math.max(360, Math.round(w * CAP_H / CAP_W))));
  const usedByPrimary = Math.max(1, H264_W * H264_H) * Math.max(1, H264_FPS);
  const room = Math.max(1, S2_PIXEL_BUDGET - usedByPrimary);
  const maxFps = Math.max(15, Math.floor(room / px2));
  const STEPS = [30, 60, 90, 120, 240];
  let f = 15;
  for (const s of STEPS) { if (s <= Math.min(S2_MAX_FPS, maxFps)) f = s; }
  return Math.min(S2_MAX_FPS, Math.max(15, f));
}
// 2026-11-11（第二轮修正）：按**设备认领**分配，而不是"有没有人在看"。
// 上一版实测出两个坑：①两台设备都被分到第二路（于是共用一份画质、还只能选到 1920/90）
// ②第二路自己的低上限把 2560/120/240 "吃掉"，表现就是"画质设置被搞坏了"。
function s2PickStream(clientId, w, fps, kbps, opts) {
  const cid = String(clientId || '').slice(0, 40);
  // 2026-11-12：这台设备能接受的 codec（页面把能力门禁结果传上来）+ 主路当前有没有 HEVC 观众。
  // 这是"全局默认 HEVC、H.264 只作设备不支持时回落"能同时服务两类设备的关键：
  // H.264-only 设备走第二路（S2 本来就是 H.264），主路 HEVC 不动。
  const wantCodec = (opts && opts.codec === 'h264') ? 'h264' : 'hevc';
  // 2026-11-13 修（H.265/H.264 与两路的关系）：
  // 以前这里要求 `mainHevcLive || S2 已有会话` —— 页面根本不上报 mainHevcLive，S2 也还没起来，
  // 于是**单设备时永远进不来**：只收 h264 的设备被分到主路 → 主编码器被从 HEVC 切成 H.264 →
  // 正在看 HEVC 的人被拖黑/抖动，页面下一轮又想要 HEVC → 再切回去，来回折腾。
  // 现在只要主路是 HEVC、这台设备只收 h264，就**一律走第二路**（第二路本来就是 H.264），
  // 主路 HEVC 一动不动。第二路真跑不起来（单窗口采集 / 编码器不可用 / 刚熔断）才退回共享主路，
  // 并且把原因写清楚。
  if (wantCodec === 'h264' && H264_CODEC === 'hevc') {
    // 2026-11-18（用户反馈：手机一直被塞进第二路 1280x800）：
    // 这套"只收 h264 就走第二路"的规则本来是为了**不打断正在看 HEVC 的别人**；
    // 但**全场只有这一台设备**时根本不存在冲突 —— 直接给主路，
    // 它只能解 h264 就把主路切成 h264（反正没人看 HEVC），比塞进 1280x800 好得多。
    // 判断用服务端真实连接表，不依赖页面自报（页面自报已经错过一次）。
    let __others = 0;
    try {
      for (const __ws of h264.clients) {
        try { if (__ws && __ws.__cid && __ws.__cid !== cid) __others++; } catch { }
      }
    } catch { }
    if (__others === 0) {
      try {
        console.log('rtc264: [单设备] 这台只收 h264 且没有别的观众 -> 主路切 H.264（不走第二路，client=' + (cid || '-') + '）');
        h264Ensure('h264', true);
      } catch { }
      return { stream: 1, reason: 'single-device-h264', owner: true, profile: null };
    }
    if (s2CanRun()) {
      S2.codecFallback = true;
      // 2026-11-16（bug 修："平板一直锁在 1280"）：第二路是"只收 H.264 的设备"专用的共享通道，
      // 规则改成**最后请求的设备拥有它**。以前只在"没人拥有 / 租约 90 秒过期"时才换主人，
      // 而每台设备来问都会刷新 ownerAt —— 先来的设备（例如一个旧页面的桌面标签）永久占着第二路，
      // 平板只能吃它留下的档位（实测日志 "[第二路] 页面走第二路（档位 1280x120@50000）"）。
      // 现在：请求者不是主人就直接交给它，档位按它自己的请求 ∩ 设备能力上限重算
      // （s2ApplyProfile 幂等：档位没变不会重建主编码器）。
      if (S2.ownerClient !== cid) {
        S2.ownerClient = cid;
        try { console.log('rtc264: [第二路] 主人换成 client=' + (cid || '-')); } catch { }
      }
      S2.ownerAt = Date.now();
      try {
        const pl = s2PlanFor(cid, w, fps, kbps);
        s2ApplyProfile(pl.w, pl.fps, pl.kbps);
      } catch { }
      releasePrimaryIf(cid);   // 走第二路的设备不能占着主路主人（否则会把 HEVC 设备挤到第二路）
      try { s2StartSidecar(); } catch { }
      console.log('rtc264: [第二路] 主路 HEVC，这台设备只收 h264 → 走第二路（client=' + (cid || '-') + '，档位 '
        + (S2.profile ? s2Key(S2.profile) : '-') + '）');
      try { s2StartEncoder(); } catch { }
      return { stream: 2, reason: 'codec-fallback', owner: false, profile: S2.profile };
    }
    console.log('rtc264: [第二路] 不可用（' + s2WhyNot() + '）→ 这台只收 h264 的设备退回共享主路，主编码器会切 H.264');
  }
  // 总开关关闭：所有设备共享主路。第一台成为主人（可改档位），其余只读。
  if (!PER_SESSION_Q) {
    if (!cid || !primaryOwnerAlive() || PRIMARY_OWNER.client === cid) {
      claimPrimary(cid);
      return { stream: 1, reason: 'shared-mode-owner', owner: true, profile: null };
    }
    return { stream: 1, reason: 'shared-mode-guest', owner: false, profile: null };
  }
  const want = {
    w: evenDown(Math.max(640, Math.min(S2_MAX_W, Math.round(Number(w) || H264_W)))),
    fps: Math.max(10, Math.min(S2_MAX_FPS, Math.round(Number(fps) || H264_FPS))),
    kbps: Math.max(2000, Math.min(kbpsCap, Math.round(Number(kbps) || H264_KBPS)))
  };
  // 主路：没有主人 / 主人就是自己 / 主人早就断了 → 归你
  if (!cid || !primaryOwnerAlive() || PRIMARY_OWNER.client === cid) {
    claimPrimary(cid);
    return { stream: 1, reason: 'primary-owner', owner: true, profile: null };
  }
  // 第二路：这台设备自己的
  if (S2.ownerClient === cid) {
    S2.ownerAt = Date.now();
    // 2026-11-12：**档位和主路一样就用主路，别再跑第二路**。
    // 实测踩到：第二路的 profile 和主路完全相同（都是 1920x1200@120），却还独立跑一路
    // 编码 —— 同一个画面编两遍，白吃 GPU 和内存（ffmpeg 240MB → 380MB）。
    // 判据只看关键的 w/fps/kbps，差一点就保留独立（否则画质会悄悄变）。
    const p2 = S2.profile;
    if (p2 && p2.w === H264_W && p2.fps === H264_FPS && p2.kbps === H264_KBPS) {
      try { s2StopAll('第二路档位与主路相同，改用主路（省一份 GPU 编码）'); } catch { }
      return { stream: 1, reason: 'merge-to-primary', owner: false, profile: null };
    }
    // 2026-11-16：主人可以按自己的请求把第二路调回来（幂等；上面那个"没 width 就变 1280"的坑
    // 就是靠这里自愈的：页面重连/刷新时会把设备真实想要的档位再报一次）。
    if (DEVICE.level === 0) {
      try {
        const pl = s2PlanFor(cid, w, fps, kbps);
        s2ApplyProfile(pl.w, pl.fps, pl.kbps);
      } catch { }
    }
    releasePrimaryIf(cid);   // 同上：一直在第二路看的设备，也不该占着主路主人
    return { stream: 2, reason: 'my-second', owner: false, profile: S2.profile || null };
  }
  // 2026-11-20（用户反复反馈的老 bug 根治：**能解 HEVC 的设备被塞进 H.264 第二路**）。
  // 现场（两台真机）：手机在主路吃 HEVC 2368x1480；平板自报 hevc=1/1/1（明明能解），
  // 却拿到第二路 1920x1200@60 H.264。原因：主路已有主人 → 走到下面"第二路空着就单开"
  // → 而第二路天生是 H.264。用户的感受是"只要一台设备连了 HEVC，后面的全被推去 H.264"。
  // 修法：能解 HEVC 的设备**共享主路**（主路本来就支持多观众，guest 只读、不改档位）。
  // 只有"想要的档位明显低于主路"（弱设备，需要在第二路独立降档）才仍然单开第二路。
  if (wantCodec === 'hevc') {
    const _wantW = Math.round(Number(w) || 0);
    const _nearMain = !_wantW || (_wantW >= H264_W * 0.75 && _wantW <= H264_W * 1.05);
    if (_nearMain) {
      try {
        console.log('rtc264: [分路] 这台能解 HEVC（要 ' + (_wantW || '-') + '，主路 ' + H264_W
          + '）→ 共享主路，不占第二路（client=' + (cid || '-') + '）');
      } catch { }
      return { stream: 1, reason: 'share-primary-hevc', owner: false, profile: null };
    }
  }
  // 第二路空着 → 给这台设备单开
  if (DEVICE.level === 0 && (!S2.ownerClient || (Date.now() - (S2.ownerAt || 0) > 90 * 1000))) {
    const pl = s2PlanFor(cid, w, fps, kbps);
    const p = s2ApplyProfile(pl.w, pl.fps, pl.kbps);
    S2.ownerClient = cid;
    S2.ownerAt = Date.now();
    releasePrimaryIf(cid);   // 同上：拿到第二路就不再是主路主人
    return { stream: 2, reason: 'new-second', owner: false, profile: p };
  }
  // 第三台及以后 / 弱机 / 第二路被别人占着 → 共享主路（但**不许改**主路档位）
  return { stream: 1, reason: 'share-primary', owner: false, profile: null };
}
function s2OwnerIsPrimary(cid) {
  return !!cid && PRIMARY_OWNER.client === cid && primaryOwnerAlive();
}


// ---- 防窥屏（privacy mode，2026-11-05）--------------------------------------
// 原理：在被控电脑每块屏幕最上层盖一个全屏窗口，并用 WDA_EXCLUDEFROMCAPTURE 让它
// **不出现在屏幕捕获里**（本机实测 ddagrab 抓不到它）。所以：
//   电脑前的人 → 只看到黑屏/自定义锁屏图，鼠标点在覆盖窗上，看不到也操作不了；
//   手机端     → 捕获到的还是真实桌面，画面和控制完全不受影响。
// 安全兜底（防止把客户锁在电脑外）：lock-screen.ps1 会自己检查"服务端进程还在、心跳文件
// 还在更新、没超最长时长"，任何一条不满足就撤窗口；服务端崩溃/被杀也会在几秒内自动解锁。
const PRIVACY_STOP = join(HERE, 'privacy.stop');
const PRIVACY_BEAT = join(HERE, 'privacy.beat');
const privacy = { proc: null, owner: '', image: '', startedAt: 0, lastBeat: 0, lockInput: true, hold: false };
// 2026-11-11：hold=true 表示"保持型息屏"——不因为手机没心跳就自动撤掉（人走了要一直黑着）。
// 启动时清掉上一代残留（崩溃/被杀可能留下 stop/beat/hook 文件；留着会让新遮罩立刻退出或误报）
for (const f of ['privacy.stop', 'privacy.beat', 'privacy.hook']) { try { unlinkSync(join(HERE, f)); } catch { } }

function privacyPicPath() {
  for (const ext of ['png', 'jpg', 'webp']) {
    const p = join(HERE, 'privacy-lock.' + ext);
    if (fileExists(p)) return p;
  }
  return '';
}
function privacyJson() {
  let hot = false;
  try { hot = readFileSync(join(HERE, 'privacy.hook'), 'utf8').trim() === 'ok'; } catch { hot = false; }
  return {
    active: !!privacy.proc,
    owner: privacy.owner || '',
    since: privacy.startedAt || 0,
    hasImage: !!privacyPicPath(),
    hotkeys: !!privacy.proc && hot,
    lockInput: !!privacy.lockInput,
    imageUrl: '/privacy/image'
  };
}
function privacyStop(reason) {
  const proc = privacy.proc;
  privacy.proc = null;
  privacy.owner = '';
  privacy.startedAt = 0;
  privacy.lastBeat = 0;
  try { writeFileSync(PRIVACY_STOP, '1'); } catch { }
  try { unlinkSync(join(HERE, 'privacy.hook')); } catch { }
  setTimeout(() => {
    try { if (proc) proc.kill(); } catch { }
    try { unlinkSync(PRIVACY_STOP); } catch { }
    try { unlinkSync(PRIVACY_BEAT); } catch { }
  }, 1000);
  console.log('privacy: 关闭（' + reason + '）');
}
function privacyStart(sid, lockInput, wakeOnInput) {
  if (privacy.proc) {
    return { ok: true, active: true, owner: privacy.owner === sid, note: '另一台设备已开启防窥屏（以先开的为准）' };
  }
  const script = join(HERE, 'lock-screen.ps1');
  if (!fileExists(script)) return { ok: false, error: 'lock-screen.ps1 缺失' };
  privacy.image = privacyPicPath();
  privacy.lockInput = lockInput !== false;      // 默认锁键盘鼠标；设置里可关
  try { unlinkSync(PRIVACY_STOP); } catch { }
  try { writeFileSync(PRIVACY_BEAT, String(Date.now())); } catch { }
  const hookFile = join(HERE, 'privacy.hook');
  try { unlinkSync(hookFile); } catch { }
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-StopFile', PRIVACY_STOP, '-BeatFile', PRIVACY_BEAT, '-ParentPid', String(process.pid), '-MaxMinutes', '480',
    '-BlockHotkeys', '-HookFile', hookFile];
  if (privacy.lockInput) args.push('-LockInput');
  // 2026-11-11：息屏时加这个 —— 本机真人敲键盘/动鼠标就退出遮罩（远程注入的输入不算）
  if (wakeOnInput) args.push('-WakeOnInput');
  if (privacy.image) args.push('-ImagePath', privacy.image);
  let child = null;
  try {
    child = spawn('powershell.exe', args, { stdio: 'ignore', windowsHide: true });
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  privacy.proc = child;
  privacy.owner = sid;
  privacy.startedAt = Date.now();
  privacy.lastBeat = Date.now();
  child.on('exit', (code) => {
    if (privacy.proc === child) {
      privacy.proc = null; privacy.owner = ''; privacy.startedAt = 0; privacy.lastBeat = 0;
      console.log('privacy: 锁屏窗口退出 code=' + code);
      // 2026-11-11：息屏状态下遮罩自己退出了（本机敲键盘唤醒 / 到 8 小时上限 / 服务要退出）
      // → 把背光也还原，否则屏幕会停在"黑的但没有遮罩"的怪状态。
      try {
        if (sleepStateGet()) {
          console.log('[sleep] 遮罩已退出，自动恢复背光');
          screenWake('本地输入唤醒').catch(() => { });
        }
      } catch { }
    }
    try { unlinkSync(PRIVACY_STOP); } catch { }
    try { unlinkSync(PRIVACY_BEAT); } catch { }
    try { unlinkSync(join(HERE, 'privacy.hook')); } catch { }
  });
  console.log('privacy: 开启（owner=' + sid + '，图=' + (privacy.image || '纯黑') + '，快捷键拦截）');
  return { ok: true, active: true, owner: true };
}
// 心跳：3 秒刷一次 beat 文件（窗口靠它判断服务端还活着）；owner 120 秒没心跳自动关
setInterval(() => {
  if (!privacy.proc) return;
  try { writeFileSync(PRIVACY_BEAT, String(Date.now())); } catch { }
  if (!privacy.hold && privacy.lastBeat && Date.now() - privacy.lastBeat > 120000) privacyStop('控制端已断开');
}, 3000).unref();

function readBody(req, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let n = 0, done = false;
    req.on('data', (c) => { n += c.length; if (n > limit) { done = true; try { req.destroy(); } catch { } resolve(Buffer.alloc(0)); return; } chunks.push(c); });
    req.on('end', () => { if (!done) resolve(Buffer.concat(chunks)); });
    req.on('error', () => { if (!done) resolve(Buffer.alloc(0)); });
  });
}
function privacyDetectImage(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return 'png';
  if (buf.length > 3 && buf[0] === 0xFF && buf[1] === 0xD8) return 'jpg';
  if (buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return '';
}

// 2026-11-17（真机实测抓到的真 bug）：wireServer() 会被调用两次（主监听 + 局域网备用），
// 而 h264Wss 是**全局单例** —— 于是 connection 处理器被挂两次，每个连接有两个 message 监听，
// 每条输入消息被处理两遍 → 电脑上"单击变双击"（日志里重复的 viewer connected 也是同一个原因）。
// 这里加幂等守卫：每个 server 各挂一份 upgrade 处理器，但 connection 只绑一次。
let __h264WsConnBound = false;
function attachH264Ws(server, key) {
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { try { socket.destroy(); } catch { } return; }
    if (url.pathname !== '/ws-h264') return;
    if (!sourceAllowed(req)) {
      // 2026-11-23（现场：手机能打开页面、但视频流一直"连接中/HD 连接关闭"）：
      // 这类拒绝必须留痕，否则远端只能靠猜。日志里搜 [ws-deny] 就能定位是哪一道闸。
      try { console.log('h264: [ws-deny] 来源不允许 ip=' + String((req.socket && req.socket.remoteAddress) || '?').replace(/^::ffff:/, '') + ' ua=' + String(req.headers['user-agent'] || '').slice(0, 70)); } catch { }
      try { socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    if (!authorized(req, url)) {
      try { console.log('h264: [ws-deny] 密钥不对（带 k=' + (url.searchParams.get('k') ? 'Y' : 'N') + ' 带 cookie=' + (req.headers.cookie ? 'Y' : 'N') + '）'); } catch { }
      try { socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    if (!H264_ENABLED) {
      try { console.log('h264: [ws-deny] 清晰模式未启用（缺 bin/ffmpeg.exe 或配置关闭）'); } catch { }
      try { socket.write('HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    try { socket.setNoDelay(true); } catch { }
    h264Wss.handleUpgrade(req, socket, head, (ws) => { try { ws._socket.setNoDelay(true); } catch { } h264Wss.emit('connection', ws, req); });
  });
  if (__h264WsConnBound) return;
  __h264WsConnBound = true;
  h264Wss.on('connection', (ws, req) => {
    // 2026-11-23【连接自检】：probe=1 只回报当前状态、马上关闭。
    // **不加入 h264.clients / 不启动编码器 / 不触发重规划 / 不记 watchCid** —— 绝不影响正在看的观众。
    // 客户端点「连接自检」时用它测"握手能不能成、服务端编码器有没有 init"。
    try {
      const _pu = new URL(req && req.url ? req.url : '/', 'http://x');
      if (_pu.searchParams.get('probe') === '1') {
        const _ii = h264.initInfo || null;
        try {
          ws.send(JSON.stringify({
            type: 'probe', ok: true,
            running: !!h264.proc,
            encoder: (function () { try { return h264EncBackend(); } catch { return ''; } })(),
            hasInit: !!(_ii && _ii.codec),
            codec: (_ii && _ii.codec) || '',
            viewers: (h264.clients ? h264.clients.size : 0),
            dual: !!(h264.dualMode),
            status: H264_CODEC
          }));
        } catch { }
        try { ws.close(1000, 'probe'); } catch { }
        return;
      }
    } catch { }
    // 2026-11-17（两路）：客户端用 ?stream=2 声明要第二路（默认主路）
    try {
      const u = new URL(req && req.url ? req.url : '/', 'http://x');
      const s = Number(u.searchParams.get('stream'));
      ws.__stream = (s === 2) ? 2 : 1;
    } catch { ws.__stream = 1; }
    // 2026-11-17（第二路换档）：记下"这条连接是哪台设备"，第二路的档位要按**真正在看它的人**算，
    // 而不是按"24 小时内见过的最弱设备"（那是老逻辑，一台弱设备会把别人的第二路永久压低）。
    try { ws.__cid = String(new URL(req.url, 'http://x').searchParams.get('client') || '').slice(0, 40); } catch { ws.__cid = ''; }
    // 2026-11-18（收敛闭环·步2 的关键一环）：把"最近在看 WS 的是哪台设备"记下来。
    // 原来只有 RTC 侧车的 /rtc264/offer 会写 LAST_WATCH.client，而平板主路走 /ws-h264 →
    // LAST_WATCH.client 一直是空的 → devProfNoteOk('') 直接 return → 稳定/升档/上限修正全都不生效。
    try { if (ws.__cid) { h264.watchCid = ws.__cid; h264.watchAt = Date.now(); } } catch { }
    // 2026-11-23【超级兜底】记录每个 client 的重连次数：60 秒窗口内累计 ≥3 次 = 无限重连。
    // h264RescueTick 用它判"用户在反复断 / 一直连不上"，配合"无帧 8 秒"一起作为兜底证据。
    try {
      if (ws.__cid) {
        h264.rcCount = h264.rcCount || Object.create(null);
        const _r = h264.rcCount[ws.__cid] || { n: 0, at: 0 };
        _r.n = (Date.now() - (Number(_r.at) || 0) < 60000) ? ((Number(_r.n) || 0) + 1) : 1;
        _r.at = Date.now();
        h264.rcCount[ws.__cid] = _r;
        // 2026-11-23【审计修复·内存增长】：这张表只按 client id 增长，之前**从不清理**。
        // 客户设备多了会一直变大（虽然每条只有几十字节，但没边界的表迟早是隐患）。
        // 两道上限：①超过 10 分钟没更新的条目删掉；②条目数超过 200 时清掉最旧的。
        try {
          const _ks = Object.keys(h264.rcCount);
          if (_ks.length > 200) {
            const _cut = Date.now() - 10 * 60 * 1000;
            for (const _k of _ks) {
              const _v = h264.rcCount[_k];
              if (!_v || Number(_v.at) < _cut) { try { delete h264.rcCount[_k]; } catch { } }
            }
            const _ks2 = Object.keys(h264.rcCount);
            if (_ks2.length > 200) {
              _ks2.sort(function (a, b) { return (Number(h264.rcCount[a] && h264.rcCount[a].at) || 0) - (Number(h264.rcCount[b] && h264.rcCount[b].at) || 0); });
              for (let _i = 0; _i < _ks2.length - 200; _i++) { try { delete h264.rcCount[_ks2[_i]]; } catch { } }
            }
          }
        } catch { }
      }
    } catch { }
    h264.clients.add(ws);
    console.log('h264: viewer connected (' + h264.clients.size + ') stream=' + ws.__stream + ' dual=' + (h264.dualMode ? 1 : 0) + (ws.__cid ? (' client=' + ws.__cid.slice(0, 12)) : ''));
        // 2026-11-26【宽限期跟着"会话"走】：只在**第一个观众进来**时开窗，编码器中途重建不重新开窗
        // （否则中继链路上会永远处在"不压档"的宽限期里）。
        try {
          if (h264.clients.size === 1) {
            LINK_GRACE_UNTIL = Date.now() + LINK_GRACE_MS;
            h264.tierAdvancedAt = 0;   // 新会话：本场还没抬过档（会话结束的整场判定才能正常抬一次）
            console.log('h264: [link] 新会话开始 → 链路判定宽限 ' + Math.round(LINK_GRACE_MS / 1000) + ' 秒（等 Tailscale 从 DERP 升直连）');
          }
        } catch { }
        // 2026-11-24【连上就重查链路】：Tailscale 打洞常在接入后的 1~10 秒内完成，只在 30 秒定时器里查会让人一直看到中继
        // 2026-11-26：这三处以前全是空操作（force 参数没实现，见 peerLinkRefresh），现已生效。
        try { peerLinkRefresh(true); } catch { }
        try { setTimeout(function () { try { peerLinkRefresh(true); } catch { } }, 5000); } catch { }
        try { setTimeout(function () { try { peerLinkRefresh(true); } catch { } }, 15000); } catch { }
    // 2026-11-21：观众来了 -> 记心跳；没有活着的主人就认领它；并重新协商一次主路档位
    try {
      if (ws.__stream !== 2 && ws.__cid) {
        noteClientSeen(ws.__cid);
        if (!primaryOwnerAlive()) claimPrimary(ws.__cid);
      }
    } catch { }
    if (ws.__stream !== 2) setTimeout(() => { try { h264ReplanMain('viewer-join'); } catch { } }, 900);
    setTimeout(() => { try { h264SyncDualDemand(); } catch { } }, 50);
    // 第二路来了新观众 / 换了设备 → 重新算一次第二路档位（防抖，见 h264DualReplan）
    if (ws.__stream === 2) setTimeout(() => { try { h264DualReplan('stream2-join'); } catch { } }, 800);
    // 2026-11-21（「点重试 HEVC 一点反应都没有」的真根因）：
    // WS 通道的 codec 完全由**服务端**决定（h264Start 用 H264_WANT_CODEC），页面以前只清本地标记 +
    // 重连，**从来没把"我要 HEVC"告诉过服务端** → 服务端照样发 avc1，页面静默接受 → 用户看到的就是没反应。
    // 现在页面把想要的 codec 带在 URL 上（&codec=hevc）：
    //   · 唯一观众 → 当场切编码器（h264Ensure force），新 init 起来后统一广播给所有客户端；
    //   · 还有别人在看 / 配置固定 H.264 / 没有 HEVC 编码器 → 记下原因，随 init 的 why 告诉页面。
    let __wantHevc = false;
    try { __wantHevc = String(new URL(req && req.url ? req.url : '/', 'http://x').searchParams.get('codec') || '').toLowerCase() === 'hevc'; } catch { __wantHevc = false; }
    // 2026-11-27【手动入口不许被冷却挡住·审计 F11】
    // `codecSwitchFailAt`(10 分钟) 与 `autoHevcOffUntil`(2 小时) 都是给**自动重试**用的刹车；
    // 用户显式点「重试 HEVC」时必须能立刻再试一次，否则按钮等于没反应（现场就是这个观感）。
    // 区分方式：页面点按钮时带 `hevcRetry=1`（普通重连/自动重连不带）。
    // 限流 3 秒：按钮连点、或页面把它当普通重连反复带，都不会把冷却彻底废掉。
    let __manualHevc = false;
    try { __manualHevc = String(new URL(req && req.url ? req.url : '/', 'http://x').searchParams.get('hevcRetry') || '') === '1'; } catch { __manualHevc = false; }
    if (__manualHevc) {
      try {
        const _mNow = Date.now();
        if (!h264.manualRetryAt || _mNow - Number(h264.manualRetryAt) > 3000) {
          h264.manualRetryAt = _mNow;
          if (Number(h264.codecSwitchFailAt) > 0) {
            h264.codecSwitchFailAt = 0;
            try { console.log('h264: [codec] 用户手动重试 HEVC → 清除「切 HEVC 失败」的 10 分钟冷却'); } catch { }
          }
          if (Number(h264.autoHevcOffUntil) > 0) {
            h264.autoHevcOffUntil = 0;
            try { console.log('h264: [codec] 用户手动重试 HEVC → 清除自动启用冷却'); } catch { }
          }
          try { h264LogEvent('用户手动重试 HEVC（清除 codec/自动启用冷却）'); } catch { }
        }
      } catch { }
    }
    try { ws.__wantCodec = __wantHevc ? 'hevc' : 'h264'; } catch { }
    let __codecSwitch = false;
    // 2026-11-23【现场事故·反向兜底】：这台电脑 `硬解HEVC wc=0/hw=0`（没有硬件 HEVC 解码），
    // 但服务端主路在编 HEVC、第二路又因为"主路本身很小"没开 → 它没有可走的路，
    // 清晰模式永远黑屏，最后掉到 3fps 的流畅模式（客户实拍 HUD: WebRTC 流畅 1600x900 3fps 0.2M）。
    // 原来只有"要 HEVC 给不了"的处理，没有"只要 H.264 但主路是 HEVC"的处理。
    // 对称补上：唯一观众 + 主路在编 HEVC + 它只要 H.264 → 把主路切成 H.264（60 秒冷却，别来回切）。
    if (!__wantHevc && ws.__stream !== 2 && H264_CODEC !== 'h264') {
      let __why3 = '';
      let __others3 = 0;
      try {
        __others3 = Math.max(0, ((h264.clients && h264.clients.size) || 1) - 1)
          + (rtc264Status.sessions || 0)
          + ((typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0);
      } catch { __others3 = 0; }
      if (__others3 > 0) __why3 = 'others';
      // 2026-11-23【审查修复】：原来复用了 h264.tempH264At —— 那是 /h264-stream-pick 里
      // "http 客户端硬 H.264 切换"的 10 分钟冷却标记，共用会让两边互相误判（我这边一设，
      // stream-pick 就以为"刚切过"，10 分钟内不再给 http 客户端切 H.264）。改用独立字段。
      else if (h264.wsH264At && Date.now() - h264.wsH264At < 60000) __why3 = 'cooldown';
      else {
        h264.wsH264At = Date.now();
        h264.__h264Temporary = 1;
        H264_WANT_CODEC = 'h264';
        __codecSwitch = true;
        try { console.log('h264: WS 观众只能解 H.264（主路是 HEVC，唯一观众）→ 切主路'); } catch { }
        try { h264Ensure('h264', true); } catch { }
      }
      if (__why3) { try { console.log('h264: WS 观众只能 H.264，但不切（' + __why3 + '）→ 保持 ' + H264_CODEC); } catch { } }
    }
    if (__wantHevc && ws.__stream !== 2 && H264_CODEC !== 'hevc') {
      let __why2 = '';
      let __others2 = 0;
      try {
        // 2026-11-24【真机问题：wsHevc=1 却一直 H.264】：h264.clients 里留着**已关闭的僵尸 socket**
        // （刷新/切后台后未及时回收）→ 被算成"其他观众"，切 HEVC 永远被 others 挡住。
        try { for (const _w of h264.clients) { if (!_w || _w.readyState !== 1) h264.clients.delete(_w); } } catch { }
        // 2026-11-24【按"客户端"而不是"连接"计数】：同一台手机可能同时开 2 条 WS（主路/第二路/重连残留），
        // 按连接数会当成"别的观众"→ HEVC 永远切不了（实测 viewers=2 但只有一台手机）。
        let __liveOthers = 0;
        try {
          const _cids = new Set();
          for (const _w of h264.clients) {
            if (!_w || _w.readyState !== 1) continue;
            const _c = String(_w.__cid || '');
            _cids.add(_c || ('sock-' + String(_w.__sid || _w.__id || Math.random().toString(36).slice(2, 8))));
          }
          const _self = String(ws.__cid || '');
          if (_self) _cids.delete(_self);
          __liveOthers = _cids.size;
        } catch { __liveOthers = 0; }
        __others2 = __liveOthers
          + (rtc264Status.sessions || 0)
          + ((typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0);
      } catch { __others2 = 0; }
      if (H264_CODEC_CFG !== 'hevc') __why2 = 'config-h264';
      else if (!HEVC_AVAIL) __why2 = 'no-hevc';
      else if (h264.codecSwitchFailAt && Date.now() - h264.codecSwitchFailAt < 600000) __why2 = 'encoder-h264';
      else if (__others2 > 0) __why2 = 'others';
      if (__why2) {
        h264.codecSwitchWhy = __why2;
        try { console.log('h264: WS 观众要 HEVC，但切不了（' + __why2 + '，其他观众 ' + __others2 + '）→ 保持 ' + H264_CODEC); } catch { }
      } else {
        h264.codecSwitchWhy = '';
        h264.codecSwitchTried = true;
        H264_WANT_CODEC = 'hevc';
        // 2026-11-27【手动入口】：用户显式点「重试 HEVC」= 人要再试一次 —— 必须能清掉
        // "自动启用失败"的冷却（否则那个判死没有任何手动恢复路径，违反 AGENTS §0-5 第④问）。
        try {
          if (Number(h264.autoHevcOffUntil) > Date.now()) {
            try { console.log('h264: [codec] 用户手动重试 HEVC → 清除自动启用冷却（原剩 ' + Math.round((h264.autoHevcOffUntil - Date.now()) / 60000) + ' 分钟）'); } catch { }
            h264.autoHevcOffUntil = 0;
          }
          // 重新测量一次（把"上次没通过"的记忆也清掉，让这一轮重新判定）
          h264.autoHevc = { promotedAt: Date.now(), tested: false, running: false, at: 0, f0: 0, accMs: 0, accFrames: 0, lastFrames: 0, lastAt: 0, restarts: 0 };
        } catch { }
        __codecSwitch = true;
        try { console.log('h264: WS 观众要 HEVC（唯一观众）→ 切编码器（当前 ' + H264_CODEC + '），新 init 起来后统一广播'); } catch { }
        try { h264Ensure('hevc', true); } catch { }
      }
    }
    // 切 codec 时**不能**在这里发旧 init（那是 avc1，页面立刻按 H.264 配置，又"看起来没反应"）；
    // 新 init 会在编码器起来、解析出 moov 后广播给所有已连接客户端（见 h264ParseMoov 那几处）。
    if (!__codecSwitch) { h264Start(); h264SendInit(ws); }
    else {
      // 2026-11-23【现场事故修复】：切 HEVC 时故意不发旧 init，靠"新 init 起来后广播"。
      // 但如果这台机器**根本切不了**（例如 nativeEncoder=false / mf 未开 / 编码器起不来），
      // 就永远不会有新 init → 客户端一直停在"连接中 解码中…"（客户实拍就是这个画面）。
      // 兜底：3 秒后本连接还没有可用 init，就把**当前**的 init 补发过去（有什么给什么，
      // 页面的 h264-init 处理会按 m.codec 自动切 avc1/hevc，所以发 h264 也能正常出画面）。
      setTimeout(function () {
        try {
          if (!ws || ws.readyState !== 1) return;
          if (ws.__gotInit) return;                       // 新 init 已经广播到了
          if (!(h264.initInfo && h264.initInfo.codec)) return;
          try { h264Start(); } catch { }
          try { h264SendInit(ws); } catch { }
          try { console.log('h264: [codec-switch-fallback] 3 秒内没切成功，补发当前 init（' + h264.initInfo.codec + '）给 client=' + String(ws.__cid || '-').slice(0, 12)); } catch { }
        } catch { }
      }, 3000);
    }
    // 2026-11-17（N2/N3）：原生编码器 → 新观众连入时**立刻要一个 IDR**，
    // 不用等 0.5 秒的周期关键帧（否则新设备连上要黑半秒）。
    try {
      // 2026-11-17（两路）：只要自己那一路的 IDR，别让另一路也跟着吐关键帧（省码率）
      if (h264.proc && h264.proc.__native && h264.proc.stdin) {
        h264.proc.stdin.write('{"key":' + (h264.dualMode && ws.__stream === 2 ? 2 : 1) + '}\n');
      }
    } catch { }
    // 2026-11-17（输入延迟阶段 0）：**把输入放进这条已经建立的 WebSocket**。
    // 为什么不走 HTTP：现在每个输入批次都是一次 /input POST —— 手机上每次要付
    // HTTP 头 + 请求往返；走 tailnet/弱网时还要吃 TCP 慢启动与队头阻塞。
    // 这条 WS 本来就为视频建立了、一直开着，客户端往上发一帧 JSON 就能注入，
    // 没有请求往返、没有额外连接、也没有 HTTP 头开销。
    // 协议：客户端发文本帧 {"t":"in","ev":[{...}]}（ev 直接是原来 /input 的事件对象）。
    // 保留 /input HTTP 通道做兜底（老页面 / RTC 路径 / WS 没起来时）。
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      try {
        const s = String(data);
        if (s.indexOf('"in"') < 0) return;
        const m = JSON.parse(s);
        if (!m || m.t !== 'in') return;
        const evs = Array.isArray(m.ev) ? m.ev : [];
        const __bw = ++INPUT_BATCH;
        touchProbeMark();
        for (const ev of evs) { try { input.send(ev); } catch (e) { } inputNote(ev, 'ws', __bw); try { if (ev && ev.t === 'key') INPUT_STATS.key++; else if (ev && ev.t === 'mm') INPUT_STATS.mm++; else if (ev && ev.t === 'move') INPUT_STATS.move++; } catch (e2) { } }
        INPUT_STATS.ws += evs.length;
      } catch (e) { }
    });
    ws.on('close', () => {
      h264.clients.delete(ws);
      console.log('h264: viewer closed (' + h264.clients.size + ')');
      // 2026-11-21（重连风暴熔断）：数一下这台设备多久重连一次。
      // 现场教训：页面记住了一个它跑不动的档位（比如 2560），每次连上就解不动 → 掉 → 重连 → 再要 2560，
      // 单靠"服务端不许改档位"是治不住的，必须由服务端强制降一档并**临时禁升**。
      try {
          if (ws.__stream !== 2 && ws.__cid) {
          const _c = String(ws.__cid).slice(0, 40);
          const _now = Date.now();
          h264.reconn = h264.reconn || {};
          const _arr = (h264.reconn[_c] || []).filter(function (x) { return _now - x < LOOPBREAK_WINDOW_MS; });
          _arr.push(_now);
          h264.reconn[_c] = _arr;
          if (_arr.length >= LOOPBREAK_MAX) {
            h264.reconn[_c] = [];                       // 判完清零，避免连续触发
            const LADDER = [2560, 2368, 2048, 1920, 1600, 1440, 1280];
            const _curW = Number(H264_W) || 0;
            let _next = 0;
            for (const _w of LADDER) { if (_w < _curW) { _next = _w; break; } }
            if (_next > 0) {
              h264.loopBan = h264.loopBan || {};
              h264.loopBan[_c] = { w: _next, until: _now + LOOPBREAK_BAN_MS };   // 见 LOOPBREAK_BAN_MS
              try {
                const _p3 = DEVPROF[_c];
                if (_p3) {
                  if (_p3.cap) _p3.cap.w = Math.min(Number(_p3.cap.w) || _next, _next);
                  if (_p3.lastCap) _p3.lastCap.w = Math.min(Number(_p3.lastCap.w) || _next, _next);
                  _p3.step = Math.min(DEVPROF_PLAN.length - 1, (Number(_p3.step) || 0) + 1);
                  _p3.lastStepAt = _now;
                }
              } catch { }
              try {
                console.log('h264: [loopbreaker] ' + _c.slice(0, 12) + ' ' + LOOPBREAK_WIN_S + ' 秒内重连 ' + _arr.length
                  + ' 次（阈值 ' + LOOPBREAK_MAX + '）→ 强制降到 ' + _next + ' 宽（' + LOOPBREAK_BAN_S + ' 秒内不许再升，稳定 60 秒会提前解除）');
              } catch { }
              try { h264ForceRestart('loopbreaker'); } catch { }
            }
          }
        }
      } catch { }
      // 2026-11-21：**不要在这里立刻释放主人**。短暂断线（页面重连/切网/息屏）一释放，
      // 另一台设备的自动请求就会在缝隙里改主路（实测就是这么把 1920 改成 1496 的）。
      // 交给心跳租约（30 秒）+ 10 秒巡检：真闲置了会自动交棒，不会一直霸占。
      if (ws.__stream !== 2) setTimeout(() => { try { h264ReplanMain('viewer-leave'); } catch { } }, 900);
      // 2026-11-17（第二路换档）：走的人可能是第二路唯一的观众 → 剩下的观众可能吃得起更高档
      if (ws.__stream === 2) setTimeout(() => { try { h264DualReplan('stream2-leave'); } catch { } }, 800);
      // 2026-11-19：主路观众走了 → 之前为"不打扰主路"而推迟的第二路换档可以补上了
      if (ws.__stream !== 2) setTimeout(() => { try { h264DualApplyPending('stream1-leave'); } catch { } }, 900);
      // 2026-11-17（两路）：走的人可能是第二路唯一的观众 → 让它暂停编码
      setTimeout(() => { try { h264SyncDualDemand(); } catch { } }, 50);
      if (h264.clients.size === 0) {
        // 2026-11-26：会话结束 → 宽限期作废（下一个观众进来重新开窗）
        try { LINK_GRACE_UNTIL = 0; } catch { }
        h264.stopTimer = setTimeout(() => { if (!h264AnyViewer()) h264Stop(); }, 15000);
      }
    });
    ws.on('error', () => { });
  });
}


// 2026-11-17（输入延迟）：**常驻输入 WebSocket**。
// 背景：原来只有清晰模式（WS 视频）才顺手复用 /ws-h264 发输入；一旦回落到 WebRTC264 或低频画面，
// 每个输入批次都变成一次 /input POST —— 手机上要付一次完整的 HTTP 往返 + 请求头，
// 弱网还要吃 TCP 队头阻塞，手感就是"不跟手"。这条通道专门跑输入，任何画面模式都常开。
const inputWss = new WebSocketServer({ noServer: true });
let __inputWsConnBound = false;
function attachInputWs(server, key) {
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { try { socket.destroy(); } catch { } return; }
    if (url.pathname !== '/ws-input') return;
    if (!sourceAllowed(req) || !authorized(req, url)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    try { socket.setNoDelay(true); } catch { }
    // 2026-11-17（活跃设备优先）：把 client 挂到 socket 上，后面判断"谁在真正操作"用。
    try { req.__cid = String(url.searchParams.get('client') || '').slice(0, 40); } catch { }
    inputWss.handleUpgrade(req, socket, head, (ws) => { try { ws._socket.setNoDelay(true); } catch { } try { ws.__cid = req.__cid || ''; } catch { } inputWss.emit('connection', ws, req); });
  });
  if (__inputWsConnBound) return;
  __inputWsConnBound = true;
  inputWss.on('connection', (ws) => {
    console.log('input: ws connected');
    try { ws.send(JSON.stringify({ t: 'ready' })); } catch { }
    ws.on('message', (data) => {
      try {
        const m = JSON.parse(String(data));
        if (!m) return;
        // 心跳/测速：原样回一个 pong（页面据此量 WS 往返）
        if (m.t === 'ping') { try { ws.send(JSON.stringify({ t: 'pong', n: m.n | 0 })); } catch { } return; }
        const evs = Array.isArray(m.ev) ? m.ev : (m.t ? [m] : []);
        if (!evs.length) return;
        const __b = ++INPUT_BATCH;
        touchProbeMark();
        // 2026-11-17（活跃设备优先）：谁在这台设备上操作，谁就该拿到主流的高档位。
        try { if (ws.__cid) { h264.activeCid = ws.__cid; h264.activeAt = Date.now(); } } catch { }
    // 2026-11-21：正在操作的设备优先当主人 —— 用户在那台上点/划，主路就该按它的档位跑
    // 2026-11-21（用户批准 C7）：加 10 秒冷却 —— 游戏里持续转视角会不断触发接管，
    // 两台设备同时玩时会互相抢主人（每次抢都要重设档位 → 画面抖）。10 秒内只接管一次。
    try {
      if (ws.__cid && ws.__stream !== 2 && PRIMARY_OWNER.client !== ws.__cid) {
        const _nowT = Date.now();
        if (!h264.__claimCoolAt || _nowT - h264.__claimCoolAt > 10000) {
          h264.__claimCoolAt = _nowT;
          claimPrimary(ws.__cid);
          setTimeout(() => { try { h264ReplanMain('touch-takeover'); } catch { } }, 600);
        }
      }
    } catch { }
        for (const ev of evs) { try { input.send(ev); } catch (e) { } inputNote(ev, 'ws', __b); try { if (ev && ev.t === 'key') INPUT_STATS.key++; else if (ev && ev.t === 'mm') INPUT_STATS.mm++; else if (ev && ev.t === 'move') INPUT_STATS.move++; } catch (e2) { } }
        INPUT_STATS.ws += evs.length;
      } catch { }
    });
    ws.on('close', () => { console.log('input: ws closed'); });
    ws.on('error', () => { });
  });
}

// ---- 注入被前台高权限窗口挡住（UIPI）时的自愈 ----
// input.exe 自己会先试 SwitchToThisWindow；在某些进程上下文里这招会被前台锁拒，所以再从
// PowerShell 侧补一枪（实测 PowerShell 调的 SwitchToThisWindow 能稳定把前台踢回桌面）。
let lastBlockedSeen = 0;
let lastUnblockAt = 0;
function shellUnblock() {
  if (Date.now() - lastUnblockAt < 3000) return;
  lastUnblockAt = Date.now();
  const ps = [
    'Add-Type @"',
    'using System;using System.Runtime.InteropServices;',
    'public class DshFg{',
    '[DllImport("user32.dll")] public static extern IntPtr GetShellWindow();',
    '[DllImport("user32.dll")] public static extern void SwitchToThisWindow(IntPtr h,bool alt);',
    '[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '[DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h,System.Text.StringBuilder s,int n);',
    'public static string Fg(){IntPtr h=GetForegroundWindow();var s=new System.Text.StringBuilder(160);GetWindowText(h,s,160);return s.ToString();}',
    '}',
    '"@',
    '$b=[DshFg]::Fg();',
    '[DshFg]::SwitchToThisWindow([DshFg]::GetShellWindow(),$true);',
    'Start-Sleep -Milliseconds 250;',
    '"unblock: [" + $b + "] -> [" + [DshFg]::Fg() + "]"',
  ].join('\n');
  try {
    const p = spawn('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], { windowsHide: true, stdio: 'ignore', detached: true });
    p.unref();
    console.log('unblock: powershell switch requested');
  } catch (e) {
    console.log('unblock: spawn failed ' + (e.code || e.message));
  }
}

// 自动自愈：有画面客户端在线、且 injector 报告的 blocked 数在涨，就自动抢前台
setInterval(() => {
  const st = input.status();
  if (!st.blocked) return;
  if (st.ageMs > 15000) return;          // 老数据，忽略
  if (st.blocked === lastBlockedSeen) return;
  lastBlockedSeen = st.blocked;
  if (wanted() > 0) shellUnblock();
}, 1000).unref?.();

// ---- 清晰(MJPEG)模式下的声音：PCM 直接走 WebSocket，浏览器用 AudioWorklet 播放 ----
// WebRTC 那条音频轨只在「流畅」模式存在，清晰模式没有 <video>，所以单独开一条路。
const audioClients = new Set();
const audioWss = new WebSocketServer({ noServer: true });
// 2026-11-17（爆音排查）：被发送侧丢掉的音频块数（进 /h264-status 的 audioDropChunks）
let audioDropChunks = 0;

function audioPush(pcm) {
  if (!audioClients.size) return;
  for (const ws of audioClients) {
    if (ws.readyState !== 1) continue;
    // 2026-11-17（爆音）：原来是 256KB ≈ 1.37 秒音频 —— 触发时一次性丢掉 1.37 秒，
    // 听感就是一声很响的"咔"。降到 64KB（≈340ms）后它只在真卡住时才动。
    if (ws.bufferedAmount > 64 * 1024) {
      audioDropChunks++;
      // 2026-11-18（爆音修复·用户实测"偶尔爆音、像堆在一起"）：
      // 丢块时**必须主动告诉客户端"时间轴跳了"**。原来只是 `continue`（静默丢）：
      //   · 客户端以为音频是连续的，会一直按顺序播 → 永久音画不同步；
      //   · 它自己攒着的旧数据又会被连续欠载吃掉 → 听感就是"连续咔哒 / 堆在一起"。
      // 现在：累计丢掉多少毫秒，每 200ms 最多通知一次，客户端收到后把缓冲清到最新
      //（worklet 的 `reset` / 页面的 `pcmReset`），代价变成"一次短暂静音"。
      ws.__dropMs = (Number(ws.__dropMs) || 0) + 10;      // 每块 = 10ms
      const _now = Date.now();
      if (!ws.__dropNoteAt || _now - Number(ws.__dropNoteAt) > 200) {
        try { ws.send(JSON.stringify({ type: 'audio-skip', ms: ws.__dropMs })); } catch { }
        ws.__dropNoteAt = _now;
        ws.__dropMs = 0;
      }
      continue;
    }
    // 恢复正常：还剩没通知完的丢块，先补一条再继续发 PCM（避免客户端漏掉这次跳变）
    if (Number(ws.__dropMs) > 0) {
      try { ws.send(JSON.stringify({ type: 'audio-skip', ms: ws.__dropMs })); } catch { }
      ws.__dropMs = 0;
    }
    try { ws.send(pcm, { binary: true }); } catch { }
  }
}

// ---- 可选组件下载（Sunshine MSI，GPL-3.0 独立程序）------------------------
let sunshineJob = { phase: 'idle', received: 0, total: 0, error: '', startedAt: 0 };

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    const st = createReadStream(file);
    st.on('data', (d) => h.update(d));
    st.on('end', () => resolve(h.digest('hex')));
    st.on('error', reject);
  });
}

function saveStreamToFile(stream, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const out = createWriteStream(dest);
    let got = 0;
    stream.on('data', (d) => { got += d.length; try { onProgress(got); } catch { } });
    stream.on('error', reject);
    out.on('error', reject);
    out.on('finish', () => resolve(got));
    stream.pipe(out);
  });
}

function fetchToFileOnce(url, dest, onProgress, redirects) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(e); return; }
    if (u.protocol === 'file:') {
      // 本地文件（真机验证/离线安装用）
      try {
        const src = fileURLToPath(u);
        const total = statSync(src).size;
        resolve(saveStreamToFile(createReadStream(src), dest, (n) => onProgress(n, total)));
      } catch (e) { reject(e); }
      return;
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { reject(new Error('不支持的下载协议：' + u.protocol)); return; }
    const mod = u.protocol === 'https:' ? https : http;
    mod.get(u, (r) => {
      if (r.statusCode >= 300 && r.statusCode < 400 && r.headers.location && (redirects || 0) < 3) {
        r.resume();
        resolve(fetchToFileOnce(new URL(r.headers.location, u).toString(), dest, onProgress, (redirects || 0) + 1));
        return;
      }
      if (r.statusCode !== 200) { r.resume(); reject(new Error('下载失败 HTTP ' + r.statusCode)); return; }
      const total = Number(r.headers['content-length']) || 0;
      resolve(saveStreamToFile(r, dest, (n) => onProgress(n, total)));
    }).on('error', reject);
  });
}

// 2026-11-08：用安装包自带的 MSI 本地安装（不需要网络；用户要求"没装 Sunshine 时可以选安装"）。
async function installSunshineLocalMsi(msiPath) {
  const msi = msiPath || join(HERE, 'Sunshine-Windows-AMD64-installer.msi');
  if (!fileExists(msi)) throw new Error('安装包没带高性能组件（缺少 Sunshine-Windows-AMD64-installer.msi）');
  sunshineJob = { phase: 'installing', received: 0, total: 0, error: '', startedAt: Date.now() };
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const integ = join(HERE, 'sunshine-integration.ps1');
  if (!fileExists(integ)) throw new Error('缺少 sunshine-integration.ps1');
  const runner = join(HERE, 'sunshine-install-run.ps1');
  const lines = [
    '$ErrorActionPreference = "Continue"',
    'Start-Process powershell -Verb RunAs -ArgumentList @(',
    '  "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ' + JSON.stringify(integ) + ',',
    '  "-Action", "install", "-MsiPath", ' + JSON.stringify(msi) + ',',
    '  "-AppDir", ' + JSON.stringify(HERE) + ', "-Quiet"',
    ') | Out-Null'
  ];
  writeFileSync(runner, lines.join('\r\n'), 'utf8');
  await new Promise((resolve) => {
    const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner], { stdio: 'ignore', windowsHide: true });
    child.on('exit', resolve);
    child.on('error', resolve);
  });
  for (let i = 0; i < 90; i++) {
    if (fileExists(SUNSHINE_EXE)) { sunshineJob.phase = 'done'; return; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('安装没有完成（可能没点管理员授权，或安装器报错）');
}
async function downloadAndInstallSunshine() {
  const urls = Array.isArray(sunshineComp.urls) ? sunshineComp.urls.filter(Boolean) : [];
  const dest = join(HERE, 'sunshine-setup.msi');
  let lastErr = null;
  let got = 0;
  for (const u of urls) {
    try {
      sunshineJob.received = 0;
      sunshineJob.total = Number(sunshineComp.sizeBytes) || 0;
      got = await fetchToFileOnce(u, dest, (n, total) => {
        sunshineJob.received = n;
        if (total) sunshineJob.total = total;
      }, 0);
      lastErr = null;
      break;
    } catch (e) { lastErr = e; }
  }
  if (lastErr) throw lastErr;
  if (sunshineComp.sizeBytes && got !== Number(sunshineComp.sizeBytes)) throw new Error('组件大小不对：' + got + ' / ' + sunshineComp.sizeBytes);
  if (sunshineComp.sha256) {
    const h = await sha256File(dest);
    if (h.toLowerCase() !== String(sunshineComp.sha256).toLowerCase()) throw new Error('SHA256 校验失败');
  }
  sunshineJob.received = got;
  if (process.env.PA_COMPONENT_SKIP_INSTALL === '1') { sunshineJob.phase = 'ready'; return; }
  sunshineJob.phase = 'installing';
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const integ = join(HERE, 'sunshine-integration.ps1');
  if (!fileExists(integ)) throw new Error('缺少 sunshine-integration.ps1');
  const runner = join(HERE, 'sunshine-install-run.ps1');
  const lines = [
    '$ErrorActionPreference = "Continue"',
    'Start-Process powershell -Verb RunAs -ArgumentList @(',
    '  "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ' + JSON.stringify(integ) + ',',
    '  "-Action", "install", "-MsiPath", ' + JSON.stringify(dest) + ',',
    '  "-AppDir", ' + JSON.stringify(HERE) + ', "-Quiet"',
    ') | Out-Null'
  ];
  writeFileSync(runner, lines.join('\r\n'), 'utf8');
  await new Promise((resolve) => {
    const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner], { stdio: 'ignore', windowsHide: true });
    child.on('exit', resolve);
    child.on('error', resolve);
  });
  // 安装器是提权后异步跑的：这里最多等 3 分钟看 exe 出现
  for (let i = 0; i < 90; i++) {
    if (fileExists(SUNSHINE_EXE)) { sunshineJob.phase = 'done'; return; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error('安装没有完成（可能没点管理员授权，或安装器报错）');
}
// ---- 高性能模式初始化/修复（已装 Sunshine 但没凭据时用；会弹 UAC）----------------
let sunshineInitJob = { phase: 'idle', error: '', startedAt: 0 };
async function runSunshineInit() {
  if (sunshineInitJob.phase === 'running') return sunshineInitJob;
  sunshineInitJob = { phase: 'running', error: '', startedAt: Date.now() };
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const integ = join(HERE, 'sunshine-integration.ps1');
  if (!fileExists(integ)) { sunshineInitJob = { phase: 'error', error: '缺少 sunshine-integration.ps1', startedAt: Date.now() }; return sunshineInitJob; }
  const wrap = join(HERE, 'sunshine-init-wrap.ps1');
  const runner = join(HERE, 'sunshine-init-run.ps1');
  const log = join(HERE, 'sunshine-init.log');
  const tailLog = () => { try { const s = readFileSync(log, 'utf8'); return s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(-4).join(' | '); } catch { return ''; } };
  try { unlinkSync(log); } catch { }
  try {
    writeFileSync(wrap, [
      '$ErrorActionPreference = "Continue"',
      '& \'' + integ + '\' -Action install -AppDir \'' + HERE + '\' *> \'' + log + '\'',
      'exit $LASTEXITCODE'
    ].join('\r\n'), 'utf8');
    writeFileSync(runner, [
      '$ErrorActionPreference = "Continue"',
      'Start-Process powershell -Verb RunAs -Wait -ArgumentList @("-NoProfile","-ExecutionPolicy","Bypass","-File",\'' + wrap + '\') | Out-Null'
    ].join('\r\n'), 'utf8');
  } catch (e) {
    sunshineInitJob = { phase: 'error', error: String(e.message || e), startedAt: Date.now() };
    return sunshineInitJob;
  }
  await new Promise((resolve) => {
    const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner], { stdio: 'ignore', windowsHide: true });
    child.on('exit', resolve);
    child.on('error', resolve);
  });
  // 凭据文件出现就算完成（配置/重启那步失败不影响配对）
  for (let i = 0; i < 45; i++) {
    if (fileExists(SUNSHINE_CRED_FILE)) { sunshineInitJob = { phase: 'done', error: '', startedAt: sunshineInitJob.startedAt }; return sunshineInitJob; }
    await new Promise((r) => setTimeout(r, 2000));
  }
  const t = tailLog();
  sunshineInitJob = { phase: 'error', error: '初始化没完成' + (t ? ('：' + t) : '（可能没点管理员授权）'), log: t, startedAt: sunshineInitJob.startedAt };
  return sunshineInitJob;
}
// ---- 高性能模式凭据修复（2026-11-08）：配对报 HTTP 401 时的一键自救 --------------
// 401 = 我们文件里的 Basic 凭据和 Sunshine 自己存的不一致（换过密码/重装过/状态被重置）。
// sunshine-integration.ps1 -Action credentials 会先用现有凭据读 /api/config 验证，
// 不通就重新生成一对并写回文件（需要管理员重启 Sunshine，所以走 UAC 包装脚本）。
let sunshineFixJob = { phase: 'idle', error: '', startedAt: 0, at: 0 };
async function runSunshineCredFix() {
  if (sunshineFixJob.phase === 'running') return sunshineFixJob;
  sunshineFixJob = { phase: 'running', error: '', startedAt: Date.now(), at: Date.now() };
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const integ = join(HERE, 'sunshine-integration.ps1');
  if (!fileExists(integ)) { sunshineFixJob = { phase: 'error', error: '缺少 sunshine-integration.ps1', startedAt: Date.now(), at: Date.now() }; return sunshineFixJob; }
  const wrap = join(HERE, 'sunshine-fix-wrap.ps1');
  const runner = join(HERE, 'sunshine-fix-run.ps1');
  const log = join(HERE, 'sunshine-fix.log');
  const tailLog = () => { try { const s = readFileSync(log, 'utf8'); return s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean).slice(-4).join(' | '); } catch { return ''; } };
  try { unlinkSync(log); } catch { }
  try {
    writeFileSync(wrap, [
      '$ErrorActionPreference = "Continue"',
      '& \'' + integ + '\' -Action credentials -AppDir \'' + HERE + '\' *> \'' + log + '\'',
      'exit $LASTEXITCODE'
    ].join('\r\n'), 'utf8');
    writeFileSync(runner, [
      '$ErrorActionPreference = "Continue"',
      'Start-Process powershell -Verb RunAs -Wait -ArgumentList @("-NoProfile","-ExecutionPolicy","Bypass","-File",\'' + wrap + '\') | Out-Null'
    ].join('\r\n'), 'utf8');
  } catch (e) {
    sunshineFixJob = { phase: 'error', error: String(e.message || e), startedAt: Date.now(), at: Date.now() };
    return sunshineFixJob;
  }
  await new Promise((resolve) => {
    const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', runner], { stdio: 'ignore', windowsHide: true });
    child.on('exit', resolve);
    child.on('error', resolve);
    setTimeout(resolve, 60000);   // 别让 Job 永久 running（UAC 没人点的时候）
  });
  // 用新的凭据验证一次：/api/config 通 = 修好了
  for (let i = 0; i < 12; i++) {
    const chk = await sunshineApiOnce('GET', '/api/config', null, 6000);
    if (chk && chk.ok) {
      sunshineProxyLog('凭据修复：验证通过（/api/config 200）');
      sunshineFixJob = { phase: 'done', error: '', startedAt: sunshineFixJob.startedAt, at: Date.now() };
      return sunshineFixJob;
    }
    await new Promise((r) => setTimeout(r, 2500));
  }
  const t = tailLog();
  sunshineProxyLog('凭据修复：仍未通过 ' + (t || '（无日志）'));
  sunshineFixJob = { phase: 'error', error: '修复没成功' + (t ? ('：' + t) : '（可能需要你在弹出的管理员授权里点「是」）'), log: t, startedAt: sunshineFixJob.startedAt, at: Date.now() };
  return sunshineFixJob;
}
// ---- 实验版 E1（2026-11-07）：/ws-exp -------------------------------------
// 只推"电脑上真实光标的位置和形状"，给手机端本地画一个光标用。
// 为什么需要它：采集是 ddagrab=draw_mouse=0，光标从视频里被剥掉了；手机端本来
// 只有一个跟着手指走的黄点，所以"电脑上现在光标在哪、是什么形状"完全看不到。
//
// 独立通道是刻意的：不碰 /ws-h264、/rtc、/ws-audio 里任何一行，出问题只会
// 让光标不显示，画面和输入照常。
const EXP_TICK_MS = 8;           // 2026-11-22 深夜：注入器改成 250Hz 主动推坐标（PA_CURSOR_PUSH_MS=4），
                                 // 这里 8ms 转发（125Hz）已高于屏幕刷新，足够顺；再快只是浪费带宽。
          // 30Hz：光标本体也就 125Hz 更新，30Hz + 客户端平滑已经看不出台阶
const EXP_OCR_PORT = 8777;       // 常驻 Python OCR 服务（app/exp/ocr/ocr_server.py）

// E2：OCR 服务按需自动拉起 —— 用户不需要手动开一个黑窗口。
// 先探测端口；不通就 detached spawn（本进程重启也不会带走它，下次探测到已就绪直接复用）。
let ocrProc = null;
let ocrPending = null;
let ocrFailedAt = 0;

async function ocrPing(ms = 800) {
  try {
    const r = await fetch('http://127.0.0.1:' + EXP_OCR_PORT + '/health', { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch { return false; }
}

function findPython() {
  // 1) product.config.json 的 runtime.pythonPath 明确写了就用它
  try {
    const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, ''));
    const p = c && c.runtime && c.runtime.pythonPath;
    if (p && existsSync(p)) return [p];
  } catch { }
  // 2) 默认用 py 启动器锁 3.12 —— 3.14 的 onnxruntime wheel 支持不稳，别用
  return ['py', '-3.12'];
}

async function ensureOcr() {
  if (await ocrPing()) return true;
  if (Date.now() - ocrFailedAt < 20000) return false;    // 刚失败过，别每次请求都重试
  if (ocrPending) { try { await ocrPending; } catch { } return ocrPing(); }
  ocrPending = (async () => {
    const script = join(HERE, 'exp', 'ocr', 'ocr_server.py');
    if (!existsSync(script)) throw new Error('找不到 ' + script);
    const cmd = findPython();
    const logPath = join(HERE, 'exp-ocr.log');
    let fd = -1;
    try {
      fd = openSync(logPath, 'a');
      ocrProc = spawn(cmd[0], cmd.slice(1).concat([script, String(EXP_OCR_PORT)]), {
        detached: true,
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        cwd: HERE,
      });
      ocrProc.unref();
    } catch (e) {
      throw new Error('拉起 OCR 失败: ' + (e && e.message || e));
    } finally {
      if (fd >= 0) { try { closeSync(fd); } catch { } }
    }
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await ocrPing()) { console.log('exp: OCR 服务已就绪'); return true; }
    }
    throw new Error('等了 20 秒还没就绪，看 exp-ocr.log');
  })();
  try { return await ocrPending; }
  catch (e) { ocrFailedAt = Date.now(); console.log('exp: ' + (e && e.message || e)); return false; }
  finally { ocrPending = null; }
}

// ---- 产品配置 / 双轨（profile）------------------------------------------
// 现读现用（启动时的 productConfig 是快照，改配置不会刷新）：改完下一次握手/请求就生效。
function liveConfig() {
  try {
    return JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')) || {};
  } catch { return {}; }
}

// 双轨：selfuse = 我的自用版（可带实验/半成品）；release = 发布给客户的版本（不挂实验层）。
// 缺省按自用处理，保证换版本、配置残缺时不崩。
function isSelfUse() {
  const c = liveConfig();
  return !c.profile || c.profile === 'selfuse';
}

// 正式功能开关（features.*）。realCursor 缺省开，只有显式 false 才关。
function featureOn(name) {
  const f = (liveConfig().features) || {};
  if (name === 'realCursor') return f.realCursor !== false;
  return f[name] === true;
}

// 实验开关（experiments.*）。发布版一律当空：半成品不许跟客户。
function expConfig() {
  if (!isSelfUse()) return {};
  return (liveConfig().experiments) || {};
}

// 2026-11-17：同上（wireServer 3 次 → 单例 wss 挂 3 个 connection）。
let __expWsConnBound = false;
function attachExpWs(server, key) {
  const wss = new WebSocketServer({ noServer: true });
  const clients = new Set();
  let timer = null;
  let lastSent = '';

  let lastSentShape = '';

  const tick = () => {
    if (!clients.size) return;
    let c;
    // 2026-11-22 深夜（真凶）：原来**每个 tick 都 requestCursorImage()** → input.exe 每帧清 PNG 缓存
    // 重新编码 → 光标回传被拖到 ~45Hz（实测），页面上就是「跳一下、慢慢滑」。
    // 现在只在新客户端/形状变化时要求位图；平时只取坐标，回传能跑满 125Hz。
    try {
      c = input.cursor();
      if (c && (c.s || 'arrow') !== lastSentShape) {
        lastSentShape = (c.s || 'arrow');
        if (input.requestCursorImage) input.requestCursorImage();
      }
    } catch { return; }
    if (!c || !(c.x >= 0)) return;
    // injector 断了/没回过：别把上一个位置一直画在那里
    if (!c.at || Date.now() - c.at > 1500) return;
    const msg = JSON.stringify({ t: 'cur', x: c.x, y: c.y, s: c.s || 'arrow', v: c.v === 0 ? 0 : 1, cw: c.cw || 0, ch: c.ch || 0, chx: c.chx || 0, chy: c.chy || 0, img: c.img || '' });
    if (msg === lastSent) return;                 // 屏幕没动：不占带宽
    lastSent = msg;
    // 2026-11-22 深夜（抗压）：光标是**绝对位置**，所以拥塞时跳过中间帧不会"错位"，
    // 只会临时少几帧；每条连接超 48KB 积压就直接跳过，别和视频抢带宽。
    for (const ws of clients) {
      try {
        if (ws.readyState !== 1) continue;
        if (ws.bufferedAmount > 48 * 1024) { ws.__curSkip = (ws.__curSkip || 0) + 1; continue; }
        ws.send(msg);
      } catch { }
    }
  };

  // 事件驱动：注入器每推一行坐标就调一次 tick（内部按 lastSent 去重，不会重复发）
  EXP_CURSOR_HOOK = tick;
  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { try { socket.destroy(); } catch { } return; }
    if (url.pathname !== '/ws-exp') return;
    // 真光标是**正式功能**（features.realCursor，默认开），不再跟 experiments 绑在一起：
    // 发布版（profile=release）关掉实验层之后，客户的真实光标照样能用。
    if (!featureOn('realCursor')) {
      try { socket.write('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    if (!sourceAllowed(req) || !authorized(req, url)) {
      try { socket.write('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'); } catch { }
      socket.destroy();
      return;
    }
    try { socket.setNoDelay(true); } catch { }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  if (__expWsConnBound) return;
  __expWsConnBound = true;
  wss.on('connection', (ws) => {
    clients.add(ws);
    lastSent = '';                                // 新连接的客户端要能立刻拿到当前状态
    if (!timer) {
      try { if (input.requestCursorImage) input.requestCursorImage(); } catch { }
      timer = setInterval(tick, EXP_TICK_MS); if (timer.unref) timer.unref(); tick();
    }
    ws.on('close', () => {
      clients.delete(ws);
      if (!clients.size && timer) { clearInterval(timer); timer = null; lastSent = ''; }
    });
    ws.on('error', () => { });
  });
}

// 2026-11-17：同上（wireServer 3 次 → 单例 audioWss 挂 3 个 connection，音频会被处理 3 遍）。
let __audioWsConnBound = false;
function attachAudioWs(server, key) {  server.on('upgrade', (req, socket, head) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { socket.destroy(); return; }
    // 改动（第二轮 P4-4）：这里是**最后**一个 upgrade 处理器（rtc.mjs 先注册、只认 /rtc），
    // 所以不认识的路径必须销毁 socket。原来直接 return，连接会挂着占资源，直到对端超时。
    // 修复（2026-10-29，真实回归）：P4-4 把 /rtc 也一起销毁了——Node 的 upgrade 事件会派发给
    // 所有监听器：rtc.mjs 先升级成功（viewer connected 都打出来了），这里紧接着 destroy 同一个
    // socket，信令连接被掐死（code=1006），浏览器 offer 发出去永远等不到 answer，
    // 表现就是「流畅模式一直连不上、几秒后自动退回清晰」。
    // /rtc 的鉴权失败由 rtc.mjs 自己处理（写 401 + destroy），这里绝不能碰它。
    if (url.pathname !== '/ws-audio') {
      // /rtc 由 rtc.mjs 处理，/ws-h264 由 attachH264Ws 处理，/ws-exp 由 attachExpWs 处理；
      // 其余路径在这里销毁。
      // 2026-11-17：/ws-input（常驻输入通道）也必须在白名单里，否则会被这里当「未知路径」销毁，
      // 表现就是输入 WS 一连就断、兜底模式（WebRTC264 / 低频画面）永远退回 HTTP POST。
      if (url.pathname !== '/rtc' && url.pathname !== '/ws-h264' && url.pathname !== '/ws-exp' && url.pathname !== '/ws-input') { try { socket.destroy(); } catch { } }
      return;
    }
    if (!sourceAllowed(req)) {
      try { socket.write('HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n'); } catch { }
      socket.destroy();
      return;
    }
    if (url.searchParams.get('k') !== key) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n');
      socket.destroy();
      return;
    }
    // 2026-11-17（爆音）：音频块只有 1920B/10ms，绝不能吃 Nagle 攒包 —— 攒一次就是十几毫秒的
    // 抖动，客户端环形缓冲一欠载就是"咔"。视频那条 WS 早就 setNoDelay 了，音频这条漏了。
    try { socket.setNoDelay(true); } catch { }
    audioWss.handleUpgrade(req, socket, head, (ws) => { try { ws._socket.setNoDelay(true); } catch { } audioWss.emit('connection', ws, req); });
  });
  if (__audioWsConnBound) return;
  __audioWsConnBound = true;
  audioWss.on('connection', (ws) => {
    audioClients.add(ws);
    console.log('screen-server: audio ws connected (' + audioClients.size + ')');
    // 2026-11-24：观众回来立刻恢复音频采集（空闲时会停采以省 CPU）
    try { if (typeof audioStart === 'function') audioStart('音频观众接入'); } catch { }
    try {
      ws.send(JSON.stringify({ type: 'audio', sampleRate: 48000, channels: 2, bits: 16, chunkMs: 10 }));
    } catch { }
    ws.on('close', () => {
      audioClients.delete(ws);
      console.log('screen-server: audio ws closed (' + audioClients.size + ')');
    });
    ws.on('error', () => { });
  });
}

// system sound (WASAPI loopback) -> WebRTC audio track + 清晰模式的 PCM WebSocket
// 2026-11-24【没看画面要停】：audio.exe 原来 0 观众也一直采集（实测 7.7% 单核）。
// 做法：断开管道客户端 → audio.exe 回到 WaitForConnection（CPU≈0，安全，它有 while 循环等待）；
// 有观众（画面或音频）回来时立刻重连，首块 PCM < 1 秒。
const AUDIO_PIPE_NAME = process.env.SCREEN_AUDIO_PIPE || 'dsh-audio';
let audioRunning = false;
function audioStart(reason) {
  if (audioRunning) return;
  try {
    startAudio({
      // 2026-11-21 修【音频完全没声音】：管道名必须与 start-screen.ps1 起 audio.exe 时用的那个一致。
      // 发布版 scrub 只改了 start-screen.ps1（dsh-audio→pa-audio）、漏了这里 →
      // 服务端永远连 \\.\pipe\dsh-audio（ENOENT），一条音频都传不出去（用户反馈"手机听不到声音"）。
      // 现在以 start-screen.ps1 传下来的环境变量为唯一真值源，没传时用本仓默认名兜底。
      pipeName: AUDIO_PIPE_NAME,
      onChunk: (pcm) => { try { rtc.audio(pcm); } catch { } try { audioPush(pcm); } catch { } try { send264Audio(pcm); } catch { } },
      log: (m) => console.log('audio: ' + m),
    });
    audioRunning = true;
    if (reason) console.log('audio: 恢复采集（' + reason + '）');
  } catch (e) { console.log('audio: 启动失败 ' + (e && e.message)); }
}
function audioStop(reason) {
  if (!audioRunning) return;
  audioRunning = false;
  try { stopAudio(); } catch { }
  console.log('audio: 暂停采集（' + reason + '）→ 有观众时自动恢复');
}
audioStart('');
// 空闲巡检：没有音频/画面观众超过 20 秒 → 停音频采集；一有观众立刻恢复。
let audioIdleSince = 0;
try {
  setInterval(function () {
    try {
      let _audioIdleStop = false;
      try { const _ac = ((cfg && cfg.screen) || {}).audio || {}; _audioIdleStop = (_ac.idleStop === true); } catch { }
      if (!_audioIdleStop) return;
      const nAudio = (typeof audioClients !== 'undefined' && audioClients) ? audioClients.size : 0;
      let nView = 0;
      try { nView += (h264 && h264.clients) ? h264.clients.size : 0; } catch { }
      try { nView += (rtc264Status && rtc264Status.sessions) || 0; } catch { }
      try { nView += (typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0; } catch { }
      if (nAudio > 0 || nView > 0) {
        audioIdleSince = 0;
        audioStart('有人观看');
        return;
      }
      if (!audioIdleSince) { audioIdleSince = Date.now(); return; }
      if (Date.now() - audioIdleSince > 20000) audioStop('20 秒无观众');
    } catch { }
  }, 5000).unref?.();
} catch { }

// 改动（P0-3）：启动参数解析已上移到文件顶部（createRtc/createDecoder 需要先知道 RTC 尺寸）。

function readKey() {
  // 改动（独立审查 L1）：原来只要"长度 ≥ 8"就当成合法密钥，
  // 而且读不到就**静默**生成一把新的并覆盖——结果就是某天所有手机地址突然失效，
  // 屏幕上没有任何提示，客户只会觉得"这软件坏了"。
  // 现在：只认 16 或 32 位十六进制；文件存在但内容不合法时大声报错，不再装作没看见。
  let raw = '';
  let exists = false;
  try { raw = readFileSync(keyFile, 'utf8').trim(); exists = true; } catch { exists = false; }

  if (exists && /^[0-9a-fA-F]{16}$|^[0-9a-fA-F]{32}$/.test(raw)) return raw;

  if (exists) {
    console.error('screen-server: [关键] screen.key 内容不合法（长度 ' + raw.length + '），已重新生成。'
      + ' 手机上所有旧地址会立即失效，需要重新扫码。原内容备份在 screen.key.bad');
    try { writeFileSync(join(HERE, 'screen.key.bad'), raw, 'utf8'); } catch { }
  } else {
    console.error('screen-server: [关键] 找不到 screen.key，已生成一把新的。'
      + ' 刚安装时属正常；如果运行中突然丢失，请检查杀毒软件是否删了文件。');
  }
  const key = randomBytes(16).toString('hex');
  try {
    writeFileSync(keyFile, key + '\n', 'utf8');
  } catch (e) {
    console.error('screen-server: [关键] 新密钥写不进 screen.key（' + e.message + '），本次用的是临时密钥，重启会变。');
  }
  return key;
}

const KEY = readKey();

// 图标版本号：取 icon-192.png 的修改时间（毫秒）。换图标后这个值变，浏览器就会重新取。
const ICON_V = (() => { try { return String(Math.round(statSync(join(HERE, 'icon-192.png')).mtimeMs)); } catch { return '1'; } })();

// ---- viewer accounting ------------------------------------------------------
// Two ways to watch: the MJPEG stream (live) or /frame.jpg polling (low bandwidth).
// capture.exe must run while either is active, and park when neither is.
let streams = 0;
let droppedTotal = 0;
const pushTimes = [];        // timestamps of frames actually written to a viewer
let lastPushStamp = 0;
// 一帧要推给每个观看者，所以不能按"推送次数"算帧率：同一帧只记一次。
function notePush(stamp) {
  if (stamp && stamp === lastPushStamp) return;
  lastPushStamp = stamp || 0;
  pushTimes.push(Date.now());
  if (pushTimes.length > 600) pushTimes.splice(0, pushTimes.length - 600);
}
let lastDropStamp = 0;
// 丢帧必须按会话分开统计：以前是全局一个计数器，手机链路差丢的帧会算到电脑/平板上，
// 结果好端端的设备被自动降档（"明明带宽够却越看越糊"就是这么来的）。
const dropTimes = [];              // 没带会话 id 的（脚本/老页面）走这里
const dropBySid = new Map();       // sid -> 最近跳过的帧时间戳
function bucketsFor(sid) {
  if (!sid) return dropTimes;
  let arr = dropBySid.get(sid);
  if (!arr) { arr = []; dropBySid.set(sid, arr); }
  return arr;
}
function noteDrop(stamp, sid) {
  if (stamp && stamp === lastDropStamp) return;
  lastDropStamp = stamp || 0;
  droppedTotal++;
  const arr = bucketsFor(sid);
  arr.push(Date.now());
  if (arr.length > 2000) arr.splice(0, arr.length - 2000);

  // 改动（独立审查 L4）：原来这里写 `if (v.length === 0) delete`，
  // 但数组只会被裁剪到 2000，**永远不会变成空数组** —— 所以条目一个都删不掉，
  // 页面每换一个会话 id 就往 Map 里多一条，长期运行无限增长。
  // 现在按"最后一条记录的时间"判断过期，并强制把总数压在上限内。
  const DROP_SID_MAX = 64;
  const DROP_SID_TTL_MS = 5 * 60 * 1000;
  if (dropBySid.size > DROP_SID_MAX) {
    const cut = Date.now() - DROP_SID_TTL_MS;
    for (const [k, v] of dropBySid) {
      const last = v.length ? v[v.length - 1] : 0;
      if (last < cut) dropBySid.delete(k);
    }
    if (dropBySid.size > DROP_SID_MAX) {
      // 还超上限：从最旧的开始删，保证不会无限增长
      const ordered = [...dropBySid.entries()]
        .sort((a, b) => ((a[1][a[1].length - 1] || 0) - (b[1][b[1].length - 1] || 0)));
      for (const [k] of ordered) {
        if (dropBySid.size <= DROP_SID_MAX) break;
        dropBySid.delete(k);
      }
    }
  }
}
// HUD 用：最近 10 秒还丢了几帧（自动清零，不是累计值）
function recentDrops(sec, sid) {
  const cut = Date.now() - (sec || 10) * 1000;
  const arr = sid && dropBySid.has(sid) ? dropBySid.get(sid) : dropTimes;
  while (arr.length && arr[0] < cut) arr.shift();
  return arr.length;
}

// ---- 看清晰模式时的"带宽自适应"编码 -----------------------------------------
// 窄带时客户端会带 ?w=1280&q=62 来要缩小版；同一帧 + 同一参数只编码一次，多端共享。
// 不带参数（局域网全速）时直接透传抓屏原始 JPEG，零额外 CPU。
let lastLagFrames = 0;
const encCache = new Map();
function encodeStream(buf, stamp, w, q) {
  // 要的就是满宽（或更宽）：直接透传抓屏原图。再编码一遍等于二次 JPEG 压缩，肉眼可见掉细节。
  // 改动（P0-3）：满宽的判据从写死 2560 改成实际抓屏宽度 CAP_W（1920 的机器不再每次都白编码一遍）。
  if (!w || w >= (sourceState.width || CAPTURE_W)) return Promise.resolve(buf);
  const key = stamp + ':' + w + ':' + q;
  const hit = encCache.get(key);
  if (hit) return Promise.resolve(hit);
  return sharp(buf)
    .resize({ width: w || undefined, withoutEnlargement: true })
    .jpeg({ quality: q || 62 })
    .toBuffer()
    .then((out) => {
      if (encCache.size > 16) encCache.clear();   // 只服务最近一两帧
      encCache.set(key, out);
      return out;
    });
}
function currentOutFps() {
  const cut = Date.now() - 2000;
  while (pushTimes.length && pushTimes[0] < cut) pushTimes.shift();
  return (pushTimes.length / 2).toFixed(1);
}
// 抓屏侧帧率：管道里真正收到的帧（capture.exe 产出的速度），用来区分
// 「抓屏慢」和「送给手机时丢了」这两种完全不同的情况。
const inTimes = [];
function noteIn() {
  inTimes.push(Date.now());
  if (inTimes.length > 600) inTimes.splice(0, inTimes.length - 600);
}
function currentInFps() {
  const cut = Date.now() - 2000;
  while (inTimes.length && inTimes[0] < cut) inTimes.shift();
  return (inTimes.length / 2).toFixed(1);
}
let lastPoll = 0;
let published = -1;

function wanted() {
  if (sourceState.mode === "raw") return 1;   // raw frames must exist before the track is created
  if (rtcMode) {
    const rp = rtc.stats().peers || 0;
    if (rp > 0) rtcActiveAt = Date.now();
    // 流畅模式下始终让抓屏跑着：新观众一连上就能拿到视频轨。
    // （没人看超过 60 秒会自动把 rtcMode 关掉，见下面的 idle 定时器，避免一直烧 CPU。）
    return Math.max(1, rp);
  }
  // 2026-11-07 修（用户报"一直转圈"）：清晰模式的两种观众以前**没算进 viewers**——
  //   · MSE/H.264 流（/h264-stream → h264.clients）
  //   · Pion 侧车的会话（RTC264 → rtc264Status.sessions）
  // 后果有两层：①capture.exe 以为没人看，自己停抓，侧车/管道就没帧；
  // ②监督进程的"10 秒没帧"看门狗只在 viewers>0 时才判，所以卡死永远不自愈。
  const crisp = (h264.clients ? h264.clients.size : 0) + (rtc264Status.sessions || 0);
  // 2026-11-07：清晰模式的音频走"纯音频"的那条 rtc 连接，它是同一位观众的伴生通道，
  // 不能再算一个观众（否则 /health 显示 viewers=2，排查时看着像幽灵连接）。
  const rst = rtc.stats();
  const rpVideo = Math.max(0, (rst.peers || 0) - (rst.audioOnly || 0));
  if (crisp > 0) return crisp + rpVideo;
  if (streams > 0) return streams + rpVideo;
  if (rpVideo > 0) return rpVideo;
  if (Date.now() - lastPoll < 3000) return 1;

  return 0;
}
// 2026-11-17（P0 根因·实测确认）：capture.exe 的开关（viewers.count）必须只反映
// **真的需要 JPEG 的消费者**，而不是"看画面的人数"。
//
// 现场数据（静止桌面、平板走 WS/HEVC）：
//   [22:27:02] fps(dxgi)=21.4 grab=0.0ms encode=10.0ms interval=33ms
// 即 capture.exe 每秒做 21 次 2560 宽的 JPEG 编码（每次 ~10ms ≈ 0.2~0.35 核），
// 而这份 screen-latest.jpg **没有任何人读** —— HEVC 走原生编码器，它自己抓 DXGI。
// 触发链：h264.clients.size=1（平板）→ wanted() 把它算成 MJPEG 需求 → viewers.count=1
// → capture.exe 以为有人看低频画面，一直抓+编码。链路拥塞时自适应还会把 capture.interval
// 压低，这台机器就会烧到 2 核量级 —— 这就是报告里"静止 4.53 核 / 是 UU 的 45 倍"的来源。
//
// 但 2026-11-07 那条修复也有它的道理：**老的清晰模式路径**（ffmpeg/侧车/管道）确实需要
// 抓屏在跑。所以判据按"谁来取帧"分开：
//   · 原生编码器在服务清晰模式观众 → 不需要 JPEG（它自己抓）；
//   · 老路径在服务清晰模式观众 → 仍然需要（保持 11-07 的行为）。
// /health 的 viewers= 仍用 wanted()（"看画面的人数"），排障口径不变。
let JPEG_DBG = { s: 0, p: -1, c: 0, nat: 0 };
function jpegWanted() {
  try {
    if (sourceState.mode === 'raw') return 1;                 // raw 帧必须先存在
    const rst = rtc.stats();
    const rpVideo = Math.max(0, (rst.peers || 0) - (rst.audioOnly || 0));
    if (rtcMode) {                                            // 流畅模式（WebRTC 读帧）保持原行为
      if ((rst.peers || 0) > 0) rtcActiveAt = Date.now();
      return Math.max(1, rpVideo);
    }
    const crisp = (h264.clients ? h264.clients.size : 0) + (rtc264Status.sessions || 0);
    const nativeServing = crisp > 0 && h264.proc && h264.proc.__native;
    let n = (streams | 0) + rpVideo;                          // ① /stream（MJPEG 观众）② 流畅模式视频通道
    if (Date.now() - lastPoll < 3000) n += 1;                 // ③ /frame.jpg 轮询（页面在低频兜底）
    if (!nativeServing) n += crisp;                           // ④ 老路径仍需帧流动（11-07 的行为）
    JPEG_DBG = { s: (streams | 0), p: (lastPoll ? Math.round((Date.now() - lastPoll) / 1000) : -1), c: crisp, nat: nativeServing ? 1 : 0 };
    return n;
  } catch { return wanted(); }
}
function publishViewers() {
  const n = jpegWanted();
  // Always rewrite: the gate file is also edited by humans/scripts, and a value that only
  // changes "on transition" can drift out of sync — capture.exe would then stay parked
  // while a viewer is actually connected. One 1-byte write every 700 ms is nothing.
  published = n;
  try { writeFileSync(viewersFile, String(n), 'utf8'); } catch {}
  // 改动（P0-3）：这里原来写死 2560。现在一律按实际抓屏宽度 CAP_W 抓：只要有人在看清晰模式（流或轮询），
  // 就必须按原始宽度抓，否则流畅模式把抓屏降到一半时，清晰那边会被悄悄降清晰度（以前就是这个行为）。
  // 流畅模式的降采样交给 decode.mjs（它本来就按 RTC_W 编码），这里不动抓屏。
  const w = CAPTURE_W;
  if (sourceState.width !== w) {
    sourceState.width = w;
    writeMode();
    console.log('screen-server: capture width -> ' + w + (w === 1280 ? ' (rtc only)' : ''));
  }
}

try { writeFileSync(viewersFile, '0', 'utf8'); published = 0; } catch {}
setInterval(publishViewers, 700);

// 流畅模式长时间没人看就关掉，让抓屏能真正停下来（否则会一直 25fps 编码）
setInterval(() => {
  if (!rtcMode) return;
  const p = rtc.stats().peers || 0;
  if (p > 0) { rtcActiveAt = Date.now(); return; }
  if (Date.now() - rtcActiveAt > 60000) {
    rtcMode = false;
    console.log('screen-server: rtc idle 60s -> rtcMode off');
  }
}, 15000).unref?.();

// ---- adaptive frame budget ------------------------------------------------
// When a viewer's socket is congested we drop frames (latency stays bounded), but the
// encoder still burns CPU producing frames nobody receives. So watch the drop rate and
// tell capture.exe to slow down; speed back up once the link is clean again.
const capFile = viewersFile.replace(/[^\\/]*$/, '') + 'capture.interval';
const modeCtlFile = viewersFile.replace(/[^\\/]*$/, '') + 'capture.mode';
const sourceState = { mode: 'mjpeg', monitor: -1, window: 0, width: 0 };
const sourcesCache = { out: '', at: 0 };   // /sources 的 600ms 缓存（页面每 2 秒轮询）
// 2026-11-11（关键修正）：/sources 原来是 execFileSync —— **同步阻塞事件循环**，
// 而这个接口是页面**每 2 秒**轮询一次的。sources.exe 枚举窗口遇到卡死的程序能跑好几秒
// （timeout 给了 8 秒），期间整个 Node 进程停摆：
//   · 音频命名管道读不动 → audio.exe 写超时 2000ms → 丢掉 586KB PCM（约 3 秒声音）并补静音，
//     侧车还得把音频时间戳"贴回真实时间" → 用户听到的就是**发糊/断续**；
//   · 视频 feed 也停 → 侧车那边断帧；
//   · 页面的 /h264-status 探针超时 → 判"冻结" → rtc264Retry → **侧车日志每 30 秒一次 pc-closed**。
// 现在改成异步 + 后台刷新：请求立刻返回上一次结果，刷新在后台跑，绝不阻塞事件循环。
let sourcesRefreshing = false;
function refreshSourcesAsync() {
  if (sourcesRefreshing) return Promise.resolve(false);
  sourcesRefreshing = true;
  return new Promise((resolve) => {
    try {
      execFile(join(HERE, 'sources.exe'), { encoding: 'utf8', timeout: 8000, windowsHide: true }, (err, stdout) => {
        sourcesRefreshing = false;
        if (!err && typeof stdout === 'string' && stdout.trim()) {
          sourcesCache.out = stdout;
          sourcesCache.at = Date.now();
          resolve(true);
        } else {
          if (err) console.log('screen-server: [sources] 枚举失败（沿用旧缓存）: ' + String((err && err.message) || err));
          resolve(false);
        }
      });
    } catch (e) {
      sourcesRefreshing = false;
      resolve(false);
    }
  });
}
// capture.exe 抓不到被遮挡的窗口时，会写这个文件请求"把窗口提到前面"
const raiseReq = join(HERE, 'raise-window.txt');
let raising = false;

setInterval(() => {
  if (raising || !sourceState.window) return;
  let raw = '';
  try { raw = readFileSync(raiseReq, 'utf8').trim(); } catch { return; }
  const hwnd = parseInt(raw, 16);
  if (!hwnd) return;
  raising = true;
  try { unlinkSync(raiseReq); } catch {}
  input.send({ t: 'focus', hwnd });
  console.log('screen-server: (occluded) raise window 0x' + hwnd.toString(16));
  setTimeout(() => { raising = false; }, 3000);
}, 2000).unref();
function writeMode() {
  try {
    // 改动（第二轮 P4-5）：注意这个 width 是**会被 capture.exe 当成实际输出宽度的覆盖值**
    // （capture.cs 里 `wantW = ctlWidth > 0 ? ctlWidth : targetWidth`，读的就是这一行）。
    // 所以这里必须写真实抓屏宽（sourceState.width 在 publishViewers 里被设成 CAP_W），
    // 写小了画面就真的变小。这也是"capture.mode 里 width 长期是 1440"值得追的原因。
    writeFileSync(modeCtlFile,
      'mode=' + sourceState.mode + '\nmonitor=' + sourceState.monitor + '\nwindow=' + sourceState.window + '\nwidth=' + sourceState.width + '\n', 'utf8');
  } catch {}
}
writeMode();
const CAP_LEVELS = [33, 45, 60, 80, 110];
// 改动：默认从 45ms(22帧上限) 改成 33ms(30帧上限)。实测好链路上也被压到 22 帧，
// 画面明显不够顺（2560 全清晰实测能到 24 帧）。真拥塞时自适应会自己降速。
let capLevel = 0;
let lastDropped = 0;
let cleanTicks = 0;
let lastStreams = -1;
let lastWidth = -1;      // 记录抓屏宽度：切分辨率会重启管线，那期间的丢帧是自伤
let congestTicks = 0;    // 连续拥塞计数：单轮突刺不算，避免误降速   // 观看者数量变化（重开流/切模式）时用来识别"自伤丢帧"

function writeCap() {
  try { writeFileSync(capFile, String(CAP_LEVELS[capLevel]), 'utf8'); } catch {}
}
writeCap();

setInterval(() => {
    // 观看者数量变了（重开流 / 清晰流畅互切）：这一轮丢帧是我们自己造成的，
    // 不计入拥塞判断。以前正是这里形成了死循环：自动降档 -> 重开流 -> 丢帧
    // -> 判定拥塞 -> 再降速，实测把帧率一路压到 15 帧。
    if (streams !== lastStreams) {
      lastStreams = streams;
      lastDropped = droppedTotal;
      cleanTicks = 0;
      return;
    }
  // 抓屏宽度变了（切分辨率 / 切模式）：管线重启期间的丢帧是我们自己造成的，整轮跳过
  if (sourceState.width !== lastWidth) {
    lastWidth = sourceState.width;
    lastDropped = droppedTotal;
    cleanTicks = 0;
    congestTicks = 0;
    return;
  }
  const delta = droppedTotal - lastDropped;
  lastDropped = droppedTotal;
  if (streams === 0) { cleanTicks = 0; return; }        // nobody watching: leave it alone
  if (delta > 40) {
    // 改动：单轮丢帧不再立刻降速。切窗口 / 切分辨率 / 首帧都会造成一次突刺，
    // 以前一次突刺就能把上限打到 110ms（=9 帧），而且落下去很难爬回来。
    congestTicks++;
    if (congestTicks < 2) return;
    congestTicks = 0;
    cleanTicks = 0;
    if (capLevel < CAP_LEVELS.length - 1) {
      capLevel++;
      writeCap();
      console.log(`screen-server: link congested, frame cap -> ${CAP_LEVELS[capLevel]} ms`);
    }
  } else if (delta === 0) {
    cleanTicks++;
    if (cleanTicks >= 3 && capLevel > 0) {
      capLevel--;
      cleanTicks = 0;
      writeCap();
      console.log(`screen-server: link clean, frame cap -> ${CAP_LEVELS[capLevel]} ms`);
    }
  } else {
    cleanTicks = 0;
  }
}, 4000);

// ---- last good frame, kept in memory so a reader never sees a torn file -----
let frame = null;
let frameStamp = 0;

function loadFrame() {
  try {
    const st = statSync(frameFile);
    if (st.mtimeMs === frameStamp) return false;
    const buf = readFileSync(frameFile);
    // a JPEG must start with SOI and end with EOI; anything else is a partial write
    if (buf.length < 1024 || buf[0] !== 0xff || buf[1] !== 0xd8) return false;
    if (buf[buf.length - 2] !== 0xff || buf[buf.length - 1] !== 0xd9) return false;
    frame = buf;
    frameStamp = st.mtimeMs;
    return true;
  } catch {
    return false;
  }
}

// ---- frames over a named pipe (preferred) or the JPEG file (fallback) ------
const PIPE_PATH = process.env.SCREEN_PIPE || '\\\\.\\pipe\\dsh-screen-frames';
let pipeOk = false;
let pipeBuf = Buffer.alloc(0);
const chunks = [];
let buffered = 0;
let head = Buffer.alloc(0);
let frameLen = 0;
let pipeSock = null;
let pipeReconnecting = false;

// frame = [type][payload]; type 0 = JPEG (MJPEG path), type 1 = I420 (WebRTC path)
function acceptFrame(buf) {
  if (buf.length < 2) return;
  const type = buf[0];
  if (type === 0) {
    const jpeg = buf.subarray(1);
    if (jpeg.length < 1024 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return;
    if (jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) return;
    frame = Buffer.from(jpeg);
    frameStamp = Date.now();
    noteIn();                          // 抓屏侧真实帧率（管道里收到的帧）

    if (rtcMode) decoder.push(jpeg);   // feed the source even before a peer arrives: the track needs a frame
    return;
  }
  if (type === 1 && buf.length > 5) {
    const w = buf.readUInt16LE(1), h = buf.readUInt16LE(3);
    if (w < 16 || h < 16) return;
    const need = w * h * 3 / 2;
    if (buf.length - 5 < need) return;
    rtc.video(Buffer.from(buf.subarray(5, 5 + need)), w, h);   // own ArrayBuffer: wrtc validates its byteLength
    rawStamp = Date.now();
  }
}

function connectPipe() {
  if (pipeReconnecting) return;
  const sock = net.connect(PIPE_PATH);
  pipeSock = sock;
  sock.on('connect', () => { pipeOk = true; pipeBuf = Buffer.alloc(0); });
  sock.on('data', (chunk) => {
    chunks.push(chunk);
    buffered += chunk.length;
    for (;;) {
      if (frameLen === 0) {
        while (head.length < 4 && chunks.length) {
          const take = Math.min(4 - head.length, chunks[0].length);
          head = Buffer.concat([head, chunks[0].subarray(0, take)]);
          if (take === chunks[0].length) chunks.shift(); else chunks[0] = chunks[0].subarray(take);
          buffered -= take;
        }
        if (head.length < 4) return;
        const len = head.readUInt32LE(0);
        head = Buffer.alloc(0);
        if (len === 0) continue;                       // heartbeat
        if (len < 8 || len > 64 * 1024 * 1024) { chunks.length = 0; buffered = 0; return; }
        frameLen = len;
      }
      if (buffered < frameLen) return;
      const parts = [];
      let need = frameLen;
      while (need > 0 && chunks.length) {
        const c0 = chunks[0];
        if (c0.length <= need) { parts.push(c0); chunks.shift(); need -= c0.length; buffered -= c0.length; }
        else { parts.push(c0.subarray(0, need)); chunks[0] = c0.subarray(need); buffered -= need; need = 0; }
      }
      frameLen = 0;
      acceptFrame(parts.length === 1 ? parts[0] : Buffer.concat(parts, parts.reduce((a, b) => a + b.length, 0)));
    }
  });
  const retry = () => {
    pipeOk = false;
    // destroy the socket: a half-open handle keeps the single pipe instance occupied,
    // which would make every future reconnect block forever
    try { sock.destroy(); } catch {}
    if (pipeReconnecting) return;
    pipeReconnecting = true;
    setTimeout(() => { pipeReconnecting = false; connectPipe(); }, 1000);
  };
  sock.on('error', retry);
  sock.on('close', retry);
}

connectPipe();
loadFrame();
setInterval(() => {
  if (!pipeOk || wanted() === 0) return;
  if (Date.now() - frameStamp > 6000) { try { pipeSock.destroy(); } catch {} }
}, 2000);
setInterval(() => { if (!pipeOk) loadFrame(); }, 100);


function sourceAllowed(req) {
  const ra = String((req.socket && req.socket.remoteAddress) || ').replace(/^::ffff:/, ');
  if (ra === '127.0.0.1' || ra === '::1') return true;
  // 离线模式：允许同一局域网/电脑热点里的设备（仍需带访问密钥）
  if (ALLOW_LAN && LAN_V4.test(ra)) return true;
  return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ra);
}

function authorized(req, url) {
  if (url.searchParams.get('k') === KEY) return true;
  const cookie = req.headers.cookie || '';
  return cookie.split(';').some((c) => c.trim() === `screen-key=${KEY}`);
}

// ---- manifest 的短时签名（改动：第二轮 P0-1 / H1-r1）----------------------------
// 为什么不能只靠 cookie：实测（2026-10-29，Chrome 156）浏览器取 <link rel="manifest">
// 时**不发 cookie**——服务端记到的是空 cookie + 浏览器 UA，于是把 /manifest.json 加进
// 严格集合会直接把"添加到主屏幕"打掉（页面内 fetch 会带 cookie，所以只测 fetch 发现不了）。
// 而清单本身又不能免密（原来它里面就带着完整访问密钥）。
// 折中：页面渲染时现签一个 1 小时有效的 token 塞进 href。裸 GET /manifest.json
// （不带 k、不带 cookie、不带有效 token）仍然 401；手机浏览器照常能取到清单。
// token 只放行这一份清单文档，过期即作废，不能当第二把钥匙用。
// （2026-10-30：清单 start_url 重新带上了密钥——token 只能从已鉴权的页面 HTML 里
//  拿到，而页面本身、入口二维码里本来就有完整密钥，所以没有新增暴露面。）
const MANIFEST_TTL_MS = 60 * 60 * 1000;
function manifestSig(exp) {
  return createHmac('sha256', KEY).update('manifest|' + exp).digest('hex');
}
function manifestHref() {
  const exp = Date.now() + MANIFEST_TTL_MS;
  // ?v=2 是为了把手机上缓存过的旧清单（里面带过密钥，且曾经 max-age=86400）换成新 URL
  return '/manifest.json?v=2&exp=' + exp + '&sig=' + manifestSig(exp);
}
function manifestTokenOk(url) {
  const exp = Number(url.searchParams.get('exp') || 0);
  const sig = String(url.searchParams.get('sig') || '');
  if (!Number.isFinite(exp) || exp <= 0 || exp < Date.now()) return false;
  const want = manifestSig(exp);
  if (sig.length !== want.length) return false;
  try { return timingSafeEqual(Buffer.from(sig, 'utf8'), Buffer.from(want, 'utf8')); } catch { return false; }
}

// 猜密钥的失败计数：同一个来源 10 分钟错 8 次 → 锁 10 分钟，并写一行 screen-auth.log。
// 密钥 64 bit 本来就猜不中，这条是为了让"有人在敲"留下痕迹，而不是无限敲。
const authFails = new Map();
const AUTH_WINDOW_MS = 10 * 60 * 1000;
const AUTH_LIMIT = 8;

function noteAuthFail(ip, req, url) {
  // 2026-10-31：tailscale serve 会把所有请求的来源变成 127.0.0.1，按 IP 计数会把整个 tailnet
  // 一起锁死（一台拿旧书签的手机错 8 次，别人全被 429）。优先用 serve 带的身份头；
  // 拿不到身份且来源是回环时，只记日志、不锁定。
  const who = String(req.headers['tailscale-user-login'] || '').trim();
  const key = who || ip;
  const loopback = ip === '127.0.0.1' || ip === '::1';
  if (loopback && !who) {
    try {
      appendFileSync(join(dirname(fileURLToPath(import.meta.url)), 'screen-auth.log'),
        `${new Date().toISOString()} 401 serve path=${url.pathname} ua=${String(req.headers['user-agent'] || '').slice(0, 80)}\n`);
    } catch { /* 日志失败不影响门 */ }
    return false;
  }
  const now = Date.now();
  let rec = authFails.get(key);
  if (!rec || now - rec.first > AUTH_WINDOW_MS) { rec = { count: 0, first: now, until: 0 }; authFails.set(key, rec); }
  rec.count += 1;
  if (rec.count >= AUTH_LIMIT) rec.until = now + AUTH_WINDOW_MS;
  // 改动（独立审查 L3）：这张表原来只增不减，长期运行会被大量来源 IP 撑大。
  // 超过上限时清掉"窗口早已过期且不在锁定期"的条目。
  if (authFails.size > 256) {
    const staleCut = now - AUTH_WINDOW_MS * 2;
    for (const [k, v] of authFails) {
      if (v.until < now && v.first < staleCut) authFails.delete(k);
    }
  }
  try {
    appendFileSync(join(dirname(fileURLToPath(import.meta.url)), 'screen-auth.log'),
      `${new Date().toISOString()} 401 ip=${ip}${who ? ' user=' + who : ''} path=${url.pathname} ua=${String(req.headers['user-agent'] || '').slice(0, 80)}\n`);
  } catch { /* 日志失败不影响门 */ }
  return rec.until > now;
}

function rejectAuth(req, res, url, ra) {
  const locked = noteAuthFail(ra || 'unknown', req, url);
  if (locked) {
    res.writeHead(429, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '600' });
    res.end('<meta charset="utf-8"><body style="background:#0b0b0d;color:#c9ccd1;font:15px system-ui;padding:32px">'
      + '尝试次数太多，已锁定 10 分钟。</body>');
    return;
  }
  // 客户看到这一页时，绝大多数不是"忘了带密钥"，而是**地址已经过期**：
  // 电脑重装过 / 换过密钥 / 换了入口地址，手机上存的旧书签就失效了。
  // 所以必须告诉他"回电脑上拿新的地址"，而不是只说"请用带 ?k= 的地址"——他明明带了。
  const hasK = !!(url.searchParams.get('k'));
  const title = hasK ? '这个地址已经失效了' : '这个地址缺了钥匙';
  const lead = hasK
    ? '地址里带的密钥和这台电脑现在的不一致。通常是电脑重装过、换过密钥，或者你打开的是旧书签。'
    : '这个地址里没有访问密钥，所以打不开。';
  res.writeHead(401, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
  res.end('<!doctype html><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>' + title + '</title>'
    + '<body style="margin:0;background:#0b0b0d;color:#e8eaee;font:15px/1.7 system-ui,-apple-system,\'Microsoft YaHei\',sans-serif">'
    + '<div style="max-width:520px;margin:0 auto;padding:28px 20px 40px">'
    + '<div style="font-size:20px;font-weight:600;color:#ffb454;margin:8px 0 10px">' + title + '</div>'
    + '<div style="color:#aeb3bb">' + lead + '</div>'
    + '<div style="margin:22px 0 8px;font-weight:600">怎么办</div>'
    + '<ol style="margin:0;padding-left:22px;color:#c9ccd1">'
    + '<li>回到那台电脑，打开桌面上的「轻屏」文件夹；</li>'
    + '<li>双击「手机入口」，屏幕会显示<b>当前可用的地址和二维码</b>；</li>'
    + '<li>用手机扫新的二维码，或把新地址复制到浏览器打开。</li>'
    + '</ol>'
    + '<div style="margin:22px 0 8px;font-weight:600">小提示</div>'
    + '<ul style="margin:0;padding-left:22px;color:#8b9098;font-size:14px">'
    + '<li>手机上加个书签或“添加到主屏幕”，以后就不用输网址了。</li>'
    + '<li>找不到「手机入口」，可能是程序没在跑——双击同文件夹里的「启动」。</li>'
    + '<li>还是不行：双击「自查」，把生成的报告发给卖家。</li>'
    + '</ul></div></body>');
}

// ---- 许可证（软停）----------------------------------------------------------
// 密码学校验在 PowerShell 侧（licence.ps1：RSA 验签 + 机器码比对 + 有效期），
// 它把结果写到 licence.state.json；这里只读结果，不在 Node 里重复实现一遍。
//
// 软停策略（客户体验优先）：
//   · 页面本身照常打开 —— 客户必须能看到"为什么不能用、机器码是多少、怎么买"
//   · 画面和输入全部拒绝（HTTP 402）
//   · /health 必须放行，否则 supervisor 会以为服务死了，无限重启
const LICENCE_STATE_FILE = join(HERE, 'licence.state.json');
const LICENCE_FILE = join(HERE, 'licence.json');
let licenceCache = { stamp: null, data: null };

// 机器码只能由 PowerShell 算（Node 拿不到 CPU/主板序列号），
// 它写在 state 文件里。单独取出来，避免和 readLicence 互相递归。
// 读 JSON 文件并容忍 UTF-8 BOM。
// 改动（独立审查 U2）：licence.state.json 当前由 licence-state.ps1 用
// UTF8Encoding($false) 写出，实测**不带 BOM**（首字节 7B）。
// 但只要有人把那段改成 -Encoding UTF8（PS 5.1 会加 BOM），JSON.parse 立刻抛错，
// 许可证闸门就会永久判为"未授权"。所以这里主动剥 BOM —— 不依赖"当前恰好没有 BOM"这个巧合。
function readJsonLoose(filePath) {
  try {
    const raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    return JSON.parse(raw);
  } catch { return null; }
}

function readMachineCode() {
  const j = readJsonLoose(LICENCE_STATE_FILE);
  return j ? String(j.machineCode || '') : '';
}
// 旧算法机械码（v1，2026-11-03 T2）：老许可证是按它签的，验签时要一起比对。
function readMachineCodeAlt() {
  const j = readJsonLoose(LICENCE_STATE_FILE);
  return j ? String(j.machineCodeAlt || '') : '';
}

// ---- Tailscale 体检 / 连接诊断（2026-11-03，下一版候选 A1+A3）------------------
// 背景（竞品分析）：客户最大的门槛是"要装 Tailscale、要登录、要在线"，ToDesk 那种输入识别码
// 就能连的体验我们给不了；但可以做到"一眼看到卡在哪，并能一键拉起安装包"。
//
// 安全边界：
//   · 只调用 `tailscale status --json`（纯只读查询，本机实测 92ms），不联网、不改任何配置；
//   · 返回给页面的只是**摘要**：安装/启动/登录/在线、本机 tailnet 地址、节点列表（主机名/系统/
//     直连还是中继）、健康告警。不透传原始 JSON（里面有节点公钥、账号 UserID 等没必要给页面的东西）；
//   · /tailscale-install 只能拉起**安装目录里固定的** bin\tailscale-setup.exe，不接受任何参数。
const TAILSCALE_CANDIDATES = [
  'C:\\Program Files\\Tailscale\\tailscale.exe',
  'C:\\Program Files (x86)\\Tailscale\\tailscale.exe'
];
function fileExists(p) {
  try { return statSync(p).isFile(); } catch { return false; }
}
function resolveTailscaleExe() {
  try {
    const cfg = readProductConfig();
    const p = String((cfg.runtime && cfg.runtime.tailscalePath) || '').trim();
    if (p && fileExists(p)) return p;
  } catch { }
  const local = join(HERE, 'tailscale.exe');
  if (fileExists(local)) return local;
  for (const p of TAILSCALE_CANDIDATES) { if (fileExists(p)) return p; }
  // PATH 里找（winget / scoop / 手动装到别处的情况）
  for (const dir of String(process.env.PATH || '').split(';')) {
    if (!dir) continue;
    const p = join(dir, 'tailscale.exe');
    if (fileExists(p)) return p;
  }
  return '';
}
function tailscaleStatusRaw() {
  return new Promise((resolve) => {
    const exe = resolveTailscaleExe();
    if (!exe) return resolve({ installed: false, exe: '' });
    execFile(exe, ['status', '--json'], { timeout: 6000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      // 服务没起来时 tailscale.exe 会 exit 1 且没有 stdout —— 这是"没运行"，不是崩了
      if (!stdout) {
        return resolve({ installed: true, exe, error: String((err && err.message) || '读取 Tailscale 状态失败') });
      }
      let j = null;
      try { j = JSON.parse(String(stdout)); } catch { }
      if (!j) return resolve({ installed: true, exe, error: '读取 Tailscale 状态失败（返回的不是 JSON）' });
      resolve({ installed: true, exe, json: j });
    });
  });
}
// 读 tailscale serve 里 443 -> 本机画面端口 的映射（用于"远程 HTTPS 入口"状态展示）
let _httpsServeCache = { at: 0, url: '' };
async function tailscaleHttpsServeUrl(port) {  if (Date.now() - _httpsServeCache.at < 10000) return _httpsServeCache.url;
  let url = '';
  try {
    const exe = resolveTailscaleExe();
    if (exe) {
      const r = await new Promise((resolve) => {
        const child = spawn(exe, ['serve', 'status'], { windowsHide: true });
        let out = '';
        child.stdout.on('data', (d) => { out += String(d); });
        child.on('exit', () => resolve(out));
        child.on('error', () => resolve(''));
        setTimeout(() => { try { child.kill(); } catch { } resolve(out); }, 6000);
      });
      // serve status 的格式是两行：https://<机器名> 下面再缩进写 "|-- / proxy http://127.0.0.1:8660"
      const lines = String(r || '').split(/\r?\n/);
      let pending = '';
      for (const ln of lines) {
        const m = ln.match(/https:\/\/[^\s]+/);
        if (m) { pending = m[0]; continue; }
        if (pending && ln.indexOf('127.0.0.1:' + port) >= 0) { url = pending; break; }
      }
    }
  } catch { }
  _httpsServeCache = { at: Date.now(), url };
  return url;
}

// ---- 2026-11-24【外网入口自愈·决定性问题】------------------------------------
// 事实链：`tailscale serve` 的 443 → 127.0.0.1:<port> 映射只在 start-screen.ps1 里重建一次，
//   而且带 4s/10s 硬超时（为了"自愈绝不拖死服务启动"，这是 2026-11-23 事故后的约定）——
//   超时就静默跳过。映射一旦丢了：
//     · 服务本身健康（/health 走 127.0.0.1 正常）→ 守护进程看不出来，永远不会重启它；
//     · 手机端：页面能打开（Service Worker 缓存副本），但 /health、/h264-status、/clarity-diag
//       三个全超时、WS 连不上 → 客户只会说"装完新包就用不了了"。
// 所以让服务端自己周期性核对：丢了就重建（全异步、带超时，绝不阻塞请求），并把这个状态
// 写进 /health 与「定位问题」页，下次有截图为证。
let SERVE_OK = null;            // null=还没查；true=映射在；false=丢了
let __serveHealBusy = false;
async function serveHealTick() {
  if (__serveHealBusy) return;
  __serveHealBusy = true;
  try {
    try { _httpsServeCache.at = 0; } catch { }
    const url = await tailscaleHttpsServeUrl(port);
    SERVE_OK = !!url;
    if (url) return;
    const exe = resolveTailscaleExe();
    if (!exe) { SERVE_OK = false; return; }
    try { console.log('h264: [serve] 外网入口丢失（443 → 127.0.0.1:' + port + '）→ 尝试重建'); } catch { }
    await new Promise((resolve) => {
      try {
        const child = spawn(exe, ['serve', '--bg', '--https=443', 'http://127.0.0.1:' + port], { windowsHide: true });
        child.on('exit', () => resolve());
        child.on('error', () => resolve());
        setTimeout(() => { try { child.kill(); } catch { } resolve(); }, 15000);
      } catch { resolve(); }
    });
    try { _httpsServeCache.at = 0; } catch { }
    const url2 = await tailscaleHttpsServeUrl(port);
    SERVE_OK = !!url2;
    try {
      console.log('h264: [serve] 重建' + (url2 ? ('成功 → ' + url2) : ('失败（手机端仍打不开）。手动修复：tailscale serve --bg --https=443 http://127.0.0.1:' + port)));
    } catch { }
  } catch { }
  finally { __serveHealBusy = false; }
}
try { setTimeout(function () { try { serveHealTick(); } catch { } }, 12000); } catch { }
try { setInterval(function () { try { serveHealTick(); } catch { } }, 5 * 60 * 1000).unref?.(); } catch { }

// ---- Tailscale 网络体检 / 中继区域 / 公网暴露检测（2026-11-11，B1）-------------
// 三件事都是**只读**：`netcheck` 只做网络探测，`funnel status` 只读 serve/funnel 配置。
// 不写任何 Tailscale 配置、不登录后台、不改状态。
//
// 缓存与失败策略（刻意这样设计，别改回去）：
//   · netcheck 要探 28 个 DERP 区域，实测 10~20 秒 → 成功结果缓存 60 秒，同一时刻只跑一个；
//   · funnel status 很便宜（~90ms）→ 缓存 30 秒；
//   · **失败一律不写永久状态**：返回 ok:false + error，页面显示「重试」按钮。
//     这是 10287a02 那条教训：能力/状态缓存 + 页面硬门禁一旦没有恢复路径就会死锁。
//   · 失败结果也**不缓存**，下一次调用会真再跑一遍（只由用户点按钮触发，不会自动轮询）。
const DERP_CITY_ZH = {
  sin: '新加坡', tok: '东京', nrt: '东京', hkg: '香港', syd: '悉尼', sfo: '旧金山',
  sea: '西雅图', lax: '洛杉矶', nue: '纽伦堡', hel: '赫尔辛基', den: '丹佛', dfw: '达拉斯',
  ord: '芝加哥', nyc: '纽约', iad: '阿什本', mia: '迈阿密', tor: '多伦多', fra: '法兰克福',
  par: '巴黎', ams: '阿姆斯特丹', mad: '马德里', lhr: '伦敦', waw: '华沙', bom: '孟买',
  nai: '内罗毕', jnb: '约翰内斯堡', dbi: '迪拜', sao: '圣保罗', hnl: '檀香山'
};
function derpZh(code) {
  const c = String(code || '').trim().toLowerCase();
  return DERP_CITY_ZH[c] || '';
}

// 2026-11-23【IPv6 视角·被控端自查】：客户问"怎么确定客户那台电脑有没有 IPv6"。
// 不用跑 20 秒的 netcheck —— 网卡里有没有 2000::/3 的公网地址，几毫秒就能判出来。
// 判据：family 是 IPv6、非 internal、且首段落在 2000::/3（即 /^[23][0-9a-f]{3}:/），
// 这一条同时排除了 fe80（链路本地，f 开头）和 fc/fd（ULA 私有）。
// 60 秒缓存：os.networkInterfaces 在 Windows 上是同步系统调用，别每个请求都调。
let __localV6 = { at: 0, addr: '' };
function localPublicIpv6() {
  try {
    const now = Date.now();
    if (now - __localV6.at < 60000) return __localV6.addr;
    let found = '';
    const ifs = os.networkInterfaces() || {};
    for (const name of Object.keys(ifs)) {
      const list = ifs[name] || [];
      for (const a of list) {
        if (!a) continue;
        if (a.family !== 'IPv6' && a.family !== 6) continue;
        if (a.internal) continue;
        const addr = String(a.address || '').split('%')[0];
        if (!/^[23][0-9a-f]{3}:/i.test(addr)) continue;
        found = addr;
        break;
      }
      if (found) break;
    }
    __localV6 = { at: now, addr: found };
    return found;
  } catch { return ''; }
}

// 纯函数：解析 `tailscale netcheck` 的**人类可读**输出（抽出来是为了能脱离网络单测）。
// 为什么不用 `--format=json`：那个只给数字 region id（PreferredDERP: 3、RegionLatency 的键是 "3"），
// 要还原成城市得自己维护一张 id→区域表；而人类可读版本来就写着 `sin: 107.2ms (Singapore)`，
// 一次调用同时给出区域码、延迟、城市名。代价是输出格式若变要跟着改 —— 所以解析失败会如实报错并可重试。
function parseNetcheckText(text) {
  const out = {
    ok: false, udp: null, ipv4: '', ipv6: '', symmetric: null, portMapping: null,
    captivePortal: null, nearest: null, regions: [], hint: '', error: ''
  };
  const raw = String(text || '');
  if (!raw.trim()) { out.error = 'netcheck 没有输出'; return out; }

  const mUdp = raw.match(/^\s*\*?\s*UDP:\s*(true|false)/im);
  if (mUdp) out.udp = /true/i.test(mUdp[1]);
  const m4 = raw.match(/^\s*\*?\s*IPv4:\s*(?:yes|true)\s*,?\s*([^\r\n]*)/im);
  if (m4) out.ipv4 = String(m4[1] || '').trim();
  const m6 = raw.match(/^\s*\*?\s*IPv6:\s*(?:yes|true)\s*,?\s*([^\r\n]*)/im);
  if (m6) out.ipv6 = String(m6[1] || '').trim();
  const mSym = raw.match(/MappingVariesByDestIP:\s*(true|false)/i);
  if (mSym) out.symmetric = /true/i.test(mSym[1]);
  // 注意 PortMapping 正常输出是空的（行尾只有空格），所以"匹配到但内容为空"是有意义的信息：
  // 意思是路由器没开 UPnP/NAT-PMP/PCP。
  const mPm = raw.match(/^\s*\*?\s*PortMapping:[ \t]*([^\r\n]*)/im);
  if (mPm) out.portMapping = String(mPm[1] || '').trim();
  const mCp = raw.match(/CaptivePortal:\s*(true|false)/i);
  if (mCp) out.captivePortal = /true/i.test(mCp[1]);
  const mNear = raw.match(/Nearest DERP:\s*([^\r\n]+)/i);
  if (mNear) out.nearestName = String(mNear[1] || '').trim();

  // 形如 `\t\t- sin: 107.2ms (Singapore)`；没有延迟的行（如 `- hnl:  (Honolulu)`）直接跳过
  const re = /^[ \t]*-[ \t]+([A-Za-z0-9]{2,5}):[ \t]+([0-9]+(?:\.[0-9]+)?)[ \t]*ms[ \t]*\(([^)]*)\)/gm;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const code = String(m[1] || '').toLowerCase();
    out.regions.push({ code, ms: Number(m[2]), city: String(m[3] || '').trim(), zh: derpZh(code) });
  }
  out.regions.sort((a, b) => a.ms - b.ms);
  if (out.regions.length) out.nearest = out.regions[0];

  // 必须"认出至少一样东西"才算成功。否则 netcheck 被拦截、或将来输出格式变了，
  // 我们会把一堆空值当"体检通过"报给用户 —— 那比报错更糟（单测发现过这个：传 'hello world' 曾返回 ok:true）。
  const sawAnything = (out.udp !== null) || (out.symmetric !== null) || (out.portMapping !== null)
    || (out.captivePortal !== null) || out.regions.length > 0 || !!out.nearestName;
  if (!sawAnything) { out.error = 'netcheck 输出看不懂（版本变了，或者命令被拦截）'; return out; }

  const issues = [];
  if (out.captivePortal === true) issues.push('网络被「强制门户」拦住（公共 Wi-Fi 的登录页），要先在浏览器里登录一次才能稳定连接');
  if (out.udp === false) issues.push('UDP 出不去 → 基本没法打洞，只能走中继，画面会更卡');
  else if (out.symmetric === true) issues.push('对称 NAT → 打洞成功率低，4G／外网下多半走中继');
  if (out.portMapping === '') issues.push('路由器没开 UPnP/NAT-PMP → 家庭网也可能打洞失败');
  if (issues.length) out.hint = issues.join('；') + '。';
  else if (out.udp === true) out.hint = '网络条件不错：UDP 可以出、NAT 能打洞，同网络下应该能直连。';
  else out.hint = '';

  if (out.nearest) {
    out.relayNote = '最近中继 ' + (out.nearest.zh || out.nearest.city) + '（' + out.nearest.code.toUpperCase()
      + '）' + out.nearest.ms + ' ms';
  }
  out.ok = true;
  return out;
}

// 纯函数：解析 `tailscale funnel status`。
// 实测（1.104.2）未开 funnel 时每个块头都带 `(tailnet only)`；开启后块头会带 Funnel 字样。
// 判据：块头出现 funnel；再检查该块的 handler 是否指向本机画面端口。
function parseFunnelStatus(text, screenPort) {
  const raw = String(text || '');
  const blocks = [];
  let cur = null;
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) { cur = null; continue; }
    if (t.startsWith('|--') || t.startsWith('|=')) {
      if (cur) cur.handlers.push(t.replace(/^\|[-=]+[ \t]*/, ''));
      continue;
    }
    // 同一个端口会打多行块头（例如 http://机器名 和 http://机器名.ts.net 各一行），合并成一个块
    if (cur && cur.handlers.length === 0) { cur.heads.push(t); continue; }
    cur = { heads: [t], handlers: [] };
    blocks.push(cur);
  }
  const isFunnelHead = (h) => /funnel[ \t]*[:=]?[ \t]*on|\([ \t]*funnel/i.test(h);
  const on = blocks.some((b) => b.heads.some(isFunnelHead));
  const port = Number(screenPort) || 0;
  let exposingScreen = false;
  if (on && port > 0) {
    const marks = ['127.0.0.1:' + port, 'localhost:' + port, ':' + port + '/', ':' + port];
    for (const b of blocks) {
      if (!b.heads.some(isFunnelHead)) continue;
      if (b.handlers.some((h) => marks.some((mk) => h.includes(mk)))) exposingScreen = true;
    }
  }
  return {
    ok: true,
    on,
    exposingScreen,
    port,
    blocks: blocks.slice(0, 6).map((b) => ({ heads: b.heads.slice(0, 3), handlers: b.handlers.slice(0, 4) })),
    hint: on
      ? (exposingScreen
        ? 'Funnel 已开启，而且正在把本机画面端口暴露到公网 —— 和「只走 Tailscale 私网」的定位冲突，建议关掉。'
        : 'Funnel 已开启：本机某些服务公网可达，和「只走私网」的定位冲突，建议关掉。')
      : '没开 Funnel：只有你自己的 tailnet 能连到这台电脑（这是对的）。'
  };
}

// ── 2026-11-25【IPv6 大包自检】──────────────────────────────────
// 现场（test-ipv6 0/10 与 1/10、同一个移动网络两次不同）证明："有公网 IPv6" 不等于 "IPv6 能传画面"：
// 大包（MTU）被拦时只通小包，ICE 会先选上 v6 候选然后中途卡死 —— 比干脆没有 v6 更难受。
// 这里用 DF 大包 ping 把"这条 v6 路能过多大的包"变成一个数，避免再靠用户去跑网页猜。
// 只在后台按 10 分钟缓存，绝不进请求路径（netcheck 已经够慢了）。
const MTU6_PROBE_ON = false;   // 2026-11-25 暂关：三次实现都会在 v6 出口受限的网络里给假结论，等有 v6 服务端再做 UDP 往返版
let _mtu6Cache = { at: 0, data: null, busy: false };
// 关键教训（2026-11-25 第一次实现就踩到）：Windows 的 `ping -f`（禁止分片）**只支持 IPv4**，
// 用它测 IPv6 MTU 会 100% 报"不通" —— 那是探针错，不是网络错。
// 现在改成"IPv6 上真下一个大文件"：PMTU 黑洞的表现就是大包传输卡死（test-ipv6 报的也是这个）。
// 并且先做一次小请求：小请求都不通 → 只能报"无法判断"，绝不冒充"大包不通"。
function httpv6Get(url, wantBytes, timeoutMs) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch (e) { return resolve({ ok: false, err: 'bad url' }); }
    const req = https.request({
      host: u.hostname, port: u.port || 443, path: u.pathname + (u.search || ''), method: 'GET', timeout: timeoutMs,
      lookup: (h, opts, cb) => dns.lookup(h, Object.assign({}, opts, { family: 6, all: false }), cb)
    }, (res) => {
      let got = 0;
      res.on('data', (c) => {
        got += c.length;
        if (got >= wantBytes) { try { req.destroy(); } catch { } resolve({ ok: true, got }); }
      });
      res.on('end', () => resolve({ ok: got >= wantBytes, got }));
    });
    req.on('timeout', () => { try { req.destroy(); } catch { } resolve({ ok: false, got: 0, timeout: true }); });
    req.on('error', (e) => resolve({ ok: false, got: 0, err: String((e && (e.code || e.message)) || e) }));
    req.end();
  });
}
async function probeMtu6Once() {
  const at0 = Date.now();
  const v6 = (() => { try { return localPublicIpv6(); } catch { return ''; } })();
  if (!v6) return { at: at0, ok: false, unknown: true, detail: '本机没有公网 IPv6' };
  // 测试点选"国内有 AAAA、且提供大文件"的镜像站（实测有 AAAA：USTC / TUNA）。
  // 先小请求确认这条路本身通，再拉大文件 —— 小请求都不通就只能报"无法判断"。
  const targets = [
    { name: '中科大镜像', small: 'https://mirrors.ustc.edu.cn/', big: 'https://mirrors.ustc.edu.cn/ubuntu/ls-lR.gz' },
    { name: '清华镜像', small: 'https://mirrors.tuna.tsinghua.edu.cn/', big: 'https://mirrors.tuna.tsinghua.edu.cn/ubuntu/ls-lR.gz' }
  ];
  let lastWhy = '';
  for (const t of targets) {
    const small = await httpv6Get(t.small, 512, 5000);
    if (!small.ok) { lastWhy = t.name + ' 小包请求失败（' + (small.timeout ? '超时' : (small.err || '失败')) + '）'; continue; }
    const big = await httpv6Get(t.big, 262144, 8000);
    if (big.ok) return { at: Date.now(), ok: true, unknown: false, detail: '能传大包（' + t.name + ' 正常拉到 256KB）' };
    if (big.timeout) return { at: Date.now(), ok: false, unknown: false, detail: '大包传输卡死 —— 典型 PMTU 黑洞（ICMPv6 被拦）' };
    return { at: Date.now(), ok: false, unknown: false, detail: '大包传输失败（' + (big.err || '未知') + '，已收到 ' + big.got + 'B）' };
  }
  return { at: Date.now(), ok: false, unknown: true, detail: '没有可达的 IPv6 测试点（' + (lastWhy || '全部失败') + '），无法判断' };
}
function probeMtu6Refresh() {
  if (!MTU6_PROBE_ON) return;      // 2026-11-25 暂关（见常量注释）
  if (_mtu6Cache.busy) return;
  _mtu6Cache.busy = true;
  probeMtu6Once().then((r) => {
    _mtu6Cache = { at: Date.now(), data: r, busy: false };
    try { console.log('net: IPv6 大包自检 → ' + (r.ok ? r.detail : (r.unknown ? ('无法判断：' + r.detail) : ('不通：' + r.detail)))); } catch { }
  }).catch(() => { _mtu6Cache = { at: Date.now(), data: { at: Date.now(), ok: false, unknown: true, detail: '探测异常' }, busy: false }; });
}
try { setTimeout(probeMtu6Refresh, 12000); } catch { }
try { setInterval(probeMtu6Refresh, 10 * 60 * 1000).unref?.(); } catch { }

let _netcheckCache = { at: 0, data: null, running: false };
const NETCHECK_TTL_MS = 60 * 1000;
const NETCHECK_MIN_GAP_MS = 15 * 1000;

function runNetcheckOnce() {
  return new Promise((resolve) => {
    const exe = resolveTailscaleExe();
    if (!exe) {
      return resolve({ ok: false, at: Date.now(), error: '这台电脑没装 Tailscale（或没在运行）', hint: '装好并登录后再体检。' });
    }
    // stderr 单独丢弃：实测它会写 `portmap: monitor: gateway and self IP changed ...` 这类日志。
    // execFile 天然把 stdout/stderr 分开，不会像 shell 的 2>&1 那样混进来。
    execFile(exe, ['netcheck'], { timeout: 45000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const at = Date.now();
      const parsed = parseNetcheckText(String(stdout || ''));
      if (!parsed.ok) {
        const se = String(stderr || '').split(/\r?\n/).map((x) => x.trim()).filter(Boolean).pop() || '';
        return resolve({ ok: false, at, error: parsed.error || se || String((err && err.message) || 'netcheck 失败'), hint: '体检没成，可以直接重试。' });
      }
      parsed.at = at;
      resolve(parsed);
    });
  });
}

async function tailscaleNetcheck(force) {
  const now = Date.now();
  const cached = _netcheckCache.data;
  // 把 IPv6 大包自检 + UPnP 公网直连候选一起回给页面（都是后台缓存，零延迟）
  const withMtu6 = (o) => Object.assign({}, o, {
    mtu6: _mtu6Cache.data || null,
    // 2026-11-26：体检要能回答"这台有没有第三条免费路（UPnP 公网候选）"，
    // 否则"两台都不可用"时页面只能建议改 APN，而对方手机压根没有 IPv6。
    publicDirect: (function () {
      try {
        return {
          on: !!RTC264_PUBLIC_ON, ok: !!RTC264_PUBLIC.ok,
          ip: RTC264_PUBLIC.ok ? RTC264_PUBLIC.ip : '', port: RTC264_PUBLIC.port || 0,
          err: RTC264_PUBLIC.err || ''
        };
      } catch (e) { return null; }
    })()
  });
  const age = cached ? (now - _netcheckCache.at) : -1;
  const fresh = !!(cached && age >= 0 && age < NETCHECK_TTL_MS);
  if (fresh && !force) return withMtu6(Object.assign({}, cached, { cached: true, ageMs: age }));
  if (_netcheckCache.running) {
    const busyHint = '体检正在进行（约 10~20 秒），稍等一下再点。';
    return withMtu6(cached ? Object.assign({}, cached, { cached: true, busy: true, ageMs: age, hint: busyHint })
      : { ok: false, busy: true, at: now, hint: busyHint });
  }
  // 强制刷新也限速：15 秒内重复点只回缓存，避免把 netcheck 打成连续探测
  if (cached && age >= 0 && age < NETCHECK_MIN_GAP_MS) return withMtu6(Object.assign({}, cached, { cached: true, ageMs: age }));
  _netcheckCache.running = true;
  try {
    const r = await runNetcheckOnce();
    // 只缓存成功结果：失败不写永久状态，下一次点按钮会真再跑一遍
    _netcheckCache = r.ok ? { at: Date.now(), data: r, running: false } : { at: 0, data: null, running: false };
    return withMtu6(r);
  } catch (e) {
    _netcheckCache = { at: 0, data: null, running: false };
    return { ok: false, at: Date.now(), error: String((e && e.message) || e), hint: '体检失败，可以直接重试。' };
  }
}

let _funnelCache = { at: 0, data: null };
const FUNNEL_TTL_MS = 30 * 1000;

function runFunnelStatus(screenPort) {
  return new Promise((resolve) => {
    const port = Number(screenPort) || 0;
    const exe = resolveTailscaleExe();
    if (!exe) {
      return resolve({ ok: false, on: false, exposingScreen: false, port, at: Date.now(), error: '这台电脑没装 Tailscale（或没在运行）', hint: '' });
    }
    execFile(exe, ['funnel', 'status'], { timeout: 15000, windowsHide: true, maxBuffer: 2 * 1024 * 1024 }, (err, stdout) => {
      const raw = String(stdout || '');
      const at = Date.now();
      if (!raw.trim()) {
        return resolve({ ok: false, on: false, exposingScreen: false, port, at, error: String((err && err.message) || 'funnel status 没有输出'), hint: '读不到 Funnel 状态，可以直接重试。' });
      }
      const r = parseFunnelStatus(raw, port);
      r.at = at;
      resolve(r);
    });
  });
}

async function tailscaleFunnelStatus(screenPort) {
  const now = Date.now();
  if (_funnelCache.data && (now - _funnelCache.at) < FUNNEL_TTL_MS) {
    return Object.assign({}, _funnelCache.data, { cached: true });
  }
  const r = await runFunnelStatus(screenPort);
  if (r.ok) _funnelCache = { at: Date.now(), data: r };
  return r;
}

async function tailscaleSummary() {
  const t = await tailscaleStatusRaw();
  const out = {
    installed: !!t.installed,
    ok: !!(t.json),
    backendState: '',
    running: false,       // 服务在跑且已登录
    online: false,        // 能连上 tailnet 控制面
    version: '',
    tun: false,
    dnsName: '',
    ips: [],
    onlinePeers: 0,
    peerTotal: 0,
    peers: [],
    health: [],
    hint: '',
    error: String(t.error || '')
  };
  // 2026-11-22：服务端巡检（autostart.ps1 每 2 分钟跑一次）发现的 Tailscale 问题并进来，
  // 手机上的「网络 / Tailscale」面板就能看到服务端判断，而不只是页面实时探测。
  try {
    const af = join(HERE, 'tailscale-alert.json');
    const txt = readFileSync(af, 'utf8').replace(/^\uFEFF/, '');
    const aj = JSON.parse(txt);
    if (aj && aj.code) {
      out.gateAlert = { code: String(aj.code), msg: String(aj.msg || ''), at: String(aj.at || '') };
    }
  } catch { }  if (!t.installed) {
    out.hint = '这台电脑还没装 Tailscale。点下面的「安装 Tailscale」，装完用手机同一个账号登录。';
    return out;
  }
  if (!t.json) {
    out.backendState = 'NoService';
    out.hint = 'Tailscale 服务没在运行。打开开始菜单里的 Tailscale（或重启电脑），登录后状态会变成「已连接」。';
    return out;
  }
  const j = t.json || {};
  out.backendState = String(j.BackendState || '');
  out.version = String(j.Version || '').split('-')[0];
  out.tun = !!j.TUN;
  const self = j.Self || {};
  out.dnsName = String(self.DNSName || '').replace(/\.$/, '');
  // 2026-11-24【中继区域归因】：自己（电脑）的家 DERP 是哪一个 —— 用户问"为什么电脑和手机走的不是同一个中继"，
  // 答案就在这两个字段：Self.DERP 是电脑自己的家；对端 peer 的 Relay 是"电脑到它"实际用的中继。
  // 两端家不同时会 DERP→DERP 转发（亚洲→欧洲再回头），往返延迟是两段之和，这解释了 500~800ms。
  out.selfDerp = String(self.DERP || '');
  try {
    const regions = (j.DERPMap && j.DERPMap.Regions) ? j.DERPMap.Regions : {};
    const rg = regions[out.selfDerp];
    out.selfDerpCity = rg ? String(rg.City || rg.CityCode || '') : '';
  } catch { }
  out.ips = (Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).map(String).filter((x) => x && x.indexOf(':') < 0);
  out.online = !!self.Online;
  out.running = out.backendState === 'Running';
  // 2026-11-11：节点密钥到期时间。Tailscale 默认 180 天后过期，到期那一刻**这台机器在手机上
  // 所有入口会突然打不开**（要重新授权）。对我们的场景（人不在电脑前）这等于一次售后事故，
  // 所以必须提前在页面里看得见，而不是等客户来报"昨天还好今天连不上"。
  // 注意：关闭 key expiry 时 JSON 给的是 0001-01-01，要当成"不过期"（这是好事），不能算已过期。
  try {
    const kx = self.KeyExpiry ? new Date(self.KeyExpiry) : null;
    if (kx && !isNaN(kx.getTime()) && kx.getFullYear() > 2000) {
      out.keyExpiry = kx.toISOString();
      out.keyExpiryDays = Math.floor((kx.getTime() - Date.now()) / 86400000);
    } else {
      out.keyExpiry = '';
      out.keyExpiryDays = null;   // null = 已关闭过期
    }
  } catch { out.keyExpiry = ''; out.keyExpiryDays = null; }
  const peersObj = (j.Peer && typeof j.Peer === 'object') ? j.Peer : {};
  const peers = [];
  for (const k of Object.keys(peersObj)) {
    const p = peersObj[k] || {};
    peers.push({
      host: String(p.HostName || p.DNSName || '未命名'),
      os: String(p.OS || ''),
      online: !!p.Online,
      direct: !!String(p.CurAddr || '').trim(),      // 有 CurAddr = 走直连；没有 = 走 DERP 中继
      // 2026-11-23【IPv6 视角】：直连"方式"对排查意义完全不同 ——
      //   ipv6：点对点、天然没有 NAT、最稳（现场走的就是这条，才解释得通"对称 NAT 却直连"）
      //   ipv4：靠 NAT 打洞，可能随时退回中继
      //   relay：没有直连地址，确定慢
      // CurAddr 以 "[" 开头 = IPv6 地址（形如 [2409:...]:42143）；数字开头 = IPv4。
      curAddr: String(p.CurAddr || ''),
      // 2026-11-24【打洞诊断】：对端上报的候选地址数量。0 = 一个候选都没报（只能中继），
      // 这通常意味着对端被其它 VPN/代理接管、或 UDP 被禁、或 Tailscale 没跑在正常网络栈上。
      addrCount: Array.isArray(p.Addrs) ? p.Addrs.length : 0,
      kind: (function () {
        const a = String(p.CurAddr || '').trim();
        if (!a) return 'relay';
        return a.charAt(0) === '[' ? 'ipv6' : 'ipv4';
      })(),
      relay: String(p.Relay || '').toLowerCase(),
      relayZh: derpZh(p.Relay),                      // 2026-11-11（B1）：sin→新加坡，页面直接说人话
      // 2026-11-26【活跃度·中继判定的前提】：Tailscale 是"先 DERP 保底，跑起来才升级直连"，
      // 所以必须先回答"这个 peer 现在到底在不在走流量"，否则一台息屏的平板也能把整台电脑的自动档压死。
      // 取 LastHandshake / LastWrite 里**较新的那个**：
      //   · LastHandshake 是零值（0001-01-01 = 从未握手）时必须判 null，**绝不能当成"0 秒前"**
      //     （`Number(null)===0` 的坑已经在 policy.mjs 的单测里现过一次）；
      //   · WireGuard 健康会话每 120 秒重握手，所以阈值在下游按 150 秒算。
      hsAgeMs: (function () {
        try {
          let best = 0;
          for (const s of [p.LastHandshake, p.LastWrite]) {
            const t = Date.parse(String(s || ''));
            if (Number.isFinite(t) && t > best) best = t;
          }
          if (!best || best < Date.parse('2000-01-01T00:00:00Z')) return null;
          return Date.now() - best;
        } catch (e) { return null; }
      })(),
      peerRelay: !!p.PeerRelay,                      // 1.104.2 有这字段：走 tailnet 内 peer 中转
      tunnel: !!p.ExitNode
    });
  }
  peers.sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0));
  out.peerTotal = peers.length;
  out.onlinePeers = peers.filter((p) => p.online).length;
  out.peers = peers.slice(0, 8);
  out.health = (Array.isArray(j.Health) ? j.Health : []).map(String).filter(Boolean).slice(0, 3);
  // 2026-11-22：巡检告警必须放在这次赋值**之后**（上面的赋值会覆盖 out.health）
  if (out.gateAlert && out.gateAlert.code) {
    out.health.push('服务端巡检（每 2 分钟）：' + (out.gateAlert.msg || out.gateAlert.code) + '（' + String(out.gateAlert.at || '').replace('T', ' ').slice(0, 19) + '）');
  }
  if (out.backendState === 'NeedsLogin') out.hint = 'Tailscale 已安装但还没登录。打开 Tailscale 点「Log in」，用手机同一个账号。';
  else if (out.backendState === 'Stopped') out.hint = 'Tailscale 服务已停止。打开 Tailscale 让它恢复运行。';
  else if (!out.running) out.hint = 'Tailscale 状态异常（' + (out.backendState || '未知') + '）。打开 Tailscale 看看，或重启一次。';
  else if (!out.online) out.hint = 'Tailscale 在运行但没连上 tailnet：先检查网络；如果开着代理/VPN，先关掉再试。';
  return out;
}

// ---- 文本剪贴板（2026-11-03，A5 第一步）-------------------------------------
// 手机 ↔ 电脑之间传一段文字（验证码、链接、命令）。走系统剪贴板，所以电脑上的 Ctrl+V 直接可用。
// 安全/稳定：
//   · 只走鉴权后的接口（默认就是"必须密钥"），文本长度上限 64KB；
//   · 写剪贴板时**文本不进命令行**：先落临时文件，PowerShell 从文件读，避免引号/转义/注入；
//   · PowerShell 超时 5 秒，失败如实返回，不影响画面。
const CLIP_MAX_BYTES = 64 * 1024;
function readSystemClipboard() {
  return new Promise((resolve) => {
    // 2026-11-19（真机踩到）：超时从 5 秒放宽到 12 秒。
    // 现场：编码器抖动/机器繁忙时，PowerShell 冷启动就超过 5 秒 → 剪贴板接口报 500，
    // 而用户看到的只是"发送失败"，很容易误判成功能坏了。剪贴板不是热路径，宁可多等。
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; Get-Clipboard -Raw'],
      { timeout: 12000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        if (err) return resolve({ ok: false, error: String((err && err.message) || err) });
        resolve({ ok: true, text: String(stdout || '') });
      });
  });
}
function writeSystemClipboard(text) {
  return new Promise((resolve) => {
    const tmp = join(process.env.TEMP || '.', 'pa-clip-' + Date.now() + '-' + Math.random().toString(16).slice(2) + '.txt');
    try { writeFileSync(tmp, text, 'utf8'); } catch (e) { return resolve({ ok: false, error: '写临时文件失败：' + ((e && e.message) || e) }); }
    const ps = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; '
      + '$t=Get-Content -LiteralPath \'' + tmp.replace(/'/g, "''") + '\' -Raw -Encoding UTF8; Set-Clipboard -Value $t';
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { timeout: 12000, windowsHide: true }, (err) => {
        try { unlinkSync(tmp); } catch { }
        if (err) return resolve({ ok: false, error: String((err && err.message) || err) });
        resolve({ ok: true });
      });
  });
}

// ---- 小文件传输（2026-11-03，A5 第二步）--------------------------------------
// 手机 → 电脑：POST /file?name=<文件名>（原始字节流，≤32MB），存到 用户\Downloads\PhoneAccess\。
// 查看/回传：GET /files 列表、GET /file?name= 下载。
// 安全边界：
//   · **只开放这个固定目录**，不能读电脑上任意文件（不接受路径、只接受相对文件名）；
//   · 文件名做白名单清洗（去目录/控制字符/保留名/结尾点和空格），长度上限 120；
//   · 上传大小上限 32MB，超过直接断开；文件名重名自动加 (1)(2)…
//   · 走默认鉴权（必须密钥/cookie），和画面接口同一套。
// 2026-11-10：接收目录改成**可配置**（用户要求"能改路径"）。默认仍是 下载\PhoneAccess。
// 状态存在安装目录的 files-dir.json；手机端「传文件 → 保存到 → 更改位置」改的就是它。
// 运行时所有用到的地方都现读 UPLOAD_DIR（下面是 let，不要改成 const）；
// 请求处理器里的 STAGING_DIR 是每请求现算的，会跟着变。
const DEFAULT_UPLOAD_DIR = join(process.env.USERPROFILE || HERE, 'Downloads', 'PhoneAccess');
const UPLOAD_DIR_STATE = join(HERE, 'files-dir.json');
let UPLOAD_DIR = DEFAULT_UPLOAD_DIR;
try {
  const s = JSON.parse(readFileSync(UPLOAD_DIR_STATE, 'utf8').replace(/^\uFEFF/, ''));
  if (s && typeof s.dir === 'string' && /^([A-Za-z]:[\\/]|\\\\)/.test(s.dir)) UPLOAD_DIR = s.dir;
} catch { }
const STAGING_DIR = join(UPLOAD_DIR, '.staging');   // 启动清理用；请求处理器里另有每请求现算的
function saveUploadDir() {
  try { writeFileSync(UPLOAD_DIR_STATE, JSON.stringify({ dir: UPLOAD_DIR, at: Date.now() }), 'utf8'); } catch { }
}
function validAbsDir(p) {
  return typeof p === 'string' && p.length > 2 && p.length < 220 && /^([A-Za-z]:[\\/]|\\\\)/.test(p);
}
// 启动时清理超过 7 天的残留分片会话（20GB 级上传中断会占很大空间）
try {
  for (const d of readdirSync(STAGING_DIR)) {
    const dir = join(STAGING_DIR, d);
    let meta = null;
    try { meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { }
    const age = Date.now() - Number((meta && meta.created) || 0);
    if (!meta || age > 7 * 86400000) { try { rmSync(dir, { recursive: true, force: true }); } catch { } }
  }
} catch { }
const UPLOAD_MAX = 20 * 1024 * 1024 * 1024;   // 大文件：上限 20GB（局域网直传，速度就是 Wi-Fi 上限）
// USB 网络共享（RNDIS）的网卡 IP：手机 USB 连电脑后通常会出现一个新网卡，速度远高于 Wi-Fi/热点。
// 用 Get-NetAdapter 的 InterfaceDescription 判断（os.networkInterfaces 只给"以太网 N"这种别名），缓存 60 秒。
let _usbIpsCache = { at: 0, ips: [] };
let _usbRefreshing = false;
// 异步刷新（execFile 不阻塞事件循环）：HTTP 请求只读缓存，避免 PowerShell 冷启动卡住整台服务
function refreshUsbLanIps(cb) {
  if (_usbRefreshing) { if (cb) cb(); return; }
  _usbRefreshing = true;
  const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const cmd = "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.InterfaceDescription -match 'RNDIS|Remote NDIS|USB' } | ForEach-Object { Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $_.IPAddress } }";
  execFile(psExe, ['-NoProfile', '-Command', cmd], { timeout: 8000, windowsHide: true }, (err, out) => {
    _usbRefreshing = false;
    let ips = [];
    if (!err) ips = String(out || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s));
    _usbIpsCache = { at: Date.now(), ips: ips };
    if (cb) cb();
  });
}
function usbLanIps() {
  const now = Date.now();
  if (now - _usbIpsCache.at > 60000) refreshUsbLanIps();
  return _usbIpsCache.ips;
}
// 哪些局域网端口被"产品相关的 Block 规则"挡住（只读查询，不需要管理员）：
// 旧安装器留下的 "DSH phone access : block lan 8660" 会让 8660 超时，页面要自动优先用没被挡的端口。
let _blockedPorts = { at: 0, ports: [] };
let _blockedRefreshing = false;
function refreshBlockedPorts(cb) {
  if (_blockedRefreshing) { if (cb) cb(); return; }
  _blockedRefreshing = true;
  const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const cmd = "Get-NetFirewallRule -Direction Inbound -Action Block -ErrorAction SilentlyContinue | Where-Object { $_.Enabled -eq 'True' -and $_.DisplayName -match 'phone ?access|轻屏' } | ForEach-Object { $pf = Get-NetFirewallPortFilter -AssociatedNetFirewallRule $_ -ErrorAction SilentlyContinue; if ($pf) { ($pf.LocalPort -join ',') } }";
  execFile(psExe, ['-NoProfile', '-Command', cmd], { timeout: 8000, windowsHide: true }, (err, out) => {
    _blockedRefreshing = false;
    let ports = [];
    if (!err) {
      ports = String(out || '').split(/[\s,]+/).map((s) => Number(s)).filter((n) => Number.isFinite(n) && n > 0);
      ports = [...new Set(ports)];
    }
    _blockedPorts = { at: Date.now(), ports: ports };
    if (cb) cb();
  });
}
function blockedPortsNow() {
  if (Date.now() - _blockedPorts.at > 60000) refreshBlockedPorts();
  return _blockedPorts.ports;
}
setTimeout(() => { try { refreshBlockedPorts(); } catch { } }, 5000);

// 真实可用的局域网 IPv4：只认"网卡 Up"的接口（Windows 在网卡断开后仍会保留 IP 配置，
// os.networkInterfaces() 也可能继续返回旧地址——实测拔掉 Wi-Fi/关掉 USB 共享后仍显示旧 IP，
// 面板就会给客户一个连不上的死地址）。用 Get-NetIPAddress + Get-NetAdapter 状态过滤，缓存 5 秒。
let _lanIps = { at: 0, ips: [] };
let _lanRefreshing = false;
function refreshLanIps(cb) {
  if (_lanRefreshing) { if (cb) cb(); return; }
  _lanRefreshing = true;
  const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const cmd = "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' -and $_.InterfaceDescription -notmatch 'VMware|VirtualBox|Hyper-V|Loopback|Tailscale|WSL|Bluetooth' } | ForEach-Object { Get-NetIPAddress -InterfaceIndex $_.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -match '^(10\\.|192\\.168\\.|172\\.(1[6-9]|2[0-9]|3[0-1])\\.)' } | ForEach-Object { $_.IPAddress } }";
  execFile(psExe, ['-NoProfile', '-Command', cmd], { timeout: 8000, windowsHide: true }, (err, out) => {
    _lanRefreshing = false;
    let ips = [];
    if (!err) ips = String(out || '').split(/\r?\n/).map((s) => s.trim()).filter((s) => /^\d+\.\d+\.\d+\.\d+$/.test(s));
    _lanIps = { at: Date.now(), ips: [...new Set(ips)] };
    if (cb) cb();
  });
}
function lanIpsNow() {
  if (Date.now() - _lanIps.at > 5000) refreshLanIps();
  return _lanIps.ips;
}

// 启动时预热一次（手机 USB 共享一出现，下一次 /offline-info 就能带上）
setTimeout(() => { try { refreshUsbLanIps(); } catch { } }, 4000);

// 允许浏览/下载的根目录（桌面/下载/文档/图片）：不开放整个用户目录，避免密钥泄露时被读走 .ssh 等敏感文件
function fileRoots() {
  const home = process.env.USERPROFILE || '';
  const list = [desktopDir(), join(home, 'Downloads'), join(home, 'Documents'), join(home, 'Pictures')];
  return list.filter((p) => { try { return statSync(p).isDirectory(); } catch { return false; } });
}
function pathUnderRoots(real) {
  const rl = String(real).toLowerCase();
  return fileRoots().some((r) => {
    const a = resolve(r).toLowerCase();
    return rl === a || rl.startsWith(a + '\\');
  });
}

// 真实桌面路径（可能被重定向到 D:\...）；reg.exe 输出是系统代码页，中文机按 GBK 解
let _deskCache = null;
function desktopDir() {
  if (_deskCache) return _deskCache;
  const home = process.env.USERPROFILE || '';
  let desk = join(home, 'Desktop');
  try {
    const raw = execFileSync('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders', '/v', 'Desktop'], { timeout: 3000, windowsHide: true });
    let txt = '';
    try { txt = new TextDecoder('gbk').decode(raw); } catch { txt = Buffer.from(raw).toString('utf8'); }
    const m = txt.match(/Desktop\s+REG_\w+\s+(.+)/);
    if (m && m[1]) desk = String(m[1]).trim().replace(/%USERPROFILE%/i, home);
  } catch { }
  _deskCache = desk;
  return desk;
}   // 大文件：上限 20GB（局域网直传，速度就是 Wi-Fi 上限）
function safeUploadName(raw) {
  let n = String(raw || '').replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').trim();
  n = n.replace(/^\.+/, '').replace(/[. ]+$/, '');
  if (!n) return '';
  if (n.length > 120) {
    const ext = (n.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0];
    n = n.slice(0, Math.max(1, 120 - ext.length)) + ext;
  }
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(n)) n = '_' + n;
  return n;
}
function uniqueUploadPath(name) {
  let candidate = join(UPLOAD_DIR, name);
  let n = 1;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  while (true) {
    try { statSync(candidate); } catch { return candidate; }
    if (n > 99) return join(UPLOAD_DIR, stem + '-' + Date.now() + ext);
    candidate = join(UPLOAD_DIR, stem + '(' + n + ')' + ext);
    n++;
  }
}
function listUploads() {
  const out = [];
  try {
    for (const name of readdirSync(UPLOAD_DIR)) {
      let st = null;
      try { st = statSync(join(UPLOAD_DIR, name)); } catch { continue; }
      if (!st || !st.isFile()) continue;
      out.push({ name: name, size: st.size, at: Math.round(st.mtimeMs) });
    }
  } catch { }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, 50);
}

// ---- 高性能模式（Sunshine/Moonlight）服务端代理（2026-11-03，S3）--------------------
// 客户电脑上由 sunshine-integration.ps1 装好 Sunshine 并生成随机凭据（sunshine-credentials.json）。
// 手机页只需要「看状态 / 看等待配对的设备 / 提交 PIN」三件事，这里把 Sunshine 的本地 API
// （https://127.0.0.1:47990，自签证书 + Basic Auth）包一层，凭据只在服务端，不下发到页面。
//
// 安全：这三个接口都在默认鉴权之后；凭据文件只允许本进程读；PIN 只转发给本机 Sunshine。
const SUNSHINE_EXE = 'C:\\Program Files\\Sunshine\\sunshine.exe';
const SUNSHINE_CONF = 'C:\\Program Files\\Sunshine\\config\\sunshine.conf';
const SUNSHINE_CRED_FILE = join(HERE, 'sunshine-credentials.json');
// Sunshine 绑 tailnet IP 时**不监听回环**，本地代理必须跟着 conf 的 bind_address 走；
// 否则 /sunshine-status 永远「未运行」、配对接口全部连不上（2026-11-03 真机踩到）。
let sunshineHostCache = { stamp: '', host: '' };
function sunshineHost() {
  try {
    const st = statSync(SUNSHINE_CONF);
    const stamp = String(st.mtimeMs);
    if (stamp !== sunshineHostCache.stamp) {
      let h = '';
      try {
        const txt = readFileSync(SUNSHINE_CONF, 'utf8');
        const m = txt.match(/^\s*bind_address\s*=\s*(\S+)\s*$/m);
        if (m) h = String(m[1]).trim();
      } catch { }
      const tailnet = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h);
      if (!(tailnet || h === '127.0.0.1' || h === 'localhost')) h = '127.0.0.1';
      sunshineHostCache = { stamp: stamp, host: h };
    }
    return sunshineHostCache.host || '127.0.0.1';
  } catch {
    return '127.0.0.1';
  }
}
function readSunshineCreds() {
  const j = readJsonLoose(SUNSHINE_CRED_FILE);
  if (j && j.username && j.password) return { username: String(j.username), password: String(j.password) };
  return null;
}
// 2026-11-08：给高性能模式加一条专属日志（只记状态码和截断后的响应体，不落任何凭据），
// 以后手机上报"配对失败 HTTP 401"时，直接在电脑上看 sunshine-proxy.log 就知道是
// "凭据与 Sunshine 不一致"还是"Sunshine 在重启"。同时把 401 自动重试一次。
function sunshineProxyLog(line) {
  try {
    const f = join(HERE, 'sunshine-proxy.log');
    try { if (statSync(f).size > 512 * 1024) renameSync(f, f + '.1'); } catch { }
    appendFileSync(f, new Date().toISOString() + ' ' + String(line).replace(/[\r\n]+/g, ' ').slice(0, 400) + '\n');
  } catch { }
}
function sunshineApi(method, apiPath, body, timeoutMs = 8000) {
  return sunshineApiOnce(method, apiPath, body, timeoutMs).then((r) => {
    // 401 多半是 Sunshine 刚重启/状态还没加载完（我们的凭据是文件读的，本身不会变）。
    // 重试一次；仍 401 才判定为"凭据不一致"，由页面引导点「修复凭据」。
    if (r && r.httpStatus === 401) {
      sunshineProxyLog(method + ' ' + apiPath + ' -> 401，350ms 后重试一次');
      return new Promise((res) => setTimeout(res, 350)).then(() => sunshineApiOnce(method, apiPath, body, timeoutMs));
    }
    return r;
  });
}
function sunshineApiOnce(method, apiPath, body, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const creds = readSunshineCreds();
    if (!creds) return resolve({ ok: false, httpStatus: 0, error: 'no-credentials', body: '' });
    let data = '';
    let settled = false;
    const done = (obj) => { if (!settled) { settled = true; resolve(obj); } };
    let req;
    try {
      req = https.request({
        host: sunshineHost(),
        port: 47990,
        path: apiPath,
        method: method,
        rejectUnauthorized: false,
        timeout: timeoutMs,
        headers: {
          authorization: 'Basic ' + Buffer.from(creds.username + ':' + creds.password).toString('base64'),
          'content-type': 'application/json',
          'user-agent': 'PhoneAccess-Sunshine-Proxy'
        }
      }, (res) => {
        res.on('data', (c) => { data += c; if (data.length > 256 * 1024) { try { res.destroy(); } catch { } } });
        res.on('end', () => { const out = { ok: res.statusCode >= 200 && res.statusCode < 300, httpStatus: res.statusCode, body: data }; if (!out.ok) sunshineProxyLog(method + ' ' + apiPath + ' -> ' + res.statusCode + ' ' + String(data || '').slice(0, 200)); done(out); });
        res.on('error', (e) => done({ ok: false, httpStatus: res.statusCode || 0, error: String((e && e.message) || e), body: data }));
      });
    } catch (e) {
      return done({ ok: false, httpStatus: 0, error: String((e && e.message) || e), body: '' });
    }
    req.on('timeout', () => { try { req.destroy(new Error('timeout')); } catch { } });
    req.on('error', (e) => done({ ok: false, httpStatus: 0, error: String((e && e.message) || e), body: data }));
    // 2026-11-07 修：调用方可能传对象，也可能传已序列化的 JSON 字符串；
    // 原来一律 JSON.stringify，字符串会被二次转义 → Sunshine 收到非法 JSON（400）。
    if (body) { try { req.write(typeof body === 'string' ? body : JSON.stringify(body)); } catch { } }
    req.end();
  });
}
// 2026-11-08：统计"已配对客户端数量"。反复配对会在 Sunshine 里堆出多条同名证书，
// 客户端（Moonlight）随后就报 401 / Certificate verification failed —— 面板据此提前提醒。
let sunshineClientsCache = { at: 0, count: 0, names: [] };
async function sunshineClientStats() {
  if (Date.now() - sunshineClientsCache.at < 10000) return sunshineClientsCache;
  const r = await sunshineApiOnce('GET', '/api/clients/list', null, 5000);
  let count = 0, names = [];
  try {
    const j = JSON.parse(r.body || '{}');
    const list = Array.isArray(j && j.named_certs) ? j.named_certs : [];
    const enabled = list.filter((x) => x && x.enabled !== false);
    count = enabled.length;
    names = enabled.map((x) => String(x.name || ''));
  } catch { }
  sunshineClientsCache = { at: Date.now(), count: count, names: names };
  return sunshineClientsCache;
}
function sunshineWebUp() {
  return new Promise((resolve) => {
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; resolve(v); } };
    let sock;
    try { sock = net.connect(47990, sunshineHost()); } catch { return done(false); }
    sock.setTimeout(900);
    sock.once('connect', () => { try { sock.destroy(); } catch { } done(true); });
    sock.once('timeout', () => { try { sock.destroy(); } catch { } done(false); });
    sock.once('error', () => { try { sock.destroy(); } catch { } done(false); });
  });
}

// 读"是否授权"。
//
// 改动（独立审查 H3）：原来这里直接把 licence.state.json 里的 usable 字段当作结论。
// 但那是本机一个普通 JSON 文件——客户（或任何恶意程序）随手写一个
//   {"usable": true}
// 就能白嫖整个产品。等于许可证形同虚设。
//
// 现在的权威判定：**由本进程自己验 licence.json 的 RSA 签名**（checkLicenceObject），
// 猜不出来的东西才叫授权。licence.state.json 降级为"只提供展示信息"
// （机器码、客户名、branding、support），它的 usable 字段一律忽略。
//
// 残留风险（诚实记录）：机器码来自 state 文件，仍是可写的。理论上可以把一台机器的
// 许可证连同一个伪造的 machineCode 一起搬过来。但那需要同时伪造机器码字段，
// 比"翻一个 true"要麻烦得多；而纯客户端授权在原理上就挡不住有决心的破解者。
// 这里的目标是"防随手转发/防随手解锁"，不是"防逆向"。
function readLicence() {
  let stateMtime = -1;
  let liveMtime = -1;
  try { stateMtime = statSync(LICENCE_STATE_FILE).mtimeMs; } catch { }
  try { liveMtime = statSync(LICENCE_FILE).mtimeMs; } catch { }
  // 缓存键必须把**两个文件各自的时间**都带上，而且不能取最大值。
  // 踩过的坑：写成 Math.max(状态文件时间, 许可证时间) 时，因为守护进程每 8 秒重写
  // 状态文件、它的时间几乎总是更新，于是"删掉 licence.json"不会改变这个最大值，
  // 缓存命中 → 继续返回旧的"已授权" → 画面在软停状态下照样能看。
  // 用复合键就不存在这个问题：任何一个文件被删/被改，键都变。
  const stamp = String(stateMtime) + '|' + String(liveMtime);

  if (stamp === licenceCache.stamp && licenceCache.data) return licenceCache.data;

  // 展示信息（不可信，仅用于显示）
  let disp = {};
  disp = readJsonLoose(LICENCE_STATE_FILE) || {};

  // 权威判定
  let doc = null;
  doc = readJsonLoose(LICENCE_FILE);
  const machine = readMachineCode();
  const machineAlt = readMachineCodeAlt();
  let chk;
  if (!doc) {
    chk = { ok: false, state: 'missing', message: '这台电脑还没有许可证。' };
  } else {
    chk = checkLicenceObject(doc, machine, machineAlt);
  }

  const data = {
    usable: !!chk.ok,
    state: chk.state || (chk.ok ? 'ok' : 'error'),
    message: chk.message || '',
    // 页面「本机机器码」一律显示**当前算法**的机器码（v2，含 SMBIOS UUID）。
    // 2026-11-03 T2 之前这里是优先显示许可证里的 machine——老客户升级后会看到旧码，
    // 续费时把旧码发回来，又绑回 v1，撞码问题白修了。
    machineCode: machine || (chk.payload && chk.payload.machine) || String(disp.machineCode || ''),

    name: (chk.payload && chk.payload.name) || '',
    issued: (chk.payload && chk.payload.issued) || '',
    // 永久许可证在 payload 里存空字符串，对外统一显示成 never（页面和报告都用这个值）
    expires: chk.ok ? ((chk.payload && chk.payload.expires) || 'never') : '',
    edition: (chk.payload && chk.payload.edition) || '',
    // 展示用：购买/捐赠入口由 PowerShell 扫 branding 目录得出，与授权无关
    support: disp.support || null,
    branding: disp.branding || null,
    // 2026-11-08 删除 7 天试用：产品完全免费，状态里不再有到期块，effectiveUsable 恒为 true。
    // effectiveUsable 是页面/发帧/并发上限**统一**要读的那个字段；usable 仍然只表示"有正式许可证"。
    effectiveUsable: true
  };
  licenceCache = { stamp: stamp, data: data };
  return data;
}

// 2026-11-08 删除 7 天试用：产品完全免费，谁都是全功能 —— 这个判断恒为 true。
// 画面发帧、并发上限、页面解锁、高性能模式都还调它，但不再有任何分支会因为没许可证而收紧。
function isFullFunction() {
  return true;
}

// ---- 许可证验签（Node 侧）----------------------------------------------------
// 为什么要在 Node 里再实现一遍：客户现在可以直接在手机上把许可证"粘贴"进来，
// 服务端接到内容后必须先验签再落盘，不能把客户递来的任意内容写进 licence.json。
// 规范化和 licence.ps1 的 Get-LicencePayloadString 必须逐字节一致：
//   name \n machine \n issued \n expires(空=>never) \n edition \n ver
// 公钥对应 seller-keys\private.xml，换私钥时这里和 licence.ps1 都要同步改。
const LICENCE_PUBLIC_N = '0fXt+uBcg+IKmrycblhXiD5L9nNXF1CoXxfPc9opkNGgzji3FvJL9RyDAipG+lbgugLCkZSSftkOve/HhTzoW9QfEixV4VPwHz5aOMo5+r6H39i1htpRbZnE54Z4d+lftsOjZKO9C5g9QH7TaNNrrmUFlinnPe+5ilebgDsJ013Bc1c5R0/kg3abA8GhLtBMGnUyZ75u3wAddyhTHBa+soGtGOQoL39BrY9vBjAa8DXHxU+EskhdcFViBvOvoDcJlG1y59eInUqO26qpHemc3xpMy1C8y3xED5p18cORRt1uLr83D5ZRJXTiF77Fjg+pU77GnXKkGmMrXccm/ZuMEQ==';
const LICENCE_PUBLIC_E = 'AQAB';

function licencePayloadText(p) {
  const exp = (p.expires == null || p.expires === '') ? 'never' : String(p.expires);
  return [p.name, p.machine, p.issued, exp, p.edition, p.ver]
    .map((x) => String(x == null ? '' : x)).join('\n');
}

function checkLicenceObject(doc, machineOverride, altOverride) {
  // 返回 { ok, state, message, payload }
  // machineOverride 由调用方提供（避免和 readLicence 互相递归）；
  // 不传时才回落到 readMachineCode()。
  if (!doc || typeof doc !== 'object') return { ok: false, state: 'bad-format', message: '内容不是许可证格式' };
  const p = doc.payload;
  const sig = doc.sig;
  if (!p || typeof p !== 'object') return { ok: false, state: 'bad-format', message: '许可证缺少 payload' };
  if (!sig || typeof sig !== 'string') return { ok: false, state: 'bad-format', message: '许可证缺少签名' };
  if (!p.machine || !p.name || !p.ver) return { ok: false, state: 'bad-format', message: '许可证字段不全' };

  // 改动（独立审查 M2）：强制六个字段都是**字符串**。
  // 原来 Node 用 String(x) 规范化、PowerShell 用 [string]$x，两者在布尔值上结果不同
  // （"true" vs "True"），数字/数组/null 也有各自的差异。而签名覆盖的正是这个字符串，
  // 所以只要字段类型不确定，就有"一边验过、一边验不过"的可能。
  // 我们的签发工具本来只写字符串，所以这里直接拒绝非字符串即可彻底消除这一类问题，
  // 不需要让两边都去模拟对方的类型转换语义。
  for (const f of ['name', 'machine', 'issued', 'expires', 'edition', 'ver']) {
    if (typeof p[f] !== 'string') {
      return { ok: false, state: 'bad-format', message: '许可证字段 ' + f + ' 类型不对（应为文本）' };
    }
  }

  // 改动（第二轮 P2-2 / H3-c）：六个字段里禁止 \r / \n。
  // 签名覆盖的 payload 是用 '\n' 把六个字段拼起来的，某个字段自身含换行时，
  // 同一段签名可以被重新切成另一种 payload（machine/expires 有校验兜底改不动，
  // 实际影响是 name/edition 的显示值可以被挪移）。两端一起拒绝最便宜，也不影响
  // 已签发的正常许可证（正常字段里不会有换行）。
  for (const f of ['name', 'machine', 'issued', 'expires', 'edition', 'ver']) {
    if (/[\r\n]/.test(p[f])) {
      return { ok: false, state: 'bad-format', message: '许可证字段 ' + f + ' 里不能有换行' };
    }
  }

  // 改动（第二轮 P2-3 / H3-d）：expires 是**全空白**（不是空字符串）要判格式错。
  // 空字符串表示永久（卖家工具签永久许可证就写 ""）；全空白是畸形数据，PowerShell 侧
  // 一直按 bad-format 拒，Node 原来 trim 后当永久放行了——两端必须一致。
  if (p.expires !== '' && String(p.expires).trim() === '') {
    return { ok: false, state: 'bad-format', message: '许可证的有效期字段只有空格（应为空或 YYYY-MM-DD）' };
  }

  let good = false;
  try {
    const key = createPublicKey({ key: { kty: 'RSA', n: LICENCE_PUBLIC_N, e: LICENCE_PUBLIC_E }, format: 'jwk' });
    const v = createVerify('RSA-SHA256');
    v.update(Buffer.from(licencePayloadText(p), 'utf8'));
    good = v.verify(key, Buffer.from(sig, 'base64'));
  } catch (e) {
    return { ok: false, state: 'bad-signature', message: '签名校验出错：' + e.message };
  }
  if (!good) return { ok: false, state: 'bad-signature', message: '签名不对（可能被改过，或者不是我们发的）' };

  // 改动（第二轮 P1-2 / H3-b）：本机机器码读不到时**直接判不可用**（fail-closed）。
  // 原来写的是 `if (mine && ...)` —— licence.state.json 缺失/损坏时 mine='' 就把整个
  // 机器码比对跳过了，于是任何一张泄漏出去的已签名许可证都能在这台机器上落地；
  // 而且只要守护进程没写过 state 文件（例如没跑守护），这个状态可以一直维持。
  // PowerShell 侧的 Test-Licence 在同样情况下返回 error（不可用），两边必须一致。
  const mine = String(machineOverride == null ? readMachineCode() : machineOverride || '').toUpperCase();
  const altCode = String(altOverride == null ? readMachineCodeAlt() : altOverride || '').toUpperCase();
  if (!mine) {
    return { ok: false, state: 'no-machine-code', message: '还没读到这台电脑的机器码。请等几秒（程序定期重算）或重启一次「轻屏」后再试。' };
  }
  // 改动（第二轮 P2-3 / H3-d）：机器码比较前 trim —— PowerShell 侧一直是 trim 的，
  // Node 侧原来不 trim，导致"末尾多个空格的许可证"一边过一边不过。方向上是往宽松统一，
  // 但机器码本身就是十六进制+连字符，trim 不会放过错误的机器。
  // 2026-11-03 T2：双算法兼容——v2（含 SMBIOS UUID）不匹配时再比 v1（老许可证）。
  const pm = String(p.machine).trim().toUpperCase();
  const okMachine = (pm === mine.trim()) || (!!altCode && pm === altCode.trim());
  if (!okMachine) {
    return { ok: false, state: 'machine-mismatch', message: '这是发给另一台电脑的许可证（本机机器码 ' + mine + '）' };
  }

  // 有效期：严格解析，解析不出来就**当作无效**（fail-closed）。
  // 改动（独立审查 L2）：原来是 `if (!isNaN(...) && ...)` —— 日期写成
  // "2026/12/31" 或 "abc" 时 isNaN 为真，整个过期检查被跳过，等于永久有效。
  // 现在只接受 YYYY-MM-DD，其余一律判为格式错误。
  const expStr = (p.expires == null) ? '' : String(p.expires).trim();
  if (expStr && expStr !== 'never') {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expStr);
    if (!m) return { ok: false, state: 'bad-format', message: '许可证的有效期格式不对（应为 YYYY-MM-DD）' };
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    // 改动（第二轮 P2-3 / H3-d）：到期判定改成**本地时区**的当天 23:59:59，
    // 与 PowerShell 侧（`$exp.Date -lt (Get-Date).Date`，本地日期）口径一致。
    // 原来用 Date.UTC 比本地日期晚约 8 小时，同一张到期许可证两端会得出不同结论。
    const exp = new Date(y, mo - 1, d, 23, 59, 59);
    // 反向校验：防止 2026-02-31 这种被 Date 自动进位的假日期（用本地方法读回，和上面构造一致）
    if (exp.getFullYear() !== y || (exp.getMonth() + 1) !== mo || exp.getDate() !== d) {
      return { ok: false, state: 'bad-format', message: '许可证的有效期不是真实日期' };
    }
    if (exp.getTime() < Date.now()) {
      return { ok: false, state: 'expired', message: '这张许可证已于 ' + expStr + ' 到期' };
    }
  }
  return { ok: true, state: 'ok', message: '许可证有效', payload: p };
}

// 客户可能粘过来三种形态，都接受：
//   1) 完整 JSON（含 payload / sig）
//   2) 只有 payload 和 sig 的紧凑 JSON（单行）
//   3) 卖家工具输出的"许可证代码"：base64(JSON)，聊天软件里转发不会串格式
function parseLicenceText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    try { return JSON.parse(raw); } catch { return null; }
  }
  // 去掉空白和换行后按 base64 解
  const compact = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(compact)) return null;
  try {
    const dec = Buffer.from(compact, 'base64').toString('utf8');
    if (dec.trim().startsWith('{')) return JSON.parse(dec);
  } catch { }
  return null;
}

// ---- 半免费（freemium，2026-10-29 起）：超清每日配额 --------------------------
// 商业形态：基本功能全免费（看画面、触控、声音、流畅模式、高清/标准画质都不需要许可证）。
// 许可证只解锁两样：
//   1) 超清画质（抓屏宽 > ULTRA_LIMIT 的档位，即 2560 档）不限时长 —— 未授权每天免费 1 小时
//   2) 个性化（主题 / 光标大小颜色 / 自定义导入）—— 页面按 /licence 的 usable 锁定
//
// 强制点选在**发帧处**而不是设置处：配额用完后把发出去 frames 缩到 1920 宽（= 高清档）。
// 这样不用重启抓屏、不用改配置、客户不用做任何操作，画面立刻降一档；第二天 0 点自动恢复。
// 计时口径 = "真的在看超清"：只有 MJPEG 流/轮询按 >1920 宽发帧时才累计秒数。
// 流畅模式（WebRTC，1280 宽）和高清/标准档不计时 —— 它们本来就免费不限时。
// 未授权用户仍可以把 maxCaptureWidth 设成 2560（/set-quality 不拦），只是超额后按高清出图。
//
// 持久化：ultra-usage.json（{date:'YYYY-MM-DD', seconds:N}，本地时区日历日）。
// 重启服务不会把当日已用时长清零；换天自动归零。
const ULTRA_LIMIT = 1920;   // 抓屏宽超过它 = 超清档
const cfgFreemium = productConfig.freemium || {};
const ULTRA_FREE_SEC = (Number(cfgFreemium.ultraFreeSecPerDay) > 0) ? Math.round(Number(cfgFreemium.ultraFreeSecPerDay)) : 3600;
// 并发观看上限（2026-10-30 用户拍板：最多 3 台设备同时看）。全功能不限。
// 只限制"看画面"的连接数（清晰模式 /stream + 流畅模式 RTC），不影响同一台设备重连。
// 2026-11-06 免费化：并发观看不再限制（填 0 或留空 = 不限台数）
// 2026-11-08 删除 7 天试用：全功能恒为 true，这段上限判断已不再生效（保持"不限台数"）。
const FREE_MAX_VIEWERS = (Number(cfgFreemium.freeMaxViewers) > 0) ? Math.round(Number(cfgFreemium.freeMaxViewers)) : 0;
const ULTRA_USAGE_FILE = join(HERE, 'ultra-usage.json');
let ultraUsage = { date: '', seconds: 0 };
try {
  const uj = readJsonLoose(ULTRA_USAGE_FILE);
  if (uj && Number.isFinite(Number(uj.seconds))) {
    ultraUsage = { date: String(uj.date || ''), seconds: Math.max(0, Math.round(Number(uj.seconds))) };
  }
} catch { }
function localDateStr(d) {
  const x = d || new Date();
  return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
}
function ultraRollDay() {
  const today = localDateStr();
  if (ultraUsage.date !== today) ultraUsage = { date: today, seconds: 0 };
}
let ultraServeAt = 0;    // 最近一次"按超清宽度发帧"的时刻（3 秒窗口内视为正在看）
let ultraDirty = false;
function ultraNoteServe() { ultraServeAt = Date.now(); }
function ultraFlush() {
  if (!ultraDirty) return;
  ultraDirty = false;
  try { writeFileSync(ULTRA_USAGE_FILE, JSON.stringify(ultraUsage), 'utf8'); } catch { }
}
setInterval(() => {
  ultraRollDay();
  // 抓屏是超清档 + 最近 3 秒内真的按超清发过帧 → 计 1 秒
  if (CAP_W > ULTRA_LIMIT && Date.now() - ultraServeAt < 3000) {
    let lic = null;
    try { lic = readLicence(); } catch { lic = null; }
    // 2026-11-08 删除 7 天试用：effectiveUsable 恒为 true（产品完全免费），
    // 这里不再累计用量 —— 超清画质对任何人都不限时。
    if (!lic || !lic.effectiveUsable) { ultraUsage.seconds += 1; ultraDirty = true; }
  }
}, 1000);
setInterval(ultraFlush, 10000);
process.on('exit', ultraFlush);
function ultraStatus() {
  ultraRollDay();
  let lic = null;
  try { lic = readLicence(); } catch { lic = null; }
  // 2026-11-08 删除 7 天试用：产品完全免费，谁都是全功能 → licensed 恒为 true（超清不限时）
  const licensed = !!(lic && lic.effectiveUsable);
  const ultra = CAP_W > ULTRA_LIMIT;
  const remaining = Math.max(0, ULTRA_FREE_SEC - ultraUsage.seconds);
  const exhausted = ultra && !licensed && remaining <= 0;
  return {
    ultra, licensed, limitSec: ULTRA_FREE_SEC,
    usedSec: ultraUsage.seconds, remainingSec: remaining,
    exhausted, clamped: exhausted,
    captureWidth: CAP_W, deliverWidth: exhausted ? Math.min(CAP_W, ULTRA_LIMIT) : CAP_W,
    // 2026-11-08 删除 7 天试用：不再往页面透剩余天数（产品完全免费，没有到期日）
    freeMaxViewers: FREE_MAX_VIEWERS
  };
}
// 实际允许发出去的帧宽上限：当日超清时长用完 → 压到 1920（高清档）
// 2026-11-08 删除 7 天试用：exhausted 恒为 false，所以这里永远返回 CAP_W（不会降档）。
function deliverCapW() {
  return CAP_W > ULTRA_LIMIT && ultraStatus().exhausted ? ULTRA_LIMIT : CAP_W;
}

// ---- 应用内更新的下载进度（2026-10-30 加）-----------------------------------
// 以前 /update-install 只有"全部下载完"或"10 分钟超时"两种结局：国内不翻墙时
// 连 objects.githubusercontent.com 会一直挂着，页面永远"下载中…"，电脑端也不报错。
// 现在改成流式下载 + 20 秒无数据看门狗 + 页面轮询进度，失败能立刻说清楚原因。
let updateState = {
  at: 0,                 // 最近一次状态变化
  phase: 'idle',         // idle | connecting | downloading | done | error
  bytes: 0, total: 0,
  startedAt: 0, lastByteAt: 0,
  error: '', url: ''
};
function updatePublicState() {
  const now = Date.now();
  const secs = updateState.startedAt ? Math.max(0.2, (now - updateState.startedAt) / 1000) : 0;
  return {
    active: updateState.phase === 'connecting' || updateState.phase === 'downloading',
    phase: updateState.phase,
    bytes: updateState.bytes,
    total: updateState.total,
    pct: updateState.total > 0 ? Math.min(100, Math.round(updateState.bytes * 100 / updateState.total)) : 0,
    speedKB: (updateState.bytes > 0 && secs > 0) ? Math.round(updateState.bytes / 1024 / secs) : 0,
    idleSec: updateState.lastByteAt ? Math.max(0, Math.round((now - updateState.lastByteAt) / 1000)) : 0,
    elapsedSec: Math.round(secs),
    error: updateState.error || '',
    at: updateState.at
  };
}

// 2026-11-13（"不是网络的卡顿"根因，CPU profile 定位）：
// 这段原来**每个 HTTP 请求**都干两件重活：
//   ① `os.networkInterfaces()` —— Windows 上是同步系统调用（GetAdaptersAddresses），
//      网络适配器变化 / Wi-Fi 漫游 / Tailscale 重连时能卡几百毫秒甚至更久；
//   ② `lanIpsNow()` —— 缓存超过 5 秒就 **spawn 一次 PowerShell**（Get-NetAdapter…），冷启动 0.5~2 秒。
// 页面每秒都在轮询 `/h264-status`、`/sources`，等于持续不断地起 PowerShell → 整机 CPU 和
// Node 事件循环一起被拖住，日志里就是 `[lag] 事件循环卡了 1.4~2.3 秒` + `[ps] 超时`。
// 实测 profile（3 分钟）：`os.networkInterfaces()` 自身累计 2.7s、spawn 累计 1.0s。
// 现在：CSP 整串缓存 60 秒，只在启动时和定时器里算 —— **请求路径上零系统调用、零进程**。
let _cspHeaderVal = '';
let _cspComputing = false;
function computeCspHeader() {
  const connectSrc = ["'self'", 'ws:', 'wss:',
    // 2026-11-26【网络体检·手机侧 IPv6 探测】：页面会直连这两个只回显本机 IP 的公共服务。
    // 不加进 CSP 的话 fetch 会被直接拦掉（现状 CSP 只有 self/ws/wss → 探测永远是"未知"，
    // 那段"控制端没有 IPv6"的分支成了死代码）。只放这两个固定域名，不放开整个 https:。
    'https://api6.ipify.org', 'https://api64.ipify.org'];
  const lanSet = new Set();
  // 只用已经算好的局域网 IP 缓存（不触发 PowerShell）：CSP 里那条 47989 探测白名单
  // 只影响页面的"局域网探测"，晚几十秒生效没有任何影响。
  try { for (const ip of (_lanIps && _lanIps.ips) || []) lanSet.add(String(ip)); } catch { }
  try {
    const ifs = os.networkInterfaces();
    for (const name of Object.keys(ifs)) {
      if (/vmware|virtualbox|vEthernet|vbox|hyper-v|loopback|tailscale|wsl|docker|bluetooth|tap|tun/i.test(name)) continue;
      for (const a of (ifs[name] || [])) {
        if (!a || a.family !== 'IPv4' || a.internal) continue;
        if (/^169\.254\./.test(a.address) || /^100\./.test(a.address)) continue;
        if (/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(a.address)) lanSet.add(a.address);
      }
    }
  } catch { }
  for (const ip of lanSet) {
    const s = String(ip || '').trim();
    if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) connectSrc.push('http://' + s + ':47989');
  }
  return "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; "
    + "style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; "
    + 'connect-src ' + connectSrc.join(' ') + "; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; form-action 'self'";
}
function refreshCspHeaderAsync() {
  if (_cspComputing) return;
  _cspComputing = true;
  setImmediate(() => {
    try { _cspHeaderVal = computeCspHeader(); } catch { }
    _cspComputing = false;
  });
}
function applyHardeningHeaders(res) {
  try {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    // 请求路径上只读一个字符串；没算好就先不设 CSP（其余三个头照旧），
    // 定时器 60 秒内一定会补上（启动时 1.2 秒也算一次）。
    if (_cspHeaderVal) res.setHeader('content-security-policy', _cspHeaderVal);
    else refreshCspHeaderAsync();
  } catch (e) { }
}
setTimeout(() => { try { refreshCspHeaderAsync(); } catch { } }, 1200);
setInterval(() => { try { refreshCspHeaderAsync(); } catch { } }, 60000).unref?.();
// 模块加载时先算一次（启动一次 os.networkInterfaces，几毫秒），保证第一个请求就带 CSP。
try { _cspHeaderVal = computeCspHeader(); } catch { }
async function handler(req, res) {
  applyHardeningHeaders(res);
  const url = new URL(req.url, 'http://localhost');

  // ---- 统一鉴权（2026-10-31 重写：默认必须密钥 + 显式公开白名单）--------------
  // 旧模型是「本机自连就免鉴权 + 危险路径黑名单」。问题：
  //   tailscale serve 把请求转成 127.0.0.1，任何 tailnet 设备都成了「本机自连」，
  //   黑名单每加一条新路由都可能漏（/licence、/frame.jpg、/stream 都曾漏掉）。
  // 新模型：除了下面明确列出的公开资源，所有请求都必须带密钥（?k= 或 cookie）。
  const ra = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  // 2026-10-31 安全收紧（用户要求）：只接受 Tailscale 网络内的访问。
  // 允许来源：本机 127.0.0.1 / ::1（tailscale serve 的转发也走这里），或 tailnet 100.64.0.0/10。
  // 这样即使以后误把局域网地址加回监听，同一 Wi-Fi 的其它设备也进不来；同一 Wi-Fi 下想更快，
  // 由 Tailscale 自己选直连路径，而不是绕过 Tailscale。
  const fromTailnet = /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ra);
  // 离线模式：允许同一局域网/电脑热点里的设备（仍需带访问密钥）
  const fromLanOffline = ALLOW_LAN && LAN_V4.test(ra);
  if (ra !== '127.0.0.1' && ra !== '::1' && !fromTailnet && !fromLanOffline) {
    try {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('只接受 Tailscale 访问：请先在手机上打开 Tailscale 并连接，再用电脑上显示的地址打开；没有网络时打开设置里的「离线模式」。');
    } catch { }
    return;
  }

  // 2026-11-24【网页应用门户】：/app/<id>/… 反代到 http://127.0.0.1:<port>/…
  // 鉴权说明：这里**不做 k 校验** —— 子应用的静态资源（js/css/图片）带不上 k，校验会让页面白屏。
  // 访问面由上面两道保证：① 只接受 tailnet 100.64/10 与本机来源（否则已 403）；② serve 本身限制 tailnet only。
  // 目标主机写死 127.0.0.1，端口来自用户自己添加的记录 → 不会变成任意跳板。
  try {
    // 2026-11-24【小白友好·能回到画面】：/appwrap/<id> 是"带返回条的包装页"，
    // 里面用 iframe 嵌应用；应用禁止被嵌入（X-Frame-Options/CSP）时给出"新窗口打开"按钮。
    if (url.pathname.indexOf('/appwrap/') === 0) {
      if (!WEBAPPS_ON) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('网页应用功能已关闭。');
        return;
      }
      const _wid = appIdFromUrl('/app/' + String(url.pathname.slice('/appwrap/'.length) || '').split('/')[0]);
      const _wapp = _wid ? findWebApp(_wid) : null;
      if (!_wapp || _wapp.enabled === false) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('网页应用不存在或已停用。');
        return;
      }
      const _nm = String(_wapp.name || _wapp.id).replace(/[<>&"]/g, function (c) { return ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]; });
      // 2026-11-24【真机：进得去出不来】iframe 的查询串要剔除我们的 k（不能漏给上游应用），
      // 「返回画面」用它回到带密钥的轻屏页面。
      let _kVal = '';
      let _qs = '';
      try {
        const _sp = new URLSearchParams(url.search || '');
        _kVal = _sp.get('k') || '';
        _sp.delete('k');
        _qs = _sp.toString() ? ('?' + _sp.toString()) : '';
      } catch { }
      if (!_qs && _wapp.qs) _qs = '?' + String(_wapp.qs);
      const _base = '/app/' + _wapp.id + '/' + _qs;
      const _home = '/' + (_kVal ? ('?k=' + encodeURIComponent(_kVal)) : '');
      const _html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
        + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
        + '<title>' + _nm + '</title><style>'
        + 'html,body{margin:0;height:100%;background:#0f1115;color:#e8eaee;font:14px system-ui,"Microsoft YaHei",sans-serif}'
        + '#bar{position:fixed;top:0;left:0;right:0;height:auto;display:flex;align-items:center;gap:8px;'
        + 'padding:calc(env(safe-area-inset-top,0px) + 8px) 10px 8px;background:#171a20;border-bottom:1px solid #262a33;z-index:10}'
        + '#bar button{background:#2a2d36;color:#e8eaee;border:1px solid #3a3e4a;border-radius:9px;padding:8px 12px;font:inherit}'
        + '#bar .nm{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#C6CCD4;font-size:13px}'
        + '#warn{display:none;padding:16px;line-height:1.7;font-size:13px;color:#C6CCD4}'
        + '#warn a{color:#7ea6ff}'
        + 'iframe{position:absolute;left:0;right:0;bottom:0;border:0;width:100%;background:#0f1115}'
        + '</style></head><body>'
        + '<div id="bar"><button id="back">← 返回画面</button><div class="nm">' + _nm + '</div>'
        + '<button id="rl">刷新</button><button id="ext">新窗口</button></div>'
        + '<div id="warn">这个网页不允许被嵌入显示。<br><br>'
        + '<a id="openNew" href="' + _base + '">点这里在新窗口打开</a>（用浏览器/手机返回键回到画面）。</div>'
        + '<iframe id="fr" src="' + _base + '"></iframe>'
        + '<script>(function(){'
        + 'var bar=document.getElementById("bar"),fr=document.getElementById("fr"),warn=document.getElementById("warn");'
        + 'function lay(){var h=bar.getBoundingClientRect().height;fr.style.top=h+"px";}'
        + 'lay();window.addEventListener("resize",lay);'
        + 'setTimeout(lay,300);'
         + 'document.getElementById("back").onclick=function(){try{location.href=' + JSON.stringify(_home) + ';}catch(e){location.href="/";}};'
        + 'document.getElementById("rl").onclick=function(){try{fr.src=fr.src;}catch(e){}};'
        + 'document.getElementById("ext").onclick=function(){try{location.href=fr.src;}catch(e){}};'
        + 'var t=setTimeout(function(){try{warn.style.display="block";fr.style.display="none";}catch(e){}},4500);'
        + 'fr.onload=function(){try{clearTimeout(t);warn.style.display="none";fr.style.display="";}catch(e){}};'
        + '})();</script></body></html>';
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(_html);
      return;
    }
    if (url.pathname === '/app' || url.pathname.indexOf('/app/') === 0) {
      if (!WEBAPPS_ON) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('网页应用功能已关闭（设置里可重新打开）。');
        return;
      }
      const _appId = appIdFromUrl(url.pathname + (url.search || ''));
      const _app = _appId ? findWebApp(_appId) : null;
      if (!_app) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('网页应用不存在（可能已被删除）。回「设置 → 应用」里重新添加。');
        return;
      }
      if (_app.enabled === false) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('这个网页应用已停用。回「设置 → 应用」里打开它。');
        return;
      }
      // 2026-11-24【登录态过期】上游应用（如自用控制台）的 auth cookie 可能失效 →
      // 我们因"已有 cookie"跳过 token 注入 → 页面变成它的登录/配对页。
      // 提供 /app/<id>/?reset=1：清掉该应用路径下所有 cookie 后重新走 token 入口。
      try {
        if (url.searchParams.get('reset') === '1') {
          const _cPath = '/app/' + _app.id + '/';
          const _out = [];
          for (const _kv of String(req.headers.cookie || '').split(';')) {
            const _nm = String(_kv.split('=')[0] || '').trim();
            if (_nm) _out.push(_nm + '=; Max-Age=0; Path=' + _cPath);
          }
          const _h = { location: _cPath, 'cache-control': 'no-store' };
          if (_out.length) _h['set-cookie'] = _out;
          res.writeHead(302, _h);
          res.end('');
          return;
        }
      } catch { }
      // 2026-11-24【真机问题：几乎都打不开】根因在我们自己 —— 入口统一加固（applyHardeningHeaders）
      // 给所有响应加了 `X-Frame-Options` 和 CSP `frame-ancestors 'none'`，
      // 于是被包装页 iframe 一律拒绝（真机表现为 ERR_INVALID_RESPONSE / 无法显示）。
      // 代理转发的是用户自己的网页，这里去掉这两条（上游的同类头也已在 webapps.mjs 里剥掉）。
      try {
        res.removeHeader('X-Frame-Options');
        res.removeHeader('Content-Security-Policy');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
      } catch { }
      proxyHttp(req, res, _app);
      return;
    }
  } catch { }

  // 收款码等品牌图片：未授权客户要靠它找到购买方式，必须公开
  const isBrandingAsset = url.pathname.startsWith('/branding/') && /\.(png|jpe?g)$/i.test(url.pathname);
  // 明确公开的少量资源（不含任何画面/控制/许可证数据）
  // 2026-11-10：/wc264-worker.js 也要免鉴权 —— Worker 请求是浏览器自己发的，带不上 ?k=。
  // 它只是 RTP 解包 + VideoDecoder 的代码，不含任何密钥或主机信息。
  const PUBLIC_PATHS = new Set(['/health', '/sw.js', '/wc264-worker.js', '/pcm-worklet.js', '/ca.crt', '/icon-192.png', '/icon-512.png']);
  // 临时诊断：记录每个需要鉴权的请求路径（确认 /wc264-worker.js 到底走到这里没有）
  // 2026-11-10：/wc264-diag 每 30 秒一次，别让它把日志刷满，单独排除。
  if (url.pathname.indexOf('wc264') >= 0 && url.pathname !== '/wc264-diag') { console.log('[diag] wc264 request path=' + JSON.stringify(url.pathname) + ' inPublic=' + PUBLIC_PATHS.has(url.pathname)); }
  // 浏览器取 manifest 时不发 cookie，页面里现签一个短时 token 例外
  const manifestOk = url.pathname === '/manifest.json' && manifestTokenOk(url);
  if (!PUBLIC_PATHS.has(url.pathname) && !isBrandingAsset && !manifestOk && !authorized(req, url)) {
    rejectAuth(req, res, url, ra);
    return;
  }

  // ---- 网页应用门户 API（需要密钥；上面的统一鉴权已经通过）--------------------
  // GET  /webapps            → { apps: [...], max, reachable? }
  // POST /webapps/add        { name, port }
  // POST /webapps/remove     { id }
  // POST /webapps/toggle     { id, enabled }
  // POST /webapps/probe      { id }  → 端口是否可连
  try {
    if (url.pathname === '/webapps' || url.pathname.indexOf('/webapps/') === 0) {
      const jreply = (obj) => {
        try {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(obj));
        } catch { }
      };
      if (!WEBAPPS_ON) return jreply({ ok: true, enabled: false, apps: [], max: 12, note: '网页应用功能已关闭（screen.webApps.enabled=false）' });
      if (url.pathname === '/webapps' && req.method === 'GET') {
        const apps = listWebApps();
        return jreply({ ok: true, enabled: true, apps, max: 12 });
      }
      // 2026-11-24【小白友好】：自动发现本机正在运行的网页服务（只读探测，用户点添加才写入）
      if (url.pathname === '/webapps/scan' && req.method === 'GET') {
        try {
          const found = await scanLocalWebApps(url.searchParams.get('force') === '1');
          return jreply({ ok: true, found });
        } catch (e) {
          return jreply({ ok: false, error: String((e && e.message) || e), found: [] });
        }
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
        req.on('end', async () => {
          let m = {};
          try { m = JSON.parse(body || '{}'); } catch { }
          if (url.pathname === '/webapps/add') {
            const r = addWebApp(m.name, m.port);
            if (!r.ok) return jreply({ ok: false, error: r.error });
            const reachable = await probeWebApp(r.app.port, 1200);
            return jreply({ ok: true, app: r.app, reachable });
          }
          if (url.pathname === '/webapps/remove') {
            const r = removeWebApp(m.id);
            return jreply(r.ok ? { ok: true, removed: r.removed, apps: listWebApps() } : { ok: false, error: r.error });
          }
          if (url.pathname === '/webapps/set') {
            const r = upsertWebApp(m.id, m.name, m.port, m.qs, m.direct, m.url);
            return jreply(r.ok ? { ok: true, app: r.app, updated: r.updated, apps: listWebApps() } : { ok: false, error: r.error });
          }
          if (url.pathname === '/webapps/toggle') {
            const r = setWebAppEnabled(m.id, m.enabled !== false);
            return jreply(r.ok ? { ok: true, app: r.app, apps: listWebApps() } : { ok: false, error: r.error });
          }
          if (url.pathname === '/webapps/probe') {
            const a = findWebApp(m.id);
            if (!a) return jreply({ ok: false, error: '没有这个应用' });
            const reachable = await probeWebApp(a.port, 1500);
            return jreply({ ok: true, id: a.id, reachable });
          }
          return jreply({ ok: false, error: '未知操作' });
        });
        return;
      }
      return jreply({ ok: false, error: '方法不支持' });
    }
  } catch { }

  // 跨站写请求一律拒绝（Origin 与 Host 不一致）。读请求不强制，兼容命令行/本地脚本。
  // 2026-11-13：任何带 client 的请求都算一次"这台设备还在"的心跳（主人租约靠它续命）。
  try { const _cid = String(url.searchParams.get('client') || ''); if (_cid) noteClientSeen(_cid); } catch { }
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    const originHdr = String(req.headers.origin || '');
    if (originHdr) {
      let sameHost = false;
      try {
        const oh = new URL(originHdr).host;
        sameHost = (oh && oh === String(req.headers.host || ''));
      } catch { sameHost = false; }
      if (!sameHost) {
        res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'cross-origin' }));
        return;
      }
    }
  }

  // ---- 半免费：不再整站拦未授权（原 402 软停闸门已拆除，2026-10-29）----------
  // 原行为：没许可证 → 除白名单外全部 402，画面和操作全停。
  // 现行为：基本功能全免费，密钥（第一/第二道鉴权）照旧把陌生人挡在外面；
  // 许可证只影响两件事：
  //   · 超清画质配额（见上面 ultraStatus/deliverCapW，强制点在 /frame.jpg 与 /stream 发帧处）
  //   · 个性化功能（页面按 /licence 的 usable 锁定，属外观类功能，客户端强制即可）
  // /branding/ 下的收款码图片仍然无条件放行：未授权客户要靠它找到购买方式（前面已判定并放行）。

  // 收款码等品牌图片（客户自己放进 branding\ 目录）
  if (isBrandingAsset) {
    // 中文文件名在 URL 里是百分号编码的，必须解码后才能对上磁盘上的文件名
    let name = url.pathname.slice('/branding/'.length);
    try { name = decodeURIComponent(name); } catch { }
    if (name.includes('..') || name.includes('/') || name.includes('\\')) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('bad-path');
      return;
    }
    try {
      const buf = readFileSync(join(HERE, 'branding', name));
      const type = /\.png$/i.test(name) ? 'image/png' : 'image/jpeg';
      res.writeHead(200, { 'content-type': type, 'cache-control': 'max-age=300', 'content-length': buf.length });
      res.end(buf);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not-found');
    }
    return;
  }

  // 客户把许可证"粘贴"上来（POST）。这是最重要的一步简化：
  // 以前客户要拿文件、改名、找 %LOCALAPPDATA% 目录、拖进去——对非技术用户基本无法自助完成。
  // 现在他在"未授权"页面上直接粘贴，服务端验签后落盘，几秒内生效。
  if (url.pathname === '/licence' && req.method === 'POST') {
    let body = '';
    let tooBig = false;
    req.on('data', (c) => { body += c; if (body.length > 64 * 1024) { tooBig = true; req.destroy(); } });
    req.on('end', () => {
      if (tooBig) return;
      const reply = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      };
      let text = '';
      try {
        const m = JSON.parse(body || '{}');
        text = String(m.text || m.licence || '');
      } catch {
        text = body;   // 客户也可能直接把 JSON 原文当 body 发上来
      }
      const doc = parseLicenceText(text);
      if (!doc) return reply(400, { ok: false, message: '看不懂这段内容。请把卖家发你的整段文字原样复制过来。' });

      const chk = checkLicenceObject(doc);
      if (!chk.ok) return reply(400, { ok: false, state: chk.state, message: chk.message });

      const target = join(HERE, 'licence.json');
      try {
        writeFileSync(target, JSON.stringify(doc, null, 2), 'utf8');
      } catch (e) {
        return reply(500, { ok: false, message: '写入许可证失败：' + e.message });
      }
      // 立刻让本进程的状态缓存失效，随后守护进程会在几秒内重写 licence.state.json
      licenceCache = { stamp: null, data: null };
      console.log('screen-server: licence installed for ' + (chk.payload && chk.payload.machine));
      reply(200, { ok: true, message: '许可证已装好，几秒后自动生效', name: chk.payload.name });
    });
    return;
  }

  // 许可证状态 + 机器码 + 购买/捐赠入口信息（页面未授权时靠它显示提示）
  if (url.pathname === '/licence') {
    const lic = readLicence();
    let support = null;
    try {
      const cfgPath = join(HERE, 'product.config.json');
      const cfg = JSON.parse(readFileSync(cfgPath, 'utf8'));
      if (cfg && cfg.support) support = cfg.support;
    } catch { }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      // 2026-11-08 删除 7 天试用：usable = 全功能，产品完全免费 → 恒为 true（页面用它解锁超清/个性化）。
      usable: !!lic.effectiveUsable,
      // licensed = 真的装了许可证（可选）；页面只拿它显示徽章
      licensed: !!lic.usable,
      // 2026-11-08 删除 7 天试用：返回给页面的 JSON 里不再有剩余天数字段
      state: lic.state || 'missing',
      machineCode: lic.machineCode || '',
      name: lic.name || '',
      expires: lic.expires || '',
      // edition：许可证里写的版本标记（体验版 1 个月 / 专业版），页面据此显示不同徽章（2026-10-31 加）
      // 2026-11-08 删除 7 天试用：这里只是显示用，不再参与任何"是否全功能"的判断。
      edition: lic.edition || '',
      message: lic.message || '',
      support: support,
      // 当前抓屏宽度上限（手机「设置」里高亮当前画质档位用）
      captureWidth: (function () { try { const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\\uFEFF/, '')); return Number((c.screen && c.screen.maxCaptureWidth) || 0) || 0; } catch { return 0; } })(),
      // 版本号给手机「设置」显示；来源是 product.config.json 的 version
      version: (function () { try { const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\\uFEFF/, '')); return String(c.version || ''); } catch { return ''; } })(),
      // 安装备选（2026-11-02）：设置面板里**常驻**显示「国内网盘 / Gitee / GitHub」三个手动下载入口。
      // 不依赖 /update-check —— 客户不点检查更新、或 GitHub 那边连不上时，也能自己拿到安装包。
      download: (function () {
        try {
          const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, ''));
          const u = c.update || {};
          const g = u.gitee || {};
          const h = u.github || {};
          const mp = String(u.mirrorPage || '').trim();
          return {
            version: String(c.version || ''),
            mirrorPage: /^https:\/\/\S+/i.test(mp) ? mp : '',
            mirrorPageNote: String(u.mirrorPageNote || '').slice(0, 80),
            giteePage: (g.owner && g.repo) ? ('https://gitee.com/' + String(g.owner) + '/' + String(g.repo) + '/releases') : '',
            githubPage: (h.owner && h.repo) ? ('https://github.com/' + String(h.owner) + '/' + String(h.repo) + '/releases/latest') : ''
          };
        } catch { return null; }
      })(),
      // branding 由 licence-state.ps1 扫描 branding\ 目录得出（收款码、联系方式），
      // 必须一起返回，否则页面拿不到二维码和联系方式的路径。
      branding: lic.branding || null,
      // 套餐页（2026-10-30）：价格与文案全在 product.config.json 的 plans 里，
      // 卖家改价/改档位不用改代码、不用重新发版（重启服务即生效）。
      plans: (function () { try { const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); return c.plans || null; } catch { return null; } })(),
      // 分享文案（2026-10-30）：产品推广用，内容在 product.config.json 的 share 里改，不用改代码
      share: (function () { try { const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); return c.share || null; } catch { return null; } })(),
      // 半免费：超清每日配额状态（设置面板显示"今天还剩几分钟超清"、个性化锁定用）
      ultraQuota: (function () { try { return ultraStatus(); } catch { return null; } })()
    }));
    return;
  }

  // 2026-11-12：页面版本接口（给 Android 壳做**页面热更新**用）。
  // 壳每隔几十秒问一次，版本变了就自动 reload —— 以后改页面不用重装 APK。
  // 只返回版本号，不含任何用户信息；带不带 k 都能读（和 /health 一样是公开信息）。
  if (url.pathname === '/page-ver') {
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, ver: PAGE_VER }));
    } catch { }
    return;
  }
  if (url.pathname === '/health') {
    const st = input.status();
    const healthSid = String(url.searchParams.get('s') || '').slice(0, 24);   // 只报这条会话自己的丢帧
    // 改动（独立审查 + 实测确认的信息泄露）：
    // /health 是**许可证豁免**路径，而 Tailscale serve 转发进来时源地址是 127.0.0.1，
    // 会命中 isLocalConn 豁免 —— 于是同一 tailnet 里任何人都能不带密钥读 /health，
    // 而 /health 里带着 fg=<前台窗口标题>。实测：不带密钥就拿到了
    // fg="Select Workspace Directory"。窗口标题会暴露客户正在用什么软件、在处理什么文档。
    //
    // 修法：前台窗口标题只发给**真正带密钥**的请求（页面自己有 cookie，照常显示 UIPI 提示）；
    // 没密钥的请求只拿到计数类字段，够守护进程判断存活，不泄露内容。
    const authorizedReq = authorized(req, url);
    const fgField = authorizedReq ? (' fg=' + JSON.stringify(st.foreground)) : '';
    // input= 里也带着 foreground（前台窗口标题），同样只给带密钥的请求
    const inStats = input.stats();
    const inForOut = authorizedReq ? inStats : Object.assign({}, inStats, { foreground: '' });
    // uq= 超清配额（半免费）：uq=na 不适用（已授权或抓屏本来就不是超清档）；
    // uq=<剩余秒数> 未授权今日还剩多少超清秒数；uq=0:x 今日已用完、正在按高清出图。
    // 页面每 2 秒轮询 /health，靠它做"配额用完"的即时提示，不用另开轮询。
    const uqField = (function () {
      try {
        const us = ultraStatus();
        if (!us.ultra || us.licensed) return 'na';
        return us.exhausted ? '0:x' : String(us.remainingSec);
      } catch { return 'na'; }
    })();
    // 2026-11-27【审计 F15】：/health 增 `audio={...}`。
    // 为什么：守护的"音频僵死"判据要求 `audioChunks>0` 才动手 —— 而 2026-11-27 凌晨的事故形态
    // 恰恰是 chunks **归零**（管道名不一致），于是判据静默跳过，最需要它的时候不工作。
    // 新字段让守护能区分两件事：①用户没开声音（clients=0，不该动）②有客户端要听但一条块都没有
    // （clients>0 且 chunks=0 / age<0，该重启）。纯新增 token，既有字段一个不改。
    let __rtcs = null;
    try { __rtcs = rtc.stats(); } catch { __rtcs = null; }
    let __audioField = 'na';
    try {
      const _a = __rtcs || {};
      __audioField = JSON.stringify({
        pipe: String(AUDIO_PIPE_NAME || ''),
        running: !!audioRunning,
        clients: (audioClients && audioClients.size) || 0,
        chunks: Number(_a.audioChunks) || 0,
        age: (_a.audioAge === undefined || _a.audioAge === null) ? -1 : Number(_a.audioAge),
      });
    } catch { __audioField = 'na'; }
    res.writeHead(frame ? 200 : 503, { 'content-type': 'text/plain' });
    res.end((frame ? 'ok' : 'no-frame') + ' viewers=' + wanted() + ' jv=' + jpegWanted() + '(s' + JPEG_DBG.s + ',p' + JPEG_DBG.p + 's,c' + JPEG_DBG.c + ',nat' + JPEG_DBG.nat + ')' + ' s264=' + (rtc264Status.sessions || 0) + ' source=' + (pipeOk ? 'pipe' : 'file')
        + ' age=' + (frameStamp ? ((Date.now() - frameStamp) / 1000).toFixed(1) : -1)
        + ' dropped=' + droppedTotal + ' cap=' + CAP_LEVELS[capLevel] + ' in=' + currentInFps() + ' out=' + currentOutFps() + ' drop10=' + recentDrops(10, healthSid) + ' lag=' + lastLagFrames
        + ' mode=' + sourceState.mode + ' raw=' + (rawStamp ? ((Date.now() - rawStamp) / 1000).toFixed(1) : -1)
        + ' blk=' + st.blocked + ' blkage=' + st.ageMs + ' uq=' + uqField + fgField
        + ' rtc=' + JSON.stringify(__rtcs || {}) + ' audio=' + __audioField + ' input=' + JSON.stringify(inForOut)
        + ' pv=' + PAGE_VER + ' pid=' + process.pid
      + ' serve=' + (SERVE_OK === null ? '?' : (SERVE_OK ? 'ok' : 'missing'))
      // 2026-11-22：Tailscale 巡检状态（ok / 具体问题码），诊断时一眼看到
      + ' ts=' + (function () {
        try {
          const txt = readFileSync(join(HERE, 'tailscale-alert.json'), 'utf8').replace(/^\uFEFF/, '');
          const j = JSON.parse(txt);
          return String((j && j.code) || 'ok');
        } catch (e) { return 'ok'; }
      })());
    return;
  }

  // ---- Tailscale 体检（2026-11-03，A1/A3）------------------------------------
  // 只读查询；页面「设置 → 连接体检」用它显示"卡在哪"和节点是直连还是中继。
  if (url.pathname === '/tailscale-status') {
    (async () => {
      let sum = null;
      try { sum = await tailscaleSummary(); } catch (e) {
        sum = { installed: false, ok: false, error: String((e && e.message) || e), hint: '体检失败：' + String((e && e.message) || e) };
      }
      try {
        try {
          const cfgNow = (() => { try { return JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();
          const screenPort = Number(cfgNow.ports && cfgNow.ports.screen) || 8660;
          sum.httpsUrl = await tailscaleHttpsServeUrl(screenPort);
          sum.httpsHint = sum.httpsUrl ? '' : '还没有开启远程 HTTPS 入口。点下面「一键开启远程 HTTPS」；如果提示没启用证书，去 Tailscale 后台 → DNS → HTTPS Certificates 点启用，再回来点一次。';
          sum.screenPort = screenPort;
          // 2026-11-11（B1）：公网暴露检测。注意**不要**把它接进 /health —— /health 是 supervisor
          // 的存活判据，返回失败会被每 30 秒重启一次（等于自杀）。这里只做告警展示。
          try { sum.funnel = await tailscaleFunnelStatus(screenPort); } catch (e) { sum.funnel = { ok: false, on: false, exposingScreen: false, port: screenPort, error: String((e && e.message) || e) }; }
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(sum));
        } catch { }
      } catch { }
    })();
    return;
  }
  // Tailscale 网络体检（2026-11-11，B1）：只读跑 `tailscale netcheck`，把"为什么卡"变成可读数。
  // 一次 10~20 秒，所以结果内部缓存 60 秒；失败不缓存、也不写永久状态，页面据 ok/error 显示「重试」。
  // 2026-11-26【一次定性的 UPnP 自检】：把"这台到底能不能走 UPnP 公网直连"一次问清。
  // 返回值里有 verdict（机器可读）+ human（人话）+ 交叉核对 Tailscale 自己拿到的映射。
  if (url.pathname === '/upnp-check') {
    (async () => {
      const out = {
        ok: false, verdict: 'error', human: '', at: Date.now(),
        port: RTC264_ICE_PORT, externalIP: '', err: '', via: '',
        ifaces: [], tailscaleMapping: '', tailscaleNote: ''
      };
      try {
        try {
          const n = os.networkInterfaces();
          for (const k of Object.keys(n)) {
            for (const a of (n[k] || [])) if (a.family === 'IPv4' && !a.internal) out.ifaces.push(k + '=' + a.address);
          }
        } catch { }
        // 交叉核对：Tailscale 自己的 PortMapping（它拿到了 = 路由器支持 UPnP）
        try {
          const nc = _netcheckCache.data;
          if (nc) out.tailscaleMapping = String(nc.portMapping || '');
          else out.tailscaleNote = 'Tailscale 体检还没跑过（先点一次「网络体检」更能对照）';
        } catch { }
        const r = await upnpMapPort(RTC264_ICE_PORT, 600);
        out.ok = !!r.ok;
        out.externalIP = r.ok ? String(r.ip || '') : '';
        out.err = String(r.err || '');
        out.via = String(r.via || '');
        if (r.ok) {
          out.verdict = 'ok';
          out.human = '能：路由器上已建好 UDP ' + RTC264_ICE_PORT + ' → 本机的映射（回读校验通过），公网地址 ' + out.externalIP
            + '。手机连一次就能试出直连（看 sidecar.log 的「走公网候选」）。';
        } else if (/CGNAT|公网 IP/.test(out.err)) {
          out.verdict = 'cgnat';
          out.human = '不能：网关没有公网 IPv4（运营商大内网 / CGNAT），端口映射到不了公网。这条免费路对他不成立。';
        } else if (/没搜到网关/.test(out.err)) {
          if (out.tailscaleMapping) {
            out.verdict = 'our-probe-failed';
            out.human = '可疑：Tailscale 已经拿到映射（' + out.tailscaleMapping + '）说明路由器支持 UPnP，但我们的广播没搜到 —— '
              + '多半是本机 SSDP 被防火墙拦或网卡不对，不是路由器问题。把它发回来我继续查。';
          } else {
            out.verdict = 'no-igd';
            out.human = '不能：没搜到网关（路由器没开 UPnP / 不支持 / 广播被拦）。两台都拿不到映射时，这条路不成立。';
          }
        } else if (/映射失败|回读/.test(out.err)) {
          out.verdict = 'refused';
          out.human = '不能：路由器接受了发现但拒绝建立映射（运营商固件锁死 / 端口被占用 / 只允许管理员）。';
        } else {
          out.verdict = 'error';
          out.human = '不确定：' + (out.err || '未知原因') + '。把这段发回来。';
        }
        // 顺手刷新缓存，让侧车下次起流就能用上（不重启、不打断任何人）
        try {
          RTC264_PUBLIC.at = Date.now();
          RTC264_PUBLIC.ok = !!r.ok;
          RTC264_PUBLIC.ip = r.ok ? out.externalIP : '';
          RTC264_PUBLIC.port = r.ok ? RTC264_ICE_PORT : 0;
          RTC264_PUBLIC.err = out.err;
        } catch { }
      } catch (e) {
        out.verdict = 'error';
        out.err = String((e && e.message) || e);
        out.human = '不确定：' + out.err;
      }
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(out));
      } catch { }
    })();
    return;
  }

  if (url.pathname === '/ts-netcheck') {
    const force = url.searchParams.get('force') === '1';
    // 2026-11-23【用户反馈"每次检测都一样，这东西有用吗"】：
    // netcheck 测的是**网络固有属性**（NAT 是否对称 / 最近 DERP / 路由器有没有开 UPnP）——
    // 不换网络本来就不会变，所以"每次都一样"是正常的，不是假数据。
    // 但它少了用户最关心的一件事：**当前这台手机↔电脑到底走直连还是中继**（会变！）。
    // 现在把 tailscaleSummary 的 peer 状态一起返回，并在页面上标明"检测时间"，
    // 让这个体检从"只看网络出身"变成"也能回答眼前这条路好不好"。
    Promise.all([
      tailscaleNetcheck(force).catch((e) => ({ ok: false, error: String((e && e.message) || e), hint: '体检失败，可以直接重试。' })),
      Promise.resolve().then(() => tailscaleSummary()).catch(() => null)
    ]).then((pair) => {
      const r = pair[0] || {};
      const ts = pair[1];
      const out = Object.assign({}, r);
      out.at = Date.now();
      try {
        const peers = (ts && Array.isArray(ts.peers)) ? ts.peers : [];
        const on = peers.filter((p) => p && p.online);
        out.peers = on.slice(0, 6).map((p) => ({
          host: String(p.host || ''), os: String(p.os || ''),
          direct: !!p.direct, kind: String(p.kind || ''),
          relayZh: String(p.relayZh || ''), relay: String(p.relay || '')
        }));
        const relayPeer = on.find((p) => !p.direct);
        out.peerDirect = on.some((p) => p.direct);
        out.peerRelayZh = relayPeer ? String(relayPeer.relayZh || relayPeer.relay || '') : '';
        out.peerTotal = on.length;
      } catch { }
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(out));
      } catch { }
    }).catch((e) => {
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, at: Date.now(), error: String((e && e.message) || e), hint: '体检失败，可以直接重试。' }));
      } catch { }
    });
    return;
  }
  // 一键拉起 Tailscale 安装包：只认安装目录里固定的 bin\tailscale-setup.exe，不接受任何参数。
  // 安装程序会自己请求管理员授权（用户点「是」），服务进程本身不提权。
  if (url.pathname === '/tailscale-install' && req.method === 'POST') {
    const reply = (code, obj) => {
      try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { }
    };
    if (resolveTailscaleExe()) return reply(200, { ok: true, already: true, message: '已经装了 Tailscale，不用重复安装。登录后点「重新检测」。' });
    const setup = join(HERE, 'bin', 'tailscale-setup.exe');
    if (!fileExists(setup)) return reply(200, { ok: false, message: '这个安装包里没带 Tailscale 安装程序，请到 tailscale.com/download 下载。' });
    try {
      const p = spawn('cmd.exe', ['/c', 'start', '', '"' + setup + '"'], { detached: true, stdio: 'ignore', windowsHide: true });
      p.unref();
    } catch (e) {
      return reply(200, { ok: false, message: '没能打开安装程序：' + String((e && e.message) || e) });
    }
    console.log('screen-server: 已拉起 Tailscale 安装程序');
    return reply(200, { ok: true, message: '已打开 Tailscale 安装程序（可能会弹管理员授权，点「是」）。装完登录，再点「重新检测」。' });
  }

  // 一键开启 tailscale serve 的 https 入口（复用 https-setup.ps1 的探测与超时保护）
  if (url.pathname === '/tailscale-https' && req.method === 'POST') {
    const reply = (code, obj) => {
      try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { }
    };
    const exe = resolveTailscaleExe();
    if (!exe) return reply(200, { ok: false, note: '这台电脑没装 Tailscale（或没在运行）。先装好、登录后再点。' });
    const script = join(HERE, 'https-setup.ps1');
    if (!fileExists(script)) return reply(200, { ok: false, note: '安装目录缺 https-setup.ps1' });
    const cfgNow = (() => { try { return JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();
    const screenPort = Number(cfgNow.ports && cfgNow.ports.screen) || 8660;
    const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
    const psCmd = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; . "' + script + '"; $r = Enable-HttpsServeForScreen -TailscaleExe "' + exe + '" -ScreenPort ' + screenPort + ' -TimeoutSec 40; $r | ConvertTo-Json -Compress';
    try {
      const out = execFileSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], { encoding: 'utf8', timeout: 70000, windowsHide: true });
      let j = null;
      try { j = JSON.parse(String(out || '').trim().split(/\r?\n/).filter(Boolean).pop() || '{}'); } catch { }
      _httpsServeCache = { at: 0, url: '' };
      return reply(200, { ok: !!(j && j.Ok), note: (j && j.Note) || '', url: (j && j.Url) || '' });
    } catch (e) {
      return reply(200, { ok: false, note: '开启失败：' + ((e && e.message) || e) });
    }
  }

  // ---- 文本剪贴板（2026-11-03，A5）--------------------------------------------
  // GET  /clipboard -> { ok, text }        读电脑剪贴板
  // POST /clipboard { text } -> { ok }     写电脑剪贴板（≤64KB，文本落临时文件后由 PowerShell 读）
  if (url.pathname === '/clipboard') {
    const creply = (code, obj) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { }
    };
    if (req.method === 'GET') {
      (async () => {
        const r = await readSystemClipboard();
        if (!r.ok) return creply(500, { ok: false, message: '读取剪贴板失败：' + r.error });
        // 只发前 64KB（极端情况下有人在剪贴板里放了一本小说）
        let text = r.text || '';
        if (Buffer.byteLength(text, 'utf8') > CLIP_MAX_BYTES) text = text.slice(0, CLIP_MAX_BYTES);
        creply(200, { ok: true, text: text, length: text.length });
      })();
      return;
    }
    if (req.method === 'POST') {
      let cbody = '';
      req.on('data', (c) => { cbody += c; if (cbody.length > 512 * 1024) req.destroy(); });
      req.on('end', () => {
        let text = '';
        try { text = String((JSON.parse(cbody || '{}') || {}).text || ''); } catch { }
        if (Buffer.byteLength(text, 'utf8') > CLIP_MAX_BYTES) {
          return creply(400, { ok: false, message: '文本太长（上限 64KB）' });
        }
        (async () => {
          const r = await writeSystemClipboard(text);
          if (!r.ok) return creply(500, { ok: false, message: '写入剪贴板失败：' + r.error });
          creply(200, { ok: true, message: '已写入电脑剪贴板（长度 ' + text.length + '）', length: text.length });
        })();
      });
      return;
    }
    return creply(405, { ok: false, message: 'method not allowed' });
  }

  // ---- 小文件传输（2026-11-03，A5 第二步）--------------------------------------
  // GET  /files             -> { ok, files:[{name,size,at}] }（最近 50 个）
  // POST /file?name=<文件名> -> 原始字节流，≤32MB，存到 Downloads\PhoneAccess\
  // GET  /file?name=<文件名> -> 下载（只用相对文件名，不接受路径）
  if (url.pathname === '/files' && req.method === 'GET') {
    const freply = (code, obj) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { }
    };
    const __all = listUploads().slice().sort((x, y) => (y.at || 0) - (x.at || 0));
     return freply(200, { ok: true, dir: UPLOAD_DIR, defaultDir: DEFAULT_UPLOAD_DIR, maxBytes: UPLOAD_MAX, files: __all.slice(0, 5), total: __all.length });
  }
  // 2026-11-10（用户要求"能改路径"）：
  //   POST /files/dir  {dir}  -> 改手机文件的接收目录（绝对路径；建目录并试写一次再接受）
  //   POST /files/open        -> 在电脑上用资源管理器打开这个目录
  if (url.pathname === '/files/dir' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 16 * 1024) req.destroy(); });
    req.on('end', () => {
      const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { }
      const want = String(j.dir || '').trim().replace(/[\\/]+$/, '');
      if (!validAbsDir(want)) return jr(400, { ok: false, message: '要填绝对路径，例如 D:\\手机传文件（不支持相对路径）' });
      try { mkdirSync(want, { recursive: true }); } catch (e) {
        return jr(500, { ok: false, message: '建不了这个目录：' + ((e && e.message) || e) });
      }
      try {
        const probe = join(want, '.pa-write-test');
        writeFileSync(probe, '1'); unlinkSync(probe);
      } catch (e) {
        return jr(500, { ok: false, message: '这个目录写不进去（权限或只读）：' + ((e && e.message) || e) });
      }
      UPLOAD_DIR = want;
      saveUploadDir();
      try { mkdirSync(join(UPLOAD_DIR, '.staging'), { recursive: true }); } catch { }
      console.log('upload: 接收目录改为 ' + UPLOAD_DIR);
      return jr(200, { ok: true, dir: UPLOAD_DIR });
    });
    return;
  }
  if (url.pathname === '/files/open' && req.method === 'POST') {
    const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
    try { mkdirSync(UPLOAD_DIR, { recursive: true }); } catch { }
    try {
      const ch = spawn('explorer.exe', [UPLOAD_DIR], { detached: true, stdio: 'ignore', windowsHide: false });
      ch.on('error', () => { });
      ch.unref();
      return jr(200, { ok: true, dir: UPLOAD_DIR });
    } catch (e) {
      return jr(500, { ok: false, message: '打不开：' + ((e && e.message) || e) });
    }
  }
  if (url.pathname === '/file' && req.method === 'POST') {
    const freply = (code, obj) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { }
    };
    const name = safeUploadName(url.searchParams.get('name'));
    if (!name) return freply(400, { ok: false, message: '文件名不合法（不支持路径，只传文件名）' });
    try { mkdirSync(UPLOAD_DIR, { recursive: true }); } catch (e) {
      return freply(500, { ok: false, message: '建下载目录失败：' + ((e && e.message) || e) });
    }
    const dest = uniqueUploadPath(name);
    const part = dest + '.part';
    let ws = null;
    try { ws = createWriteStream(part); } catch (e) {
      return freply(500, { ok: false, message: '建文件失败：' + ((e && e.message) || e) });
    }
    let got = 0;
    let done = false;
    const fail = (code, message) => {
      if (done) return;
      done = true;
      try { ws.destroy(); } catch { }
      try { unlinkSync(part); } catch { }
      freply(code, { ok: false, message: message });
    };
    ws.on('error', (e) => fail(500, '写文件失败：' + ((e && e.message) || e)));
    req.on('data', (c) => {
      got += c.length;
      if (got > UPLOAD_MAX) { fail(413, '文件太大（上限 20GB）'); try { req.destroy(); } catch { } }
    });
    req.on('aborted', () => fail(400, '上传被中断（网络断了？）'));
    req.on('error', () => fail(500, '上传出错'));
    req.pipe(ws);
    ws.on('finish', () => {
      if (done) return;
      if (!got) { done = true; try { unlinkSync(part); } catch { } return freply(400, { ok: false, message: '空文件' }); }
      try { renameSync(part, dest); } catch (e) {
        done = true;
        try { unlinkSync(part); } catch { }
        return freply(500, { ok: false, message: '保存失败：' + ((e && e.message) || e) });
      }
      done = true;
      const saved = dest.slice(dest.lastIndexOf('\\') + 1);
      console.log('screen-server: 收到文件 ' + saved + '（' + got + ' B）');
      freply(200, { ok: true, name: saved, size: got, dir: UPLOAD_DIR, message: '已收到：' + saved + '（' + (got / 1048576).toFixed(1) + ' MB）' });
    });
    return;
  }
  if (url.pathname === '/file' && req.method === 'GET') {
    const name = safeUploadName(url.searchParams.get('name'));
    const target = name ? join(UPLOAD_DIR, name) : '';
    let st = null;
    try { st = statSync(target); } catch { }
    if (!name || !st || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('文件不存在');
      return;
    }
    try {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(st.size),
        'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name),
        'cache-control': 'no-store'
      });
      createReadStream(target).pipe(res);
    } catch (e) {
      try { res.end(); } catch { }
    }
    return;
  }

  // ---- 并行分片上传（2026-11-06）：100GB 级大文件，多连接并发吃满 Wi-Fi -------------
  // POST /upload/init   {name,size}          -> {id, chunkSize, parts}（预分配文件，写盘按偏移）
  // POST /upload/part?id=&index=              -> 分片原始字节（按 index*chunkSize 偏移写入）
  // POST /upload/done   {id}                  -> 校验分片齐全 -> 改名到「下载\PhoneAccess」
  // GET  /upload/status?id=                   -> {done:[indexes], parts, chunkSize}（断点续传用）
  // POST /upload/abort  {id}                  -> 清理暂存
  const STAGING_DIR = join(UPLOAD_DIR, '.staging');
  const UP_CHUNK = 32 * 1024 * 1024;
  if (url.pathname === '/upload/init' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', () => {
      const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { }
      const name = safeUploadName(j.name);
      const size = Number(j.size);
      if (!name) return jr(400, { ok: false, message: '文件名不合法' });
      if (!Number.isFinite(size) || size <= 0) return jr(400, { ok: false, message: '文件大小不合法' });
      if (size > UPLOAD_MAX) return jr(413, { ok: false, message: '文件太大（上限 20GB）' });
      try { mkdirSync(STAGING_DIR, { recursive: true }); } catch { }
      try {
        const sf = statfsSync(UPLOAD_DIR);
        const free = Number(sf.bavail) * Number(sf.bsize);
        if (free > 0 && free < size + 512 * 1024 * 1024) return jr(507, { ok: false, message: '电脑硬盘空间不够（需要 ' + (size / 1073741824).toFixed(1) + 'GB）' });
      } catch { }
      const id = randomBytes(8).toString('hex');
      const dir = join(STAGING_DIR, id);
      try {
        mkdirSync(dir, { recursive: true });
        const fd = openSync(join(dir, 'data'), 'w');
        closeSync(fd);
        const fd2 = openSync(join(dir, 'data'), 'r+');
        ftruncateSync(fd2, size);
        closeSync(fd2);
        writeFileSync(join(dir, 'meta.json'), JSON.stringify({ name: name, size: size, chunkSize: UP_CHUNK, created: Date.now() }));
      } catch (e) {
        try { rmSync(dir, { recursive: true, force: true }); } catch { }
        return jr(500, { ok: false, message: '建暂存失败：' + ((e && e.message) || e) });
      }
      const parts = Math.ceil(size / UP_CHUNK);
      console.log('upload: init ' + name + ' ' + size + 'B parts=' + parts + ' id=' + id);
      jr(200, { ok: true, id: id, name: name, size: size, chunkSize: UP_CHUNK, parts: parts });
    });
    return;
  }
  if (url.pathname === '/upload/part' && req.method === 'POST') {
    const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
    const id = String(url.searchParams.get('id') || '');
    const index = Number(url.searchParams.get('index'));
    if (!/^[a-f0-9]{16}$/.test(id) || !Number.isInteger(index) || index < 0) return jr(400, { ok: false, message: '参数不合法' });
    const dir = join(STAGING_DIR, id);
    let meta = null;
    try { meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { }
    if (!meta) return jr(404, { ok: false, message: '上传会话不存在（重新开始）' });
    const offset = index * meta.chunkSize;
    if (offset >= meta.size) return jr(400, { ok: false, message: '分片越界' });
    const maxLen = Math.min(meta.chunkSize, meta.size - offset);
    let ws = null;
    try { ws = createWriteStream(join(dir, 'data'), { flags: 'r+', start: offset }); } catch (e) { return jr(500, { ok: false, message: '打开暂存失败' }); }
    let got = 0;
    let done = false;
    const fail = (code, message) => {
      if (done) return; done = true;
      try { ws.destroy(); } catch { }
      jr(code, { ok: false, message: message });
    };
    req.on('data', (c) => { got += c.length; if (got > maxLen + 1024) { fail(413, '分片太大'); try { req.destroy(); } catch { } } });
    req.on('error', () => fail(500, '分片传输出错'));
    ws.on('error', () => fail(500, '写分片失败'));
    req.pipe(ws);
    ws.on('finish', () => {
      if (done) return;
      if (got !== maxLen) return fail(400, '分片大小不对（' + got + '/' + maxLen + '）');
      done = true;
      try { writeFileSync(join(dir, 'done-' + index), '1'); } catch { }
      jr(200, { ok: true, index: index, size: got });
    });
    return;
  }
  if (url.pathname === '/upload/status' && req.method === 'GET') {
    const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
    const id = String(url.searchParams.get('id') || '');
    if (!/^[a-f0-9]{16}$/.test(id)) return jr(400, { ok: false, message: '参数不合法' });
    const dir = join(STAGING_DIR, id);
    let meta = null;
    try { meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { }
    if (!meta) return jr(404, { ok: false, message: '没有这个上传会话' });
    const parts = Math.ceil(meta.size / meta.chunkSize);
    const doneIdx = [];
    for (let i = 0; i < parts; i++) { try { if (statSync(join(dir, 'done-' + i)).isFile()) doneIdx.push(i); } catch { } }
    return jr(200, { ok: true, id: id, name: meta.name, size: meta.size, chunkSize: meta.chunkSize, parts: parts, done: doneIdx });
  }
  if (url.pathname === '/upload/done' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', () => {
      const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { }
      const id = String(j.id || '');
      if (!/^[a-f0-9]{16}$/.test(id)) return jr(400, { ok: false, message: '参数不合法' });
      const dir = join(STAGING_DIR, id);
      let meta = null;
      try { meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { }
      if (!meta) return jr(404, { ok: false, message: '上传会话不存在' });
      const parts = Math.ceil(meta.size / meta.chunkSize);
      for (let i = 0; i < parts; i++) {
        try { if (!statSync(join(dir, 'done-' + i)).isFile()) return jr(400, { ok: false, message: '还缺分片 ' + i + '（刷新页面可断点续传）' }); } catch { return jr(400, { ok: false, message: '还缺分片 ' + i }); }
      }
      let finalPath = '';
      try { finalPath = uniqueUploadPath(meta.name); renameSync(join(dir, 'data'), finalPath); } catch (e) {
        return jr(500, { ok: false, message: '合并失败：' + ((e && e.message) || e) });
      }
      let sz = 0;
      try { sz = statSync(finalPath).size; } catch { }
      try { rmSync(dir, { recursive: true, force: true }); } catch { }
      console.log('upload: done ' + basename(finalPath) + ' ' + sz + 'B');
      jr(200, { ok: true, name: basename(finalPath), size: sz, dir: UPLOAD_DIR, message: '已收到：' + basename(finalPath) + '（' + (sz / 1048576).toFixed(1) + ' MB）' });
    });
    return;
  }
  if (url.pathname === '/upload/abort' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', () => {
      const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
      let j = {};
      try { j = JSON.parse(body || '{}'); } catch { }
      const id = String(j.id || '');
      if (!/^[a-f0-9]{16}$/.test(id)) return jr(400, { ok: false, message: '参数不合法' });
      try { rmSync(join(STAGING_DIR, id), { recursive: true, force: true }); } catch { }
      return jr(200, { ok: true });
    });
    return;
  }
  // GET /upload/pending -> 未完成的分片上传清单（断点续传提示用）；顺带清掉 3 天前的残留暂存
  if (url.pathname === '/upload/pending' && req.method === 'GET') {
    const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
    const TTL = 3 * 24 * 3600 * 1000;
    const items = [];
    let ids = [];
    try { ids = readdirSync(STAGING_DIR); } catch { ids = []; }
    for (const id of ids) {
      if (!/^[a-f0-9]{16}$/.test(id)) continue;
      const dir = join(STAGING_DIR, id);
      let meta = null;
      try { meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8')); } catch { continue; }
      const size = Number(meta.size) || 0;
      const cs = Number(meta.chunkSize) || UP_CHUNK;
      if (size <= 0) continue;
      const created = Number(meta.created) || 0;
      let age = created ? Date.now() - created : 0;
      if (!Number.isFinite(age) || age < 0) age = 0;
      if (created && age > TTL) {
        try { rmSync(dir, { recursive: true, force: true }); console.log('upload: 清理过期暂存 ' + id); } catch { }
        continue;
      }
      const parts = Math.ceil(size / cs);
      let doneCount = 0;
      for (let i = 0; i < parts; i++) { try { if (statSync(join(dir, 'done-' + i)).isFile()) doneCount++; } catch { } }
      if (!doneCount) {
        // 一片都没传成 → 没有可续的内容；超过 1 小时就清掉（取消/断网留下的空壳会预占文件大小）
        if (!created || age > 3600 * 1000) {
          try { rmSync(dir, { recursive: true, force: true }); console.log('upload: 清理空壳暂存 ' + id); } catch { }
        }
        continue;
      }
      items.push({
        id: id, name: String(meta.name || '未命名'), size: size, chunkSize: cs, parts: parts,
        doneCount: doneCount, pct: Math.min(100, Math.floor(doneCount * 100 / parts)),
        created: created, ageMs: age
      });
    }
    items.sort((a, b) => b.created - a.created);
    return jr(200, { ok: true, items: items.slice(0, 8), maxBytes: UPLOAD_MAX });
  }

  // ---- 大文件传输（2026-11-06）：浏览电脑文件、下载到手机 ---------------------
  // GET /browse?dir=<绝对路径>：只在用户主目录（USERPROFILE）以下浏览；不给 dir 时列常用目录
  // GET /download?path=<绝对路径>：流式下载（同样只允许用户主目录以下）
  if (url.pathname === '/browse' && req.method === 'GET') {
    const jr = (code, obj) => {
      try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { }
    };
    const home = process.env.USERPROFILE || '';
    const desk = desktopDir();
    const rootNames = [desk, join(home, 'Downloads'), join(home, 'Documents'), join(home, 'Pictures')];
    const roots = rootNames.filter((p) => { try { return statSync(p).isDirectory(); } catch { return false; } });
    const dir = String(url.searchParams.get('dir') || '').trim();
    if (!dir) {
      return jr(200, { ok: true, dir: '', home: home, items: roots.map((p) => ({ name: basename(p), path: p, dir: true })) });
    }
    let real = '';
    try { real = resolve(dir); } catch { return jr(400, { ok: false, message: '路径不合法' }); }
    if (!pathUnderRoots(real)) return jr(403, { ok: false, message: '只能浏览「桌面/下载/文档/图片」里的文件' });
    let ents = [];
    try { ents = readdirSync(real, { withFileTypes: true }); } catch (e) { return jr(404, { ok: false, message: '打不开这个文件夹' }); }
    const items = [];
    for (const ent of ents) {
      if (items.length >= 500) break;
      const p = join(real, ent.name);
      if (ent.isDirectory()) { items.push({ name: ent.name, path: p, dir: true }); continue; }
      let st = null;
      try { st = statSync(p); } catch { continue; }
      if (!st.isFile()) continue;
      items.push({ name: ent.name, path: p, dir: false, size: st.size, at: Math.round(st.mtimeMs) });
    }
    items.sort((a, b) => (b.dir ? 1 : 0) - (a.dir ? 1 : 0) || String(a.name).localeCompare(String(b.name)));
    const isRoot = roots.some((r) => resolve(r).toLowerCase() === real.toLowerCase());
    return jr(200, { ok: true, dir: real, parent: (isRoot ? null : dirname(real)), items: items });
  }
  if (url.pathname === '/download' && req.method === 'GET') {
    const raw = String(url.searchParams.get('path') || '');
    let real = '';
    try { real = resolve(raw); } catch { real = ''; }
    if (!real || !pathUnderRoots(real)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' }); res.end('只能下载「桌面/下载/文档/图片」里的文件'); return;
    }
    let st = null;
    try { st = statSync(real); } catch { }
    if (!st || !st.isFile()) { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('文件不存在'); return; }
    const nm = basename(real);
    try {
      res.writeHead(200, {
        'content-type': 'application/octet-stream',
        'content-length': String(st.size),
        'content-disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(nm),
        'cache-control': 'no-store'
      });
      createReadStream(real).pipe(res);
    } catch (e) { try { res.end(); } catch { } }
    return;
  }

  // ---- 高性能模式（Sunshine/Moonlight）--------------------------------------
  // GET  /sunshine-status    -> 安装/服务/凭据/授权/配置摘要
  // GET  /sunshine-pairings  -> 等待 PIN 的 Moonlight 设备
  // POST /sunshine-pin       -> { pairing_id, pin, name } 提交 PIN
  // 2026-11-08 删除 7 天试用：产品完全免费，以上接口不再要求许可证（原来的授权门槛已删）。
  if (url.pathname === '/sunshine-status') {
    (async () => {
      const installed = fileExists(SUNSHINE_EXE);
      const webUp = installed ? await sunshineWebUp() : false;
      const creds = !!readSunshineCreds();
      let cfg = null;
      if (webUp && creds) {
        const r = await sunshineApi('GET', '/api/config');
        if (r.ok) {
          try {
            const j = JSON.parse(r.body);
            cfg = {
              name: String(j.sunshine_name || ''),
              version: String(j.version || ''),
              port: String(j.port || ''),
              bind: String(j.bind_address || '')
            };
          } catch { }
        }
      }
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({
          ok: true,
          installed: installed,
          webUp: webUp,
          credentialsSet: creds,
          // 2026-11-08 删除 7 天试用：产品完全免费 → 恒为 true（页面靠它显示"可用"，不再因没有许可证而隐藏）
          licensed: isFullFunction(),
          fix: sunshineFixJob,   // 2026-11-08：凭据修复进度（idle/running/done/error）
          lanIps: privateIps(),
          tailnetIp: (() => { try { const ifs = os.networkInterfaces(); for (const n of Object.keys(ifs)) { if (!/tailscale/i.test(n)) continue; for (const it of (ifs[n] || [])) { if (it && it.family === 'IPv4' && /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(it.address)) return it.address; } } } catch (e) { } return ''; })(),
          webPort: 47990,
          init: sunshineInitJob,
          component: {
            configured: (Array.isArray(sunshineComp.urls) && sunshineComp.urls.length > 0 && !!sunshineComp.sha256),
            localMsi: fileExists(join(HERE, 'Sunshine-Windows-AMD64-installer.msi')),
            job: sunshineJob
          },
          sunshine: cfg
        }));
      } catch { }
    })();
    return;
  }
  // 高性能模式：管理页账号（只给已通过鉴权的页面；用于在手机上打开 Sunshine 管理页加游戏）
  // 高性能模式：一键初始化/修复（已安装但没凭据时；会弹 UAC）
  if (url.pathname === '/sunshine-init' && req.method === 'POST') {
    runSunshineInit().catch(() => { });
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, job: sunshineInitJob }));
    } catch { }
    return;
  }
  if (url.pathname === '/sunshine-creds') {
    const c = readSunshineCreds();
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: !!c, username: c ? c.username : '', password: c ? c.password : '', host: sunshineHost() }));
    } catch { }
    return;
  }
  if (url.pathname === '/sunshine-pairings') {
    const sreply = (code, obj) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { }
    };
    // 2026-11-08 删除 7 天试用：产品完全免费，不再因为没许可证而拒绝配对。
    if (!readSunshineCreds()) {
      return sreply(200, { ok: false, error: '高性能模式还没初始化（缺凭据文件）。重启一次「轻屏」或重新运行安装包。' });
    }
    (async () => {
      const r = await sunshineApi('GET', '/api/pin');
      if (!r.ok) return sreply(200, { ok: false, error: '连不上 Sunshine（HTTP ' + (r.httpStatus || 0) + '）' });
      let j = null;
      try { j = JSON.parse(r.body); } catch { }
      const list = (j && Array.isArray(j.pairings)) ? j.pairings : [];
      const pairings = list.slice(0, 8).map((p) => ({
        id: String((p && p.id) || ''),
        name: String((p && p.name) || ''),
        address: String((p && p.address) || '')
      })).filter((p) => p.id);
      // 2026-11-08：顺带告诉页面"这台电脑已经配过几台"。反复配对会在 Sunshine 里堆出
      // 多条同名证书，Moonlight 之后就会报 401 / Certificate verification failed，
      // 页面据此提前提醒"先清空配对再重配"。
      let cs = { count: 0, names: [] };
      try { cs = await sunshineClientStats(); } catch { }
      sreply(200, { ok: true, pairings: pairings, pairCount: cs.count, pairNames: cs.names });
    })();
    return;
  }
  if (url.pathname === '/sunshine-pin' && req.method === 'POST') {
    const sreply = (code, obj) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { }
    };
    // 2026-11-08 删除 7 天试用：产品完全免费，提交 PIN 不再需要许可证。
    let pbody = '';
    req.on('data', (c) => { pbody += c; if (pbody.length > 8192) req.destroy(); });
    req.on('end', () => {
      let pairingId = '';
      let pin = '';
      let name = '';
      try {
        const m = JSON.parse(pbody || '{}') || {};
        pairingId = String(m.pairing_id || '').trim().toLowerCase();
        pin = String(m.pin || '').trim();
        name = String(m.name || '').trim().slice(0, 40);
      } catch { }
      if (!/^[0-9a-f]{32}$/.test(pairingId)) return sreply(400, { ok: false, message: '配对请求 id 不对（应由页面自动带过来）' });
      if (!/^\d{4}$/.test(pin)) return sreply(400, { ok: false, message: 'PIN 是 Moonlight 上显示的 4 位数字' });
      (async () => {
        const tryPin = async (pid) => {
          const r = await sunshineApi('POST', '/api/pin', {
            pairing_id: pid,
            pin: pin,
            name: name || '手机'
          }, 20000);
          let j = null;
          try { j = JSON.parse(r.body || ''); } catch { }
          const good = !!(r.ok && j && (j.status === true || j.status === 'true'));
          return { r, j, good };
        };
        let out = await tryPin(pairingId);
        // 兜底：Moonlight 重新发起配对时 pairing_id 会变，页面带的是旧的 → 自动用最新的重试一次。
        // （PIN 是客户端自己生成并校验的，换 id 重试不会把不相干的设备配进来。）
        if (!out.good) {
          const refresh = await sunshineApi('GET', '/api/pin', null, 8000);
          let list = [];
          try {
            const lj = JSON.parse(refresh.body || '{}');
            list = Array.isArray(lj && lj.pairings) ? lj.pairings : [];
          } catch { }
          const newest = list.length ? String(list[list.length - 1].id || '').toLowerCase() : '';
          if (newest && newest !== pairingId) out = await tryPin(newest);
        }
        const { r, j, good } = out;
        if (!r.ok) {
          const st = r.httpStatus || 0;
          // 2026-11-08：401 不是"PIN 错了"，而是本机凭据和 Sunshine 不一致 → 引导一键修复
          if (st === 401) {
            return sreply(200, {
              ok: false, needFix: true,
              message: '高性能模式凭据和 Sunshine 不一致（HTTP 401），不是 PIN 的问题。点下面「修复凭据」，等十几秒（会弹管理员授权），再重新配对一次。'
            });
          }
          return sreply(200, { ok: false, message: 'Sunshine 拒绝了配对（HTTP ' + st + '）' + (st === 0 ? '：连不上 Sunshine，确认它还在运行' : '') });
        }
        sreply(200, {
          ok: good,
          status: j ? j.status : null,
          message: good ? '配对成功：回 Moonlight 里选「Desktop」就能开始串流。' : 'PIN 不对或配对超时：在 Moonlight 里重新点一次配对，拿到新的 4 位 PIN 后立刻回来输。'
        });
      })();
    });
    return;
  }
  // POST /sunshine-fix —— 一键修复高性能模式凭据（配对报 HTTP 401 时用）。
  // 会弹一次管理员授权（要重启 Sunshine 服务）。返回 job 状态，页面轮询 /sunshine-status 看 fix 字段。
  if (url.pathname === '/sunshine-fix' && req.method === 'POST') {
    const freply = (code, obj) => {
      try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { }
    };
    if (!fileExists(SUNSHINE_EXE)) return freply(200, { ok: false, message: '这台电脑还没装高性能组件（Sunshine）。' });
    runSunshineCredFix().catch(() => { });
    return freply(200, { ok: true, phase: 'running', message: '正在修复凭据：系统会弹一次管理员授权，点「是」等十几秒再回来配对。' });
  }
  // POST /sunshine-unpair —— 清空已配对设备（Sunshine 的 unpair-all）。
  // 为什么要它：真机实测反复配对会堆出多条同名记录，之后重连报证书身份错误，
  // 客户在页面上点一下"清空配对"就能重新配对，不用重装。
  if (url.pathname === '/sunshine-unpair' && req.method === 'POST') {
    const sreply = (code, obj) => {
      try {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      } catch { }
    };
    // 2026-11-08 删除 7 天试用：产品完全免费，清空配对不再要求许可证。
    if (!readSunshineCreds()) return sreply(200, { ok: false, message: '高性能模式还没初始化（缺凭据文件）。' });
    (async () => {
      const r = await sunshineApi('POST', '/api/clients/unpair-all', null, 15000);
      if (!r.ok) return sreply(200, { ok: false, message: 'Sunshine 没同意清空配对（HTTP ' + (r.httpStatus || 0) + '）' });
      sreply(200, { ok: true, message: '已清空配对：在 Moonlight 里删除电脑再加一次，重新输入 PIN。' });
    })();
    return;
  }

  // ---- 画质档位（改"发送宽度"，立即生效，不再需要重启）-------------------------
  // 2026-10-30 画质修复：抓屏永远按显示器原生宽度（见顶部 CAPTURE_W 的注释），
  // 画质档位只改服务端 sharp 降采样的目标宽度。CAP_W 是活变量，/stream 每帧按它重算，
  // 所以这里写配置 + 改 CAP_W 就生效了 —— 以前要整机重启，用户实测"点哪个都一样糊"。
  // 安全性：只接受 800..3840 的整数，写进我们自己配置里的一个数字，不接受任意内容。
  if (url.pathname === '/set-quality' && req.method === 'POST') {
    let qbody = '';
    req.on('data', (c) => { qbody += c; if (qbody.length > 4096) req.destroy(); });
    req.on('end', () => {
      const qreply = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(obj));
      };
      let w = 0;
      try { w = Math.round(Number((JSON.parse(qbody || '{}') || {}).captureWidth)); } catch { }
      if (!Number.isFinite(w) || w < 800 || w > 3840) {
        return qreply(400, { ok: false, message: '宽度必须在 800 到 3840 之间' });
      }
      const qcfgPath = join(HERE, 'product.config.json');
      let qcfg = null;
      try { qcfg = JSON.parse(readFileSync(qcfgPath, 'utf8').replace(/^\uFEFF/, '')); } catch { }
      if (!qcfg) return qreply(500, { ok: false, message: '读不到配置文件，无法修改' });
      if (!qcfg.screen) qcfg.screen = {};
      qcfg.screen.maxCaptureWidth = w;
      try {
        writeFileSync(qcfgPath, JSON.stringify(qcfg, null, 2), 'utf8');
      } catch (e) {
        return qreply(500, { ok: false, message: '写配置文件失败：' + e.message });
      }
      const prevW = CAP_W;
      const applied = setDeliveryWidth(w);
      console.log('screen-server: delivery width ' + prevW + ' -> ' + applied
        + '（抓屏仍按原生 ' + CAPTURE_W + '，立即生效）');
      // 半免费：未授权机器设到超清档时，把"每天免费额度/今天还剩多少"讲清楚。
      // 不拦截——配额用完后发帧处自动按高清出图（见 deliverCapW），设置本身永远允许。
      let quotaNote = '';
      let quota = null;
      try {
        quota = ultraStatus();
        if (applied > ULTRA_LIMIT && !quota.licensed) {
          quotaNote = quota.exhausted
            ? '（提醒：今天的超清免费时长已用完，现在会先按高清出图，明天 0 点自动恢复；安装许可证不限时长）'
            : '（未授权机器超清每天免费 ' + Math.round(quota.limitSec / 60) + ' 分钟，今天还剩约 ' + Math.round(quota.remainingSec / 60) + ' 分钟）';
        }
      } catch { }
      // 立即生效：不需要重启。抓屏宽度本来就是原生的，画质档位只是服务端的发送宽度。
      qreply(200, {
        ok: true,
        captureWidth: applied,
        requested: w,
        previous: prevW,
        captureNative: CAPTURE_W,
        restarting: false,
        needFullRestart: false,
        ultraQuota: quota,
        message: '已生效：发送宽度 ' + applied
          + (applied < CAPTURE_W ? '（抓屏仍按原分辨率 ' + CAPTURE_W + '，所以字更清楚、帧率不掉）' : '（原分辨率，最清晰）')
          + '，不用重启。' + quotaNote
      });
    });
    return;
  }


  // ---- 更新下载进度（页面每 1 秒轮询一次，用来显示"已下载 x/50MB"和卡住提示）----
  if (url.pathname === '/update-progress') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(updatePublicState()));
    return;
  }

  // ---- 检查更新（客户主动点才会执行）------------------------------------------
  // 设计原则（和"不给卖家留远程入口"一致）：**只有客户点这个按钮，本机才去联网**。
  // 产品平时不做任何出站请求、不后台轮询、不回连。
  // 更新源地址来自 product.config.json（服务端配置），**不接受客户端传 url**，
  // 所以这里不存在被拿来当 SSRF 跳板的问题。
  if (url.pathname === '/update-check') {
    const reply = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    let cfgNow = {};
    try { cfgNow = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { }
    const current = String((cfgNow && cfgNow.version) || '');
    const upd = (cfgNow && cfgNow.update) || {};
    const src = String(upd.url || '').trim();
    // 国内镜像（2026-10-30）：GitHub 直连不稳时，卖家在 update.mirror 填一个能直连的 exe 地址
    // （例如国内 OSS/COS 直链）。只认 https + .exe；页面把它当首选、GitHub 当备选。
    const mirror = String(upd.mirror || '').trim();
    let mirrorOk = /^https:\/\/\S+\.exe(\?\S*)?$/i.test(mirror);
    // 手动下载页（2026-10-31）：蓝奏云/网盘这类没有稳定直链的，只能给一个"页面"，让客户自己点下载
    const mirrorPageRaw = String(upd.mirrorPage || '').trim();
    const mirrorPage = /^https:\/\/\S+/i.test(mirrorPageRaw) ? mirrorPageRaw : '';
    // 手动下载页的说明（蓝奏云密码等）：纯文本、限长，页面按文本渲染
    const mirrorPageNote = mirrorPage ? String(upd.mirrorPageNote || '').slice(0, 60) : '';
    // GitHub Releases（2026-10-30）：老客户点「检查更新」直接从这个 release 拿新版。
    // 配置写法 update.github = { "owner": "...", "repo": "..." }，公开仓库不需要 token。
    // 只做一次 GET，不轮询、不后台检查——和"产品平时不联网"的既有承诺一致。
    const gh = (upd.github && upd.github.owner && upd.github.repo)
      ? (String(upd.github.owner).replace(/[^A-Za-z0-9_.-]/g, '') + '/' + String(upd.github.repo).replace(/[^A-Za-z0-9_.-]/g, ''))
      : '';
    // 国内主源（2026-11-02 用户要求）：**默认走 Gitee，GitHub 只做备选**。
    // 客户大多在国内，直连 GitHub 实测有时只有 ~25KB/s 甚至打不开。
    //
    // 为什么不直接用 Gitee 的 /releases/latest：那个接口返回"最近创建的发行版"，
    // 我们补传旧版归档（v1.0.12）之后它就指向旧版了；所以改成拉发行版列表，
    // 在 tag 形如 vX.Y.Z 的里面挑版本号最大的一个（排除 tailscale-android-* 之类的镜像 tag）。
    const gt = (upd.gitee && upd.gitee.owner && upd.gitee.repo)
      ? {
        owner: String(upd.gitee.owner).replace(/[^A-Za-z0-9_.-]/g, ''),
        repo: String(upd.gitee.repo).replace(/[^A-Za-z0-9_.-]/g, '')
      }
      : null;
    const giteePage = gt ? ('https://gitee.com/' + gt.owner + '/' + gt.repo + '/releases') : '';
    const githubPage = gh ? ('https://github.com/' + gh + '/releases/latest') : '';
    if (!src && !gh && !gt) {
      // 没配更新源也不装作能更新：老实说清楚当前版本，让客户联系卖家
      reply(200, { configured: false, current: current, hasUpdate: false });
      return;
    }
    if (src && !/^https?:\/\//i.test(src)) {
      reply(200, { configured: false, current: current, hasUpdate: false, error: '更新地址格式不对（要 http/https）' });
      return;
    }
    const timeoutMs = Math.max(2000, Math.min(20000, Number(upd.timeoutMs) || 8000));
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    // 版本比较：按数字段逐段比，非数字按字符串兜底（够用，不引第三方库）
    const cmp = (a, b) => {
      const pa = String(a).split(/[.\-+]/), pb = String(b).split(/[.\-+]/);
      for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
        const x = pa[i] || '0', y = pb[i] || '0';
        const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
        if (nx && ny) { const d = Number(x) - Number(y); if (d) return d < 0 ? -1 : 1; }
        else { if (x !== y) return x < y ? -1 : 1; }
      }
      return 0;
    };
    // 从一组发行版附件里挑"安装包"：优先看起来像 setup/install 的 exe，其次任意 exe
    const pickExeAsset = (assets) => {
      const list = Array.isArray(assets) ? assets : [];
      return list.find((a) => /\.exe$/i.test(String((a && a.name) || '')) && /setup|install|安装|轻屏/i.test(String((a && a.name) || '')))
        || list.find((a) => /\.exe$/i.test(String((a && a.name) || '')))
        || null;
    };
    (async () => {
      try {
        let j = null;
        let srcTag = '';
        let giteeErr = '';
        if (gt) {
          // Gitee 发行版列表：一次 GET（最多 100 条），挑产品版本里最高的那个
          try {
            const gApi = 'https://gitee.com/api/v5/repos/' + gt.owner + '/' + gt.repo + '/releases?per_page=100';
            const gr = await fetch(gApi, {
              signal: ac.signal,
              headers: { 'user-agent': 'PhoneAccess-UpdateCheck', 'cache-control': 'no-cache' }
            });
            if (!gr.ok) throw new Error('返回 ' + gr.status);
            const gList = await gr.json();
            let best = null;
            (Array.isArray(gList) ? gList : []).forEach((rel) => {
              const v = String((rel && rel.tag_name) || '').replace(/^v/i, '').trim();
              if (!/^\d+\.\d+(\.\d+)?$/.test(v)) return;          // 排除 tailscale-android-* 之类的非产品 tag
              if (!best || cmp(v, best.version) > 0) best = { version: v, rel: rel };
            });
            if (!best) throw new Error('没有产品发行版');
            const gExe = pickExeAsset(best.rel && best.rel.assets);
            const gAssets = (best.rel && best.rel.assets) || [];
            const gParts = gAssets.filter((a) => /\.part\d+$/i.test(String((a && a.name) || '')));
            if (!gExe && !gParts.length) throw new Error('最新发行版里没有安装包');
            const gBody = String((best.rel && best.rel.body) || '');
            // 发版约定：发行版正文里写 SHA256：xxxx；有它就能在下载后校验（Gitee API 不给 asset digest）
            const gSha = (gBody.match(/SHA256[^\r\n]{0,12}?([0-9a-fA-F]{64})/i) || [])[1] || '';
            j = {
              version: best.version,
              notes: gBody.length > 900 ? (gBody.slice(0, 900) + '…') : gBody,
              url: String((gExe && gExe.browser_download_url) || ''),
              sha256: gSha.toLowerCase(),
              page: 'https://gitee.com/' + gt.owner + '/' + gt.repo + '/releases/tag/v' + best.version,
              split: !gExe && gParts.length > 0,
              splitParts: (!gExe && gParts.length) ? gParts.map((a) => ({ name: a.name, url: a.browser_download_url })) : []
            };
            srcTag = 'gitee';
          } catch (e) {
            giteeErr = 'Gitee：' + ((e && e.message) || '检查失败');
          }
        }
        if (!j && gh) {
          // GitHub 的 tag 通常带 v 前缀（v1.0.6），配置里的 version 不带（1.0.6），比较前先剥掉
          const api = 'https://api.github.com/repos/' + gh + '/releases/latest';
          const r = await fetch(api, {
            signal: ac.signal,
            headers: {
              'accept': 'application/vnd.github+json',
              'user-agent': 'PhoneAccess-UpdateCheck',
              'cache-control': 'no-cache'
            }
          });
          if (!r.ok) { reply(200, { configured: true, current: current, hasUpdate: false, error: 'GitHub 返回 ' + r.status }); return; }
          const rel = await r.json();
          const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
          // 优先挑"看起来是安装包"的 exe；没有就退回 release 页面
          const exe = assets.find((a) => /\.exe$/i.test(String((a && a.name) || '')) && /setup|install|安装|轻屏/i.test(String((a && a.name) || '')))
            || assets.find((a) => /\.exe$/i.test(String((a && a.name) || '')));
          const body = String((rel && rel.body) || '');
          j = {
            version: String((rel && rel.tag_name) || '').replace(/^v/i, ''),
            notes: body.length > 900 ? (body.slice(0, 900) + '…') : body,
            url: String((exe && exe.browser_download_url) || ''),
            // GitHub 现在会给 asset 带 sha256 digest；有它就能在下载后校验，防止镜像给错版本
            sha256: String((exe && exe.digest) || '').replace(/^sha256:/i, '').toLowerCase(),
            page: String((rel && rel.html_url) || '')
          };
        } else if (!j && src) {
          const r = await fetch(src, { signal: ac.signal, headers: { 'cache-control': 'no-cache' } });
          if (!r.ok) { reply(200, { configured: true, current: current, hasUpdate: false, error: '更新服务返回 ' + r.status }); return; }
          j = await r.json();
          srcTag = 'url';
        }
        if (!j) {
          // 一个源都没拿到版本：把原因说清楚（Gitee 的错因放在最前面，客户大多在国内）
          reply(200, {
            configured: true,
            current: current,
            hasUpdate: false,
            error: (giteeErr ? (giteeErr + '；') : '') + '检查更新失败：更新源没有返回版本信息',
            mirrorPage: mirrorPage,
            mirrorPageNote: mirrorPageNote,
            giteePage: giteePage,
            githubPage: githubPage
          });
          return;
        }
        const latest = String((j && j.version) || '');
        const hasUpdate = !!(latest && current && cmp(latest, current) > 0);
        // 镜像里如果写死了版本号，必须和 latest 一致；否则会「提示新版本、却下到旧包」
        const mirrorVer = (mirror.match(/v?(\d+\.\d+\.\d+)/i) || [])[1] || '';
        const mirrorStale = !!(mirrorVer && latest && mirrorVer !== latest);
        if (mirrorStale) mirrorOk = false;

        // 下载源优先级（2026-11-02 用户要求：国内默认 Gitee，GitHub 只做备选）：
        //   ① Gitee 发行版里「最新版本」的 exe 直链。
        //      注意不能用本地配置里的 update.mirror：那是**打包时**的版本，老客户机器上永远指向老版本，
        //      一有新版本就被下面的 stale 判定丢掉，结果所有人都被迫走 GitHub（国内基本下不动）。
        //   ② 配置里的国内镜像 update.mirror（版本号与本机配置一致时才用；老客户/旧配置兜底）
        //   ③ GitHub asset
        const jUrl = String((j && j.url) || '');
        let downloadUrl = jUrl;
        let fallbackUrl = '';
        let sourceTag = srcTag || (jUrl ? 'github' : '');
        if (srcTag === 'gitee' && jUrl) {
          downloadUrl = jUrl;
          // GitHub 只做备选：按 release 约定拼资产直链（不额外请求 GitHub API，国内那个接口又慢又常被墙）
          // 2026-11-06 修正：资产名不能写死（改成 LightScreen-Setup 后，原来的 PhoneAccess-Setup 备用链接直接 404）。
          // 做法：把 Gitee 资产名里的版本号换成最新版本号，其余后缀（-release.exe 等）原样保留：
          //   LightScreen-Setup-v1.0.16-release.exe  --(latest=1.0.17)-->  LightScreen-Setup-v1.0.17-release.exe
          const giteeAsset = (jUrl.split('/').pop() || '').split('?')[0];
          const ghAssetName = giteeAsset
            ? giteeAsset.replace(/(^|[^0-9])v?\d+\.\d+\.\d+/i, function (m0, p1) { return p1 + 'v' + latest; })
            : ('LightScreen-Setup-v' + latest + '.exe');
          fallbackUrl = (gh && latest && ghAssetName)
            ? ('https://github.com/' + gh + '/releases/download/v' + latest + '/' + ghAssetName)
            : '';
        } else if (mirrorOk) {
          downloadUrl = mirror;
          sourceTag = 'mirror';
          fallbackUrl = jUrl;
        } else if (jUrl) {
          downloadUrl = jUrl;
          sourceTag = 'github';
          fallbackUrl = mirrorOk ? mirror : '';
        }
        const downloadLabel = (sourceTag === 'gitee') ? '国内下载（Gitee）'
          : (sourceTag === 'mirror' ? '国内镜像下载' : '下载并安装');
        const fallbackLabel = (sourceTag === 'gitee' || sourceTag === 'github') ? '改用 GitHub 下载'
          : (mirrorOk ? '改用国内镜像下载' : '改用 GitHub 下载');
        // 下载后校验用：Gitee 的 SHA256 来自发行版正文的发版约定；拿不到就空着（不瞎填配置里的 hash，
        // 那是**当前版本**的 hash，拿它校验新版本必然失败）
        let sha256 = String((j && j.sha256) || '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(sha256)) sha256 = '';
        reply(200, {
          configured: true,
          current: current,
          latest: latest,
          hasUpdate: hasUpdate,
          notes: String((j && j.notes) || ''),
          downloadUrl: downloadUrl,
          downloadLabel: downloadLabel,
          fallbackUrl: fallbackUrl,
          fallbackLabel: fallbackLabel,
          // source: gitee=国内主源；mirror=配置里的国内镜像；github=只有 GitHub 能用；url=自定义 JSON 源
          source: sourceTag,
          mirror: mirrorOk ? mirror : '',
          mirrorPage: mirrorPage,
          mirrorPageNote: mirrorPageNote,
          sha256: sha256,
          pageUrl: String((j && j.page) || giteePage || githubPage),
          giteePage: giteePage,
          githubPage: githubPage,
          error: ''
        });
      } catch (e) {
        const msg = (e && e.name === 'AbortError') ? '检查超时' : ('检查失败：' + ((e && e.message) || '未知错误'));
        reply(200, { configured: true, current: current, hasUpdate: false, error: msg });
      } finally {
        clearTimeout(timer);
      }
    })();
    return;
  }

  // ---- 下载并启动新版安装包（客户在「检查更新」里点「下载并安装」才会执行）------
  // 安全边界：只接受 GitHub 的下载域名 / 配置里的国内镜像域名 + https + .exe。
  // 页面不能指定任意 URL，否则这个接口就成了本机上的通用下载器 / SSRF 跳板。
  // 2026-10-30：改成流式下载 + 看门狗 + 进度。原来只是一次 arrayBuffer() 等 10 分钟，
  // 国内不翻墙时连 GitHub 会一直挂着，页面永远"下载中…"，电脑端也不报错。
  if (url.pathname === '/update-install' && req.method === 'POST') {
    const reply = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(obj));
    };
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8192) req.destroy(); });
    req.on('end', () => {
      let reqObj = {};
      try { reqObj = JSON.parse(body || '{}') || {}; } catch { }
      let target = String(reqObj.url || '').trim();
      // 页面在 /update-check 时拿到 GitHub asset 的 sha256；下载完必须校验，防止镜像给旧包
      let expectedSha = String(reqObj.sha256 || '').trim().replace(/^sha256:/i, '').toLowerCase();
      if (!/^https:\/\//i.test(target)) return reply(400, { ok: false, message: '下载地址必须是 https' });
      if (!/\.exe(\?|$)/i.test(target)) return reply(400, { ok: false, message: '下载地址不是 exe 安装包' });
      // 允许的域名 = GitHub 下载域名 + 配置里的国内镜像域名（只由卖家在配置里指定）
      let mirror = '';
      try {
        const mcfg = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, ''));
        mirror = String((mcfg.update && mcfg.update.mirror) || '').trim();
        if (!/^[0-9a-f]{64}$/.test(expectedSha)) {
          expectedSha = String((mcfg.update && mcfg.update.sha256) || '').trim().replace(/^sha256:/i, '').toLowerCase();
        }
      } catch { }
      // 允许的域名 = GitHub 下载域名 + Gitee（国内主源）+ 配置里的国内镜像域名（只由卖家在配置里指定）
      const allowedHosts = ['github.com', 'objects.githubusercontent.com', 'github-releases.githubusercontent.com', 'release-assets.githubusercontent.com', 'gitee.com', 'gitee.io'];
      try {
        if (/^https:\/\//i.test(mirror)) {
          const mh = new URL(mirror).hostname.toLowerCase();
          if (mh) allowedHosts.push(mh);
        }
      } catch { }
      let host = '';
      try { host = new URL(target).hostname.toLowerCase(); } catch { }
      if (!allowedHosts.includes(host)) return reply(400, { ok: false, message: '下载地址不在允许的域名内：' + host });

      const tmpDir = process.env.TEMP || process.env.TMP || '.';
      const fileName = 'PhoneAccess-Update-' + Date.now() + '.exe';
      const dest = join(tmpDir, fileName);
      const part = dest + '.part';
      console.log('screen-server: 开始下载新版 -> ' + dest + ' (' + target + ')');

      updateState = { at: Date.now(), phase: 'connecting', bytes: 0, total: 0, startedAt: Date.now(), lastByteAt: Date.now(), error: '', url: target };
      const ac = new AbortController();
      let aborted = false;
      const abortWith = (reason) => {
        if (aborted) return;
        aborted = true;
        updateState.phase = 'error';
        updateState.error = reason;
        updateState.at = Date.now();
        try { ac.abort(); } catch { }
      };
      // 看门狗：连接 20 秒无响应 / 下载中 20 秒没新数据 / 总时长 8 分钟 → 立即判失败
      const watchdog = setInterval(() => {
        const idle = Date.now() - updateState.lastByteAt;
        if (updateState.phase === 'connecting' && Date.now() - updateState.startedAt > 20000) {
          abortWith('连接下载服务器超时（20 秒没响应）。国内直连 GitHub 经常这样：请开代理重试，或让卖家发国内网盘链接。');
        } else if (updateState.phase === 'downloading' && idle > 20000) {
          abortWith('下载卡住了（20 秒没新数据）。网络不稳或被中断：可以重试，或让卖家发国内网盘链接。');
        } else if (updateState.phase === 'downloading' && updateState.total > 0 && Date.now() - updateState.startedAt > 45000) {
          // 慢速看门狗（2026-10-30 实测）：国内直连 GitHub 的 asset CDN 实测只有 ~25 KB/s，
          // 52MB 要下 35 分钟——不拦的话用户会以为"点了没反应"。低于 60KB/s 且预计还要 >10 分钟就直接判失败。
          const secs = (Date.now() - updateState.startedAt) / 1000;
          const speed = updateState.bytes / Math.max(1, secs);                 // B/s
          const remainSec = speed > 0 ? (updateState.total - updateState.bytes) / speed : Infinity;
          if (speed < 60 * 1024 && remainSec > 600) {
            abortWith('下载太慢：平均只有 ' + Math.max(1, Math.round(speed / 1024)) + ' KB/s，按这个速度还要约 '
              + Math.round(remainSec / 60) + ' 分钟，已停止。国内直连 GitHub 常见这种情况：请开代理重试，或让卖家发国内网盘链接。');
          }
        } else if (Date.now() - updateState.startedAt > 8 * 60 * 1000) {
          abortWith('下载超时（超过 8 分钟）。');
        }
      }, 1000);
      (async () => {
        try {
          const r = await fetch(target, {
            signal: ac.signal,
            headers: { 'user-agent': 'PhoneAccess-UpdateCheck', 'cache-control': 'no-cache' }
          });
          if (!r.ok) throw new Error('下载失败：HTTP ' + r.status);
          const total = Number(r.headers.get('content-length') || 0);
          if (total > 400 * 1024 * 1024) throw new Error('安装包超过 400MB，已拒绝');
          updateState.phase = 'downloading';
          updateState.total = total;
          updateState.at = Date.now();
          const reader = (r.body && typeof r.body.getReader === 'function') ? r.body.getReader() : null;
          const parts = [];
          let got = 0;
          if (reader) {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (aborted) throw new Error(updateState.error || '已中止');
              const chunk = Buffer.from(value);
              got += chunk.length;
              if (got > 400 * 1024 * 1024) throw new Error('安装包超过 400MB，已拒绝');
              parts.push(chunk);
              updateState.bytes = got;
              updateState.lastByteAt = Date.now();
            }
          } else {
            const buf = Buffer.from(await r.arrayBuffer());
            got = buf.length; parts.push(buf);
            updateState.bytes = got; updateState.lastByteAt = Date.now();
          }
          if (aborted) throw new Error(updateState.error || '已中止');
          const buf = Buffer.concat(parts);
          if (!buf.length) throw new Error('下载到的文件是空的');
          if (/^[0-9a-f]{64}$/.test(expectedSha)) {
            const actualSha = createHash('sha256').update(buf).digest('hex');
            if (actualSha !== expectedSha) {
              throw new Error('安装包校验失败：SHA256 不一致（可能下到了旧版本或文件损坏），已停止，没有运行安装程序。');
            }
          }
          writeFileSync(part, buf);
          try { renameSync(part, dest); } catch { writeFileSync(dest, buf); try { unlinkSync(part); } catch { } }
          updateState.phase = 'done';
          updateState.at = Date.now();
          console.log('screen-server: 下载完成 ' + Math.round(buf.length / 1024 / 1024) + 'MB，准备启动安装程序');
          // detached：页面请求结束时安装包继续跑，不用等它结束
          const p = spawn('cmd.exe', ['/c', 'start', '', dest], { detached: true, stdio: 'ignore', windowsHide: true });
          p.unref();
          reply(200, { ok: true, path: dest, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex'), message: '已下载完（' + Math.round(buf.length / 1024 / 1024) + ' MB），正在打开安装程序。如果弹出管理员授权请点「是」。' });
        } catch (e) {
          // 网络层错误（DNS/TCP 被挡、连接被重置）对客户来说就是"连不上 GitHub"，
          // 不要直接把 undici 的 "fetch failed" 抛给用户，要给出下一步怎么办。
          const rawMsg = String((e && e.message) || '');
          const netErr = /fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|socket hang up|other side closed/i.test(rawMsg);
          const reason = aborted
            ? (updateState.error || '下载已中止')
            : ((e && e.name === 'AbortError')
              ? '下载已中止'
              : (netErr
                ? '连不上下载服务器（网络到 GitHub 不通）。请开代理重试，或让卖家发国内网盘链接。'
                : ('下载失败：' + (rawMsg || '未知错误'))));
          if (!aborted) { updateState.phase = 'error'; updateState.error = reason; updateState.at = Date.now(); }
          try { unlinkSync(part); } catch { }
          reply(200, { ok: false, message: reason });
        } finally {
          clearInterval(watchdog);
        }
      })();
    });
    return;
  }

  // 注入被前台的高权限窗口挡住时用：让 injector 抢回前台，再不行就让 PowerShell 侧再抢一次
  if (url.pathname === '/unblock') {
    input.unblock();
    shellUnblock();                        // 页面点了按钮：PowerShell 侧也补一枪
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: true, ...input.status() }));
    return;
  }

  // 「桌面」按钮：不管前面对着多少窗口，一次性全部最小化、露出桌面。
  // 用 Shell 的 MinimizeAll（就是任务栏那个"显示桌面"），而不是 Win+D：
  // 全屏远程桌面 / 全屏游戏会把 Win 组合键截走，Win+D 会送进被控的那台机器里；
  // MinimizeAll 是直接操作本机窗口，键盘被谁抓走都不影响。实测 67ms。
  if (url.pathname === '/showdesktop' && req.method === 'POST') {
    const before = String(input.status().foreground || '');
    const answer = (payload) => {
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(payload));
      } catch (e) {}
    };
    if (sourceState.window) {
      // 抓的是单个窗口时，最小化等于把抓屏内容一起收走，画面会直接变黑
      answer({ ok: false, before, err: '当前抓的是单个窗口，最小化会让画面变黑；先切回「全部屏幕」' });
      return;
    }
    execFile('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command',
        '(New-Object -ComObject Shell.Application).MinimizeAll()'],
      { timeout: 12000, windowsHide: true },
      (err) => {
        if (!err) { answer({ ok: true, via: 'minimizeall', before }); return; }
        // Shell 调用失败（极少见）再退回 Win+D
        console.log('showdesktop: MinimizeAll failed: ' + (err.message || err) + ', fallback to Win+D');
        if (!input.stats().connected) { answer({ ok: false, before, err: String(err.message || err) }); return; }
        input.send({ t: 'key', vk: 0x5B, down: 1 });
        setTimeout(() => input.send({ t: 'key', vk: 0x44, down: 1 }), 35);
        setTimeout(() => input.send({ t: 'key', vk: 0x44, down: 0 }), 80);
        setTimeout(() => input.send({ t: 'key', vk: 0x5B, down: 0 }), 130);
        setTimeout(() => answer({ ok: true, via: 'win+d', before }), 500);
      });
    return;
  }

  // ---- 可选组件：高性能模式（Sunshine MSI）下载与安装 -------------------------
  if (url.pathname === '/sunshine-component') {
    const urls = Array.isArray(sunshineComp.urls) ? sunshineComp.urls.filter(Boolean) : [];
    const configured = urls.length > 0 && !!sunshineComp.sha256;
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        installed: fileExists(SUNSHINE_EXE),
        configured: configured,
        localMsi: fileExists(join(HERE, 'Sunshine-Windows-AMD64-installer.msi')),
        name: String(sunshineComp.name || '高性能模式组件（Moonlight）'),
        sizeBytes: Number(sunshineComp.sizeBytes) || 0,
        sha256: String(sunshineComp.sha256 || ''),
        notice: String(sunshineComp.notice || ''),
        job: sunshineJob
      }));
      return;
    }
    if (req.method === 'POST') {
      const sreply = (code, obj) => {
        try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { }
      };
      // 2026-11-08：产品已全部免费，安装高性能组件不再需要许可证
      if (fileExists(SUNSHINE_EXE)) return sreply(200, { ok: true, installed: true, message: '高性能组件已经装好了' });
      if (sunshineJob.phase === 'downloading' || sunshineJob.phase === 'installing') return sreply(200, { ok: true, job: sunshineJob });
      // 2026-11-08：安装包自带 MSI 就本地装（不需要网络）；否则退回下载流程。
      const localMsi = join(HERE, 'Sunshine-Windows-AMD64-installer.msi');
      if (fileExists(localMsi)) {
        installSunshineLocalMsi(localMsi).catch((e) => {
          sunshineJob = { phase: 'error', received: 0, total: 0, error: String((e && e.message) || e), startedAt: Date.now() };
        });
        return sreply(200, { ok: true, mode: 'local', job: sunshineJob });
      }
      if (!configured) return sreply(200, { ok: false, message: '这个安装包没带高性能组件（也没有下载地址）；请重新下载完整安装包。' });
      sunshineJob = { phase: 'downloading', received: 0, total: Number(sunshineComp.sizeBytes) || 0, error: '', startedAt: Date.now() };
      downloadAndInstallSunshine().catch((e) => {
        sunshineJob = { phase: 'error', received: sunshineJob.received || 0, total: sunshineJob.total || 0, error: String(e.message || e), startedAt: Date.now() };
      });
      return sreply(200, { ok: true, job: sunshineJob });
    }
    res.writeHead(405); res.end('method not allowed');
    return;
  }

  // ---- B 方案：Pion 侧车信令代理（同源，避免混合内容）----------------------
  // 侧车只监听 127.0.0.1；页面 /rtc264/{offer,answer,close} 一律经这里转发。
  // offer 走 POST（每条会话一个新 sid），answer/close 带 JSON body 原样透传。
  if (url.pathname === '/rtc264/offer' || url.pathname === '/rtc264/answer' || url.pathname === '/rtc264/close') {
    const targetPath = url.pathname === '/rtc264/offer' ? '/offer' : (url.pathname === '/rtc264/answer' ? '/answer' : '/close');
    // 2026-11-12 HEVC P1：页面用 ?codec=hevc 请求 HEVC 灰度；没带就按配置默认（默认 h264）。
    const codecQ = String(url.searchParams.get('codec') || '').toLowerCase();
    let wantCodec = (codecQ === 'hevc') ? 'hevc' : (codecQ === 'h264' ? 'h264' : H264_CODEC_CFG);
    if (wantCodec === 'hevc' && !HEVC_AVAIL) {
      wantCodec = 'h264';
      try { console.log('rtc264: 页面请求 HEVC，但本机不可用（' + HEVC_WHY + '）→ 按 H.264 建会话'); } catch { }
    }
    if (targetPath === '/offer') {
      try { wakeDisplay('观众建立会话'); } catch { }
      try { start264(); } catch { }     // 侧车没起来/挂掉时顺便拉一把
      // 编码器的启动/切换交给 offerSessionCodec（它要等 moov 出来才知道真实 codec，不能盲起）
      // 2026-11-12：记录"谁真的建立了观看会话"。主路归属只认这个信号
      // （页面发 offer 时带 ?client=<paClientId>），不再认"反复调用 stream-pick"。
      try {
        const _wc = String(url.searchParams.get('client') || '');
        if (_wc) { LAST_WATCH.client = _wc; LAST_WATCH.at = Date.now(); }
      } catch { }
      // 2026-11-07 诊断：页面会把自身版本（PA_PAGE_VER）带上来。查到 old / 空 就说明
      // 手机在用缓存里的旧页面——旧页面的信令/通道逻辑和新服务端不匹配，表现就是
      // 「流畅能用、清晰黑屏」。这里落一条日志，排障时先看它。
      // 2026-11-13：**每次 offer 都记一行**（含 UA）。为什么不只在版本不一致时记：
      // HEVC 协商失败到底是哪个端（安卓 App 的 WebView 的 UA 带 "wv"、手机 Chrome 不带、
      // 桌面 Chrome 是 Windows UA）必须一眼看出来，否则只能靠猜客户端。
      try {
        const pv = String(url.searchParams.get('pv') || '');
        const ua = String(req.headers['user-agent'] || '').slice(0, 90);
        const cl = String(url.searchParams.get('client') || '').slice(0, 24);
        console.log('[rtc264-offer] 请求 codec=' + wantCodec + ' client=' + (cl || '-') + ' pv=' + (pv || '(空)')
          + (pv === PAGE_VER ? '' : '（与本机 ' + PAGE_VER + ' 不一致）') + ' ua=' + (ua || '-'));
      } catch { }
    }
    const chunks = [];
    let bodyLen = 0;
    req.on('data', (c) => { chunks.push(c); bodyLen += c.length; if (bodyLen > 1 << 20) req.destroy(); });
    req.on('end', async () => {
      try {
        const body = Buffer.concat(chunks);
        // 2026-11-13：HEVC 协商失败的取证。侧车只会回一句
        // "unable to start track, codec is not supported by remote"，
        // 但**浏览器 answer 里到底有没有 H265** 才是判"客户端不接受 H265"还是"我们 offer 写得不对"的关键。
        // 这里把 answer 的关键行（m=/rtpmap/fmtp/mid/方向）压成一行记下来，再记侧车的回应。
        let ansDump = '';
        if (targetPath === '/answer') {
          try {
            const a = JSON.parse(String(body) || '{}');
            const sdp = String(a.sdp || '');
            const key = sdp.split(/\r?\n/).filter((l) => /^(m=|a=rtpmap|a=fmtp|a=mid|a=recvonly|a=sendrecv|a=inactive)/.test(l)).join(' | ');
            ansDump = 'ua=' + String(req.headers['user-agent'] || '-').slice(0, 90)
              + ' sid=' + String(a.sid || '-').slice(0, 16)
              + ' sdp=' + sdp.length + 'B 含H265=' + (/H265|HEVC/i.test(sdp) ? 1 : 0)
              + ' [' + key.slice(0, 420) + ']';
          } catch (e0) { ansDump = 'answer 解析失败: ' + String((e0 && e0.message) || e0); }
        }
        // C 方案（2026-11-11）：页面用 ?stream=2 表示"我要走第二路"。
        // 第二路没起来就退回主路（宁可共享也不能黑屏）。
        const wantStream = Number(url.searchParams.get('stream')) === 2;
        const useStream2 = wantStream && (S2.side || S2.spawning);
        if (useStream2) { try { s2StartSidecar(); if (!S2.proc && S2.profile) s2StartEncoder(); } catch { } }
        const sidecarPort = useStream2 ? S2_PORT : RTC264_PORT;
        if (targetPath === '/offer' && useStream2) console.log('rtc264: [第二路] 页面走第二路（档位 ' + (S2.profile ? s2Key(S2.profile) : '-') + '）');
        // 2026-11-12 HEVC P1：offer 的 body 由服务端生成（codec + hvcC sprop），页面不用懂这些。
        let sendBody = body;
        if (targetPath === '/offer') {
          if (useStream2) {
            // 第二路是独立的 H.264 编码器，P1 不接 HEVC
            sendBody = Buffer.from(JSON.stringify({ codec: 'h264' }));
          } else {
            const pick = await offerSessionCodec(wantCodec);
            if (pick.error) {
              console.log('rtc264: 拒绝建会话（' + pick.error + '，请求 codec=' + wantCodec + '）');
              try {
                // 2026-11-21：offerSessionCodec 可以指定状态码（native-hevc-only 用 409 表达
                // "这台机器主路只出 HEVC，你去走兜底"，而不是笼统的 503）。没指定就沿用 503。
                const st = Number(pick.status) || 503;
                const payload = { ok: false, error: pick.error, codec: wantCodec };
                if (pick.reason) payload.reason = pick.reason;
                res.writeHead(st, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                res.end(JSON.stringify(payload));
              } catch { }
              return;
            }
            if (pick.codec !== wantCodec) console.log('rtc264: 请求 codec=' + wantCodec + '，编码器现状是 ' + pick.codec + ' → 建 ' + pick.codec + ' 会话');
            sendBody = Buffer.from(JSON.stringify(pick.body));
          }
        }
        const r = http.request({
          host: '127.0.0.1', port: sidecarPort, path: targetPath,
          method: targetPath === '/offer' ? 'POST' : (req.method || 'POST'),
          headers: { 'content-type': 'application/json', 'content-length': sendBody.length }
        }, (resp) => {
          // 2026-11-13：/offer 也留痕 —— 只记 codec 和关键 SDP 行（m=/rtpmap/fmtp/mid）。
          // 为什么必须记：HEVC 的 fmtp（尤其 tier-flag / level-id / sprop）到底发了什么，
          // 是判断"安卓为什么拒 H265"的唯一证据；只记长度等于什么都不知道。
          if (targetPath === '/offer') {
            const ob = [];
            let obLen = 0;
            resp.on('data', (c) => { if (obLen < 16384) { ob.push(c); obLen += c.length; } });
            resp.on('end', () => {
              const txt = Buffer.concat(ob).toString('utf8');
              let key = '', oc = '';
              try {
                const j = JSON.parse(txt);
                oc = String(j.codec || '');
                key = String(j.sdp || '').split(/\r?\n/).filter((l) => /^(m=|a=rtpmap|a=fmtp|a=mid)/.test(l)).join(' | ');
              } catch { }
              console.log('[rtc264-offer] 回应 codec=' + (oc || '?') + ' [' + key.slice(0, 420) + ']');
              try {
                res.writeHead(resp.statusCode || 502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                res.end(txt || '{}');
              } catch { }
            });
            return;
          }
          // 2026-11-13：/answer 要把侧车的回应读出来记日志（成功/失败原因），再原样回给页面。
          // 其它路径仍然直接 pipe（offer 的 SDP 几百字节到几 KB，不需要留痕）。
          if (targetPath === '/answer') {
            const ab = [];
            let abLen = 0;
            resp.on('data', (c) => { if (abLen < 8192) { ab.push(c); abLen += c.length; } });
            resp.on('end', () => {
              const txt = Buffer.concat(ab).toString('utf8');
              let ok = false, er = '';
              try { const j = JSON.parse(txt); ok = !!j.ok; er = String(j.error || ''); } catch { }
              console.log('[rtc264-answer] ' + (ok ? '成功' : '失败(' + er + ')') + ' | ' + ansDump);
              try {
                res.writeHead(resp.statusCode || 502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
                res.end(txt || '{}');
              } catch { }
            });
            return;
          }
          res.writeHead(resp.statusCode || 502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          resp.pipe(res);
        });
        // 2026-11-11：失败必须留痕。原来这里静默回 502，导致"第二路 offer 根本没到侧车"
        // 这种问题在日志里完全看不见（只能靠 sidecar2.log 里没有 offer 行反推）。
        r.on('error', (e) => {
          console.log('rtc264: 信令代理失败 stream=' + (useStream2 ? 2 : 1) + ' port=' + sidecarPort + ' path=' + targetPath
            + ' err=' + String((e && (e.code || e.message)) || e));
          try { res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' }); res.end('{"error":"sidecar unavailable"}'); } catch { }
        });
        r.setTimeout(8000, () => { try { r.destroy(); } catch { } });
        if (sendBody.length) r.write(sendBody);
        r.end();
      } catch (e) {
        console.log('rtc264: offer 处理异常 ' + ((e && (e.stack || e.message)) || e));
        try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end('{"error":"internal"}'); } catch { }
      }
    });
    return;
  }
  // ---- 防窥屏（privacy mode）------------------------------------------------
  // 规则：哪台设备先开就以它为准；别的设备再开也不会抢（只回状态）。
  // 控制端断开（120 秒没心跳）或它自己关掉 → 自动撤掉锁屏，不会把电脑锁死。
  if (url.pathname === '/privacy/status') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(privacyJson()));
    return;
  }
  if (url.pathname === '/privacy/on' && req.method === 'POST') {
    readBody(req, 4096).then((b) => {
      let m = {}; try { m = JSON.parse(String(b) || '{}'); } catch { }
      const sid = String(m.sid || '').slice(0, 40);
      if (!sid) { res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' }); res.end('{"ok":false,"error":"missing sid"}'); return; }
      const r = privacyStart(sid, m.lock !== false);
      res.writeHead(r.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(Object.assign({}, r, privacyJson())));
    });
    return;
  }
  if (url.pathname === '/privacy/off' && req.method === 'POST') {
    readBody(req, 4096).then((b) => {
      let m = {}; try { m = JSON.parse(String(b) || '{}'); } catch { }
      const sid = String(m.sid || '').slice(0, 40);
      if (privacy.proc && sid && privacy.owner && sid !== privacy.owner) {
        // 不是第一个开的那台：不能关，回状态说明
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(Object.assign({ ok: true, owner: false, note: '另一台设备开启的，以先开的为准' }, privacyJson())));
        return;
      }
      privacyStop(sid ? '控制端关闭' : '控制端关闭');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(Object.assign({ ok: true, owner: true }, privacyJson())));
    });
    return;
  }
  if (url.pathname === '/privacy/beat' && req.method === 'POST') {
    readBody(req, 4096).then((b) => {
      let m = {}; try { m = JSON.parse(String(b) || '{}'); } catch { }
      const sid = String(m.sid || '').slice(0, 40);
      if (privacy.proc && sid === privacy.owner) privacy.lastBeat = Date.now();
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(privacyJson()));
    });
    return;
  }
  if (url.pathname === '/privacy/image') {
    if (req.method === 'GET') {
      const p = privacyPicPath();
      if (!p) { res.writeHead(404); res.end('no image'); return; }
      const ext = p.slice(p.lastIndexOf('.') + 1);
      const type = ext === 'png' ? 'image/png' : (ext === 'webp' ? 'image/webp' : 'image/jpeg');
      try {
        const buf = readFileSync(p);
        res.writeHead(200, { 'content-type': type, 'cache-control': 'no-store', 'content-length': buf.length });
        res.end(buf);
      } catch { try { res.writeHead(500); res.end('read fail'); } catch { } }
      return;
    }
    if (req.method === 'POST') {
      readBody(req, 6 * 1024 * 1024).then((buf) => {
        const ext = privacyDetectImage(buf);
        if (!ext || buf.length < 64) {
          res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
          res.end('{"ok":false,"error":"只支持 png/jpg/webp 图片"}');
          return;
        }
        try {
          for (const e of ['png', 'jpg', 'webp']) { try { unlinkSync(join(HERE, 'privacy-lock.' + e)); } catch { } }
          writeFileSync(join(HERE, 'privacy-lock.' + ext), buf);
        } catch (e) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
          return;
        }
        privacy.image = privacyPicPath();
        // 正在显示时换图：关掉旧窗口再拉起（同一个 owner）
        const owner = privacy.owner;
        if (privacy.proc && owner) {
          privacyStop('换锁屏图');
          const lockKeep = privacy.lockInput !== false;
          setTimeout(() => { try { privacyStart(owner, lockKeep); } catch { } }, 1500);
        }
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify(Object.assign({ ok: true, bytes: buf.length }, privacyJson())));
      });
      return;
    }
    if (req.method === 'DELETE') {
      for (const e of ['png', 'jpg', 'webp']) { try { unlinkSync(join(HERE, 'privacy-lock.' + e)); } catch { } }
      privacy.image = '';
      const owner = privacy.owner;
      if (privacy.proc && owner) { privacyStop('恢复纯黑'); const lockKeep = privacy.lockInput !== false; setTimeout(() => { try { privacyStart(owner, lockKeep); } catch { } }, 1500); }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(Object.assign({ ok: true }, privacyJson())));
      return;
    }
  }
  // ---- 离线模式（没有互联网/Tailscale）：局域网访问 + 电脑热点 + USB 网络共享 ---------
  // 网页走 https://<电脑局域网IP>:<port>/?k=KEY（自签证书；https 才有 WebRTC 低延迟）。
  function privateIps() {
    const out = [];
    const usb = (() => { try { return usbLanIps(); } catch { return []; } })();
    // 只列真实 Up 的网卡：Windows 在网卡断开后仍保留 IP 配置，os.networkInterfaces() 也常返回旧地址，
    // 面板会因此给出一个连不上的死地址（实测拔 Wi-Fi/关 USB 共享后仍显示旧 IP）。
    try {
      const list = lanIpsNow();
      for (const ip of list) out.push({ name: '局域网', ip: ip, usb: usb.indexOf(ip) >= 0 });
    } catch { }
    if (!out.length) {
      // 兜底：PowerShell 还没刷新完时退回 Node 的枚举（可能含旧地址，但至少不是空列表）
      try {
        const ifs = os.networkInterfaces();
        for (const name of Object.keys(ifs)) {
          if (/vmware|virtualbox|vEthernet|loopback|tailscale/i.test(name)) continue;
          for (const a of (ifs[name] || [])) {
            if (!a || a.family !== 'IPv4' || a.internal) continue;
            const ip = a.address;
            if (/^100\./.test(ip)) continue;
            if (/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(ip)) out.push({ name, ip, usb: usb.indexOf(ip) >= 0 });
          }
        }
      } catch { }
    }
    // USB 网络共享排最前（最快），手机端直接选第一个地址
    out.sort((x, y) => (y.usb ? 1 : 0) - (x.usb ? 1 : 0));
    return out;
  }
  function runHotspot(args) {
    return new Promise((resolve) => {
      const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const script = join(HERE, 'hotspot-ctl.ps1');
      if (!fileExists(script)) return resolve({ ok: false, error: '缺少 hotspot-ctl.ps1' });
      let out = '', done = false;
      const finish = (obj) => { if (!done) { done = true; resolve(obj); } };
      const child = spawn(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script].concat(args), { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
      child.stdout.on('data', (d) => { out += String(d); });
      child.on('exit', () => {
        try { finish(JSON.parse(out.trim().split(/\r?\n/).filter(Boolean).pop() || '{}')); } catch { finish({ ok: false, error: out.trim().slice(0, 200) || 'no output' }); }
      });
      child.on('error', (e) => finish({ ok: false, error: String(e.message || e) }));
      setTimeout(() => { try { child.kill(); } catch { } finish({ ok: false, error: 'timeout' }); }, 45000);
    });
  }
  // 二维码：离线模式的手机直连地址（用随包的 qrlib + python 生成；没有 python 就 404，页面自动隐藏）
  let pyCmdCache = null, pyCmdTried = false;
  function pythonCmd() {
    if (pyCmdTried) return pyCmdCache;
    pyCmdTried = true;
    const cands = [['python', []], ['py', ['-3']]];
    for (const c of cands) {
      try { execFileSync(c[0], c[1].concat(['--version']), { timeout: 4000, windowsHide: true, stdio: 'ignore' }); pyCmdCache = c; return pyCmdCache; } catch { }
    }
    return null;
  }
  if (url.pathname === '/qr') {
    const d = String(url.searchParams.get('d') || '');
    if (!d || d.length > 2048) { try { res.writeHead(400); res.end(); } catch { } return; }
    const h = createHash('md5').update(d).digest('hex');
    const outFile = join(HERE, 'qr-cache-' + h + '.png');
    if (!fileExists(outFile)) {
      const py = pythonCmd();
      const script = join(HERE, 'make-qr.py');
      if (!py || !fileExists(script)) { try { res.writeHead(404); res.end('no-python'); } catch { } return; }
      try { execFileSync(py[0], py[1].concat([script, d, outFile]), { timeout: 20000, windowsHide: true, stdio: 'ignore' }); }
      catch (e) { try { res.writeHead(500); res.end('qr-failed'); } catch { } return; }
    }
    try {
      const png = readFileSync(outFile);
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'public, max-age=600' });
      res.end(png);
    } catch { try { res.writeHead(500); res.end('qr-missing'); } catch { } }
    return;
  }
  if (url.pathname === '/offline-info') {
    const cfgNow = (() => { try { return JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();
    const hs = await runHotspot(['-Action', 'status']);
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        ok: true,
        offline: !!(cfgNow.screen && cfgNow.screen.offline),
        port: Number(cfgNow.ports && cfgNow.ports.screen) || 8660,
        ips: privateIps(),
        https: LAN_HTTPS,
        fallbackPort: (Number(cfgNow.ports && cfgNow.ports.screen) || 8660) + 1,
        httpsPort2: (Number(cfgNow.ports && cfgNow.ports.screen) || 8660) + 2,
        blockedPorts: (() => { try { return blockedPortsNow(); } catch { return []; } })(),
        hotspot: hs
      }));
    } catch { }
    return;
  }
  // 局域网自检：手机打不开时用（在电脑上看：端口有没有监听、防火墙有没有放行、证书在不在）
  if (url.pathname === '/lan-check') {
    const cfgNow = (() => { try { return JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } })();
    const port = Number(cfgNow.ports && cfgNow.ports.screen) || 8660;
    const out = { ok: true, offline: !!(cfgNow.screen && cfgNow.screen.offline), lan: LAN_ONLY, lanHttps: !!(LAN_ONLY && LAN_HTTPS), lanPort: port + 2, https: LAN_HTTPS, port: port, fallbackPort: port + 1, ips: privateIps(), listening: [], firewall: {}, cert: {}, checks: [] };
    try {
      const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const cmd = "$c=Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $_.LocalPort -in @(" + port + "," + (port + 1) + "," + (port + 2) + ") } | Select-Object -ExpandProperty LocalAddress; $c -join ','";
      const lo = String(execFileSync(psExe, ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 6000, windowsHide: true }) || '');
      out.listening = lo.split(',').map((s) => s.trim()).filter(Boolean);
    } catch { }
    try {
      const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const tag = 'PhoneAccess 轻屏';
      const cmd = "$b=Get-NetFirewallRule -DisplayName ('" + tag + " : 拒绝局域网 " + port + "') -ErrorAction SilentlyContinue | Select-Object -First 1; $a=Get-NetFirewallRule -DisplayName ('" + tag + " : 离线模式允许局域网 " + port + "') -ErrorAction SilentlyContinue | Select-Object -First 1; $w=Get-NetFirewallRule -DisplayName ('" + tag + " : 离线模式允许局域网 WebRTC') -ErrorAction SilentlyContinue | Select-Object -First 1; $l1=Get-NetFirewallRule -DisplayName 'PA-LAN-SCREEN-8662' -ErrorAction SilentlyContinue | Select-Object -First 1; $l2=Get-NetFirewallRule -DisplayName 'PA-LAN-RTC-UDP' -ErrorAction SilentlyContinue | Select-Object -First 1; ($(if($b){[string]$b.Enabled}else{'none'}))+','+($(if($a){[string]$a.Enabled}else{'none'}))+','+($(if($w){[string]$w.Enabled}else{'none'}))+','+($(if($l1){[string]$l1.Enabled}else{'none'}))+','+($(if($l2){[string]$l2.Enabled}else{'none'}))";
      const fw = String(execFileSync(psExe, ['-NoProfile', '-Command', cmd], { encoding: 'utf8', timeout: 6000, windowsHide: true }) || '').trim();
      const parts = fw.split(',');
      out.firewall = { blockLan: parts[0] || 'none', allowLan: parts[1] || 'none', allowWebrtc: parts[2] || 'none', lanScreen: parts[3] || 'none', lanRtc: parts[4] || 'none' };
    } catch { }
    try {
      const st = statSync(join(HERE, 'lan-cert.pfx'));
      out.cert = { exists: true, size: st.size, ageSec: Math.round((Date.now() - st.mtimeMs) / 1000) };
    } catch { out.cert = { exists: false }; }
    out.checks.push({ name: '局域网开关', ok: !!(out.offline || out.lan), text: out.offline ? '离线模式（旧路子：绑 8660/8661/8662）' : (out.lan ? '局域网直连（只开 8662 HTTPS，8660 仍只给 Tailscale）' : '未开启（手机只能用 Tailscale 进来）') });
    out.checks.push({ name: '局域网端口', ok: !out.lan || out.listening.some((x) => x === '0.0.0.0' || x === '::'), text: out.lan ? ((out.lanHttps ? 'https://' : 'http://') + '<电脑IP>:' + (port + 2) + '（' + (out.lanHttps ? 'https 已就绪' : '证书异常，退回了 http') + '）') : '（未开启，不适用）' });
    out.checks.push({ name: '监听端口', ok: out.listening.length > 0, text: out.listening.length ? ('正在监听：' + out.listening.join('、') + '（' + port + '/' + (port + 1) + '/' + (port + 2) + '）') : '没有任何地址在监听' });
    try {
      const psExe2 = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
      const cmd2 = "Get-NetAdapter -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'Up' } | Select-Object -ExpandProperty InterfaceDescription";
      const ad = String(execFileSync(psExe2, ['-NoProfile', '-Command', cmd2], { encoding: 'utf8', timeout: 6000, windowsHide: true }) || '').trim();
      const names = ad.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const usbAd = names.find((n) => /RNDIS|Remote NDIS|USB/i.test(n));
      out.adapters = names;
      out.checks.push({ name: 'USB 网络共享', ok: !!usbAd, text: usbAd ? ('已识别：' + usbAd) : '未识别到 USB 共享网卡（手机没开 USB 网络共享，或手机没信号时系统把它关了）' });
    } catch (e) {
      out.checks.push({ name: 'USB 网络共享', ok: false, text: '检测失败：' + ((e && e.message) || e) });
    }
    const lanFwOk = (out.firewall.allowLan === 'True') || (out.firewall.lanScreen === 'True');
    out.checks.push({ name: '防火墙', ok: lanFwOk, text: lanFwOk ? ('已按来源放行' + (out.firewall.lanScreen === 'True' ? '（PA-LAN-SCREEN-8662 / PA-LAN-RTC-UDP，仅私有网段）' : '（离线模式规则）')) : '未放行（手机连不上：开一次局域网，并在弹窗里点「是」）' });
    out.checks.push({ name: '证书', ok: !!out.cert.exists, text: out.cert.exists ? ('自签证书已生成（' + Math.round((out.cert.ageSec || 0) / 60) + ' 分钟前）') : '缺失（https 会退回 http）' });
    const ip0 = (out.ips[0] && out.ips[0].ip) || '电脑IP';
    out.hint = out.lan
      ? ('手机连同一个 Wi-Fi 后打开 https://' + ip0 + ':' + (port + 2) + '/?k=…（第一次提示"不安全"点「高级 → 继续前往」）。如果一直转圈：1) 公司/酒店 Wi-Fi 常禁止设备互访，改用电脑热点；2) 用 USB 网络共享；3) 防火墙需要 PA-LAN-SCREEN-8662 那条规则（仅私有网段放行）。')
      : ('手机连同一个 Wi-Fi 后打开地址；第一次提示"不安全"点「高级 → 继续前往」。如果一直转圈：1) 公司/酒店 Wi-Fi 可能禁止设备互访，改用电脑热点；2) 用 USB 网络共享（最快）；3) 试试备用地址 http://' + ip0 + ':' + (port + 1) + '/?k=…');
    try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(out)); } catch { }
    return;
  }
  // 2026-11-07：只重启服务、不碰任何配置（以前图省事用 /offline/on 重启，副作用是把离线模式打开了）
  if (url.pathname === '/restart-service' && req.method === 'POST') {
    try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end('{"ok":true,"restarting":true}'); } catch (e) { }
    setTimeout(() => { try { process.exit(0); } catch (e) { } }, 300);
    return;
  }

  // 2026-11-29：手动恢复 HEVC 的入口（AGENTS §0-5 第④问：判死后必须能手恢复）。
  // 为什么必须有它：软护触发时置 HEVC_AVAIL=false，而页面「重试 HEVC」那条路（h264Start 的
  // wsHevc 分支）**又用同一个 HEVC_AVAIL 判断** → 冷却期内没有任何手动路径，只能干等 30 分钟
  // （2026-11-29 现场：换 exe 反复杀编码器触发软护，手机被锁在 H.264，页面点重试也没反应）。
  // 这里只清「这一轮的冷却」，不写配置、不改用户选的 codec 偏好；之后按正常协商走。
  if (url.pathname === '/hevc-retry' && req.method === 'POST') {
    try {
      var __hzBefore = {
        available: HEVC_AVAIL === true,
        why: String(HEVC_WHY || ''),
        downUntil: Number(h264.hevcDownUntil || 0),
        retry: Number(h264.nativeRetry || 0)
      };
      HEVC_AVAIL = true;
      HEVC_WHY = '';
      h264.hevcDownUntil = 0;
      h264.nativeRetry = 0;
      h264.codecSwitchFailAt = 0;
      try { console.log('h264: [codec] 手动 /hevc-retry → 清 HEVC 冷却（原 ' + JSON.stringify(__hzBefore) + '）'); } catch (e) { }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, cleared: __hzBefore }));
      try { if (h264AnyViewer()) setTimeout(function () { try { h264Ensure('hevc', true); } catch (e) { } }, 300); } catch (e) { }
    } catch (e) {
      try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) })); } catch (e2) { }
    }
    return;
  }

  // 2026-11-08 删除 7 天试用：音画同步一次性校准的残留端点已删（手机端诊断上报 + 触发校准脚本两个路由）。
  // 现在音画同步由客户端自动对齐（audioSync），不再需要电脑端白闪+提示音的人工校准。
  if (url.pathname === '/offline/on' || url.pathname === '/offline/off') {
    const on = url.pathname === '/offline/on';
    // 防抖：3 秒内重复切换直接忽略（避免来回点把 UAC 和重启刷爆）
    globalThis.__paOfflineLast = globalThis.__paOfflineLast || 0;
    if (Date.now() - globalThis.__paOfflineLast < 3000) {
      try { res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '操作太快，等几秒再试' })); } catch { }
      return;
    }
    globalThis.__paOfflineLast = Date.now();
    try {
      const p = join(HERE, 'product.config.json');
      const c = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      if (!c.screen) c.screen = {};
      c.screen.offline = on;
      writeFileSync(p, JSON.stringify(c, null, 2), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, offline: on, restarting: true }));
    } catch (e) {
      try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); } catch { }
      return;
    }
    // 防火墙：默认安装时"拒绝局域网私有网段"会挡住手机。
    // 2026-11-21：改成**写待办标记**，由重启后的服务在启动时提权执行（见 fwRunPending 的注释）。
    fwWritePending(on ? 'on' : 'off');
    // 监听地址要跟着变：让守护进程重启服务（约 10 秒）
    setTimeout(() => { try { process.exit(0); } catch { } }, 800);
    return;
  }
  // 2026-11-08：只重跑离线模式的防火墙放行，**不改配置、不重启服务**。
  // 之前页面上的「修复」按钮走 /offline/on，会顺带把离线模式打开（改绑所有网卡 + 明文 HTTP），
  // 用户只是想修一条防火墙规则，结果整个姿态变了。
  if (url.pathname === '/offline/repair' && req.method === 'POST') {
    globalThis.__paRepairLast = globalThis.__paRepairLast || 0;
    if (Date.now() - globalThis.__paRepairLast < 3000) {
      try { res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '操作太快，等 3 秒再试' })); } catch { }
      return;
    }
    globalThis.__paRepairLast = Date.now();
    try {
      // 2026-11-21：修复按钮不重启服务，所以这里直接提权执行；但**用数组传参**避免引号问题。
      const fwR = join(HERE, 'offline-firewall.ps1');
      if (fileExists(fwR)) {
        const psR = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
        const innerR = "Start-Process -FilePath '" + psR + "' -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','" + fwR + "','-Action','on') -Verb RunAs -WindowStyle Hidden";
        spawn(psR, ['-NoProfile', '-Command', innerR], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
      }
      try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ok: true, repairing: true, note: '请在电脑上点「是」：只修复防火墙放行，不改任何开关' })); } catch { }
    } catch (e) {
      try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) })); } catch { }
    }
    return;
  }  // ---- 同一 Wi-Fi 串流开关（2026-11-08）---------------------------------------
  // 只放行 Sunshine 自己的端口（程序限定 Sunshine.exe、来源仅私有网段、不含 47990）。
  // 和 screen.lan / screen.offline 完全独立：不动 8660/8661/8662 的监听与规则。
  if (url.pathname === '/stream/lan/on' || url.pathname === '/stream/lan/off' || url.pathname === '/stream/status') {
    const isStatus = url.pathname === '/stream/status';
    const on = url.pathname === '/stream/lan/on';
    const cfgPathS = join(HERE, 'product.config.json');
    const readCfgS = () => { try { return JSON.parse(readFileSync(cfgPathS, 'utf8').replace(/^\uFEFF/, '')); } catch { return {}; } };
    if (isStatus) {
      let rules = 0;
      try {
        const psS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
        const outS = String(execFileSync(psS, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command',
          "(Get-NetFirewallRule -DisplayName 'PA-STREAM-LAN-*' -ErrorAction SilentlyContinue | Measure-Object).Count"], { encoding: 'utf8', timeout: 6000, windowsHide: true }) || '').trim();
        rules = Number(outS) || 0;
      } catch { }
      const cS = readCfgS();
      try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ok: true, enabled: !!(cS.screen && cS.screen.lanStream), rules })); } catch { }
      return;
    }
    // 防抖：3 秒内重复切换忽略（UAC 很吵）
    globalThis.__paStreamLast = globalThis.__paStreamLast || 0;
    if (Date.now() - globalThis.__paStreamLast < 3000) {
      try { res.writeHead(429, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '操作太快，等 3 秒再试' })); } catch { }
      return;
    }
    globalThis.__paStreamLast = Date.now();
    try {
      const cS = readCfgS();
      if (!cS.screen) cS.screen = {};
      cS.screen.lanStream = on;
      writeFileSync(cfgPathS, JSON.stringify(cS, null, 2), 'utf8');
    } catch (e) {
      try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: '写配置失败' })); } catch { }
      return;
    }
    // 提权跑 firewall 脚本（UAC）；不需要重启服务（Sunshine 本来就监听 0.0.0.0）
    try {
      const fwS = join(HERE, 'stream-firewall.ps1');
      if (fileExists(fwS)) {
        const psExeS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
        const argS = "-NoProfile -ExecutionPolicy Bypass -File \"" + fwS + "\" -Action " + (on ? 'on' : 'off');
        spawn(psExeS, ['-NoProfile', '-Command', "Start-Process -FilePath '" + psExeS + "' -ArgumentList '" + argS.replace(/'/g, "''") + "' -Verb RunAs -WindowStyle Hidden"],
          { windowsHide: true, stdio: 'ignore' }).unref();
      }
    } catch { }
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, enabled: on, note: on ? '正在放行：请在电脑上点「是」（管理员授权）' : '正在关闭并恢复：请在电脑上点「是」' }));
    } catch { }
    return;
  }  if (url.pathname === '/hotspot/on' || url.pathname === '/hotspot/off') {
    const on = url.pathname === '/hotspot/on';
    const body = await new Promise((resolve) => {
      let b = '';
      req.on('data', (d) => { b += d; if (b.length > 2048) req.destroy(); });
      req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
      setTimeout(() => resolve({}), 1500);
    });
    const ssid = String(body.ssid || 'PhoneAccess-Offline').slice(0, 32);
    const pass = String(body.pass || 'phoneaccess').slice(0, 63);
    const job = await runHotspot(on ? ['-Action', 'start', '-Ssid', ssid, '-Pass', pass] : ['-Action', 'stop']);
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(Object.assign({ ok: !!job.ok, job: job, ips: privateIps() }, job)));
    } catch { }
    // 热点刚起来时 192.168.137.1 还不在监听列表里：让守护重启一次服务，把新网卡地址绑上。
    if (on && job && job.ok && OFFLINE_MODE) {
      setTimeout(() => { try { process.exit(0); } catch { } }, 1500);
    }
    return;
  }
  // ---- 诊断导出：把状态和最近日志打包成一份 txt（密钥已打码），给卖家排查 ----
// 2026-11-27【F52】：手机 WebView 不支持 Blob + <a download>，"导出诊断报告"点了没反应。
// 这里改成由**电脑端**把诊断包写到桌面（文件夹 + zip），页面只显示路径。
// 2026-11-27【F52b】：真实桌面路径（shell 解析，可能是重定向目录）。启动后异步解析一次并缓存。
let DESKTOP_DIR = process.env.USERPROFILE ? join(process.env.USERPROFILE, 'Desktop') : HERE;
try {
  setTimeout(function () {
    try {
      // 2026-11-27【F52b】：子进程 PowerShell 默认输出 GBK，Node 按 UTF-8 解码会变乱码 → 强制 UTF-8 输出。
      execFile("powershell.exe", ["-NoProfile", "-Command", "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetFolderPath('Desktop')"], { timeout: 8000, windowsHide: true }, function (err, stdout) {
        try {
          const p2 = String(stdout || '').trim();
          // 2026-11-27【F52b】：目录判断必须用 existsSync（fileExists 只认真文件，重定向的桌面是目录 → 永远更新不到）
          if (!err && p2 && existsSync(p2)) {
            if (p2 !== DESKTOP_DIR) { try { console.log('[diag] 桌面路径已解析为 ' + p2); } catch (e2) { } }
            DESKTOP_DIR = p2;
          }
        } catch (e3) { }
      });
    } catch (e) { }
  }, 1500).unref?.();
} catch (e) { }
function diagSaveBundle(done) {
  // 2026-11-27【F53】：诊断包要能替代"我远程问一句" —— 完整 status/health + 去重日志。
  // 顺序：先写本地文件 → 再异步取 /h264-status、/health → 都到齐后才写说明并打包（避免竞态）。
  try {
    const scrub = (s) => String(s || '').split(KEY).join('***');
    const dedupe = (s) => {
      const out = [];
      for (const ln of String(s || '').split(/\r?\n/)) {
        if (out.length && out[out.length - 1] === ln) continue;   // 去掉连续重复行
        out.push(ln);
      }
      return out.join('\n');
    };
    const tailOf = (p, n) => {
      try { const a = readFileSync(p, 'utf8').split(/\r?\n/); return dedupe(scrub(a.slice(-n).join('\n'))); }
      catch (e) { return '(无法读取)'; }
    };
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 15);
    // 2026-11-27[F54] 修我自己造成的事故：这里原来同步 execFileSync(powershell) 解析桌面路径，
    // 冷启动把事件循环堵了 2520ms（[lag] 阶段=encoder:stop，音频/推流跟着停）
    // -> 正是铁律禁止的"实时服务里同步跑子进程"。改用启动时异步解析好的 DESKTOP_DIR。
    // 2026-11-27[F54b]: 用项目本来就有的 desktopDir()（/browse 也在用，带缓存）—— 我自造的 DESKTOP_DIR 缓存实测没生效。
    const desk = desktopDir();
    let dir = join(desk, '轻屏诊断-' + stamp);
    try { mkdirSync(dir, { recursive: true }); } catch (e) { dir = join(HERE, '轻屏诊断-' + stamp); try { mkdirSync(dir, { recursive: true }); } catch (e2) { } }
    const files = [];
    const put = (n, s) => { try { writeFileSync(join(dir, n), scrub(s), 'utf8'); files.push(n); } catch (e) { } };

    put('log-screen-server.log', tailOf(join(HERE, 'screen-server.log'), 3000));
    put('log-supervisor.log', tailOf(join(HERE, 'supervisor.log'), 2000));
    put('log-autostart.log', tailOf(join(HERE, 'autostart.log'), 1000));
    try { put('product.config.json', readFileSync(join(HERE, 'product.config.json'), 'utf8')); } catch (e) { }

    let pending = 2;
    let doneOnce = false;
    const finish = function () {
      if (doneOnce) return;
      doneOnce = true;
      put('说明.txt', '轻屏诊断 ' + new Date().toLocaleString() + '\n文件：' + files.join('、') + '\n访问密钥已打码，可直接发。\n');
      const zipPath = dir + '.zip';
      const psCmd = 'Compress-Archive -Path "' + join(dir, '*') + '" -DestinationPath "' + zipPath + '" -Force';
      try {
        execFile('powershell.exe', ['-NoProfile', '-Command', psCmd], { timeout: 30000, windowsHide: true }, function (err) {
          const out = { ok: true, dir: dir, zip: '', files: files.length };
          // 2026-11-27[F54]: 打包成功后删掉中间文件夹（桌面同时出现文件夹+zip 就是这个原因）
          try { if (!err && fileExists(zipPath)) { rmSync(dir, { recursive: true, force: true }); } } catch (e2) { }
          try { if (!err && fileExists(zipPath)) out.zip = zipPath; } catch (e) { }
          try { done(out); } catch (e) { }
        });
      } catch (e) {
        try { done({ ok: true, dir: dir, zip: '', files: files.length }); } catch (e2) { }
      }
    };
    const one = function () { try { if (--pending <= 0) finish(); } catch (e) { } };
    const httpGet = function (p, cb) {
      let served = false;
      try {
        http.get({ host: '127.0.0.1', port: port, path: p, timeout: 5000 }, function (r2) {
          let buf2 = '';
          r2.setEncoding('utf8');
          r2.on('data', function (c2) { buf2 += c2; if (buf2.length > 4 * 1024 * 1024) r2.destroy(); });
          r2.on('end', function () { if (served) return; served = true; try { cb(buf2); } catch (e) { } });
        }).on('error', function () { if (served) return; served = true; try { cb(''); } catch (e) { } });
      } catch (e) { if (!served) { served = true; try { cb(''); } catch (e2) { } } }
    };
    httpGet('/h264-status?k=' + encodeURIComponent(KEY), function (txt) { put('h264-status.json', txt || '(取不到 /h264-status)'); one(); });
    httpGet('/health?k=' + encodeURIComponent(KEY), function (txt) { put('health.txt', txt || '(取不到 /health)'); one(); });
    setTimeout(function () { try { finish(); } catch (e) { } }, 8000).unref?.();
  } catch (e) {
    try { done({ ok: false, error: String((e && e.message) || e) }); } catch (e2) { }
  }
}
  if (url.pathname === '/diagnose') {
    // 2026-11-27【F52】：?save=1 → 电脑端落盘（桌面文件夹 + zip），页面显示路径
    if (url.searchParams.get('save') === '1') {
      diagSaveBundle(function (o) {
        try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); } catch (e) { }
      });
      return;
    }
    const scrub = (s) => String(s || '').split(KEY).join('***');
    const tail = (p, n) => {
      try { const lines = readFileSync(p, 'utf8').split(/\r?\n/); return scrub(lines.slice(-n).join('\n')); } catch (e) { return '(无法读取: ' + (e && e.message) + ')'; }
    };
    let beat = '';
    try { beat = readFileSync(join(HERE, 'supervisor.heartbeat'), 'utf8').trim(); } catch (e) { beat = '(无)'; }
    const out = [
      '== 轻屏 · 诊断报告 ==',
      '时间: ' + new Date().toISOString(),
      '',
      '== 编码/画面 ==',
      JSON.stringify({
        enabled: H264_ENABLED, capable: H264_CAPABLE, reason: H264_REASON, encoder: H264_ENCODER, width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS,
        viewers: h264.clients.size,
      // 2026-11-17（阶段 2）：原生编码器是否生效 —— 页面据此强制走 WS 通道
      nativeEncoder: h264NativeWanted(),
      inRecent: INPUT_RECENT.slice(-24), lastError: h264.lastError, native: H264_NATIVE, rect: H264_RECT,
      fpsClamp: H264_FPS_CLAMP,
    input: { http: INPUT_STATS.http, ws: INPUT_STATS.ws }
      }),
      '',
      '== WebRTC264 ==',
      JSON.stringify({ enabled: !!(CFG264.enabled && fileExists(RTC264_EXE)), port: RTC264_PORT, feedPort: RTC264_FEED_PORT, turnPort: RTC264_TURN_PORT }),
      'status=' + JSON.stringify(rtc264Status),
      '',
      '== 防窥屏 ==',
      JSON.stringify(privacyJson()),
      '',
      '== 守护 ==',
      'heartbeat=' + beat,
      '',
      '== screen-server.log 末尾 40 行 ==',
      tail(join(HERE, 'screen-server.log'), 40),
      '',
      '== rtc-h264/sidecar.log 末尾 30 行 ==',
      tail(join(HERE, 'rtc-h264', 'sidecar.log'), 30),
      ''
    ].join('\n');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'content-disposition': 'attachment; filename="phoneaccess-diagnose.txt"' });
    res.end(out);
    return;
  }
  if (url.pathname === '/h264-init') {
    const info = h264.initInfo;
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: !!info,
      codec: info ? info.codec : '',
      description: info && info.avcC ? info.avcC.toString('base64') : '',
      width: info ? info.width : H264_W,
      height: info ? info.height : H264_H,
      timescale: info ? info.timescale : 1000
    }));
    return;
  }
  // 画质优先开关写回 product.config.json（重启后仍生效）
  function saveH264QualityFirst(on) {
    try {
      const p = join(HERE, 'product.config.json');
      const c = JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
      if (!c.screen) c.screen = {};
      if (!c.screen.h264) c.screen.h264 = {};
      c.screen.h264.qualityFirst = !!on;
      writeFileSync(p, JSON.stringify(c, null, 2), 'utf8');
    } catch (e) { console.log('h264: 保存画质优先设置失败 ' + e.message); }
  }
  // 单窗口采集（实验）：{ hwnd: 1234 } 开启，{ hwnd: 0 } 回全屏
  if (url.pathname === '/h264-window' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2048) req.destroy(); });
    req.on('end', () => {
      let m = {};
      try { m = JSON.parse(b || '{}'); } catch { }
      // 2026-11-27【F43】：记下请求前的运行参数 —— 用来判断"这次只改了帧率/码率"还是"改了宽度"。
      const _preW = H264_W, _preF = H264_FPS, _preK = H264_KBPS;

      // 2026-11-27【F42】：按维度的自动标记必须在这里（body 一解析完）就读 ——
      // 原来写在 [auto-up] 块里，而那个块只有"当前已经是全自动"才进，
      // 于是「帧率自动 / 码率自动」这类 auto:false 的请求永远读不到自己的标记，
      // 实测被标成"全手动"，"全手动"又被标成"全自动"（自锁）。
      try {
        if (m && (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean")) {
          if (typeof m.autoFps === "boolean") H264_AUTO_FPS = !!m.autoFps;
          if (typeof m.autoKbps === "boolean") H264_AUTO_KBPS = !!m.autoKbps;
          H264_MODE_AUTO = (!!H264_AUTO_FPS && !!H264_AUTO_KBPS);
          h264.autoFlagsAt = Date.now();
          const _dimTag = String(!!H264_AUTO_FPS) + String(!!H264_AUTO_KBPS);
          if (h264.__dimLog !== _dimTag) {
            h264.__dimLog = _dimTag;
            const _name = H264_MODE_AUTO ? "全自动" : (H264_AUTO_FPS ? "帧率自动" : (H264_AUTO_KBPS ? "码率自动" : "全手动"));
            try { console.log("h264: [mode] 维度标记 autoFps=" + (H264_AUTO_FPS ? 1 : 0) + " autoKbps=" + (H264_AUTO_KBPS ? 1 : 0) + " → " + _name); } catch { }
          }
        }
      } catch { }
      const hw = Number(m.hwnd) || 0;
      const prevWin = H264_WIN;
      H264_WIN = hw > 0 ? Math.round(hw) : 0;
      // 2026-11-12：**参数没变就什么都不做**。
      // 页面每次加载都会 syncWin264() 发一次 {hwnd:0}（本来就是全屏），而这里原来无条件
      // h264Stop() + 600ms 后 h264Start() —— 等于每次重载白重启一次编码器。
      // 压测实测：每次重启都伴随 1.7~2.8 秒事件循环卡顿 + 音频丢 1.5 秒以上。
      if (H264_WIN === prevWin) {
        try {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ ok: true, win: H264_WIN, unchanged: true }));
        } catch { }
        return;
      }
      console.log('h264: window mode -> ' + (H264_WIN ? ('hwnd ' + H264_WIN) : 'full screen'));
      if (h264.proc || h264.cap) h264Stop();
      h264.startQueued = true;
      setTimeout(() => { if (h264AnyViewer() && !h264.proc && !h264.killPending) h264Start(); }, 600);
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, win: H264_WIN }));
    });
    return;
  }
  // 2026-11-11（C 方案）：手机连上来时问一句"我该走哪一路"。
  // 第一台设备 → 主路（并把主路调成它要的档位）；第二台不同档位 → 给它单开第二路；
  // 第三台以后 / 弱机器 / 第二路起不来 → 共享主路。永远不会因为分配失败而黑屏。
  if (url.pathname === '/h264-stream-pick' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 4096) req.destroy(); });
    req.on('end', async () => {
      const jr = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
      let m = {};
      try { m = JSON.parse(b || '{}'); } catch { }
      // 2026-11-27【F43】：记下请求前的运行参数 —— 用来判断"这次只改了帧率/码率"还是"改了宽度"。
      const _preW = H264_W, _preF = H264_FPS, _preK = H264_KBPS;

      // 2026-11-27【F42】：按维度的自动标记必须在这里（body 一解析完）就读 ——
      // 原来写在 [auto-up] 块里，而那个块只有"当前已经是全自动"才进，
      // 于是「帧率自动 / 码率自动」这类 auto:false 的请求永远读不到自己的标记，
      // 实测被标成"全手动"，"全手动"又被标成"全自动"（自锁）。
      try {
        if (m && (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean")) {
          if (typeof m.autoFps === "boolean") H264_AUTO_FPS = !!m.autoFps;
          if (typeof m.autoKbps === "boolean") H264_AUTO_KBPS = !!m.autoKbps;
          H264_MODE_AUTO = (!!H264_AUTO_FPS && !!H264_AUTO_KBPS);
          h264.autoFlagsAt = Date.now();
          const _dimTag = String(!!H264_AUTO_FPS) + String(!!H264_AUTO_KBPS);
          if (h264.__dimLog !== _dimTag) {
            h264.__dimLog = _dimTag;
            const _name = H264_MODE_AUTO ? "全自动" : (H264_AUTO_FPS ? "帧率自动" : (H264_AUTO_KBPS ? "码率自动" : "全手动"));
            try { console.log("h264: [mode] 维度标记 autoFps=" + (H264_AUTO_FPS ? 1 : 0) + " autoKbps=" + (H264_AUTO_KBPS ? 1 : 0) + " → " + _name); } catch { }
          }
        }
      } catch { }
      // 2026-11-16（P0-1/P0-3）：分流请求里也带 devCap（页面 stream-pick 发的），
      // 先把它记下来 —— 第二路档位要靠"设备能力上限"来算（s2PlanFor → devProfCeiling）。
      try { devProfNoteCap(String(m.client || ''), m.devCap); } catch { }
      // 2026-11-21（用户定）：**硬 H.264**（页面根本没有 WebCodecs —— http 入口 / ?nohevc=1）
      // + 没有别的观众 + 主路 HEVC → 把主路**临时**切成 ffmpeg H.264，别让它掉 5fps 的 MJPEG 兜底。
      // 为什么放在最前面：这个决定和第二路能不能开无关。原生双路冷却/关闭时后面会直接
      // `native-single-dual-off` 返回主路 → 客户端拿到解不了的 HEVC → 兜底（实测踩到）。
      // 为什么不去第二路：原生双路的第二路只喂 WS（h264SendInit 按 ws.__stream）；
      // RTC 的第二路是另一只侧车、只吃 ffmpeg 双路输出 —— RTC 客户端进第二路 = 黑屏。
      // 为什么不会重演 11-18 的"主路来回重启"：只认硬证据（无 WebCodecs）+ 60 秒冷却；
      // h264Ensure 内部会置 __h264Temporary=1，编码器一停就恢复配置默认（HEVC）。
      try {
        const __hard = (m.hardH264 === 1 || m.hardH264 === true) && String(m.codec || '').toLowerCase() === 'h264';
        let __others0 = 0;
        try {
          __others0 = (h264.clients ? h264.clients.size : 0) + (rtc264Status.sessions || 0)
            + ((typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0);
        } catch { __others0 = 0; }
        if (__hard && H264_CODEC === 'hevc' && __others0 === 0) {
          const __cool0 = Number(h264.tempH264At) || 0;
          if (Date.now() - __cool0 < 60 * 1000) {
            console.log('rtc264: [硬 H.264] 60 秒冷却中 → 保持 ' + H264_CODEC + '（这台会回落兜底）client=' + String(m.client || '-'));
          } else {
            h264.tempH264At = Date.now();
            h264Ensure('h264', true);
            if (H264_WANT_CODEC === 'h264') {
              console.log('rtc264: [硬 H.264] 没有 WebCodecs 的单设备 → 主路临时切 H.264，编码器重启后生效 client=' + String(m.client || '-'));
              // 2026-11-21：等新 init 出来再回包。页面拿到回包**紧接着就发 offer**，
              // 若此时编码器还停在 HEVC，offer 等不到 init → 页面先掉 5fps 兜底（实测首访会先黑 20 秒）。
              const __t0 = Date.now();
              while (Date.now() - __t0 < 4000) {
                if (h264.initInfo && /^avc1/i.test(String(h264.initInfo.codec || ''))) break;
                await new Promise((r) => setTimeout(r, 100));
              }
            } else {
              console.log('rtc264: [硬 H.264] 想切主路但被别的会话挡住（H264_WANT_CODEC=' + H264_WANT_CODEC + '）');
            }
          }
        } else if (__hard && H264_CODEC === 'hevc') {
          console.log('rtc264: [硬 H.264] 还有 ' + __others0 + ' 路观众在看 → 不动主路（这台会回落兜底）');
        }
      } catch { }
      // 2026-11-19（黑屏根因 · 用户现场）：原生编码器开着、但第二路因为 `rc=8` 冷却/关闭时，
      // **绝不能**把客户端送去第二路 —— 那一路根本没人编码，用户看到的就是纯黑屏。
      // 现场就是这样：主路被推到 2560 → 页面（档位 1920）低于容差线 → 进第二路；
      // 而第二路正在冷却（dualFailUntil）→ 页面黑屏，而且它会以为"我该走第二路"。
      if (h264NativeWanted() && !h264NativeDualOn()) {
        let capW0 = 0;
        try { const c0 = devProfCeiling(String(m.client || '')); capW0 = c0 && Number(c0.w) > 0 ? Number(c0.w) : 0; } catch { }
        try {
          console.log('rtc264: [主路兜底] 第二路当前不可用（冷却/关闭）→ 一律主路 client=' + String(m.client || '-')
            + (capW0 > 0 ? '（该设备上限 ' + capW0 + '，主路 ' + H264_W + '）' : ''));
        } catch { }
        return jr(200, {
          ok: true, stream: 1, dual: false, why: 'native-single-dual-off',
          s2codec: h264DualS2Codec(), capW: capW0,
          tolW: Math.round((H264_W || 1920) * 0.92),
          main: { w: H264_W, h: H264_H, fps: H264_FPS }
        });
      }
      // 2026-11-17（两路·原生）：服务端已在一个进程里编两路，直接按"这台设备吃得下主路吗"分路。
      if (h264NativeDualOn()) {
        // 2026-11-17（第二路换档）：这台设备**自己的**档位用来分路（吃得下主路就走主路），
        // 而第二路编码器的档位由"当前真正在看第二路的人里最弱的那个"决定（h264DualReplan）。
        const ceil = devProfCeiling(String(m.client || '')) || null;
        const selfTier = ceil ? dualTierFromCap(ceil, H264_W) : null;
        // 2026-11-19（用户现场："我又开设备又是 2 路"）：App 的 client id 是 native-<机型>，
        // 它的档案 cap=2048 是**早期启发式留下的**（从来没自报过 devCap），而主路 2560 →
        // 2048 < 容差 2355 → 被判成"低档"直接扔进第二路。设备根本没问题，是**陈旧档案在替它做决定**。
        // 规则：只有"**自己报过能力**"（lastCap 存在）的档案才能当降档依据；否则一律视为未知 → 主路。
        // 真解不动时客户端会带 needLow 回来（硬证据），届时再分第二路。
        const _prof0 = (function () { try { return DEVPROF[String(m.client || '').slice(0, 40)]; } catch { return null; } })();
        const _hasSelfCap = !!(_prof0 && _prof0.lastCap && Number(_prof0.lastCap.w) > 0);
        const ceilUse = _hasSelfCap ? ceil : null;
        const capW = ceilUse && Number(ceilUse.w) > 0 ? Number(ceilUse.w) : 0;
        const capF = ceilUse && Number(ceilUse.fps) > 0 ? Number(ceilUse.fps) : 0;
        if (ceil && !_hasSelfCap) {
          try { console.log('rtc264: [分路] ' + String(m.client || '-').slice(0, 24) + ' 档案 cap=' + (ceil.w || '?') + ' 但从未自报能力 → 视为未知，保持主路'); } catch { }
        }
        // 2026-11-19（二路护栏 ①：容差）——**只差一点点就别赶进第二路**。
        // 背景：needLow 原来拿"设备上限 < 主路宽度"直接判低。可这个上限是**探测/记忆值**，
        // 常常偏保守（实测这台平板 devcap 报 1920，但真机主路 2368 解 88fps 正常）。
        // 一旦被赶进第二路，它永远拿不到主路宽度，也就**永远没有机会自证能解**（记忆只升不降，
        // 但"升"要靠主路出帧证据）—— 又是一个"能力死锁"。
        // 规则：上限 ≥ 主路宽度的 92% 就留在主路（真解不动时客户端自己的回落链会兜）。
        const tolW = Math.round((H264_W || 1920) * 0.92);
        const tolF = Math.max(30, Math.round(Math.min(60, H264_FPS || 60) * 0.85));
        // 2026-11-19（自愈）：**客户端自己说"我解不动"最可靠**。
        // 档位/探测都是间接证据（这台平板 devcap 报 1920 却能解 2368；未知设备更是什么证据都没有），
        // 而"连续 5 秒一帧都没上屏"是硬证据 —— 原生播放器会带 needLow:true 重新请求。
        const cliSaysLow = (m.needLow === true);
        const needLow = cliSaysLow || (capW > 0 && capW < tolW) || (capF > 0 && capF < tolF);
        if (cliSaysLow) {
          // 同时把它的档位记忆压下来（下次不用再撞一次），但**只写这台设备**、绝不碰配置
          try { devProfNoteCap(String(m.client || ''), { w: Math.min(1920, tolW), fps: 60, max: { w: Math.min(1920, tolW), f: 60, hz: 60 } }); } catch { }
          try { console.log('rtc264: [自愈] 客户端报「解不动主路」→ 分到第二路 client=' + String(m.client || '-') + ' 主路 ' + H264_W); } catch { }
        }
        // 2026-11-19（二路护栏 ②：第二路必须真的能喂它）
        // 第二路档位由"里面最弱的观众"决定（h264DualReplan），换宽要重建编码器、主路有人时要推迟。
        // 所以路由前先看一眼：当前/计划生效的第二路档位宽度**是否 ≤ 这台设备的上限**。
        // 能 → 放进去（它现在就能解）；不能 → 也放进去（总比主路更小），但要立刻把它计入换档需求并留日志。
        const s2now = (function () { try { return h264EffectiveDualProfile(); } catch { return null; } })();
        const s2w = Number(s2now && s2now.w) || 1280;
        const s2CanServe = !(capW > 0) || s2w <= capW;
        // 2026-11-17（第二路改 H.264）：**吃不动 HEVC 的设备**直接分到第二路（H.264）——
        // 这样它也有高清，不用再掉进 5fps 的 MJPEG 兜底；主路继续 HEVC，不影响其他观众。
        const wantH264 = String(m.codec || '').toLowerCase() === 'h264';
        const s2IsH264 = (h264DualS2Codec() === 'h264');
        const needLowFinal = needLow || (wantH264 && s2IsH264);
        // 2026-11-18（用户反馈：单设备也被塞进第二路 1280x800）：
        // needLow 是拿「这台设备的探测上限」和「主路当前档位」比 —— 上限低于主路就判它进第二路。
        // 但全场只有这一台设备时，正确做法是**把主路降到它吃得下的档位**，
        // 而不是把它赶到 1280x800 的第二路（第二路的意义是「不和别人冲突」，单设备没有冲突）。
        let __others = 0;
        try {
          for (const __ws of h264.clients) {
            try { if (__ws && __ws.__cid && __ws.__cid !== String(m.client || '')) __others++; } catch { }
          }
        } catch { }
        if (__others === 0) {
          try { console.log('rtc264: [单设备] 只有这一台在连 -> 永远给主路（不吃第二路），client=' + String(m.client || '-')); } catch { }
          // 它只解 H.264 而主路是 HEVC：单设备没有别人可打扰，直接把主路切成 H.264，
          // 否则它会拿到解不了的 HEVC（黑屏）—— 这比塞进 1280x800 的第二路好得多。
          // 2026-11-18（现场：HUD 又 HEVC 又 H.264、来回切）：**不再按客户端自报切主路编码**。
          // 原因：客户端"只解 h264"的判断不可靠（WebCodecs 的 isConfigSupported 会误报 false，
          // 而这台设备实测能解 HEVC 118fps）。按它切 = 主路在 HEVC/H.264 之间反复重启，
          // 每次重启都有几秒无帧（用户看到黑屏/花屏）。
          // 现在：主路编码**只由配置决定**（screen.h264.codec），真解不动的设备由客户端自己回落。
          // 硬 H.264（没有 WebCodecs）的处理已经挪到 handler 最前面了 —— 它必须早于
          // "第二路能不能开"的判断，否则 http 设备会先拿到 HEVC 再掉兜底。
          // 这里剩下的只是"自称 h264 但不是硬证据"（WebCodecs 误报）→ 不切，由客户端自己回落。
          try {
            if (wantH264 && H264_CODEC === 'hevc') {
              console.log('rtc264: [单设备] 客户端自称只解 h264，但主路保持 HEVC（切编码会打断所有人）—— 若真解不动，客户端会自己回落');
            }
          } catch { }
          // 2026-11-19（用户现场："开设备又是 2 路" 的反面）：单设备一般留在主路，
          // 但**客户端明确说"我解不动主路"（needLow）时必须让它走第二路** ——
          // 否则它永远停在解不动的流上（黑屏/花屏），还没有别的路可去。
          if (m.needLow === true) {
            const s2p = (function () { try { return h264EffectiveDualProfile(); } catch { return null; } })();
            try { console.log('rtc264: [单设备] 客户端自报解不动主路 → 分到第二路 ' + (s2p ? s2p.w + 'x' + s2p.h : '1280x800')); } catch { }
            jr(200, {
              ok: true, stream: 2, dual: true, why: 'single-device-needlow',
              s2codec: h264DualS2Codec(),
              profile: s2p || { w: 1280, h: 800, fps: 60, kbps: 8000 },
              main: { w: H264_W, h: H264_H, fps: H264_FPS },
              cap: (ceil || null)
            });
            return;
          }
          jr(200, {
            ok: true, stream: 1, dual: true, why: 'single-device-primary',
            s2codec: h264DualS2Codec(),
            profile: { w: H264_W, h: H264_H, fps: H264_FPS, kbps: H264_KBPS },
            main: { w: H264_W, h: H264_H, fps: H264_FPS },
            cap: (ceil || null)
          });
          return;
        }
        const stream = needLowFinal ? 2 : 1;
        // 2026-11-19（二路护栏 ②的可观测性）：第二路当前档位比这台设备的上限还大时，它照样解不动；
        // 这种时候只能靠"换档"，而换宽在主路有人看时是**推迟**的 —— 必须留日志，否则以后只看到
        // "进了第二路但黑屏"，无从下手。
        if (needLowFinal && !s2CanServe) {
          try {
            console.log('rtc264: [第二路] 档位 ' + s2w + ' 大于这台设备上限 ' + capW
              + '，先进第二路（比主路 ' + H264_W + ' 小），换档已排入队列 client=' + String(m.client || '-'));
          } catch { }
        }
        // 档位变化（有人开始看第二路 / 走的人让剩下的观众能升档）→ 统一交给 h264DualReplan 处理，
        // 里面带防抖和"只按宽度/帧率判断"，不会因为 kbps 抖动反复重启。
        if (needLowFinal) setTimeout(() => { try { h264DualReplan('stream-pick'); } catch { } }, 1000);
        jr(200, {
          ok: true, stream: stream, dual: true,
          why: (wantH264 && s2IsH264) ? 'native-dual-s2-h264' : (needLow ? 'native-dual-low' : 'native-dual-main'),
          s2codec: h264DualS2Codec(),
          s2w: s2w,
          s2CanServe: s2CanServe,
          capW: capW,
          tolW: tolW,
          profile: needLowFinal ? (selfTier || h264EffectiveDualProfile() || { w: 1280, h: 800, fps: 60, kbps: 8000 })
            : { w: H264_W, h: H264_H, fps: H264_FPS, kbps: H264_KBPS },
          main: { w: H264_W, h: H264_H, fps: H264_FPS }
        });
        return;
      }
      try {
        // 2026-11-12：先问主路有没有 HEVC 观众（/health 的 hevcSessions 是实时的）。
        // 有 → H.264-only 设备分到第二路（主路 HEVC 不动）；没有 → 走主路，让主编码器直接切 H.264。
        let mainHevcLive = false;
        try {
          const hMain = await http264('/health', 'GET', null, 700);
          mainHevcLive = Number(hMain && hMain.hevcSessions) > 0;
        } catch { }
        // 页面在启动阶段还不知道自己想要多宽（宽度只在设置面板里选），不传就用主路当前宽度
        let r = s2PickStream(String(m.client || ''), Number(m.width), Number(m.fps), Number(m.kbps), {
          codec: String(m.codec || ''),
          mainHevcLive: mainHevcLive
        });
        // 2026-11-11：给到第二路之前，必须确认侧车已经能接请求 —— 否则页面立刻发的 offer
        // 会撞上 ECONNREFUSED（502），表现在用户侧就是「一直连接中」。最多等 1.5 秒。
        if (r.stream === 2) {
          const ready = await s2WaitReady(r.reason === 'codec-fallback' ? 2500 : 1500);
          if (!ready) {
            if (r.reason === 'codec-fallback') {
              // codec 回落不能退回主路：主路是 HEVC，退回去会给 H.264-only 设备一个 HEVC 会话。
              // 仍返回第二路，页面重试/侧车稍后就绪；最坏是页面多试一次，不会黑屏错编。
              console.log('rtc264: [第二路] codec 回落侧车还没就绪，仍返回第二路（页面会重试）');
            } else {
              console.log('rtc264: [第二路] 侧车 1.5 秒内没就绪，本次退回共享主路（不黑屏优先）');
              s2DegradeToShared('侧车未就绪');
              r = { stream: 1, reason: 'second-not-ready', owner: false, profile: null };
            }
          }
        }
        console.log('rtc264: 分配线路 stream=' + r.stream + '（' + r.reason + '）client=' + String(m.client || '-') + ' codec=' + String(m.codec || '-') + ' 请求 ' + m.width + 'x' + m.fps + '@' + m.kbps);
        jr(200, { ok: true, stream: r.stream, owner: r.owner === true, reason: r.reason, profile: r.profile || null, ceilings: { fps: fpsCap, kbps: kbpsCap, width: CAP_W }, primary: { width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS } });
      } catch (e) {
        jr(200, { ok: true, stream: 1, reason: 'error:' + String((e && e.message) || e) });
      }
    });
    return;
  }
  // 2026-11-17（配置自查）：返回**服务端真正读的**配置文件路径与当前生效值，
  // 用来回答「我改了配置怎么没反应」—— 先确认两边是不是同一个文件。
  if (url.pathname === '/config-info') {
    try {
      const out = { ok: true, path: CFG_FILE, hotReload: true };
      try { const st = statSync(CFG_FILE); out.mtime = st.mtimeMs; out.mtimeText = st.mtime.toLocaleString('zh-CN'); } catch { }
      out.live = { width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS };
      out.seen = cfgH264Seen;
      try {
        const jj = JSON.parse(readFileSync(CFG_FILE, 'utf8').replace(/^\uFEFF/, ''));
        const h = (jj && jj.screen && jj.screen.h264) || {};
        out.file = { width: Number(h.width) || 0, fps: Number(h.fps) || 0, kbps: Number(h.kbps) || 0 };
      } catch (e) { out.fileErr = String((e && e.message) || e); }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(out));
    } catch (e) { try { res.writeHead(500); res.end('{}'); } catch { } }
    return;
  }
  // 2026-11-19：客户端"到达空档"上报（原生播放器每 5 秒发一次）。
  // 只收健康数据，**不改任何画质参数** —— 决策统一在 h264AbrTick 里（见 CLIENT_HEALTH 注释）。
  if (url.pathname === '/h264-client-health') {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let _hb = '';
    req.on('data', (c) => { _hb += c; if (_hb.length > 2048) req.destroy(); });
    req.on('end', () => {
      let m = {};
      try { m = JSON.parse(_hb || '{}'); } catch { }
      try { h264ClientHealthNote(m.client || (url.searchParams.get('client') || ''), m); } catch { }
      // 2026-11-27【F50】：给"帧率自动压力刹车"用的健康快照（解码帧率/到达空档）
      try { if (m && m.stream !== 2) { h264.fpsHealth = { decFps: Number(m.decFps) || 0, arrGapMs: Number(m.arrGapMs) || 0, badSec: Number(m.badSec) || 0, at: Date.now() }; h264.fpsHealthAt = Date.now(); } } catch { }
      // 2026-11-22（D/协议 v2 可观测性）：带延迟分段的客户端每 10 秒打一行，便于和 nvenc [lat]、rtt 对齐。
      try {
        const _pv = [Number(m.arriveMs), Number(m.decMs), Number(m.presentMs)].some((x) => x > 0);
        if (_pv) {
          globalThis.__paCliHealthLogAt = globalThis.__paCliHealthLogAt || {};
          const _c2 = String(m.client || '').slice(0, 12) || '?';
          const _now2 = Date.now();
          if (!globalThis.__paCliHealthLogAt[_c2] || _now2 - globalThis.__paCliHealthLogAt[_c2] > 10000) {
            globalThis.__paCliHealthLogAt[_c2] = _now2;
            console.log('[cli-health] ' + _c2 + ' mode=' + String(m.mode || '-') + ' stream=' + (Number(m.stream) === 2 ? 2 : 1)
              + ' arrive=' + Math.round(Number(m.arriveMs) || 0) + ' dec=' + Math.round(Number(m.decMs) || 0)
              + ' present=' + Math.round(Number(m.presentMs) || 0) + 'ms decFps=' + Math.round(Number(m.decFps) || 0)
              + ' disp=' + Math.round(Number(m.dispFps) || 0));
          }
        }
      } catch { }
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, abrKbps: Number(ABR.kbps) || 0, ceiling: Number(H264_KBPS) || 0 }));
      } catch { }
    });
    return;
  }
  if (url.pathname === '/h264-quality') {
    const qreply = (obj) => { try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch { } };
    if (req.method === 'GET') {
      // 2026-11-16（P0-3）：带 client 就回这台终端的档位上限（阶梯降级的结果）；
      // 页面用它把自动起步档压下来，避免"2560 解不动 → 黑屏重连"循环。
      let _gc = '', _prof = null;
      try { _gc = String(url.searchParams.get('client') || '').slice(0, 40); } catch { }
      try { _prof = _gc ? devProfCeiling(_gc) : null; } catch { }
      return qreply({
        ok: true, width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS, qf: H264_QF, irMs: H264_IR_MS, ir: H264_IR_MS, mon: H264_MON,
        // 2026-11-16：maxCapture 改成**物理采集宽**（以前给的是当前发送宽，页面拿它当上限会把
        // 自己锁死：一旦被压到 1920 就永远请求不回 2560）。
        maxCapture: CAPTURE_W,
        req: { width: H264_REQ.width, fps: H264_REQ.fps, kbps: H264_REQ.kbps },
        // 2026-11-18：给页面一个明确的"配置目标" —— 自动档按这个跑，
        // 而不是按设备审计上限（2560/240/100000）瞎猜，也不是按探测的猜测值（会太小）。
        target: {
          width: (Number(cfgH264.width) > 0 ? Number(cfgH264.width) : H264_W),
          fps: (Number(cfgH264.fps) > 0 ? Number(cfgH264.fps) : H264_FPS),
          kbps: (Number(cfgH264.kbps) > 0 ? Number(cfgH264.kbps) : H264_KBPS)
        },
        // 2026-11-27【F46】：这台设备（按指纹）固定过的组合；页面本地没固定时采纳它
        pinMode: (function () {
          try {
            const _fp2 = String(url.searchParams.get("fp") || "").slice(0, 80);
            if (!_fp2) return null;
            modePinsLoad();
            return MODE_PINS[_fp2] || null;
          } catch { return null; }
        })(),
        auto: H264_AUTO,
        // 2026-11-26：兜底编码把宽压到 1600 的事实（页面在设置面板里说清楚"你选 2560 为什么给 1600"）
        fallbackCap: H264_FB_CAP,
        autoMode: !!H264_MODE_AUTO,
        autoCeil: abrAutoCeiling(),
        prof: _prof,
        // 2026-11-18（收敛闭环·最后一环）：**这台设备实测过的上限**（device-profiles 的 cap.w，不含阶梯降档）。
        // 为什么必须有：服务端 devProfNoteOk 已能把上限从 1920 提到 2368（实测稳定 120 秒），
        // 但页面 `__devCapPick()` 的宽度只来自它自己的 isConfigSupported（报 1920）→ 闭环断在这里：
        // 自动档依旧发 1920。页面拿到这个字段后取 max(探测值, provenW) 就能用上实测值。
        provenW: (function () { try { const _p = DEVPROF[String(_gc || '').slice(0, 40)]; return _p && _p.cap ? (Number(_p.cap.w) || 0) : 0; } catch { return 0; } })(),
        // 2026-11-17：渲染路径开关（0=canvas 自绘 / 1=track→video），页面读到变化会自己重启视频通道
        ui: { track: H264_UI_TRACK },
        caps: { fps: fpsCap, kbps: kbpsCap, width: CAP_W, level: DEVICE.level, name: DEVICE.name, caps: DEVICE.caps, notes: DEVICE.notes },
      });
    }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 4096) req.destroy(); });
    req.on('end', () => {
      // 2026-11-10（用户报"两台设备设置不同 → 崩/长久黑屏"）：
      // 先记下当前生效值，最后只有**真的变了**才重启编码器。
      // 原来是无条件 kill+spawn：两台设备各调一次画质就互相打断一次，
      // 谁先谁后都在重启，画面反复黑 1~2 秒，弱网下很容易把接收端拖进重试/回落。
      // 2026-11-17：每次请求先清掉"像素率压过 fps"的记录，避免上一次的提示串到这次
      H264_FPS_CLAMP = null;
      const __before = {
        w: H264_W, h: H264_H, fps: H264_FPS, kbps: H264_KBPS, qf: H264_QF, ir: H264_IR_MS,
        mon: H264_MON, rect: JSON.stringify(H264_RECT || null), native: H264_NATIVE
      };
      let m = {};
      try { m = JSON.parse(b || '{}'); } catch { }
      // 2026-11-27【F43】：记下请求前的运行参数 —— 用来判断"这次只改了帧率/码率"还是"改了宽度"。
      const _preW = H264_W, _preF = H264_FPS, _preK = H264_KBPS;

      // 2026-11-27【F42】：按维度的自动标记必须在这里（body 一解析完）就读 ——
      // 原来写在 [auto-up] 块里，而那个块只有"当前已经是全自动"才进，
      // 于是「帧率自动 / 码率自动」这类 auto:false 的请求永远读不到自己的标记，
      // 实测被标成"全手动"，"全手动"又被标成"全自动"（自锁）。
      try {
        if (m && (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean")) {
          if (typeof m.autoFps === "boolean") H264_AUTO_FPS = !!m.autoFps;
          if (typeof m.autoKbps === "boolean") H264_AUTO_KBPS = !!m.autoKbps;
          H264_MODE_AUTO = (!!H264_AUTO_FPS && !!H264_AUTO_KBPS);
          h264.autoFlagsAt = Date.now();
          const _dimTag = String(!!H264_AUTO_FPS) + String(!!H264_AUTO_KBPS);
          if (h264.__dimLog !== _dimTag) {
            h264.__dimLog = _dimTag;
            const _name = H264_MODE_AUTO ? "全自动" : (H264_AUTO_FPS ? "帧率自动" : (H264_AUTO_KBPS ? "码率自动" : "全手动"));
            try { console.log("h264: [mode] 维度标记 autoFps=" + (H264_AUTO_FPS ? 1 : 0) + " autoKbps=" + (H264_AUTO_KBPS ? 1 : 0) + " → " + _name); } catch { }
          }
        }
      } catch { }
      // 2026-11-27【F46】：按设备指纹记/清「固定选择」（必须在真正的画质请求入口、维度标记之后）
      try {
        const _fp = String((m && m.fp) || "").slice(0, 80);
        if (_fp) {
          modePinsLoad();
          if (Number(m.pin) === 1) {
            MODE_PINS[_fp] = { f: (H264_AUTO_FPS === true ? 1 : 0), k: (H264_AUTO_KBPS === true ? 1 : 0), fps: Number(m.fps) || 0, kbps: Number(m.kbps) || 0, at: Date.now() };
            modePinsSave();
          } else if (Number(m.pin) === 0 && MODE_PINS[_fp]) {
            delete MODE_PINS[_fp];
            modePinsSave();
          }
        }
      } catch { }
      // 2026-11-24【策略收口·第二处（真机实测发现）】：
      // 只在 h264Start 里压是不够的 —— 手机现场：起编码器时压到 1920x30，
      // 但页面随后的 auto 改档请求又把 H264_FPS 提回 60（实测 w=1440 fps=60，中继上只到 16fps）。
      // 所以 auto 请求在这里先过一遍链路策略；**手动档一律不动**（用户的选择有权威）。
      // 必须放在 liveReq 记录之前，否则 replan 还会拿未压过的宽度把主路顶回去。
      try {
        if (m && m.auto === true) {
          const _d = policyDecide({ mode: 'auto', link: PEER_LINK.kind || 'unknown', tier: currentAutoTier(),
            devCap: (DEVICE && DEVICE.caps) || null, verifyOnly: POLICY_VERIFY });
          // 2026-11-26：起流宽限窗口内不夹宽/帧 —— 那一刻的"中继"来自空闲期状态（Tailscale 语义）。
          if (_d && _d.enforce && _d.caps && Date.now() >= LINK_GRACE_UNTIL) {
            const _w0 = Number(m.width) || 0, _f0 = Number(m.fps) || 0;
            if (_d.caps.w > 0 && _w0 > _d.caps.w) m.width = _d.caps.w;
            if (_d.caps.fps > 0 && _f0 > _d.caps.fps) m.fps = _d.caps.fps;
            if ((Number(m.width) || 0) !== _w0 || (Number(m.fps) || 0) !== _f0) {
              try { console.log('h264: [policy] 中继自动档夹住改档请求：' + _w0 + 'x@' + _f0 + ' → ' + m.width + '@' + m.fps + '（第 ' + ((_d.tier | 0) + 1) + '/' + RELAY_AUTO_LADDER.length + ' 级）'); } catch { }
            }
          }
        }
      } catch { }
      // 2026-11-17（真机调优）：渲染路径开关，POST {"uiTrack":0} 切到 canvas 自绘做 A/B。
      // 注意必须放在 `let m = ...` **之后**（第一次写的时候放到前面，m 还没定义，
      // 被 try/catch 静默吞掉 → 开关看起来"下发了但没生效"，白查半天）。
      try { if (m.uiTrack != null) H264_UI_TRACK = Number(m.uiTrack) ? 1 : 0; } catch { }
      // 2026-11-21（局域网「画面反复重启/一下好一下坏」的真凶）：日志里同时有两种请求 ——
      //   [q] POST quality client=cbgzspe w=1920 auto=1  ← 平板自己在要 1920（它的解码上限）
      //   [q] POST quality client=-        w=2560 auto=0 ← 另一个来源（同 IP/UA，无 client）硬要 2560
      // 无 client 的请求绕过了「主路主人」规则，把正在看的设备反复顶到 2560 → 解不动 → 重连 → 再降 →
      // 再被顶回去 = 死循环（实测 [switch] 28 次/400 行、viewer 连接 34 次）。
      // 规则：有观众在看时只认带 client 的改档请求（页面对所有改档都带 client，台架工具也带 --client）。
      const _qc = String((m && m.client) || '').slice(0, 40);
      if (!_qc) {
        let _nViewers = 0;
        try { for (const _w of h264.clients) { if (_w && _w.__stream !== 2) _nViewers++; } } catch { }
        if (_nViewers > 0) {
          try { console.log('h264: [q] 忽略无 client 的画质请求（有 ' + _nViewers + ' 个观众在看）：w=' + (Number(m && m.width) || 0) + ' auto=' + (m && m.auto ? 1 : 0)); } catch { }
          try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ok: false, ignored: 'missing-client' })); } catch { }
          return;
        }
      }
      // 2026-11-16（弱设备适配 P0-1/P0-3）：
      // ① 记下这台终端上报的解码能力（devCap），算出它的档位上限并落盘；
      // ② **自动档**请求按上限压一下（自动档是系统自己的选择，压它安全）；
      //    手动档一律不动 —— 用户的选择必须有权威，页面那边会用徽标说明"设备上限多少"。
      // 2026-11-17（临诊）：把画质请求的来源打出来 —— 有个匿名来源在反复改主流，必须定案。
      try {
        console.log('[q] POST quality client=' + (m.client || '-') + ' w=' + (m.width || '-') + ' f=' + (m.fps || '-')
          + ' k=' + (m.kbps || '-') + ' auto=' + (m.auto === true ? 1 : 0)
          + ' from=' + String((req.socket && req.socket.remoteAddress) || '-')
          + ' ua=' + String(req.headers['user-agent'] || '-').slice(0, 70)
          + ' ref=' + String(req.headers['referer'] || '-').slice(0, 60));
      } catch { }
      const _dpcid = String(m.client || '').slice(0, 40);
      // 2026-11-21（重连风暴熔断 · 后半段）：熔断后 LOOPBREAK_BAN_MS（默认 3 分钟）内，
      // 这台设备的**自动**请求不许超过禁升值。
      // 2026-11-27【注释纠偏】：原注释写"必须连手动请求一起夹"，但实现只夹 auto:true ——
      // 而**实现才是对的**（AGENTS §1/用户定：手动档有绝对权威，只提示不强制）。现场循环的推手是
      // 页面每 8 秒的自动请求，不是人点的那一下。这里把注释改回与实现一致，避免后人"照注释改代码"。
      try {
        const _ban = h264.loopBan && _dpcid ? h264.loopBan[String(_dpcid).slice(0, 40)] : null;
        if (_ban && _ban.w > 0 && Date.now() < _ban.until && m.auto === true && Number(m.width) > _ban.w) {
          if (!h264.__banLogAt || Date.now() - h264.__banLogAt > 30000) {
            h264.__banLogAt = Date.now();
            console.log('h264: [loopbreaker] 夹住 ' + String(_dpcid).slice(0, 12) + ' 的**自动**宽度请求 '
              + Number(m.width) + ' → ' + _ban.w + '（重连风暴熔断中，剩 '
              + Math.ceil((_ban.until - Date.now()) / 1000) + ' 秒；手动请求不受此限）');
          }
          m.width = _ban.w;
        }
      } catch { }
      // 记录当前档位模式：auto:true=全自动（会受视觉无损上限约束），否则=手动（完全按用户选择）
      // 2026-11-27【按设备记账，别再"最后请求者说了算"】：见 h264ModeSync/h264ModeNote 的注释。
      try {
        if (m.auto === true || m.auto === false) {
          const _before = H264_MODE_AUTO;
          // 2026-11-27【F42】：有维度标记时，"自动"=两项都自动（H264_MODE_AUTO 已由标记算出）
        const _dimPresent = (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean");
        h264ModeNote(_dpcid, _dimPresent ? !!H264_MODE_AUTO : (m.auto === true));
          if (_before !== H264_MODE_AUTO) {
            try { console.log('h264: [mode] 全自动=' + (H264_MODE_AUTO ? 1 : 0) + '（来自 client=' + String(_dpcid || '-').slice(0, 12)
              + (String(PRIMARY_OWNER.client || '') === _dpcid ? ' =主路主人' : '；主人 ' + String(PRIMARY_OWNER.client || '无').slice(0, 12)) + '）'); } catch { }
          }
        }
      } catch { }
      // 2026-11-21（事故修复）：记下每台设备的**实时请求**，replan 一律不得高于它。
      try {
        if (_dpcid && Number(m.width) > 0) {
          h264.liveReq = h264.liveReq || {};
          h264.liveReq[String(_dpcid).slice(0, 40)] = { w: Number(m.width) || 0, fps: Number(m.fps) || 0, kbps: Number(m.kbps) || 0, at: Date.now() };
        }
      } catch { }
      // 2026-11-21（画质横跳的正面拦截）：主路档位只认主路主人。
      // 实测现场：平板在 1920x1200/45M 好好地看，电脑标签页一连上就按它自己的 1496x934/17M 重建主路，
      // 而且它关了也不还 —— 用户看到"一下糊一下清晰"。非主人的自动请求在这里直接回绝。
      // 手动档（auto !== true）是用户在那台设备上的显式选择 -> 接受，并把主人交给它。
      try {
        if (m.auto === true && _dpcid && _dpcid !== String(PRIMARY_OWNER.client || '') && primaryOwnerExpected()) {
          if (!h264.__nonOwnerLogAt || Date.now() - h264.__nonOwnerLogAt > 60000) {
            h264.__nonOwnerLogAt = Date.now();
            try { console.log('h264: 忽略非主人的自动改档（' + _dpcid.slice(0, 12) + '，主人 ' + String(PRIMARY_OWNER.client).slice(0, 12) + '）：请求 ' + (Number(m.width) || 0) + 'x@' + (Number(m.fps) || 0)); } catch { }
          }
          // 2026-11-23（网页版→原生交接的真 bug）：**这次请求没有生效**，必须留个记号。
          // 现场：网页版（主人）还握着主路时原生来要 2354@90 → 被这里回绝；网页版 1 秒后断开，
          // replan 把主人换成原生，却因为"主人刚实时请求过（以它为准）"直接跳过 →
          // 原生永远停在网页版那一档 1728x1080@60，而它自己再也不会重新请求。
          // 记号让 replan 知道：这条 liveReq 是**被拒的**，没生效，该按它重设一次。
          try {
            const _rq = h264.liveReq && h264.liveReq[String(_dpcid).slice(0, 40)];
            if (_rq) _rq.refused = true;
          } catch { }
          try {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(JSON.stringify({ ok: true, skipped: 'not-primary-owner', width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS, owner: String(PRIMARY_OWNER.client || '') }));
          } catch { }
          return;
        }
        if (m.auto !== true && _dpcid) claimPrimary(_dpcid);
      } catch { }
      // 2026-11-19：客户端自证"这一路解不动" → 只降这台设备的档位记忆（不落配置、不影响别人）
      if (m.decodeFail === true && _dpcid) {
        try { devProfNoteDecodeFail(_dpcid, Number(m.failW) || 0); } catch { }
      }
      // 2026-11-22 夜（wsDrops 调查时发现的真 bug）：一个弱设备的一次 auto 请求把共享主路
      // 钉死在 6000kbps（`码率目标 6000kbps client=cdptazv auto=true`）→ 主人换回手机后，
      // 手机的 auto 请求没带 kbps，谁也不把上限抬回来，ABR 只能在 6000 以下爬 → 画面一直糊。
      // 规则：auto 请求且**没带 kbps**（页面不关心码率）时，把主路码率上限恢复到
      //      min(配置码率, 这台设备档案能力)；只升不降，手动档不受影响。
      try {
        if (m.auto === true && _dpcid && !(Number(m.kbps) > 0)) {
          const _cfgK = Number(cfgH264 && cfgH264.kbps) || 0;
          let _pK = 0;
          try { const _pp = DEVPROF[String(_dpcid).slice(0, 40)]; if (_pp && _pp.cap) _pK = Number(_pp.cap.kbps) || 0; } catch { }
          let _wantK = _cfgK > 0 ? _cfgK : _pK;
          if (_pK > 0) _wantK = _wantK > 0 ? Math.min(_wantK, _pK) : _pK;
          if (_wantK > 0 && Number(H264_KBPS) < _wantK * 0.98) {
            try { console.log('h264: [q] 主人 ' + String(_dpcid).slice(0, 12) + ' 的 auto 请求未带码率 → 主路码率上限 ' + H264_KBPS + ' → ' + _wantK + 'kbps'); } catch { }
            m.kbps = _wantK;
          }
        }
      } catch { }
      // 2026-11-17（用户反馈：码率像被锁死）：手动档要能压住 ABR。
      // 以前：手动把码率改成 20000 后，ABR 若还记着之前降到的 9800，下一轮又把编码器写回 9800，
      // 用户看到的就是「我明明调上去了，过一会儿自己又掉回来」。
      // 现在：任何手动（auto !== true）改档都立即重置 ABR —— 新码率就是**上限**，ABR 在它之下双向自适应；
      // 并且把这次选择**写回配置文件**（2026-11-18 用户要求：设置面板里画质那一栏能直接改配置）。
      // 注意：不再有"让位 120 秒"—— 让位会让用户设的 50M 迟迟上不去，和"自适应"矛盾。
      try {
        // 2026-11-18（"总是复现"根因之一）：**只有用户此刻主动改档才落盘**。
        // 现场事故：服务端被临时降档到 30fps/8000kbps 后，页面按 HQMODE.pin 回放历史偏好，
        // 这个回放带了 auto=0（看起来像"手动改档"）→ 服务端把**临时降档**写进 product.config.json →
        // 从此永久 30fps/8000kbps，重启也回不来（配置被固化）。页面启动回放时必须带 persist:false。
        // 2026-11-19（反复复发："自动档升不上去"真凶）：客户端显式持久化时，值里可能带着**过期的记忆**
        // （App 的「清晰」以前用 pa-native.goodF=60 当目标）→ 每次都把全局配置写成 60，自动档天花板就变 60。
        // 护栏：持久化请求**不得把配置降到当前值的一半以下**；要降必须带 explicitDown:true（设置面板手选）。
        if (m.auto !== true && m.persist !== false && m.explicitDown !== true) {
          try {
            // 基线用**当前生效值**：cfgH264 是启动时读的对象，persist 后不同步，拿它当基线会永远读到旧值（实测踩过）
            const cfgF1 = Number(H264_FPS) || 0;
            if (cfgF1 > 0 && Number(m.fps) > 0 && Number(m.fps) < cfgF1) {
              try { console.log('[persist-guard] 拒绝把配置帧率 ' + cfgF1 + ' 降成 ' + m.fps + '（客户端记忆过期？要降请带 explicitDown:true）'); } catch { }
              m.fps = cfgF1;
            }
            const cfgW1 = Number(H264_W) || 0;
            if (cfgW1 > 0 && Number(m.width) > 0 && Number(m.width) < cfgW1) {
              try { console.log('[persist-guard] 拒绝把配置宽度 ' + cfgW1 + ' 降成 ' + m.width); } catch { }
              m.width = cfgW1;
            }
          } catch { }
        }
        // 2026-11-19（R2 红线·服务端兜底）：**只有请求里真的带了画质意图**才允许落盘。
        // 实测踩到：页面"上报设备能力"的那次 POST（devCapOnly:1，w/f/k 全空、auto=0）因为
        // m.persist 没写，被当成"设置面板改档"→ 把当时**运行中的自动值 1728** 写进了
        // product.config.json，会连带把平板等其它设备永久降档。
        // 客户端已经补了 persist:false，这里再做一层：没带任何画质字段的请求一律不落盘。
        const _hasQIntent = (Number(m.width) > 0) || (Number(m.fps) > 0) || (Number(m.kbps) > 0);
        if (m.auto !== true && m.persist !== false && m.devCapOnly !== 1 && _hasQIntent) {
          h264AbrReset();
          try { persistQualityToConfig.__cid = _dpcid; persistQualityToConfig('设置面板'); } catch { }
        } else if (m.auto !== true && m.persist === false) {
          // 不落盘，但仍然要把 ABR 重置（用户意图是"就用这个档位"）
          h264AbrReset();
        }
      } catch { }
      // 2026-11-17（共享主流防篡改·现场实测）：**没有身份标识的请求不得降低画质**。
      // 现场日志：画质变更 1920x1200@60 client=- —— 有个匿名来源（另一个工具/会话/旧标签）把
      // 正在用的流从 2304x1440@90 反复压回 1920x1200@60。共享主流只有一条，谁都能改是设计缺陷。
      // 规则（保守）：
      //   · 带 client 的请求照旧（手动画质有权威，auto 另受"活跃设备"策略约束）；
      //   · 匿名请求**只能往上调或不变**；想降低必须先带上 client（便于定位），或显式 forceW。
      try {
        // 只拦「自动档」的匿名降档（防后台脚本/旧标签循环乱改）；手动档一律放行 —— 不能锁死用户的显式操作。
        // 2026-11-22：**服务端自己发的**（m.internal === true，例如 autotier 弱后端自动降档）不拦。
        if (!_dpcid && m.auto === true && !Number(m.forceW) && m.internal !== true) {
          const _lw = Number(m.width) > 0 && Number(m.width) < Number(H264_W);
          const _lf = Number(m.fps) > 0 && Number(m.fps) < Number(H264_FPS);
          const _lk = Number(m.kbps) > 0 && Number(m.kbps) < Number(H264_KBPS);
          if (_lw || _lf || _lk) {
            console.log('h264: 拒绝匿名降档请求（width=' + (m.width || '-') + ' fps=' + (m.fps || '-') + ' kbps=' + (m.kbps || '-') + '）→ 共享主流不允许无主修改');
            // 2026-11-17（审查修正）：这里原来是 403 + ok:false —— 老页面会当成'改档失败'弹红字，甚至重试。
            // 改成 200 + skipped（和'被动设备不降档'同一种回包语义），页面按正常回包刷新状态即可，不报错、不重试。
            try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify({ ok: true, skipped: 'anonymous-downgrade', width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS, why: '共享主流不允许无主降档，请带上 client 标识' })); } catch { }
            return;
          }
        }
      } catch { }
      if (_dpcid && m.devCap && typeof m.devCap === 'object') {
        try { devProfNoteCap(_dpcid, m.devCap); } catch { }
      }
      // 2026-11-19（**重连死循环**的根因 · 用户现场）：设备档案里的 cap 是**历史记忆**（可能被一次
      // 更强的环境抬高过），而客户端这一刻报的 devCap 才是"我现在真能吃多少"。
      // 一旦记忆 > 实际：客户端每次重连都要一个自己解不动的宽度 → 解不动 → 断 → 再要 → **无限重连**。
      // 现场证据：页面自己 devcap=1920x1200@90，档案却是 2560 → 主路被推到 2560 → 画面黑 + 反复重连。
      // 规则：**非用户显式持久化**（persist!==true）的请求，一律压到本次上报的 devCap 以内。
      try {
        const _p2 = DEVPROF[_dpcid];
        const lc = _p2 && _p2.lastCap;
        if (lc && Number(lc.w) > 0 && (Date.now() - Number(lc.at || 0)) < 30 * 60 * 1000 && m.persist !== true) {
          // 允许"比自报能力高一点"：探测（isConfigSupported）偏保守 —— 这台平板自报 1920，实测 2368 能跑。
          // 但**高得离谱**就是这次事故：记忆 2560、自报 1920 → 解不动 → 断 → 再要 → 无限重连。
          // 规则：上限 = 自报 × 1.25（1920 → 2400，于是 2368 放行、2432/2560 被挡），再按标准档位取整。
          const limit = Math.round(Number(lc.w) * 1.25);
          if (Number(m.width) > limit) {
            const TIERS_W = [2560, 2432, 2368, 2304, 2048, 1920, 1600, 1440, 1280];
            let snap = 1280;
            for (const tw of TIERS_W) { if (tw <= limit && tw > snap) snap = tw; }
            try { console.log('[devprof] 客户端自报 ' + lc.w + ' 宽（上限按 1.25 倍算 ' + limit + '），请求 '
              + m.width + ' → 压到 ' + snap + '（防重连死循环）client=' + String(_dpcid).slice(0, 24)); } catch { }
            m.width = snap;
          }
          if (Number(lc.fps) > 0 && Number(m.fps) > Number(lc.fps) * 1.25) m.fps = Number(lc.fps);
        }
        // 2026-11-20（带宽维度 · 真机验证补的关键一环）：
        // 真机实测发现"实际宽度"根本不是 devProfCeiling 决定的 —— 它被上面这条
        // "客户端自报 1920 × 1.25 → 2368" 的钳位覆盖了（真机日志：请求 2560 → 压到 2368）。
        // 所以带宽上限也必须在这里压一次，否则机制形同虚设。
        // **安全性**：bwCapW 只会在"没有观众"时变化（见 bwCapSessionEnd），
        // 所以这里最多在新会话建立时生效一次（编码器本来就在初始化），不会在会话中途来回改。
        if (_dpcid) {
          try {
            // 2026-11-20（补一个架构级前提）：主路是**共享编码器**，压低宽度会连带影响别人。
            // 带宽证据本来也只在"单设备会话"里采集（多设备无法归属），所以这里对称地只在
            // **没有别的设备在看**时才应用 —— 否则 A 的弱网会偷走 B 的画质。
            let _others = 0;
            for (const x of h264.clients) {
              if (x && x.__stream !== 2 && x.__cid && String(x.__cid) !== String(_dpcid)) _others++;
            }
            const _bw = _others > 0 ? 0 : bwCapW(_dpcid);
            if (_bw > 0 && Number(m.width) > _bw) {
              try { console.log('[bwcap] 请求 ' + m.width + ' 宽 → 压到上次这条链路撑不住的 ' + _bw + '（client=' + String(_dpcid).slice(0, 24) + '）'); } catch { }
              m.width = _bw;
            }
          } catch { }
        }
        // 2026-11-19（帧率不该被"历史记忆"压住）：设备档案里的 cap.fps 可能是某次会话留下的 60，
        // 而这台设备是 90Hz、配置也是 90 → 页面请求 90 却被压到 60（真机实测：auto.from=90,to=60）。
        // 规则：帧率**只受配置上限约束** —— 弱设备自己会请求更低，不需要记忆替它做决定。
        try {
          const cfgF0 = Number(cfgH264 && cfgH264.fps) || 0;
          if (cfgF0 > 0 && m.auto === true && m.persist !== true) {
            // 2026-11-19（用户："自动挡不应该自己调整吗，根据情况"）：
            // 以前的自动档**只会往下**（客户端记忆停在 60 就永远 60，再也升不回 90）。
            // 现在补上"升"这一半：客户端要得比配置低时，看**它自己上报的健康度**决定是否升一档。
            // 升档证据（都必须成立，缺一不升）：
            //   ① 最近 45 秒内客户端报过 /h264-client-health（有数据才敢动）；
            //   ② 它现在的上屏帧率 ≥ 当前流帧率的 95%（说明没被压住）；
            //   ③ 丢帧 ≤ 2fps、到达空档 ≤ 250ms、没有积压停喂（backlog 不涨）。
            // 满足则目标档 +0.25 倍（30→38→…上限配置），不满足维持原值 —— 交给 ABR/客户端自己降。
            // 坑（2026-11-19 实测抓到）：这里不能用 _reqFps —— 它在下面 9248 行才 const 声明，
            // 这里引用会抛 TDZ ReferenceError，被外层 try/catch 静默吞掉 → "代码看着对、永远不生效"。
            let fpsWant = Number(m.fps) > 0 ? Number(m.fps) : cfgF0;
            try {
              // 注意：健康数据存在 CLIENT_HEALTH（Map）里，不是 h264.clientHealth ——写错就永远不会升档
              const h = CLIENT_HEALTH.get(String((m.client || _dpcid || '')).slice(0, 40));
              const fresh = h && (Date.now() - Number(h.at || 0)) < 45000;
              if (fresh && h.upSec >= 12 && fpsWant < cfgF0) {
                const present = Number(h.presentFps) || 0;
                const drop = Number(h.dropFps) || 0;
                const gap = Number(h.arrGapMs) || 0;
                const backlogOk = !(Number(h.backlog) > 0);
                if (present >= H264_FPS * 0.95 && drop <= 2 && gap <= 250 && backlogOk) {
                  // 2026-11-23（两个真机 bug 一起修）：
                  // ① **只升到标准档**。原来是 `max(fpsWant+15, H264_FPS*1.25)` 直接算 → 实测 90 升到 **113**，
                  //    而页面/原生/下拉框的档位表只有 30/60/90/120/240 —— 113 既不是档位（降档时还得再对齐一次），
                  //    也会让"像素率"算错。
                  // ② **不得越过这台设备自己上报的解码像素预算**（`decPix`）。这是 11-23 真机定案的：
                  //    2354x1470@90（311 Mpix/s）6 分钟 0 抽停；同一台机器被升到 @120（415 Mpix/s）后
                  //    每 4~5 秒就 `backlog=12 / present=0` 抽一次 —— 而"上屏帧率 ≥95%、丢 0、空档 72ms"
                  //    这些健康指标**在升档前完全看不出来**（它只能证明当前档跑得好）。
                  const STEPS_F = [30, 60, 90, 120, 240];
                  let step = fpsWant;
                  for (const s of STEPS_F) { if (s > fpsWant && s <= cfgF0) { step = s; break; } }
                  // ⚠ 像素率必须按**这次请求的宽高**算，不能用 H264_W/H264_H：
                  // 实测踩到 —— 客户端请求 2354（当前流还是 1920）时，H264_W 仍是 1920，
                  // 于是 120fps 算出来只有 276 Mpix/s「在预算内」，放行之后变成 2354x1470@120 = 415 Mpix/s。
                  const _reqW = Number(m.width) > 0 ? Number(m.width) : (Number(H264_W) || 1920);
                  let _reqH = Number(m.height) > 0 ? Number(m.height) : 0;
                  if (!(_reqH > 0)) { try { _reqH = Math.max(1, evenDown(Math.round(_reqW * CAP_H / CAP_W))); } catch { _reqH = Math.round(_reqW * 0.625); } }
                  const _px = Math.max(1, _reqW * _reqH);
                  const _decPix = Number(m.decPix) > 0 ? Number(m.decPix) : 0;
                  if (_decPix > 0 && step * _px > _decPix) {
                    const fitMax = Math.floor(_decPix / _px);
                    let fit = fpsWant;
                    for (const s of STEPS_F) { if (s <= fitMax) fit = s; }
                    if (fit !== step) {
                      try { console.log('[auto-up] ' + String(m.client || _dpcid).slice(0, 24) + ' 稳定，但 ' + step + 'fps 会超这台设备的解码预算（' + _reqW + 'x' + _reqH + 'x' + step + ' > ' + _decPix + '）→ 只到 ' + Math.max(fpsWant, fit) + 'fps'); } catch { }
                      step = Math.max(fpsWant, fit);
                    }
                  }
                  // 2026-11-26【自动收敛 · 面板刷新率】：网页端现在随改档请求上报 maxFps（页面用 rAF 实测的刷新率）。
                  // 自动升档不得越过面板刷新率 —— 2K 档在 90Hz 手机上从 60 升到 120 没意义（显示不出来，
                  // 白吃 ~25% 码率和电）。**只在自动升档这段代码里**生效，手动档根本走不到这里。
                  try {
                    const _mf = Number(m.maxFps) || 0;
                    if (_mf >= 30 && step > _mf) {
                      let fitM = fpsWant;
                      for (const s of STEPS_F) { if (s <= _mf) fitM = s; }
                      const beforeM = step;
                      step = fitM > fpsWant ? fitM : fpsWant;
                      try { console.log('[auto-up] 面板只有 ' + _mf + 'Hz → ' + beforeM + 'fps 不升（改成 ' + step + 'fps）：显示不出来的帧只会白吃码率'); } catch { }
                    }
                  } catch { }
                  if (step > fpsWant) {
                    try { console.log('[auto-up] ' + String(m.client || _dpcid).slice(0, 24) + ' 稳定（上屏 ' + present.toFixed(1) + 'fps/丢 ' + drop + '/空档 ' + gap + 'ms）→ 帧率 ' + fpsWant + ' 升到 ' + step); } catch { }
                    fpsWant = step;
                  }
                }
              }
            } catch { }
            m.fps = Math.min(fpsWant, cfgF0);
            // 2026-11-26【自动档按内容调帧率】：客户端每 8 秒会把帧率写回自己的请求 —— 这里把它记成"基准"，
            // 静止时由 h264AutoFpsTick 夹到 30，有变化再回到这个基准（不跟客户端打架）。
            try { if (h264FpsAutoNow() && Number(m.fps) > 0) h264.autoFpsBase = Number(m.fps); } catch { }
            // 2026-11-27【F36 诊断】：记录这次请求有没有带按维度的自动标记 ——
            // 用来区分"手机还在跑旧页面（没带）"和"用户明确选了全手动（带了 false）"。
            try { if (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean") h264.autoFlagsAt = Date.now(); } catch { }
            try { if (typeof m.autoFps === "boolean") H264_AUTO_FPS = !!m.autoFps; } catch { }
            try { if (typeof m.autoKbps === "boolean") H264_AUTO_KBPS = !!m.autoKbps; } catch { }
            // 2026-11-27【F39】：老页面的 auto 与新的两个维度曾经混用，会出现"标签说全手动、两个维度却是 1"的自相矛盾。
            // 规则：只要这次请求带了维度标记，就以**维度**为唯一真相（两项都自动 = 全自动）。
            try {
              if (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean") {
                H264_MODE_AUTO = (!!H264_AUTO_FPS && !!H264_AUTO_KBPS);
              }
            } catch { }
      
      // 2026-11-27【F20 需要】：记住面板刷新率与解码像素预算，供"帧率回升"判据用
            // 2026-11-27【F35 面板刷新率平滑】：自适应刷新面板（LTPO）会在"跟着内容降频"和"满血"之间跳
            // （实测同一台手机 52Hz / 113Hz 交替上报）。直接用瞬时值会让帧率档在 30↔90 之间抖，
            // 而每次改帧率虽然已走热切换（F34），但会白改。这里取最近 6 次上报的**最大值**，
            // 只降不升（面板真降频时，由"设备压力"那套（F29）来收，不靠这个值）。
            try {
              if (Number(m.maxFps) >= 30) {
                const _hz = Number(m.maxFps);
                if (!Array.isArray(h264.panelHist)) h264.panelHist = [];
                h264.panelHist.push(_hz);
                while (h264.panelHist.length > 6) h264.panelHist.shift();
                h264.panelHz = Math.max.apply(null, h264.panelHist);
              }
            } catch { }
            try { if (Number(m.decPix) > 0) h264.clientDecPix = Number(m.decPix); } catch { }
            try { if (h264FpsAutoNow() && h264.autoFpsCap > 0) m.fps = Math.min(m.fps, h264.autoFpsCap); } catch { }
          }
        } catch { }
        // 2026-11-19（重连死循环的最后一道闸）：自动请求不得超过配置宽度。
        // 依据：product.config.json 的 width 是"人工验证过能用"的那条线；设备档案是历史记忆，
        // 会被探测（isConfigSupported 报 2560）抬上去，而真实解码在 2560 上失败 —— 于是
        // 「要 2560 → 解不动 → 断 → 再要 2560」无限重连（用户现场）。
        // 用户显式选档（persist:true，设置面板）不受这条限制，那是人的决定。
        try {
          // 2026-11-27【F28 一劳永逸：全自动档不继承"手动档的旧配置值"】
          // 真机事故（客户诊断包）：config 里 width=1600/fps=30/kbps=6000 是 1.0.2x 时代留下的旧值，
          // 升级只补顶层键 → 这些嵌套值永远不动 → 全自动档被"配置宽度 1600 / 配置码率 6M"永久压死。
          // 正确口径：`screen.h264.width/fps/kbps` 是**手动档**的档位；全自动档的上限应该来自
          // 设备能力（devProfCeiling）与产品上限（CAPTURE_W / kbpsCap），而不是旧配置。
          // 想强行限死自动档宽度的机器写 `screen.h264.autoMaxWidth`。
          const cfgW = Number(cfgH264 && cfgH264.width) || 0;
          let _autoCeilW = cfgW;
          if (cfgW > 0 && H264_MODE_AUTO) {
            let _devW = 0;
            try { const _p = _dpcid ? devProfCeiling(_dpcid) : null; if (_p && Number(_p.w) > 0) _devW = Number(_p.w); } catch { }
            const _hardCap = Number(cfgH264 && cfgH264.autoMaxWidth) > 0
              ? Math.min(Number(CAPTURE_W) || 2560, Number(cfgH264.autoMaxWidth))
              : (Number(CAPTURE_W) || 2560);
            _autoCeilW = Math.min(_hardCap, Math.max(cfgW, _devW || 0));
          }
          if (cfgW > 0 && m.auto === true && m.persist !== true && Number(m.width) > _autoCeilW) {
            try { console.log('[devprof] 自动请求 ' + m.width + ' 超过自动档上限 ' + _autoCeilW + ' → 压到该上限 client='
              + String(_dpcid).slice(0, 24)); } catch { }
            m.width = _autoCeilW;
            // 宽度压到配置线时，帧率也放回配置的帧率：设备档案里的 cap.fps 可能是旧的 60，
            // 而这块屏是 90Hz、配置也是 90 —— 不一起放回就会白丢 30fps。
            try {
              const cfgF = Number(cfgH264 && cfgH264.fps) || 0;
              if (cfgF > 0) m.fps = cfgF;
            } catch { }
          }
        } catch { }
      } catch { }
      // 2026-11-21（规则 B · 用户定的职责分工）：**分辨率只按设备压力变，不按网络/偏好变**。
      // 自动请求想把宽度降下去（= 降分辨率）时，必须有"这台设备真的解不动"的证据：
      //   · 本次请求带 devFail（页面亲眼看到 0 帧/解码报错）；
      //   · 或 90 秒内它的档位记忆因为失败降过档（DEVPROF[cid].lastStepAt / fails > 0）。
      // 没有证据 → 只接受 fps/kbps，宽度保持当前值（网络抖动靠码率降，不动分辨率）。
      try {
        if (m.auto === true && _dpcid && Number(m.width) > 0 && Number(m.width) < Number(H264_W)) {
          let _devFailNow = (typeof m.devFail === 'string' && m.devFail) ? true : (Number(m.devFail) === 1);
          let _devEvidence = _devFailNow;
          // 2026-11-21（事故修复）：**设备自报的解码上限就是设备压力证据**。
          // 平板知道自己解不动 2560，只会请求 1920；上一版把它当"没有证据"拦掉 → 永远降不下来 → 反复重连。
          try {
            const _dcw = Number(m.devCap && m.devCap.w ? m.devCap.w : 0);
            if (_dcw > 0 && Number(m.width) <= _dcw) _devEvidence = true;
            if (!_devEvidence) {
              const _p2 = DEVPROF[String(_dpcid).slice(0, 40)];
              const _capW = _p2 && _p2.cap ? (Number(_p2.cap.w) || 0) : 0;
              if (_capW > 0 && Number(m.width) < _capW) _devEvidence = true;   // 它请求的比它有能力解的更小 = 它自己知道解不动
            }
          } catch { }
          if (!_devEvidence) {
            try {
              const _p = DEVPROF[String(_dpcid).slice(0, 40)];
              const _stepAt = _p ? Number(_p.lastStepAt || 0) : 0;
              const _fails = _p ? Number(_p.fails || 0) : 0;
              if (_stepAt > 0 && (Date.now() - _stepAt) < 90000) _devEvidence = true;
              else if (_fails > 0 && _p && Number(_p.at || 0) > 0 && (Date.now() - Number(_p.at)) < 90000) _devEvidence = true;
            } catch { }
          }
          if (!_devEvidence) {
            if (!h264.__noDevDropLogAt || Date.now() - h264.__noDevDropLogAt > 30000) {
              h264.__noDevDropLogAt = Date.now();
              try { console.log('h264: [规则B] 忽略降分辨率请求（无设备压力证据）：' + String(_dpcid).slice(0, 12) + ' 想降到 ' + Number(m.width) + '，保持 ' + H264_W); } catch { }
            }
            // 宽度不动 = **不传这个字段**（服务端就保持当前宽度）。
            // 不能写 H264_W：重启后它可能是配置默认值（实测把 1920 的流推到 2560，平板白扛一档）。
            try { delete m.width; } catch (e2) { m.width = 0; }
            if (Number(m.fps) > 0 && Number(m.fps) > Number(H264_FPS)) m.fps = Number(H264_FPS);
          } else {
            try { console.log('h264: [规则B] 允许降分辨率（有设备压力证据）：' + String(_dpcid).slice(0, 12) + ' → ' + Number(m.width) + (Number(m.devFail) === 1 ? '（devFail）' : '（档位记忆降过档）')); } catch { }
          }
        }
      } catch { }
      // 2026-11-19（记住原始请求）：下面的夹取会改写 m.fps/m.width，之后就再也拿不到"客户端到底要多少"了。
      // 重连死循环那次就是因为丢了原值，只能一路往下压（90 → 60，而且回不来）。
      const _reqW = Number(m.width) || 0;
      const _reqFps = Number(m.fps) || 0;
      // 2026-11-19（A 方案）：客户端上报的屏幕/视口比例 → 决定"出流比例"（无黑边、不拉伸）。
      // 只登记，不动当前流；真正生效在下次起编码器时（避免运行中重建导致闪断）。
      try {
        const _fit = h264NoteClientAspect(m.client || _dpcid, m.vw, m.vh, 'quality');
        if (_fit && _fit.applied) {
          // 已经登记了新比例：如果当前没有人正在看，立刻按新比例重启一次（没人看时切换无感）；
          // 有人在看就等下次自然重启/用户点重新连接 —— 不打断画面。
          const _viewers = (h264 && Number(h264.viewers)) || 0;
          if (_viewers === 0) setTimeout(() => { try { h264ForceRestart('fit-aspect'); } catch { } }, 400);
        }
      } catch { }
      if (m.auto === true && _dpcid) {
        try {
          // 2026-11-17（真机实验开关）：带 forceW 的请求跳过"设备能力上限"。
          // 用途：验证"isConfigSupported 判断保守、真实解码其实能上 2560"这个假设。
          // 只在页面显式带 ?forcew= 时生效，普通用户请求完全不受影响。
          if (Number(m.forceW) >= 640) {
            try { console.log('[devprof] 实验：按 forceW=' + Number(m.forceW) + ' 跳过档位上限（client=' + _dpcid.slice(0, 24) + '）'); } catch { }
          } else {
            const lim = devProfCeiling(_dpcid);
            if (lim) {
              let clamped = false;
              if (Number.isFinite(Number(m.fps)) && Number(m.fps) > lim.fps) { m.fps = lim.fps; clamped = true; }
              if (Number.isFinite(Number(m.width)) && Number(m.width) > lim.w) { m.width = lim.w; clamped = true; }
              if (Number.isFinite(Number(m.kbps)) && Number(m.kbps) > lim.kbps) { m.kbps = lim.kbps; clamped = true; }
              if (clamped) console.log('[devprof] 自动档按 ' + _dpcid.slice(0, 24) + ' 的记忆上限压到 '
                + lim.w + 'x' + lim.h + '@' + lim.fps + ' ' + lim.kbps + 'kbps（step=' + lim.step + '）');
            }
          }
        } catch { }
      }
      // 2026-11-17（活跃设备优先）：**后台/被动设备不得把正在操作的那台拖下去**。
      // 现场：平板在 120fps 用着，桌面某个挂着的浏览器标签一重连就按自己的自动档要 60fps，
      // 服务端把"共享主流"降到 60 —— 正在用的那台白掉一档，用户只会觉得"怎么忽然变卡了"。
      // 判据（保守）：
      //   · 这次是**自动档**请求（手动画质不受影响，用户的选择永远有权威）；
      //   · 最近 60 秒内有人在操作（h264.activeCid，输入 WS 上打的标记）；
      //   · 操作者不是这个请求方；
      //   · 这次请求是把帧率或码率**往下调**。
      // 四条同时满足 → 跳过这次变更并回包说明（页面会按回包更新 UI，不会反复重试）。
      try {
        const _actCid = String(h264.activeCid || '');
        const _actFresh = !!_actCid && (Date.now() - Number(h264.activeAt || 0) < 60000);
        if (m.auto === true && _actFresh && _dpcid && _dpcid !== _actCid) {
          const _reqF = Number(m.fps) || 0, _reqK = Number(m.kbps) || 0;
          const _lower = (_reqF > 0 && _reqF < (H264_FPS || 0)) || (_reqK > 0 && _reqK < (H264_KBPS || 0));
          if (_lower) {
            if (!h264.__pasvLogAt || Date.now() - h264.__pasvLogAt > 60000) {
              h264.__pasvLogAt = Date.now();
              console.log('h264: 忽略被动设备 ' + _dpcid.slice(0, 12) + ' 的自动降档（活跃设备 '
                + _actCid.slice(0, 12) + '，' + Math.round((Date.now() - Number(h264.activeAt || 0)) / 1000) + 's 前还在操作）');
            }
            try {
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
              res.end(JSON.stringify({
                ok: true, skipped: 'passive-viewer',
                width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS,
                activeClient: _actCid,
                why: '另一台设备正在操作，自动档降档不影响正在用的那台'
              }));
            } catch { }
            return;
          }
        }
      } catch { }
      // 2026-11-17（宽度上限 = 设备探测上限·现场实测）：页面有时会请求超出设备真实解码能力的宽度
      // （现场：平板请求 2560x1600，而它的 MediaCodec 在 2560 上 configure 直接被拒 → 解 0 帧黑屏）。
      // 这里以**服务端记着的设备探测结果**(devProfCeiling) 为硬上限，不依赖页面自觉；
      // 探测结果本身由页面每次打开时上报（devCap），所以它是"这台设备的最新真实能力"。
      // 2026-11-17（用户要求：配置不许锁死）：**手动档一律不做宽度封顶**。
      // 这里原来写死 1920（为防"页面要 2560 → 平板解 0 帧黑屏"），但那等于把用户的手动选择锁死。
      // 现在：默认不限制（上限 = 采集宽 CAP_W）；运维要封顶就配 screen.h264.maxWidth，且只作用于自动档；
      // 手动档（auto:false）一律按用户给的来，超出设备能力由客户端自己降档（paWsCapSet），不在这里拦。
      try {
        const __maxW = Number(cfgH264 && cfgH264.maxWidth) || 0;
        if (m.auto === true && __maxW >= 640 && Number(m.width) > __maxW) {
          console.log('h264: 自动档宽度 ' + m.width + ' 超过配置上限 ' + __maxW + ' → 压回');
          m.width = __maxW;
        }
      } catch { }
      try {
        // 只约束自动档：手动档是用户的显式选择，不能被设备记忆压回去（用户要求「不许锁死」）。
        if (m.auto === true && _dpcid && Number(m.width) > 0 && !Number(m.forceW)) {
          const _lim = devProfCeiling(_dpcid);
          if (_lim && Number(_lim.w) > 0 && Number(m.width) > Number(_lim.w)) {
            const _w0 = Number(m.width);
            m.width = Number(_lim.w);
            if (Number(m.fps) > Number(_lim.fps) && Number(_lim.fps) > 0) m.fps = Number(_lim.fps);
            console.log('h264: 请求宽度 ' + _w0 + ' 超过设备探测上限 ' + _lim.w + 'x' + _lim.h + '@' + _lim.fps + ' → 压到 ' + m.width + 'x' + m.h + '（client=' + _dpcid.slice(0, 12) + '）');
          }
        }
      } catch { }
      // 2026-11-16（P0-3 快速通道）：页面明确报告"这次会话一帧都没出"（devFail）。
      // 这是最强证据（客户端亲眼看到没画面），立刻降一档；同一台设备 60 秒内只降一次。
      // 比只靠服务端看门狗（连续两次 8 秒没帧，约 60~75 秒）快得多，用户不用看两轮黑屏。
      if (_dpcid && typeof m.devFail === 'string' && m.devFail) {
        try {
          const p = devProfEntry(_dpcid);
          const nowF = Date.now();
          if (p && (!p.lastStepAt || nowF - Number(p.lastStepAt) > 60000)) {
            p.lastStepAt = nowF;
            p.fails = 0; p.okSince = 0; p.at = nowF;
            p.step = Math.min(DEVPROF_PLAN.length - 1, (Number(p.step) || 0) + 1);
            p.lastStepDownAt = nowF;
            devProfSave();
            const lim = devProfCeiling(_dpcid);
            console.log('[devprof] ' + _dpcid.slice(0, 24) + ' 页面报告无画面（' + String(m.devFail).slice(0, 40) + '）→ 立即降一档'
              + (lim ? ('：' + lim.w + 'x' + lim.h + '@' + lim.fps + ' ' + lim.kbps + 'kbps') : '') + '（页面下次拉档位时生效）');
          }
        } catch { }
      }
      // C 方案：共享主路的设备（不是主路主人）不许改主路档位，否则会把别人的画面改掉。
      // 这里**不能**只看 sessions>0 —— 没有真实会话时（对方刚刷新/刚断开）也会被钻空子改掉主路档位。
      // 只要不是主人就拒绝；主人空闲 20 秒会自动释放（primaryOwnerAlive）。
      // 2026-11-13（双路高危项）：原来只在 m.client 存在时才校验 —— 而页面的 **AUTOQ / 自动降档**
      // 发的是不带 client 的请求，于是弱网里的第二路设备一触发自适应就把主路画质改掉、还重启编码器。
      // 现在：**任何改画质的字段**（fps/kbps/width/qf/ir）都必须带一个"有资格"的 client：
      //   · stream:2 → 必须是这一路的主人（不能改别人的第二路）；
      //   · 其它     → 必须是主路主人。
      // 只带 mon/rect 的采集区域请求维持原样放行（那是"看哪块屏幕"的选择，不涉及画质）。
      const _qcid = String(m.client || '');
      const _qFields = (m.fps !== undefined || m.kbps !== undefined || m.width !== undefined
        || m.qf !== undefined || m.ir !== undefined || m.irMs !== undefined);
      let _qDeny = false;
      if (_qFields) {
        if (Number(m.stream) === 2) {
          // 第二路：别人正占着这一路时，只有这一路的主人能改；空着就放行（页面启动时的自动预设早于分流）
          const _other2 = !!S2.ownerClient && S2.ownerClient !== _qcid;
          if (_other2 && !s2OwnerIsPrimary(_qcid)) _qDeny = true;
        } else if (primaryOwnerAlive() && !s2OwnerIsPrimary(_qcid)) {
          // 主路：只有"确实有主人在看"时才拦非主人的改档。
          // 主路空着时必须放行 —— 页面启动时的自动画质预设比 /h264-stream-pick 更早，
          // 那时候还没有主人，一刀切拦掉会让新会话一直用恢复出来的旧档位。
          _qDeny = true;
        }
      }
      // 2026-11-22：服务端自己发的改档（m.internal，如 autotier 在弱后端上自动降档）不受
      // "必须是主路主人"限制 —— 它不是某台设备在抢档位，而是服务端在给共享主路找能跑满的档。
      if (m.internal === true) { _qDeny = false; }
      if (_qDeny) {
        // 2026-11-11：这条拒绝原来只回 JSON、不写日志，导致用户报"两台画质被强制成同一个"时，
        // 日志里看不出到底是"开关没开"还是"这台设备被分到了共享主路"。现在留一条痕。
        console.log('rtc264: 拒绝改档（不是主路主人 / 或 perSessionQuality 关闭）client=' + (_qcid || '-')
          + ' stream=' + String(m.stream) + ' auto=' + (m.auto === true ? '1' : '0')
          + ' 请求 ' + m.width + 'x' + m.fps + '@' + m.kbps
          + ' 当前主路 ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps'
          + (PER_SESSION_Q ? '' : '（perSessionQuality=false：所有设备共享主路，这是配置行为）'));
        qreply({ ok: true, changed: false, shared: true, width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS,
          message: '当前与他人共享主路画质，这台设备的档位不会影响别人' });
        return;
      }
      // C 方案：带 stream:2 的请求只改第二路，绝不动主路（否则又把第一台设备打断）
      if (Number(m.stream) === 2) {
        // 2026-11-17（平板实测："一点 2560 就反复重连"）：
        // 第二路永远是 **H.264**，而这条请求原来**照单全收**（手动改档不经过设备上限）——
        // 用户点 2560 → 第二路被设成 2560 的 H.264 → 平板解不动（H.264 上限 1920x1200）
        // → 解码报错 → 页面重连 → 又 2560 → 无限循环。
        // 这里按"这台设备的能力上限"（devProfCeiling，来自探测 + 阶梯记忆）压一次，**手动也压**：
        // 硬件吃不下就是吃不下，宁可显示 1920 也不能让它进重连循环。
        let _w2 = Number(m.width), _f2 = Number(m.fps), _k2 = Number(m.kbps);
        let _capped = false;
        try {
          const lim = devProfCeiling(_dpcid);
          if (lim) {
            if (Number.isFinite(_w2) && _w2 > lim.w) { _w2 = lim.w; _capped = true; }
            if (Number.isFinite(_f2) && _f2 > lim.fps) { _f2 = lim.fps; _capped = true; }
            if (Number.isFinite(_k2) && _k2 > lim.kbps) { _k2 = lim.kbps; _capped = true; }
          } else if (Number.isFinite(_w2) && _w2 > 1920) {
            // 没有能力记录时保守一点：第二路不给超过 1920（绝大多数 Android H.264 硬解上限）
            _w2 = 1920; _capped = true;
          }
        } catch { }
        const p = s2ApplyProfile(_w2, _f2, _k2);
        if (_capped) {
          try { console.log('[第二路] 请求超出设备上限，已压到 ' + p.w + 'x' + p.h + '@' + p.fps + '（client=' + String(_dpcid || '-').slice(0, 24) + '）'); } catch { }
        }
        qreply({ ok: true, stream: 2, changed: true, width: p.w, height: p.h, fps: p.fps, kbps: p.kbps, capped: _capped });
        return;
      }
      // 2026-11-17（真机结论）：**主路的手动改档也要受设备能力约束**。
      // 平板点 2560 时：主路手调不受限 → 编码器切 2560 → 平板 HEVC 解不动（worker: dec: Decoding error）
      // → 60 秒内两次回落 → 重连循环。硬件吃不下就是吃不下，宁可压回去并告诉用户。
      // 例外：带 forceW（?forcew= 实验开关）时放行。
      let f = Number(m.fps), k = Number(m.kbps), w = Number(m.width);
      const mon = Number(m.mon);
      let _capPrimary = false;
      try {
        if (Number(m.forceW) < 640) {
          const lim = devProfCeiling(_dpcid);
          if (lim) {
            if (Number.isFinite(w) && w > lim.w) { w = lim.w; _capPrimary = true; }
            if (Number.isFinite(f) && f > lim.fps) { f = lim.fps; _capPrimary = true; }
            if (Number.isFinite(k) && k > lim.kbps) { k = lim.kbps; _capPrimary = true; }
            if (_capPrimary) {
              try { console.log('[device-cap] 主路请求超出设备上限，已压到 ' + lim.w + 'x' + lim.h + '@' + lim.fps + '（client=' + String(_dpcid || '-').slice(0, 24) + '）'); } catch { }
            }
          }
        }
      } catch { }
      // 显示器切换：ddagrab output_idx 要跟着换（裁剪矩形由页面换算成"相对该显示器"的坐标）
      if (Number.isFinite(mon) && mon >= 0 && mon <= 7 && Math.round(mon) !== H264_MON) {
        H264_MON = Math.round(mon);
        H264_NATIVE = false;   // 副屏几何/分辨率不一定和主屏一样，先走缩放路径
      }
      if (m.rect && Number(m.rect.w) > 0) {
        const rr = { x: Number(m.rect.x) || 0, y: Number(m.rect.y) || 0, w: Number(m.rect.w), h: Number(m.rect.h) };
        // 主屏整屏的裁剪等于不裁剪：清掉 rect，保留原生零拷贝/60fps 路径
        if (H264_MON === 0 && rr.x <= 0 && rr.y <= 0 && rr.w >= CAP_W && rr.h >= CAP_H) H264_RECT = null;
        else H264_RECT = rr;
      } else if (m.rect === null) H264_RECT = null;
      if (typeof m.qf === 'boolean' && m.qf !== H264_QF) { H264_QF = m.qf; saveH264QualityFirst(H264_QF); }
      // 2026-11-12（intra-refresh）：渐进式刷新周期（**毫秒**）。0 = 关闭。
      // 故意做成"跟画质一起下发"的字段：页面/命令行调一次就生效并落盘，重启后不掉。
      // 兼容旧调用 ir（单位帧）：按当前帧率换算成毫秒。
      if (m.irMs !== undefined && Number.isFinite(Number(m.irMs))) {
        H264_IR_MS = Math.max(0, Math.min(5000, Math.round(Number(m.irMs))));
      } else if (m.ir !== undefined && Number.isFinite(Number(m.ir))) {
        H264_IR_MS = Math.max(0, Math.min(5000, Math.round(Number(m.ir) / Math.max(10, Number.isFinite(f) ? f : H264_FPS) * 1000)));
      }
      // 2026-11-09：这里也走实验模式的上下限（否则页面调 240fps/100Mbps 会被静默压回 60/40000）。
      if (Number.isFinite(f)) H264_FPS = Math.max(10, Math.min(fpsCap, Math.round(f)));
      if (Number.isFinite(k)) H264_KBPS = Math.max(2000, Math.min(kbpsCap, Math.round(k)));
      // 2026-11-27【F43 手动档热更新】：全手动 / 帧率手选时，改 fps 或 kbps 以前只改内存变量，
      // 编码器还在按旧参数跑（实测：请求 30fps，流一直是 120fps）。这里直接写 stdin 热更新；
      // 宽度变了不在这里处理（分辨率必须重建编码器，交给原有逻辑）。
      try {
        const _onlyFR = (H264_W === _preW) && (H264_FPS !== _preF || H264_KBPS !== _preK);
        if (_onlyFR && h264.proc && h264.proc.stdin && !h264.proc.__mf && !h264.proc.__pre) {
          h264.proc.stdin.write(JSON.stringify({ kbps: H264_KBPS, fps: H264_FPS }) + "\n");
          try { console.log('h264: [hot] 手动档参数热更新 fps ' + _preF + '→' + H264_FPS + ' / kbps ' + _preK + '→' + H264_KBPS + '（不重启）'); } catch { }
        }
      } catch { }
      // 2026-11-10：防"高帧率 + 低码率"把 NVENC 弄崩。
      // 实测 2560x1600@240fps + 30000kbps 时 ffmpeg 直接 exit -8（每帧只有 125 字节码率预算，
      // 编码器拒绝），表现为黑屏、等很久不恢复、日志里反复 "ffmpeg exit 4294967256"。
      // 这里给"每帧至少 900 字节"的码率下限：90fps 约需 65Mbps，240fps 约需 173Mbps；
      // 上调不超过 kbpsCap（实验模式上限），也不会突破用户总预算太多。
      {
        const minPerFrameBytes = 900;
        const needKbps = Math.round(H264_FPS * minPerFrameBytes * 8 / 1000);
        if (H264_KBPS < needKbps) {
          const bumped = Math.min(kbpsCap, needKbps);
          if (bumped > H264_KBPS) {
            H264_KBPS = bumped;
          }
        }
      }
      if (Number.isFinite(w) && w >= 640) {
        // 2026-11-22【两台真机现场 · 共享主路的档位】主路只有一个编码器，多设备吃的是同一路：
        //   现场：平板（2560 屏）在 RTC 上看 2304×1440；手机（1080 屏）一连上就发 auto=1、w=1280
        //   → 主路被压到 1280×800，平板整屏变成放大糊（每帧都在插值）。
        // 规则：**自动请求不得把"多人共享的主路"降下来**（只有唯一观众、或用户显式降档才允许）。
        //   要小档位的设备由页面自己缩放到窗口；需要独立档位的走第二路（S2）。
        const __wantW = evenDown(Math.min(CAP_W, Math.round(w)));
        if (__wantW < H264_W) {
          let __consumers = 0;
          try {
            __consumers = (h264.clients ? h264.clients.size : 0)
              + (rtc264Status.sessions || 0)
              + ((typeof S2 !== 'undefined' && S2 && S2.status && S2.status.sessions) || 0);
          } catch (e) { __consumers = 0; }
          const __explicit = (m.explicitDown === true) || (m.persist === true) || (m.internal === true);
          if (!__explicit && __consumers > 1) {
            try {
              console.log('h264: 保留共享主路 ' + H264_W + 'px（' + __consumers + ' 台在看），忽略自动降宽请求 '
                + __wantW + 'px  client=' + String(m.client || '-').slice(0, 12));
            } catch (e) { }
          } else {
            H264_W = __wantW;
            H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
          }
        } else {
          H264_W = __wantW;
          H264_H = evenDown(Math.max(360, Math.round(H264_W * CAP_H / CAP_W)));
        }
      }
      // 2026-11-10：像素率上限。实测 2560x1600@240fps 时 ffmpeg 反复 exit -8
      // （同样的参数手动输出到 NUL 能连续跑 25 秒以上，差别是实际走 pipe:1 由 Node 解析 fMP4）。
      // 原因是这一路的数据量超出了 Node 解析管道的能力 —— 管道写满后 ffmpeg 写失败就退出。
      // 表现：黑屏、等很久不恢复、日志里连续 "ffmpeg exit 4294967256"。
      // 这里按像素率封顶（约 2560x1600x120 ≈ 4.9 亿像素/秒，实测该档位稳定），
      // 超出就降帧率，并记日志。
      {
        const PIXEL_BUDGET = 492000000;
        const px = H264_W * H264_H;
        if (px > 0 && H264_FPS * px > PIXEL_BUDGET) {
          const rawMax = Math.max(10, Math.floor(PIXEL_BUDGET / px));
          // 2026-11-10：降档必须对齐页面的标准档位（30/60/90/120/240）。
          // 原来直接取 rawMax —— 例如 1920x1200 算出 213，而 <select> 里没有 213 这个 option，
          // 页面拿到 213 后 fpsSel.value 匹配不到任何项，下拉框就显示成空白。
          const STEPS = [30, 60, 90, 120, 240];
          let maxFps = 10;
          for (const st of STEPS) { if (st <= rawMax) maxFps = st; }
          if (maxFps < H264_FPS) {
            try { console.log('[guard] 像素率超限 ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' -> 降到 ' + maxFps + 'fps（原始上限 ' + rawMax + '）'); } catch (e) { }
            try { H264_FPS_CLAMP = { from: H264_FPS, to: maxFps, px: px, budget: PIXEL_BUDGET, w: H264_W, h: H264_H, why: '像素率上限' }; } catch (e) { }
            H264_FPS = maxFps;
          }
        }
      }
      // 宽屏高分辨率下 60fps 容易超出解码器等级/带宽能力：>1920 宽时自动降到 30fps
      // （按**即将生效的**宽度判断原生路径，否则从 1920 调到 2560 会被误降成 30fps）
      const willNative = H264_W >= CAP_W && H264_W >= 2560 && H264_MON === 0 && !H264_RECT;
      // 2026-11-10（1.0.21）：这条保护原来按"自用/发布"分流，现在改成按**设备审查**的结果：
      // 只有被判定为 basic/fallback 的弱机器才降 30fps；good 的设备（硬件编码可用）
      // 和自用版一样不受这条限制。原生零拷贝路径本来就能跑 2560@60。
      if (DEVICE.level >= 1 && !willNative && H264_W > 1920 && H264_FPS > 30) H264_FPS = 30;
      // 2026-11-10 修：这里原来只看宽度，不看启动时的零拷贝能力探测结果 ——
      // 于是每次把宽度调到 2560（选"超清"）都会重新打开零拷贝路径，而这台机器上它
      // 必定 -40 秒退 2 次才回退，白等 2~4 秒黑屏、期间断帧还会把手机的 WebCodecs 接收端拖死。
      H264_NATIVE = H264_ZEROCOPY && H264_W >= CAP_W && H264_W >= 2560 && H264_MON === 0;    // 原生路径只对主屏生效
      if (H264_RECT) H264_NATIVE = false;   // 选了窗口/局部区域时必须走裁剪滤镜
      // 重启编码器让新参数生效。RTC264 会话没有 WS 观众，也必须重启，
      // 否则调码率后编码器停着不回来（以前只在有 WS 观众时重启）。
      // 2026-11-10：但**只有参数真的变了才重启** —— 幂等。两台设备各自下发画质时，
      // 后一台如果只是"重复告诉服务端它已经是这个档位"，就不该再打断前一台的画面。
      const __after = {
        w: H264_W, h: H264_H, fps: H264_FPS, kbps: H264_KBPS, qf: H264_QF, ir: H264_IR_MS,
        mon: H264_MON, rect: JSON.stringify(H264_RECT || null), native: H264_NATIVE
      };
      let __diff = [];
      for (const kk of Object.keys(__before)) { if (__before[kk] !== __after[kk]) __diff.push(kk); }
      const __same = (__diff.length === 0);
      // 2026-11-17（换档不断流 P0-C 第一刀）：**自动档只改码率目标**时不再重建编码器。
      // 为什么：VBR 下实际码率由内容决定，目标只影响 maxrate/质量上限；而 ffmpeg CLI 没法在线改目标，
      // 重建一次就断 1~2 秒。AUTOQ / 自动降码率每隔几十秒就调一次 kbps —— 以前每次都打断画面。
      // 现在：目标记下来（下次自然重启时生效），画面完全不中断。
      // ⚠ 用户**手动**改码率仍然重建（他要的是"我设 8M 就现在生效"，不能拖到下次重启）。
      // 真正需要重建的另外几项：分辨率 / 帧率 / codec / 采集区域（mon/rect）/ qf / intra-refresh。
      const __onlyKbps = (__diff.length === 1 && __diff[0] === 'kbps' && m.auto === true);
      let __nativeHot = false;   // 原生编码器热更新（真正不重启）
      // 2026-11-12（透明化）：记录/清除"自动降档"。
      // auto:true = 页面自己做的临时调整（记录 from→to 供页面解释）；
      // 用户显式下发（不带 auto）**无论帧率有没有变**都清空记录 —— 否则"手动 120→90"
      // 这条旧记录会一直挂着，用户点了"全手动 120"仍显示被降过档。
      try {
        if (m.auto === true) {
          if (Number(__before.fps) !== Number(H264_FPS)) H264_AUTO = { at: Date.now(), from: Math.round(Number(__before.fps) || 0), to: Math.round(H264_FPS) || 0 };
        } else {
          H264_AUTO = { at: 0, from: 0, to: 0 };
        }
      } catch (e) { }
      try {
        if (!__same && !__onlyKbps) console.log('h264: 画质变更 ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps  client=' + String(m.client || '-') + ' stream=' + String(m.stream || 1) + ' auto=' + (m.auto === true));
        else if (__onlyKbps) console.log('h264: 码率目标 ' + H264_KBPS + 'kbps（VBR 内容自适应，不重建编码器；下次重启生效）  client=' + String(m.client || '-') + ' auto=' + (m.auto === true));
      } catch { }
      if (__same) {
        try { console.log('h264: 画质未变化，跳过重启（' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps）'); } catch (e) { }
      } else if (h264.proc && h264.proc.__native && !h264.proc.__mf && __diff.every(function (d) { return d === 'kbps' || d === 'fps'; })) {
        // 2026-11-20：mf-dual **不支持**运行中改码率/帧率（它的 ws 模式只认 {"key":1} 强制 IDR）
        // → 不让它走"热更新"这条路，落到下面的重启分支（重启时用新参数起，效果是准的）。
        // 2026-11-17（N3 换档不重启）：原生编码器支持热更新 —— 码率/帧率变化不用重启，
        // 画面完全不中断（换档中断从 523~1000ms 变成 0ms）。分辨率变化仍走下面的重启分支。
        try {
          h264.proc.stdin.write(JSON.stringify({ kbps: H264_KBPS, fps: H264_FPS }) + '\n');
          __nativeHot = true;
          console.log('h264: [native] 热更新 kbps=' + H264_KBPS + ' fps=' + H264_FPS + '（不重启）');
        } catch (e) {
          console.log('h264: [native] 热更新失败，改为重启：' + String(e && e.message || e));
          h264.restartAt = Date.now();
          h264.restartWhy = '画质变更 ' + (__diff.join(',') || '');
          try { h264.proc.kill(); } catch { }
          h264.proc = null; h264.initInfo = null;
          if (h264AnyViewer()) h264Ensure();
        }
      } else if (__onlyKbps) {
        // 只改码率目标：不 kill 编码器（画面不中断）。目标值已在上面存进 H264_KBPS/H264_REQ。
        h264.pendingKbps = H264_KBPS;
      } else {
        // 2026-11-17（②计量）：记下切档起点；重建后首帧回来时打 [switch] 中断时长
        h264.restartAt = Date.now();
        h264.restartWhy = '画质变更 ' + (__diff.join(',') || '');
        // 2026-11-17（切档中断 <1s）：原来是固定 setTimeout(…, 300) 等旧进程退干净 ——
        // 实测中断 1008~1125ms，卡在 1 秒线上。改成**一收到旧进程 exit 就立刻拉新的**
        // （旧进程一般 50~150ms 就退），省掉这段固定等待。
        const _oldProc = h264.proc;
        if (_oldProc) {
          try { _oldProc.once('exit', () => { if (!h264.proc && h264AnyViewer()) h264Ensure(); }); } catch { }
          try { _oldProc.kill(); } catch { }
          h264.proc = null;
        } else if (h264AnyViewer()) {
          h264Ensure();
        }
        h264.initInfo = null; h264.pending = Buffer.alloc(0); h264.tsUs = 0;
      }
      // 2026-11-10：设备审查兜底 —— 手调也不能超过这台机器能承受的上限（只降不升）
      try { deviceApplyCaps(); } catch { }
      // 2026-11-10：把最终生效的画质落盘（当前生效值 = 用户/页面最后的选择，含设备审查封顶的结果）。
      // 起因（线上实测）：服务一重启，H264_FPS/KBPS 就从 product.config.json 重读回默认（90fps/50Mbps），
      // 而手机端只能解 ~30fps —— 每次升级/部署/崩溃自愈都会把客户重新喂爆，队列堆积、反复冻。
      // 落盘后启动时优先恢复上次生效值，默认值只在从来没有调过画质时使用。
      // 但页面"自动降档"发来的请求带 auto:true —— 那种临时降档**不能落盘**（否则一次瞬时卡顿
      // 会被永久记住，把客户冤枉地压成低画质；实测这台手机单独跑 121fps/54Mbps 完全正常）。
      // 用户显式选择 → 记进 H264_REQ（落盘用它）；设备审查只压生效值，不动这里
      try {
        if (m.auto !== true) {
          if (Number.isFinite(f)) H264_REQ.fps = Math.round(f);
          if (Number.isFinite(k)) H264_REQ.kbps = Math.round(k);
          if (Number.isFinite(w) && w >= 640) H264_REQ.width = Math.round(w);
        }
      } catch { }
      try { if (m.auto !== true) saveH264QualityState(); } catch { }
      qreply({ ok: true, changed: !__same, restart: !(__same || __onlyKbps || __nativeHot), capped: _capPrimary, fallbackCap: H264_FB_CAP, hot: __nativeHot, fpsCapped: H264_FPS_CLAMP ? true : false, fpsCapFrom: H264_FPS_CLAMP ? H264_FPS_CLAMP.from : 0, fpsCapTo: H264_FPS_CLAMP ? H264_FPS_CLAMP.to : 0, width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS, qf: H264_QF, irMs: H264_IR_MS, ir: H264_IR_MS, mon: H264_MON,
        // 2026-11-16（P0-3）：把这台设备的最新上限一起回给页面（页面据此更新徽标/下次起步档）。
        prof: (function () { try { return devProfCeiling(_dpcid); } catch { return null; } })(),
        ui: { track: H264_UI_TRACK },
        device: { level: DEVICE.level, name: DEVICE.name, caps: DEVICE.caps, since: DEVICE.at, notes: DEVICE.notes } });
    });
    return;
  }
  // 2026-11-10：手机端 WebCodecs 接收端自报健康度。
  // 为什么需要：花屏/冻屏这类问题只有手机端能看到真相（__wc264.stats），
  // 而安卓 Chrome 的 console 不好取。页面每 30 秒 POST 一次，这里压成一行写进 screen-server.log，
  // 出问题时直接 grep `[wc264-diag]` 就能看到手机那边的 rtp/decoded/dropped/cfg/spsChanges/gaps。
  // 只记数字和尺寸，不记画面内容、不记密钥。
  // 2026-11-14（P4 服务端兜底）：客户端切后台时 Android WebView 会把 JS 冻结，
  // 页面里 120 秒的 setTimeout、以及原生到点后 evaluateJavascript 调的停流，实测**两条路都不触发**。
  // 所以计时放服务端：客户端进后台那一瞬报 {bg:1,sid}，这里起计时；到点还没等到 {bg:0} 就调侧车 /close。
  // 超时可用环境变量 PA_BG_STOP_MS 覆盖（测试时调成 15 秒，不用真等两分钟）。
  const PA_BG_STOP_MS = Math.max(5000, Number(process.env.PA_BG_STOP_MS || 120000));
  const __paBgTimers = globalThis.__paBgTimers || (globalThis.__paBgTimers = new Map());   // sid -> {timer, at, stream}
  function paBgArm(sid, stream) {
    if (!sid) return;
    try {
      const cur = __paBgTimers.get(sid);
      if (cur && cur.timer) clearTimeout(cur.timer);
      const timer = setTimeout(() => {
        try {
          __paBgTimers.delete(sid);
          console.log('[rtc264-stop] 原因=bg-server-' + Math.round(PA_BG_STOP_MS / 1000) + 's sid=' + sid + ' stream=' + stream);
          const port = stream === 2 ? S2_PORT : RTC264_PORT;
          try {
            fetch('http://127.0.0.1:' + port + '/close', {
              method: 'POST', headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sid: sid }), signal: AbortSignal.timeout(2000)
            }).catch(() => { });
          } catch (e) { }
        } catch (e) { }
      }, PA_BG_STOP_MS);
      if (timer.unref) timer.unref();
      __paBgTimers.set(sid, { timer: timer, at: Date.now(), stream: stream });
      console.log('[bg] 进后台 sid=' + sid + ' stream=' + stream + '，' + Math.round(PA_BG_STOP_MS / 1000) + ' 秒内不回前台就断流');
    } catch (e) { }
  }
  function paBgClear(sid) {
    try {
      if (sid && __paBgTimers.has(sid)) {
        const c = __paBgTimers.get(sid);
        if (c.timer) clearTimeout(c.timer);
        __paBgTimers.delete(sid);
        console.log('[bg] 回前台，取消计时 sid=' + sid);
        return;
      }
      for (const kv of __paBgTimers) { if (kv[1] && kv[1].timer) clearTimeout(kv[1].timer); }
      __paBgTimers.clear();
    } catch (e) { }
  }

  // 2026-11-14（P4 兜底二 · 心跳）：客户端进后台那一瞬的 {bg:1} 如果正好因为网络抖动丢了，
  // 上面的计时器根本不会启动 → 又变成"关了还在传"。这里用页面本来就有的 30 秒 [wc264-diag]
  // 当心跳：某个会话超过 PA_DIAG_TIMEOUT_MS 没有任何 diag → 认为客户端已经冻死/断了 → 主动关会话。
  // 正常观看时 30 秒一条，绝不会误杀（默认 180 秒 = 连续丢 6 条才触发）。
  // ⚠ 这段代码在 **HTTP 请求处理函数**里（每个请求都会执行一遍），所以状态必须挂 globalThis
  // 并做一次初始化守卫：否则每个请求都 new 一个 Map / 建一个 setInterval，
  // 心跳记录永远对不上号，长时间运行还会不断堆积定时器（2026-11-14 实测踩到）。
  const PA_DIAG_TIMEOUT_MS = Math.max(60000, Number(process.env.PA_DIAG_TIMEOUT_MS || 180000));
  const __paLastDiag = globalThis.__paLastDiag || (globalThis.__paLastDiag = new Map());   // sid -> 最后一条 diag 的时间
  if (!globalThis.__paDiagSweep) globalThis.__paDiagSweep = setInterval(() => {
    try {
      const now = Date.now();
      for (const kv of __paLastDiag) {
        const sid = kv[0], ts = kv[1];
        if (now - ts < PA_DIAG_TIMEOUT_MS) continue;
        __paLastDiag.delete(sid);
        console.log('[rtc264-stop] 原因=diag-timeout-' + Math.round(PA_DIAG_TIMEOUT_MS / 1000) + 's sid=' + sid);
        try {
          fetch('http://127.0.0.1:' + RTC264_PORT + '/close', {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sid: sid }), signal: AbortSignal.timeout(2000)
          }).catch(() => { });
        } catch (e) { }
      }
    } catch (e) { }
  }, 30000);
  if (globalThis.__paDiagSweep.unref) globalThis.__paDiagSweep.unref();
  if (url.pathname === '/wc264-diag') {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    let b = '';
    // 2026-11-13：原来是 2048 字节 —— 现在 diag body 里有 hevc/分账/ua/stallGaps，很容易超，
    // 实测 2579B 的 POST 会被 req.destroy() 直接断连接、一行日志都不留（诊断全丢）。
    // 放到 8KB（远大于正常 body，仍能挡住恶意大包）。
    req.on('data', (c) => { b += c; if (b.length > 8192) req.destroy(); });
    req.on('end', () => {
      try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end('{"ok":true}'); } catch { }
      const n = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v)) : 0);
      let m = {};
      try { m = JSON.parse(b || '{}'); } catch { }
      // 2026-11-27【F43】：记下请求前的运行参数 —— 用来判断"这次只改了帧率/码率"还是"改了宽度"。
      const _preW = H264_W, _preF = H264_FPS, _preK = H264_KBPS;

      // 2026-11-27【F42】：按维度的自动标记必须在这里（body 一解析完）就读 ——
      // 原来写在 [auto-up] 块里，而那个块只有"当前已经是全自动"才进，
      // 于是「帧率自动 / 码率自动」这类 auto:false 的请求永远读不到自己的标记，
      // 实测被标成"全手动"，"全手动"又被标成"全自动"（自锁）。
      try {
        if (m && (typeof m.autoFps === "boolean" || typeof m.autoKbps === "boolean")) {
          if (typeof m.autoFps === "boolean") H264_AUTO_FPS = !!m.autoFps;
          if (typeof m.autoKbps === "boolean") H264_AUTO_KBPS = !!m.autoKbps;
          H264_MODE_AUTO = (!!H264_AUTO_FPS && !!H264_AUTO_KBPS);
          h264.autoFlagsAt = Date.now();
          const _dimTag = String(!!H264_AUTO_FPS) + String(!!H264_AUTO_KBPS);
          if (h264.__dimLog !== _dimTag) {
            h264.__dimLog = _dimTag;
            const _name = H264_MODE_AUTO ? "全自动" : (H264_AUTO_FPS ? "帧率自动" : (H264_AUTO_KBPS ? "码率自动" : "全手动"));
            try { console.log("h264: [mode] 维度标记 autoFps=" + (H264_AUTO_FPS ? 1 : 0) + " autoKbps=" + (H264_AUTO_KBPS ? 1 : 0) + " → " + _name); } catch { }
          }
        }
      } catch { }
      // 2026-11-14（P4 服务端兜底）：客户端切后台时 Android WebView 会把 JS 冻结，
      // 页面里 120 秒的 setTimeout、以及原生到点后 evaluateJavascript 调的停流，实测**两条路都不触发**
      // （真机验证：page-bg-120s / app-bg-120s 各 0 次，而客户端后台期间 diag 直接停了）。
      // 所以改成：客户端进后台那一瞬上报 {bg:1,sid}（这时 JS 还能跑），由**服务端**计时；
      // 到点还没等到 {bg:0} 就主动关掉这个会话（侧车 /close），编码器随之停。
      try {
        if (m && (m.bg === 0 || m.bg === 1 || m.bg === '0' || m.bg === '1')) {
          const _sid = String(m.sid || '');
          const _stream = Number(m.stream) === 2 ? 2 : 1;
          if (String(m.bg) === '1') paBgArm(_sid, _stream); else paBgClear(_sid);
        }
      } catch (e) { }
      // 2026-11-14（P4 兜底二）：周期 diag 兼作心跳。只有**带 stats 的正常 diag** 才刷新，
      // 纯 {bg} 上报不刷（否则"进后台报一次 bg"会被当成还活着）。
      try {
        const _dsid = String(m.sid || '');
        if (_dsid && m.stats) __paLastDiag.set(_dsid, Date.now());
      } catch (e) { }
      // 2026-11-11：页面每次主动关掉 PeerConnection 都会上报原因。
      // 侧车日志只能看到 pc-closed，看不到是谁/为什么触发 —— 查"每 30 秒重连"时
      // 只能靠猜。现在这里直接记一条，一眼定位。
      if (m && m.stop) {
        try { console.log('[rtc264-stop] 原因=' + String(m.stop).slice(0, 180)); } catch { }
        return;
      }
      // 2026-11-17：WS+HEVC 通道的**失败原因**上报（页面在 init 配置失败 / 5 秒无 init / 连续解码错
      // 各发一次）。平板不能开 devtools，没有这条的话下次只能看到"回落了 H.264"却不知为何。
      if (m && typeof m.wsFail === 'string' && m.wsFail.length > 0) {
        try {
          const hc = (m.hevcCap && typeof m.hevcCap === 'object') ? m.hevcCap : {};
          const dc = (m.devCap && typeof m.devCap === 'object') ? m.devCap : null;
          const dm = (dc && dc.max) ? dc.max : null;
          console.log('[ws-fail] 原因=' + String(m.wsFail).slice(0, 160)
            + ' codec=' + String(m.codec || '-')
            + ' hevc=wc' + n(hc.wc) + '/hw' + n(hc.hw) + '/rtp' + n(hc.rtp)
            + ' devcap=' + (dm ? (dm.w + 'x' + dm.h + '@' + dm.f) : (dc ? '-' : '?'))
            + ' ua=' + String(m.ua || '').slice(0, 80));
        } catch { }
        return;
      }
      // 2026-11-17（更可靠的取证）：页面**打开就上报**的能力矩阵，不需要有画面会话。
      // 之前平板的能力只在周期 [wc264-diag] 里带出来，必须真的连上看画面才看得到；
      // 现在只要页面被打开过，这里就有一行 [devcap]，排障不用再等设备配合。
      if (m && m.devCapOnly === 1 && m.devCap && typeof m.devCap === 'object') {
        try {
          const d = m.devCap || {};
          const fmt = (x) => x ? (x.w + 'x' + x.h + '@' + x.f) : '-';
          console.log('[devcap] maxAvc=' + fmt(d.maxAvc) + ' maxHevc=' + fmt(d.maxHevc) + ' 有效=' + fmt(d.max)
            + ' hz=' + n(d.hz) + ' mem=' + n(d.mem) + ' n=' + n(d.n) + (d.why ? (' why=' + String(d.why)) : '')
            + ' ua=' + String(m.ua || '').slice(0, 80));
        } catch { }
        return;
      }
      // 2026-11-13：HEVC 回落上报（hevcToH264 发的是一条小报文 {hevcFallback, hevcCap}）。
      // ⚠ 判定必须收紧：**周期性 diag 的 body 里也有 hevcFallback 字段（值为空串）**，
      // 一开始只判 `!== undefined` 把周期 diag 全劫持成 fallback 行（还打出 wc0/hw0 的假能力），
      // 真正的 [wc264-diag] 反而一条都不打了。所以要求：非空字符串 + 没有 stats 字段。
      if (m && typeof m.hevcFallback === 'string' && m.hevcFallback.length > 0 && !m.stats) {
        try {
          const c = (m.hevcCap && typeof m.hevcCap === 'object') ? m.hevcCap : {};
          console.log('[hevc-fallback] 原因=' + String(m.hevcFallback).slice(0, 160)
            + ' 能力=wc' + n(c.wc) + '/hw' + n(c.hw) + '/main10' + n(c.main10) + '/rtp' + n(c.rtp) + '/done' + n(c.done)
            + ' ua=' + String(req.headers['user-agent'] || '-').slice(0, 90));
        } catch { }
        return;
      }
      const s = (m.stats && typeof m.stats === 'object') ? m.stats : {};
      try {
        console.log('[wc264-diag] on=' + (m.on ? 1 : 0) + ' hw=' + String(m.hw || '-')
          // 2026-11-17：ws=1 表示这条是 WebSocket+WebCodecs 通道（不是 WebRTC）的自报；
          // codec 是**这次实际在解**的编码（平板走 WS+HEVC 时这里应该是 hevc）。
          + ' ws=' + n(m.ws) + ' codec=' + String(m.codec || '-')
          + ' rtp=' + n(s.rtp) + ' dec=' + n(s.decoded) + ' drop=' + n(s.dropped)
          + ' cfg=' + n(s.cfg) + ' sps=' + n(s.spsChanges) + ' q=' + n(s.queue) + ' ovf=' + n(s.overflowWaits)
          + ' gaps=' + (n(s.gaps)) + ' ts=' + n(s.tsEma)
          // 2026-11-11：帧到达节奏（画面"间断感"的量化）。单位 ms。
          // avg≈1000/fps 才正常；p90/max 明显偏大 + under 多 = 帧成簇到达（会看到顿一下）。
          + ' cad=' + n(s.arrN) + '个 avg=' + (Math.round((s.arrAvg || 0) * 10) / 10)
          + ' p90=' + (Math.round((s.arrP90 || 0) * 10) / 10)
          + ' max=' + (Math.round((s.arrMax || 0) * 10) / 10)
          + ' over=' + n(s.arrOver) + ' under=' + n(s.arrUnder)
          + ' lost=' + n(m.lost) + ' pli=' + n(m.pli)
          + ' canvas=' + n(m.cw) + 'x' + n(m.ch) + ' vid=' + n(m.vw) + 'x' + n(m.vh)
          // 2026-11-17（音质）：手机端音频缓冲水位(ms)/欠载/微调/硬丢/收到的块数
          + ' pcm=' + JSON.stringify(m.pcm || null)
          // 2026-11-17：WS 路径（useTrack）下 canvas/vid 可能为 0，靠 init 宣告的 stream 尺寸取证
          + ' stream=' + n(m.sw) + 'x' + n(m.sh)
          + ' tdb=' + String(m.tdb || '-')
          + ' fps=' + n(m.fps) + ' mbps=' + n(m.mbps) + ' buf=' + n(m.buf) + 'ms'
          // 2026-11-17（真机调优）：disp=**真正画到屏上的帧率**（rVFC）、渲染路径（track=MediaStreamTrackGenerator→<video>
          // / canvas=rAF 自绘）、gap=丢帧护栏触发次数、pv=设备上的页面版本。
          // fps 与 disp 一起看才知道丢帧在解码还是呈现（实测平板解码 87 / 呈现 72.8）。
          + ' disp=' + (Math.round((Number(m.dispFps) || 0) * 10) / 10)
          + ' ' + (m.useTrack ? 'track' : 'canvas') + ' gap=' + n(m.gapN) + ' pv=' + String(m.pv || '-')
          + ' mmj=' + JSON.stringify(m.mmj || null)
          // 2026-11-22 深夜：滚轮诊断（页面收到几次/发出几次/最后一次 deltaY+deltaMode/控制关丢弃次数/控制状态）
          + ' wh=' + JSON.stringify(m.wh || null)
          + ' lt=' + JSON.stringify(m.lt || null)
          // 2026-11-17（延迟测量）：lat=帧到达→上屏（解码+合成）；rtt=输入通道 ping/pong 往返。
          // 2026-11-23：rtt 不再只写日志 —— 存下来给"高延迟链路"用（缓冲水位压小，优先跟手）。
          + (function () {
            try {
              if (m.rtt && Number(m.rtt.p50) > 0) {
                h264.clientRtt = Number(m.rtt.p50);
                h264.clientRttAt = Date.now();
              }
            } catch { }
            return '';
          })()
          + ' lat=' + (m.lat ? ((Math.round(m.lat.p50 * 10) / 10) + '/' + (Math.round(m.lat.p90 * 10) / 10) + 'ms') : '-')
          + ' rtt=' + (m.rtt ? ((Math.round(m.rtt.p50 * 10) / 10) + 'ms') : '-')
          // 2026-11-11：手机端刷新节奏 vs 呈现节奏。判断"解码 120 只画 60"归谁。
          + ' raf=' + n(m.raf) + 'Hz 解=' + (Math.round((Number(m.decHz) || 0) * 10) / 10)
          + ' 画=' + (Math.round((Number(m.drawnHz) || 0) * 10) / 10)
          + ' dpr=' + String(m.dpr || '') + ' 屏=' + String(m.scr || '')
          + ' 画耗=' + (Math.round((Number(m.drawMs) || 0) * 100) / 100) + 'ms'
          // 2026-11-11：全屏状态 / WebCodecs 是否启用 / <video> 自己解出的帧率
          + ' 全屏=' + (m.fs ? 1 : 0) + ' wc=' + (m.wc ? 1 : 0) + ' vid=' + (Math.round((Number(m.vidFps) || 0) * 10) / 10)
          // 2026-11-12：WebCodecs 可用性细分（WebView 里 wc=0 时到底缺哪个）
          + ' tf=' + n(m.tf) + ' vd=' + n(m.vd) + ' stalls=' + n(m.stalls) + ' 雪崩=' + n(m.avalanches) + ' 停摆间隔=' + String(m.stallGaps || '') + ' 跟手=' + String(m.touchVis || '')
          // 2026-11-12（傍晚）：节流/断流与真停摆分开报（压测时据"节流/隐藏"判断样本是否有效）
          + ' 节流=' + n(m.thr) + ' 隐藏=' + n(m.hid) + ' 断流长=' + n(m.starveLong) + ' 节流间隙=' + n(m.thrGaps)
          // 2026-11-12：HEVC 能力（手机端探测结果）
          + ' hevc=' + ((function (h) { return h ? (n(h.wc) + '/' + n(h.hw) + '/' + n(h.main10) + '/' + n(h.rtp) + (n(h.done) ? '' : '?') + (n(h.err) ? ('/e' + n(h.err)) : '')) : '?'; })(m.hevc || m.hevcCap))
          // 2026-11-12：呈现循环分账（查"解码 120 只画 95"时帧去哪了）
          + ' 分账=' + (m.pq ? ('tick=' + n(m.pq.tick) + ' 未到点=' + n(m.pq.nd) + ' 空拍=' + n(m.pq.sv)
            + ' 抽帧=' + n(m.pq.sk) + ' 超限=' + n(m.pq.cap) + ' drew=' + n(m.pq.drew) + ' arr=' + n(m.pq.arr)
            + ' per=' + (Math.round(Number(m.pq.perUs) / 10) / 100) + 'ms boost=' + n(m.pq.boost)) : '-')
          + ' fs试=' + n(m.fsTries) + (m.fsErr ? (' fs错=' + String(m.fsErr)) : '')
          // 2026-11-16（P0-1/P0-3）：终端解码能力 + 服务端给它的档位上限。
          // 排查"平板为什么自己降档"先看这条：devcap 是平台自称能力，devprof 是（可能已被
          // 阶梯降级压过的）实际上限，/sN 里的 N 就是降了几档。
          + ' devcap=' + (function () {
            var d = m.devCap || null;
            if (!d || !d.done) return '?';
            var mx = d.max || {};
            return String(mx.w || '?') + 'x' + String(mx.h || '?') + '@' + String(mx.f || '?')
              + ' hz=' + n(d.hz) + ' mem=' + n(d.mem) + '/n' + n(d.n) + (d.why ? ('/' + String(d.why).slice(0, 12)) : '');
          })()
          + ' devprof=' + (function () {
            try {
              var cid = String(m.client || LAST_WATCH.client || '');
              if (!cid) return '-';
              var lim = devProfCeiling(cid);
              return lim ? (lim.w + 'x' + lim.h + '@' + lim.fps + '/s' + lim.step) : '-';
            } catch (e) { return '-'; }
          })()
          + ' err=' + String(m.err || '').slice(0, 160)
          + ' ua=' + String(m.ua || '').slice(0, 90));
      } catch { }
    });
    return;
  }
  // 2026-11-10（1.0.21）：设备审查结果（给页面显示"这台电脑能跑多高"、给售后排查用）。
  // 只读快照，不触发重新探测；需要重新探测就重启服务（或带 ?refresh=1，内部限速 60 秒一次）。
  if (url.pathname === '/device-check') {
    let refreshed = false;
    if (url.searchParams.get('refresh') === '1' && Date.now() - DEVICE.at > 60000) {
      try { deviceAudit(); refreshed = true; } catch { }
    }
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      done: DEVICE.done,
      refreshed: refreshed,
      level: DEVICE.level,
      name: DEVICE.name,
      caps: DEVICE.caps,
      probes: DEVICE.probes,
      notes: DEVICE.notes,
      at: DEVICE.at,
      // 被审查压低之前的原值（null = 没压过；出帧自愈后会清空）
      clamped: DEVICE.clamped,
      // 当前实际生效的参数（可能已经被设备上限压过）
      applied: { width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS },
      ceilings: { fps: fpsCap, kbps: kbpsCap, width: CAP_W }
    }));
    return;
  }
  // 息屏 v2：纯黑遮罩 + 背光 0 + 保持型
  if (url.pathname === '/screen/sleep' && req.method === 'POST') {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2048) req.destroy(); });
    req.on('end', () => {
      let m = {}; try { m = JSON.parse(b || '{}'); } catch { }
      screenSleep(m.sid || 'sleep').then((r) => {
        try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(r)); } catch { }
      });
    });
    return;
  }
  if (url.pathname === '/screen/wake' && req.method === 'POST') {
    screenWake('手机恢复').then((r) => {
      try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(r)); } catch { }
    });
    return;
  }
  // 真息屏（背光 0，抓屏不受影响）
  if (url.pathname === '/screen/off' && req.method === 'POST') {
    screenOff().then((r) => {
      try { res.writeHead(r.ok ? 200 : 500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(r)); } catch { }
    });
    return;
  }
  if (url.pathname === '/screen/on' && req.method === 'POST') {
    // 安全兜底：老页面（缓存没更新）点"恢复亮屏"调的是 /screen/on —— 这里一并撤掉遮罩，
    // 否则会只剩"背光回来了但屏幕还被黑窗盖着"的怪状态。
    screenWake('手机恢复(/screen/on)').then((r) => {
      try { res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(r)); } catch { }
    });
    return;
  }
  if (url.pathname === '/screen/state') {
    psBrightnessGet().then((cur) => {
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, sleeping: sleepStateGet() || !!privacy.proc, cover: !!privacy.proc, off: backlightOff, brightness: cur, saved: backlightSaved, supported: cur >= 0 }));
      } catch { }
    });
    return;
  }
  if (url.pathname === '/h264-streams') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      primary: { port: RTC264_PORT, sessions: rtc264Status.sessions, fps: H264_FPS, width: H264_W, kbps: H264_KBPS, proc: !!h264.proc },
      second: { on: !!S2.side, port: S2_PORT, profile: S2.profile, sessions: S2.status.sessions, framesIn: S2.status.framesIn, proc: !!S2.proc, frames: S2.frames, lastError: S2.lastError }
    }));
    return;
  }
  if (url.pathname === '/h264-status') {
    // 2026-11-08 修：冷却期结束后必须允许重试。原来 capable=false 会一直挂着，
    // 页面看到 false 就永远不启动清晰模式（死锁：只有出帧才会变 true）。
    if (H264_CAPABLE === false && !h264TemporarilyUnavailable()) { H264_CAPABLE = null; H264_REASON = ''; H264_REASON_RAW = ''; }
    // 2026-11-20：编码后端（nvenc/mf/ffmpeg）+ mf 不可用原因，先算出来再拼 JSON
    let __encBackend = 'ffmpeg', __mfWhy = '';
    // 2026-11-21：页面来问状态时顺手让探测保持新鲜（异步，不阻塞）。显示模式切换后
    // 最多一个轮询周期就能看到正确结论。
    try { h264NvencProbe(true); } catch { }
    try { __encBackend = h264EncBackend(); __mfWhy = h264MfWhy(); } catch { }
    // 页面用它决定「清晰模式走 H.264 还是回落 MJPEG」
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      ok: true,
      enabled: H264_ENABLED,
      capable: H264_CAPABLE,
      reason: H264_REASON,
      // 2026-11-23：页面版本（自检用它对比"页面是不是旧缓存"）
      pv: PAGE_VER,
      // 2026-11-23【IPv6 视角】：被控端有没有公网 IPv6（几毫秒网卡读取，不用等 netcheck 的 20 秒）
      ipv6: (function () { try { return localPublicIpv6(); } catch { return ''; } })(),
      // 2026-11-24【网络归因】：两端各自的家中继 + 当前是直连还是中继。
      // 用户/售后最常问的两句"我有没有 IPv6""为什么电脑和手机走的不是同一个中继"，看这一段。
      netDiag: {
        ipv6: (function () { try { return localPublicIpv6() || ''; } catch { return ''; } })(),
        selfDerp: PEER_LINK.selfDerp || '',
        selfDerpCity: PEER_LINK.selfDerpCity || '',
        peerRelay: PEER_LINK.peerRelay || '',
        peerDirect: PEER_LINK.peerDirect === true,
        peerHost: PEER_LINK.peerHost || '',
        peerAddrCount: Number(PEER_LINK.peerAddrCount) || 0,
        peerCurAddr: PEER_LINK.peerCurAddr || '',
        kind: PEER_LINK.kind || '',
      },
      // 2026-11-23【超级兜底】：最近一次自动降档的时间（页面据此提示"你的设置超限，已自动降到 X"）
      rescueAt: h264RescueAt || 0,
      // 2026-11-23：原始错误（英文 ffmpeg 输出）单独给，页面不再直接展示，只给诊断用
      reasonRaw: H264_REASON_RAW,
      retryInMs: Math.max(0, H264_DISABLED_UNTIL - Date.now()),
      // 2026-11-20：encoder 现在报"**实际在用的编码后端**"：nvenc（自研零拷贝）/ mf（自研 MF）/ ffmpeg（兜底）。
      // ffmpeg 具体用哪个编码器（h264_nvenc / h264_mf）仍可从新字段 ffEncoder 读到（与旧 encoder 同值）。
      encoder: __encBackend,
      ffEncoder: H264_ENCODER,
      // 2026-11-20：mf 后端为什么没在用（'' = 正在用；nvenc 优先时也会写明）
      mfWhy: __mfWhy,
      // 2026-11-21【混合显卡】：为什么在用/不在用某个后端 + 适配器归因（谁在驱动桌面）。
      // 这条是给"这台机器为什么不用 NVENC"一个可读的答复，不用再去翻日志。
      backendWhy: h264BackendWhy(__encBackend, __mfWhy),
      nvencAdapter: h264AdapterJson(),
      // 2026-11-12 HEVC P1：编码器 codec 灰度状态。页面据此决定"这次能不能要 hevc"。
      codec: H264_CODEC,
      codecDefault: H264_CODEC_CFG,
      hevcAvailable: !!HEVC_AVAIL,
      hevcWhy: HEVC_WHY,
      // 2026-11-24【真实 HEVC 编码能力】：null=还没探到；1=真能编；0=编不出来（老显卡）
      hevcEncOk: (HEVC_ENC_OK === null) ? null : (HEVC_ENC_OK ? 1 : 0),
      hevcEncWhy: HEVC_ENC_WHY || '',
      // 2026-11-26：运动探针 + 自动档降帧状态（排查/验收用：静止应 <0.005，动态 0.06~0.28）
      motion: (h264.motionAt && (Date.now() - h264.motionAt) < 5000) ? Number(h264.motionScore) || 0 : null,
      autoFpsCap: Number(h264.autoFpsCap) || 0,
      autoFpsBase: Number(h264.autoFpsBase) || 0,
      // 2026-11-27【给台架/排障用】：生效上限与模式。abr-probe 的地板原来只看配置 kbps，
      // 自动档静止降帧后（视觉无损上限≈像素率×0.12）会误判"贴底"→ 假 SKIP。这里补上两个字段。
      autoCeil: abrAutoCeiling(),
      autoMode: !!H264_MODE_AUTO,
      // 2026-11-24：wsHevc=0 时"为什么"—— 以前这一项完全没有，客户截图也看不出原因
      wsHevcWhy: (function () {
        try {
          if (!H264_ENABLED) return '清晰模式未启用';
          if (!HEVC_AVAIL) return HEVC_WHY || '没有 hevc_nvenc';
          // 2026-11-24：远中继（RTT>600ms）全自动档不主动要 HEVC —— 否则每次都要黑 5~6 秒再退回
          try {
            const _rtt = (Date.now() - (Number(h264.clientRttAt) || 0) < 60000) ? (Number(h264.clientRtt) || 0) : 0;
            if (H264_MODE_AUTO && PEER_LINK.kind === 'relay' && _rtt > 600) {
              return '远中继（RTT ' + Math.round(_rtt) + 'ms）：先保低延迟，不主动切 HEVC';
            }
          } catch { }
          if (h264NativeWanted() || h264MfCapable()) return '';
          if (HEVC_ENC_OK === true) return '';
          if (HEVC_ENC_OK === null) return 'HEVC 编码能力还在探测（约 2 秒）';
          return 'HEVC 实测编不出帧：' + (HEVC_ENC_WHY || '未知');
        } catch { return ''; }
      })(),
      // 2026-11-24【中继自适应】手机↔电脑链路 + 全自动档是否因中继降了档（页面据此提示用户）
      linkKind: (function () { try { return PEER_LINK.kind || ''; } catch { return ''; } })(),
      // 2026-11-24：画质模式（全自动=1）。排障时能一眼看出"用户是不是全自动"，免得好几轮对不上。
      modeAuto: H264_MODE_AUTO ? 1 : 0,
      // 2026-11-24【单帧上限·B】：本场最大单帧 vs 预算（验收口径：maxFrameBytes ≤ budgetBytes）
      frameCap: (function () {
        try {
          return {
            budgetBytes: Number(h264.frameBudget) || 0,
            vbvBits: Number(h264.frameBudgetBits) || 0,
            maxFrameBytes: Number(h264.maxFrameBytes) || 0,
            queueBytes: h264WsHighNow(),
          };
        } catch { return null; }
      })(),
      // 2026-11-26【链路判定的可诊断化】：这段是"档位为什么被压"的证据链第一环 ——
      // 原来只有 kind 一个词，客户问"凭什么说我在中继"时无法回答。
      link: {
        kind: PEER_LINK.kind || '', relay: PEER_LINK.relay || '',
        why: PEER_LINK.why || '',
        at: Number(PEER_LINK.at) || 0, ageMs: Math.max(0, Date.now() - (Number(PEER_LINK.at) || 0)),
        peerHost: String(PEER_LINK.peerHost || '').slice(0, 24),
        peerHsAgeMs: (PEER_LINK.peerHsAgeMs === null || PEER_LINK.peerHsAgeMs === undefined) ? null : Number(PEER_LINK.peerHsAgeMs),
        peerDirect: PEER_LINK.peerDirect, peerCurAddr: PEER_LINK.peerCurAddr || '',
        selfDerp: PEER_LINK.selfDerp || '', peerRelay: PEER_LINK.peerRelay || '',
        // 2026-11-27【F21】：Tailscale 状态说中继、但客户端实测 RTT 太低被翻成直连时，这里会写明原因
        override: PEER_LINK.override || '',
        clientRttMs: (Date.now() - (Number(h264.clientRttAt) || 0) < 60000) ? (Number(h264.clientRtt) || 0) : 0,
      },
      // 2026-11-26【自动档阶梯的可诊断化】：第几级 / 干净窗口累计多久 / 冷却还剩多久 / 观察窗还剩多久。
      // 客户问"自动档什么时候能自己变清楚"时，这一块就是答案。
      autoTier: {
        // 2026-11-27【口径统一】：这里原来报的是裸 AUTO_TIER+1（1 基），而 policy.tier 是
        // currentAutoTier()（0 基），两个数放一起会让人以为"档位不一致"。现在：
        //   tier   = **生效**档位（1 基，含 RTT 起点），与 policy.tier+1 恒等；
        //   stored = 落盘的阶梯位置（1 基），用于看"记忆"本身在哪。
        tier: currentAutoTier() + 1,
        stored: (Number(AUTO_TIER) || 0) + 1,
        ladder: RELAY_AUTO_LADDER.length,
        cleanMs: TIER_CLEAN.at ? Math.max(0, Date.now() - TIER_CLEAN.at) : 0,
        coolMsLeft: Math.max(0, TIER_COOL_UNTIL - Date.now()),
        probeLeft: TIER_PROBE ? Math.max(0, (TIER_PROBE.at + TIER_PROBE_MS) - Date.now()) : 0,
        rung: RELAY_AUTO_LADDER[Math.max(0, Math.min(RELAY_AUTO_LADDER.length - 1, currentAutoTier()))] || null,
      },
      // 2026-11-24【策略回显】：当前模式/链路/阶梯/是否强制 + 为什么（一条可读的决策链）
      policy: (function () {
        try {
          const d = policyDecide({
            mode: H264_MODE_AUTO ? 'auto' : (h264FpsAutoNow() || h264KbpsAutoNow() ? 'mixed' : 'manual'),
      autoFps: h264FpsAutoNow() ? 1 : 0, autoKbps: h264KbpsAutoNow() ? 1 : 0,
            link: PEER_LINK.kind || 'unknown',
            tier: currentAutoTier(),
            devCap: (DEVICE && DEVICE.caps) || null,
            verifyOnly: POLICY_VERIFY,
          });
          return {
            mode: d.mode, link: d.link, tier: d.tier, ladder: RELAY_AUTO_LADDER.length,
            enforced: !!d.enforce, caps: d.caps, note: d.hint || '', why: d.why || [],
            // 2026-11-27【模式归属】：现在"全自动/手动"按主路主人记账（审计 F5），这里把
            // "是谁定的"回显出来 —— 多设备现场排查第一件事就是看这个。
            modeOwner: String(PRIMARY_OWNER.client || '').slice(0, 12) || '',
            // 2026-11-27【F36】：四种模式在服务端的真实语义（1=该维度自动）
            autoFps: h264FpsAutoNow() ? 1 : 0, autoKbps: h264KbpsAutoNow() ? 1 : 0,
            // 2026-11-27【诊断】：手机有没有真的把按维度标记发上来（0=还在跑旧页面）
            autoFlagsSeen: h264.autoFlagsAt ? 1 : 0,
            // 2026-11-27【F39】：标签只看两个维度（不再混用 H264_MODE_AUTO，避免自相矛盾）
            // 2026-11-27【F51】：帧率自动的刹车状态（页面据此给用户提示）
            fpsBrake: (function () { try { const b = h264.fpsBrake; if (!b || !b.at || Date.now() - b.at > 120000) return null; return { side: b.side, why: b.why, ageMs: Date.now() - b.at }; } catch (e) { return null; } })(),
            autoDim: (function () {
              const _f = h264FpsAutoNow(), _k = h264KbpsAutoNow();
              return (_f && _k) ? "全自动" : (_f ? "帧率自动" : (_k ? "码率自动" : "全手动"));
            })(),
            modeBy: (function () {
              try {
                const o = String(PRIMARY_OWNER.client || '').slice(0, 40);
                return o ? (H264_MODE_SEL[o] || '主人未表态（用最近一次请求）') : '无主人（用最近一次请求）';
              } catch { return '?'; }
            })(),
            // 2026-11-27【RTT 是否已知】：未知时现在按中性档起（policy.mjs relayStartTier），
            // 但状态里必须能看出来"这是猜的"，否则排障会以为链路真测过。
            rttMs: (function () { try { const a = Number(h264.clientRttAt) || 0; return (Date.now() - a < 60000) ? (Number(h264.clientRtt) || 0) : 0; } catch { return 0; } })(),
            // 2026-11-26：宽限窗口内"判定=中继但不压"—— 状态里必须说清，否则看状态的人会以为策略没生效
            grace: (Date.now() < LINK_GRACE_UNTIL),
            graceMsLeft: Math.max(0, LINK_GRACE_UNTIL - Date.now()),
          };
        } catch { return null; }
      })(),
      relayCap: (function () {
        try {
          const c = relayAutoCap();
          if (!c) return null;
          // 2026-11-26【让用户看得懂】：原来只回 w/fps/kbps，页面只能说"降到 1280/20fps"，
          // 用户会以为档位坏了（现场：以为是 HDR 问题）。这里把**第几级/共几级**一起回，
          // 页面据此说明"跑满一整场会自己抬档，急用可以切手动"。
          return {
            w: c.w, fps: c.fps, kbps: c.kbps, relay: c.relay || '',
            tier: (Number(c.tier) || 0) + 1, ladder: RELAY_AUTO_LADDER.length,
            applied: 1,
          };
        } catch { return null; }
      })(),
      sampleEntry: h264.initInfo ? h264.initInfo.sampleEntry : '',
      codecString: h264.initInfo ? h264.initInfo.codec : '',
      // 2026-11-27【审计 F14：主路 codec 为什么是 H.264，要能一眼看出来】
      // 事实：只要有一个"只收 H.264"的观众**独占**，主路就会切成 H.264（60 秒冷却）；
      // 而它离开后，只要还有人在看，运行中的编码器**不会自动回到 HEVC**（恢复只在下次
      // h264Start 里按"当前真实需求"重算，或没人看时 RTC 空闲自愈）。这种"粘住"的状态
      // 以前在状态里完全看不出来，售后只能猜。这里把决定因素全部回显（纯读，不改变行为）。
      codecInfo: (function () {
        try {
          let hv = 0;
          for (const _w of h264.clients) { if (_w && String(_w.__wantCodec || '') === 'h264') hv++; }
          return {
            codec: H264_CODEC, want: H264_WANT_CODEC, cfg: H264_CODEC_CFG,
            temporary: !!h264.__h264Temporary,
            h264Viewers: hv,
            viewers: (h264.clients ? h264.clients.size : 0),
            hevcAvail: !!HEVC_AVAIL,
            wsH264CoolMsLeft: Math.max(0, (Number(h264.wsH264At) || 0) + 60000 - Date.now()),
            // F18-A：切换状态回显（页面据此决定"再等一轮"而不是立刻转 RTC）
            switching: !!((Number(h264.switchAt) || 0) && (Date.now() - Number(h264.switchAt) < 8000)),
            switchAgeMs: (Number(h264.switchAt) || 0) ? (Date.now() - Number(h264.switchAt)) : 0,
            switchTo: String(h264.switchTo || ''),
            note: (H264_CODEC === 'h264' && H264_CODEC_CFG === 'hevc')
              ? '主路临时是 H.264（配置是 hevc）：下一个 H.264 观众离开后需等编码器重启/无人观看才回 HEVC'
              : '',
          };
        } catch { return null; }
      })(),
      // 2026-11-27【审计 F11】：切 HEVC 失败的 10 分钟刹车现在能被"手动重试"清除，
      // 状态里要能看见它，否则售后无法解释"为什么点了重试还不切"。
      wsSwitch: {
        failAt: Number(h264.codecSwitchFailAt) || 0,
        failMsLeft: Math.max(0, (Number(h264.codecSwitchFailAt) || 0) + 600000 - Date.now()),
        why: String(h264.codecSwitchWhy || ''),
        manualAt: Number(h264.manualRetryAt) || 0,
      },
      // 2026-11-26：兜底编码被压档时的事实（null = 走的是自研零拷贝/核显硬编，没被压）
      fallbackCap: H264_FB_CAP,
      // 2026-11-27【审计 F10】：HDR 预处理器的冷却状态（原来本进程永久关闭、状态里完全看不见）
      hdrPre: {
        cooling: (Number(h264PreDownUntil) - Date.now()) > 0,
        msLeft: Math.max(0, Number(h264PreDownUntil) - Date.now()),
        wanted: (function () { try { return h264PreWanted(); } catch { return false; } })(),
      },
      width: H264_W,
      height: H264_H,
      fps: H264_FPS,
      kbps: H264_KBPS,
      viewers: h264.clients.size,
      // 2026-11-22 深夜（陈旧帧保护）：有观众却 3 秒没有新帧 → stale=1（页面据此提示"画面已停更"）。
      stale: (function () { try { const a = Date.now() - (Number(h264.lastFrameAt) || 0); if (!(h264.clients.size > 0)) return 0; if (a > 3000) { const now = Date.now(); if (!globalThis.__paStaleLogAt || now - globalThis.__paStaleLogAt > 30000) { globalThis.__paStaleLogAt = now; console.log("[stale] 有观众但 " + Math.round(a / 1000) + "s 没有新帧（画面是旧的）"); } return 1; } return 0; } catch (e) { return 0; } })(),
      // 2026-11-27【诊断口径】：没有出过帧时 lastFrameAt=0，原来直接 now-0 → 客户诊断包里出现
      // `frameAgeMs=1795757433237`（56 年），体检页显示"最后帧 1.79e12ms 前"，误导排查。
      // 现在：从未出帧 / 无观众时返回 null（页面 `Number(x)||0` 会显示"无数据"）；
      // 观众在且有帧时照常返回毫秒数。
      frameAgeMs: (function () {
        try {
          const _at = Number(h264.lastFrameAt) || 0;
          if (!_at) return null;
          const _age = Date.now() - _at;
          if (!(_age >= 0)) return null;
          const _viewers = (h264.clients && h264.clients.size) ? h264.clients.size : 0;
          if (!_viewers) return null;
          // 观众在、但帧龄超过 10 分钟：说明编码器早停了，这个值本身没意义，别再报天文数字
          return Math.min(_age, 10 * 60 * 1000);
        } catch (e) { return null; }
      })(),
      // 2026-11-17（阶段 2）：原生编码器是否生效 —— 页面据此强制走 WS 通道
      nativeEncoder: h264NativeWanted(),
      // 2026-11-21（混合显卡）：HEVC 有没有自研 WS 后端（nvenc 或 mf）。页面据此把 HEVC 走 WS，
      // 而不是退到"不认 H.265"的 WebRTC。1=有，0=没有（纯 ffmpeg 机器保持原有行为）。
      wsHevc: h264WsHevcCapable() ? 1 : 0,
      inRecent: INPUT_RECENT.slice(-24),
      // 2026-11-17（软编优化）：如实告诉页面这台电脑的编码能力 —— HEVC 只有 NVENC 一条路，
      // AMD/Intel 机器没有 HEVC 编码器，设置里那句「本机支持 HEVC」会误导用户反复重试。
      hevcAvail: HEVC_AVAIL ? 1 : 0,
      encKind: H264_ENCODER,
      mfHw: H264_MF_HW ? 1 : 0,
      // 2026-11-17（两路）：开关 + 第二路档位 + 各路帧数（排障用）
      // 2026-11-17（第二路换档）：报**实际在跑的**档位（h264.dualProfile），
      // 以前报的是"24 小时最弱设备"启发式算出来的值 —— 换档之后这两个数会不一样，容易看错。
      dual: h264NativeDualOn() ? Object.assign({ on: true }, (h264.dualProfile || h264EffectiveDualProfile() || {})) : null,
      // 2026-11-17（活跃设备优先）：把'谁在操作'也暴露出来，方便验证与排障
      active: { cid: String(h264.activeCid || ''), ageMs: h264.activeAt ? (Date.now() - h264.activeAt) : -1 },
      // 2026-11-17（弱网自适应）：当前 ABR 实际在用的码率 / 目标码率
      abr: { kbps: ABR.kbps | 0, target: ABR.target | 0, calm: ABR.calm | 0 },
      // 2026-11-19（第二路独立自适应）：第二路自己的码率状态（与主路完全隔离）
      abr2: { kbps: ABR2.kbps | 0, target: ABR2.target | 0, calm: ABR2.calm | 0 },
      // 2026-11-19：gap 按流分开，排障时能看出是主路还是第二路在掉队
      wsGaps1: h264WsGap1, wsGaps2: h264WsGap2, wsPaused: h264WsPausedCount, wsPausedNow: h264WsPausedNow,
      // 2026-11-22（协议 v2）：最近活跃客户端上报的延迟分段（没有则 null）
      cliHealth: (function () {
        try {
          let best = null;
          for (const [cid, v] of CLIENT_HEALTH) {
            if (Date.now() - v.at > 15000) continue;
            if (!(v.presentMs > 0 || v.decMs > 0 || v.arriveMs > 0)) continue;
            if (!best || v.at > best.at) best = { cid, arriveMs: v.arriveMs, decMs: v.decMs, presentMs: v.presentMs, decFps: v.decFps, dispFps: v.dispFps, mode: v.mode, stream: v.stream, at: v.at };
          }
          return best;
        } catch { return null; }
      })(),
      inKey: INPUT_STATS.key, inMm: INPUT_STATS.mm, inMove: INPUT_STATS.move,
      // 2026-11-19：被推迟的第二路换档（主路有观众时不动主路，等他们走）
      dualPending: h264.dualPending ? { w: h264.dualPending.w, h: h264.dualPending.h, fps: h264.dualPending.fps } : null,
      dualFrames: { s1: (h264.frames1 | 0), s2: (h264.frames2 | 0) },
      // 2026-11-17（输入阶段 0）：输入事件来源计数（ws = 复用视频 WS 的新通道，http = 老的 /input）
      input: { http: INPUT_STATS.http, ws: INPUT_STATS.ws },
      // 单窗口采集（实验）：非 0 表示正在抓这个窗口
      win: H264_WIN,
      // 2026-11-27[F55]：单窗口模式的实际出流（窗口尺寸可能和 H264_W/H264_FPS 完全不同，
      // 原来诊断里只看 width/fps 会被误导：实测窗口 1439x1600@30 却报 2560x1600@90）
      winStream: h264.winStream || null,
      // 单窗口采集时，被采集窗口客户区在屏幕上的物理矩形（页面输入坐标用）
      winRect: h264.winRect || null,
      mon: H264_MON,
      qf: H264_QF,
      // 2026-11-12（intra-refresh）：渐进刷新周期（帧），0 = 关闭（周期性 IDR）
      irMs: H264_IR_MS, ir: H264_IR_MS,
      // 2026-11-12：关键帧体积统计（5 秒窗口）。kf.maxKB=单帧峰值, keyMaxKB/keyAvgKB=关键帧体积,
      // over300=超过 300KB 的帧数（>300KB 基本必丢包，是"顿一下"的直接来源）
      kf: kfStat,
      // B 方案（Pion WebRTC H.264）默认通道：页面默认走它，?rtc264=0 可强制旧 WS 通道
      rtc: { enabled: !!(CFG264.enabled && fileExists(RTC264_EXE)), port: RTC264_PORT, turn: RTC264_TURN_PORT },
      // 2026-11-10：Node 侧 feed 缓冲满丢掉的帧数（这些帧会带 gap 标志让侧车等关键帧）
      feedDrops: rtc264FeedDrops,
      // 2026-11-11：投递节奏（ms）。Node→侧车的帧间隔，用来和手机端 cad= 对照：
      // 这里就成簇（p50 远小于理论间隔、p90 很大）→ 问题在 ffmpeg/Node 产帧；
      // 这里均匀而手机端 cad 成簇 → 问题在侧车发送或浏览器接收侧。
      touchMs: (function(){ try { const s = TOUCH_PROBE.samples; if (!s.length) return null; const a = s.slice().sort((x,y)=>x-y); return { n: s.length, p50: a[Math.floor(a.length*0.5)], p90: a[Math.floor(a.length*0.9)], max: a[a.length-1] }; } catch { return null; } })(),
    feedCad: feedCad,
      // 2026-11-17（又顺又卡/花屏）：WS 发送侧因为"客户端跟不上"而丢的帧数、触发"等关键帧"的次数，
      // 以及音频发送侧丢的块数。这三个数应当长期为 0；涨了就说明链路真的撑不住当前码率。
      wsDrops: h264WsDropCount, wsGaps: h264WsGapCount, audioDropChunks: audioDropChunks,
      // 2026-11-18（上下自适应 · 让它可观测）：ABR 当前实际下发给编码器的码率。
      // 之前 `kbps` 字段只显示"配置/请求上限"，只有翻日志才知道 ABR 降到哪 ——
      // 排查"画质为什么忽高忽低"时看不到，这里单独暴露。
      abrKbps: (function () { try { return Number(ABR.kbps) || 0; } catch { return 0; } })(),
      // 2026-11-25：HEVC 到底会不会被用，取决于这个配置键（只有显式 "hevc" 才启用）。
      // 客户现场「能编 HEVC 却一直 H.264」就是它引起的；单独暴露出来，避免再猜。
      codecCfg: String(H264_CODEC_CFG || ''),
      // 2026-11-25【C：直连候选】UPnP 这条路到底通没通，一眼能看到（只读，不影响任何逻辑）
      publicDirect: (function () {
        try {
          return {
            on: !!RTC264_PUBLIC_ON,
            ok: !!RTC264_PUBLIC.ok,
            ip: RTC264_PUBLIC.ok ? RTC264_PUBLIC.ip : '',
            port: RTC264_PUBLIC.port || 0,
            err: RTC264_PUBLIC.err || '',
            ageSec: RTC264_PUBLIC.at ? Math.round((Date.now() - RTC264_PUBLIC.at) / 1000) : -1
          };
        } catch (e) { return { on: false, ok: false, err: String((e && e.message) || e) }; }
      })(),
      abrCeiling: (function () { try { return Math.max(3000, Number(H264_KBPS) || 0); } catch { return 0; } })(),
      // 2026-11-19：客户端上报的到达空档 + ABR 的软顶（诊断"为什么停在某个码率"用）
      cliGap: (function () { try { return h264ClientHealthWorstGap(); } catch { return 0; } })(),
      abrSoft: (function () { try { return Number(ABR.soft) || 0; } catch { return 0; } })(),
      cliClients: (function () { try { return CLIENT_HEALTH.size; } catch { return 0; } })(),
      // 2026-11-10（1.0.21）：设备审查等级（good/basic/fallback）与它的画质上限
      device: { level: DEVICE.level, name: DEVICE.name, caps: DEVICE.caps, notes: DEVICE.notes, probes: DEVICE.probes },
      lastError: h264.lastError
    }));
    return;
  }

  // ============================================================================
  // 2026-11-23：一键定位「清晰模式为什么起不来 / 为什么掉兜底」。
  // 客户在手机上打开 /clarity-diag?k=密钥 就能看到人话结论 + 原始证据，不用再问
  // "你是什么显卡 / 是不是 http / 有没有勾单窗口采集"。
  // ============================================================================
  if (url.pathname === '/clarity-diag') {
    (async () => {
      try {
        const busy = !!h264.proc;
        // 2026-11-23【误报修复】：编码器正在跑时不去重探（会和它抢 DXGI/NVENC），但**不能**因此
        // 就报"采集/编码失败"——只要它最近真的在出帧，采集和编码就必然是好的。
        // 之前用 DEVICE.probes 缓存（可能是 null=未判定）→ 现场自检里出现"编码器在跑、最近帧 5ms"
        // 却同时显示"采集=失败 编码=失败"，会把人带偏。
        const _liveFrames = (Date.now() - (Number(h264.lastFrameAt) || 0)) < 3000;
        let cap, enc;
        if (busy) {
          cap = { ok: _liveFrames || (DEVICE.probes && DEVICE.probes.capture === true),
            why: _liveFrames ? '编码器正在出帧（采集必然可用，未重探）' : '编码器在跑但最近 3 秒没帧，未重探' };
          enc = { ok: _liveFrames || (DEVICE.probes && DEVICE.probes.encode === true),
            why: _liveFrames ? '编码器正在出帧（编码必然可用，未重探）' : '编码器在跑但最近 3 秒没帧，未重探' };
        } else {
          // 2026-11-23【客户反馈"点一下卡几分钟"】：探针要 6~12 秒，客户每点一次诊断都全跑一遍
          // 会以为页面卡死。加 60 秒缓存：短时间内重复打开直接复用上次结果。
          if (h264.__diagProbe && (Date.now() - h264.__diagProbe.at) < 60000) {
            cap = h264.__diagProbe.cap; enc = h264.__diagProbe.enc;
          } else {
            const _pr = await Promise.all([deviceProbeCapture(), deviceProbeEncode()]);
            cap = _pr[0]; enc = _pr[1];
            try { h264.__diagProbe = { at: Date.now(), cap: cap, enc: enc }; } catch { }
          }
        }
        const ad = h264AdapterState();
        const backend = h264EncBackend();
        const mfWhy = h264MfWhy();
        const checks = [];
        const add = (name, ok, detail, tip) => { checks.push({ name, ok: !!ok, detail: String(detail || ''), tip: String(tip || '') }); };

        const nvidia = !!ad.nvidia, ownsDesktop = !!ad.nvidiaOwnsDesktop, optimus = !!ad.optimus;
        const machine = nvidia ? (ownsDesktop ? 'nvidia-direct' : (optimus ? 'optimus' : 'nvidia-other'))
          : (H264_ENCODER === 'mf' ? 'amd-intel-igpu' : 'unknown');
        const vendor = (ad.desktop && (ad.desktop.name || ad.desktop.vendor)) || '';
        add('显卡归属', nvidia || machine === 'amd-intel-igpu',
          'NVIDIA=' + (nvidia ? 1 : 0) + ' 桌面在N卡=' + (ownsDesktop ? 1 : 0) + ' 混合显卡=' + (optimus ? 1 : 0) + (vendor ? (' 桌面=' + vendor) : ''),
          (nvidia && !ownsDesktop) ? '混合显卡：由核显负责编码（走 mf），这是正常设计' : '');
        add('清晰模式已启用', H264_ENABLED, H264_ENABLED ? ('编码后端=' + backend) : '缺 bin/ffmpeg.exe 或配置关闭', !H264_ENABLED ? '用修复安装补回编码组件' : '');
        add('编码器在跑', !!h264.proc, h264.proc ? ('codec=' + H264_CODEC + ' ' + H264_W + 'x' + H264_H + '@' + H264_FPS + ' ' + H264_KBPS + 'kbps') : '当前没有编码器进程（没人观看时是正常的）', !h264.proc ? '先连一次再回来看' : '');
        // 2026-11-23【审查修复】：客户也会打开这一页，所以 detail 只放人话；
        // ffmpeg 原文统一放在 JSON 的 probes 里给技术支持看。
        add('桌面复制采集', cap.ok, cap.ok ? '可以抓到桌面' : ('失败：' + (humanizeEncoderError(cap.why) || '原因未知')), !cap.ok ? '锁屏/远程桌面/虚拟机/驱动异常时会出现；点亮屏幕或更新显卡驱动后重试' : '');
        add('视频编码器', enc.ok, enc.ok ? ('可以编出帧（' + (H264_ENCODER === 'nvenc' ? 'h264_nvenc' : 'h264_mf') + '）') : ('失败：' + (humanizeEncoderError(enc.why) || '原因未知')), !enc.ok ? '这台电脑的显卡编码器不可用；纯核显机器请更新显卡驱动' : '');
        // 2026-11-23【老显卡可见性】：HEVC 能不能编，客户自己也能看到（GTX 750 这类会显示不可用）
        // 2026-11-24【改成真实能力】：HEVC_AVAIL 只是"这个 ffmpeg 编译了 hevc_nvenc"，GTX 750 也会显示可用。
        // 现在优先拿合成源真编一帧的结果；还没探到才退回旧口径。
        // 2026-11-24【收口】：这里**绝不能 await 探针** —— 它要跑 ffmpeg/mf-dual（最长 8~20 秒），
        // 会把「定位问题」这个客户救急用的页面拖成超时。只用缓存，没探到就显示"探测中"。
        try { if (HEVC_ENC_OK === null) { h264HevcEncProbe(); } } catch { }
        const _hevcOk = (HEVC_ENC_OK === null) ? !!HEVC_AVAIL : !!HEVC_ENC_OK;
        const _hevcWhy = (HEVC_ENC_OK === false)
          ? ((H264_ENCODER === 'mf' ? MF_HEVC_WHY : HEVC_ENC_WHY) || 'HEVC 实际编不出帧')
          : (HEVC_WHY || '');
        const _hevcVia = (H264_ENCODER === 'mf') ? '（MF HEVC：AMD/Intel 硬编，走 mf-dual）' : '（NVENC hevc_nvenc）';
        add('HEVC 编码能力', _hevcOk,
          _hevcOk
            ? ('可用（实测能编出 HEVC 帧）' + _hevcVia
                // 2026-11-25【第 4 个显示 bug】：这台机器能编 HEVC，却一直只出 H.264 ——
                // 原因是**配置**里 screen.h264.codec 不是 hevc（H264_CODEC_CFG 只有显式 "hevc" 才启用）。
                // 原来这行照样显示"可用"，让人以为"能编就该在用"，把排查带偏。
                + (H264_CODEC_CFG !== 'hevc' ? '　⚠ 但配置 screen.h264.codec 不是 "hevc" → 当前不会使用它' : ''))
            : ('不可用：' + (_hevcWhy || '没有 HEVC 硬编')),
          !_hevcOk ? '老显卡/老驱动常见：会自动走 H.264（清晰度略低、带宽多 20~30%，但完全能用）'
            : (H264_CODEC_CFG !== 'hevc' ? '把 product.config.json 的 screen.h264.codec 改成 "hevc" 再重启服务即可启用' : ''));
        add('最近失败原因', !H264_REASON, H264_REASON || '（无）', '');
        // 2026-11-25【显示 bug 修】：原来把 caps 原样 JSON 丢给用户（"caps={...}"），
        // 既看不懂、也分不清"这是上限还是当前值"。改成白话 + 明显偏低的告警。
        // 现场：客户 RTX 3070 Ti 的 caps 是 {maxFps:12, maxKbps:6000, maxWidth:2560} ——
        // 12/6000 恰好等于当时的运行值，说明上限被"当前值/自报能力/失败记忆"污染了（正常 good 应是 240/100M）。
        try {
          const _c = DEVICE.caps || {};
          const _cFps = Number(_c.maxFps) || 0, _cKbps = Number(_c.maxKbps) || 0, _cW = Number(_c.maxWidth) || 0;
          const _cZh = (_cW ? (_cW + ' 宽 / ') : '') + (_cFps ? (_cFps + ' fps / ') : '')
            + (_cKbps ? (Math.round(_cKbps / 1000) + ' Mbps') : '') + '（上限，不是当前值）';
          const _lowCap = (_cFps > 0 && _cFps < 30) || (_cKbps > 0 && _cKbps < 10000);
          add('设备能力等级', DEVICE.level < 2,
            (DEVICE.name || '') + ' · ' + _cZh + (_lowCap ? '　⚠ 这个上限偏低：硬编机器正常应 ≥30fps / ≥10Mbps，多半是被自报能力或失败记忆压下来了' : ''),
            DEVICE.level >= 2 ? ((DEVICE.notes || [])[0] || '被审查判为不可用') : '');
        } catch (eCap) {
          add('设备能力等级', DEVICE.level < 2, (DEVICE.name || '') + ' caps=' + JSON.stringify(DEVICE.caps || {}), '');
        }
        // 2026-11-24【外网入口】：手机打不开、但服务本身健康时，几乎都是这条映射丢了（重装 Tailscale / 更新后）。
        add('外网入口（HTTPS）', SERVE_OK !== false,
          SERVE_OK === false
            ? ('tailscale serve 443 → 127.0.0.1:' + port + ' 丢失：手机端会打不开（你现在看到的页面多半是缓存副本）。服务端每 5 分钟自动重建')
            : (SERVE_OK === null ? '还没检查（启动 12 秒后自动检查）' : '正常（tailscale serve 映射在）'),
          SERVE_OK === false ? ('手动修复：tailscale serve --bg --https=443 http://127.0.0.1:' + port) : '');
        // 侧车是否可用：看配置开关 + exe 是否存在（rtc264Status 里没有 enabled 字段，别读它）
        const _rtcCfg = !!(CFG264 && CFG264.enabled !== false);
        const _rtcExe = fileExists(join(HERE, 'rtc-h264', 'rtc-h264.exe'));
        const _rtcOk = _rtcCfg && _rtcExe;
        // 2026-11-23【延迟归因·现场反馈】：客户说"只要走 Tailscale 的 P2P 直连就很卡…可能只能走中继"。
        // 我们的 Tailscale 状态本来就能判"直连 vs DERP 中继"（CurAddr 为空 = 中继，还能读到中继城市），
        // 但从来没接到给客户看的地方。这里加一项：客户"很卡"时能一眼对上"哦，我在走中继"，
        // 而同一 Wi-Fi 下还有局域网直连这条路（设置 → 离线/局域网）。
        let __peerLink = null;
        try {
          const _ts = await tailscaleSummary();
          const _pe = (_ts && Array.isArray(_ts.peers)) ? _ts.peers.find(function (p) { return p && p.online; }) : null;
          if (_pe) {
            __peerLink = {
              host: String(_pe.host || ''), os: String(_pe.os || ''),
              direct: !!_pe.direct, kind: String(_pe.kind || ''),
              relay: String(_pe.relay || ''), relayZh: String(_pe.relayZh || '')
            };
          }
        } catch { }
        add('手机↔电脑链路', !!(__peerLink && __peerLink.direct),
          !__peerLink ? '读不到（Tailscale 未安装或没有在线设备）'
            : (__peerLink.direct
              ? ('直连（' + (__peerLink.host || '对端') + '）')
              : ('走中继 ' + (__peerLink.relayZh || __peerLink.relay || '未知节点') + ' —— 延迟会比直连高很多')),
          (__peerLink && !__peerLink.direct)
            ? '① 同一 Wi-Fi 下优先用「设置 → 离线/局域网」的局域网直连（不走 Tailscale，延迟个位数毫秒）；② 远程时对称 NAT 会让 Tailscale 一直走中继，需要端口转发或换网络'
            : '');
        add('WebRTC 侧车', _rtcOk, '配置开=' + (_rtcCfg ? 1 : 0) + ' 侧车程序=' + (_rtcExe ? 1 : 0) + ' 会话=' + ((rtc264Status && rtc264Status.sessions) || 0), _rtcOk ? '' : '侧车不可用时 http 入口没有高清路（只剩低频画面）');

        let verdict = 'unknown', human = '';
        if (!H264_ENABLED) { verdict = 'disabled-noffmpeg'; human = '清晰模式没启用：缺少编码组件，请修复安装。'; }
        else if (!cap.ok && /access denied|denied|超时|timeout/i.test(String(cap.why || ''))) { verdict = 'capture-transient'; human = '桌面复制暂时不可用（锁屏/熄屏/远程桌面），不是硬件问题；点亮屏幕后会自动恢复。'; }
        else if (!cap.ok) { verdict = 'capture-broken'; human = '桌面复制采集坏了（显卡驱动/虚拟机/远程桌面限制），清晰模式无法启动。'; }
        else if (!enc.ok) { verdict = 'encode-broken'; human = '采集正常，但这台电脑的显卡编码器用不了 —— 这就是「清晰模式不可用」的直接原因。'; }
        else if (DEVICE.level >= 2) { verdict = 'audit-fallback'; human = '设备审查把清晰模式停用了：' + ((DEVICE.notes || [])[0] || '') + '（若上面的探针都通过，说明这是之前的审查结论，重启电脑或等一分钟会自动重新判定）'; }
        else if (backend === 'nvenc') { verdict = 'nvenc-ok'; human = '正常：NVIDIA 零拷贝编码可用（最好的路径）。'; }
        else if (backend === 'mf') { verdict = 'mf-ok'; human = '正常：混合显卡用核显硬件编码（HEVC over WebSocket）。'; }
        else {
          // 2026-11-25【显示 bug 修】：原来 ffmpeg 后端一律写"软件编码"，但 ffmpeg 里用的可能是
          // h264_nvenc / hevc_nvenc（真硬件）。客户 RTX 3070 Ti 就被写成"软件编码"，
          // 而同一页第④段又写"编码=通过（h264_nvenc，硬件）"—— 自相矛盾。
          verdict = 'ffmpeg-ok';
          const _encZh = (H264_ENCODER === 'nvenc')
            ? 'h264_nvenc，显卡硬件编码'
            : (H264_MF_HW ? 'Media Foundation 硬件编码' : 'CPU 软件编码，画质上限较低');
          human = '正常：走 ffmpeg 编码管线（' + _encZh + '）。';
        }

        const payload = {
          ok: true, at: Date.now(), verdict, human, machine,
          adapter: ad, encoderBackend: backend, ffEncoder: H264_ENCODER, mfWhy,
          mfHw: !!H264_MF_HW, hevcAvail: !!HEVC_AVAIL, hevcWhy: HEVC_WHY || '',
        hevcEncOk: (HEVC_ENC_OK === null) ? null : (HEVC_ENC_OK ? 1 : 0), hevcEncWhy: HEVC_ENC_WHY || '',
          capable: H264_CAPABLE, reason: H264_REASON, reasonRaw: H264_REASON_RAW,
          retryInMs: Math.max(0, H264_DISABLED_UNTIL - Date.now()),
          running: !!h264.proc, codec: H264_CODEC, width: H264_W, height: H264_H, fps: H264_FPS, kbps: H264_KBPS,
          device: { level: DEVICE.level, name: DEVICE.name, caps: DEVICE.caps, notes: DEVICE.notes, probes: DEVICE.probes },
          // 2026-11-25【能力上限溯源】：caps 里出现 12fps/6000kbps 这种异常值时，
          // 光看 caps 分不清是"配置给的"还是"运行时被压回来的"。这里把每个来源都摊开（纯读）。
          capSource: (function () {
            try {
              const _ef = Number(expCfg && expCfg.fps) || 0;
              const _ek = Number(expCfg && expCfg.kbps) || 0;
              return {
                fromConfigFps: _ef || null, fromConfigKbps: _ek || null,
                cfgFps: Number(cfgH264 && cfgH264.fps) || 0, cfgKbps: Number(cfgH264 && cfgH264.kbps) || 0,
                cfgWidth: Number(cfgH264 && cfgH264.width) || 0,
                fpsCap, kbpsCap, capW: CAPTURE_W,
                caps: DEVICE.caps, level: DEVICE.level, name: DEVICE.name
              };
            } catch (eCs) { return null; }
          })(),
          probes: { capture: cap, encode: enc },
          client: {
            nativeEncoder: h264NativeWanted(), wsHevc: h264WsHevcCapable() ? 1 : 0,
            rtcEnabled: (_rtcCfg && _rtcExe),
            dual: h264NativeDualOn() ? Object.assign({ on: true }, (h264.dualProfile || {})) : null
          },
          checks,
          // 2026-11-23：手机↔电脑是直连还是中继（页面据此给"为什么卡"的提示）
          peerLink: __peerLink,
          events: (H264_EVENTS || []).slice(-12),
          // 2026-11-23【一次性补齐】：一次体检要覆盖"所有可能出问题的层"，这里补上
          // RTC 侧车 / 第二路 / 进程运行时长 / 采集快照（原来只有编码器那一段）。
          rtc: {
            enabled: (_rtcCfg && _rtcExe), sessions: (rtc264Status && rtc264Status.sessions) || 0,
            lastFrameMs: (rtc264Status && Number(rtc264Status.lastFrameMs)) || -1,
            turnOk: !!(rtc264Status && rtc264Status.turnOk), version: (rtc264Status && rtc264Status.version) || ''
          },
          s2: { on: !!(S2 && S2.side), sessions: (S2 && S2.status && S2.status.sessions) || 0, profile: (S2 && S2.profile) || null, lastError: (S2 && S2.lastError) || '' },
          uptimeSec: Math.round(process.uptime() || 0),
          capture: {
            mode: (sourceState && sourceState.mode) || '', width: (sourceState && sourceState.width) || 0,
            wsViewers: (h264.clients && h264.clients.size) || 0,
            lastFrameAt: Number(h264.lastFrameAt) || 0,
            lastPoll: Number(lastPoll) || 0
          }
        };
        // 2026-11-23【审查修复】：默认给**可读页面**（客户点的就是这一页，JSON 太难懂）；
        // 技术支持/自动化要数据时用 ?fmt=json（ffmpeg 原文在 probes 里）。
        if (String(url.searchParams.get('fmt') || '').toLowerCase() === 'json') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(payload, null, 2));
          return;
        }
        const esc = (t) => String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
        const rows = checks.map(function (c) {
          return '<div class="row"><div class="ic ' + (c.ok ? 'ok' : 'ng') + '">' + (c.ok ? '✓' : '✕') + '</div>'
            + '<div class="tx"><div class="nm">' + esc(c.name) + '</div><div class="dt">' + esc(c.detail) + '</div>'
            + (c.tip ? '<div class="tp">' + esc(c.tip) + '</div>' : '') + '</div></div>';
        }).join('');
        const html = '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
          + '<meta name="viewport" content="width=device-width,initial-scale=1"><title>轻屏 · 定位问题</title>'
          + '<style>body{margin:0;padding:16px;background:#14161a;color:#e6e8eb;font:15px/1.55 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}'
          + 'h1{font-size:17px;margin:0 0 4px}.sub{color:#8b939d;font-size:12px;margin-bottom:14px}'
          + '.hero{border-radius:12px;padding:14px;margin-bottom:14px;background:#1d2430;border:1px solid #2b3442}'
          + '.hero .v{font-size:16px;font-weight:600;margin-bottom:6px}.hero .h{color:#cfd5dc;font-size:13px}'
          + '.row{display:flex;gap:10px;padding:11px 12px;border-radius:10px;background:#1a1e24;margin-bottom:8px;border:1px solid #252b34}'
          + '.ic{width:22px;flex:0 0 22px;text-align:center;font-weight:700}.ok{color:#5fd08a}.ng{color:#ff7a7a}'
          + '.nm{font-weight:600;margin-bottom:2px}.dt{color:#c3cad2;font-size:13px}.tp{color:#8b939d;font-size:12px;margin-top:4px}'
          + '.foot{color:#6b747f;font-size:12px;margin-top:14px}a{color:#7cc4ff}'
          + '.evts{margin-top:14px;border-radius:11px;background:#161a20;border:1px solid #232a34;padding:10px 12px}'
          + '.evt{font-size:11.5px;line-height:1.65;color:#aeb6c0;word-break:break-all}.evt .tm{color:#5f6a76;margin-right:7px}'
          + '.evth{font-size:12px;color:#8b939d;margin-bottom:6px;font-weight:600}'
          // 2026-11-23【客户反馈"打开了关不掉"】：给一个显眼的返回入口（顶部 + 底部各一个）。
          // App 内置 WebView 里没有标签栏，页面跳过来以后没有"关掉"的地方，必须自己给路。
          + '.back{display:block;margin:0 0 14px;padding:11px 14px;border-radius:11px;background:#22303f;border:1px solid #33465c;'
          + 'color:#9fd6ff;text-decoration:none;font-size:15px;font-weight:600;text-align:center}'
          + '.back:active{background:#2b3d50}'
          + '</style></head><body>'
          + '<a class="back" href="/?k=' + encodeURIComponent(KEY) + '">← 回到画面</a>'
          + '<h1>轻屏 · 定位问题</h1>'
          + '<div class="sub">页面版本 ' + esc(PAGE_VER) + ' · ' + esc(new Date().toLocaleString('zh-CN')) + '</div>'
          + '<div class="hero"><div class="v">' + esc(human) + '</div>'
          + '<div class="h">机器：' + esc(machine) + ' · 编码后端：' + esc(backend) + ' · 设备等级：' + esc((DEVICE.name || '') + ' (level ' + DEVICE.level + ')') + '</div></div>'
          + rows
          // 2026-11-23【现场定位】：编码器最近启动/退出/失败的事件序列（带原始错误），
          // 客户截图就能看出"是 nvenc 起不来、还是 ffmpeg 秒退、还是冷却中"。
          + ((H264_EVENTS && H264_EVENTS.length)
            ? ('<div class="evts"><div class="evth">编码器最近发生了什么（最后 10 条）</div>'
              + H264_EVENTS.slice(-10).map(function (e) {
                var d = new Date(e.t);
                var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ':' + ('0' + d.getSeconds()).slice(-2);
                return '<div class="evt"><span class="tm">' + hh + '</span>' + esc(e.s) + '</div>';
              }).join('')
              + '</div>')
            : '')
          + '<a class="back" href="/?k=' + encodeURIComponent(KEY) + '">← 回到画面</a>'
          + '<div class="foot">把这一页截图发给技术支持即可。机器可读版本：<a href="/clarity-diag?k=' + encodeURIComponent(KEY) + '&fmt=json">JSON</a></div>'
          + '</body></html>';
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
      } catch (e) {
        try { res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) })); } catch { }
      }
    })();
    return;
  }

  if (url.pathname === '/rtc-on' && req.method === 'POST') {
    rtcMode = true;
    rtcActiveAt = Date.now();   // 给抓屏 60 秒预热，新观众连上就能立刻有画面
    sourceState.mode = 'mjpeg';
    // 宽度不在这里定：publishViewers() 会按有没有人看清晰模式决定，混用时不降清晰度
    writeMode();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rtcMode, ...sourceState }));
    return;
  }

  if (url.pathname === '/rtc-off' && req.method === 'POST') {
    rtcMode = false;
    // 改动（P0-3）：这里原来把宽度写回 2560，会触发一次抓屏管线重启（画面卡 1~2 秒）。
    // 现在写回实际抓屏宽度 CAPTURE_W（与 publishViewers() 一致），非 2560 的机器不会再白抖一下。
    sourceState.width = CAPTURE_W;
    writeMode();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rtcMode, ...sourceState }));
    return;
  }

  // 页面按自己测到的往返延迟调流畅模式的码率：走 DERP 中继（200ms+）时 3Mbps 只会一直丢包，
  // 压到 1Mbps/10fps 反而更顺。
  if (url.pathname === '/rtc-quality' && req.method === 'POST') {
    const q = rtc.setQuality(Number(url.searchParams.get('kbps') || 0), Number(url.searchParams.get('fps') || 0));
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, ...q }));
    return;
  }
      // 手机端「命令」面板：直接在这台电脑上跑一条 PowerShell 并回显结果。
  // VMware 控制台这类拒绝合成输入的窗口没法用触摸操作，但命令可以走这里；
  // 也方便在外面临时查状态、重启服务。访问权限与页面一致（凭 key，且只监听私有网卡）。
  if (url.pathname === '/exec' && req.method === 'POST') {
    // 这条比其他路由更危险（等于任意代码执行），所以不吃"本机自连"的豁免：
    // 必须带 key，而且必须 application/json —— 网页表单只能发 text/plain / urlencoded，
    // 拦住 CSRF：恶意网页光靠 <form> 是打不进来的。
    const ct = String(req.headers['content-type'] || '');
    if (url.searchParams.get('k') !== KEY || ct.indexOf('application/json') < 0) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, out: '', err: 'forbidden' }));
      return;
    }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 256 * 1024) req.destroy(); });
    req.on('end', () => {
      let cmd = '';
      try { cmd = String((JSON.parse(body || '{}') || {}).cmd || ''); } catch (e) {}
      if (!cmd.trim()) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, out: '', err: '命令为空' }));
        return;
      }
      const t0 = Date.now();
      // 先切 UTF-8 再跑：powershell.exe 默认按控制台代码页（中文系统 GBK）往管道写，
      // 直接用编码 utf8 读会得到乱码。这两行只影响本进程的输出编码，不改用户命令的语义。
      const wrapped = '$ProgressPreference="SilentlyContinue";'
        + '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;'
        + '$OutputEncoding=[System.Text.Encoding]::UTF8;'
        + cmd;
      // 兜底：execFile 的 timeout 只保证"结束子进程"，如果命令拉起了孙进程占住管道，
      // 回调可能迟迟不来，页面就会一直转"执行中…"。这里硬等 62 秒后自己回一次。
      let replied = false;
      const reply = (payload) => {
        if (replied) return;
        replied = true;
        try {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
          res.end(JSON.stringify(payload));
        } catch (e) {}
      };
      const guard = setTimeout(() => {
        console.log('exec: guard timeout ' + JSON.stringify(cmd.slice(0, 100)));
        reply({ ok: false, code: -1, out: '', err: '超过 60 秒没有返回（命令可能还在跑，或被它拉起的子进程占住了输出）', ms: Date.now() - t0 });
      }, 62000);
      guard.unref?.();
      execFile('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', wrapped],
        { timeout: 60000, maxBuffer: 16 * 1024 * 1024, windowsHide: true, encoding: 'utf8' },
        (err, stdout, stderr) => {
          clearTimeout(guard);
          const ms = Date.now() - t0;
          console.log('exec: ' + JSON.stringify(cmd.slice(0, 100)) + ' -> ' + (err ? ('err ' + (err.code || '')) : 'ok') + ' ' + ms + 'ms');
          // 超时被杀时 stderr 是空的，只报「失败(1)」用户看不懂，这里补一句人话
          let errText = String(stderr || '').slice(-8000);
          if (!errText && err) {
            if (err.killed || err.signal) errText = '命令超过 60 秒被终止（可能还在跑，或需要交互输入）';
            else if (err.code === 'ENOENT') errText = '找不到 powershell.exe';
            else if (typeof err.message === 'string' && err.message) errText = err.message;
          }
          reply({
            ok: !err,
            code: err ? (err.code || 1) : 0,
            out: String(stdout || '').slice(-20000),
            err: errText,
            ms,
          });
        });
    });
    return;
  }

      if (url.pathname === '/cursor') {
        const t = Date.now();
        let c = input.cursor();
        if (c.x < 0) { input.send({ t: 'cursor' }); c = input.cursor(); }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ x: c.x, y: c.y, t }));
        return;
      }

  // ---- 实验版 E2b：高清裁剪（比 OCR 重画可靠得多）---------------------------
  // 视频是 1920x1200 有损压缩的缩略图，放大 1.7 倍就是糊的；服务端手里有
  // 2560x1600 的原始帧。放大停手时把这块按原始像素切回来（JPEG q86），
  // 客户端直接贴上去盖住视频层 —— 真像素，没有字体差异、没有重画错位。
  // 实测 1000x700 区域：126KB / 106ms（OCR 重画要 1700ms）。
  if (url.pathname === '/exp/hidpi' && req.method === 'POST') {
    const cfg = expConfig();
    if (cfg.enabled !== true) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"experiments disabled"}'); return; }
    let body = '';
    req.on('data', (c2) => { body += c2; if (body.length > 8 * 1024) req.destroy(); });
    req.on('end', async () => {
      const t0 = Date.now();
      try {
        const up = await ensureOcr();
        if (!up) throw new Error('高清抓帧服务起不来');
        const r = await fetch('http://127.0.0.1:' + EXP_OCR_PORT + '/hidpi', {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body,
          signal: AbortSignal.timeout(15000),
        });
        if (!r.ok) throw new Error('hidpi ' + r.status);
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          'content-type': 'image/jpeg',
          'content-length': buf.length,
          'x-rect': r.headers.get('x-rect') || '',
          'x-ms': String(Date.now() - t0),
          'cache-control': 'no-store',
        });
        res.end(buf);
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: String(e && e.message || e), ms: Date.now() - t0 }));
      }
    });
    return;
  }

  // 2026-11-13：C 方案心跳 + 主人归属下发（页面每 2~3 秒调一次）。
  //   ① 服务端借此记住"这台设备还在看"（主路主人租约 10 分钟靠它续，见 primaryOwnerAlive）
  //   ② 回 owner / ownerHeld，让页面把"我是不是主路主人"的标记刷成实时的
  //      （原来只在分流那一刻记一次，租约转移后页面还以为自己是主人，改档被拒却不知道为什么）
  if (url.pathname === '/hb') {
    const c = String(url.searchParams.get('client') || '').slice(0, 40);
    let owner = false, ownerHeld = false;
    try {
      owner = s2OwnerIsPrimary(c);
      ownerHeld = !!PRIMARY_OWNER.client && PRIMARY_OWNER.client !== c && primaryOwnerAlive();
    } catch { }
    try {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, owner: owner, ownerHeld: ownerHeld, perSession: PER_SESSION_Q }));
    } catch { }
    return;
  }
  if (url.pathname === '/sources') {
    // 这里**绝对不能**同步枚举窗口：页面每 2 秒轮询一次，一旦阻塞事件循环，
    // 音频管道读不动（听感发糊/断续）、视频 feed 停、页面探针超时判冻结后重连。
    // 详见 refreshSourcesAsync 上面的注释。
    try {
      const nowTs = Date.now();
      if (!sourcesCache.out) {
        // 冷启动还没有缓存：异步等一次（只会发生在页面刚打开时）
        refreshSourcesAsync().then(() => {
          try {
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
            res.end(sourcesCache.out || '{"ok":true,"items":[],"windows":[],"monitors":[]}');
          } catch { }
        });
        return;
      }
      if (nowTs - sourcesCache.at > 600) { try { refreshSourcesAsync(); } catch { } }   // 后台刷新，请求不等
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(sourcesCache.out);
    } catch (e) { res.writeHead(503, { 'content-type': 'text/plain' }); res.end('sources failed: ' + e.message); }
    return;
  }

  if (url.pathname === '/mode' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 4096) req.destroy(); });
    req.on('end', () => {
      try {
        const m = JSON.parse(body || '{}');
        const before = JSON.stringify(sourceState);
        if (m.mode === 'mjpeg' || m.mode === 'raw') sourceState.mode = m.mode;
        if (Number.isInteger(m.monitor)) sourceState.monitor = m.monitor;
        const prevWindow = sourceState.window;
        if (Number.isInteger(m.window)) sourceState.window = m.window;
        // 改动（独立审查 M3）：宽度必须钳制在 [0, CAP_W]。
        // 原来原样收下客户端给的值，前端又另外硬编码着 2560/1280，
        // 于是 P0-3 "按实际抓屏宽度自适应"的修复在 /mode 这条路上被架空了：
        // 传一个 99999 就会让抓屏进程去申请一张巨大的图（内存/CPU 白烧）。
        if (Number.isInteger(m.width)) {
          sourceState.width = Math.max(0, Math.min(CAPTURE_W, Math.round(m.width)));
        }
        const unchanged = JSON.stringify(sourceState) === before;
        // 值没变就别重写控制文件：capture 看到文件变化会重启抓屏循环（画面会卡一下）。
        // 页面每次打开都会 postMode({})，重复点同一个来源也是同样的情况。
        if (!unchanged) writeMode();
        // 切到某个窗口时把它提到最前面：否则它在别的窗口后面时，截到的会被遮住，
        // 而且注入的点击也会落到挡在前面的窗口上。
        if (sourceState.window && sourceState.window !== prevWindow) {
          input.send({ t: 'focus', hwnd: sourceState.window });
          console.log('screen-server: raise window 0x' + sourceState.window.toString(16));
        }
        if (!unchanged) console.log('screen-server: source -> ' + JSON.stringify(sourceState));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(sourceState));
      } catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }

  // ---- 实验版 E2：矢量文字层 -------------------------------------------------
  // 把请求转发给常驻的 Python OCR 服务（默认 127.0.0.1:8777）。这个服务由本进程
  // **按需自动拉起**（ensureOcr），不需要用户手动开窗口。
  // 为什么不在 Node 里做 OCR：RapidOCR 是 Python 生态，模型加载一次 ~640ms，
  // 必须常驻；Node 这边只负责鉴权、转发和拉起，挂了也只影响文字层，不影响画面。
  if (url.pathname === '/exp/ocr' && req.method === 'POST') {
    const cfg = expConfig();
    if (cfg.enabled !== true) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"experiments disabled"}'); return; }
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 8 * 1024) req.destroy(); });
    req.on('end', async () => {
      const t0 = Date.now();
      try {
        const up = await ensureOcr();
        if (!up) throw new Error('OCR 服务起不来（没找到 Python？见 ocr.log）');
        const r = await fetch('http://127.0.0.1:' + EXP_OCR_PORT + '/ocr', {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body,
          signal: AbortSignal.timeout(15000),
        });
        const txt = await r.text();
        res.writeHead(r.status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(txt);
      } catch (e) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          ok: false,
          error: 'OCR 服务没响应',
          detail: String(e && e.message || e),
          ms: Date.now() - t0,
        }));
      }
    });
    return;
  }

  if (url.pathname === '/input' && req.method === 'POST') {
    // 触屏反馈探针：只在"一段连续输入"的**第一个事件**打点（间隔 >120ms 视为新一段）
    touchProbeMark();
    let body = '';
    req.on('data', (c) => { body += c; if (body.length > 64 * 1024) req.destroy(); });
    req.on('end', () => {
      try {
        const m = JSON.parse(body || '{}');
        const evs = Array.isArray(m.events) ? m.events : (m.t ? [m] : []);
        const __b = ++INPUT_BATCH;
        for (const ev of evs) { input.send(ev); inputNote(ev, 'http', __b); }
        INPUT_STATS.http += evs.length;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sent: evs.length, ...input.stats() }));
      } catch { res.writeHead(400); res.end('bad json'); }
    });
    return;
  }
  // ---- Service Worker（让手机能"安装到桌面"）--------------------------------
  // 为什么必须有一个：安卓 Chrome 判断"能不能装成 App"时要求存在带 fetch 事件的
  // service worker。没有它，manifest 再完整也不会弹安装提示。
  //
  // 但这里**故意不做任何缓存**：fetch 处理器什么都不拦截，让浏览器照常走网络。
  // 理由：页面是 server 端渲染的，一旦缓存住，改了 page.mjs 客户会一直看到旧页面——
  // 这类"更新不生效"的问题排查成本极高。安装能力靠 SW 存在，性能靠网络，两不耽误。
  // 本地 CA 公钥（供手机下载安装，安装后 https 受信任、可安装成 App）
  if (url.pathname === '/ca.crt') {
    try {
      const caBytes = readFileSync(join(HERE, 'lan-ca.crt'));
      res.writeHead(200, {
        'content-type': 'application/x-x509-ca-cert',
        'content-disposition': "attachment; filename*=UTF-8''PhoneAccess-CA.crt",
        'cache-control': 'no-store'
      });
      res.end(caBytes);
    } catch (e) {
      try { res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' }); res.end('CA 还没生成（先在电脑上开一次离线模式）'); } catch { }
    }
    return;
  }
  // ---- 游戏列表 / 添加游戏（2026-11-07）------------------------------------
  // 目的：让用户不用进 Sunshine 的英文后台就能把游戏加进 Moonlight。
  // 安全与防 bug 的几条底线：
  //   · 只接受「Steam 库里真实存在」的 appid，或「真实存在的绝对路径 exe」——不接受任意命令字符串
  //   · 加之前先查 Sunshine 现有应用，同 cmd 就返回 duplicate，不重复添加
  //   · Sunshine 不可用时返回 ok:false + 原因，页面显示红字，不抛异常
  function steamLibDirs() {
    const roots = new Set();
    try {
      const reg = require('node:child_process').execFileSync('reg.exe', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true });
      const m = String(reg || '').match(/SteamPath\s+REG_SZ\s+(.+)/i);
      if (m) roots.add(String(m[1]).trim());
    } catch (e) { }
    for (const d of ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam', 'D:\\Steam']) {
      try { if (existsSync(d)) roots.add(d); } catch (e) { }
    }
    const libs = new Set();
    for (const r of roots) {
      const rr = String(r).replace(/\//g, '\\');
      libs.add(rr);
      try {
        const vdf = readFileSync(join(rr, 'steamapps', 'libraryfolders.vdf'), 'utf8');
        for (const mm of String(vdf).matchAll(/"path"\s+"([^"]+)"/g)) libs.add(String(mm[1]).replace(/\//g, '\\'));
      } catch (e) { }
    }
    const out = [];
    for (const d of libs) { try { if (existsSync(join(d, 'steamapps'))) out.push(d); } catch (e) { } }
    return out;
  }
  function steamGames() {
    const list = [];
    const seen = new Set();
    for (const lib of steamLibDirs()) {
      const appsDir = join(lib, 'steamapps');
      let files = [];
      try { files = readdirSync(appsDir).filter((f) => /^appmanifest_\d+\.acf$/i.test(f)); } catch (e) { continue; }
      for (const f of files) {
        try {
          const t = readFileSync(join(appsDir, f), 'utf8');
          const appid = (String(t).match(/"appid"\s+"(\d+)"/) || [])[1] || '';
          const name = (String(t).match(/"name"\s+"([^"]*)"/) || [])[1] || '';
          const dir = (String(t).match(/"installdir"\s+"([^"]*)"/) || [])[1] || '';
          if (!appid || !name || seen.has(appid)) continue;
          if (/^(Steamworks|Proton|Steam Linux Runtime|SteamVR|Steam Client|Steam Console)/i.test(name)) continue;
          const full = dir ? join(appsDir, 'common', dir) : '';
          seen.add(appid);
          list.push({ appid: appid, name: name, dir: full, installed: !!(full && existsSync(full)) });
        } catch (e) { }
      }
    }
    list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
    return list;
  }
  function sunshineAppList(cb) {
    sunshineApi('GET', '/api/apps?unique_id=1', null, 6000).then((r) => {
      if (!r || !r.ok) { try { cb(new Error('sunshine-offline'), []); } catch (e) { } return; }
      let apps = [];
      try { const j = JSON.parse(r.body); apps = Array.isArray(j.apps) ? j.apps : []; } catch (e) { }
      cb(null, apps);
    });
  }
  if (url.pathname === '/game-list') {
    const games = steamGames();
    sunshineAppList((err, apps) => {
      const added = new Set();
      for (const a of apps) {
        const m = String((a && a.cmd) || '').match(/steam:\/\/rungameid\/(\d+)/i);
        if (m) added.add(m[1]);
      }
      try {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, sunshine: !err, games: games.map((g) => Object.assign({}, g, { added: added.has(g.appid) })) }));
      } catch (e) { }
    });
    return;
  }
  // ---- 移除游戏（2026-11-07）--------------------------------------------
  // 只允许删除「cmd 精确等于 steam://rungameid/<appid>」的条目，避免误删 Desktop / Steam Big Picture。
  // Sunshine 的 DELETE 按下标删，删除后下标会变，所以每次现查现删。
  if (url.pathname === '/game-remove' && req.method === 'POST') {
    const rreply = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch (e) { } };
    readBody(req, 4096).then((b) => {
      let m = {};
      try { m = JSON.parse(String(b || '{}')); } catch (e) { rreply(400, { ok: false, error: '请求格式不对' }); return; }
      const id = String(m.appid || '').replace(/[^0-9]/g, '').slice(0, 10);
      if (!id) { rreply(400, { ok: false, error: '缺少 appid' }); return; }
      const want = ('steam://rungameid/' + id).toLowerCase();
      sunshineAppList((err, apps) => {
        if (err) { rreply(503, { ok: false, error: 'Sunshine 面板没连上' }); return; }
        let idx = -1;
        for (let i2 = 0; i2 < apps.length; i2++) {
          if (String((apps[i2] && apps[i2].cmd) || '').trim().toLowerCase() === want) { idx = i2; break; }
        }
        if (idx < 0) { rreply(404, { ok: false, error: '列表里没有这个游戏（可能已经删掉了）' }); return; }
        sunshineApi('DELETE', '/api/apps/' + idx, null, 8000).then((r) => {
          let ok = false;
          try { const j = JSON.parse(r.body); ok = !!(j && j.status); } catch (e) { ok = false; }
          if (ok) rreply(200, { ok: true, removed: true });
          else rreply(500, { ok: false, error: 'Sunshine 拒绝删除' });
        });
      });
    });
    return;
  }
  if (url.pathname === '/game-add' && req.method === 'POST') {
    const greply = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch (e) { } };
    readBody(req, 8192).then((b) => {
      let m = {};
      try { m = JSON.parse(String(b || '{}')); } catch (e) { greply(400, { ok: false, error: '请求格式不对' }); return; }
      let name = '';
      let cmd = '';
      let workDir = '';
      if (m.appid) {
        const id = String(m.appid).replace(/[^0-9]/g, '').slice(0, 10);
        if (!id) { greply(400, { ok: false, error: '游戏 ID 不合法' }); return; }
        const g = steamGames().find((x) => x.appid === id);
        if (!g) { greply(404, { ok: false, error: 'Steam 库里没找到这个游戏（先确认已安装）' }); return; }
        name = g.name;
        cmd = 'steam://rungameid/' + g.appid;
        workDir = g.dir || '';
      } else if (m.exePath) {
        const raw = String(m.exePath).trim().replace(/^"|"$/g, '');
        if (!/^[A-Za-z]:\\/.test(raw)) { greply(400, { ok: false, error: '请填完整的 exe 路径（例如 D:\\Games\\游戏\\game.exe）' }); return; }
        if (!/\.exe$/i.test(raw)) { greply(400, { ok: false, error: '只能添加 .exe 文件' }); return; }
        try { if (!existsSync(raw)) { greply(404, { ok: false, error: '这个路径不存在' }); return; } } catch (e) { greply(400, { ok: false, error: '路径检查失败' }); return; }
        name = String(m.name || '').trim().slice(0, 80) || raw.split('\\').pop().replace(/\.exe$/i, '');
        cmd = raw;
        workDir = raw.replace(/\\[^\\]+$/, '');
      } else {
        greply(400, { ok: false, error: '缺少 appid 或 exePath' });
        return;
      }
      sunshineAppList((err, apps) => {
        if (err) { greply(503, { ok: false, error: 'Sunshine 面板没连上（先确认串流组件在运行）' }); return; }
        const dup = apps.find((a) => String((a && a.cmd) || '').trim().toLowerCase() === cmd.toLowerCase());
        if (dup) { greply(200, { ok: true, duplicate: true, name: dup.name || name }); return; }
        const body = { name: name, cmd: cmd, 'auto-detach': true, 'wait-all': true, index: -1 };
        if (workDir) body['working-dir'] = workDir;
        sunshineApi('POST', '/api/apps', body, 10000).then((r) => {
          let ok = false; let msg = '';
          try { const j = JSON.parse(r.body); ok = !!(j && j.status); msg = (j && j.error) || ''; } catch (e) { ok = false; }
          if (ok) greply(200, { ok: true, added: true, name: name });
          else greply(500, { ok: false, error: 'Sunshine 拒绝添加：' + (msg || ('HTTP ' + (r.httpStatus || '?'))) });
        });
      });
    });
    return;
  }
  // ---- 定时开关机（2026-11-07）：规则存 power-schedule.json，引擎是 power-apply.ps1 ----
  // 设计要点（第一版踩过坑）：
  //   · 查询任务状态不要跑 PowerShell（在服务进程里会卡住、接口超时）——用原生 schtasks /query /fo csv 很快；
  //   · 应用规则才需要 PowerShell（ScheduledTasks 模块建 WakeToRun 任务），**异步执行**，立刻返回；
  //     页面随后轮询 /power/status 看结果。
  const sendJson = (code, obj) => { try { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj)); } catch (e) { } };
  if (url.pathname === '/power/status' || url.pathname === '/power/apply') {
    const pjson = join(HERE, 'power-schedule.json');
    const plast = join(HERE, 'power-last.json');
    const toolPs = join(HERE, 'power-apply.ps1');
    const readJson = (f, dflt) => { try { return JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { return dflt; } };
    const docS = readJson(pjson, { enabled: false, rules: [] });
    const last = readJson(plast, null);

    // 规则校验（页面先校验一次，这里是最后一道，防止绕过页面直接打接口）
    const bad = [];
    const normRules = (arr) => {
      const out = [];
      const seen = {};
      const list = Array.isArray(arr) ? arr.slice(0, 20) : [];
      list.forEach((r, i) => {
        const n = i + 1;
        let id = String((r && r.id) || ('r' + n)).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || ('r' + n);
        const mode = (r && r.mode) === 'shutdown' ? 'shutdown' : 'hibernate';
        const repeat = (r && (r.repeat === 'weekdays' || r.repeat === 'weekend' || r.repeat === 'once')) ? r.repeat : 'daily';
        const offRaw = String((r && r.offTime) || '').slice(0, 5);
        const wakeRaw = String((r && r.wakeTime) || '').slice(0, 5);
        const okTime = (t) => /^([01]?\d|2[0-3]):[0-5]\d$/.test(t);
        const padTime = (t) => {
          const m = /^(\d{1,2}):([0-5]\d)$/.exec(t);
          return m ? (String(m[1]).padStart(2, '0') + ':' + m[2]) : t;
        };
        const okDate = (s) => {
          if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
          const d = new Date(s + 'T00:00:00');
          return !isNaN(d.getTime());
        };
        const addDay = (s, n) => {
          const d = new Date(s + 'T00:00:00');
          d.setDate(d.getDate() + n);
          return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
        };
        if (seen[id]) { bad.push('第 ' + n + ' 条：编号重复'); return; }
        seen[id] = 1;
        if (!okTime(offRaw)) { bad.push('第 ' + n + ' 条：关机/休眠时间格式不对'); return; }
        if (wakeRaw && !okTime(wakeRaw)) { bad.push('第 ' + n + ' 条：唤醒时间格式不对'); return; }
        const offTime = padTime(offRaw);
        const wakeTime = wakeRaw ? padTime(wakeRaw) : '';
        let offDate = String((r && (r.offDate || r.date)) || '').replace(/[^0-9-]/g, '').slice(0, 10);
        let wakeDate = String((r && r.wakeDate) || '').replace(/[^0-9-]/g, '').slice(0, 10);
        if (repeat === 'once') {
          if (!okDate(offDate)) { bad.push('第 ' + n + ' 条：选「仅一次」要选休眠日期'); return; }
          const offAt = new Date(offDate + 'T' + offTime + ':00');
          if (isNaN(offAt.getTime())) { bad.push('第 ' + n + ' 条：休眠日期不合法'); return; }
          if (offAt.getTime() <= Date.now()) {
            // 2026-11-13：历史里可能留着已过期的「仅一次」规则（用户没删）。不要因为它
            // 让整份新规则保存失败（实测旧规则 rmwdpeegn 日期已过会挡住保存）。
            // 启用的过期规则直接跳过（下次应用时从列表消失）；停用的保留，方便用户自己删。
            if (r && r.enabled === false) {
              // 停用规则不参与任务创建，日期原样保留
            } else {
              try { console.log('[power] 跳过已过期的仅一次规则 ' + id + '（' + offDate + ' ' + offTime + '）'); } catch (e) { }
              return;
            }
          }
          if (wakeTime) {
            if (wakeDate) {
              if (!okDate(wakeDate)) { bad.push('第 ' + n + ' 条：唤醒日期不合法'); return; }
            } else {
              // 兼容旧规则（只有 date）：唤醒时间不晚于休眠 → 自动顺延到次日
              wakeDate = addDay(offDate, wakeTime <= offTime ? 1 : 0);
            }
            const wakeAt = new Date(wakeDate + 'T' + wakeTime + ':00');
            if (isNaN(wakeAt.getTime())) { bad.push('第 ' + n + ' 条：唤醒日期不合法'); return; }
            if (wakeAt.getTime() <= offAt.getTime()) { bad.push('第 ' + n + ' 条：唤醒必须晚于休眠'); return; }
          } else {
            wakeDate = '';
          }
        } else {
          if (wakeTime && wakeTime === offTime) { bad.push('第 ' + n + ' 条：唤醒时间和关机时间一样'); return; }
          offDate = '';
          wakeDate = '';
        }
        // 2026-11-09：enabled 必须原样存回来，否则页面一重绘就默认勾上（用户点了取消又弹回来）
        const ruleOn = (r && r.enabled === false) ? false : true;
        out.push({ id, mode, repeat, offDate, wakeDate, offTime, wakeTime, enabled: ruleOn, date: offDate });
      });
      return out;
    };

    if (url.pathname === '/power/status') {
      // 引擎写完 power-last.json（at 时间晚于提交时刻）就解除 busy，页面不用干等
      if (globalThis.__paPowerBusy && globalThis.__paPowerAppliedAt && last && last.at) {
        try {
          const lastMs = new Date(String(last.at).replace(' ', 'T')).getTime();
          if (lastMs >= Number(globalThis.__paPowerAppliedAt) - 2000) { globalThis.__paPowerBusy = false; }
        } catch (e) { }
      }
      // 2026-11-08：schtasks 在普通权限下**看不到 SYSTEM 身份的唤醒任务**（实测踩坑），
  // 只查实时列表会让页面以为唤醒任务没了。这里把引擎上次的 tasks 结果补进来（同名的以实时为准）。
  const mergeTasks = (live, eng) => {
    const out = Array.isArray(live) ? live.slice() : [];
    const src = Array.isArray(eng) ? eng : [];
    for (const t of src) {
      if (!t || !t.name) continue;
      if (!out.some((x) => x && x.name === t.name)) out.push(t);
    }
    return out;
  };
  const finish = (tasks) => {
        try {
          sendJson(200, {
            ok: true,
            enabled: !!docS.enabled,
            // 2026-11-09：旧数据里没有 enabled 字段（历史规则），按"启用"补默认值。
            // 不补的话，页面拿到 undefined 会按"启用"显示，但保存一遍后又变了，行为不一致。
            rules: (Array.isArray(docS.rules) ? docS.rules : []).map((r) => Object.assign({}, r, { enabled: !(r && r.enabled === false) })),
            updatedAt: docS.updatedAt || '',
            tasks: (globalThis.__paMergedTasks = mergeTasks(tasks, last && last.tasks)),
            // 2026-11-16：唤醒后保持系统运行的分钟数（页面显示 + 编辑用）
            wakeHoldMin: (function () {
              const v = Number(docS && docS.wakeHoldMin);
              return (Number.isFinite(v) && v >= 30) ? Math.min(Math.round(v), 720) : 30;
            })(),
            busy: !!globalThis.__paPowerBusy,
            // 2026-11-07：自用版「唤醒后不要求登录」的开关状态（页面显示用）
            unlockOnWake: !!(readJson(join(HERE, 'product.config.json'), {}).security || {}).unlockOnWake,
  // 2026-11-08：页面按 profile 决定是否显示「唤醒后不要求登录」（发布版隐藏）
  profile: String((readJson(join(HERE, 'product.config.json'), {}).profile) || 'selfuse'),
            // 2026-11-08 功能检测：规则里有唤醒时间、但系统里没有对应的唤醒任务 → 今晚不会自动醒。
            // 实测踩过：唤醒任务会因非提权应用/清理而悄悄丢失，页面必须能提示重建（否则用户以为设好了）。
            // 2026-11-16 修正：唤醒任务是 **SYSTEM 身份** 注册的，普通用户（包括本服务）用 schtasks
            // 根本查不到它；原来只看 mergedTasks.some(t => t.wake)，每次 StatusOnly 刷新把 tasks 覆盖成
            // "只有休眠任务"后就会误报缺失。现在优先信任引擎的 applied 报告：上次应用成功且建出了
            // -唤醒 任务、且没有 errors，就认为唤醒任务存在。
            wakeMissing: (Array.isArray(docS.rules) ? docS.rules : []).some((r) => r && r.wakeTime) && !(
              (last && last.ok !== false && Array.isArray(last.applied) && last.applied.some((n) => /-唤醒$/.test(String(n)))
                && !(Array.isArray(last.errors) && last.errors.length))
              || (globalThis.__paMergedTasks || []).some((t) => t && t.wake)
            ),
            // 2026-11-16：把「上次应用结果」也交给页面 —— 用户能看到到底成没成、失败原因是什么、
            // 以及建出了哪些任务。原来这些只写在 power-engine.log 里，页面上完全看不到。
            lastApply: (last && !last.statusOnly) ? {
              at: String(last.at || ''),
              ok: last.ok !== false,
              applied: Array.isArray(last.applied) ? last.applied : [],
              removed: Array.isArray(last.removed) ? last.removed : [],
              skipped: Array.isArray(last.skipped) ? last.skipped : [],
              errors: Array.isArray(last.errors) ? last.errors : [],
              warnings: Array.isArray(last.warnings) ? last.warnings : [],
              wakeBuilt: Array.isArray(last.applied) && last.applied.some((n) => /-唤醒$/.test(String(n)))
            } : null,
            last: last || null
          });
        } catch (e) { }
      };
      // 没有引擎结果（或超过 15 分钟）时，后台补一次 StatusOnly：页面就能显示"是否支持休眠/唤醒定时器状态"
      try {
        const stale = !last || !last.at || (Date.now() - new Date(String(last.at).replace(' ', 'T')).getTime() > 15 * 60 * 1000);
        if (stale && !globalThis.__paPowerDiag) {
          globalThis.__paPowerDiag = true;
          // 2026-11-16：StatusOnly 原来写的是 power-last.json —— 它会把真正的"应用结果"
          // （含 applied/errors）覆盖成一份 statusOnly:true 的查询结果，导致页面丢失
          // "上次应用成功/失败"、并让 wakeMissing 误报。现在改成写独立的 power-status.json。
          const statusJson = join(HERE, 'power-status.json');
          const dd = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', toolPs, '-JsonPath', pjson, '-StatusOnly', '-OutPath', statusJson], { windowsHide: true, stdio: 'ignore' });
          dd.on('error', () => { globalThis.__paPowerDiag = false; });
          dd.on('close', () => { globalThis.__paPowerDiag = false; });
          const clear = setTimeout(() => { globalThis.__paPowerDiag = false; }, 20000);
          clear.unref?.();
        }
      } catch (e) { }
      const guard = setTimeout(() => finish([]), 3000);
      guard.unref?.();
      try {
        const ch = spawn('cmd.exe', ['/c', 'chcp 65001 >nul && schtasks /query /fo csv /nh'], { windowsHide: true });
        let out = '';
        ch.stdout.on('data', (d) => { out += d; });
        ch.on('close', () => {
          clearTimeout(guard);
          const tasks = [];
          for (const line of String(out || '').split(/\r?\n/)) {
            if (line.indexOf('轻屏-电源-') < 0) continue;
            const cols = line.split('","').map((x) => x.replace(/^"|"$/g, ''));
            if (cols.length < 3) continue;
            const nm = cols[0].replace(/^\\+/, '');   // schtasks 的反斜杠前缀（\轻屏-电源-…）
            tasks.push({ name: nm, next: cols[1], state: cols[2], wake: /-唤醒$/.test(nm) });
          }
          finish(tasks);
        });
        ch.on('error', () => { clearTimeout(guard); finish([]); });
      } catch (e) { clearTimeout(guard); finish([]); }
      return;
    }

    // /power/apply
    readBody(req, 64 * 1024).then((body) => {
      let m = {};
      try { m = JSON.parse(String(body || '{}')); } catch { sendJson(400, { ok: false, error: '请求格式不对' }); return; }
      // 2026-11-09 诊断：把每次 apply 的原始请求记下来。
      // 排查"页面显示加了规则、保存后却变少"——需要确认到底是请求里就少，还是被 normRules 丢弃了。
      try {
        const dbg = join(HERE, 'power-apply-requests.log');
        appendFileSync(dbg, '[' + new Date().toISOString() + '] 收到 ' + (Array.isArray(m.rules) ? m.rules.length : '?') + ' 条: '
          + JSON.stringify((m.rules || []).map((r) => ({ id: r && r.id, off: r && r.offTime, wake: r && r.wakeTime, repeat: r && r.repeat, enabled: r && r.enabled })))
          + '\n', 'utf8');
      } catch (eDbg) { }
      const rules = normRules(m.rules);
      try {
        const dbg = join(HERE, 'power-apply-requests.log');
        if (bad.length) appendFileSync(dbg, '  -> 校验失败 ' + bad.length + ' 条: ' + bad.join(' | ') + '\n', 'utf8');
        else appendFileSync(dbg, '  -> 通过 ' + rules.length + ' 条\n', 'utf8');
      } catch (eDbg2) { }
      if (bad.length) { sendJson(400, { ok: false, error: bad[0], errors: bad }); return; }
      if (globalThis.__paPowerBusy) { sendJson(429, { ok: false, busy: true, error: '上一次应用还没完成，请等几秒再试' }); return; }
      const doc = { enabled: m.enabled !== false, rules, updatedAt: new Date().toISOString() };
      // 2026-11-16：唤醒后保持系统运行的分钟数（默认 30，最小 30，上限 720=12h）。
      // 为什么要这个：唤醒任务原来是 `cmd.exe /c exit`，叫醒一秒就结束，系统立刻睡回去，
      // 实测表现是"7:30 醒了又睡、醒了又睡"。现在唤醒后保持 N 分钟（屏幕仍黑，等人连上）。
      let holdMin = 30;
      try {
        const hv = Number(m.wakeHoldMin);
        if (Number.isFinite(hv) && hv >= 30) holdMin = Math.min(Math.round(hv), 720);
      } catch { }
      doc.wakeHoldMin = holdMin;
      try { writeFileSync(pjson, JSON.stringify(doc, null, 2), 'utf8'); }
      catch (e) { sendJson(500, { ok: false, error: '写配置失败：' + String((e && e.message) || e) }); return; }
      // 2026-11-07：可选携带 unlockOnWake（自用版「唤醒后不要求登录」开关）。
      // 写进 product.config.json，真正的落地由提权运行的 power-apply.ps1 调 unlock-on-wake.ps1 完成。
      if (typeof m.unlockOnWake === 'boolean') {
        try {
          const cfgPath = join(HERE, 'product.config.json');
          const cfg = JSON.parse(readFileSync(cfgPath, 'utf8').replace(/^\uFEFF/, ''));
          cfg.security = cfg.security || {};
          // 2026-11-08：发布版禁止开启「唤醒后不要求登录」——自用便利模式会让走到电脑前的人直接用。
          const profNow = String(cfg.profile || 'selfuse');
          cfg.security.unlockOnWake = (profNow === 'release') ? false : !!m.unlockOnWake;
          writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        } catch (eCfg) { }
      }
      try {
        globalThis.__paPowerBusy = true;
        globalThis.__paPowerAppliedAt = Date.now();
        const logPath = join(HERE, 'power-engine.log');
        // 兜底：UAC 被拒绝 / 引擎没跑起来时，别让 busy 永远卡住（页面会一直显示"正在应用"）
        const busyGuard = setTimeout(() => {
          if (globalThis.__paPowerAppliedAt === appliedAtSnapshot) globalThis.__paPowerBusy = false;
        }, 70000);
        busyGuard.unref?.();
        const appliedAtSnapshot = globalThis.__paPowerAppliedAt;

        const hasWake = rules.some((r) => !!r.wakeTime);
        if (hasWake) {
          // 2026-11-07 实测（联想 83LT）：唤醒任务必须以 **SYSTEM 身份** 注册，固件才兑现 RTC 闹钟；
          // 用普通用户身份注册时 powercfg /waketimers 也能看到闹钟，但到点不醒。建 SYSTEM 任务要管理员，
          // 所以这里弹一次 UAC，让提权进程跑同一个引擎脚本；引擎自己把结果写进 power-last.json 与日志。
          const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
          const inner = "Start-Process -FilePath '" + psExe + "' -ArgumentList '" +
            ('-NoProfile -ExecutionPolicy Bypass -File "' + toolPs + '" -JsonPath "' + pjson + '" -OutPath "' + plast + '"').replace(/'/g, "''") +
            "' -Verb RunAs -WindowStyle Hidden";
          const ch = spawn(psExe, ['-NoProfile', '-Command', inner], { windowsHide: true, stdio: 'ignore' });
          ch.on('error', (e3) => {
            globalThis.__paPowerBusy = false;
            try { appendFileSync(logPath, '[' + new Date().toISOString() + '] elevated spawn error: ' + ((e3 && e3.message) || e3) + '\n', 'utf8'); } catch (e4) { }
          });
          ch.unref?.();
          sendJson(200, {
            ok: true, queued: true, busy: true, elevated: true, enabled: doc.enabled, rules: doc.rules,
            note: '已请求管理员授权：请在电脑上点「是」（定时唤醒必须以系统身份注册计划任务），之后约 5-15 秒完成'
          });
          return;
        }

        // 2026-11-07 改：不再 detached+ignore（那样失败时看不到任何线索），改成抓管道写日志，
        // 出了问题能在 power-engine.log 里直接看到 PowerShell 的报错。
        const ch = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', toolPs, '-JsonPath', pjson, '-OutPath', plast],
          { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
        let o = '', e2 = '';
        ch.stdout.on('data', (d) => { o += d; });
        ch.stderr.on('data', (d) => { e2 += d; });
        ch.on('error', (e3) => {
          globalThis.__paPowerBusy = false;
          try { appendFileSync(logPath, '[' + new Date().toISOString() + '] spawn error: ' + ((e3 && e3.message) || e3) + '\n', 'utf8'); } catch (e4) { }
        });
        ch.on('close', (code) => {
          globalThis.__paPowerBusy = false;
          try {
            appendFileSync(logPath, '[' + new Date().toISOString() + '] exit=' + code + '\n--- stdout ---\n' + String(o).slice(-4000) + '\n--- stderr ---\n' + String(e2).slice(-4000) + '\n', 'utf8');
          } catch (e4) { }
        });
        sendJson(200, { ok: true, queued: true, busy: true, enabled: doc.enabled, rules: doc.rules, note: '正在应用到系统（约 5-15 秒），稍后会自动刷新' });
      } catch (e) {
        globalThis.__paPowerBusy = false;
        sendJson(500, { ok: false, error: String((e && e.message) || e) });
      }
    });
    return;
  }
  // 2026-11-07：一键锁屏（远程用完随手锁上）。LockWorkStation 不需要管理员。
  if (url.pathname === '/lock') {
    if (req.method !== 'POST') { sendJson(405, { ok: false, error: 'POST only' }); return; }
    try {
      spawn('rundll32.exe', ['user32.dll,LockWorkStation'], { windowsHide: true, stdio: 'ignore' }).unref();
      sendJson(200, { ok: true });
    } catch (e) { sendJson(500, { ok: false, error: String((e && e.message) || e) }); }
    return;
  }  if (url.pathname === '/sw.js') {
    // 缓存"页面外壳"：手机装成 App 后，即使 Android 认为当前网络没互联网（无网 Wi-Fi/热点），
    // 从主屏幕打开也不会出现 Chrome 的恐龙离线页——先出缓存页面，再去连局域网。
    // 只接管页面导航（navigate），其余请求（接口/画面/文件）完全不拦。
    const sw = [
      // 2026-11-07：v2 → v3。v2 从不清理旧缓存，切网/断网时 SW 回落到缓存外壳，
      // 用户看到的就是**修复前的旧页面**（同样的 bug"又出现了"）。现在：
      //   1) 版本号变化会让浏览器重新 install；
      //   2) activate 时删掉所有非当前版本的 cache；
      //   3) 页面里带了 PA_PAGE_VER，设置→关于 能一眼看出是不是旧缓存。
      // 2026-11-13：CACHE 名带页面版本。以前固定 pa-shell-v3，页面更新后 Service Worker
      // 内容没变，浏览器不重装 SW，离线缓存外壳就一直是旧页面（手机设置里看到旧版本/旧布局）。
      // 现在每次页面版本变化都会触发新 SW install，并清掉旧 cache。
      // 2026-11-17（真机实测踩到的回退坑）：以前 CACHE 名带页面版本（pa-shell-版本号），
      // 于是每发一版就多一个**空缓存**；而 install 里 `c.add('/')` 不带密钥必然 401 → 新缓存永远是空的，
      // 设备导航 401 时 `caches.match` 跨缓存兜底 → 有可能拿到**更旧**的那份外壳，
      // 结果"服务端已经是最新页、设备却退回更旧的页面"（实测 App 里 pv 从 .55 退回旧版本）。
      // 现在缓存名固定，版本通过页面内容自然更新：拿到新页就覆盖同一份外壳，永远不会退回旧版本。
      "const CACHE = 'pa-shell';",
      "self.addEventListener('install', (e) => {",
      "  self.skipWaiting();",
      "  e.waitUntil((async () => {",
      "    // 2026-11-08：先把新外壳缓存成功，**再**删旧缓存。以前不管成功与否都删，",
      "    // 更新那一刻正好断网时会把唯一能用的离线外壳删掉，手机「添加到主屏幕」后打开白屏。",
      "    let ok = false;",
      "    try {",
      "      const c = await caches.open(CACHE);",
      "      await c.add(new Request('/', { cache: 'reload' }));",
      "      ok = true;",
      "    } catch (x) {}",
      "    if (ok) {",
      "      try { const ks = await caches.keys(); await Promise.all(ks.filter((k) => k !== CACHE).map((k) => caches.delete(k))); } catch (x) {}",
      "    }",
      "  })());",
      "});",
      "self.addEventListener('activate', (e) => {",
      "  // 只接管页面；清旧缓存放在 install 且仅在成功缓存新外壳后做（见上）。",
      "  e.waitUntil((async () => { try { await self.clients.claim(); } catch (x) {} })());",
      "});",
      // 2026-11-17（设备永远停在旧页面 → 已确认的根因）：装到主屏幕 / 用安卓壳打开时，导航请求
      // **不带 ?k=** → 服务端 401 → 这里只能吐缓存里的旧外壳 → 设备永远停在旧版本
      // （实测：服务端已是新版本，平板跑的还是旧页面，CSS/音频/花屏修复根本没到设备）。
      // 缓存的外壳 HTML 里本来就内嵌密钥，所以这里把它取回来补到导航请求上，
      // 让设备能真正拿到新页面；取不到就保持原行为（不影响任何已有能力）。
      "async function shellKey() {",
      "  try {",
      "    const ks = await caches.keys();",
      "    for (const k of ks) {",
      "      const c = await caches.open(k);",
      "      const hit = await c.match('/', { ignoreSearch: true });",
      "      if (!hit) continue;",
      "      const m = /KEY\\s*=\\s*\"([0-9a-f]{16,})\"/.exec(await hit.text());",
      "      if (m) return m[1];",
      "    }",
      "  } catch (x) {}",
      "  return '';",
      "}",
      // 2026-11-17：离线兜底**优先用当前缓存**，别再跨缓存乱拿（以前可能拿到更旧的一份外壳）。
      "async function pickShell(req) {",
      "  try { const c = await caches.open(CACHE); const h = await c.match(req, { ignoreSearch: true }); if (h) return h; } catch (x) {}",
      "  try { const h2 = await caches.match(req, { ignoreSearch: true }); if (h2) return h2; } catch (x) {}",
      "  return null;",
      "}",
      "self.addEventListener('fetch', (e) => {",
      "  const req = e.request;",
      "  if (req.mode !== 'navigate') return;   // 只接管页面本身",
      "  e.respondWith((async () => {",
      "    let url = req.url;",
      "    try {",
      "      const u = new URL(req.url);",
      "      if (!u.searchParams.get('k')) {",
      "        const k = await shellKey();",
      "        if (k) { u.searchParams.set('k', k); url = u.toString(); }",
      "      }",
      "    } catch (x) {}",
      "    try {",
      "      const fresh = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });",
      "      if (fresh && fresh.ok) { try { const c = await caches.open(CACHE); await c.put('/', fresh.clone()); } catch (e2) {} }",
      "      // 装出来的 App 打开 / 时可能没带 k、也没 cookie（服务端 401）：用缓存的外壳兜底，",
      "      // 外壳 HTML 里内嵌了密钥，页面自己能完成鉴权。",
      "      if (fresh && (fresh.status === 401 || fresh.status === 403)) { const cached = await pickShell(req); if (cached) return cached; }",
      "      return fresh;",
      "    } catch (err) {",
      "      const cached = await pickShell(req);",
      "      if (cached) return cached;",
      "      throw err;",
      "    }",
      "  })());",
      "});",
      ""
    ].join('\n');
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-cache',
      'service-worker-allowed': '/'
    });
    res.end(sw);
    return;
  }

  if (url.pathname === '/manifest.json') {
    const base = `http://${req.headers.host}/`;
    // 改动（第二轮 P0-1 / H1-r1）：
    //   1) start_url 不再拼 ?k=<KEY> —— 装出来的 App 打开 / 时，服务端会下发
    //      screen-key cookie（见下面 '/' 路由），下次进页面靠 cookie 认证，不靠 URL 里的密钥。
    //      原来那行等于把完整访问密钥写进响应体，谁 GET 一次清单谁就拿到钥匙。
    //   2) cache-control 从 max-age=86400 改成 no-store。
    // 改动（2026-10-30，真机 PWA 回归修复）：上面第 1 条的 cookie 方案在真机上走不通——
    //   安卓手机（2026-10-30 用户实机，小米 HyperOS）把页面装成 App 后，App 打开
    //   start_url '/' 时**既不带 cookie 也不带 ?k**，服务端直接 401「这个地址缺了钥匙」
    //   （浏览器里正常，是因为浏览器地址栏 URL 里本来就带着 k=）。安装出来的 web 应用
    //   不共享浏览器 cookie 存储（Safari 添加到主屏幕从不共享，安卓此机同样没共享），
    //   "下次靠 cookie 认证"这条假设不成立。
    //   所以 start_url 重新带上密钥。这次是安全的：/manifest.json 自 P0-1 起就在
    //   STRICT_AUTH_PATHS 里，裸 GET（不带 k / 不带 cookie / 不带有效短时 token）仍然 401；
    //   能读到这份清单的，只有已经拿着密钥的客户端，或渲染过页面的浏览器（页面 HTML 与
    //   入口二维码里本就含完整密钥）——清单带密钥没有新增任何暴露面。装出来的 App 打开
    //   start_url='/?k=<密钥>' 直接过鉴权，不依赖任何 cookie。
    //   代价：轮换了密钥后，旧 App 图标会失效（和旧书签一样），需要重新「添加到主屏幕」
    //   ——这与「我的远程入口」文档 §四 的既有口径一致。
    res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({
      name: '电脑画面', short_name: '电脑画面', start_url: '/?k=' + encodeURIComponent(KEY),
      display: 'fullscreen', orientation: 'landscape', background_color: '#0b0b0d', theme_color: '#15161a',
      icons: [
        { src: '/icon-192.png?v=' + ICON_V, sizes: '192x192', type: 'image/png' },
        { src: '/icon-512.png?v=' + ICON_V, sizes: '512x512', type: 'image/png' },
      ],
    }));
    return;
  }

  if (url.pathname === '/icon-192.png' || url.pathname === '/icon-512.png') {
    try {
      const png = readFileSync(join(HERE, url.pathname.slice(1)));
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'max-age=86400', 'content-length': png.length });
      res.end(png);
    } catch { res.writeHead(404); res.end('no icon'); }
    return;
  }


  // 2026-11-10：WebCodecs 自研接收端的 Worker 脚本。
  // 必须放在兜底鉴权之前 —— Worker 请求是浏览器自己发的，带不上 ?k=，
  // 而且它只是 RTP 解包 + VideoDecoder 的代码，不含任何密钥/画面/主机信息。
  // 2026-11-17（音质）：PCM 播放 Worklet（在主线程之外跑，页面解 120fps 视频也不会欠载）
  if (url.pathname === '/pcm-worklet.js') {
    try {
      const js = readFileSync(join(HERE, 'pcm-worklet.js'));
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(js);
    } catch (e) { res.writeHead(404); res.end('not found'); }
    return;
  }

  if (url.pathname === '/wc264-worker.js') {
    try {
      const js = readFileSync(join(HERE, 'wc264-worker.js'));
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
      res.end(js);
    } catch (e) { res.writeHead(404); res.end('not found'); }
    return;
  }

  if (!authorized(req, url)) {
    rejectAuth(req, res, url, ra);
    return;
  }

  if (url.pathname === '/') {
    // 2026-11-21【旧页面迁移】：客户机上可能缓存着**旧页面**（表现为 HUD 多一长串调试字段、
    // 更容易停在 H.264）。这里在页面分发处拦一道：客户端带来的 v= 与当前版本不一致时，
    // 先给一个只做跳转的引导页，用**当前版本号**重新请求 → 下一次必然命中真页面。
    // 防循环（用户明确要求，绝不能反复刷新导致崩溃）：
    //   ① 跳转目标里的 v 是服务端**硬编码的 PAGE_VER**，所以下一次请求一定带正确版本
    //      → 只有一跳，不可能来回；
    //   ② v 缺失（老页面从不带 v）时**不拦**，直接给真页面；
    //   ③ sessionStorage 计数，同一标签页第 3 次进来就不再拦（双保险）；
    //   ④ 引导页本身 no-store，且不写任何缓存状态。
    const _rawV = String(url.searchParams.get('v') || '');
    const _clv = (_rawV.match(/^[0-9][0-9.\-]{0,31}$/) || [''])[0];
    if (_clv && _clv !== PAGE_VER) {
      const _target = '/?k=' + encodeURIComponent(KEY) + '&v=' + encodeURIComponent(PAGE_VER);
      const _plain = '/?k=' + encodeURIComponent(KEY);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end('<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        + '<title>正在更新</title>'
        + '<body style="margin:0;background:#0d0f13;color:#dfe3ea;font:16px/1.6 system-ui,-apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh">'
        + '<div style="text-align:center;padding:20px"><div>正在更新到最新版…</div>'
        + '<div style="font-size:13px;color:#7d848c;margin-top:8px">' + _clv + ' → ' + PAGE_VER + '</div></div>'
        + '<script>(function(){var t=' + JSON.stringify(_target) + ',p=' + JSON.stringify(_plain) + ';'
        + 'try{var n=+(sessionStorage.getItem("paReloadN")||0);'
        + 'if(n>=2){location.replace(p);return;}'
        + 'sessionStorage.setItem("paReloadN",String(n+1));}catch(e){}'
        + 'setTimeout(function(){location.replace(t);},60);})();</script>');
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': `screen-key=${KEY}; Path=/; HttpOnly; SameSite=Strict; Max-Age=31536000`,
    });
    res.end(PAGE(KEY, manifestHref()));
    return;
  }

  if (url.pathname === '/frame.jpg') {
    lastPoll = Date.now();   // polling counts as watching (low-bandwidth mode)
    if (!frame) { res.writeHead(503); res.end('no frame yet'); return; }
    notePush(frameStamp);    // 低频画面送达一帧（同一帧被轮询两次只算一帧）
    // 省流量模式可以要求缩小的副本：?w=1280&q=45 会缩放+重编码，同一帧只算一次，
    // 结果缓存到下一帧到来。不带参数时行为不变（原图）。
    const wRaw = Number(url.searchParams.get('w') || 0);
    const qRaw = Number(url.searchParams.get('q') || 0);
    // 上限 = 当前画质档位（deliverCapW：再叠加"未授权且当日超清用完 → ≤1920"的钳制）
    const capW = deliverCapW();
    let w = Number.isFinite(wRaw) ? Math.max(0, Math.min(capW, Math.round(wRaw))) : 0;
    let q = Number.isFinite(qRaw) && qRaw > 0 ? Math.max(20, Math.min(95, Math.round(qRaw))) : 0;
    // 画质档位低于抓屏宽时，即使页面没带参数也要缩（否则 2560 原图照发，流量和档位都对不上）
    if (!w && capW < CAPTURE_W) { w = capW; if (!q) q = 70; }
    // 计时：这次真的按 >1920 宽出图，才算"正在看超清"
    if ((w || CAPTURE_W) > ULTRA_LIMIT) ultraNoteServe();
    // 统一走 encodeStream：不带参数/已经够宽时它直接透传原图；带参数时按「帧+参数」缓存，
    // 多台手机看同一帧只编码一次。（原来这里复制了一份 sharp 逻辑和一个单槽缓存 thumb，
    // 与 encodeStream 完全重复，2026-11-06 体检时合并。）
    encodeStream(frame, frameStamp, w, q)
      .then((buf) => {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': buf.length, 'cache-control': 'no-store' });
        res.end(buf);
      })
      .catch(() => {
        res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': frame.length, 'cache-control': 'no-store' });
        res.end(frame);
      });
    return;
  }

  

  res.writeHead(404); res.end('not found');
}

let started = 0;
// 离线模式（局域网/热点）：https 才能拿到安全上下文，WebRTC 才可用（http 下 RTCPeerConnection 被禁）。
// 证书优先用本地 CA（make-lan-ca.ps1）：手机装一次 CA 后永久受信任，可安装成 App、没有证书警告。
function ensureLanCert() {
  const ps = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const caScript = join(HERE, 'make-lan-ca.ps1');
  const legacyScript = join(HERE, 'make-lan-cert.ps1');
  const script = fileExists(caScript) ? caScript : legacyScript;
  if (!fileExists(script)) { console.log('lan https: 缺证书脚本，退回 http（WebRTC 不可用）'); return null; }
  try {
    execFileSync(ps, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-OutDir', HERE], { timeout: 90000, windowsHide: true });
  } catch (e) { console.log('lan https: 生成证书失败 ' + (e && e.message)); }
  // 本地 CA 方案：PFX 带密码（make-lan-ca.ps1 生成 lan-cert.pass），必须一起读，否则 mac verify failure
  try { LAN_PASS = readFileSync(join(HERE, 'lan-cert.pass'), 'utf8').trim(); } catch { LAN_PASS = ''; }
  if (fileExists(caScript)) {
    try { return readFileSync(join(HERE, 'lan-server.pfx')); } catch { }
  }
  try { return readFileSync(join(HERE, 'lan-cert.pfx')); } catch { return null; }
}
let lanPfx = null, lanPfxTried = false, LAN_PASS = '';
let LAN_HTTPS = false;   // 局域网是否真的起来了 https（证书生成失败时退回 http，页面要跟着换成 http 地址）
// 给一个 http(s) server 挂上所有路由/长连接（主监听和局域网 http 备用都要用）
function wireServer(s) {
  rtc.attach(s, (req, url) => {
    if (!sourceAllowed(req)) return false;
    if (!authorized(req, url)) return false;
    // 2026-11-08 删除 7 天试用：全功能恒为 true，原来的"免费版并发观看上限"判断整段删除
    // （产品完全免费，流畅模式 RTC 也不再限制同时观看的台数）。
    return true;
  });
  start264();
  attachH264Ws(s, KEY);
  attachInputWs(s, KEY);   // 2026-11-17：常驻输入通道（与画面模式无关）
  attachH264Rtc(s, KEY);
  // 实验版 E1：必须在 attachAudioWs **之前**注册 —— 它的 upgrade 处理器会销毁
  // 不在白名单里的 socket，注册晚了光标通道会被自己人掐掉。
  try { attachExpWs(s, KEY); } catch (e) { console.log('exp: /ws-exp 挂载失败（不影响主线）：' + (e && e.message)); }
  attachAudioWs(s, KEY);
  // 2026-11-11：EADDRINUSE 交给下面的 bindWithRetry 处理（等「未登录待机页」释放端口），
  // 这里只报其它错误，否则每次重试都会刷一行。
  s.on('error', (e) => { if (e && e.code !== 'EADDRINUSE') console.error('screen-server: bind error — ' + (e.code || e.message)); });
  return s;
}
// 2026-11-11：端口可能被「未登录待机页」（SYSTEM 进程，见 standby.mjs）占着。
// 它会看到本进程写的 app-ready.json 后释放端口，所以这里**必须重试**：
// 原来只打一行日志、进程就永久不监听，supervisor 会把它当成"没起来"无限重启。
function bindWithRetry(server, port, host, proto) {
  let attempt = 0;
  const MAX = 40;          // 40 × 500ms = 最多等 20 秒
  const tryBind = () => {
    attempt++;
    try { server.listen(port, host); } catch (e) {
  console.log('screen-server: listen 抛错 ' + ((e && e.code) || (e && e.message))); }
  };
  server.on('listening', () => {
    // 2026-11-21：离线模式开关写的"防火墙待办"，在服务长驻之后执行（放下标进程，不会被退出前的 process.exit 收走）
    try { setTimeout(() => { try { fwRunPending(); } catch { } }, 500); } catch { }
    console.log(`screen-server: ${proto}://${host}:${port}/` + (attempt > 1 ? ('（等了 ' + (attempt - 1) + ' 次重试）') : ''));
  });
  server.on('error', (e) => {
    const code = e && e.code;
    if (code === 'EADDRINUSE' && attempt < MAX) {
      if (attempt === 1) console.log('screen-server: 端口 ' + port + ' 被占用（可能是未登录待机页），等它释放…');
      setTimeout(tryBind, 500);
      return;
    }
    console.error('screen-server: bind error — ' + (code || (e && e.message)));
  });
  tryBind();
}
// 2026-11-11：写「我已就绪」标记，交给「未登录待机页」（SYSTEM 进程 standby.mjs）看。
// 它看到比自身启动更新的标记就释放 8660 并退出。**必须在第一次 listen 之前写**。
const APP_READY_FILE = join(HERE, 'app-ready.json');
try { writeFileSync(APP_READY_FILE, JSON.stringify({ at: Date.now(), pid: process.pid }), 'utf8'); } catch { }

for (const host of hosts) {
  const isLanHost = LAN_V4.test(host);
  let proto = 'http';
  let s = null;
  if (isLanHost) {
    if (!lanPfxTried) { lanPfxTried = true; lanPfx = ensureLanCert(); }
    if (lanPfx) {
      try { s = https.createServer({ pfx: lanPfx, passphrase: LAN_PASS }, handler); proto = 'https'; LAN_HTTPS = true; }
      catch (e) { console.log('lan https 启动失败，退回 http：' + (e && e.message)); s = null; }
    }
  }
  if (!s) s = createServer(handler);
  // 2026-11-24【网页应用门户】：/app/<id>/ 的 WebSocket 也要透传（很多控制台靠 WS 推送）
  try {
    s.on('upgrade', (req2, socket2, head2) => {
      try {
        const _u2 = String(req2.url || '');
        if (_u2.indexOf('/app/') !== 0) return;
        const _id2 = appIdFromUrl(_u2);
        const _a2 = _id2 ? findWebApp(_id2) : null;
        if (!_a2 || _a2.enabled === false) { try { socket2.destroy(); } catch { } return; }
        proxyUpgrade(req2, socket2, head2, _a2);
      } catch { try { socket2.destroy(); } catch { } }
    });
  } catch { }
  wireServer(s);   // 路由/长连接统一由 wireServer 挂（主监听 + 局域网 http 备用共用）
  s.on('listening', () => { started++; });
  bindWithRetry(s, port, host, proto);
}

// 2026-11-10（1.0.21）：启动后 1.2 秒跑一次设备审查（异步，绝不阻塞监听）。
// 为什么要等 1.2 秒：探针要独占总线的 ddagrab，如果观众正好在这时连上、编码器起来了，
// 两边会抢桌面复制（本机实测会 -40 秒退）。审查内部还有"编码器在跑就不降档"的保护，
// 两道加起来保证不会因为审查本身把画面搞坏。
setTimeout(() => { try { deviceAudit(); } catch { } }, 1200).unref?.();
// 2026-11-11：如果上次是"息屏"状态（人不在），重启后继续息屏：重新盖遮罩 + 背光 0。
setTimeout(() => {
  try {
    if (sleepStateGet()) { console.log('[sleep] 上次是息屏状态，继续息屏'); screenSleep('boot').catch(() => { }); }
  } catch { }
}, 4000).unref?.();

// 2026-11-11（B1）：启动后 3 秒查一次「公网暴露」（Tailscale Funnel）。
// 只告警、不改任何状态、**不碰 /health**（/health 是 supervisor 的存活判据，不能因为告警被判死）。
// 为什么要单独查：客户可能永远不打开设置页，但 Funnel 一旦开着，安全模型当场倒掉。
setTimeout(() => {
  try {
    let scPort = 8660;
    try {
      const c = JSON.parse(readFileSync(join(HERE, 'product.config.json'), 'utf8').replace(/^\uFEFF/, ''));
      scPort = Number(c.ports && c.ports.screen) || 8660;
    } catch { }
    tailscaleFunnelStatus(scPort).then((f) => {
      try {
        if (f && f.on) {
          console.log('[funnel] 警告：Tailscale Funnel 已开启' + (f.exposingScreen ? '，而且正在暴露本机画面端口 ' + scPort : '') + ' —— ' + String((f && f.hint) || ''));
        }
      } catch { }
    }).catch(() => { });
  } catch { }
}, 3000).unref?.();

// 2026-11-11：节点密钥到期巡检。默认 180 天，到期那天手机端所有入口会突然打不开。
// 客户不会主动跑自检，所以这里每 6 小时自己看一眼，剩 ≤14 天就往日志里写一条醒目告警。
// **只写日志、不进 /health**（/health 是 supervisor 的存活判据，不能因为告警被判死）。
// 2026-11-11：事件循环卡顿探针。
// 音频管道、视频 feed、/h264-status 都会在事件循环停摆时一起出问题，而"停摆"本身
// 从日志里根本看不出来 —— 只有 audio.exe 的 write timeout 是间接证据，且它还会
// 丢 PCM（听感发糊/断续）+ 让侧车把音频时间戳贴回真实时间（音画跳几秒）。
// 这里直接量：每 500ms 看一次实际间隔，超 300ms 就记一条（限流 5 秒，避免刷屏）。
// 2026-11-22：卡顿归因 —— 记下卡住那一刻正在干什么，随 [lag] 一起打印。
let _lagPhase = 'idle';
function paPhase(s) { _lagPhase = s; }
let _loopLagTickAt = Date.now();
let _loopLagLastLog = 0;
let _loopLagMax = 0;
setInterval(() => {
  const now = Date.now();
  const lag = now - _loopLagTickAt - 500;
  _loopLagTickAt = now;
  // 2026-11-13：系统休眠/恢复会把 500ms 定时器拉成几小时，以前会把 36,993,227ms 当成
  // "事件循环卡顿"写进日志，还污染 _loopLagMax，让后面每条日志都带着这个假最大值。
  // >30 秒的间隔只可能是挂起/休眠/恢复（真卡 30 秒服务已经废了），单独记一条并重置。
  if (lag > 30000) {
    console.log('[lag] 系统休眠/恢复：定时器间隔 ' + lag + 'ms，已跳过本次事件循环统计');
    _loopLagMax = 0;
    _loopLagLastLog = now;
    return;
  }
  if (lag > _loopLagMax) _loopLagMax = lag;
  if (lag > 300 && now - _loopLagLastLog > 5000) {
    _loopLagLastLog = now;
    console.log('[lag] 事件循环卡了 ' + lag + 'ms（音频管道/视频 feed 会跟着停；本轮最大 ' + _loopLagMax + 'ms；当时阶段=' + _lagPhase + '）');
    _loopLagMax = lag;
  }
}, 500).unref?.();

function logKeyExpiryWarning() {
  tailscaleSummary().then((sum) => {
    try {
      if (!sum || !sum.installed) return;
      const d = sum.keyExpiryDays;
      if (typeof d !== 'number') {
        if (sum.keyExpiryDays === null) return;   // 已关闭过期，正常
        return;
      }
      if (d <= 14) {
        console.log('[tailscale] 警告：节点密钥' + (d < 0 ? '已经过期' : ('还有 ' + d + ' 天到期（' + String(sum.keyExpiry || '').slice(0, 10) + '）'))
          + '。到期后手机端所有入口会突然打不开。修法：Tailscale 后台 → Machines → 这台电脑 → ⋯ → Disable key expiry（关掉过期）。');
      }
    } catch { }
  }).catch(() => { });
}
setTimeout(logKeyExpiryWarning, 6000).unref?.();
setInterval(logKeyExpiryWarning, 6 * 60 * 60 * 1000).unref?.();

// 2026-11-11：审查结果不能"一错到底"。
// 实测坑：开机/部署时屏幕还锁着（或 RDP/虚拟机正接管），ddagrab 探针拿到 "access denied"
// → 直接判定 fallback，把画质永久压到 1280x800@30/8Mbps、还停用清晰模式。
// 现在只要当前判定不是 good，就每 5 分钟重审一次；解锁/恢复正常后会自己回到更高档。
let deviceReauditBusy = false;
// 2026-11-23【补上"向下降级"这一半】：原来只有"不是 good 时每 5 分钟重审"（向上恢复）。
// 缺的是反向：运行时编码器降级（nvenc 用不了→ffmpeg 软编）后，审查还停在 good，
// 档位仍按硬编给 → 软编吃满 CPU（现场 /health 4 秒、页面反复重连）。
// 现在编码器一降级就触发一次**事件驱动**的重审（30 秒防抖），审查内部用 h264NativeWanted()
// 判 nvenc，自然会把等级降下来 —— 复用同一套审查，不再各写一套补丁。
let deviceReauditAt = 0;
function deviceReauditSoon(why) {
  try {
    if (deviceReauditBusy) return;
    if (!DEVICE || !DEVICE.done) return;
    const now = Date.now();
    if (now - deviceReauditAt < 30000) return;
    deviceReauditAt = now;
    deviceReauditBusy = true;
    try { console.log('[device] 触发重审：' + String(why || '')); } catch { }
    Promise.resolve().then(() => deviceAudit()).catch(() => { }).finally(() => { deviceReauditBusy = false; });
  } catch { deviceReauditBusy = false; }
}
setInterval(() => {
  try {
    if (deviceReauditBusy || !DEVICE.done || DEVICE.level === 0) return;
    deviceReauditBusy = true;
    Promise.resolve()
      .then(() => deviceAudit())
      .catch(() => { })
      .finally(() => { deviceReauditBusy = false; });
  } catch (e) { deviceReauditBusy = false; }
}, 5 * 60 * 1000).unref?.();

// 离线模式：备用监听绑 0.0.0.0（所有网卡）——电脑换网络/开热点/USB 共享后新 IP 立刻能用，
// 不用等守护重启。只绑 8661/8662 这种备用端口：8660 必须保持"回环+tailnet 走 http、局域网 IP 走 https"，
// 否则 tailscale serve 和守护的 /health 会连不上（实测会把服务判死、反复重启 → 502）。
// 局域网监听（两种来路共用 8662 的 HTTPS；8660 永远不动）：
//   OFFLINE_MODE：旧路子，额外绑 8661 明文 http（历史兼容，安全上不推荐）
//   LAN_ONLY    ：新路子，只开 8662 https，密钥仍然必填
if (OFFLINE_MODE || LAN_ONLY) {
  if (OFFLINE_MODE) {
    try {
      const s2 = wireServer(createServer(handler));
      s2.listen(port + 1, '0.0.0.0', () => {
        started++;
        console.log('screen-server: http://0.0.0.0:' + (port + 1) + '/ （备用，不加密；https 打不开时用）');
      });
    } catch (e) { console.log('lan http fallback 失败：' + (e && e.message)); }
  }
  if (!lanPfxTried) { lanPfxTried = true; lanPfx = ensureLanCert(); }
  if (lanPfx) {
    try {
      const s3 = wireServer(https.createServer({ pfx: lanPfx, passphrase: LAN_PASS }, handler));
      s3.listen(port + 2, '0.0.0.0', () => {
        started++;
        LAN_HTTPS = true;                 // 8662 确实在用 https 跑（/lan-check 靠它判断）
        console.log('screen-server: https://0.0.0.0:' + (port + 2) + '/ （局域网直连，仍需要访问密钥）');
      });
    } catch (e) { console.log('lan https 备用端口失败：' + (e && e.message)); }
  } else {
    console.log('screen-server: [w] 局域网证书不可用 → 8662 没起来，局域网直连不可用');
  }
}

// 局域网（离线模式 或 screen.lan）：地址变了（换网络/开热点/USB 共享）就重启一次，
// 让守护按新地址重新绑定。用 Get-NetIPAddress + 网卡 Up 状态判断（os.networkInterfaces 会残留断开网卡的旧地址）。
if (OFFLINE_MODE || LAN_ONLY) {
  let base = lanIpsNow().join(',');
  setInterval(() => {
    try { refreshLanIps(); } catch { }
    const now = lanIpsNow().join(',');
    if (!now) return;                       // 没有可用的局域网地址：不重启（否则会死循环）
    if (!base) { base = now; return; }      // 首次拿到基线
    if (now !== base) {
      console.log('screen-server: 局域网地址变化（' + (base || '无') + ' -> ' + now + '），退出让守护按新地址重新绑定');
      setTimeout(() => { try { process.exit(0); } catch { } }, 300);
    }
  }, 5000).unref?.();
}
