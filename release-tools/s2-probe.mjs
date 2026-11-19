// 第二路验证探针 v2（2026-11-19）
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const HOME = join(process.env.LOCALAPPDATA, 'PhoneAccess');
const require = createRequire(join(HOME, 'app', 'probe.cjs'));
const WebSocket = require('ws');
const key = readFileSync(join(HOME, 'screen.key'), 'utf8').trim();
const wsBase = 'ws://127.0.0.1:8660';

function connect(name, stream) {
  const ws = new WebSocket(`${wsBase}/ws-h264?k=${encodeURIComponent(key)}&client=${name}&stream=${stream}`);
  ws.binaryType = 'nodebuffer';
  const st = { name, stream, texts: [], frames: 0, keys: 0, bytes: 0, nal: {}, firstAt: 0, lastAt: 0, sample: null };
  ws.on('message', (buf, isBinary) => {
    if (!isBinary) { st.texts.push(buf.toString('utf8').slice(0, 400)); return; }
    if (buf.length < 9) return;
    const keyBit = buf[4];
    const len = buf.readUInt32BE(5);
    st.frames++; st.bytes += len;
    if (keyBit) st.keys++;
    if (!st.sample && len > 8) st.sample = { firstNAL: buf[9] & 0x1f, len };
    if (st.frames <= 200) { const t = buf[9] & 0x1f; st.nal[t] = (st.nal[t] || 0) + 1; }
    const now = Date.now();
    if (!st.firstAt) st.firstAt = now;
    st.lastAt = now;
  });
  ws.on('error', (e) => console.log(`[${name}] ws error: ${e.message}`));
  return { ws, st };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const A = connect('probeA', 1);
await sleep(1200);

const pick = await fetch(`http://127.0.0.1:8660/h264-stream-pick?k=${encodeURIComponent(key)}`, {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ client: 'probeB', width: 1280, height: 800, fps: 60, kbps: 8000, codec: 'h264',
    devCap: { max: { w: 1280, h: 800, f: 60 }, hz: 60, n: 3 } })
}).then(async (r) => ({ status: r.status, body: (await r.text()).slice(0, 300) })).catch((e) => ({ error: String(e) }));
console.log('stream-pick →', JSON.stringify(pick));

const B = connect('probeB', 2);
await sleep(7000);

for (const x of [A, B]) {
  const s = x.st;
  const dur = s.firstAt ? (s.lastAt - s.firstAt) / 1000 : 0;
  console.log(`\n[${s.name}] stream=${s.stream} texts=${s.texts.length}`);
  for (const t of s.texts.slice(0, 3)) console.log('   text:', t);
  console.log(`   frames=${s.frames} fps=${dur ? (s.frames / dur).toFixed(1) : 0} keys=${s.keys} KB=${(s.bytes / 1024) | 0} sample=${JSON.stringify(s.sample)} NAL=${JSON.stringify(s.nal)}`);
}

// 2026-11-19：顺手把自适应状态打出来（主路 abr / 第二路 abr2 / 分路 gap / 推迟中的换档）
try {
  const st = await fetch(`http://127.0.0.1:8660/h264-status?k=${encodeURIComponent(key)}`).then((r) => r.json());
  console.log('\nstatus:', JSON.stringify({
    abr: st.abr, abr2: st.abr2, wsGaps1: st.wsGaps1, wsGaps2: st.wsGaps2,
    dual: st.dual, dualPending: st.dualPending, dualFrames: st.dualFrames
  }));
} catch (e) { console.log('status failed', String(e)); }

A.ws.close(); B.ws.close();
process.exit(0);
