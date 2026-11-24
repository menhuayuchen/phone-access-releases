// gdi-pipe-test.cjs —— 复刻生产的链路：screen-capture.exe → ffmpeg(-f rawvideo) → h264
const { spawn } = require('node:child_process');
const fs = require('node:fs');

const helper = process.argv[2];
const ffmpeg = process.argv[3];
const out = process.argv[4];
const ms = Number(process.argv[5] || 5000);

const cap = spawn(helper, ['20', '1280'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let size = null, err = '';
cap.stderr.on('data', (d) => {
  err += String(d);
  const m = err.match(/SIZE (\d+) (\d+)/);
  if (m && !size) {
    size = { w: Number(m[1]), h: Number(m[2]) };
    console.log('[cap] SIZE ' + size.w + 'x' + size.h);
    const args = ['-hide_banner', '-loglevel', 'error', '-nostdin',
      '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', size.w + 'x' + size.h, '-r', '20', '-i', 'pipe:0',
      '-pix_fmt', 'nv12', '-r', '20', '-c:v', 'h264_mf', '-b:v', '2000k', '-f', 'mp4', '-movflags', 'frag_keyframe+empty_moov+default_base_moof+separate_moof', '-frag_duration', '5000', '-flush_packets', '1', '-y', out];
    const ff = spawn(ffmpeg, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    cap.stdout.pipe(ff.stdin);
    ff.stderr.on('data', (d) => { const s = String(d).trim(); if (s) console.log('[ff] ' + s.slice(0, 160)); });
    ff.on('exit', (c) => console.log('[ff] exit ' + c));
    setTimeout(() => {
      try { cap.kill(); } catch { }
      try { ff.stdin.end(); } catch { }
      setTimeout(() => {
        try { ff.kill(); } catch { }
        const st = fs.existsSync(out) ? fs.statSync(out).size : 0;
        console.log('[result] ' + st + ' bytes ' + (st > 5000 ? 'OK' : 'TOO SMALL'));
        process.exit(st > 5000 ? 0 : 1);
      }, 600);
    }, ms);
  }
});
cap.on('exit', (c) => console.log('[cap] exit ' + c));
