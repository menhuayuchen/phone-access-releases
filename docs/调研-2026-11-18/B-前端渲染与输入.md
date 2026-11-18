# B · 前端渲染与输入（app/page.mjs）调研

> 调研对象：`app/page.mjs` —— 手机端整页 UI/播放器/输入层的单文件实现。
> 实测规模：**12,070 行 / 736,908 字节**（`[IO.File]::ReadAllText` 计 LF；任务书写的 10,573 行与实际不符，见 §9）。
> 页面版本：`PAGE_VER = '2026-11-18.79'`（`app/page.mjs:12060`）。
> 结论一律以代码为准；`docs/架构盘点.md` 只作二手参考（它引用的是 1095 行的旧页面，行号已全部失效）。

---

## ① 一分钟总览

1. **这个文件不是"一个播放器"，是 5 套播放栈 + 1 套兜底**，靠 `state.mode` 三值（`mjpeg` / `h264` / `raw`，`app/page.mjs:982-986`）和一堆 `window.__*` 全局开关互相切换。`h264` 一个值底下实际并列着：RTC 侧车（RTCRtpScriptTransform+Worker 解码）、WS+WebCodecs（track 送 `<video>`）、WS+WebCodecs（canvas 自绘）、浏览器 `<video>` 直解（`?wc=0`）。
2. **整页是一个 `String.raw` 模板字符串**（`app/page.mjs:1` 起，到 `:12056` 的 `` </body></html>` `` 结束），HTML/CSS/JS 全在里面，服务端 import 后做 `__KEY__`/`__PAGE_VER__` 占位替换（`app/page.mjs:12061-12069`；消费方 `app/screen-server.mjs:1`）。
3. **降级链是双向的**：往下 `RTC → WS → 低频 /frame.jpg`，每一层都有独立的失败计数、冷却窗口和"上限"（3 次 / 2 档 / 6 次）；往上还有一条 20 秒 ×6 次的自动重试（`app/page.mjs:5046-5061`）和服务端恢复后的自愈（`app/page.mjs:6920-6933`）。
4. **最贵的复杂度不在解码，而在"谁在什么时候把谁关掉"**：同一页面里有 2 个 `visibilitychange` 处理器（`:4424`、`:7052`）、5 条 WebSocket、6 个 `setInterval` 轮询，代码里已留下"旧回调打断新连接"的现场注释（`:4376-4381`、`:5065-5067`）。
5. **输入链路只有一条**（`overlay` 上的 pointer/touch），坐标换算经过：`visualViewport` → 画面 `view.scale` 反算 → `object-fit:contain` 黑边 → **采集矩形**（不是流尺寸）四步（`:5803-5838`）。
6. **音频两条互斥链路**（WebRTC 音频轨 / PCM over WS），PCM 侧用环形缓冲 + "慢速微调读速"而不是重采样（`:5231-5384`）。

---

## ② 播放模式矩阵

### 2.1 模式与通道对照

| # | 通道 | 入口/启用条件 | 传输 | 解码·渲染 | 建立点 |
|---|---|---|---|---|---|
| 1 | 低频兜底（叫"MJPEG"，实为 JPEG 轮询） | 一切失败的终点；`?mjpeg=1` 强制（`:7120-7121`） | `GET /frame.jpg?w=&q=45&t=`（`:1278-1280`） | `<img>`，动态 5fps/12fps | `startMjpeg()` `:5023-5039` |
| 2 | 流畅 `raw` | 用户点「流畅」（`:5584-5608`） | WS `/rtc` 信令 + WebRTC（`rtc.mjs`） | `<video>`+`srcObject`，`jitterBufferTarget=60`/`playoutDelayHint=0.06`（`:5166-5169`） | `restartRtc()` `:5130-5225` |
| 3 | 高清·WS + WebCodecs(track) | `!rtc264Wanted()` 且 `VideoDecoder` 存在（`:4561-4562`），且 `MediaStreamTrackGenerator` 可用（`:4581`） | WS `/ws-h264`（`:4718`） | `VideoDecoder` → `MediaStreamTrackGenerator` → `<video>` | `startH264()` `:4563-4896` |
| 4 | 高清·WS + WebCodecs(canvas) | 同上，但没有 MSTG 或 `?tv=0`（`:4580`、`:4618-4629`） | 同上 | `VideoDecoder` → rAF 里 `drawImage` 到 `#wccv` | 同上 |
| 5 | 高清·RTC 侧车 | `rtc264Wanted()` 为真（`:4330`） | WebRTC + `/rtc264/offer`（`:2684-2687`） | Worker 抢 RTP（`RTCRtpScriptTransform`，`:2244`）+ `VideoDecoder` → PQ 调度绘制（`:1832-1930`）；不支持则退回 `<video>` 直解 | `startRtc264()` `:2595-2870` |
| 6 | HEVC 变体（两个承载体） | RTC 承载：`resolveSessionCodec()` 走能力门禁（`:3343-3382`）；**WS 承载**：WebView 且 `__hevcCap.wc&&hw` 且未被回落（`:4525-4533`） | 同 3/5 | WebCodecs `description=hvcC`（`:4736-4738`） | 同上 |
| 7 | 第二路 `stream=2` | `/h264-stream-pick` 判定（RTC `:2623-2641`；WS `:4484-4502`） | 同一 WS，URL 带 `&stream=2`（`:4718-4719`）；改画质时带 `stream=2`（`:1039`） | 同 | 同上 |
| 8 | 原生播放器 | 仅 App 壳（`window.paAppBridge` 存在，`:8065`） | 深链 `lightscreen://native?codec=hevc`（`:8069`） | **不在本文件**（壳内 `NativePlayerActivity`） | 页面只负责跳转 + HUD 打「零拷贝」标（`:4453`、`:7022`） |

