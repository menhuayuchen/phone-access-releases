# 对比 CrossDesk（2026-11-26）

> 用途：① 对外话术（官网/客服/答疑）② 对内定位（别人卡在哪、我们凭什么不卡）
> 口径：对方信息全部来自公开页面与 issue 区，截至 **2026-11-26**；我们的信息以仓库代码与 AGENTS §2 实测为准。
> 纪律：**第 5 节"不许对外说"必须遵守** —— 话术夸大一次，客服要赔十次。

---

## 1. 一句话定位

CrossDesk 选了「任何设备、任何浏览器、任何网络都能连上」，
这个目标的最低公分母就是 **60fps + H.264 + 厂商信令/中继**。
我们选了「只做 Windows 被控 + 只走自己的网」，
换来的是 **2368×1480@88、HEVC 硬编、28~39ms、不经厂商服务器**。

不是谁强谁弱，是两条不同的取舍线。

---

## 2. 弱点 → 我们的能力（对照表）

| # | 用户会遇到的症状 | CrossDesk 现状（证据） | 我们怎么做 | 对用户一句话 |
|---|---|---|---|---|
| 1 | 高刷屏只有 60fps | 全局只有 60fps 档；用户请求 P2P 放开 90/120/144，理由自己写着"公网中继存在流量和成本压力"（[#241](https://github.com/kunkundi/crossdesk/issues/241)、[#184](https://github.com/kunkundi/crossdesk/issues/184)） | 无中继成本：默认跟随屏幕刷新（本机平板 90Hz→90fps），上限 `fpsCap=240` | "帧率不被服务器成本砍，你屏幕多少我们就跑多少" |
| 2 | 高分屏/带鱼屏黑屏，只显示"画面接收中…" | 采集分辨率未按编码器 `4096×4096` 上限钳位，6016×3384 每帧编码失败、无提示（[#300](https://github.com/kunkundi/crossdesk/issues/300)、[PR #316](https://github.com/kunkundi/crossdesk/pull/316)） | `device-profiles.json` 按设备记忆 + 编码器上限钳位 + 阶梯降档 + 30 秒租约只降不升 | "换设备不用调参，它会自己收敛到这台设备的最优档" |
| 3 | 开 HDR 后画面过曝泛白 / 关 HDR 变暗 | HDR 色调映射是 2026-11-26 才提的 PR（[PR #303](https://github.com/kunkundi/crossdesk/pull/303)，未合并） | 2026-11-21 已修：`tmScale` 每 2 秒复查 SDR 白点，nvenc/mf-dual 两边都做；HDR 归一化后平均亮度 0.650 vs 8bit 0.661 | "开不开 HDR 都不发白、不变暗" |
| 4 | 越用越卡，延迟累积到 1 秒以上 | 用户报告 AMD RX9070 上"任何模式下只有 30fps、延迟涨到 1 秒，UU 正常"（[#187](https://github.com/kunkundi/crossdesk/issues/187)） | ABR 双向（降下去能升回来、不许振荡）+ `wsHighBytes=96KB` 发送队列上限 + GOP 2 秒 + 丢帧/丢音频块并进同一拥塞信号 | "卡了会自己降、网好了会自己升回来，不会越用越卡" |
| 5 | 局域网里画面也糊；想自建服务器两天没搭成 | 公共 TURN 带宽小（官方 FAQ 自认），自建需公网 IP + 证书 + 开放 UDP 端口段（[#38](https://github.com/kunkundi/crossdesk/issues/38)、[#20](https://github.com/kunkundi/crossdesk/issues/20)） | Tailscale 点对点零服务器、零公网 IP；局域网直连是内置功能（开关在设置里，默认关是产品决策） | "不需要公网 IP、不需要买服务器，也不用把画面交给第三方" |
| 6 | 老显卡/特殊场景黑屏、编码器兼容问题 | 1.7.7 在 Intel HD 4600 + 旋转屏上 WMF 码流被 macOS VideoToolbox 判 `-12909`（[#209](https://github.com/kunkundi/crossdesk/issues/209)） | 三条后端自动分流：`nvenc`（NVENC 手搓）/ `mf-dual`（核显）/ `ffmpeg` 兜底；`nvenc --probe` 判桌面归属；冷却有界、曾成功过永不判死 | "老机器也能用，画质档位自己会退到能吃下的那一档" |

> 可选第 7 条（别写进官网，只对懂行的客户说）：他们编码走 **H.264（AV1 主要软编）**，同码率下比 HEVC 低 20~30% 主观质量；
> 我们用 HEVC 是因为绕开了浏览器解码器（WebCodecs 自解），代价是失去"任何浏览器都能看"的普适性 —— 见第 3 节。

---

## 3. 我们自己的浏览器门槛（四档）

页面里的通道选择顺序是写死的：**WebRTC264 → WebCodecs(WS) → 低频画面 `/frame.jpg`**（`page.mjs` 的 `startH264`）。
所以"能不能用"和"能不能吃满"是两件事。

| 档 | 需要同时成立 | 谁能吃上 | 实际表现 |
|---|---|---|---|
| **A · 吃满** | HTTPS + `VideoDecoder`（WebCodecs）+ 设备像素预算（起步 330M）；**HEVC 是"先用再验"**，不靠探测判死 | 近三年 Android 中高端（骁龙 7 系+/天玑 8 系+）上的 Chrome / Edge / 国产 Chromium 新版；桌面 Chrome/Edge（Windows 需系统有 HEVC 解码器）；Safari 16.4+ 待真机确认 | HEVC 硬解，2368×1480@88、90fps 跟屏幕 |
| **B · 高清** | 同上，但这台设备真解不动 HEVC → 自动回落 | 同 A 档里偏老的设备 | WebCodecs H.264，画质次一档但延迟同样低 |
| **C · 能用** | 有 WebRTC（含 http 地址、微信/QQ 内置浏览器、老内核） | 几乎所有还在维护的浏览器 | WebRTC H.264，低延迟但清晰度受限（http 入口就是这档） |
| **D · 兜底** | 上面都不行 | —— | `/frame.jpg` 每 500ms 一张（低频画面），能看能点 |

**自查方法（已经在产品里，不用另做工具）**：
设置 → 画质与流量 → **连接体检**，第 ① 段就打印
`协议 HTTPS/HTTP · WebCodecs 有/无 · 硬解HEVC wc=?/hw=?/m10=? · 屏幕 @倍率`（`paSelfTest`）。

**关键：探测结果只用来解释现象，不用来判死设备。**
`isConfigSupported` 会误报——平板 Chrome 对 7 条 `hvc1` 全报 false（`wc=0`），
但同一台机实测 HEVC 59fps 稳，所以页面 `stream-pick` 里报的是能力意图 **`codec:'hevc'`（默认先用）**，
只有真解失败过（`__paNoHevc` / `hevcFallbackBlocked()`）才回落 H.264，
回落窗口是有界的（hw=1 给 30 秒、否则 10 分钟重新试探）。
客服口径：**http → 没有 WebCodecs；wc=0 只说明"探测偏保守"，真解不动它会自己退，不用让用户去改设置。**

**为什么不能像 CrossDesk 那样"任何浏览器都高清"**：它的解码器是浏览器给的（WebRTC），
而 **Chrome / Firefox 的 WebRTC 至今不支持 HEVC**，只有 Safari 支持 —— 所以它只能选 H.264。
我们反过来：自己用 WebCodecs 解，能上 HEVC，但要求 HTTPS + WebCodecs。
**这就是"普适性"和"画质"的兑换比率，讲清楚比藏着强。**

---

## 4. 客服话术（症状 → 一句话）

1. **"画质好差 / 只有 5fps"** → 先看地址是不是 http：http 没有 WebCodecs，只有 WebRTC264 或低频画面。换 https 地址。
2. **"我的手机能不能跑高帧率"** → 打开「连接体检」看 ① 段：`wc=1 hw=1` 走 HEVC 硬解；`wc=0` 也别急着下结论（探测会误报），先连一次，真解不动会自动退 H.264。
3. **"能不能 2560×1600"** → 能，但取决于这台设备的解码像素率；页面会自己按 `pixBudget` 收敛，别手动钉死。
4. **"为什么别人家的 60fps 也卡"** → 帧率不等于流畅：我们看的是**丢帧/到达空档**；卡了会降、网好会升。
5. **"你们会不会看我屏幕"** → 画面只走你自己的加密网（Tailscale 点对点/自有中继），不经厂商服务器。

---

## 5. 不许对外说（纪律）

- ❌ "支持 2560×1600@240fps" 当日常体验：那是**能力上限**，日常是 90fps 跟随屏幕。
- ❌ "任何浏览器都能高清"：A 档有硬门槛（HTTPS + WebCodecs；HEVC 也依赖系统解码器）。
- ❌ "支持 iOS / 苹果"：Safari 16.4+ 的 WebCodecs HEVC **未真机验证**，只说"浏览器能开，画质按体检结果"。
- ❌ "支持 macOS/Linux 被控"：只做 Windows（AGENTS §1 已定）。
- ❌ 拿"我们比 CrossDesk 强"当卖点：它对标的是通用远控，我们只做一件事；贬低对手会显得不专业。
- ❌ 引用对方的下载量/star 数当论据（会变，且对用户没意义）。

---

## 6. 待验证（谁有空谁补，别当结论用）

| 项 | 为什么重要 | 怎么验 |
|---|---|---|
| iOS Safari 16.4+ 的 `hvc1` 硬解 | A 档里唯一没实测的格子 | 真机开「连接体检」看 `wc/hw/m10` |
| 微信内置浏览器（XWeb） | 国内最常见的分享入口 | 微信里打开 https 入口，看落 A 还是 C |
| 夸克 / UC / QQ 浏览器新版 | 国产 Chromium 口径不一 | 同上，各跑一次体检 |
| Firefox（新版才有 WebCodecs） | B 档能不能成立 | 桌面 Firefox 打开看 `VideoDecoder` |

---

## 7. 来源

- 仓库与数据：[kunkundi/crossdesk](https://github.com/kunkundi/crossdesk)（8,346 star / 901 fork，v1.7.7 于 2026-11-23 发布）
- 功能与限制：[功能页](https://www.crossdesk.cn/features/)、[Web 客户端操作指南](https://github.com/kunkundi/crossdesk-web-client/blob/main/docs/USER_GUIDE.md)
- 成本与中继：[self-hosted FAQ](https://github.com/kunkundi/crossdesk/blob/self-hosted-server/docs/FAQ.md)
- 本文引用的 issue/PR：#184 #187 #241 #300 #316 #303 #209 #38 #20
- 我们自己的依据：`app/page.mjs`（`__hevcCap` / `startH264` / `paSelfTest` / `pixBudget`）、AGENTS §1 §2
