#!/usr/bin/env node
/**
 * 真机页面 JS 执行器（平板/手机 Chrome，走 adb + CDP）
 *
 * 为什么需要它：很多体验问题（HEVC 重试、HUD 状态、音画参数）必须在**真机页面**上验证，
 * 而手机/平板上没法开控制台。Android Chrome 的 devtools socket（@chrome_devtools_remote）
 * 一直都在 —— adb 转发 + CDP 的 Runtime.evaluate 就能读状态、调页面里的函数。
 *
 * 用法：
 *   node release-tools\tablet-eval.cjs "<js 表达式>"     # 执行并打印结果
 *   node release-tools\tablet-eval.cjs --url             # 只列出页面 target
 *   node release-tools\tablet-eval.cjs --serial <SERIAL> "<js>"
 *
 * 行为：
 *   · 默认设备 HA2KMMJH（平板）；
 *   · 只在「电脑画面」标签里挑，**优先当前可见的那个**（避免打到后台标签）；
 *   · 表达式可以用 await（会按 Promise 等待）；
 *   · 开发/验证工具，不参与生产链路。
 */
const { execFileSync } = require('child_process');
const path = require('path');
const { createRequire } = require('module');

const ADB = 'D:\\android-toolchain\\sdk\\platform-tools\\adb.exe';
const PORT = 9223;

const argv = process.argv.slice(2);
let serial = 'HA2KMMJH';
const si = argv.indexOf('--serial');
if (si >= 0) { serial = argv[si + 1]; argv.splice(si, 2); }
const onlyUrl = argv.includes('--url');
const expr = argv.filter((a) => !a.startsWith('--'))[0] || '';

function adb(args) { return execFileSync(ADB, ['-s', serial].concat(args), { encoding: 'utf8' }); }

function ensureForward() {
  try { adb(['forward', '--remove', 'tcp:' + PORT]); } catch { }
  adb(['forward', 'tcp:' + PORT, 'localabstract:chrome_devtools_remote']);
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
  ensureForward();
  const targets = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
  const pages = (targets || []).filter((t) => t.type === 'page' && /电脑画面/.test(t.title || '') && t.webSocketDebuggerUrl);
  if (onlyUrl) {
    for (const t of (targets || [])) console.log(t.type + '\t' + (t.title || '') + '\t' + t.url);
    return;
  }
  if (!pages.length) { console.error('没有「电脑画面」标签（平板上的页面没打开？）'); process.exit(2); }

  const DIR = path.join(process.env.LOCALAPPDATA, 'PhoneAccess');
  const WebSocket = createRequire(path.join(DIR, 'package.json'))('ws');

  let chosen = null, fallback = null;
  for (const t of pages) {
    let c;
    try { c = await openWs(t.webSocketDebuggerUrl, WebSocket); } catch { continue; }
    const r = await c.eval('document.visibilityState');
    const vis = r && r.result ? r.result.value : '';
    if (vis === 'visible') { chosen = { t, c }; break; }
    if (!fallback) fallback = { t, c }; else c.close();
  }
  // 没可见的（比如平板息屏）就退回第一个，并告知
  if (!chosen && fallback) { chosen = fallback; console.error('[提示] 没有可见标签，退回到第一个「电脑画面」'); }
  if (!chosen) { console.error('连不上任何「电脑画面」标签'); process.exit(2); }

  const r = await chosen.c.eval('Promise.resolve().then(async () => (' + expr + '))');
  chosen.c.close();
  if (r && r.exceptionDetails) {
    console.log('EXCEPTION: ' + JSON.stringify(r.exceptionDetails.exception || r.exceptionDetails));
    process.exit(1);
  }
  const val = r && r.result ? r.result.value : undefined;
  console.log(typeof val === 'string' ? val : JSON.stringify(val, null, 1));
})().catch((e) => { console.error('ERR: ' + ((e && e.message) || e)); process.exit(1); });
