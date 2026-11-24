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
export const RELAY_AUTO_LADDER = [
  { w: 1920, fps: 30 },
  { w: 2048, fps: 30 },
  { w: 2304, fps: 60 },
  { w: 2560, fps: 60 },
];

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
  if (devCap.w > 0) w = Math.min(w, devCap.w);
  if (devCap.fps > 0) fps = Math.min(fps, devCap.fps);
  why.push('中继链路：自动档按阶梯第 ' + (tier + 1) + '/' + RELAY_AUTO_LADDER.length + ' 级起步（干净会话会自动往上抬）');
  if (devCap.w > 0 && devCap.w < s.w) why.push('设备上限 ' + devCap.w + ' 宽，压到设备上限');
  // 码率不在这里一刀切：ABR 会按实际链路自己找稳定值（按像素率算的自动上限本来就约 7~8M）
  return { mode, link, tier, enforce: true, caps: { w, fps, kbps: 0 }, hint: '', why };
}
