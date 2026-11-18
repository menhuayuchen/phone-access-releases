# D · 安卓 App + 商业许可 + 发布体系 + bug 谱系

> 调研范围：`android\lightscreen-app\`、`android\native-spike\`、`release-tools\`、`sfx\`、`site\`、`app\` 的许可/配额/打包部分，以及全仓库 702 条提交标题。
> 方法：grep 定位 + `read` 带 offset/limit 读片段 + `git log` 统计；全程只读，未改任何源码、未打包、未提交。
> 证据标注格式：`文件:行号`（行号以 `read` 工具为准）或 commit 短哈希。代码引用不超过 5 行。

---

## ① 一分钟总览

- **Android 是"薄壳 + 一条实验性原生通道"**：`MainActivity`（1871 行 / 99,919 B）本质是一个 WebView 容器，页面（`app\page.mjs`，12,070 行）仍是唯一的功能载体；`NativePlayerActivity`（1218 行 / 55,314 B）是 2026-11-18 才接进产品的灰度通道，用 MediaCodec→SurfaceView 绕开 WebView 的 75~85fps 呈现瓶颈（`NativePlayerActivity.java:47-58`）。
- **原生通道是自包含单文件**：WS 客户端、MediaCodec、输入、AudioTrack、HUD 全在这个文件里，不动 `MainActivity` 一行（`NativePlayerActivity.java:54-57`）。它连三条既有服务端通道：`/ws-h264`（视频）、`/ws-input`（输入）、`/ws-audio`（音频）——见 `:422-424`、`:387`、`:395`。
- **商业模型已经"退坡"完成**：2026-10-29 上 half-free（freemium），2026-11-06 全面免费，2026-11-08 连 7 天试用一起删掉。今天许可证只当"身份+换机找回设置"，配额引擎的代码还在，但结论被写死成 `true`（`licence-state.ps1:74-75`、`screen-server.mjs:5846-5848`）。
- **发布是双轨**：`build.ps1 -Track selfuse|release`，发布版走 `.release` staging + 三段 scrub 去标识化 + `mark-release` 把 `profile` 改成 `release`，最后用 SFX 拼成单 exe（`release-tools/build.ps1:55-73`、`build-release.ps1:34-45`、`sfx/build-sfx.ps1:5-12`）。
- **bug 谱系是这次最有信息量的部分**：`release-tools` 85 个文件里有 **43 个一次性 `patch-*` / `fix-*` / `remove-*` 脚本（50.6%）**，全部被提交进 git；702 条提交里 **fix 占 201 条（28.6%）**，fix 里 **47.3% 打在"画面/编码"**上。
- **改动是高度集中的**：`page.mjs` 被改 345 次、`screen-server.mjs` 248 次，而 `capture.cs` 仅 3 次、`input.cs` 5 次、`audio.cs` 8 次、`pack.ps1` 35 次 —— 两个 JS 大文件承接了几乎所有迭代，C# 采集/输入/音频层基本冻结（lead 侧统计，本文引用）。
- **最危险的三处脆弱点**：① 打包读的是仓库外 `D:\android-toolchain` 那份源码（`build-apk.ps1:44-48`）；② 安卓版本号散落在 4 个地方且已互相不一致；③ 官网自己就有 v1.0.25 / v1.0.26 混排和一个版本号写错的下载链（`site\index.html:36,195`、`site\light-screen\index.html:242,263`）。

| 指标 | 数值 | 证据 |
|---|---|---|
| 仓库提交总数 | 702（2026-10-29 → 2026-11-18，21 天，≈33 条/天） | `git rev-list --count HEAD` |
| fix 提交 | 201（28.6%）；feat 186（26.5%）；docs 121（17.2%） | `git log --pretty=%s`，按标题首词 |
| fix 里"画面/编码"占比 | 95 / 201 = 47.3% | 同上，关键词分类 |
| 一次性补丁脚本 | 43（patch 30 / fix 12 / remove 1），全部 tracked | `release-tools\` 目录实测 + `git ls-files` |
| 补丁脚本命中最大的两个文件 | `page.mjs` 26 次、`screen-server.mjs` 23 次 | 逐脚本 grep |
| 被改最多的文件 | `page.mjs` 345 次、`screen-server.mjs` 248 次、`pack.ps1` 35、`install.ps1` 22；`capture.cs` 3 / `input.cs` 5 / `audio.cs` 8 | lead 侧 `git log --name-only` 统计 |
| 安卓目录提交数 | 17（占 2.4%），集中在 11-14 与 11-17/18 两波 | `git log -- android` |
| 已出安装包版本 | 1.0.4 → 1.0.27（24 次 bump）+ 安卓 v1.4 → v2.2 | `git log` release 前缀 + `dist\` |
| 站点当前宣称版本 | v1.0.26（首页），客户端仓库版本 1.0.27 | `site/index.html:36`、`product.config.json:150` |

---

## ② 安卓 App 架构

### 2.1 三层结构

| 层 | 载体 | 职责 | 证据 |
|---|---|---|---|
| 页面层 | `app\page.mjs`（12,070 行，服务端下发） | 全部业务 UI / 解码 / 画质 / 输入 / HUD | `page.mjs` 全局 |
| 壳层 | `MainActivity` WebView + JS 桥 | 加载地址、协议回落、刷新率、保活、小窗/PiP | `MainActivity.java:891-1018` |
| 原生层（灰度） | `NativePlayerActivity` | MediaCodec 硬解 + SurfaceView 上屏 + 直发输入 | `NativePlayerActivity.java:419-448` |

设计动机写得很直白：WebView 的 WebCodecs 路线真机呈现只有 75~85fps，MediaCodec→SurfaceView 能到 118fps（`NativePlayerActivity.java:50-52`；两处真机数据见 commit `a07dbe18`、`b4a7164d`）。

### 2.2 WebView 壳怎么干活

- **加载与协议回落**：用户不写协议头时先试 `https://`，失败回落一次 `http://`（`MainActivity.java:677-699`；回落触发在 `onReceivedError`：`:984-993`）。
- **SSL 只对内网放宽**：`onReceivedSslError` 从"无条件 proceed"收紧成"仅私有地址段放行"，公网一律 cancel（`:924-938`，私有段判定见 `:301-319`，含 10/8、192.168/16、172.16-31、100.64-127、`.local/.lan/.internal`）。
- **渲染进程自愈**：`onRenderProcessGone` 返回 true，销毁旧 WebView 重建并重载保存的地址（`:966-982`）——这是"黑屏只能杀进程"的修复。
- **页面热更新**：每 45 秒问 `/page-ver?k=…`，版本变就 toast + reload（`:417-475`）。这是 `patch-pv.cjs` 在服务端 `/health` 加 `pv=` 的客户端对端。
- **刷新率自适应**：页面 `window.__hqm.effFps` 每 3 秒轮询一次，60fps 就 60Hz、90/120 才请求高刷（`:483-512`、`:588-594`）。注释写明这是"浏览器不烫、软件端很烫"的根因修复（`:129-133`）。
- **JS 桥只有 5 个方法**：`version / setFps / openSettings / floatWindow / showAppMenu / canFloat`（`:584-622`），桥名 `paAppBridge`（`:896`）。页面检测到桥才多显示"改地址""小窗"按钮 —— 一套页面两种体验（`:259-262`）。
- **触控低延迟**：`ACTION_DOWN` 时 `requestUnbufferedDispatch`，让手势不吃 vsync 排队（`:1044-1053`）。
- **音频焦点**：长期持有 `AUDIOFOCUS_GAIN`，被抓走时用 `evaluateJavascript` 暂停页面 `<audio>`（`:321-358`）。
- **自带小窗（v1.9）**：把**现有 WebView 从 Activity 摘下来塞进 `TYPE_APPLICATION_OVERLAY` 悬浮窗**，不新建会话、不重连（`:1125-1128`）。真机踩过的坑：窗口坐标按横屏算、退到竖屏桌面就跑出屏外 → 用 `Resources.getSystem()` 的自然方向尺寸 + `clampFloatToScreen()` 修（`:1129-1165`、commit `27806fd0`）。
- **PiP**：`buildPipParams` + 进出 PiP 时通知页面 `window.paMini(...)`、`window.__paKeepBgStream`（`:1075-1121`）。