> 说明：任务书里的"MSE"在本文件里**已无实现**。`h264.ms/sb/mime/appended/queue/jumpTimer` 只剩字段声明与清理（`:1016`、`:1355-1360`），无任何 MediaSource 调用；multipart MJPEG 流也于 2026-11-04 退役（`:5027-5028`）。

### 2.2 每次进「清晰」的实际判定顺序（`startH264`，`:4460-4900`）

按代码执行序，任何一步命中即 return：

1. `stopRtc264('switch-to-h264')` —— 先收掉 RTC 会话，"避免两路同时解码"（`:4461`）。
2. `window.__paNoHevc`（`?nohevc=1`）→ 强制走 RTC 的 H.264（`:4466-4469`）。
3. `GET /h264-status` → `rtcEnabled` / `nativeEncoder` / `hevcAvail` / `dual`（`:4472-4481`）。
4. `st.dual` → `POST /h264-stream-pick` 决定走 1 路还是 2 路（`:4484-4502`）。
5. `resolveSessionCodec(st)` → 本次 codec = `h264`/`hevc`（`:4505`）。
6. WS+HEVC 覆盖：WebView 且 `wc&&hw` 且未被 BLOCK → 强制 `hevc` 走 WS（`:4512-4534`）。
7. 局域网且宽 < 2560 且开关允许 → 先 `POST /h264-quality{width:2560}` 并**等它生效**再建会话（`:4542-4548`，注释说明否则编码器起成 1920 就被定死）。
8. `!st.enabled` → `startMjpeg()`（`:4549`）；`st.capable===false && retryInMs>0` → 直接替用户点「流畅」并说明原因（`:4550-4557`）。
9. `rtc264Wanted()` → `startRtc264()`（`:4561`）。
10. 无 `VideoDecoder` → `startMjpeg()`（`:4562`）。
11. 否则进 WS 路径：先建 track 或 canvas，再 `new WebSocket('/ws-h264?k=&s=&stream=&client=')`（`:4706-4721`）。

### 2.3 切换与重建时机（谁把谁打断）

| 触发 | 动作 | 证据 |
|---|---|---|
| 用户点「清晰」 | `state.mode='h264'`、按钮状态先同步、`stopRtc()`+`/rtc-off`、`startH264()`、起可用性看门狗 | `:5444-5471` |
| 用户点「流畅」 | `stopRtc264('user-smooth')`、`stopH264()`、`state.mode='raw'`、`stopPcmAudio()`、等 `age<3` 或 `peers>0` 再 `restartRtc()` | `:5584-5608` |
| RTC 无首帧 | 8s（ICE 已通则 +7s）→ `rtc264Fallback()` | `:2670-2681` |
| RTC 重连 | `rtc264Retry(why)`：先探服务端最多 30s，attempts≥3 才回落 | `:4248-4277` |
| 回落到 WS | `rtc264Fallback()`：把 `?rtc264=0` 写进地址栏再 `startH264()` | `:4332-4342` |
| WS+HEVC 失败 | **只关 WS 这条路**，`wsDetachForFallback()` 后 `restartH264()`；不调 `markHevcFallback` | `:4754-4768`、`:4857-4863`、`:4902-4907` |
| HEVC 无画面 | `hevcToH264()`：记回落窗口、清 `h264.codec`、`R.streamAt=0`、保留最后一帧 5s | `:4221-4247` |
| 缓冲膨胀 ≥200ms | 30s 冷却后重建 PC（WebCodecs 生效时**跳过**） | `:3825-3841` |
| 呈现停摆 | >1s 重锚；>2.5s 丢旧帧重锚；一分钟 3 次雪崩 → `rtc264Retry('avalanche')` | `:1871-1916` |
| 页面进后台 | 先报 `bg:1`，原生/服务端计 120s 后停流（`__paKeepBgStream` 逃生门） | `:4350-4412` |
| 服务端恢复 | `wasDown` → 清 HEVC/失败计数 → 点回「清晰」 | `:6917-6933` |
| 兜底卡住 | 每 20s 试一次回高清，最多 6 次 | `:5047-5061` |

### 2.4 画质档位的自动阶梯（不是通道切换，但同属"降级顺序"）

- 档位集合写死为 `STEPS = [30, 60, 90, 120, 240]`（`app/page.mjs:3721`、`:3784`），降档取"比当前小的最大标准档"。
- **只降不升**：回升分支被 `_autoUpEnabled = false` 关掉（`:3763`），理由写在注释里——自动来回升降每次都要重启编码器、造成 1.2 秒级停摆（`:3760-3762`）。
- 降档三条保护：网络坏（丢包/断链）时**不许**把"出帧不足"算成设备吃不下（`:3690-3707`）；每页面会话最多降 2 档（`:3712`）；两次降档间隔 ≥90 秒（`:3712`）。
- **手动就是手动**：只有 `HQMODE.autoFps === true` 才允许自动降（`:3709-3711`）。
- 自动降档只发 `auto:true`（服务端也不落盘），用户自己的选择永不改写（`:3727-3732`）。
- 起步档由 `__devCapPick()` + 服务端 `caps/target` 共同决定（`:1522-1650`，尤其 `:1532-1540`），并按 `devCap` 上报（`:1040-1047`）。

---

## ③ 解码与缓冲机制

### 3.1 RTC+WebCodecs 的呈现管线（PQ）

