// 轻屏 · 画质策略（唯一出口，纯函数，无副作用）
//
// 2026-11-24 收口：原来"降多少"有 5 个决策者（设备审查 / bwcap / 中继策略 / 超级兜底 / ABR），
// 互相不知道对方，出现过"中继压宽"和"bwcap 钉宽"打架。这里把**链路/模式**层的决策集中成一个
// 纯函数，所有调用点只读它的结论；设备物理上限（caps）与 ABR 仍各管各的，但不再互相覆盖。
//
// 产品规则（用户 2026-11-24 明确）：
//   · **手动档绝不被强制降档**（要符合人性：用户选了什么就是什么，最多提示风险）；
//   · **自动档要在当前状态下尽可能发挥这台设备的上限**：不是一刀切压到固定档，
//     而是「保守起点 + 干净会话逐级抬到设备上限」，链路变差再退一档。
// 2026-11-24【按实测链路选起点】：现场两端各走一个中继（东京 78ms + 纽伦堡 224ms），
// 往返 500~800ms、后来涨到 1446/6235ms —— 这种链路按 1920x30 起都是灾难。
// 所以阶梯**从 720p@20/2M 起**，起点由 RTT 决定，跑干净了再往上抬。
export const RELAY_AUTO_LADDER = [
  { w: 1280, fps: 20, kbps: 2000 },   // 极远中继（RTT>600ms）或反复拥塞
  { w: 1600, fps: 24, kbps: 4000 },   // RTT 300~600ms
  // 2026-11-25【用户反馈"不能这么保守"】：8M → 12M。
  // 现场（18:40）中继自动档落在 1600×1000@28fps / 上限 8M，桌面文字被量化出黄蓝彩边；
  // 同样的链路 UU 是 7.5Mbps 直连。8M 对"文字类画面"太紧，12M 仍在中继可承受范围
  // （DERP 实测能跑 10~20M），ABR 还会在 12M 以下继续双向自适应。
  { w: 1920, fps: 30, kbps: 12000 },  // 正常中继
  { w: 2304, fps: 60, kbps: 12000 },
  { w: 2560, fps: 60, kbps: 12000 },
];

export function relayStartTier(rttMs) {
  const r = Number(rttMs) || 0;
  if (r > 600) return 0;
  if (r > 300) return 1;
  return 2;
}

// 中继自动档的码率上限（12M）。ABR 仍可在此之下双向自适应；抬档靠阶梯，不靠放开码率。
export const RELAY_CAP_KBPS = 12000;

export const MANUAL_LINK_HINT =
  '你在走中继（延迟高）：手动档不会被强制改，但 2K 或高帧率在中继上容易卡；'
  + '切「全自动」会按链路自动挑一个能跑满的档位。';

export function ladderStep(tier) {
  const i = Math.max(0, Math.min(RELAY_AUTO_LADDER.length - 1, Number(tier) || 0));
  return RELAY_AUTO_LADDER[i];
}

// 自动档的"阶梯推进"：干净的一整场 → 抬一级；出现硬拥塞 → 退一级。
// 只用"会话结果"这一个证据，避免运行中反复重建编码器（那才是黑屏/花屏的来源）。
export function nextTier(tier, clean) {
  const i = Math.max(0, Math.min(RELAY_AUTO_LADDER.length - 1, Number(tier) || 0));
  return clean ? Math.min(RELAY_AUTO_LADDER.length - 1, i + 1) : Math.max(0, i - 1);
}