### 2.3 原生播放器如何接管解码

- **入口**：页面 `location.href = 'lightscreen://native?codec=hevc'` → `shouldOverrideUrlLoading` 拦 `lightscreen` scheme → `startActivityForResult`（`page.mjs:8069`、`MainActivity.java:946-948`、`:541-563`）。Intent 只传 `base/key/client/codec`，不读全局状态（`:556-563`）；返回码区分"只是返回"与"返回并开设置"（`:1754-1761`）。
- **帧源协议**：`/ws-h264?k=&client=&codec=hevc&stream=1`；文本帧 `h264-init` 带 `codec/kind/description(base64)/width/height`，二进制帧是 `[ts u32BE][key u8][len u32BE][data]`（`NativePlayerActivity.java:422-424`、`:478-502`）。
- **两种帧头都要兼容**：9 字节（单路）/ 10 字节（双路），靠"长度必须精确等于 9+len / 10+len"来判定（`:504-527`）。
- **解码**：HEVC 把 hvcC 拆出 VPS/SPS/PPS 转 Annex-B 填 `csd-0/csd-1`；H.264 直接把 avcC 丢进 `csd-0`、帧保持 AVCC（`:990-1010`）；每帧 `avccToAnnexB` 后 `queueInputBuffer`，`releaseOutputBuffer(idx, true)` 零拷贝上屏（`:1044-1064`、`:1090-1104`）。`needKey` 守卫保证解码器重建后先等关键帧（`:1034-1037`）。
- **上屏不拉伸**：`VideoSurface.onMeasure` 按视频宽高比居中 letterbox（`:119-125`、`:348-380`），修的是"1920×1200 被拉到 2560×1570（1.63 vs 1.60）"的 2% 拉伸。
- **触屏坐标桥接（两处真 bug 的化石）**：
  - 参照系必须是**采集（远程桌面）分辨率**，不是流分辨率 —— 实测采集 2560×1600、流 1920×1200，按流算只有 75%（`:88-92`、`:254-267`）。
  - 事件顺序必须 **先 move 再 down**：服务端的 down 是"在当前光标位置按下"，先 down 后 move 会把单击变成拖拽（`:531-552`）。
  - 启动时异步问 `/h264-quality` 拿 `maxCapture`，采集高按流宽高比反算（`:264-310`）；拿不到就退回流尺寸并打日志（`:291`）。
- **三条通道的生命周期不一样**：输入/音频在 `onCreate` 建一次，视频重连不重建（`:450-453`，`:462-464` 还留着一行"删掉 `inputWs = null`"的注释）——这是"touch 有反应但事件发不出去"的修复。
- **TLS**：wss 分支强制 `setEndpointIdentificationAlgorithm("HTTPS")` 做主机名校验（`:806-816`）；单文件里自造的 RFC6455 客户端（握手 + 帧解析 + 掩码 + ping/pong，`:746-935`），零第三方依赖。
- **输入与音频**：输入走 `/ws-input`，2ms 攒批 + 2s 心跳（`:685-745`）；音频走 `/ws-audio`，裸 PCM s16le 直接 `AudioTrack` MODE_STREAM，缓冲至少 30ms 且 `PERFORMANCE_MODE_LOW_LATENCY`（`:1135-1202`）。
- **HUD**：`Decoder.stats()` 用 `OnFrameRenderedListener` 数真实上屏帧率（`:1066-1074`、`:1015-1022`），每秒刷新。

### 2.4 保活与"划掉即退出"

- 前台服务 `KeepAliveService`（109 行）：`startForeground` + `IMPORTANCE_LOW` 静音通知，让切后台不被冻结（`KeepAliveService.java:37-46`、`:70-107`；`MainActivity.java:1829-1851` 启动并 toast 状态）。
- **反向语义**：`START_STICKY` 会让"划掉"被系统重建，导致"用户以为关了其实还在传"；于是同时加 `android:stopWithTask="true"` 和 `onTaskRemoved` 里 `stopSelf()`（`KeepAliveService.java:44-45`、`:53-68`；`AndroidManifest.xml:61-69`）。
- **后台停流计时搬到原生**：页面 `setTimeout` 在真机后台根本不触发（实测 2 分钟一条 `page-bg-120s` 都没有），所以原生 `Handler` 记 120 秒 → 调 `window.__paBgStop('app-bg-120s')`；小窗/PiP 里不停（`MainActivity.java:91-111`）。
- 其他保活/体验细节：`FLAG_KEEP_SCREEN_ON` + 沉浸式（`:251-252`、`:640-668`）、内存压力 `onTrimMemory` 主动 `freeMemory/clearCache`（`:1056-1067`）、退避重连 3/10/30 秒（`:994-1005`）。

### 2.5 打包与版本号