- 队列定义与分账计数器：`PQ` 含 `ticks/notDue/starveN/skipN/capDrop/rateN`（`app/page.mjs:1764-1769`），刻意拆开"没到点/没帧可画/被抽帧/超限被动丢"四种。
- **缓冲深度按时间算**：`pqDelayMs = periodUs × (2 + boost)` 夹在 [10,60]ms，`boost` 上限 +2 帧（`:1796-1799`）。注释解释了为什么不能按固定帧数（30fps 下 2 帧会变 66ms）。
- **内容帧率用"窗口计数"**：1 秒窗口内到达帧数 ÷ 时长，再 0.5 EMA（`:1848-1858`）。注释记录了用"相邻间隔 EMA"把 120fps 估成 80fps、导致自己丢掉 32% 帧的事故（`:1836-1847`）。
- **队列上限 5 帧**（原来 8，`:1919-1928`）；**深度 >3 就直接画不排程**（`:1980-1981`）；内容帧率高于屏幕时**按比例均匀抽帧**（`:1985-1994`）。
- **三分法判定"停摆"**：`document.hidden` 或 rAF < 稳定刷新率 60% = 浏览器节流（只记数）；队列非空但画不出 = 真停摆（重锚）；队列空 = 断流（不重锚不重建）（`:1775-1783`、`:1860-1897`）。
- `pacer=cadence` 灰度：按屏幕周期整数倍锁相位，默认关闭（`:2004-2036`）。
- 2026-11-12 的一处**回滚**留着：试过"每 vsync 取最新帧"，离线测试把 120Hz/120fps 打掉一半，已退回"取队首"（`:2037`）。

### 3.2 WS 通道的帧格式、needKey 与参数集

- 二进制帧头 **9 字节**：`u32 ts（单调 µs 低 32 位）| u8 flags | u32 len`（`:4819`、`:4831`、`:4841`）。
- 时间戳**展开成永不倒退**的时间轴（回绕 71 分钟 / 编码器重启归零都会倒退）（`:4816-4827`）。
- `flags.bit0`=关键帧；`flags.bit1`=**服务端在这帧前丢过帧** → 置 `needKey=true`，后续 delta 全丢直到关键帧（`:4828-4833`）；`needKey` 未清除前 delta 直接 return（`:4837-4840`）。
- 解码器有**状态硬挡**：`decoder.state !== 'configured'` 就丢帧（`:4815`）—— 注释记录了"旧 socket 还在喂已关闭的解码器"的竞态（`:4812-4814`）。
- **SPS/PPS 变化 = 服务端重发 `h264-init`**：收到后必须 `close → new → configure`，因为 `configure()` 二次调用抛 `InvalidStateError`（`:4727-4749`）；`configure()`/`flush()` 之后**第一帧必须是关键帧**，故 init 后置 `needKey=true`（`:4744-4748`）。
- 解码错误分三档：宽 >1920 → 直接降档（`:4770-4800`）；宽 ≤1920 且 30s 内 ≤6 次 → 300~400ms 后重连（`:4690-4699`）；否则切低频（`:4701-4702`）。累计 `errs≥8` 时记"下一档上限"并重新申请画质（`:4845-4865`）。

### 3.3 RTC/Worker 通道的参数集与丢包

- Worker 收到的 `reconfig`（参数集变化）→ 重建解码器、**保留最后一帧**不黑屏（`:2311-2315`）。
- Worker 发现解码队列堆积 → `resync`，页面累计次数用于判断"设备吃不下"并降档（`:2316-2321`）。
- 丢包专线：600ms 轮询 `getStats`，`packetsLost` 一涨就 `postMessage({type:'gap'})` 让 Worker 停喂等关键帧，**不改编码参数**（`:2399-2433`）。
- 单次解码报错**不许全局关 HEVC**：60 秒内累计 2 次才 `hevcToH264()`，否则只重建本次会话（`:2332-2351`）。

### 3.4 丢帧策略汇总（谁在丢）

| 位置 | 计数 | 依据 | 证据 |
|---|---|---|---|
| 到达队列超限 | `PQ.over/capDrop` | 队列 >5 帧丢最旧 | `:1923-1928` |
| 主动抽帧 | `PQ.skipN` | 内容帧率 > 屏幕帧率 | `:1989-1994` |
| 深队列直绘 | — | 队列 >3 时不等排程 | `:1980-1981` |
| cadence 灰度 | `PQ.skipN` | 每格只留最新一帧 | `:2032` |
| WS 首帧门禁 | `h264.gapN` | `needKey` 期间丢 delta | `:4833-4840` |
| WS 解码异常 | `h264.errs` | 解码抛错 | `:4846` |
| Worker | `stats.dropped` | 丢包/队列 | `:2320`、`:3978` |
| 浏览器视频路径 | 不可见 | Chrome 自己丢 | `:4577` |

### 3.5 HUD 统计口径（三套 fps，别混）

- **到达/解码 fps**：`_hudFps = Δarrived / Δt`（`:3888`）。
- **实际呈现 fps**：`_hudDrawFps = Δdrawn / Δt`（`:3889`）；`<video>` 路径另有 `_hudVidFps`（rVFC，`:3920`）。
- **HUD 显示**：解码 fps 与呈现 fps 差 >15% 才补 `·显示XX`（`:3931-3937`）；`connMs<2500` 显示 `…`、帧率为 0 显示「静止」（`:3929-3938`）。
- **「缓」的两套来源**：RTC 下 `bufMs = jitterBufferDelay / jitterBufferEmittedCount × 1000`（`:3616`）；WebCodecs 生效时改用 `now - lastFrameAt`（`:3529`），且 >3s 视为不可信直接弃用（`:3530-3533`）。HUD 用后者时打 `(WC)` 标（`:3969`）。
- **码率**：RTC 用 `ΔbytesReceived`；WS 用 `h264.wsBytes` 增量（`:4444`、`:4955`）。
- 另一套自报：WS 每 5s `POST /wc264-diag`（`:4713`、`:4947-5021`），字段含 `dispFps/useTrack/gapN/lat(p50,p90)/rtt/pcm/tdb`，是手机端唯一的可观测通道（手机无法开控制台，`:4710-4712`）。

