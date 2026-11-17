// PCM 播放器（AudioWorklet）—— 在主线程之外跑，页面在解 120fps 视频时也不会欠载。
//
// 2026-11-17（爆音第二轮）：目标和回收策略不变（目标 130ms、超 100ms 每块最多回收 40ms、
// 附近 1 帧/8 块微调、硬上限 400ms），但**所有会产生波形跳变的地方都换成淡入淡出**：
//   ① 欠载：原来直接输出**硬零** → 波形从某个非零值瞬间跳到 0 = 典型"咔哒/爆音"。
//      现在从上一块最后一个采样在 ~1.3ms 内线性淡到 0，恢复时再淡回来。
//   ② 回收/重锚（读指针跳 40ms）：跳变处同样会有断口。现在跳变后前 ~0.7ms 用
//      "上次输出值 → 新数据"的线性交叉淡化盖住。
// 为什么必须这样做：视频码率突发（每 2 秒一个关键帧）会把 Wi-Fi 链路占满，音频块必然偶尔迟到，
// 欠载无法根治；能根治的只有"欠载不要出声"。
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.cap = 48000 * 2 * 3;
    this.data = new Float32Array(this.cap);
    this.avail = 0; this.rd = 0; this.wr = 0; this.playing = false;
    this.target = 48000 * 2 * 0.13;
    this.ur = 0; this.sk = 0; this.dp = 0; this.hd = 0; this.frames = 0;
    this.lastL = 0; this.lastR = 0;     // 上一个输出的采样（淡出/交叉淡化的起点）
    this.xfade = 0;                     // >0 表示接下来这么多个采样要做交叉淡化
    this.RAMP = 64;                     // 64 采样 ≈ 1.33ms @48k
    this.port.onmessage = (e) => {
      const d = e.data || {};
      if (d.reset) { this.avail = 0; this.rd = 0; this.wr = 0; this.playing = false; this.lastL = 0; this.lastR = 0; this.xfade = 0; return; }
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
      this.xfade = this.RAMP;
    }
    for (let i = 0; i < f32.length; i++) { this.data[this.wr] = f32[i]; this.wr = (this.wr + 1) % cap; }
    this.avail = Math.min(cap, this.avail + f32.length);
    if (this.avail > 48000 * 2 * 0.40) {
      const drop = (this.avail - 48000 * 2 * 0.40 + 1) & ~1;
      this.rd = (this.rd + drop) % cap;
      this.avail -= drop;
      this.hd++;
      this.xfade = this.RAMP;
    }
    if (this.avail >= this.target) this.playing = true;
  }

  process(inputs, outputs) {
    const o = outputs[0];
    if (!o || !o.length) return true;
    const l = o[0], r = o[1] || o[0];
    const frames = l.length, need = frames * 2, cap = this.cap;
    if (!this.playing || this.avail < need) {
      // ① 欠载：从上一块最后一个采样线性淡到 0（不再硬切零）
      const pl = this.lastL, pr = this.lastR;
      for (let i = 0; i < frames; i++) {
        const g = i < this.RAMP ? (1 - i / this.RAMP) : 0;
        l[i] = pl * g; r[i] = pr * g;
      }
      this.lastL = 0; this.lastR = 0;
      this.xfade = this.RAMP;          // 恢复时淡入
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
      this.xfade = this.RAMP;          // ② 回收跳变 → 交叉淡化盖住
    } else if (over > 0) {
      if ((this.sk++ % 8) === 0) { this.rd = (this.rd + 2) % cap; this.avail -= 2; }
    } else if (over < -48000 * 2 * 0.05) {
      dup = true; this.dp++;
    }
    const pl0 = this.lastL, pr0 = this.lastR;
    let pl = pl0, pr = pr0;
    for (let i = 0; i < frames; i++) {
      const sl = this.data[this.rd], sr = this.data[(this.rd + 1) % cap];
      this.rd = (this.rd + 2) % cap;
      if (i < this.xfade) {
        const g = i / this.xfade;                     // 0 → 1
        l[i] = pl0 * (1 - g) + sl * g;
        r[i] = pr0 * (1 - g) + sr * g;
      } else { l[i] = sl; r[i] = sr; }
      pl = sl; pr = sr;
    }
    this.lastL = pl; this.lastR = pr;
    this.xfade = 0;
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
