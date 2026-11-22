#!/usr/bin/env node
/**
 * 真机 **App 内 WebView** 页面 JS 执行器（adb + WebView CDP）
 *
 * 为什么需要它（2026-11-23 新增）：很多问题只在「装进 App 壳的页面」上才出现 ——
 * 原生播放器入口（lightscreen://native）、window.paAppBridge、硬件键盘注入、光标叠加层……
 * 以前这类验证只能靠"盲点"：WebView 的界面元素**不进程 a11y 树**（uiautomator 只看到一个
 * WebView 节点），而页面自己的抽屉/浮层在截图里还可能因为合成层顺序看不见 —— 于是既点不到、
 * 也读不到状态。tablet-eval.cjs 走的是 Chrome App 的 @chrome_devtools_remote，**碰不到 App 壳**。
 *
 * 前提：APK 里开了 WebView 调试（`WebView.setWebContentsDebuggingEnabled(true)`）。
 * **正式包不要带那一行**（目前只在测试包/临时验证时加，见 MainActivity 的 TEST-ONLY 注释）。
 *
 * 用法：
 *   node release-tools\app-eval.cjs "location.href"
 *   node release-tools\app-eval.cjs --serial RMX8899 "window.__paNativeSusp"
 *   node release-tools\app-eval.cjs --list                 # 只列 target
 *
 * 表达式支持 await（按 Promise 等待）。开发/验证工具，不参与生产链路。
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { createRequire } = require('module');

const ADB = 'D:\\android-toolchain\\sdk\\platform-tools\\adb.exe';
const PORT = 9224;

const argv = process.argv.slice(2);
let serial = '';
const si = argv.indexOf('--serial');
if (si >= 0) { serial = argv[si + 1]; argv.splice(si, 2); }
const onlyList = argv.includes('--list');
const expr = argv.filter((a) => !a.startsWith('--'))[0] || '';

function adb(args, quiet) {
  const full = (serial ? ['-s', serial] : []).concat(args);
  return execFileSync(ADB, full, { encoding: 'utf8', stdio: quiet ? ['ignore', 'pipe', 'ignore'] : undefined });
}

function findSocket() {
  const out = adb(['shell', 'cat /proc/net/unix']);
  const names = [];
  for (const line of String(out).split(/\r?\n/)) {
    const m = /@(webview_devtools_remote_\d+)/.exec(line);
    if (m) names.push(m[1]);
  }
  if (!names.length) throw new Error('没找到 @webview_devtools_remote_*（App 没开 WebView 调试？进程没起来？）');
  // 同一个 App 可能有多个 WebView 进程；最后一个通常是主进程
  return names[names.length - 1];
}

function ensureForward(sock) {
  try { adb(['forward', '--remove', 'tcp:' + PORT], true); } catch { }
  adb(['forward', 'tcp:' + PORT, 'localabstract:' + sock]);
}

function openWs(wsUrl, WebSocket) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.on('message', (buf) => {
      let m; try { m = JSON.parse(String(buf)); } catch { return; }
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result); pending.delete(m.id); }
    });
    ws.on('error', reject);
    ws.on('open', () => resolve({
      eval: (expression) => new Promise((res) => {
        const mid = ++id; pending.set(mid, res);
        ws.send(JSON.stringify({ id: mid, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
      }),
      close: () => { try { ws.close(); } catch { } },
    }));
  });
}

(async function main() {
  const sock = findSocket();
  ensureForward(sock);
  const targets = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
  const pages = (targets || []).filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (onlyList) {
    console.log('socket: ' + sock);
    for (const t of (targets || [])) console.log(t.type + '\t' + (t.title || '') + '\t' + t.url);
    return;
  }
  if (!pages.length) { console.error('没有 page target'); process.exit(2); }

  // 优先挑"已经在看画面"的那个（url 带 k=），否则退回第一个
  pages.sort((a, b) => (/[?&]k=/.test(b.url || '') ? 1 : 0) - (/[?&]k=/.test(a.url || '') ? 1 : 0));
  const DIR = path.join(process.env.LOCALAPPDATA, 'PhoneAccess');
  const WebSocket = createRequire(path.join(DIR, 'package.json'))('ws');
  const conn = await openWs(pages[0].webSocketDebuggerUrl, WebSocket);
  const r = await conn.eval('Promise.resolve().then(async () => (' + expr + '))');
  conn.close();
  if (r && r.exceptionDetails) {
    console.log('EXCEPTION: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    process.exit(1);
  }
  const val = r && r.result ? r.result.value : undefined;
  console.log(typeof val === 'string' ? val : JSON.stringify(val, null, 1));
})().catch((e) => { console.error('ERR: ' + ((e && e.message) || e)); process.exit(1); });