---

## ④ 全局状态与 WS 生命周期

### 4.1 全局变量清单（模块作用域）

| 分组 | 变量 | 行 |
|---|---|---|
| 模式/会话 | `state{mode,monitor,window,lowBw,control,audio,rect,monitors,windows}`、`stopped`、`SID`、`KEY`、`PA_PAGE_VER` | 982-987、650、646、649 |
| 流畅 RTC | `pc`、`ws`、`statsTimer`、`rtcRetry`、`videoWatch`、`gotVideo`、`lastQ`、`rtcQAt`、`qAppliedKey`、`rtcLastLost/Recv`、`PA_RAW_STATS` | 987、5077-5099、6856 |
| 高清 WS | `h264{ws,decoder,canvas,ctx,codec,stream,frames,fps,needKey,gapN,errs,streamW/H,useTrack,dispFps,latBuf,wsBytes,…}` | 1016 |
| RTC 侧车 | `rtc264Gen`、`RTC264{pc,sid,stream,ownsPrimary,codec,attempts,statsTimer,noVideoTimer,…}` | 1370-1371 |
| WebCodecs 接收端 | `WC264{on,worker,canvas,ctx,stats,frames,gaveUp,restarts,…}`、`PQ`、`_wcLossTimer` | 2210-2217、1764、2406 |
| 画质 | `HQMODE`、`AUTOQ`、`streamW`、`rttMs`、`rttHist`、`advisedSlow` | 1384、2440、1286-1291 |
| 能力探测 | `__devCap`、`__hevcCap`、`PA_WS_WIDTHS`、`HEVC_OFF_MS/HEVC_RETRY_MS/HEVC_NEG_FAIL_MS` | 2922、2871、2981、3212-3221 |
| 输入 | `ptr/longTimer/moved/dragBtn/pinch/zoomG/viewG/zoomCtrl/lastTapAt`、`multiGesture`、`mouseBtnDown`、`activePtr`、`viewPan`、`sendQueue/sendTimer/lastMoveSent`、`heldByCode/heldVkCount`、`paInWs/paInWsRetry/paInWsTimer`、`wheelAcc` | 6276-6281、737、736、6046-6047、6147-6148、5945、6786 |
| 视图 | `view{scale,tx,ty}`、`zoomMode`、`__paBoxCache` | 735-739、5767 |
| 音频 | `audioCtx`、`audioNode`、`audioWs`、`PCM_RING` | 5228-5239 |
| 杂 | `__paMiniWin`、`cmdBusy/cmdHist`、`imgOkAt/deadPolls/failPolls`、`qualityPending`、`paLongRing`、`dotHideTimer` | 5518、5697-5699、7063-7072、5899、5862 |

`window.__*` 是跨函数的**事实上的状态总线**（没有导出接口）：`__wc264`、`__rtc264`、`__pq`、`__hqm`（`:2390-2391`、`:1769`、`:1402`），以及行为开关 `__paWsHevc`、`__paWsHevcFailed`、`__paWsHevcTriedH264`、`__paNativeEncoder`、`__paSrvDown`、`__paReloading`、`__paInWs`、`__paKeepBgStream`、`__paBgStoppedAt`、`__paNoTrack`、`__paNoHevc`、`__paLastInputAt`、`__paUiTimer`、`__wsDiagTimer`、`__paInPingTimer`、`__paH264Watch`。

### 4.2 WebSocket / 长连接清单（同页并存）

| 通道 | 用途 | 建立点 | 重连 | 上行复用 |
|---|---|---|---|---|
| `/ws-h264` | 高清视频帧 + **输入复用** | `:4718` | `onclose` 1.5s 后 `restartH264`（`:4868-4872`） | `{"t":"in","ev":[…]}`（`:6014-6018`） |
| `/ws-input` | 常驻输入 + ping/pong RTT | `:5956`，页面加载即连（`:6001`） | 指数退避 400×1.6^n，封顶 5s（`:5966`） | 输入主通道（`:6006`） |
| `/ws-audio` | PCM 音频 | `:5296`（Worklet）/`:5388`（ScriptProcessor） | `onclose` 1.5s（`:5313-5318`） | — |
| `/rtc` | 流畅模式 SDP/ICE 信令 | `:5151` | 退避 `min(1200×n, 8000)`（`:5221`） | offer/answer |
| `/ws-exp` | 真光标回传 / OCR 实验 | `:11481` | 2s × 5 次后降到 30s（`:11512-11515`） | — |
| REST 轮询 | `/health` 2s、`/hb` 3s、`/h264-quality` 5s、`/wc264-diag` 5s、`/sources` | `:7139`、`:1180-1181`、`:4927-4943`、`:4713`、`:1175` | — | — |

### 4.3 多路并存时的互相干扰（结构性）

