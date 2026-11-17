// PCM 播放器（AudioWorklet）—— 在主线程之外跑，页面在解 120fps 视频时也不会欠载。
// 目标水位 110ms，超 100ms 快速回收（每块最多 40ms），附近 1 帧/块微调，硬上限 400ms。
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 48000 * 2 * 3;
    this.data = new Float32Array(this.cap);
    this.avail = 0; this.rd = 0; this.wr = 0; this.playing = false;
    this.target = 48000 * 2 * 0.11;
    this.ur = 0; this.sk = 0; this.dp = 0; this.hd = 0; this.frames = 0;
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.reset) { this.avail = 0; this.rd = 0; this.wr = 0; this.playing = false; return; }
      if (d.pcm) this.push(d.pcm);
    };
  }

  push(f32) {
    const cap = this.cap;
    // 写入前先保证不覆盖未读：按帧对齐丢最旧（丢奇数会让左右声道错位）
    if (this.avail + f32.length > cap) {
      const drop = (this.avail + f32.length - cap + 1) & ~1;
      this.rd = (this.rd + drop) % cap;
      this.avail = Math.max(0, this.avail - drop);
    }
    for (let i = 0; i < f32.length; i++) { this.data[this.wr] = f32[i]; this.wr = (this.wr + 1) % cap; }
    this.avail = Math.min(cap, this.avail + f32.length);
    if (this.avail > 48000 * 2 * 0.40) {
      const drop = (this.avail - 48000 * 2 * 0.40 + 1) & ~1;
      this.rd = (this.rd + drop) % cap;
      this.avail -= drop;
      this.hd++;
    }
    if (this.avail >= this.target) this.playing = true;
  }

  process(inputs, outputs) {
    const o = outputs[0];
    if (!o || !o.length) return true;
    const l = o[0], r = o[1] || o[0];
    const frames = l.length, need = frames * 2, cap = this.cap;
    if (!this.playing || this.avail < need) {
      l.fill(0); if (r !== l) r.fill(0);
      if (this.playing) this.ur++;
      this.tick();
      return true;
    }
    let dup = false;
    const over = this.avail - this.target;
    if (over > 48000 * 2 * 0.10) {
      const d2 = Math.min(over, 48000 * 2 * 0.04) & ~1;
      this.rd = (this.rd + d2) % cap;
      this.avail -= d2;
      this.sk++;
    } else if (over > 0) {
      if ((this.sk++ % 8) === 0) { this.rd = (this.rd + 2) % cap; this.avail -= 2; }
    } else if (over < -48000 * 2 * 0.05) {
      dup = true; this.dp++;
    }
    let pl = 0, pr = 0;
    for (let i = 0; i < frames; i++) {
      const sl = this.data[this.rd], sr = this.data[(this.rd + 1) % cap];
      this.rd = (this.rd + 2) % cap;
      l[i] = sl; r[i] = sr; pl = sl; pr = sr;
    }
    this.avail -= need;
    if (dup) { l[frames - 1] = pl; r[frames - 1] = pr; }
    this.tick();
    return true;
  }

  tick() {
    this.frames++;
    if ((this.frames % 375) === 0) {
      this.port.postMessage({ stat: { ms: Math.round(this.avail / 96), ur: this.ur, sk: this.sk, dp: this.dp, hd: this.hd } });
    }
  }
}

registerProcessor('pcm-player', PcmPlayer);