- **不走 Gradle**：Gradle 官方源国内约 13KB/s，而工程零第三方依赖，于是手工串 `aapt2 compile → aapt2 link → javac → jar → d8 → 塞 dex → zipalign → apksigner`，全程离线约 20 秒（`build-apk.ps1:5-19`、`:67-131`）。踩过的坑写在注释里：R8 8.2.2 吃一堆 `.class` 会内部 NPE，必须先打成 jar 再喂 d8（`:96-107`）。
- **min/target 手动传**：`--min-sdk-version 24 --target-sdk-version 34`（`:75-83`），因为没有 AGP 注入。
- **签名**：默认用 `seller-keys\lightscreen-release.jks`（RSA 4096 / 12000 天），口令从同名 `.pass` 读；找不到就退回 debug 并黄色告警（`:133-153`）。密钥身份说明见 `docs\安卓签名与密钥说明.md:36-43`。
- **投递自校验**：产物先拷到 `Downloads\PhoneAccess` 并比对 SHA256，不一致直接 throw；再归档到 `dist\android\LightScreen-Android-v<版本>.apk` 并二次校验（`:158-185`）。注释记着教训：路径写错 → Copy-Item 静默失败 → 用户下了旧包以为"没改"（`:159-161`）。
- **版本号四处**（这是硬伤，见 ⑥ F2）：
  1. `build-apk.ps1:29-30` 默认 `-VersionCode 200 -VersionName '2.0'`；
  2. `MainActivity.java:65` `APP_VER = "v2.2 · 11-14"`；`:830` `APP_CODE = 210`；
  3. `site\android\version.json:2-3` `versionCode 219 / versionName 2.2`；
  4. `dist\android\` 文件名 `v2.2.1 … v2.2.8`（8 个文件全是 50,130 B）。
- **壳层更新检查**：读 `https://menhuayuchen.github.io/phone-access-releases/android/version.json`，只比 `versionCode`，有新版给"下载"按钮（`MainActivity.java:829-879`）。`version.json` 的 `url` 指向 Gitee `v1.0.25/lightscreen-v2.2.apk`（`site\android\version.json:6`）。
- **Manifest 关键约束**：`usesCleartextTraffic=true`（内网明文）、`hardwareAccelerated=true`（WebCodecs 要 GPU）、`configChanges` 一大串（转屏不重建、不白掉一次流）、`sensorLandscape` 固定横屏、`NativePlayerActivity exported=false` 当灰度开关（`AndroidManifest.xml:4-7,32,37-59`）。

### 2.6 `android\native-spike\`（先验证、再接线）

| 文件 | 作用 | 证据 |
|---|---|---|
| `FrameSource.java` | 传输层接口，**刻意不 import android**，可在纯 JVM 跑协议测试 | `FrameSource.java:4-11` |
| `WsFrameSource.java`（279 行） | 最小 WS 客户端，已对齐 `/ws-h264` 的 init JSON + 帧头 | `WsFrameSource.java:20-28` |
| `NativeDecodeSpike.java`（272 行） | MediaCodec HEVC 能力探针 + 最小解码内核 | README:12-14 |
| `jvm-test\` | 纯 JVM 协议自测：493 帧 / 54.3fps / 6.18Mbps PASS | README:20-26 |
| `standalone\` | 可安装验证 APK（包名 `com.lightscreen.spike`，20.4KB，debug 签名） | README:16,27-29 |

它先回答"这块 SoC 支不支持 2560×1600 HEVC"（探针打印 `2560x1600=1/0`），再回答"能不能上屏"，最后才把代码合进产品 App —— 这是本项目里少见的"先 spike 后集成"的工程习惯（README:30-45）。

---

## ③ 商业许可与配额机制

### 3.1 形态演变（21 天走完"收费 → 全免费"）

| 日期 | 事件 | 证据 |
|---|---|---|
| 10-29 | 打 `baseline:` 快照，然后做 **半免费改造**：拆 402 整站闸门、上超清每日配额引擎、个性化许可锁定、收款码随包 | `00b8f698`、`a9cb5196`、`dc7d7d83`、`34e59d3c` |
| 10-30 | 7 天全功能试用（卸载重装不刷新锚点）+ 并发限 3 台 + 套餐页（免费/专业 ¥98/定制面议），后调到 ¥68 | `3e2c06f1`、`45040fbc`、`e4ef0950`、`c10fb6f1` |
| 10-31 | 加 ¥10/月体验版（每台最多 3 次，人工核对），官网 4 档价 | `ec897fba`、`936b0554` |
| 11-03 | 机械码 v2 加 SMBIOS UUID（双算法兼容老许可证）；服务端试用台账（默认关闭） | `cc17bce1`、`e7bae370` |
| 11-06 | **全面免费化**：去掉体验版/专业版/收款码/联系方式；并发不再限台数；个性化对所有人生效 | `1665fe71`、`b842eb0c`、`d87e2a84` |
| 11-06 | 改名"轻屏"，v1.0.17 正式发布 | `cdfb26ff` |
| 11-08 | **彻底删除 7 天试用 + 音画校准**，`effectiveUsable` 恒 true | `32eba6b9`、`9de5bdb8` |
| 11-17 | 1.0.27 双轨出包（只出包、未发布） | `3bf3fea9`、`docs\打包记录-1.0.27.md:1-12` |

### 3.2 许可技术链：两次验签，一次展示

```
licence.json（客户粘贴/放入）
   ├─ PowerShell：licence-state.ps1 → Test-Licence → 写 licence.state.json（给 Node 读）
   └─ Node：screen-server.mjs → checkLicenceObject() → 自己再验一遍（权威结论）