1. **"旧回调打断新连接"已写进注释**：`stopRtc()` 里先摘 `onclose/onerror/onmessage` 再 `close()`，否则"旧 socket 的 onclose 会在新连接建好之后才触发，把刚建好的连接又重启一次，形成每 1.5 秒重连一次的循环"（`app/page.mjs:5063-5073`）。
2. **同一事件两个处理器 + 第一行就拆台**：`paBgMaybeResume` 的注释直接写明——页面在 `:7052` 还有另一个 `visibilitychange`，可见时走 `restartH264()→startH264()`，而 `startH264()` 第一行就是 `stopRtc264()`，"把我刚发的 offer 打断，再自己发一次 → 服务端第二条回 answer 失败(already answered)"（`:4376-4381`、`:4424-4433`、`:7052-7061`、`:4461`）。
3. **靠"代际号"做版本守卫**：`rtc264Gen` 在 `stopRtc264` 自增（`:2564`），异步流程处处比对 `my !== rtc264Gen` 就 `return`（`:2643-2690`）；WS 侧用 `h264.gen`（`:1352`、`:4630-4631`、`:4596`）。这是本文件防止旧异步链写坏新状态的**唯一机制**，但它只是"检查后再写"，没有取消语义。
4. **输入 WS 用"引用相等"单飞**：`if (paInWs && (readyState===0||1)) return` + 每个回调开头 `if (paInWs !== s) return`（`:5950-5968`），并且重连前必须清定时器，否则"叠加起来会出现好几个并存的 socket（每条都占服务端资源，还会互相把状态改乱）"（`:5948-5950`）。
5. **回落时会同时改 URL**：`?rtc264=0` 写回地址栏并带 10 分钟 TTL，过期自动清（`:4314-4321`）；`hevcws/wc/tv/pacer/forcew/exp/nohevc/mjpeg/rtt` 同理——**URL 就是功能开关**，刷新/书签会继承。

---

## ⑤ 输入链路与坐标换算

### 5.1 事件源与语义

| 输入 | 处理 | 行 |
|---|---|---|
| 触摸按下 | `overlay.pointerdown`：清上一轮残留 → 记 ptr → **先发 move** → 550ms 后变右键 | `:6325-6400` |
| 触摸移动 | `pointermove`：14px 阈值判拖拽 → 发 `down{b:0}` → 补点 + 当前点 | `:6464-6513` |
| 触摸抬起 | `pointerup`：未拖拽 = 点击（落点用**按下点**） | `:6516-6578` |
| 双指 | `touchstart/move`：落点发一次 move 后光标**固定**，纵向位移 → `wheel` | `:6625-6637` |
| 三指+ | 质心=touch；`zoomMode='system'` → `Ctrl down + wheel`；`='view'` → 本机 transform | `:6638-6666` |
| 外接鼠标 | `isMousePtr` → 每次 move 直接控电脑鼠标，按下即 `down` | `:6328-6350`、`:6443-6462` |
| 滚轮 | `wheel`：`deltaY` 累到 100 走一格，发 `d=-steps`（方向取反） | `:6787-6802` |
| 右键 | `contextmenu`：move + `click{b:1}` | `:6808-6815` |
| 物理键盘 | `keydown/keyup`：`event.code→VK`，成对释放，输入框内不转发 | `:6181-6226`、`:6075-6163` |
| 中文/文本 | `kbtext` → `sendText()` → `{t:'text',s}`（`isComposing` 时跳过回车发送） | `:5675-5692` |

### 5.2 坐标换算（四步，缺一步就"点哪偏哪"）

1. **视觉视口 → 布局视口**：`layoutPoint()` 用 `visualViewport.scale/offsetLeft` 反算（`app/page.mjs:5800-5807`）。
2. **画面缩放反算**：`toScreen()` 里只有 `view.scale` 和 stage 实测缩放一致时才反算，否则**归位缩放状态**（`:5809-5822`，注释：不一致时实测偏 1.5 倍）。
3. **letterbox 黑边**：`contentBox()` 以 `stage` 矩形（不是元素矩形，避免 transform 二次缩放）× `min(rw/nw, rh/nh)` 算 contain 后的真实画面框（`:5786-5798`）。
4. **归一化 → 采集坐标**：`src = state.rect || PA_LAST_SRC || monitors[0] || 流尺寸`，返回 `src.x + fx·src.w`（`:5824-5838`）。注释记录了**必须用采集分辨率而不是流尺寸**（"1600 流 + 2560 采集 ⇒ 触控整体偏 1.6 倍"，`:5824-5826`）。

`videoSourceSize()`（`:990-1015`）决定第 3 步的宽高比，优先级：`__wc264.canvas` → `vid.videoWidth` → `h264.streamW` → `wccv` canvas → `16×9` 兜底。这条链历史上出过两次事故：16:9 写死导致 11% 横向偏移（`:1002-1006`）、WebCodecs 接管后 `videoWidth=0` 掉兜底（`:991-999`）。

反向映射 `toPage()`（屏幕物理坐标 → 页面坐标）用于真光标/黄点定位，同样要叠加 `view.scale`（`:5842-5859`）。

### 5.3 防抖/去重（三层，各有明确阈值）

| 机制 | 阈值 | 目的 | 证据 |
|---|---|---|---|
| 重复 click 去重 | 90ms 内同键同坐标只发一次 | WebView 对一次触摸派发两套 pointer 事件 → 双击 | `:6027-6045` |
| 相邻 move 去重 | 坐标相同不发 | 注入端 12.8% 相邻点重复 | `:6485-6491` |
| 合并事件补点 | 最多回溯 32 个 coalesced | 拖动不连贯 | `:6493-6504` |
| 拖拽判定 | >14px | 手指抖动被误判成拖拽（原 8px） | `:6467` |
| 双击判定 | 320ms | 触摸双击 | `:6540`、`:6560` |
| 长按=右键 | 550ms | 少一次点击 | `:5897`、`:6391-6399` |
| 发送批处理 | 8ms；click/down/up/wheel 立即 flush | 延迟优先 | `:6046-6058` |

