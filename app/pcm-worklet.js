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
    // 2026-11-17（音画同步）：目标缓冲 130ms -> 80ms。视频端到端只有 ~40ms，而音频要攒够缓冲才开始播，
    // 所以 130ms 的缓冲会让**声音比画面慢约 90ms** —— 这正是'音画不同步'的来源。
    // 关键帧突发已经从 12% 压到 3%（GOP 8 秒），链路抖动小了很多，可以把缓冲收紧换同步。
    // 2026-11-21（用户要求「延迟波动时声音质量要稳住」）：基准水位 90ms → **120ms**，上限 300ms。
    // 原因：90ms 在 Wi-Fi 抖动下每秒都会欠载几次（每欠载一次就是一次淡出/淡入 = 电音）。
    // 代价是音频比画面晚约 30ms —— 用一点同步换掉"电音"，这也是行业常规做法（抖动缓冲）。
    this.target = 48000 * 2 * 0.12;
    // 2026-11-19（方案 a：按欠载**自适应**抬水位）：
    // 实测平板在 2368x1480@90 下每秒欠载 15~20 次 —— 90ms 的固定目标水位撑不住，
    // 每欠载一次就淡出到 0，听感是"轻微连续爆音"。
    // 现在动态化：窗口内欠载频繁 → +20ms 抬水位（最高 260ms）；
    // 连续 2 秒零欠载 → -10ms 慢慢降回 90ms。用一点音频延迟换掉咔哒声。
    this.targetBase = this.target;
    this.targetMax = 48000 * 2 * 0.26;
    this.urSeen = 0; this.cb = 0; this.calmWin = 0; this.riseN = 0;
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
    // 2026-11-19（防"声音明显变形"）：PCM 是 L/R 交错，必须是**偶数个采样**。
    // 只要有一块是奇数，写指针就永久错开一位 → 之后所有左右声道互换，
    // 听感就是"变形/发闷"。启动瞬间最容易不齐（首块可能被截断）。
    const n = f32.length & ~1;
    if (n <= 0) return;
    for (let i = 0; i < n; i++) { this.data[this.wr] = f32[i]; this.wr = (this.wr + 1) % cap; }
    this.avail = Math.min(cap, this.avail + n);
    if (this.avail > 48000 * 2 * 0.40) {
      const drop = (this.avail - 48000 * 2 * 0.40 + 1) & ~1;
      this.rd = (this.rd + drop) % cap;
      this.avail -= drop;
      this.hd++;
      this.xfade = this.RAMP;
    }
    // 2026-11-19：开始播放时做一次淡入（从静音线性进到波形），避免"第一声"起振咔哒。
    if (this.avail >= this.target && !this.playing) {
      this.playing = true;
      this.xfade = this.RAMP;
      this.lastL = 0; this.lastR = 0;
    }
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
    // 2026-11-21（用户实测「画面恢复后整整 2 秒走调」）：TCP 恢复瞬间会把卡住期间积压的陈旧音频
    // **一次性补发**（内核发送缓冲能堆 0.5~2 秒，远大于服务端 64KB 的应用层阈值）。
    // 原来每拍只丢 40ms → 那 1~2 秒都得"快进着播"（听感就是走调）。
    // 现在：超目标 200ms 就**一次性跳到目标水位**，只留一个交叉淡化的断口。
    if (over > 48000 * 2 * 0.10) {
      const _ex = (this.avail - this.target + 1) & ~1;
      if (_ex > 0) { this.rd = (this.rd + _ex) % cap; this.avail -= _ex; this.hd++; this.xfade = this.RAMP; }
    } else if (over > 48000 * 2 * 0.04) {
      const d2 = Math.min(over, 48000 * 2 * 0.04) & ~1;
      this.rd = (this.rd + d2) % cap;
      this.avail -= d2;
      this.sk++;
      this.xfade = this.RAMP;          // ② 回收跳变 → 交叉淡化盖住
    } else if (over > 0) {
      // 2026-11-17（时钟漂移修复）：以前这里是"每 8 拍才丢 2 个采样"，等于 0.39% 的回收速率，
      // 而实测发送端大约快 0.8%（真机 60 秒采样：缓冲从 124ms 一路涨到 202ms 还在涨）。
      // 追不上的后果：水位撞 400ms 硬上限 → 整块丢 40ms → 每次一个交叉淡化（可听见的瑕疵），
      // 而且音频延迟从 130ms 涨到 400ms，音画不同步。
      // 现在改成"死区 + 按偏差比例回收"：
      //   · |偏差| < 50ms：什么都不做（抖动都吃掉，不再每拍微调）；
      //   · 超过 50ms：按偏差大小每拍丢 2~16 个采样（1.6%~12%），几秒内拉回目标，且始终是偶数字节对齐（左右声道不错位）。
      //   · 真机实测死区不能更小：20ms 死区时一次链路抖动就打穿（60 秒采样里出现 61 次欠载）；50ms 时两轮各 60 秒 ur 全 0。
      //     所以稳态约 130ms。想再压低只能做'按欠载自适应调整目标水位'，不是调常数能解决的。
      if (over > 3840) {
        const k = Math.min(16, Math.max(2, Math.floor(over / 480) & ~1));
        this.rd = (this.rd + k) % cap;
        this.avail -= k;
        this.sk++;
      }
    } else if (over < -3840) {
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
    try { this.tune(); } catch (e) { }
    if ((this.frames % 375) === 0) {
      this.port.postMessage({ stat: { ms: Math.round(this.avail / 96), ur: this.ur, sk: this.sk, dp: this.dp, hd: this.hd, tg: Math.round(this.target / 96) } });
    }
  }

  // 2026-11-19（方案 a）：约每 0.5 秒评估一次欠载，按需抬/降目标水位。
  tune() {
    if (++this.cb < 188) return;
    this.cb = 0;
    const urNow = this.ur - (this.urSeen || 0);
    this.urSeen = this.ur;
    if (urNow >= 2) {                       // ≥4 次/秒 = 欠载频繁
      this.calmWin = 0;
      if (this.target < this.targetMax) {
        this.target = Math.min(this.targetMax, this.target + Math.round(48000 * 2 * 0.02));
        this.riseN++;
        try { this.port.postMessage({ tune: { ur: urNow, tg: Math.round(this.target / 960), n: this.riseN } }); } catch (e) { }
      }
    } else if (urNow === 0) {               // 完全没欠载 → 连续 2 秒后慢慢降回来
      this.calmWin++;
      if (this.calmWin >= 4 && this.target > this.targetBase) {
        this.target = Math.max(this.targetBase, this.target - Math.round(48000 * 2 * 0.01));
      }
    } else {
      this.calmWin = 0;
    }
  }
}

registerProcessor('pcm-player', PcmPlayer);