页面：page.mjs → GET /licence → 只做展示与开关
```

- **为什么两层**：RSA 验签和 CIM 机器码在 PowerShell 里写最省事，画面服务是 Node，所以 PS 算结果落盘、Node 只读结果（`licence-state.ps1:5-8`）。
- **但 Node 不信状态文件**：2026 年第二轮审查 H3 之后，权威判定改成"由本进程自己验 `licence.json` 的 RSA 签名"，`licence.state.json` 的 `usable` 一律忽略，只提供机器码/客户名/branding/support（`screen-server.mjs:5787-5794`、`:5800-5851`）。
- **规范化字符串必须逐字节一致**：`name\nmachine\nissued\nexpires(空=>never)\nedition\nver`（PS 侧 `licence.ps1:139-154`，Node 侧 `screen-server.mjs:5869-5873`）。
- **公钥两处内嵌**：`licence.ps1:23-24` 与 `screen-server.mjs:5866-5867` 是同一把 RSA-2048 模数；私钥在 `seller-keys\private.xml`（不进仓库）。
- **机器码**：v2 = CPU ProcessorId + 主板序列号 + 主板型号 + SMBIOS UUID → SHA256 前 16 位十六进制、4 位分组；v1 只用于兼容老许可证（`licence.ps1:26-35`、`:85-90`、`:112`）。缓存到 `machine.id`（`file:98`），本机当前值 `5FE5-CFE7-7B27-370B`（`app\machine.id`）。
- **验签的 fail-closed 细节**（都是审查后补的）：六个字段必须全是字符串（免得 PS 的 `"True"` 与 Node 的 `"true"` 打架，`screen-server.mjs:5886-5896`）；字段不许含 `\r\n`（`：5898-5907`）；`expires` 全空格判格式错（`：5909-5914`）；读不到本机机器码直接不可用（`:5927-5936`）；日期只认 `YYYY-MM-DD` 且按本地时区当天 23:59:59 到期（`:5947-5967`）。

### 3.3 付费/免费曾经绑在哪里

| 绑定点 | 机制 | 现状 |
|---|---|---|
| 超清配额 | 抓屏宽 > 1920 视为超清档；未授权每天免费 `ultraFreeSecPerDay` 秒；**强制点在发帧处**，用完把发帧宽钳到 1920，次日 0 点自动恢复（`screen-server.mjs:5991-6004`） | 代码在，闸门失效（见下） |
| 个性化 | 主题/光标形状大小颜色/自定义导入按 `/licence` 的 `usable` 锁 | 页面写死 `const licensed = true`（`page.mjs:9301`、`:9433`） |
| 并发观看 | 免费版最多 3 台 | 配置改 0 = 不限（`product.config.json:80`），`FREE_MAX_VIEWERS` 只剩定义与 /h264-quality 回包字段（`screen-server.mjs:6013`、`:6066`），**没有任何闸门调用** |
| 试用 | 7 天全功能 + 卸载重装不刷新的注册表锚点 | 11-08 删除；`licence-state.ps1:40` 明写"trial.ps1 已删除" |
| 收款/联系 | `branding\支付宝.png / 微信.png / 联系.txt` 由 `licence-state.ps1` 扫描后透传页面（`licence-state.ps1:52-70`、`:88`） | 11-06 起不再随包发（`pack.ps1:177`），路由保留 |

### 3.4 现状：一台"熄了火但还挂着档"的配额引擎

- `effectiveUsable` 被写死为 true：`licence-state.ps1:74-75`、`screen-server.mjs:5846-5848`。
- 因此配额累加分支永远进不去：`if (!lic || !lic.effectiveUsable) { ultraUsage.seconds += 1; ... }`（`screen-server.mjs:6045`）。
- 但计时器、`ultra-usage.json` 落盘、`ultraStatus()` 全还在跑（`screen-server.mjs:6037-6048`、`:6050-6066`）；本机 `app\ultra-usage.json` 还留着 `{"date":"2026-10-30","seconds":1}` 的历史值。
- 配置里也留着兼容字段：`ultraFreeSecPerDay: 315360000`（=10 年），旁边一条 `_freemium说明` 说"screen-server 现在不看它"（`product.config.json:77-80`）。
- 结论：**"免费"是一个写死在代码里的常量，不是一个可切换的策略**。想恢复收费要改代码 + 重启，而不是改配置。

### 3.5 许可链的脆弱点（已发生过 5 类不一致）

两套实现（PS / Node）必须给出同一个结论，历史上每一处不一致都变成了 bug 单：`H3-b`（机器码未知时跳过比对）、`H3-c`（`\n` 拼接歧义）、`H3-d`（trim / 全空格 / 时区三项不对称）、`M2`（字段类型）、`L2`（非法日期被 isNaN 放过）。证据：`screen-server.mjs:5886-5914`、`:5927-5936`、`:5947-5967` 每段注释都标了审查编号；`docs\独立审查包-第二轮\05-修复清单.md:195-294` 是逐条验收记录。

---

## ④ 发布体系

### 4.1 双轨：一个字段决定给谁用

| 项 | selfuse | release | 证据 |
|---|---|---|---|
| 源码 | `app\` 原样 | `app\` → `.release\app` + 三段 scrub | `build.ps1:55-73` |
| profile | `selfuse` | `release`（`mark-release.ps1` 改这一处） | `mark-release.ps1:25-41` |
| 实验接口 `/exp/*` | 按开关 | 一律 404 | `docs\双轨-自用版与发布版.md:20-33` |
| `security.unlockOnWake` | 默认 true | 强制 false | `mark-release.ps1:43-51` |
| `screen.h264.experiment` | 可开 | 强制 false | `mark-release.ps1:53-60` |
| 画质上限 | 与自用同（≤240fps / ≤100Mbps） | 同，靠设备审查兜底 | `mark-release.ps1:62-88` |
| 产物名 | `dist\LightScreen-Setup-v<ver>-selfuse.exe` | `...-release.exe` | `build.ps1:45` |

设计原则一句话：**功能转正就从 `experiments` 挪到 `features`，没转正只许留在 `experiments`**（`docs\双轨-自用版与发布版.md:32-33`）。

### 4.2 去标识化（scrub 三段 + 断言）

- `scrub.ps1`：复制到 staging（**绝不动 `app\`**）、按"长 token 优先"的顺序做 ordinal 替换、还带文件改名 `dsh-port.ps1 → web-port.ps1`（`scrub.ps1:21-31`、`:33-40`）。
- `scrub2.ps1`：逐条精确字面量，覆盖 `product.config.json`、`product-config.ps1`、`start-phone-access.ps1` 里的 DSH/DeepSeek 字样（`scrub2.ps1:14-40`）。
- `scrub3.ps1`：注释、计划任务名、客户可见文案的最后一遍；`$shipped` 白名单逐个扫（`scrub3.ps1:9-19`、`:22-30`）。
- 断言：出包前用正则 `(?i)dsh|deepseek|ccj|D:\download|laptop-0fimmv7j|100.108.92|43ed48b4` 全文扫 `.ps1/.cmd/.mjs/.json/.md/.vbs/.txt/.cjs`，命中就 `throw`（`build-release.ps1:97-115`）。
- 编码约束也进断言：`.ps1` 必须 UTF-8 BOM，`.mjs/.json` 不能带 BOM（`pack.ps1:306-333`、`build-release.ps1:47-61` 还会补 BOM + 语法解析全部 `.ps1`）。

### 4.3 SFX：单文件安装包怎么拼

`[Sfx.exe][zip 数据][magic(16) + zipOffset(8) + zipLength(8)]`（`sfx/build-sfx.ps1:5-12`），magic 是 `PAZIPPAYLOAD0001`（`sfx/Sfx.cs:32-34`）。出包后自动 `--extract-only` 解回来比对文件数与总字节（`build-sfx.ps1:12`）。

为什么不用 IExpress：它会把文件拍平，而产品有 `node_modules\runtime\bin` 多层目录（`build-sfx.ps1:9-10`）。`Sfx.cs` 自己声明 `requireAdministrator`，所以 `install.ps1` 进来就是管理员、不再弹第二次 UAC（`Sfx.cs:63`、`:210-226`）；源码改了会按时间戳自动 `csc` 重编，找不到编译器就退回现成 exe（`build-sfx.ps1:47-55`）。

### 4.4 版本号流

- 桌面版**单点**：只改 `app\product.config.json` 的 `version`；`build.ps1` 读它，传 `-Version` 且不一致直接报错（`build.ps1:36-42`）。当前 `1.0.27`（`product.config.json:150`）。
- 发布纪律：**只出包不发布**，不改版本号以外的东西、不传 Gitee/GitHub、不打 tag（`build.ps1:13`、`docs\发布与更新.md:7-12`）。
- 出包后回读验收：包里 `profile` / `version` / `features.realCursor` 三项必须对（`build.ps1:75-84`）。
- 安卓版**不是单点**（见 ⑥ F2）。
- 版本节奏：24 次 bump（1.0.4→1.0.27）挤在 18 天里；1.0.19 甚至**发了三次**（`b91fd525` 首发 → `3b616b49` 替换 → `7f2e5039` 再次替换）。

### 4.5 官网与更新检查

- 站点用临时 worktree 发 gh-pages，只覆盖站点文件、刻意保留分支上的 `videos/`（几十 MB）；远端名自动在 `pub`/`origin` 里挑（`site\deploy-ghpages.ps1:9-10`、`:22-23`、`:33-55`）。
- 桌面更新源：国内 Gitee 优先、GitHub 备选，`mirror/mirrorPage/mirrorPageNote` 老字段兼容，`timeoutMs 8000`（`product.config.json:151-166`）；只有用户主动点"检查更新"才联网（同文件 `:151` 末句）。
- 安卓更新源：静态 `site\android\version.json`（`MainActivity.java:831`）。
- 站点改版靠一次性脚本：`release-tools\update-site-1.0.25.mjs` 把四处页面 + `android/version.json` 一起改，每处替换都断言"找得到"，找不到直接退出（`:1-14`）。这套做法本身说明：**站点版本号没有单一数据源**。

### 4.6 发布审查

`docs\打包记录-1.0.27.md:35-52` 是一份可复现清单：`audit.cjs` 27 项、必需文件 14 项、禁用文件 0、`profile/version` 断言、画质天花板、文本禁用串 209 文件 0 命中、二进制强特征 27 个 0 命中、`page.mjs PAGE_VER=2026-11-16.41`、设备审查三要素、`strong-scan.cjs` 335 文件 0 命中、`binleak.cjs` 二进制路径泄漏全 clean。**但 `.audit\` 目录在仓库里不存在**（实测 `Test-Path .audit` = False），这些证据今天无法重跑 —— 见 ⑥ F10。

### 4.7 两条"检索负结果"（避免后来者重复找）

- `trimpath` / `hdiutil`：全仓库 `release-tools` / `sfx` / `site` / `app` 无命中 —— **本产品只有 Windows 一条发布链，没有 macOS/dmg 打包脚本**。
- `createHash`：只有两处，`app\screen-server.mjs:33`（import 哈希/HMAC 用）与 `app\tunnel-proxy.mjs:21`（隧道校验），都**与打包产物的完整性计算无关**；产物哈希一律用 PowerShell `Get-FileHash`（`build.ps1:88`、`build-release.ps1:155`）。

---

## ⑤ bug 谱系

### 5.1 补丁脚本化石清单（43 个，全部已提交进 git）

> 阅读方式：这些脚本是"临时手术刀"，每个都对应一次真机/实测问题。`目标` 指它改哪个文件；`为什么` 来自脚本内注释与相邻 commit。

| # | 脚本 | 目标 | 它改了什么 | 为什么需要它 |
|---|---|---|---|---|
| 1 | `fix-audit-cleanup.cjs` | page+server | 输入 WS 重连定时器纳入管理；删重复 `PA_RAW_STATS/paRawStatsTick`；删死代码 | 快速断连叠加多个 socket（真泄漏）；搬代码时留了重复定义 |
| 2 | `fix-audit-cleanup2.cjs` | page | 删 `restartRtc` 里第 2 份 `paRawStatsTick` | 第 1 版没清干净 |
| 3 | `fix-audit-cleanup3.cjs` | page+server | `h264ResetCounters` 补双路计数；删一次性标记 | 双路计数漏复位 |
| 4 | `fix-config-native-default.cjs` | product.config.json | 显式写入 `nativeEncoder: true` | 仓库配置从没有这个键，打出来的包客户机全退回 ffmpeg（CPU 5.96 核） |
| 5 | `fix-cs-warnings.cjs` | nvenc-dual.cs | 删 `lastTick/tickCount`、静态 `venum` | 编译器警告 = 死代码 |
| 6 | `fix-dual-pause-race.cjs` | nvenc-dual.cs | 暂停条件改成 `e.paused && e.frames > 0` | 第二路一开场就被暂停 → 拿不到 VPS/SPS/PPS → 合并 init 发不出去 → 所有流没画面 |
| 7 | `fix-hud-all-modes.cjs` | page | 手机端 HUD 允许两行、每模式带"模式+编码"前缀、空字段不显示 | 窄屏 `#hud` nowrap+ellipsis 把数值截成"…" |
| 8 | `fix-hud-phone-visible.cjs` | page | 手机端 `#hud{display:none!important}` 改为显示并可换行 | `#stat` 只有模式名，`#hud` 被隐藏 → 手机上一个数字都没有 |
| 9 | `fix-native-retry.cjs` | server | 原生退出分主动/故障；故障有限重试，连败 2 分钟回退 ffmpeg | 实测偶发 `MapInputResource rc=8` 直接没画面 |
| 10 | `fix-pcm-playback.cjs` | page+server | 播放块 2048→1024 帧、目标 110ms、每块 ±1 帧慢调、超硬上限按帧对齐丢 | 一次欠载整块静音 43ms（咔哒/电声）+ 环缓涨到 400ms 一次性丢（音画永久错开） |
| 11 | `fix-pcm-playback2.cjs` | page | `AudioContext` 非 running 时不写环缓；超 100ms 用快速回收 | 未获得手势时缓冲照样涨，恢复后永久晚 400ms |
| 12 | `fix-s2-native-conflict.cjs` | server | 原生编码器在跑时禁止 S2 的独立第二路 ffmpeg 再抓桌面 | DXGI 桌面复制是单消费者，两边都掉（E_ACCESSDENIED） |
| 13 | `patch-clickdedup.cjs` | page+server | 单击去重 + down/up/去重计数随 WS 诊断上报 | 平板 WebView 对**一次**触摸派发两套 pointer 事件 → 电脑上双击 |
| 14 | `patch-clickdedup2.cjs` | page | CRLF 感知版：`queue()` 与 pointerdown/up 去重 | 第 1 版锚点没匹配上 |
| 15 | `patch-fallback-heal.cjs` | page | 兜底模式自愈回高清；服务端不可达不计高清重试次数 | 重启/网络恢复后卡在兜底通道 |
| 16 | `patch-fpscap-hint.cjs` | server | 像素率上限压 fps 时记"请求值→实际值" | 下拉框自己跳回去，用户不知道为什么 |
| 17 | `patch-fpscap-hint2.cjs` | server+page | 每次画质请求前清 `H264_FPS_CLAMP`；页面显示提示 | 上一次的提示串到这次 |
| 18 | `patch-hud2.cjs` | page | 按行号/内容定位修 `hevcCapReady`/`__hevcState`/`__paHevcRetry`/HUD 闪烁 | 兼容 CRLF 的第 2 版 |
| 19 | `patch-hud-and-hevcbtn.cjs` | page | 统一各通道 HUD；"重连 HEVC"不再要求 rtp；消除两处 HUD 互相覆盖 | WS 通道不需要 RTP 的 H.265 能力 |
| 20 | `patch-input-trace.cjs` | server | 最近 24 条输入事件留痕（类型/来源/批次） | 排查"单击被当成双击" |
| 21 | `patch-input-ws.cjs` | server+page | 常驻 `/ws-input`，兜底模式也走 WS，不再每批一次 HTTP POST | WebRTC264 / 低频模式"很不跟手" |
| 22 | `patch-lowbw-dynamic.cjs` | page | 有操作提速 12fps、静止 2s 回落 5fps | 2fps 省流量但点不准 |
| 23 | `patch-mf-hw.cjs` | server | 探测 h264_mf 是否走 Media Foundation 硬件（VCN/QuickSync）；可用则上限 1600@30/12M → 1920@60/20M 并加 `-hw_encoding 1` | AMD/Intel 没有 NVENC，不主动要硬件就落到软件 MFT |
| 24 | `patch-nativeboot.cjs` | page | 启动阶段先置 `__paNativeEncoder` 标志 | 首次启动判 `rtc264Wanted` 时标志还没读出来 → 先走 RTC |
| 25 | `patch-native-dual-page.cjs` | page | 启动问 `/h264-stream-pick` 分路，WS 带 `stream`，HUD 标流号 | 一进程两路（主路 + 更轻的第二路） |
| 26 | `patch-native-dual-server.cjs` | server | 双路 profile / spawn 参数 / stdout 解析 / 10 字节帧头 / 按流 init / `?stream=N` / stream-pick | 同上，服务端主体 |
| 27 | `patch-native-dual-server2.cjs` | server | 修缩进锚点的剩余 4 处 | 第 1 版锚点不匹配 |
| 28 | `patch-native-dual-server3.cjs` | server | `/h264-stream-pick` 按设备能力分路（不走 RTC 侧车那套） | 复用旧分流会误判 |
| 29 | `patch-native-dual-server4.cjs` | server | 更精确锚点版（用唯一注释定位） | 第 3 版仍未全中 |
| 30 | `patch-pack-nvenc.cjs` | pack.ps1 | 把 `nvenc.exe` + 4 个 SharpDX DLL 打进包；用 node 处理 UTF-8/BOM | PowerShell 传中文锚点会被编码搞坏；**原生编码器此前根本没进包** |
| 31 | `patch-pcenc-explain.cjs` | server+page | 透出 `hevcAvail/encKind/mfHw`，页面解释"为什么是 H.264" | AMD/Intel 机器上"本机支持 HEVC"是误导 |
| 32 | `patch-pcm-worklet.cjs` | server+page | 服务端挂 `/pcm-worklet.js`，页面优先 AudioWorklet、拿不到回退 ScriptProcessor | 页面解 120fps 时主线程欠载 |
| 33 | `patch-pv.cjs` | server | `/health` 末尾带 `pv=PAGE_VER` | 页面据此自动更新（配合壳层 45s 轮询） |
| 34 | `patch-rawhud.cjs` | page | 流畅模式 HUD 补分辨率/码率（`inbound-rtp` 采样） | 原来只有 fps/连接数/延迟，看不出画质 |
| 35 | `patch-rawhud-fix.cjs` | page | 把插进 `restartRtc` 函数体里的块搬到模块作用域 | 上一版插入位置错 → ReferenceError → HUD 变空 |
| 36 | `patch-rawhud-fix2.cjs` | page | 直接在模块作用域补一份 | 上一版没搬成功 |
| 37 | `patch-wscap.cjs` | page | HEVC 解码宽度记忆（失败降一档，`localStorage.paWsCapW`） | 平板自报 2560 能解，真机 2560 持续 `Decoding error`，一路重试掉到 MJPEG |
| 38 | `patch-wscap2.cjs` | page | 失败后立刻按新上限重新申请画质 | 否则仍按旧宽度重启 |
| 39 | `patch-wsconn-all.cjs` | server | 其余三个 WS 通道（RTC-h264 / `/ws-exp` / 音频）加 connection 幂等守卫 | `wireServer()` 被调用 3 次（主监听 + 局域网 http + https），单例 WSS 的 connection 处理器挂 3 遍 |
| 40 | `patch-wsconn-once.cjs` | server | `/ws-h264` 的 connection 只绑一次 | 输入事件被处理两遍 → 单击变双击 |
| 41 | `patch-wsdiag.cjs` | server | 打印 `listenerCount('message'/'connection'/'upgrade')` | 判断"是不是挂了两个处理器" |
| 42 | `patch-wsinput-whitelist.cjs` | server | 把 `/ws-input` 加进最后那个 upgrade 处理器的白名单 | 否则一连就被当未知路径 `socket.destroy()` |
| 43 | `remove-wt-dead.cjs` | page+server | 删 WebTransport 老路（`startWtTransport`、`/wt-video`、`/wt-test`、`wt` 字段） | 产品从来没有 WT 服务端（Node 没内置），那两个端点是早期实验留下的自包含测试页 |

**从化石读出的五条主线**：

1. **"单例 WSS × 多次 wireServer"是最大的重复执行源**（#13/#39/#40/#41 四支脚本围着一个根因），典型症状是输入被处理两遍 → 单击变双击。这条在根上修掉后，后面仍有 2 个诊断脚本存活（`patch-wsdiag.cjs`）。
2. **"改大单文件靠 indexOf 锚点"本身在制造 bug**：#2、#14、#18、#27、#29、#35、#36 七支脚本是"上一版没打上/打错位置"的二次三次补丁，占 43 支的 16%。
3. **音频/缓冲类问题全部是"码率与时钟"问题**：#10/#11/#32 三支脚本对应"电声 + 音画不同步"，根因分别是块太大、没有漂移控制、主线程欠载。
4. **原生编码/解码这条线的化石最密**：#4、#5、#6、#9、#23、#24~#29、#30、#31 共 14 支，占 33% —— 与 11-17/18 两天 117 条提交对应。
5. **"配置没进仓库"是一类系统性事故**：`nativeEncoder` 从没写进 `product.config.json`（#4 的注释原话），导致生产机手工改的配置与打包产物分离。

### 5.2 git 统计分类

**按提交前缀（702 条，口径 = 标题首词）**

| 前缀 | 条数 | 占比 |
|---|---|---|
| fix | 201 | 28.6% |
| feat | 186 | 26.5% |
| docs | 121 | 17.2% |
| 其余（chore 35 / perf 20 / release 13 / site 12 / test 11 / refactor·build 4·4 / security·revert 3·3 / 零散前缀与无前缀） | 194 | 27.6% |

> 口径说明：按"冒号前的规范前缀"严判时会得到 fix 198 / feat 181（另有无冒号的 `fix ...`、`feat ...` 各几条被算进"无前缀"）。本节的**模块分类跑在 201 条 fix 上**，与上表口径一致。

**fix 的模块分布（201 条 fix）**

| 模块 | 条数 | 占 fix |
|---|---|---|
| 画面 / 编码 / 码率 / 帧率 | 95 | 47.3% |
| 其它（见下方拆分） | 30 | 14.9% |
| 传输 / 网络（WS/RTC/重连/带宽） | 19 | 9.5% |
| UI / 文案 / HUD | 17 | 8.5% |
| 输入 / 交互（触屏/键盘/光标） | 16 | 8.0% |
| 部署 / 发布 / 安装 | 9 | 4.5% |
| 权限 / 系统（UAC/锁屏/计划任务/服务） | 8 | 4.0% |
| 音频 | 4 | 2.0% |
| 安卓壳 / APK | 2 | 1.0% |
| 文档 / 清理 | 1 | 0.5% |

"其它 30"的拆分：定时开关机/电源 6、实验层 OCR/光标 8、触屏细节 2、web 页面 3、安装/串流 4、配置 2、杂项 5。

**全量 702 条的模块分布（含 feat/docs，看"注意力花在哪"）**

| 模块 | 条数 | 占比 |
|---|---|---|
| 画面 / 编码 | 279 | 39.7% |
| 部署 / 发布 | 85 | 12.1% |
| 传输 / 网络 | 67 | 9.5% |
| 其它 | 67 | 9.5% |
| 文档 / 清理 | 47 | 6.7% |
| UI / 文案 | 46 | 6.6% |
| 输入 / 交互 | 44 | 6.3% |
| 权限 / 系统 | 29 | 4.1% |
| 音频 | 19 | 2.7% |
| 安卓壳 / APK | 13 | 1.9% |
| 许可 / 商业 | 6 | 0.9% |

**时间维度**

| 月份 | 全部 | fix | fix 率 |
|---|---|---|---|
| 2026-10（10-29 起 3 天） | 62 | 10 | 16.1% |
| 2026-11（1~18 日） | 640 | 191 | 29.8% |

单日峰值：11-07（98 条）、11-17（91 条）、11-10（49）、11-12（46）、11-08/11-16（各 36）。

**目录维度**

| 目录 | 提交数 | 说明 |
|---|---|---|
| `app\` | 520 | 产品主体（页面 + 服务端 + 脚本全挤在这） |
| `docs\` | 285 | 文档与审查材料，占 40.6% —— 文档密度罕见地高 |
| `site\` | 47 | 官网 |
| `release-tools\` | 43 | 其中 43 个文件是一次性脚本（统计口径不同：目录提交数也是 43） |
| `android\` | 17 | 只占 2.4%，两波（11-14 壳层、11-17/18 原生） |
| `sfx\` | 7 | 自解压安装器 |

**fix 的 scope Top（括号里的模块名）**：`web` 28、`exp` 11、`page` 8、`h264` 6、`ui` 6、`pacer` 5、`rtc` 5、`audio` 5、`HUD` 4、`power` 4、`server` 4、`input` 4、`installer` 4、`offline` 4。

> 结论：**修 bug 的注意力有 47% 押在画面链路上**，而"实际被用户看见的问题"（UI/文案 8.5%、输入 8.0%）加起来只有画面的一半 —— 说明这个产品的主要成本在"把画面做对"，不在"把界面做好"。

---

## ⑥ 脆弱点

### F1 · 安卓源码有两份，打包读的是仓库外那份（最高风险）
`build-apk.ps1:44-48` 把 `$Proj` 固定成 `D:\android-toolchain\lightscreen-app`、`$Src = $Proj\app\src\main`；仓库里 `android\lightscreen-app\src\main\...` 只是镜像。本次实测两份 `MainActivity.java`（99,919 B）与 `NativePlayerActivity.java`（55,314 B）**哈希一致**，但脚本从不校验。只要一次"在仓库改、忘了同步"，编出来的就是旧代码，而且没有任何断言会失败。
反面证据：`android\native-spike\README.md:56-58` 今天仍写着"仓库里的 MainActivity 只有 457 字节，真正的主 Activity 在工具链目录"——而 git 历史显示仓库这份从 2026-11-14（`38bb1581`）起就已经是完整主 Activity（当时已逾 1,300 行），到 11-18 长到 1871 行。

### F2 · 安卓版本号四个来源，且已经互相不一致
`build-apk.ps1:29-30` 默认 `200 / 2.0`；`MainActivity.java:65` `APP_VER="v2.2 · 11-14"`；`:830` `APP_CODE=210`；`site\android\version.json:2` `versionCode=219`。
后果推演（**未真机验证**）：装 v2.2（code=210）的设备读 `version.json` 得到 219 > 210 → 提示"有新版本"，但 `url` 指向 Gitee 上同名的 v2.2 包 → 用户可能陷入"更新完还是同版本"的循环。
另一个硬证据：`dist\android\` 里 `v2.2.1 … v2.2.8` **8 个文件全是 50,130 B**，与 `v2.2.apk` 完全同尺寸 —— 版本号与二进制内容已脱钩，从文件名无法判断内容。

### F3 · 官网自己版本混排 + 一个错文件名的下载链
`site\index.html:36` 写 `轻屏 v1.0.26`，同文件 `:195` 列表里仍是 `v1.0.25`。产品页 `site\light-screen\index.html`：`:37 / :53 / :232 / :263 / :268-270` 是 v1.0.26，但 `:308 / :314 / :346`（页脚）仍是 `v1.0.25`；`:242` 的 GitHub 下载链接是 `releases/download/v1.0.26/PhoneAccess-Setup-v1.0.25-release.exe` —— **tag 是 1.0.26、文件名是 1.0.25**，说明改站点时只替换了一半；`:263` 的 GitHub 发布页链接也还停在 `v1.0.25`（Gitee 那边已是 v1.0.26）。站点还在 1.0.26，而仓库 `version` 已经是 1.0.27（`product.config.json:150`）。站点唯一的数据源是"一次性脚本手工改字面量"（`release-tools\update-site-1.0.25.mjs:1-14`），没有单一版本源。

### F4 · 许可的两套实现必须逐字节一致
PS 侧 `licence.ps1:139-154` 与 Node 侧 `screen-server.mjs:5869-5873` 生成同一个规范串，任何一侧改格式都会让所有已签发许可证失效，而且**只在客户机上才暴露**。历史清单：M2 / H3-b / H3-c / H3-d / L2 五次不一致（`screen-server.mjs:5886-5967` 每段注释）。这不是"以后再修"的问题，是"每次改进必然复发"的结构问题。

### F5 · 配额引擎"熄火但挂着档"
`effectiveUsable` 写死 true（`licence-state.ps1:74-75`、`screen-server.mjs:5846-5848`），但 1 秒计时器、`ultra-usage.json` 落盘、`ultraStatus()` 全在跑（`screen-server.mjs:6037-6066`），页面 `const licensed = true`（`page.mjs:9301`、`:9433`）。三个后果：① 想恢复收费要改代码；② 读代码的人会被这堆活代码误导；③ `ultra-usage.json` 还在被写历史数据。

### F6 · 配置语义靠注释维持
`product.config.json:77-80` 一边写着"完全免费、ultraFreeSecPerDay 只是兼容字段"，一边把值设成 `315360000`（10 年）。任何"看配置说话"的人（包括未来的我）都会得到相反结论。同类问题：`FREE_MAX_VIEWERS` 只剩定义与回包字段，**没有任何闸门调用**（`screen-server.mjs:6013`、`:6066`）。

### F7 · 补丁脚本改大单文件：静默降级 + 无回归
43 个脚本里 26 个动 `page.mjs`、23 个动 `screen-server.mjs`（两个文件合计 22,000+ 行，也是全仓库被改最多的两个文件：345 次 / 248 次）。脚本的失败处理是"打印未命中/多处匹配（跳过）然后继续"（如 `patch-clickdedup.cjs:7-12`），**退出码仍是 0**。至少 7 支脚本是上一版没打上的二次补丁（见 5.1 主线 2），说明"静默跳过"真实发生过。这些脚本没有对应的自动回归测试目录，只有 `release-tools\test-*.cjs` 若干临时测试。

### F8 · 双轨漂移靠注释维护
`mark-release.ps1` 的强制项（profile / unlockOnWake / experiment / 画质天花板 / 设备审查三要素）是一条条断言堆出来的，注释里还留着"2026-11-10 政策变更：不再重置帧率"这种历史决策（`mark-release.ps1:62-66`）。更直接的化石：`scrub3.ps1:13` 的 `$shipped` 列表里仍有 `trial.ps1`，而该文件已于 2026-11-08 删除（`licence-state.ps1:40`）。

### F9 · 发布断言依赖二进制能力，缺组件只告警不阻断
`build-release.ps1:127-137` 要求包内 ffmpeg 必须带 `h264_nvenc + hevc_nvenc + ddagrab`、侧车必须存在，否则出不了包；但 `pack.ps1:551-570` 对 `bin\nvenc.exe` + SharpDX DLL 缺失**只打警告**（服务端会自动回退 ffmpeg）。结果是"能出包"和"功能完整"不是同一件事 —— 而这正是 1.0.26 及以前"原生编码器根本没进包"的事故形态（`docs\打包记录-1.0.27.md:16-31`）。

### F10 · 验收证据不可复现
`docs\打包记录-1.0.27.md:35-52` 引用 `.audit\audit.cjs`（27 项）、`strong-scan.cjs`、`binleak.cjs`，但仓库里**没有 `.audit\` 目录**（实测）。今天要复现"209 个文件 0 命中"这条结论，只能重写工具。

### F11 · "两套入口 + 两套坐标系"是持续 bug 源
原生播放器只管视频/输入/音频，画质仍在页面侧（它只 `GET /h264-quality` 读 `maxCapture`，`NativePlayerActivity.java:264-297`）；输入坐标系有"采集分辨率 vs 流分辨率"两套（`:88-92`、`:554-567`），2026-11-18 才因 0.75 倍偏移被修（commit `4bc87fdb`）。只要页面与原生各自维护一份坐标换算，这类 bug 会再来。

### F12 · 保活用两个相反语义互相兜底
`START_STICKY`（`KeepAliveService.java:45`）与 `stopWithTask="true"` + `onTaskRemoved → stopSelf()`（`AndroidManifest.xml:65-69`、`KeepAliveService.java:63-68`）是相反的意图，靠"清单开关 + 回调"配对实现"划掉即退出"。注释记着实测后果：强杀 App 后服务端仍收到一次完整重连、侧车 rtp 涨到 123 万（`KeepAliveService.java:54-61`、`AndroidManifest.xml:61-64`）。

### F13 · 三处 TLS 策略不同口径
WebView 只对私网放宽自签（`MainActivity.java:924-938`）；原生读 `/h264-quality` 时对私网 `wss` 放宽一次（`NativePlayerActivity.java:274-284`）；但原生 WS 通道是**严格**主机名校验（`:806-816`）。同一台设备、同一主机，可能出现"页面能连、原生通道握手失败"的组合。

---

## ⑦ 未确认疑点

| # | 疑点 | 现状证据 | 怎么确认 |
|---|---|---|---|
| U1 | 1.0.27 是否已发布？站点仍宣称 1.0.26 | `product.config.json:150`=1.0.27；`site\index.html:36`=1.0.26；`docs\打包记录-1.0.27.md:1` 明写"只出包，未发布" | 问 owner；查 Gitee/GitHub releases |
| U2 | `versionCode=219` 与 APK 内实际 code（`APP_CODE=210`）不一致会造成什么 | `site\android\version.json:2`、`MainActivity.java:830` | 真机装 v2.2 后点"检查更新"，看是否提示升级且装回同版本 |
| U3 | `site\android\version.json` 的 `sha256`（`DDBC988D…`）是否等于实际下载到的 APK | `site\android\version.json:5`；`release-tools\update-site-1.0.25.mjs:8` 是同值 | 下载后本地 `Get-FileHash` 比对（只读环境未做） |
| U4 | `dist\android` 里 8 个 50,130 B 的 v2.2.x 是否内容完全相同 | 文件尺寸全等 | 逐个算 SHA256；若相同则"版本号没进包" |
| U5 | 43 支补丁脚本里哪些"未命中"是真漏改过 | 只有 #2/#14/#18/#27/#29/#35/#36 明确是二次补丁 | 对 `page.mjs`/`screen-server.mjs` 做语义 diff，或看当时的 commit 是否紧跟脚本 |
| U6 | `.audit\` 三件工具是否在别处（私有盘/未提交分支） | 仓库无此目录 | 问 owner 是否要纳回仓库 |
| U7 | `screen-server.mjs` 里并发上限是否真的只剩"定义+回包" | grep `FREE_MAX_VIEWERS` 仅 6013/6066 两处 | 读 `/stream`、`/rtc` 的准入路径确认无 gates |
| U8 | `docs\独立审查包\src\licence.ps1`（8,648 B）与现行 `app\licence.ps1`（13,162 B）已不同代，外审结论是否仍适用 | 文件尺寸与内容均不同 | 逐段 diff，标注哪些审查项已被后续改动覆盖 |
| U9 | `native-spike\README.md:56-58` 关于"仓库 MainActivity 只有 457 字节"的说法从何而来 | 与该文件实际历史（11-14 起即逾 1,300 行，今天 1871 行）矛盾 | 可能是把 `app\src\main\java\...` 的旧壳与仓库目录搞混；建议直接修文档 |
| U10 | 原生播放器灰度如何"关掉" | `NativePlayerActivity` 是 `exported=false` + 只有 `lightscreen://native` 一个入口（`AndroidManifest.xml:54-59`、`MainActivity.java:946-948`） | 页面按钮 `#paNativeBtn` 默认 `display:none`（`page.mjs:10825`），但"隐藏"不等于"服务端可关"——没有配置开关 |

---

## 附：本轮的阅读路径（便于复核）

> 行数口径：一律按 LF 分割（`read` 工具口径）。各 `文件:行号` 引用均为 `read` 工具下可复现的内容行号；个别文件末尾的空尾行会让"总行数"比"最后一条内容行"多 1。

1. 结构：`android\` 24 个文件 → `release-tools\` 85 个文件 → `sfx\` 4 个 → `site\` 27 个 → `app\` 许可/配置。
2. 关键文件全文：`AndroidManifest.xml`(71)、`KeepAliveService.java`(109)、`build-apk.ps1`(191)、`licence-state.ps1`(108)、`build.ps1`(91)、`mark-release.ps1`(98)、`build-release.ps1`(156)、`site\android\version.json`(8)、`site\deploy-ghpages.ps1`(85)、`docs\打包记录-1.0.27.md`(90)。
3. 大文件按模式定位：`MainActivity.java`(1871)、`NativePlayerActivity.java`(1218)、`page.mjs`(12,070)、`screen-server.mjs`(10,434)、`licence.ps1`(299)。
4. 统计：`git log` 前缀/模块/月份/scope/目录 + 43 支脚本逐个头注释与目标文件映射（脚本头上的注释就是它的"事故说明书"）。