**"先 move 再 down"** 是刻意的：点按/拖拽/右键/long-press 四条路径都先发 `move` 再发按键（`:6379-6380`、`:6334-6346`、`:6564-6566`、`:6570-6575`），注释说明本地预测的意义——"电脑光标最终会到这个点，1.5 秒后以电脑回传为准（纠偏）"（`:6381-6386`）。

### 5.4 发送通道（三选一）

`postEvents()`：`/ws-input` 已开 → 直接发；否则复用 `h264.ws`（"这条 WS 本来就是为视频建好的"，`:6008-6018`）；最后才 `POST /input`（`:6020-6023`）。

---

## ⑥ 音频播放链路

两条**互斥**链路，由 `state.mode` 与 RTC 音频轨的有无决定：

- **WebRTC 音频轨**：清晰模式 RTC 侧车（`rtc264AudioStart` `:4128-4191`、`applyRtc264Audio` `:4192-4220`），流畅模式直接用 `<video>` 的音轨（`:5160-5172`）；`jitterBufferTarget=20`/`playoutDelayHint=0`（`:2728-2735`）。
- **PCM over WS**：`/ws-audio` → `Int16 → Float32`（`/32768`）→ 环形缓冲 → AudioWorklet（安全上下文）或 ScriptProcessor 1024 帧（`:5296-5321`、`:5329-5384`）。

细节：

- 环形缓冲参数：`target 140ms / soft 260ms / hard 400ms / cap 3s`（`:5231-5239`）。
- **时钟漂移不用重采样，用"改读速"**：超目标 100ms → 每块最多丢 40ms 快速回收（`:5352-5357`）；目标附近 → 每 8 块挪 2 样本（≈0.1%，"听不出来"，`:5358-5360`）；低于目标 50ms → 重复末帧（`:5361-5364`）。注释明确"改的是播放读速，不动任何时间戳（规则：不许连续改时间戳，NetEq 会电音）"（`:5347-5349`）。
- **爆音（电声）的修法**：欠载时不再 `fill(0)`，而是用上一个输出采样做 64 样本 ramp 淡出（`:5335-5342`）；读指针跳变处交叉淡化（`:5365-5379`）；环形缓冲丢弃按**帧对齐**（偶数样本），否则左右声道错位 = 相位反转（`:5251-5255`）。
- **音画不同步的直接成因**已写在代码里：`audioCtx` 不在 `running` 时 `pcmPush` 直接丢弃，否则"只会把环形缓冲顶到 400ms 硬上限、然后恢复时永久晚 400ms"（`:5246-5248`）。
- 重连：`onclose` 后 1.5s 重建（仅当 `state.audio` 且模式匹配，`:5313-5318`）。
- 诊断：Worklet 模式经 `port` 回传统计，ScriptProcessor 模式读 `PCM_RING`（`:4992-5006`）。

---

## ⑦ UI 能力清单

### 7.1 主界面（模板内，`:537-644`）

- 顶栏 `#paTop`：状态点 + `#stat`（桌面排查用）+ `#hud`（用户看的四项数值）（`:537-541`、`:3963-3964`）。
- 工具条 `#paDock`：键盘 / 声音 / 控制 / 缩放 / 更多（`:543-551`），可收进左边缘把手（`:553`）。
- 「更多」抽屉 `#paSheet`：清晰 / 流畅 / 显示来源 / 桌面 / 命令 / 全屏 / 改地址（仅壳内）/ 小窗（仅壳内）/ 重新连接（`:555-577`）。
- 来源面板 `#srcSheet`：显示器 + 窗口列表 + 刷新（`:580-588`）。
- 缩放浮层 `#zoomPop`：系统缩放 / 画面缩放（`:590`）。
- 舞台 `#stage`：`<img>` + `<video>` + 动态 canvas + 遮挡告警 `#blk` + 黄点 `#dot` + 光标 `#mcur` + 恢复原大小（`:598-612`）。
- 底栏：文字输入 `#kbbar`（含虚拟键行 + 撤销 Ctrl+Z，`:613-633`）、PowerShell 命令 `#cmdbar`（`:634-642`）。

### 7.2 设置面板（14 个折叠分区 / 4 个页签，`:10653-10919`）

| 分区 | 内容 | 行 |
|---|---|---|
| 许可证（可选） | 专业版/免费版徽章、粘贴激活 | 10657、9692-9767 |
| 机器码 | 显示 + 复制 | 10665-10673 |
| 连接与画面 | 地址、已连接时长、分辨率、实时数值、HUD 开关 | 10675-10699 |
| 界面 / 手势说明 | 主题色、把手位置、手势文案 | 10701-10703 |
| 网络连接体检 | Tailscale 安装/登录/直连中继、一键 HTTPS、节点延迟 | 10705-10716、7807-7973 |
| 剪贴板（手机↔电脑） | 发文字 / 读电脑剪贴板（64KB 上限） | 10717-10731 |
| 传文件（手机↔电脑） | XHR 上传带进度、列表/下载、断点续传、目录切换 | 10733-10765、8051-8052 |
| 串流玩游戏（Moonlight） | Sunshine 状态、PIN 配对、局域网开关、游戏列表 | 10767-10795、8733-9160 |
| 画质与流量 | 宽/帧率/码率、自动、固定选择、单窗口采集、HEVC 状态与重试、**原生播放器按钮** | 10797-10828 |
| 外观（主题/光标） | 形状/颜色/大小/自定义图片、真光标 vs 黄点 | 10831、9297-9430 |
| 防窥屏 | 一键黑屏 + 锁本机键鼠 | 10834-10868 |
| 定时开关机 | 休眠/关机 + 唤醒日期、重复规则、任务缺失修复 | 10870、10122-10560 |
| 没有网络时（离线模式） | 局域网开关、二维码、备用地址、热点、2560 开关 | 10871-10880、9800-9880 |
| 诊断导出 / 版本与更新 | 导出报告、检查更新、镜像下载 | 10881-10912 |

