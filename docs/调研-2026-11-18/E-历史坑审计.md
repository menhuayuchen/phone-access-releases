# E · 历史坑审计：13 份 docs 里的"教训"，现在还有几条是真的？

> 任务：不复述文档，**逐条验证"现在是否仍然有效"**。判定基准是**当前代码 + 配置文件 + git 历史 + 本机实测**，不是文档自述。
>
> - 审计时间：2026-11-18 19:0x~19:5x（Asia/Shanghai），仓库 HEAD = `90ae6dff`
> - 行号基准（行号一律以 read 工具为准）：`app/page.mjs` 12132 行、`app/screen-server.mjs` 10441 行、`app/nvenc-dual.cs` 1239 行
> - 实测环境：`adb devices` = 平板 **HA2KMMJH**（不是旧文档里的手机 RMX8899）；仓库 `app\` 与生产 `%LOCALAPPDATA%\PhoneAccess` 的 `page.mjs / screen-server.mjs / wc264-worker.js / pcm-worklet.js` **四个文件哈希全同**；生产在跑（8660 监听；`node` / `nvenc` 87MB / `capture` / `input` / `audio` / `rtc-h264` + 一个隐藏 PowerShell 跑 PhoneAccess 脚本＝supervise）；生产 `product.config.json` = 宽 2368/90fps/20000kbps（与仓库那份不同，见 R4）
> - 统计：**仍有效 57 条（E1~E57）/ 已过时 27 条（O1~O27）/ 需复核 11 条（R1~R11）**
> - 标记：† = `AGENTS.md` §9/§10 已收录（本次补了代码行号证据，可直接替换旧表述）；其余为本次新增候选。
> - 用到的验证手段：`grep`/`read`（源码与注释）、`Test-Path`（路径）、`git log -S`（谁推翻了谁）、`ffmpeg -filters/-encoders`（二进制能力）、`Get-FileHash`（仓库↔生产一致性）、`adb devices`。
>
> **本文件只做审计，未改任何源码、未重启任何服务。**

---

## 仍有效（建议写入 AGENTS.md）

| # | 规则（可执行的断言） | 证据（文件:行 / 实测） | 来源文档 |
|---|---|---|---|
| E1 | **[编码] `GOP_SEC` 只能是 2 秒。** 0.5 秒 → IDR≈1MB → TCP 队头阻塞 + 巨帧整帧丢 → 花屏（历史根因）；8 秒 → 最小化画面变慢 + 花屏最长等 8 秒才恢复（实测回归后已回退）。改这个常量前先跑 `check-gop.cjs`。 | `app/nvenc-dual.cs:57`（`const int GOP_SEC = 2`）；`app/nvenc-dual.cs:444`（注释记录 0.5s→2s 的原因）；`release-tools/check-gop.cjs:33`（合格区间 1.3~3.2s，exit 0）；回退 commit `2e525403` | 修复-又顺又卡 §一/§十三 |
| E2 | **[编码] VBV 必须是 250ms（`kbps/4`），不能回到 2 秒；maxBitRate 只能是 1.3×。** VBV=2s 时 RC 允许单帧一次吐 8Mbit → 每 0.5 秒一个 1MB 巨帧。 | `app/nvenc-dual.cs:58`（`VBV_DIV = 4`）、`:1223-1229`（VbvBits，下限 200kbit）、`:449`（`kbps*1000*13/10`）、`:450` | 修复-又顺又卡 §一 |
| E3 | **[编码] NVENC 的 level 必须写 0 = AUTOSELECT，不许写死 5.1。** 写死 L5.1 时码率上限约 40Mbps，用户设 50M 直接 `rc=8 Invalid Level`，连续 4 次失败后整条流掉到 ffmpeg。 | `app/nvenc-dual.cs:426-428`（注释 + `Marshal.WriteInt32(...,0)`） | 修复-又顺又卡 §26.2① |
| E4 | **[编码] GOP 长度不能靠 `Reconfigure()` 改**（NVENC 明确 `rc=8 …not supported`），只能在初始化写 `fps*GOP_SEC` + 主循环 `forceIdr` + 服务端收帧时按需要 IDR。 | `app/nvenc-dual.cs:631`（rc=8 注释）、`:445`（初始化 gopLength）、`:1175`（`frames % (fps*GOP_SEC)`） | 修复-又顺又卡 §一 |
| E5 | **[编码] fps 热更新必须写回主循环真正读的那个 `fps` 变量。** 只写 `curFps` 会让"降档到 30fps"实际仍出 118.7fps，同时码率按 30fps 算 → 码率失控到 3 倍。 | `app/nvenc-dual.cs:634-669`（注释含"实测仍 118.7fps"）、`:481` | 修复-又顺又卡 §一 |
| E6 | **[编码] 帧时间戳必须用真实经过时间（`Stopwatch.Elapsed.Ticks/10`），不能用 `frames*1e6/fps`。** 否则 fps 一改时间戳就跳，长时间会漂。 | `app/nvenc-dual.cs:1168-1171` | 修复-又顺又卡 §一 |
| E7 | **[编码] 本机 `nvEncodeAPI64.dll` 是 API 11：手搓 `NV_ENC_CONFIG` 只对 HEVC 成立。** 第二路 codec 默认必须 `hevc`；H.264 拿不到合法配置就要放弃第二路，绝不许把主路拖死。 | `app/nvenc-dual.cs:34`（`NVENCAPI_VERSION = 11`）、`:374`（H.264 走手搓配置 `rc=8 Unsupported color format`）；`app/screen-server.mjs:1643-1651`（`nativeDualS2Codec` 非 "h264" 即返回 `hevc`） | 修复-又顺又卡 §11.1/§12.2 |
| E8 | **[编码] 原生编码器模式下必须跳过 ffmpeg 第二路**（`h264WantDual()` 直接 false）：原生独占 DXGI，再抓一次必 ACCESS_LOST；"两台都各自 HEVC"由 nvenc 进程内两路负责。 | `app/screen-server.mjs:2905-2916` | 修复-又顺又卡 §10.1 |
| E9 | **[编码] "只有 1 个观众且它要 H.264"才允许临时整体切 ffmpeg H.264；还有别人在看就让页面走兜底（409 `native-hevc-only`）。** 切换必须是临时的，编码器一停就回 HEVC。 | `app/screen-server.mjs:2263-2274`（h264Ensure）、`:2362-2376`（/rtc264/offer）、`:2369`（`__h264Temporary`）；引入 commit `8059dd94` | 修复-又顺又卡 §11.2 |
| E10 | **[服务端] 编码器"进程活着但不出帧"必须靠服务端看门狗：>5 秒无新帧就杀（让它被 exit 逻辑重拉），连续 3 次 → 2 分钟内改用 ffmpeg。** 页面侧重构建解码器救不了"编码器不出帧"。 | `app/screen-server.mjs:1267-1290`（5s 杀、3 次→120s、启动 12s 宽限、动手后 15s 观察） | 修复-又顺又卡 §四.5 |
| E11 | **[服务端] 配置热重载是 5 秒轮询 `product.config.json`；fps/kbps 走热更新不重启，只有 width 变了才重启编码器。** | `app/screen-server.mjs:1178-1228`（`:1225` width→restart、`:1228` `setInterval 5000`） | 修复-又顺又卡 §26.2③ |
| E12 | **[服务端] 只有 `%LOCALAPPDATA%\PhoneAccess\product.config.json` 是权威配置**（仓库里有 **23** 份同名副本，改错地方等于没改）。改完用 `GET /config-info?k=` 对 `file` 与 `live`。 | 实测 `Get-ChildItem -Recurse -Filter product.config.json` = **23 个**；`app/screen-server.mjs:8379`（`/config-info`） | 修复-又顺又卡 §26.4① |
| E13 | **[服务端] `h264-quality.state.json` 启动时只允许恢复 `irMs`，width/fps/kbps 一律以配置文件为准。** 老状态文件不得压过配置。 | `app/screen-server.mjs:249-267`（读 `irMs`/老 `ir`，三条"配置优先"注释在 `:254-256`） | 修复-又顺又卡 §26.4② |
| E14 | **[服务端] 设备档位记忆/设备上限只许作用于"自动档"；手动档（`auto:false`）一律不受它压制。** 判断"我改了画质为什么不生效"时，先看请求带没带 `auto:true`。 | `app/screen-server.mjs:8499`（整段 `m.auto === true` 才进）、`:8507-8515`（按记忆上限压 fps/width/kbps）、`:8563`/`:8570`（另一处宽度压回，同样只 auto）；主路 ABR 的 ceiling 取 `H264_KBPS`（`:1144`）。**注意：自动档确实还会被记忆的 kbps 压到 ≤20000，见 O27/R8** | 修复-又顺又卡 §26.4③（部分）+ §25.6 |
| E15 | **[服务端] 运维要封顶宽度只能用 `screen.h264.maxWidth`，且只作用于自动档；手动档一律按用户给的来（超了由客户端自己降档）。** | `app/screen-server.mjs:8562-8566` | 修复-又顺又卡 §25.6 |
| E16 | **[服务端] 所有"压档/拦截"只对 `auto:true` 生效，手动档一律放行。** 把手动档一起拦了 = 用户"改了没反应"（已犯过两次）。 | `app/screen-server.mjs:8483`（匿名降档）、`:8570`（设备档位）、`:8563`（maxWidth） | 修复-又顺又卡 §25.6/§27.1② |
| E17 | **[服务端] 拒绝匿名降档必须回 `200 + {ok:true, skipped:'anonymous-downgrade'}`，不能回 403 或 `ok:false`** —— 老页面会把它当"改档失败"弹红字并重试。 | `app/screen-server.mjs:8488-8491` | 修复-又顺又卡 §25.2 |
| E18 | **[服务端] 被动设备不降档必须同时满足四条**：`auto:true`、最近 60 秒有人操作、操作者不是请求方、这次是往下调；跳过时回 `skipped:'passive-viewer'`。 | `app/screen-server.mjs:8543`（回包）、`:8519-8545` 区段 | 修复-又顺又卡 §十四 |
| E19 | **[服务端] ABR 参数：5 秒窗口 gap≥2 → ×0.65；gap=1 → ×0.85；无 gap 吃掉剩余差距的 1/3（至少 +8%）；手动改档立即 `h264AbrReset()`。** 没有"让位 120 秒"这回事了（见 O10）。 | `app/screen-server.mjs:1159-1172`、`:8461-8473` | 修复-又顺又卡 §19.3/§26.2② |
| E20 | **[服务端] 发送队列上限 `wsHighBytes` 默认 96KB（≈58ms），超了必须走 gap：整帧丢 → 只等关键帧 → 向编码器要 IDR；关键帧允许穿透阈值。** 改大 = 陈旧帧堆积 = 手感迟到。 | `app/screen-server.mjs:1062`（默认 96KB，可配 16KB~1MB） | 修复-又顺又卡 §22.3/§二 |
| E21 | **[服务端] `jpegWanted()`（谁真的需要 JPEG）必须和 `wanted()`（谁在看画面）分开算。** 原生编码器服务的清晰观众**不算** JPEG 需求，否则 `capture.exe` 为一个不存在的观众空转（实测 0.30 核 → 0.003 核；报告口径曾达 4.53 核）。`/health` 的 `jv=` 是判据。 | `app/screen-server.mjs:4634`（jpegWanted）、`:6389`（`viewers=… jv=…(s,p,c,nat)`） | 修复-又顺又卡 §21.1 |
| E22 | **[服务端] 主路主人（租约）判据不能放长**：心跳窗口 30 秒、真正观看 60 秒、只认领不观看 20 秒即失效；走第二路的设备必须先 `releasePrimaryIf()`，否则"死主人/第二路设备"会把能解 HEVC 的设备挤到低档。 | `app/screen-server.mjs:3538-3562`（`primaryOwnerAlive` / `releasePrimaryIf`） | 交接-2026-11-13-双路与权限 §3 |
| E23 | **[服务端] `/wc264-diag` 的 body 上限是 8192 字节。** 老的 2048 会把正常 diag（实测 2579B）整条 `req.destroy()` 掉、一行日志都不留。 | `app/screen-server.mjs:8936-8939` † | 交接-2026-11-13-HEVC-rtp0 §3 |
| E24 | **[服务端] 判"有没有画面"必须看连续 2~3 条 `[wc264-diag]` 的 `解/画` 是否在涨，且真 diag 一定带 `ua=` / `hevc=wc/hw/main10/rtp` / `分账=`；字段全 0 的多半是 `hevcToH264()` 的小报文被同一个格式器打出来的。** | `app/screen-server.mjs:8986-9013`（区分小报文与真 diag）、`app/page.mjs:4118-4119`（真 diag 带 `hevc:__hevcCap`） † | 交接-2026-11-13-HEVC-rtp0 §2 |
| E25 | **[页面] `PA_MAX_W = 2368`。** 分辨率下拉必须有 2304/2368，2560 必须标注"很多设备解不动"（选了会写进配置，每次开机先撞一次黑屏）。 | `app/page.mjs:2998`（`PA_MAX_W = 2368`）、`:2999`（阶梯）、`:10861`（下拉含 2304/2368，2560 带警告） | 修复-又顺又卡 §27.1① |
| E26 | **[页面] 编码器换参数集时必须 `close()` → `new VideoDecoder()` → `configure()`，不能对已 configure 的解码器二次 configure**（会抛 `InvalidStateError` 被误判成"这台设备不行"）。configure 期间的关键帧要存 `pendingKey`，`waitKey` 只在提交成功后清。 | `app/wc264-worker.js:359`（先 close 旧）、`:366`、`:386`、`:398-400`（pendingKey）、`:522-530`、`:454-457` | 修复-又顺又卡 §四.2；交接-2026-11-10-花屏回归 §一 |
| E27 | **[页面] 落到低频兜底后必须主动重试回高清：每 20 秒一次、最多 6 次，回到高清清零。** 只靠 `wasDown` 那一次机会，服务端重启 6 秒就能把设备永久钉在 5fps。 | `app/page.mjs:5099-5120` | 修复-又顺又卡 §9.2① |
| E28 | **[页面] Service Worker 缓存名必须是固定 `pa-shell`，且 401 兜底要优先当前缓存（`pickShell`）。** 缓存名带版本号会产生空缓存并命中更旧的外壳 → 设备版本倒退。 | `app/screen-server.mjs:10006-10011`（`const CACHE = 'pa-shell'`）、`:10051`（pickShell）、`:10073-10076` | 修复-又顺又卡 §9.2② |
| E29 | **[页面] HEVC 能力判定：7 条探针（L93/L120/hev1/L153/L123 + hw + main10），且"任一证据即支持"（`wc ‖ hw ‖ main10`），不能强制要求 `prefer-hardware`。** Android 对 prefer-hardware 普遍保守 → 会把能解 HEVC 的机器误判成"只收 H.264"而塞进第二路 1280。 | `app/page.mjs:2897`（left=7）、`:2911-2917`（7 条）、`:3111` / `:3221`（`wc‖hw‖main10`，2026-11-18） | 修复-又顺又卡 §28.6 |
| E30 | **[页面] `ownsPrimary` 未知时必须当"允许"；`apply()` 里不许 `return` 吞掉手动改档。** 服务端没给 owner 时，`ownsPrimary=false` 会把手动改档全静默吃掉（请求根本没发出）。 | `app/page.mjs:8328`（`typeof pk.owner === 'boolean' ? pk.owner : true`）、`:8384-8386`（只提示不 return） | 修复-又顺又卡 §28.1 |
| E31 | **[页面] 自动档的码率上限必须跟 `caps.maxKbps`／配置走，不许写死 20000。** 写死等于配置里 50000/100000 全白配。 | `app/page.mjs:1595`（`Math.max(6000, Math.min(capK‖100000,100000))`）、`:1592-1594`（注释记着旧 bug） | 修复-又顺又卡 §25.7① |
| E32 | **[页面] 回放历史画质偏好必须带 `persist:false`。** 否则"看起来像手动改档"会把临时降档写进 `product.config.json`，从此 30fps/8000kbps 重启也回不来。 | `app/page.mjs:1616`（注释 + persist:false）；`app/screen-server.mjs:8463-8473`（`m.persist !== false` 才落盘） | 修复-又顺又卡 §25.6/§27.1③ |
| E33 | **[页面] 不要在页面正在跑的时候从外部 POST 画质去"验证档位"。** 页面是画质的最终决策者：它会重连时再发一遍自己的档位，外部的中间失败还会被阶梯降级记进设备记忆。要验档位就走设置面板的手动档。 | `app/page.mjs:1616`（页面回放会覆盖外部改动）；`app/screen-server.mjs:8483`（匿名降档被拦）、`:8570-8578`（设备档位只对自动档生效） | 修复-又顺又卡 §9.5 |
| E34 | **[页面] `[rtc264-stop] 原因=switch-to-h264` 不是"降级"。** 它只是 `startH264()` 第一行清理旧会话的固定字符串。 | `app/page.mjs:4516` † | 交接-2026-11-13-HEVC-rtp0 §6.2 |
| E35 | **[音频] 欠载与回收都不许硬切波形（不许 `fill(0)`）：欠载要 1.33ms 线性淡出/淡入（`RAMP=64`@48k），回收跳变要 ~0.67ms 交叉淡化。** | `app/pcm-worklet.js:24`（`RAMP = 64` ≈1.33ms）、`:39`/`:48`/`:66`/`:78`（xfade）；`app/page.mjs:5296-5297` | 修复-又顺又卡 §三；修复-声音电声 §二 |
| E36 | **[音频] Worklet 目标水位 90ms、死区 40ms（`over>3840` 才回收，按偏差比例 2~16 采样/拍）；死区不能再小** —— 20ms 死区时一次链路抖动就打穿（实测 60 秒出现 61 次欠载）。 | `app/pcm-worklet.js:20`（`target = 48000*2*0.09`）、`:73-95`（含 20ms 实测记录） | 修复-又顺又卡 §15 |
| E37 | **[音频] ScriptProcessor 回落路径的目标水位是 140ms / 软 260ms / 硬 400ms，硬丢必须帧对齐（`& ~1`）。** 丢奇数采样会让左右声道错位 → 相位反转 = 典型"电声"。 | `app/page.mjs:5292-5294`（0.14/0.26/0.40）、`:5312`（`& ~1`）、`:5320`、`:5414`（`dropEven`） | 修复-声音电声 §二.1 |
| E38 | **[音频] `audioCtx` 不是 `running` 时一律不往环形缓冲写。** 否则缓冲被顶到 400ms 硬上限，恢复后永久晚 400ms（音画不同步的直接来源）。 | `app/page.mjs:5305-5308` | 修复-声音电声 §二.2 |
| E39 | **[音频] `/ws-audio` 必须 `setNoDelay`（音频小块不能被 Nagle 攒）；音频发送侧丢块阈值 64KB（≈340ms）。** 漏了就是"咔"。 | `app/screen-server.mjs:4424`（注释+setNoDelay）、`:4009`（`bufferedAmount > 64*1024`） | 修复-又顺又卡 §三.3/§三.4 |
| E40 | **[音频] `audio.exe` 环缓冲必须是 200ms + 发送前裁到 120ms（不是 2 秒）。** 2 秒环缓冲被钉满就是"声音晚 2.2 秒"的历史根因。 | `app/audio.cs:639`（`AudioRing(… 2/5)`=200ms）、`:640`（`MaxRingBytes`=120ms）、`:856`（TrimTo） | 版本快照-2026-11-08 §2 |
| E41 | **[音频] 严禁用"连续改时间戳/PLL"做音画补偿。** 只许两种：治本（源头少投/多投）或罕见离散修正（>400ms 才丢/补）；现方案是改播放读速（`PCM_RING`）+ 丢补采样。 | `app/page.mjs:5290-5298`（PCM_RING 现行方案）；`app/pcm-worklet.js:89-95`（丢/补采样） † | 会话交接-2026-11-13 §10.3；修复-声音电声 |
| E42 | **[安卓] 原生播放器输入坐标必须用"采集分辨率"（`/h264-quality` 的 `maxCapture`），不是流分辨率。** 用流尺寸 = 0.75 倍偏移（2560 采集 vs 1920 流）。拿不到 maxCapture 时退化成流尺寸会重现偏移，必须在日志里显形。 | `android/lightscreen-app/src/main/java/com/lightscreen/app/NativePlayerActivity.java:286`（取 maxCapture）、`:302-305`、`:555-557`（mapX 用 capW）；日志 `采集坐标系` 在 `:539-542` | 交接-新会话-原生播放器UI与触屏-2026-11-18 |
| E43 | **[安卓] 触摸事件顺序必须 `move → down → move → up`。** 先 down 等于"在上一个位置按下再拖走"，轻则落点不准，重则把单击变拖拽。 | `NativePlayerActivity.java:533-549` | 交接-新会话-原生播放器UI与触屏-2026-11-18 |
| E44 | **[安卓] `NativePlayerActivity` 必须 `exported=false`（调试期才临时 true）；改 manifest 的 `exported` 必须带 activity 名做上下文替换** —— 用属性字符串全局替换曾误改 `MainActivity`，整个 App 拉不起来。 | `android/lightscreen-app/src/main/AndroidManifest.xml:57`（NativePlayerActivity=false）、`:40`（MainActivity=true，launcher 必须 true）、`:67` | 交接-新会话-原生播放器UI与触屏-2026-11-18 §五.1 |
| E45 | **[工具] 生产 `bin\ffmpeg.exe` 是精简版：实测只有 21 个 filter（无 `testsrc`/`testsrc2`/`concat`/`psnr`/`overlay`），`-encoders` 里没有 `libx264`（只有 `hevc_nvenc` / `h264_mf`）。** 所以"合成源 A/B 台架"跑不起来，编码参数的 A/B 只能走真抓屏（`enc-ab.mjs` + `scene-motion.html`）。 | 实测 `app\bin\ffmpeg.exe -filters` = 21 条、grep testsrc/concat/psnr 全 0；`-encoders` 里 libx264=0、hevc_nvenc=1、h264_mf=1 | 交接-2026-11-10-花屏回归 §九；交接-2026-11-12-intra-refresh |
| E46 | **[工具] 重启服务端用 `POST /restart-service`（回 ok 后 300ms `process.exit(0)`，守护进程拉起，不需要管理员）；不要用 `/offline/on` 重启** —— 它会把 `screen.offline` 写成 true（用户多次发现"离线模式自己开了"）。 | `app/screen-server.mjs:8030-8038`（注释写明历史副作用） | 交接-2026-11-07-会话收尾 §二.6 |
| E47 | **[工具] 不要几分钟内反复重启 screen-server：`capture.exe` 是单实例命名管道（maxInstances=1），旧进程的半开连接会把管道占死 → 永久无帧。** 卡住时的正确顺序：停 capture → `/restart-service` → `start-screen.ps1 -Quiet`。 | `app/capture.cs:81`（`NamedPipeServerStream(name, PipeDirection.Out, 1, …)`）；`app/supervise.ps1:436/478`（看门狗判据） | 交接-2026-11-07-会话收尾 §八 |
| E48 | **[工具] supervise 的"capture 卡死"看门狗只在 `viewers>0` 时才判** → `/health` 的 `viewers` 口径必须先算对（清晰模式观众也算），否则看门狗形同虚设。 | `app/supervise.ps1:432-436`、`:478`；`app/screen-server.mjs:6389`（`viewers=` 口径） | 交接-2026-11-07-会话收尾 §八 |
| E49 | **[工具] 改 `page.mjs` 后必须跑 `app\check-page-js.mjs`**（`node --check` 看不到模板字符串里的页面 JS）；并且 `PAGE_HTML` 是 `String.raw` + 反引号模板，**里面连注释都不许出现反引号**（会把模板提前截断 → 服务启动就 ReferenceError）。 | `app\check-page-js.mjs` 存在（实测）；`app/page.mjs:12128-12130`（`__MANIFEST_HREF__` 用函数式替换） | 交接-2026-11-10-花屏回归 §六.4；交接-2026-11-10-缓冲问题 §四 |
| E50 | **[工具] 不许用 `RTCEncodedVideoFrame.timestamp` 的跳变猜丢帧。** 它是 90kHz 刻度、按侧车到达时刻打的，实测相邻差 1~9576 乱跳；试过一版：10 秒误判 86 次、白丢 520 帧。 | `app/wc264-worker.js:37-38`（90kHz、只观测）、`:92`、`:101`（noteInTs 说明）、`:465`（`只做观测，不参与丢帧判断`） | 交接-2026-11-10-花屏回归 §四「一条否定结果」 |
| E51 | **[工具] 侧车丢帧时必须置 `needKey` + 帧头 gap 位；绝不能用 PLI/FIR 置 `needKey`**（PLI 成串 → 长期没帧 → 页面判冻结 → 重连死循环）。 | `app/rtc-h264/main.go`、`app/rtc-h264/gap_test.go`（实测存在，3 用例）；帧头 9 字节格式见 `release-tools/check-gop.cjs:16` | 交接-2026-11-10-花屏回归 §四.1 |
| E52 | **[工具] 帧协议改动必须 Node 与侧车同时改**（帧头 = `ts u32BE ‖ flags u8 ‖ len u32BE`，共 9 字节）。历史上单边改成 13 字节头 → 解码崩溃（`received 2671 / decoded 460`），已完全回退，别重试。 | `release-tools/check-gop.cjs:16`（帧头定义）；`app/rtc-h264/main.go` 与 `app/screen-server.mjs` 双端 | 交接-2026-11-10-缓冲问题 §四.2 |
| E53 | **[工具] `pack.ps1` 的二进制不是从 `app\` 取，而是从生产目录（`$ProdDir`）取** → 改完 `.cs` 的正确顺序是：编译 → 部署到 `%LOCALAPPDATA%\PhoneAccess` → 打包。只放回 `app\` 不会进包。 | `app/pack.ps1:24`（`$ProdDir = …PhoneAccess`）、`:184`（`$prodFiles`）、`:270-277` | 真光标-交接-2026-11-07 §五；交接-2026-11-07-会话收尾 §四 |
| E54 | **[工具] 真光标是 `features.realCursor`（默认 true），不是 `experiments.cursor`；发布版把 `experiments` 整块当 `{}`（`/exp/*` 一律 404）。** 新半成品开关只许加在 `experiments` 下。 | `app/product.config.json:146-149`（`features.realCursor: true`）、`:167-171`（experiments 说明） | 真光标-交接-2026-11-07 §一/§四 |
| E55 | **[工具] 唤醒任务必须以 `SYSTEM / ServiceAccount / Highest` 注册 + `WakeToRun`，否则到点不醒（4 轮失败/1 轮成功的定论）；非提权的 `Get-ScheduledTask` 查不到 SYSTEM 任务，别下"任务消失"的结论。** | `app/power-apply.ps1:349`（`New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest`）、`:327`（`-WakeToRun`）、`:172`（`New-WakeTrigger`） | 交接-2026-11-07-会话收尾 §定论/§补充 |
| E56 | **[环境] PowerShell 的 `Get-Content/Set-Content` 读写 UTF-8 源码会乱码，改代码只用 read/edit/write（或显式 `[IO.File]::ReadAllText` + UTF8）；行号一律以 read 工具为准。`.ps1` 必须 UTF-8 with BOM（实测 `supervise.ps1`/`power-apply.ps1`/`lan-firewall.ps1`/`start-screen.ps1` 全是 `EF BB BF`）且不能写 `//` 注释；`.mjs`/`.json` 必须无 BOM；`node` 不在 PATH（实测 `Get-Command node` 失败），用 `%LOCALAPPDATA%\PhoneAccess\runtime\node.exe`。** | 实测 BOM 头 `EF BB BF` ×4；`Get-Command node,ffmpeg` → exit 1；node 路径实测存在 | 会话交接-2026-11-13 §5/§8；交接-2026-11-10-缓冲 §四.4；交接-2026-11-10-花屏 §六.4 |
| E57 | **[流程] 音频/画质类"看起来像时间戳问题"的现场，先抓真实数据再改代码**：`release-tools/` 里现成有 `audio-probe.cjs`（抓 /ws-audio 块间隔）、`video-probe.cjs`（逐帧大小/关键帧）、`video-gap-test.cjs`、`video-stress-test.cjs`、`net-throttle.cjs`、`enc-ab.mjs`、`live-sample.mjs`、`test-drag-dedup.mjs`（实测 8 个都在）。 | 实测 `Test-Path release-tools\<name>` 全 True | 修复-声音电声 §一；修复-又顺又卡 §六/§十六/§二十四 |

> 说明：E1/E19/E36 的"实测数字"来自文档记录 + 当前代码常量互证；若要更新成"今天的数字"，按 `AGENTS.md` §5 跑 `smoke.mjs --gop` 与 `check-gop.cjs`。

---

## 已过时（不要再写进 AGENTS.md）

| # | 原规则（曾是对的） | 为什么过时（代码/commit/实测证据） |
|---|---|---|
| O1 | "清晰模式 GOP 1s→0.5s，丢包后最多黑半秒"（`product.config.json` 里现在仍这么写） | 实际是 **2 秒**：`app/nvenc-dual.cs:57`。配置注释 `app/product.config.json:52` 是 2026-11-08 的陈旧文案，**不要照抄**。 |
| O2 | "GOP 2 秒→8 秒更优：关键帧开销 12.4%→2.95%、呈现 78–85fps 没退化"（修复文档 §十三） | 已回退：commit `2e525403`（GOP 8s 回退到 2s —— 最小化变慢 + 花屏复现是同一根因）。8s 的实测收益（省 3% 带宽）换不回两个体验回归。 |
| O3 | "默认码率 20000→14000"（版本快照-2026-11-08 §2、配置注释 §52） | 现配置 `screen.h264.kbps = 50000`（`app/product.config.json:62`），生产实际 20000（用户档位）。14000 是 1.0.20 时代的值。 |
| O4 | "默认 120fps；建议改成跟随屏幕（待做）"（修复文档 §22.4/§23.1） | 已落地：`app/product.config.json:61` `fps=90`；页面一次性迁移 `hqDefaultV2`（`app/page.mjs:1411-1417`）；手动选 120 仍生效。规则应写成"默认跟屏"，不再是"待做"。 |
| O5 | "WebView 的 ~15%（实为 30%）呈现损失页面层无解，必须另做原生播放器（估 3~5 天，不建议和 WebView 混改）"（修复文档 §12.1/§18.5） | 已落地并真机验证：commit `b4a7164d`（原生播放器上屏 118~128fps）；`NativePlayerActivity.java` 存在且带音频/输入/操作条。 |
| O6 | "下一步最可能有效的是把 WS 接收端换成 canvas + rAF 自绘（`?tv=0` 做 A/B）"（修复文档 §八） | 已被自己的实测推翻：修复文档 §9.3 记录 canvas 呈现 75–82 ≈ track 76，**没有优势**且占主线程 → 保持 track。 |
| O7 | "WebCodecs 路径（`/ws-h264`）只能 20–60fps，需实测能否到 90fps"（交接-2026-11-10-缓冲问题 §三风险评估） | 现已 118–128fps：WebView 路径见修复文档 §9.3（解 119–125／呈现 76–85），原生播放器见 commit `b4a7164d`（上屏 118~128fps）；`nvenc` 侧由 `check-gop.cjs` 的 2 秒窗口间接验证。 |
| O8 | "宽度上限 1920 是临时刹车，`PA_ALLOW_HIGH_RES=1` 才放开，等宽度所有权收齐后必须拆掉"（修复文档 §25.5 债1/§25.6） | 已拆：`grep PA_ALLOW_HIGH_RES app/` = **0 命中**；现上限 `PA_MAX_W = 2368`（`app/page.mjs:2998`），手动档不受设备记忆限制（`:8570` 只对 auto）。 |
| O9 | "改 `page.mjs` 必须管理员/UAC 重启才生效"（会话交接-2026-11-13 §10.1） | 只需要 `POST /restart-service`（`app/screen-server.mjs:8030`，300ms 后 exit，守护进程拉起，**不需要管理员**）。"必须重启"仍然对（`screen-server.mjs:1` 启动时 `import { PAGE }`），"必须管理员"已过时。 |
| O10 | "手动改档后 ABR 进 120 秒让位期，让位期内完全不动作"（修复文档 §25.7②） | 已明确删除：`app/screen-server.mjs:8461` 注释「不再有"让位 120 秒"—— 让位会让用户设的 50M 迟迟上不去」。现行为：手动改档 → 立即 `h264AbrReset()`，新值即上限。 |
| O11 | "ABR 下限 `max(3000, 目标×0.35)`"（修复文档 §19.3） | 现代码是 `max(2000, ceiling*0.3)`：`app/screen-server.mjs:1145`。 |
| O12 | "改第二路档位要重启整个 ffmpeg，主路会断一下"（交接-2026-11-13-双路 §2/§7.1） | 原生编码器支持 `Reconfigure()` 热改码率/帧率不重启（`app/nvenc-dual.cs:957`；修复文档 §19.4 实测"降档全程呈现仍 117fps"）。只有 width 变化才重建编码器（`screen-server.mjs:1225`）。 |
| O13 | "测试机 = 手机 RMX8899 / Android 16 / adb `3B161X00YLS00000`"（交接-2026-11-15-对比测试 §七） | 当前设备是平板 **HA2KMMJH**（实测 `adb devices` → `HA2KMMJH device`）；产品主设备也从手机换成了平板（90Hz）。 |
| O14 | "轻屏生产无看门狗，必须手动拉起（`cmd /c node screen-server.mjs …`）"（交接-2026-11-15-对比测试 §七） | 实测生产在跑守护：8660 监听、`node`/`nvenc`/`capture`/`input`/`audio`/`rtc-h264` 进程齐全、并有一个隐藏 PowerShell 在执行 PhoneAccess 目录下的脚本（= `supervise.ps1` 形态，脚本内 `:436/:478` 有 capture 卡死看门狗）；另有 `POST /restart-service`。手动 `node …` 拉起只在隔离实例用。 |
| O15 | "仓库里有 11 个 `product.config.json`"（修复文档 §26.4①） | 实测 **23 个**（`.backups/`、`.release/`、`.selfuse/`、`dist/*`、`docs/独立审查包-第二轮/` 等）。"只有 `%LOCALAPPDATA%` 那份生效"仍然对，数字要改。 |
| O16 | "要给不吃 HEVC 的设备 H.264，得另开一路，和 DXGI 单消费者冲突"（更早一轮的说法） | 已被修复文档 §10.1 自己更正：原生编码器**同一进程**里两路（`13841e11`），不需要第二次抓屏；老的 ffmpeg 第二路在原生模式被 `h264WantDual()` 跳过（`screen-server.mjs:2905-2916`）。 |
| O17 | "单设备只解 H.264 → 直接把主路切成 H.264（保持分辨率/帧率）"（修复文档 §11.2 之后的 2026-11-18 中间版本） | 已关闭：commit `6a831f51`「关掉'单设备切主路 H.264'规则 —— 它导致主路在 HEVC/H.264 之间反复重启」。现在流的 select 里只记日志、不切编码（`screen-server.mjs:3607` 一带）。注意：**"唯一观众 + RTC 要 h264 → 临时切 ffmpeg"（E9）仍存在**，两条规则别混。 |
| O18 | "90fps 这类非整除档在 120Hz 屏上没有整数倍节拍（66%），产品应把可选帧率收敛到 30/60/120"（交接-2026-11-13-HEVC-rtp0 §3） | 前提变了：平板是 **90Hz**（90 是整除档），且默认就是 90fps；页面帧率选项 30/60/90/120/240（`app/page.mjs:10861` 附近的 `hqFps`）。这条只在"120Hz 屏 + 90fps"组合下成立，别当通用规则。 |
| O19 | "改完页面用 `node release-tools/check-page.mjs app/page.mjs` 检查"（会话交接-2026-11-13 §10.2） | 该路径**不存在**（`Test-Path release-tools\check-page.mjs` = False）；正确位置是 `app\check-page-js.mjs`（存在，实测），且它是唯一能查模板内嵌脚本的那个。 |
| O20 | "音频目标水位 110ms（ScriptProcessor 140ms），比目标多 100ms → 每块回收 40ms"（修复-声音电声 §二.1） | 同一晚后续已改：Worklet 目标 **90ms** + 40ms 死区 + 按偏差比例回收（`app/pcm-worklet.js:20/73-95`）。只有 ScriptProcessor 回落路径仍是 140ms（`app/page.mjs:5292`）。 |
| O21 | "第二路固定 1280×800@60 **H.264**"（修复文档 §28.6 现象描述） | 原生编码器的第二路默认也是 **HEVC**：`screen-server.mjs:1643-1651`（`nativeDualS2Codec` 默认 `hevc`）。"第二路是 H.264"只在 ffmpeg 第二路（非原生）时成立。 |
| O22 | "`NativePlayerActivity` 只是裸 SurfaceView + 左上角 HUD，没有任何控件、返回只能靠系统手势"（交接-新会话 §二） | 同一文档上半部分已记录修完：底部「返回/设置/重连」操作条（3 秒自动隐藏、第一次点击只叫出操作条）+ 沉浸全屏。代码里 `ui.removeCallbacks(hideBar)` / `hideBar` 存在（`NativePlayerActivity.java:246` 一带）。 |
| O23 | "原生播放器点哪都偏 0.75 倍（用流尺寸映射）" | 已修：`mapX` 用 `capW`（`NativePlayerActivity.java:555-557`），并已验证点 (2000,800)→桌面 (2000,800)。别再无脑按"比例 0.75"排查。 |
| O24 | "`maxCaptureWidth = 2560` 说明可以推 2560"（配置字段误读） | 那是**采集宽**（`product.config.json:37`）。发送上限是 `PA_MAX_W = 2368`（`page.mjs:2998`），实测 2560×1600 / 2432×1520 configure 失败。 |
| O25 | "已知遗留：配置里仍是你选的档位，下次开机还会先撞一次（每次 1~2 秒）"（修复文档 §27.4） | 已修：commit `741198f1` + `screen-server.mjs:608-622`（证据驱动降档时**同步把配置宽度降到新天花板**）。 |
| O26 | "自带 ffmpeg 只有 29 个 filter"（交接-2026-11-10-花屏回归 §九） | 数字漂移：实测当前 `-filters` = **21 条**。结论（无 testsrc/concat/psnr、合成源 A/B 跑不起来）不变。 |
| O27 | "设备档位**不再压码率**（只压宽度/帧率），码率上限以配置为准"（修复文档 §26.4③；§28.3 同义） | 代码里仍在压：自动档请求会被设备记忆的 `lim.kbps` 封顶（`app/screen-server.mjs:8512`），而 `devProfCeiling()` 的 kbps = `max(8000, min(20000, w*fps*0.12))`（`:590`）→ 自动档最高只能到 **20000kbps**。这与"自动档以配置 `target` 为目标"（§28.3）冲突。手动档不受影响（`:8499`）。详见 R8。 |

---

## 需人工复核

| # | 条目 | 疑点 |
|---|---|---|
| R1 | HEVC 能力判定的两套口径 | 自动档/阶梯用"任一证据"（`page.mjs:3111`、`:3221`），但 **WS+HEVC 的门禁仍是 `wc && hw`**（`page.mjs:4577`）。而注释（`:4581`）写明平板 Chrome 对 7 条探针**全报 false**（wc=0）→ 平板实际只能靠 `?hevcws=1` 强制走 WS+HEVC。要么统一口径，要么确认平板现在走的是原生播放器、这条路已不重要。 |
| R2 | 6a831f51 的提交信息与代码不完全一致 | 提交说"主路编码**只由配置决定**"，但 `h264Ensure`（`screen-server.mjs:2263-2274`）与 `/rtc264/offer`（`:2362-2376`）仍会在"唯一观众要 H.264"时临时切 ffmpeg H.264。两条机制谁在实际路径上生效，取决于客户端走哪条路 —— 建议明确写清"哪个入口会切编码、哪个不会"。 |
| R3 | `h264-quality.state.json` 的残留字段 | 生产文件内容是 `{"width":2368,"fps":90,"kbps":20000,"irMs":500}`，而代码只读 `irMs`（`screen-server.mjs:249-267`）。留着 width/fps/kbps 会让排障的人以为"状态文件还在覆盖配置"。建议写入时只存 `irMs`。 |
| R4 | 仓库配置 vs 生产配置不一致 | 仓库 `app/product.config.json`：`version 1.0.27`、`width 1920`、`kbps 50000`（19718B）；生产：`version 1.0.26`、`width 2368`、`fps 90`、`kbps 20000`（19693B）。两条都"合理"，但**哪份是当前生产真相、1.0.27 是否已部署**需要用户/发布负责人确认（发布规则要求用户明确同意）。 |
| R5 | 同批审计文档自相矛盾 | `docs/调研-2026-11-18/C-原生与部署.md:78` 写 `GOP_SEC=8`（"2 秒→8 秒"），而实测当前 `app/nvenc-dual.cs:57` 是 **2**，且 GOP 8s 已被 `2e525403` 回退。建议 Lead 统一以本文件 E1 为准并修 C 文件那行。 |
| R6 | Go 工具链有两套，文档给的命令不一致 | `tools\go\bin\go.exe` 与 `C:\Users\ccj\gotool\go\bin\go.exe` **都存在**；`.p1-avsync` 时代用前者（`GOPROXY=off`），11-10 文档用后者（1.24.5，`GOTOOLCHAIN=local`），`go.mod` 要求 1.24。侧车 `netem.go` / `gap_test.go` / `h265_rfc_test.go` 该用哪套没定论。 |
| R7 | `?nohevc=1` 调试开关在生产页面可用 | `app/page.mjs:3292/3399-3400/4517`：带参数就按"吃不动 HEVC"处理。自用版没问题，**发布版要不要剔除**（或像 `experiments` 一样被 profile 门控）没人定过。 |
| R8 | 自动档的码率其实仍被"设备记忆"封在 ≤20000 | `devProfCeiling()` 返回的 kbps = `max(8000, min(20000, w*fps*0.12))`（`screen-server.mjs:590`），且**主路自动档会用它封顶**（`:8512`）。所以"配置 50000 + 自动档"实际拿不到 50M，只能 20M —— 与 §28.3"自动档以配置 target 为目标"的设计意图冲突。要么这是有意（防解码端扛不住码率），要么忘了拆；本次未找到注释说明。 |
| R9 | 设备档位自愈的两个时间常数与 AGENTS.md 不一致 | 服务端设备记忆：**稳定 120 秒**抬一档，且"刚降过档 10 分钟内不自动升"（`screen-server.mjs:626-639`）；页面 `localStorage.paWsCapW2` 才是 **30 分钟**（`page.mjs:3013`）。`AGENTS.md` §6 把两者都写成"30 分钟无失败抬一档"→ 建议按代码分开写。 |
| R10 | README/文档里的"隔离台端口"与当前占用 | `.p1-avsync\hevc-neg\`（9813/9815/9816）与 `.p1-avsync\netlab` 目录都在（实测）。但这些端口是否被别的隔离实例占用、探针是否还能跑通，本次未实测（只读审计不动进程）。要用前先 `netstat` 确认。 |
| R11 | 侧车（`rtc-h264`）相关旧规则现在只在 RTC 路径成立 | 主路已迁到 WS+WebCodecs（`/ws-h264`），HEVC 判定在页面 `__hevcCap`；而 `交接-2026-11-13-HEVC-rtp0` 的"看侧车 answer SDP / getCapabilities"只对 `/rtc264` 路径有效。旧文档里的"侧车"结论若不标明路径，很容易被当通用规则用错。 |

---

### 一句话给后续所有会话

历史文档里有两类东西：**验证过的物理极限**（E1~E9、E25、E45 这些，别重试）和**当时的实现细节**（O 系列，代码一改就废）。
抄之前先看编号：带 E 的可以信，带 O 的当历史看，带 R 的去问人或实测。