// 2026-11-24【单帧上限·B】全屏/最小化这类整屏变化会吐出一个"巨帧"，
// 在 200ms 中继/弱网上一帧就能堵满发送队列 → 客户体感"卡住几秒"。
// 事前把**单帧字节上限**算出来交给编码器（NVENC VBV / ffmpeg bufsize），
// 比事后丢帧 + 等关键帧治本。依据：队列能放 3 帧，单帧最多占队列的一半；
// 再按"平均帧字节 × 2.5"兜一层，防止码率很低的链路上 VBV 过小把编码器压花。
export function frameBudgetBytes(ctx) {
  const c = ctx || {};
  const kbps = Math.max(500, Number(c.kbps) || 0);
  const fps = Math.max(10, Number(c.fps) || 30);
  const queue = Math.max(32 * 1024, Number(c.queueBytes) || 96 * 1024);
  const avg = (kbps * 1000 / 8) / fps;              // 平均帧字节
  const byQueue = Math.floor(queue * 0.5);           // 单帧不许超过队列一半
  let cap = Math.min(Math.max(avg * 2.5, 24 * 1024), byQueue);
  if (String(c.link || '') !== 'relay') {
    // 直连链路队列更大（320KB），允许到 avg×4，别把画质压死
    cap = Math.min(Math.max(avg * 4, 24 * 1024), queue * 0.5);
  }
  return Math.max(16 * 1024, Math.round(cap));
}

// 决策入口。返回 { enforce, caps, tier, hint, why[] }
//   enforce=false 时调用方**不许**改任何画质参数（手动档/只验证）。
export function decide(ctx) {
  const c = ctx || {};
  const mode = (c.mode === 'auto') ? 'auto' : 'manual';
  const link = String(c.link || 'unknown');
  const tier = Math.max(0, Math.min(RELAY_AUTO_LADDER.length - 1, Number(c.tier) || 0));
  const why = [];
  const dev = c.devCap || {};
  const devCap = {
    w: Number(dev.w) > 0 ? Number(dev.w) : 0,
    fps: Number(dev.fps) > 0 ? Number(dev.fps) : 0,
    kbps: Number(dev.kbps) > 0 ? Number(dev.kbps) : 0,
  };

  if (mode !== 'auto') {
    return {
      mode, link, tier, enforce: false, caps: null,
      hint: link === 'relay' ? MANUAL_LINK_HINT : '',
      why: ['手动档：不改任何参数（只提示风险）'],
    };
  }

  if (c.verifyOnly) {
    const s = ladderStep(tier);
    return {
      mode, link, tier, enforce: false,
      caps: { w: s.w, fps: s.fps, kbps: 0 },
      hint: '', why: ['只验证（verify-only）：算出上限但不强制执行'],
    };
  }

  if (link !== 'relay') {
    return {
      mode, link, tier, enforce: false, caps: null, hint: '',
      why: ['直连：不额外限制，自动档直接按设备上限跑'],
    };
  }

  const s = ladderStep(tier);
  let w = s.w, fps = s.fps;
  const tierKbps = Math.max(1000, Number(s.kbps) || RELAY_CAP_KBPS);
  if (devCap.w > 0) w = Math.min(w, devCap.w);
  if (devCap.fps > 0) fps = Math.min(fps, devCap.fps);
  why.push('中继链路：自动档按阶梯第 ' + (tier + 1) + '/' + RELAY_AUTO_LADDER.length + ' 级起步（干净会话会自动往上抬）');
  if (devCap.w > 0 && devCap.w < s.w) why.push('设备上限 ' + devCap.w + ' 宽，压到设备上限');
  // 2026-11-24【实测修正】：码率必须给一个起步上限。之前写 0（交给 ABR）→ 编码器按配置 80Mbps 起，
  // 一帧能到 137KB，单帧上限形同虚设（真机实测 maxFrameBytes=140KB）。中继上 8Mbps 起步，
  // ABR 仍可在其下双向自适应；抬档靠阶梯，不靠"放开码率"。
  let kbps = tierKbps;
  if (devCap.kbps > 0) kbps = Math.min(kbps, devCap.kbps);
  why.push('码率起步上限 ' + Math.round(kbps / 1000) + 'M（ABR 仍可在此之下自适应）');
  return { mode, link, tier, enforce: true, caps: { w, fps, kbps }, hint: '', why };
}