### 7.3 能力探测（`window.__devCap`）

- 探测内容：实测 rAF 刷新率、`devicePixelRatio`、`deviceMemory`、`screen`、`innerWidth×innerHeight`、AVC/HEVC **level 表**推算、以及 9 档候选分辨率的 `VideoDecoder.isConfigSupported` 扫描（`app/page.mjs:2922-3187`）。
- 输出 `{w,fps,kbps}`：宽度封顶 `PA_WS_WIDTHS[0]=1920`（`:3017`）、下限回填 1920（`:3022`）、记忆上限 `paWsCapW()`（`:3024`）、`?forcew=` 可覆盖（`:3035-3038`）；帧率按 `__devCapStepHz` 量化、`w≥2300` 时再压帧率（`:3039-3044`）；码率经验式 `w×f×0.12/1000` 夹 [8,20] Mbps（`:3045-3047`）。
- 注释里有两条重要"能力探测不可信"的记录：`isConfigSupported` 会把 2560 报成 supported（`:3011-3017`）、本机桌面浏览器 9 个候选全部 supported（`:3018-3022`）。
- HEVC 探针 `__hevcCap{wc,hw,main10,rtp}`（`:2871`）+ 回落窗口（hw=0 停 10 分钟、hw=1 至少 30 秒再试、协商被拒停 30 分钟，`:3212-3226`）。

---

## ⑧ 脆弱点清单

**1) 单文件 + 模板字符串的结构性风险**
- 注释里出现反引号会**截断整个页面模板**，导致服务起不来（代码自己的警告：`app/page.mjs:3989-3990`）；因此存在两个纯文本级校验器：`app/check-page-js.mjs:1-8`、`release-tools/check-page.mjs:1-16`。
- 测试直接按**文本切片**抽源码跑断言：`release-tools/test-drag-dedup.mjs:16-23` 用 `indexOf('    const _sendMove = function (sx, sy) {')` 定位；改缩进或换行就 `[FAIL]`。这类"字符串即 API"的耦合共 4 处（含 `pacer-timeline.mjs`、`pacertest.mjs`）。

**2) 同功能多套实现**
- **三个画布**：`#wc264c`（`:2256-2271`）、`#wccv`（`:4619-4628`）、`h264.canvas`（`:4627`）；样式串写两遍（`object-fit:contain` 分别出现在 `:2264` 与 `:4623`）。
- **两套 HUD 写入**，且互相打压：`updateWsHud()` 每秒写（`:4436-4458`），`pollStats` 里"刚写过就别动"（`:7013-7025`）。
- **两个 `visibilitychange`**（`:4424`、`:7052`），已在注释里承认互相打断（`:4376-4381`）。
- **输入三条发送路**（`:6006` / `:6014` / `:6020`）；**音频两条**；**缩放两套语义**（系统 `Ctrl+wheel` `:6660-6665` vs 本机 `transform` `:6644-6653`）。
- **按钮状态被当状态机用**：可用性看门狗用 `btnCrisp.classList.contains('on')` 判断"用户是否在清晰"（`:1339`），而兜底 `startMjpeg()` 也会把「清晰」点亮（`:5031`）。

**3) 死代码 / 半死代码（读代码会误判）**
- `h264.ms/sb/mime/appended/queue/jumpTimer` 只剩声明与清零，**MSE 路径不存在**（`1016`、`1355-1360`）。
- multipart MJPEG 的断流看门狗要求 `state.mode==='mjpeg' && !state.lowBw`（`:6987`），但 `startMjpeg()` 必然置 `lowBw=true`（`:5036`）→ **该分支不可达**。
- `showVideoWhenReady()` 内部 `const img = …` 覆盖外层 `img`（`:667`）。
- `vkFromCode()` 里 `if (!code) return 0;` 连写两遍（`:6092-6093`）；`updateMiniMode()` 连续调用两次（`:7102`、`:7104`）。
- **注释与代码相反**：`:713-716` 明确写"2026-11-08 全屏功能已删除……原来这里有 fsBtn / setFsOn / fullscreenchange 一整段，连同 body.fs 的样式一起清掉了"，但 `#fsBtn` 仍在模板里（`:565`），`requestFullscreen`/`exitFullscreen`/`orientation.lock` 仍在跑（`:5560-5582`）。读注释会得出错误结论。

**4) 确认的 bug（读码即可判定）**
- `app/page.mjs:6899` 使用 **`lastInputAt`**，全文件**无定义**（只定义 `window.__paLastInputAt`，`:6048`）→ 版本不一致时的"自动刷新到新页面"逻辑永远不触发，`ReferenceError` 被外层 `catch(e){}`（`:6908`）静默吞掉。服务端已是新版、平板仍跑旧页面的场景会继续存在。

**5) 魔法常量密集（改一处要想三处）**
90ms 点击去重（`:6038`）、320ms 双击（`:6540`/`:6560`）、14px 拖拽（`:6467`）、550ms 长按（`:5897`）、8ms 批量（`:6057`）、100 滚轮单位（`:6795`）、20s×6 兜底重试（`:5053-5054`）、120s 后台宽限（`:4350`）、≥200ms 缓冲重建 + 30s 冷却（`:3832`）、5 帧队列（`:1923`）、8s/15s 首帧（`:2670-2681`）、8 次解码错误（`:4848`）、2 次/60s HEVC（`:2345`）、240ms/110ms 音频水位（`:5231-5235`）。

