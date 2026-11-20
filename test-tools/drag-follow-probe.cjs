// drag-follow-probe.cjs -- measure "drag follow" latency objectively (no eyeballing).
//
// Why a dedicated local server: the page must report high-precision, absolute timestamps
// (Date.now() in the browser == PC clock, same machine), and the kiosk Chrome we use for
// tests has no remote-debugging port, so the page POSTs its event log here.
//
// Measurement:
//   /mark  <- driver posts a marker right before issuing the adb swipe
//   /log   <- page posts the gesture's pointer events (epoch ms + clientX/clientY)
//   /last  <- driver reads back the computed latencies
//     downMs        = pointerdown  - mark   (finger-down -> PC reacts; includes adb overhead)
//     firstMoveMs   = first move   - mark   (finger moves -> PC picture moves)
//     n, meanGap, maxGap, spanMs    (is the input stream smooth or bursty?)
//
// usage:
//   node drag-follow-probe.cjs [--port=8098]
//   then: kiosk.ps1 -Url 'http://127.0.0.1:8098/'
const http = require('http');
const fs = require('fs');
const path = require('path');

const arg = (n, d) => {
  const h = process.argv.find((a) => a.startsWith('--' + n + '='));
  return h ? h.slice(n.length + 3) : d;
};
const PORT = Number(arg('port', 8098));
const OUT = arg('out', path.join(__dirname, '..', '.p1-avsync', 'netlab', 'runs'));

let lastMark = 0;
let lastResult = null;

const PAGE = '<!doctype html><html lang="zh"><head><meta charset="utf-8">'
  + '<title>drag-follow probe</title><style>'
  + 'html,body{margin:0;height:100%;overflow:hidden;background:#0b0d12;cursor:none}'
  + 'canvas{position:fixed;inset:0;width:100%;height:100%}'
  + '</style></head><body><canvas id="c"></canvas><script>'
  + 'var cv=document.getElementById("c"),g=cv.getContext("2d");'
  + 'function rs(){cv.width=innerWidth;cv.height=innerHeight;paint(-1,-1,false);}'
  + 'function paint(x,y,on){'
  + 'g.fillStyle="#0b0d12";g.fillRect(0,0,cv.width,cv.height);'
  + 'if(x>=0){'
  + 'g.fillStyle=on?"#39ff88":"#1d6b45";g.fillRect(x-30,0,60,cv.height);'
  + 'g.fillStyle="#ffffff";g.fillRect(x-2,y-2,4,4);'
  + 'g.fillStyle="#222";g.fillRect(0,y,8,cv.height);'
  + '}'
  + '}'
  + 'var EV=[],downAt=0,lastT=0;'
  + 'function rec(t,e){var n=Date.now();EV.push({t:n,x:Math.round(e.clientX),y:Math.round(e.clientY),type:t});lastT=n;}'
  + 'function send(){if(!EV.length)return;var body=JSON.stringify({q:location.search,ev:EV});EV=[];'
  + 'fetch("/log",{method:"POST",headers:{"content-type":"application/json"},body:body}).catch(function(){});}'
  + 'addEventListener("pointerdown",function(e){downAt=Date.now();rec("down",e);paint(e.clientX,e.clientY,true);});'
  // 2026-11-19：**不要求按键按下也记录移动**。UU 在「屏幕触控」下拖动只产生光标移动、
  // 不一定有 down/up，按旧逻辑会一条都收不到（实测踩到）。
  // 同时只记录"有位移"的移动，避免静止时刷屏。
  + 'var lastX=-999,lastY=-999;'
  + 'addEventListener("pointermove",function(e){'
  + ' if(Math.abs(e.clientX-lastX)+Math.abs(e.clientY-lastY)>=2){lastX=e.clientX;lastY=e.clientY;rec(downAt?"move":"hover",e);}'
  + ' paint(e.clientX,e.clientY,!!downAt);});'
  + 'addEventListener("pointerup",function(e){rec("up",e);paint(e.clientX,e.clientY,false);downAt=0;send();});'
  + 'setInterval(function(){if(EV.length&&(Date.now()-lastT>250)){send();downAt=0;}},300);'
  + 'addEventListener("resize",function(){rs();});rs();'
  + '</script></body></html>';

function analyse(ev) {
  if (!Array.isArray(ev) || !ev.length) return { ok: false, error: 'no events' };
  const mov = ev.filter((e) => e.type === 'move' || e.type === 'hover');
  const down = ev.find((e) => e.type === 'down');
  const gaps = [];
  for (let i = 1; i < mov.length; i++) gaps.push(mov[i].t - mov[i - 1].t);
  const meanGap = gaps.length ? Math.round((gaps.reduce((a, b) => a + b, 0) / gaps.length) * 10) / 10 : null;
  const maxGap = gaps.length ? Math.max(...gaps) : null;
  return {
    ok: true,
    mark: lastMark || null,
    nDown: down ? 1 : 0,
    nMove: mov.length,
    downMs: down && lastMark ? down.t - lastMark : null,
    firstMoveMs: mov.length && lastMark ? mov[0].t - lastMark : null,
    spanMs: mov.length > 1 ? mov[mov.length - 1].t - mov[0].t : null,
    meanGapMs: meanGap, maxGapMs: maxGap,
    xFrom: mov.length ? mov[0].x : null, xTo: mov.length ? mov[mov.length - 1].x : null,
  };
}

const srv = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(PAGE); return;
  }
  if (req.method === 'POST' && u.pathname === '/mark') {
    lastMark = Date.now();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mark: lastMark })); return;
  }
  if (req.method === 'POST' && u.pathname === '/log') {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 2e6) req.destroy(); });
    req.on('end', () => {
      try {
        const j = JSON.parse(b || '{}');
        lastResult = analyse(j.ev || []);
        lastResult.at = new Date().toISOString();
        lastResult.query = j.q || '';
        try {
          fs.mkdirSync(OUT, { recursive: true });
          fs.appendFileSync(path.join(OUT, 'draglog.jsonl'), JSON.stringify(lastResult) + '\n');
        } catch { }
        console.log('[drag] ' + JSON.stringify(lastResult));
      } catch (e) { console.log('[drag] bad body: ' + e.message); }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }
  if (req.method === 'GET' && u.pathname === '/last') {
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(lastResult || { ok: false, error: 'no result yet' })); return;
  }
  if (req.method === 'GET' && u.pathname === '/reset') {
    lastMark = 0; lastResult = null;
    res.writeHead(200); res.end('{"ok":true}'); return;
  }
  res.writeHead(404); res.end('not found');
});
srv.listen(PORT, '127.0.0.1', () => console.log('# drag-follow probe on http://127.0.0.1:' + PORT + '/'));
