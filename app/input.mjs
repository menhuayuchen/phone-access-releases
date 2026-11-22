// Writes remote-input commands into the dsh-input named pipe, where input.exe injects them.
// 2026-11-22 深夜（Moonlight 对照 + 实测）：注入器新增一条**只写的光标管道**（<pipe>-cursor），
// 以 ~250Hz 主动推坐标。原来只有"服务器问一次它答一次"，管道往返把光标回传压在 ~40Hz，
// 页面上光标就只能 40Hz 台阶移动。现在这里同时连两条：
//   · 命令管道：发事件、收回复（带位图）
//   · 光标管道：只读高频坐标（不带位图，避免动画光标每帧重编码 PNG）
import net from 'node:net';

export function createInput({ pipeName = '\\\\.\\pipe\\dsh-input', log = () => {}, onCursor = null } = {}) {
  let sock = null;
  let connecting = false;
  let csock = null;
  let cconnecting = false;
  let sent = 0;
  let errors = 0;
  let lastError = '';
  let cursorPos = { x: -1, y: -1, s: 'arrow', v: 1 };
  let cursorAt = 0;
  let blocked = 0;
  let foreground = '';
  let blockedAt = 0;
  let blockedAge = -1;
  let rx = '';
  let crx = '';
  const queue = [];


  // 解析一行注入器回复/推送（两条管道共用）。
  // 注意：推送行**不带** img/cw/ch，不能让它们把已有值和位图清掉。
  function applyLine(line) {
    if (!line.startsWith('{')) return;
    let j;
    try { j = JSON.parse(line); } catch (e) { return; }
    if (typeof j.cx === 'number') {
      cursorPos = {
        x: j.cx,
        y: j.cy,
        s: (typeof j.cs === 'string' && j.cs) ? j.cs : (cursorPos.s || 'arrow'),
        cw: (typeof j.cw === 'number' && j.cw > 0) ? j.cw : (cursorPos.cw || 0),
        ch: (typeof j.ch === 'number' && j.ch > 0) ? j.ch : (cursorPos.ch || 0),
        chx: (typeof j.chx === 'number') ? j.chx : (cursorPos.chx || 0),
        chy: (typeof j.chy === 'number') ? j.chy : (cursorPos.chy || 0),
        img: (typeof j.img === 'string' && j.img) ? j.img : (cursorPos.img || ''),
        v: (j.vis === 0 ? 0 : 1),
      };
      cursorAt = Date.now();
      // 2026-11-22 深夜：事件驱动转发（Node 定时器在 Windows 上只有 ~15.6ms 粒度，
      // setInterval(8) 实际只有 ~50Hz；注入器每推一行就立刻广播，才能跑满它的 218Hz）。
      try { if (onCursor) onCursor(); } catch (e) { }
    }
    if (typeof j.blocked === 'number') { blocked = j.blocked; blockedAt = Date.now(); }
    if (typeof j.blkage === 'number') blockedAge = j.blkage;
    if (typeof j.fg === 'string') foreground = j.fg;
  }

  function connect() {
    if (sock || connecting) return;
    connecting = true;
    const s = net.connect(pipeName);
    s.on('connect', () => {
      connecting = false;
      sock = s;
      log('input: injector connected');
      s.on('data', (buf) => {
        rx += buf.toString('utf8');
        let nl;
        while ((nl = rx.indexOf('\n')) >= 0) {
          applyLine(rx.slice(0, nl).trim());
          rx = rx.slice(nl + 1);
        }
      });
      while (queue.length) s.write(queue.shift());
    });
    s.on('error', (e) => {
      connecting = false;
      errors++;
      lastError = e.code || e.message;
      try { s.destroy(); } catch { }
    });
    s.on('close', () => {
      if (sock === s) sock = null;
      connecting = false;
    });
  }

  // 光标专用管道（只读）
  function connectCursor() {
    if (csock || cconnecting) return;
    cconnecting = true;
    const s = net.connect(pipeName + '-cursor');
    s.on('connect', () => {
      cconnecting = false;
      csock = s;
      log('input: cursor pipe connected');
      s.on('data', (buf) => {
        crx += buf.toString('utf8');
        let nl;
        while ((nl = crx.indexOf('\n')) >= 0) {
          applyLine(crx.slice(0, nl).trim());
          crx = crx.slice(nl + 1);
        }
      });
    });
    s.on('error', () => { cconnecting = false; try { s.destroy(); } catch { } });
    s.on('close', () => { if (csock === s) csock = null; cconnecting = false; });
  }

  connect();
  connectCursor();
  setInterval(() => { connect(); connectCursor(); }, 3000).unref?.();

  function send(obj) {
    const line = JSON.stringify(obj) + '\n';
    sent++;
    if (sock) sock.write(line);
    else {
      if (queue.length > 200) queue.shift();   // never let a dead injector grow memory
      queue.push(line);
      connect();
    }
  }

  // 询问 injector 当前真实光标（它会把 {cx,cy,cs,vis} 写回管道）
  // 2026-11-22：坐标现在由 <pipe>-cursor 以 ~250Hz 主动推；这里只保留低频（200ms）
  // 用于「要 fresh 位图/兜底」。
  function pollCursor() {
    if (sock) { try { sock.write(JSON.stringify({ t: 'cursor', want: wantImg ? 1 : 0 }) + '\n'); wantImg = false; } catch (e) { } }
  }
  let wantImg = false;
  function requestCursorImage() { wantImg = true; }
  // 2026-11-22 深夜（抗压）：注入器每 4ms 主动推坐标 → 平时 200ms 轮询一次要图/兜底；
// 但光标管道一旦断了（老注入器/异常），必须立刻回到 ~50Hz 轮询，否则光标掉到 5Hz、看起来像卡死。
let _pollTick = 0;
setInterval(() => {
  _pollTick++;
  if (csock) { if (_pollTick % 4 !== 0) return; }   // 有推送管道：200ms 一次
  else if (_pollTick % 2 !== 0) return;             // 没推送管道：100ms 一次（兜底）
  pollCursor();
}, 50).unref?.();

  function cursor() { return { x: cursorPos.x, y: cursorPos.y, s: cursorPos.s, v: cursorPos.v, img: cursorPos.img || '', cw: cursorPos.cw || 0, ch: cursorPos.ch || 0, chx: cursorPos.chx || 0, chy: cursorPos.chy || 0, at: cursorAt }; }

  function status() {
    return { blocked, foreground, ageMs: blockedAge };
  }

  function unblock() {
    if (sock) { try { sock.write(JSON.stringify({ t: 'unblock' }) + '\n'); } catch (e) { } }
  }

  function stats() {
    return { connected: !!sock, cursorPipe: !!csock, sent, errors, lastError, queued: queue.length, blocked, foreground };
  }

  return { send, stats, cursor, status, unblock, requestCursorImage };
}