**6) 隐式耦合**
- 客户端靠**正则解析 `/health` 文本**取 `out/cap/drop10/in/peers/viewers/uq/blk/fg`（`:6943-6963`）——服务端改一行文本，HUD、降档、断流判定、遮挡提示同时坏（`docs/架构盘点.md` 也把这条列为高危契约）。
- `_qBody()` 强制给所有改画质请求补 `client`（否则服务端拒绝），并把 `stream=2` 一起带上（`:1020-1039`）；忘记用 `_qBody` 的地方历史上直接造成"无限降档死循环"（`:4772-4775`）。
- `HEVC 回落` 与 `WS/WS-fail` 三个标志（`__paWsHevc` / `__paWsHevcFailed` / `__paWsHevcTriedH264`）语义交错，注释里反复写"**不要**调 markHevcFallback"（`:4757-4776`、`:4855-4856`、`:4875-4876`）。

**7) 补丁脚本/人工编辑痕迹**
- `:12064-12068` 记录"文件尾部的替换链在一次编辑里被截掉了"→ `__MANIFEST_HREF__` 长期未替换（平板 401）。
- `:4662-4668` 记录了块级作用域导致的**黑屏潜伏 bug**（rAF 里引用 `let cv`）。
- `:2037` 保留了一条"回滚"注释（尝试过的改法被撤回）。
- 目录里并存 `app/page.mjs.bak-move-editor-20261109-1759`（462,941 字节）等备份文件，说明存在手工/脚本双轨修改。

**8) 状态分散在 localStorage / URL / window 三处**
- localStorage 键至少 11 个：`ctl`（`:984`）、`zoomMode`（`:732`）、`pa-client`（`:1035`）、`hqAuto/hqAutoKbps`（`:2447-2449`）、`hqFps/hqKbps`（`:2608-2609`）、`paTrack`（`:4924`）、`pa.exp.hires/mode`（`:11819`、`:11824`）、`pa.accent/pa.handleSide`（`:704-707`）、`hint.flow`（`:3452`）、`paWsCapW2`（`:2984`）。删设备/换域名后行为会与预期不同，排查时容易漏。
- **单位混用**：`PQ.periodUs` 是微秒而 `performance.now()` 是毫秒，注释记录了"画两帧后彻底不动"的现场（`:1939-1940`）；`PCM_RING.avail` 以样本计，HUD 里除以 96 换算毫秒（`:5002`）。

---

## ⑨ 未确认疑点

1. **基线行号可能不是 HEAD**：任务书写 10,573 行，实测 12,070 行（`PAGE_VER='2026-11-18.79'`）。若其他分析员按 10,573 引用行号，结论需要对齐同一 commit 后再合并。
2. **`docs/架构盘点.md` 已过期**：它描述的是 1095 行的 `page.mjs`（该文档第 46 行、以及 §8-3 的 `page.mjs:256` 等引用），行号与当前文件无对应关系，不能当证据。其"§8 疑点"里"MSE/raw 链路是否还活"的结论需按当前代码重判（页面 `postMode()` 仍固定发 `mode:'mjpeg'`，`:1259-1266`）。
3. **原生播放器完全是黑盒**：页面只做深链与 HUD 标签（`:8062-8071`、`:4453`），其解码/输入/音频/降级逻辑在 `android` 壳内，本次未覆盖；"原生播放器 vs WS+WebCodecs"两条路的取舍没有在页面侧体现。
4. **`/ws-exp`、`/exp/ocr`、`/cursor` 的生产默认值未确认**：入口在 `?exp=ocr`（`:11795-11805`），高清增强默认开（`:11817-11821`），但服务端是否默认提供 `/exp/ocr` 未验证。
5. **`pacer=cadence` 灰度仍默认关闭**（`:2013-2016`），是否已在真机评估、是否会转正，代码里没有结论。
6. **第二路（`stream=2`）档位完全由服务端决定**：页面只上报 `devCap`（`:2623-2634`、`:4487-4495`），客户端无法自证自己拿到的是哪一档，排查时只能靠 `_pk.profile` 的一句提示（`:4498-4500`）。
7. **`audioCtx.sampleRate / 48000` 的 `ratio` 算出来但没用于重采样**（`:5283`），非 48kHz 设备上是否存在隐性音高/节奏问题未验证。
8. **`h264.queue`/`h264.ms` 等字段是否被外部脚本或打包流程引用**（`pack.ps1` 等）未排查；若被引用，删除会静默失败。
9. **`state.lowBw` 的语义漂移**：初值 `false`（`:983`），`startMjpeg()` 恒置 `true`（`:5036`），而 `pollStats`/HUD/断流判定都用它区分"省流量"与"普通 MJPEG"（`:6923`、`:7026-7029`、`:6987`）——历史语义（用户按钮）已删除（`:5632-5633`），现在它实际等价于"是否在兜底"。

---

### 附：阅读本文件的推荐入口（下次接手用）

`982`（state）→ `4460`（startH264 判定链）→ `2595`（startRtc264）→ `2210`（WC264）→ `1764/1832/1932`（PQ 队列与呈现）→ `4718-4894`（WS 帧循环）→ `3384-3984`（RTC HUD/降档）→ `5760-5860`（坐标）→ `6325-6802`（手势）→ `5946-6058`（输入发送）→ `5228-5384`（音频）→ `6884-7050`（轮询/HUD/自愈）。
