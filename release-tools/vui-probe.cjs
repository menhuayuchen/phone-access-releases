// 抓 /ws-h264 的 init（hvcC / avcC）+ 一个关键帧，拼成裸码流交给 ffmpeg 报告色彩声明。
// 用法：node release-tools/vui-probe.cjs <baseUrl> <key> [stream]
//
// 为什么必须带一帧：ffmpeg 只有参数集时打印 `Video: hevc, none`（像素格式未定），
// 而色彩分量（tv/bt709）是跟在像素格式后面打印的 → 没有帧就读不到，会被误判成"码流没有 VUI"。
//
// 为什么用 ffmpeg 而不自己解析 SPS：HEVC 的 VUI 在 SPS 里，前面还有
// num_short_term_ref_pic_sets 那种需要逐项解析的循环，手写容易"看起来对"。ffmpeg 是权威实现，
// 它打印的就是浏览器解码器读到的同一份声明。
const net = require('node:net');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const base = process.argv[2] || 'http://127.0.0.1:8660';
const key = process.argv[3] || '';
const stream = String(process.argv[4] || '1');
const u = new URL(base);
const host = u.hostname, port = Number(u.port || 80);

const ROOT = path.resolve(__dirname, '..');
// 优先用生产那只精简 ffmpeg（与安装目录一致）。它没有 hevc/h264 解复用器（只有 lavfi/mp4/rawvideo），
// 所以解析这一步会自动退回完整版 —— 两者的 SPS 解析结果应当一致。
const FFMPEG_CANDS = [
  path.join(ROOT, 'app', 'bin', 'ffmpeg.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'PhoneAccess', 'bin', 'ffmpeg.exe'),
  path.resolve(ROOT, '..', 'pipeline', 'bin', 'ffmpeg.exe'),
].filter(Boolean);

const SART = Buffer.from([0, 0, 0, 1]);

function fromAvcC(buf, lengthSize) {
  const out = [];
  let off = 5;
  const numSps = buf[off++] & 0x1f;
  for (let i = 0; i < numSps; i++) { const n = buf.readUInt16BE(off); off += 2; out.push(buf.subarray(off, off + n)); off += n; }
  const numPps = buf[off++] & 0xff;
  for (let i = 0; i < numPps; i++) { const n = buf.readUInt16BE(off); off += 2; out.push(buf.subarray(off, off + n)); off += n; }
  return out;
}

function fromHvcC(buf) {
  const out = [];
  let off = 22;                                   // 22 字节固定头，off 指向 numOfArrays
  const numArrays = buf[off++] & 0xff;
  for (let a = 0; a < numArrays; a++) {
    const type = buf[off++] & 0x3f;
    const n = buf.readUInt16BE(off); off += 2;
    for (let i = 0; i < n; i++) {
      const len = buf.readUInt16BE(off); off += 2;
      if (type >= 32 && type <= 34) out.push(buf.subarray(off, off + len));   // VPS/SPS/PPS
      off += len;
    }
  }
  return out;
}

// 帧数据是"长度前缀"格式（WebCodecs 带 description 时的要求）。转成 Annex-B。
function frameToAnnexB(buf, lengthSize) {
  const out = [];
  let off = 0;
  while (off + lengthSize <= buf.length) {
    let len = 0;
    for (let i = 0; i < lengthSize; i++) len = len * 256 + buf[off + i];
    off += lengthSize;
    if (len <= 0 || off + len > buf.length) break;
    out.push(buf.subarray(off, off + len));
    off += len;
  }
  return out;
}

function annexB(nals) {
  const parts = [];
  for (const n of nals) { parts.push(SART); parts.push(n); }
  return Buffer.concat(parts);
}

let sockRef = null;
let upgraded = false;
let rx = Buffer.alloc(0);
let initMsg = null;
let keyFrame = null;
let done = false;

function finish(why) {
  if (done) return;
  done = true;
  try { sockRef && sockRef.destroy(); } catch (e) { }
  if (why) console.log('提前结束: ' + why);
  report();
  setTimeout(() => process.exit(0), 60);
}

function report() {
  if (!initMsg) { console.log('没收到 h264-init，无法判定'); return; }
  const isHevc = /^hvc1|^hev1/i.test(String(initMsg.codec || '')) || initMsg.kind === 'hevc';
  console.log('codec      : ' + initMsg.codec + '   (kind=' + initMsg.kind + ')');
  console.log('width x h  : ' + initMsg.width + ' x ' + initMsg.height);
  const desc = Buffer.from(initMsg.description || '', 'base64');
  console.log('description: ' + desc.length + ' bytes');

  const lengthSize = isHevc ? ((desc[21] & 3) + 1) : ((desc[4] & 3) + 1);
  console.log('NAL 长度字段: ' + lengthSize + ' 字节');
  const params = isHevc ? fromHvcC(desc) : fromAvcC(desc, lengthSize);
  console.log('参数集 NAL  : ' + params.length + ' 个');

  if (!keyFrame) { console.log('\n没抓到关键帧 —— 没有帧 ffmpeg 就读不到像素格式，色彩分量也不会打印。'); return; }
  const vcl = frameToAnnexB(keyFrame, lengthSize);
  console.log('关键帧 NAL  : ' + vcl.length + ' 个, ' + keyFrame.length + ' bytes');
  if (!vcl.length) { console.log('\n关键帧里没解析出 NAL（长度前缀格式可能不是 ' + lengthSize + ' 字节）'); return; }

  const ext = isHevc ? '.h265' : '.h264';
  const outFile = path.join(os.tmpdir(), 'pa-vui-' + Date.now() + ext);
  fs.writeFileSync(outFile, annexB(params.concat(vcl)));
  console.log('裸码流      : ' + outFile + ' (' + fs.statSync(outFile).size + ' bytes)');

  const fmt = isHevc ? 'hevc' : 'h264';
  let last = '';
  // spawnSync 无论退出码都会带回 stderr —— 用 execFileSync 时"成功"那条分支拿不到输出，
  // 这里必须换成 spawnSync，否则永远读不到 ffmpeg 报的流信息。
  const { spawnSync } = require('node:child_process');
  for (const ff of FFMPEG_CANDS) {
    if (!fs.existsSync(ff)) continue;
    const r = spawnSync(ff, ['-hide_banner', '-f', fmt, '-i', outFile, '-frames:v', '1', '-f', 'null', '-'],
      { timeout: 20000, windowsHide: true, encoding: 'utf8' });
    const txt = String(r.stderr || '');
    const vline = (txt.split(/\r?\n/).find((l) => /Stream #0:0.*Video:/.test(l)) || '').trim();
    if (!vline) {
      console.log('\nffmpeg(' + path.dirname(ff) + ') 没读到流信息（可能缺 ' + fmt + ' 解复用器）：');
      console.log(txt.split(/\r?\n/).filter(Boolean).slice(0, 3).join('\n'));
      continue;
    }
    console.log('\n--- ' + ff + ' ---');
    console.log(vline);
    const mv = /Video:\s*(\w+)[^,]*(?:,\s*(\w+))?\s*(?:\(([^)]*)\))?/.exec(vline);
    const mr = /\((\w+),\s*([\w\s]+)\)/.exec(vline);
    if (mr) {
      console.log('  range=' + mr[1] + '   colorspace=' + mr[2].trim());
      last = 'range=' + mr[1] + ' colorspace=' + mr[2].trim();
    } else {
      console.log('  ⚠ 只有像素格式、没有色彩分量 → 码流 VUI 里没有色彩声明');
      last = '(VUI 里没有色彩声明)';
    }
  }
  console.log('\n结论: ' + (last || '未知'));
}

sockRef = net.connect(port, host);
sockRef.on('connect', () => {
  sockRef.write('GET /ws-h264?k=' + encodeURIComponent(key) + '&s=vuiprobe&stream=' + stream + ' HTTP/1.1\r\n'
    + 'Host: ' + host + ':' + port + '\r\n'
    + 'Upgrade: websocket\r\nConnection: Upgrade\r\n'
    + 'Sec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64') + '\r\n'
    + 'Sec-WebSocket-Version: 13\r\n\r\n');
});
sockRef.on('error', (e) => finish('socket: ' + e.message));
sockRef.on('close', () => finish('连接关闭'));

sockRef.on('data', (c) => {
  rx = Buffer.concat([rx, c]);
  if (!upgraded) {
    const i = rx.indexOf('\r\n\r\n');
    if (i < 0) return;
    rx = rx.subarray(i + 4); upgraded = true;
  }
  while (rx.length >= 2) {
    const op = rx[0] & 0x0f;
    let len = rx[1] & 0x7f, off = 2;
    if (len === 126) { if (rx.length < 4) return; len = rx.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (rx.length < 10) return; len = Number(rx.readBigUInt64BE(2)); off = 10; }
    if (rx.length < off + len) return;
    const payload = rx.subarray(off, off + len);
    rx = rx.subarray(off + len);
    if (op === 1) {
      if (!initMsg) { try { initMsg = JSON.parse(payload.toString('utf8')); } catch (e) { } }
      continue;
    }
    if (op !== 2 || keyFrame) continue;
    if (payload.length < 9) continue;
    const flags = payload[4];
    if ((flags & 1) !== 1) continue;             // bit0 = 关键帧
    const len2 = payload.readUInt32BE(5);
    keyFrame = Buffer.from(payload.subarray(9, 9 + len2));
  }
  if (initMsg && keyFrame) finish();
});

// 兜底：25 秒还没有关键帧就按"只有参数集"出报告
setTimeout(() => finish('等关键帧超时'), 25000);
