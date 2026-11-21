# 轻屏（LightScreen）· Agent 开工必读 —— **本文是动这个项目前第一份要读的文件**

> **最后校验：2026-11-21**（方法：`node release-tools\check-agents.mjs`；本次新增 混合显卡后端分流（nvenc --probe → mf）/ 跨适配器共享纹理不可行的实测结论 / 音频"变怪"根因更正 / 3 条坑 + 2 个探针台架）
> **下次必查**：§2 里任何参数被改 / 发版前 / 距上次校验 >14 天或 >50 commit。
> 校验红了 = 本文与代码已经不一致，**先更新文档再继续干活**。

## 开工三步（不许跳）

1. **读本文**（你已经在这里）—— 尤其 §1 已定决策、§2 已验证极限、§10 已过时规则。
2. **跑基线**：`node release-tools\smoke.mjs` —— 拿一个"现在是什么状态"的数字基线。
3. **只改一处** → 再跑一次 `smoke.mjs` 对比 → 真机验。**改完不验证 = 没改完。**

> 本文存在的唯一目的：**让正确性不依赖"我记不记得"**。
> 本文没写的结论 = 未验证 = 先查代码或问用户，**不要猜**。
> 改本文的门槛见 §11（**不满足四条门槛就不许写进来**）。

---

## 0. 三条铁律

1. **动代码前**：读完本文 → 跑 `smoke.mjs` 拿基线 → **只改一处** → 再跑 `smoke.mjs` 对比 → 真机验。
2. **任何"发布"必须先得到用户明确同意**。发布的定义：改 `product.config.json` 的 `version`、打包、上传 Releases、打 tag、改站点。
3. **不许只凭"我记得"下结论**。本文没写的事实，去读代码或问用户，不要猜。
4. **改"本文第 2 节记录过的参数"之前，必须先回答三个问题**（不回答就是不许改）：
   - 现有值是多少？为什么是这个值？（第 2 节有实测数据）
   - 你想改成多少？**有没有实测数据**证明新值更好？
   - **只是"理论上更优" → 不许改。**

> 第 4 条是因为 2026-11-18 的真实事故：`GOP_SEC` 2s→8s 只是"理论上省带宽"（省 3%），
> 结果同时打崩"最小化流畅"和"花屏恢复速度"两个已验证的体验 —— 改的人没查这个参数已经被试错过。

---

## 1. 已定产品决策（不要再提，用户已拍板）

| 决策 | 说明 |
|---|---|
| **不搞局域网直连默认化** | Tailscale 是为安全，默认关是用户定的。功能**是内置的**：设置→「离线/局域网」面板一键开（`screen.lan=true` + `lan-firewall.ps1 -Action on`）。`/lan-check` 会告诉用户缺哪一步。**不要建议改成默认开。** |
| 默认帧率**跟随屏幕** | 这台平板 90Hz → 默认 90fps，不锁死 120。手动选 120 仍然生效。 |
| 不做 macOS / 手机被控端 | 只做 Windows 被控端。 |
| 不做自有传输协议 | 先用 WebRTC datachannel 过渡，不与 UU 拼自研 UDP。 |
| 端口 / 离线模式 / 发布形态 | 属于产品决策，改前先问。 |
| **设备必须多样、机制必须人性化**（2026-11-18 用户强调） | 产品面向**多种用户和多种设备**（不同 SoC / 分辨率 / 解码能力 / 网络）。所以：<br>· 分辨率/档位要**多样**（1280/1440/1600/1920/2048/2304/2368…都要能选），不许写死几个；<br>· 自适应要能**自己收敛**到这台设备的最优点，不许靠人工调参；<br>· 任何"默认值 / 档位 / 阈值"的决策，都要先问一句：**换一台设备会怎样？**<br>· **禁止"只针对某一台设备"的优化**（那是把包容性做没了）。 |
| **网页控制台 = 自用专属，绝不进发布版**（2026-11-20 用户定） | 原话："这个 dsh 不能影响到远程控制，并且这个不能出现在发布版中，以后我们可能会专门做 agent 这种远控。"<br>①**开关**：`enableWebConsole`（旧名 `enableDsh`）只许自用机开；发布版配置必须 `false` 且 `runtime.webConsolePath` 为空（`build-release.ps1` 已有构建期断言，触发即 throw）。<br>②**隔离红线**：控制台出任何问题**都不许牵连画面服务** —— 守护只允许"异步"拉起控制台（fire-and-forget），绝不能同步等待（`start-phone-access.ps1` 起不来会等 80 秒，同步会把守护卡住、这期间投屏挂了没人管）；也不许为它重启画面服务（实测：杀控制台后画面服务 PID 必须不变）。<br>③**更新不被挡**：DSH 更新期间守护必须停手（维护窗口）——安装器识别与更新包目录都改成**与品牌名无关**的判据（自动发现 `*updater` 目录 + `-win-x64$` 后缀），因为 scrub 会洗掉品牌名，写死品牌名的判据洗完成永远为假。<br>④**未来方向**：agent 类远控可能单独做产品线，届时另立，不要往轻屏里塞。
| **默认播放器 = 网页版**（2026-11-19 用户定） | 原话："我们现在的原生播放器还是差好多。现在默认还是网页版吧。得慢慢搞。"<br>所以：App 启动/回前台/重连**都走 WebView 网页版**；原生播放器（`NativePlayerActivity`）只作为**实验性可选项**，入口有两个：①页面设置里「原生播放器（实验）」按钮 ②App 菜单「播放器：网页版 → 试用原生」<br>**关键：不许自动把人拉回原生** —— `maybeResumeNative()` 受 `KEY_USE_NATIVE`（默认 false）门禁。<br>原生的问题清单继续按 §12.12 对照表逐条修，修到"明显不比网页版差"再谈默认切换。 |

---

## 2. 已验证的物理/工程极限（别再试，别再"发现"一次）

| 项 | 结论（实测） |
|---|---|
| **产品能力上限（不是某台设备的）** | **2560×1600 / 240fps / 100Mbps**（服务端 `caps` 就是这三个数：`fpsCap=240`、`kbpsCap=100000`、`maxWidth=CAPTURE_W`=2560）。<br>**2026-11-19 实测**：桌面 Chrome 走 WS+WebCodecs 真的吃下了 **2560×1600@88fps / 41.2Mbps**（页面 HUD 原话），服务端 `/h264-status` 同步显示 2560×1600@90，`provenW=2560`。 |
| **平板解码上限（这台设备，不是产品）** | **2368×1480@88 ✔**；~~2432×1520 ✘；2560×1600 ✘~~ → **2026-11-21 更新：实测 2432×1520@60 稳定（drops=0），用户截图里 2560×1600@90 也跑过，旧的"2432/2560 ✘"已过期**。现在**以设备记忆（`device-profiles.json`）为准**，别再拿这行当硬上限。<br>→ 这是**设备记忆**该收起的地方（`paWsCapW` / `device-profiles`），**不要**再写成全局常量（2026-11-19 已把 `PA_MAX_W` 2368→2560，见 §12.10）。 |
| **延迟** | 净 **28~39ms**（三段探针）。局域网直连 18.1ms **反而比** Tailscale 常热通道 13ms **慢**（主项是 Wi-Fi 射频唤醒）。**"TCP/UDP/Tailscale 是延迟主因"已被实测推翻**，不要再提"UDP 化追延迟" |
| **静止桌面 CPU** | `capture.exe` 0.01 核 + `screen-server` 0.03 核（原生编码器 + JPEG 需求分离后）→ **优于 UU 的 0.10 核**，不需要"大修"。<br>**2026-11-21 混合模式实测（mf 核显硬编后端）**：`mf-dual` **0.217 核** @1728×1080@90（2368×1480@90 为 0.34；NVENC 路径 0.02~0.06）。所以 `cpu-probe.cjs` **按后端分阈值**：nvnec 0.15 / mf 0.60 |
| **GOP_SEC 必须 = 2 秒** | IDR ≈350KB，最小化窗口不恶化。<br>**8 秒 → 最小化变慢 + 花屏恢复要等 8 秒（实测回归）**；<br>**0.5 秒 → IDR 1MB → 队头阻塞 + 巨帧整帧丢 → 花屏**（历史根因） |
| 关键帧以外的编码参数 | `intraRefreshMs=500`（ffmpeg 路径的渐进刷新）、`wsHighBytes=96KB`（发送队列上限，改大 = 陈旧帧堆积 = 手感迟到） |

---

## 3. 入口与画质（最容易搞错的一条）

- **手机必须用 HTTPS 入口**：`https://<机器名>.<tailnet>.ts.net/`（见安装目录 `screen-url.txt`）。
- **HTTP 入口**（`screen-url-ip.txt`）**没有 WebCodecs** —— WebCodecs 是安全上下文专属，HTTP 下 `window.VideoDecoder` 不存在 →
  只能走 `/frame.jpg` 轮询（顶栏显示「低频画面 5 帧/秒 · 1280 宽」）。
- `手机入口.html` / 二维码给的是 **HTTPS**，是对的。**别人说"画质差/只有 5fps"时，第一步先看地址是不是 http。**

---

## 4. 工具与环境陷阱（每条都踩过）

| 陷阱 | 正确做法 |
|---|---|
| PS 5.1 的 `Get-Content/Set-Content` 读写 UTF-8 源码 | 会乱码。用 read/edit/write 工具，或显式 `-Encoding UTF8` |
| `Get-Content` 统计行数 | **会吞行**（文件里有孤立 CR）。行号一律以 read 工具为准 |
| `.ps1` 编码 | 必须 **UTF-8 with BOM**；**不能有 JS 风格 `//` 注释**（PS 当命令执行，语法检查发现不了） |
| `.mjs` / `.json` | **必须无 BOM** |
| PowerShell 里 `curl -d '{...}'` / `node -e "..."` | 引号会被吃掉。用 `Invoke-RestMethod`，或把脚本写成 `.cjs` 文件再执行 |
| 编译原生编码器 | `powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\build-nvenc.ps1`（这台**没有 pwsh**） |
| 部署 `nvenc.exe` | **先杀进程再复制**，否则文件被占用（服务端 600ms 内会重拉，要紧凑重试） |
| node 运行时 | `%LOCALAPPDATA%\PhoneAccess\runtime\node.exe`（不在 PATH） |
| **page.mjs 的注释里也不能用反引号** | 它的内联 JS 全在 `String.raw` 模板里，**任何反引号都会截断模板** → 服务启动即崩（2026-11-18 实测：我在注释里写了 ` `provenW` ` 直接把生产搞挂）。改完必须跑 `check-page.mjs` 并**看完整输出**（别只 tail 最后一行） |
| **`Start-Process -PassThru` 不加 `-Wait`** | 拿到的 `.ExitCode` 是**空的**（`[int]` 会变 0 = **假成功**）。要退出码就用 `System.Diagnostics.Process`，或加 `-Wait`。2026-11-20 在 robocopy（复制失败会被当成功）和启动脚本两处踩到。

---

## 5. 改完必须验（否则不算改完）

```powershell
$node = "$env:LOCALAPPDATA\PhoneAccess\runtime\node.exe"
cd D:\download\办共\phone-access-product

# ① 一键体检（10 项，3 秒；2 项可选）
& $node release-tools\smoke.mjs

# ①b 改过编码参数时：加上 --gop 一起跑（11 项，17 秒）
#     它连 WS 数关键帧，最大间隔 >3.5s 就报红（= GOP 被改长了）
& $node release-tools\smoke.mjs --gop

# ①c 改过码率 / ABR / 自适应时：再加 --abr（12 项，约 90 秒）
#     它制造一次卡顿 → 验证"降下去能自己升回来"，并检查有没有**振荡**（升→卡→降→升）
#     注：如果别的设备正连着且网络差，ABR 会贴在底部爬不起来 —— 这时探针返回 SKIP 而不是 FAIL
& $node release-tools\smoke.mjs --gop --abr

# ①d 改过采集 / 编码 / 渲染逻辑时：加 --cpu（13 项，约 11 秒）
#     AGENTS §2 记录静止 0.04 核（优于 UU 0.10），但 2026-11 出过"静止 4.53 核"事故，必须有断言
& $node release-tools\smoke.mjs --gop --abr --cpu

# ①e 【推荐】改了 page.mjs / screen-server.mjs / *.ps1 后，用部署闸门（自动检查 + 拒绝坏文件 + 可选重启）
#     检查不过就**一个字节都不复制**，避免"手滑把坏文件推进生产"
& powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\deploy.ps1 app/page.mjs -Restart
& powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\deploy.ps1 app/screen-server.mjs -Restart
# ② 改了 page.mjs：**两个检查器都要跑**（各管一件事，别只跑一个）
& $node release-tools\check-page.mjs            # 模板完整性（反引号/`${}` 会截断整页）+ 整文件语法
& $node app/check-page-js.mjs app/page.mjs      # 内嵌 <script> 语法（外层 --check 看不到）

# ③ 只验 GOP（不想跑全套时）
& $node release-tools\check-gop.cjs 14           # exit 0 = 正常

# ④ 改过任何 .json（尤其 product.config.json）：必须解析验证！
& $node -e "require('./app/product.config.json')"   # 不报错才算没弄坏
```

> ④ 是 2026-11-18 踩出来的：我在配置的 `_说明` 里写了未转义的 **中文双引号**（`"GOP 已改成 0.5 秒"`），
> JSON 直接解析失败，而且**已经 commit 了**。JSON 字符串里只许用「」或 `\"`，改完必须解析一次。

---

## 6. 三个"固化"陷阱（改参数时最容易踩）

这三个机制都会**把临时状态变成永久状态**，是"修好了又复现"的主要来源：

| 机制 | 风险 | 现有防护（时间常数按代码，别混） |
|---|---|---|
| `product.config.json` 被服务端写回 | 临时降档 → 被固化成永久配置（重启也回不来） | 页面回放历史偏好时带 `persist:false`（`page.mjs:1616` / `screen-server.mjs:8463`） |
| `device-profiles.json` 每设备档位记忆 | 只向下修正，坏记忆会**永久压住**分辨率 | **服务端**：稳定 **120 秒** + 距上次降档 ≥10 分钟才抬一档（`screen-server.mjs:626-639`） |
| 页面 `localStorage.paWsCapW2` | 解码宽度记忆，一次失败永久降 | **页面**：30 分钟无失败且失败<3 次 → 抬一档（`page.mjs:3013`）；这是**另一套**时间常数 |

**判断口径**：如果某个值"改了不生效 / 改回来了又变回去"，先查这三个地方，不要直接怀疑代码。

> ⚠ **配置其实有四层，第四层最容易漏**（2026-11-18 实测踩到）：
> ① `product.config.json`（主配置）
> ② **`product.config.local.json`（本机覆盖，会**覆盖**主配置！）** ← 这次就是它把 `enableDsh=false` 盖成了 `true`
> ③ 运行时写回（`persistQualityToConfig`）
> ④ 各组件自己的状态文件（`device-profiles.json` / `h264-quality.state.json`）
> **症状**：主配置明明写着 false，`Get-ProductConfig` 却返回 true → 一定要看有没有 `product.config.local.json`。

---

## 7. 改动影响面（改前先扫一眼）

| 你要改 | 必须同时看 |
|---|---|
| `/health` 任一字段 | 6 个程序 12 处正则消费（`supervise.ps1` / `selfcheck.ps1` / `check-health.ps1` / `page.mjs` / `standby.mjs`）→ 漏改会让自愈**静默失效** |
| 命名管道名 | 硬编码 3~4 处（C#/JS/PS1）→ 漏改 = "没画面/没声音/点不动"，无异常日志 |
| `capture.exe` 参数 | `start-screen.ps1` **两处**（`:212` 死代码 + `:215` 活代码），9 个位置参数 |
| 端口 | 防火墙规则 + `product-config.ps1` 白名单 + 派生管道名 + `audio-watchdog.ps1:44` |
| 安卓 Java | 仓库 `android\` 与 `D:\android-toolchain\` **两份**，`build-apk.ps1` 读的是仓库外那份，**不校验** |

---

## 8. 关键文件索引（省得每次重新找）

| 想干嘛 | 去哪 |
|---|---|
| 产品能力与默认值 | `app/product.config.json`（每个字段都有 `_xxx说明`） |
| 完整演进史（1.0.4→1.0.27 每版改了什么、为什么） | 同文件的 `_version说明` 字段 |
| **手机 USB 对比 UU 实验（2026-11-19）** | `docs\交接-手机USB对比UU-2026-11-19.md`（设备序列号、HTTPS 入口判据、测量口径、已改项） |
| **查细节（§12 的细节已移到 docs）** | `node release-tools\remember.cjs <关键词>`（例：`重连`、`档位`、`缩放`；`--list` 看全部章节标题） |
| 已知雷区与历史根因 | `app/page.mjs` / `app/screen-server.mjs` 里的**日期注释**（最高可信度） |
| 架构与脆弱性诊断 | `docs/轻屏-全景总结-2026-11-18.md` |
| 自适应为何这样设计 | `docs/自适应收敛-包容性设计-2026-11-18.md` |
| 入口/画质排查顺序 | `docs/踩坑-入口与画质-2026-11-18.md` |
| 产品方向与排期 | `docs/路线图-追平UU-2026-11-18.md` |
| **完整历史坑字典**（57 条仍有效 / 27 条已过时 / 11 条疑点，逐条验证过） | `docs/调研-2026-11-18/E-历史坑审计.md` ← 本文只摘了最高频的，细节查这里 |
| 音频链路诊断（单设备基线 / 多设备背压） | `release-tools\audio-probe.cjs`（单客户端，测间隔与缺口）<br>`release-tools\audio-multi-probe.cjs`（**两台同时听，一台故意卡住**，看服务端会不会丢块） |
| 自适应双向诊断（降下去能不能升回来） | `release-tools\abr-probe.cjs`（也可 `smoke.mjs --abr` 一键跑）<br>⚠ 看 `abrKbps` 字段，不是 `kbps`（后者是配置上限，我第一次就因此误判 ABR 没反应） |
| 静止 CPU 断言（路线图 A1） | `release-tools\cpu-probe.cjs`（`smoke.mjs --cpu` 调它）<br>**阈值按后端分**：nvnec 0.15 核 / mf 0.60 核（2026-11-21）；实测 0.012~0.022（nvenc 空闲）、**0.217（mf @1728×1080@90）** |
| **原生播放器"卡不卡"**（帧率/丢帧/到达空档，判上游还是自己） | `release-tools\native-jank-probe.ps1 -Seconds 10`<br>读法见 §12.8：`arrgap ≈ gapmax` = 上游卡；只有 `gapmax` 大 = 解码/上屏慢 |
| **"点不动/点不准"端到端复现**（触摸语义回归） | `release-tools\input-target.ps1 -Seconds 60`（弹一个靶子窗口，把坐标写进 `%TEMP%\ls-tap-coords.txt`，事件写进 `%TEMP%\ls-tap-events.log`）<br>`release-tools\ws-tap.cjs <base> <key> <x> <y> <次数>`（走真实 `/ws-input` 发点击）<br>用法见 §12.9：单击=1 次 left-down、长按=right-down+up、两次快速点=doubleclick |
| 弱网音频量化（代替人耳） | `release-tools\audio-weaknet-probe.cjs` —— 周期卡顿下算**静音占比**（卡 37.5% 时间 → 静音 6.9%） |
| `docs/架构盘点.md`、`STATUS.md` | **已过期**（写于 page.mjs 1,095 行时代），行号全部失效，只能当背景 |
| **限速台架（把"被运营商限速"变成可读数）** | `release-tools\limit-lab.cjs` —— 纯用户态 TCP 令牌桶，**不需要管理员**（`New-NetQosPolicy`/Clumsy 都要 UAC）。桶速率可在运行中改，同一条连接走过 无限速→30M→20M→10M→5M→放开；**只统计后半段稳态**；`--repeat N` 出中位数（单轮方差可达 33 个百分点）；`--client <id>` 带设备标识才能测档位记忆 |
| **档位 A/B 台架（降分辨率 vs 降帧率）** | `release-tools\tier-lab.cjs` —— 固定限速下对比多个档位的 **bpp（清晰度代理）** 与 **帧超时 p95（流畅度代理）**。档位在观众连上前设好（**不触发中途重建**）、全程 `persist:false` 不写配置、`finally` 必恢复并回读校验 |
| **ABR 双向探针** | `release-tools\abr-probe.cjs` —— 会**自己先连观众**（原先要求"跑之前已经有人在看"，没人看时 `abrKbps` 恒 0 → 假红）；观察窗用 `--after 50`（`smoke.mjs` 里已这么配） |
| **真机页面 JS 执行器**（平板/手机） | `release-tools\tablet-eval.cjs` —— adb 转发 `@chrome_devtools_remote` + CDP `Runtime.evaluate`，在**真机可见标签页**上执行 JS（默认平板 HA2KMMJH，只挑「电脑画面」）。专门用来验证"手机上看不到控制台"的事：HEVC 重试、`__hevcState()`、HUD 状态、音画参数 |
| **音频播放引擎台架**（真实 `pcm-worklet.js`，离线 A/B） | `release-tools\pcm-worklet-sim.cjs` —— 把 worklet 原文件加载进 Node VM，用虚拟时间轴喂 PCM + 注入"服务端丢块 → audio-skip"，量**静音ms/最长段/欠载/目标水位/重启耗时**。`--variant` 之流见头部注释；2026-11-21 用它否决了两个候选改法 |
| **相对鼠标（游戏）探针** | `release-tools\ws-relmove.cjs <base> <key> <dx> <dy> [n]` —— 走真实 `/ws-input` 发 `{t:"mm",dx,dy}`，用来量"真光标"实际位移；配套 `input.exe` 的 `mm` 事件（2026-11-21 新增） |
| **跨适配器共享纹理可行性探针** | `app\xadapter-probe.cs`（编成 `bin\xadapter-probe.exe`）—— 在"桌面挂核显"的机器上跑一次就能判定"共享纹理喂 NVENC"到底行不行；**只建纹理，不抓屏、不打搅生产** |

---

## 9. 历史坑（2026-11-18 逐条验证，仍有效）

| 坑 | 规则（违反过的代价） |
|---|---|
| **能力锁死锁**（`10287a02`） | 任何"缓存 false/失败状态 + 页面硬门禁"都必须有恢复路径。<br>**写代码时对每个 false 问一句：它靠什么变回 true？** 如果只能靠"正被它阻塞的那个操作"变回 → 就是死锁。<br>发布回归必须含**三态**：正常 / 降级冷却中 / 冷却结束后恢复。 |
| **生产不能当试验田**（`d7a2225d`） | 改生产 `page.mjs` 前必须备份；验证优先用 `?codec=` / 独立端口 / 仓库副本。<br>2026-11-13 直接改生产 → **黑屏无画面**，靠 `.backups\page-*.mjs` 回滚。 |
| **音频不能连续改时间戳**（`0caac6ef`） | 音画同步只许两种做法：治本（源头少投/多投）或**罕见离散修正**（漂移 >400ms 才丢/补一块）。<br>逐块揉 → NetEq 长期微伸缩 → **电音/机械声**（已出事故，回滚过）。现方案是"改播放读速"（`PCM_RING`，`page.mjs:5290`）。 |
| **自适应阈值必须验单位 + 有失效安全**（`0caac6ef`） | 任何"重建/重启类"校正都要**限流**（如 2 秒一次），这样算错时只降帧不黑屏；阈值结果钳在合理区间。<br>事故：把 RTP 时间戳差（90kHz）当毫秒 → 每 16ms 判一次队列过深 → 30 秒重建 60 次 → 黑屏。 |
| **`[rtc264-stop] 原因=switch-to-h264` 不是降级**（`d7a2225d`） | 它只是 `startH264()` 第一行清理旧会话的固定字符串（`page.mjs:4516`）。**别当 HEVC 回落的证据。** |
| **`[wc264-diag]` 可能来自小报文**（`9ddb9aa2`） | 页面 `hevcToH264()` 的 `{hevcFallback,hevcCap}` 也会被同一个格式化器打印，字段全缺所以显示全 0。<br>真正的周期 diag 一定带 `ua=` / `hevc=wc/hw/main10/rtp` / `分账=`。 |
| **隔离台现成可用**（`9ddb9aa2`） | `.p1-avsync\hevc-neg\`（9813 协商探针 / 9816 回放真 HEVC / 9815 探针页）。验证 HEVC 相关改动先在这里做，**别拿生产试**。 |
| **发版双轨**（`a17dcbeb`） | 每个大版本必须**同时**出 `-selfuse.exe` 与 `-release.exe`（后者走 `release-tools\build-release.ps1` 三段 scrub，敏感字样 0 命中）。<br>另：电脑已装 Sunshine 时安装器第 11 步会卡死（静默 MSI 变维护安装）——已有三道超时防线，改安装器时别拆。 |
| **旧版本不删**（`36359eee`） | 旧 Release 保留为存档（标题标「旧版归档」），`/releases/latest` 只指最新；有已知漏洞的版本在官网标「已停止提供下载」。 |
| **只有一份配置是权威**（`E12`） | 全仓有 **23 份** `product.config.json` 副本（`.backups/`、`.release/`、`.selfuse/`、`dist/*`…）。**生效的只有 `%LOCALAPPDATA%\PhoneAccess\product.config.json`**。改完用 `GET /config-info?k=` 对 `file` 与 `live`。 |
| **本机覆盖文件会让开关"改了不生效"**（2026-11-18 实测） | `product.config.local.json` 的键会**覆盖** `product.config.json`。这次它把 `enableDsh` 覆盖成 `true`（11-04 留下的），于是守护每 2 分钟启动一个命令行版 DSH 抢 8642，桌面版 GUI 启动就报 `Web authentication failed` —— 排查时主配置明明是 `false`，白查了很久。**改任何开关前先 `Test-Path product.config.local.json`。** |
| **守护进程与 DSH 端口的关系（已更正）** | 2026-11-18 我先误判成"守护抢 8642"，加了一段"看到 GUI 在跑就不接管"的保护 —— **后来证明是误判，已回滚删除**。<br>真相：①`Web authentication failed` 的根因是 `product.config.local.json` 把 `enableDsh` 覆盖成 true + DSH 重装后 `dsh.cmd` 路径失效；②新版 DSH 桌面版用**随机端口**（实测 51064），与轻屏的 8642 不冲突。<br>**保留的改动**：宽限 2 轮 → **8 轮（约 64 秒）**，这个是对的（更新时端口断几十秒属正常）。 |
| **不要几分钟内反复重启 screen-server**（`E47`） | `capture.exe` 是**单实例命名管道**（`capture.cs:81`），旧进程的半开连接会把管道占死 → 永久无帧。卡住时正确顺序：**停 capture → `/restart-service` → `start-screen.ps1 -Quiet`**。 |
| **重启用 `POST /restart-service`，不要 `/offline/on`**（`E46`） | `/offline/on` 会把 `screen.offline` 写成 true（用户多次发现"离线模式自己开了"）。`/restart-service` 需密钥；`/offline/on` 会把配置改坏。 |
| **打包取的是生产目录的二进制**（`E53`） | `pack.ps1:24` 从 `%LOCALAPPDATA%\PhoneAccess` 取，**不是从 `app\`**。改完 `.cs` 的正确顺序：编译 → 部署到生产 → 打包。只放回 `app\` 不会进包。 |
| **生产 ffmpeg 是精简版**（`E45`） | 实测只有 **21 个 filter**、**没有 `libx264`**（只有 `hevc_nvenc` / `h264_mf`）。所以"合成源 A/B 台架"跑不起来，编码参数 A/B 只能走真抓屏（`enc-ab.mjs` + `scene-motion.html`）。 |
| **安卓坐标与事件顺序**（`E42`/`E43`） | 输入坐标必须用**采集分辨率**（`/h264-quality` 的 `maxCapture`），不是流分辨率（用流尺寸 = 0.75 倍偏移）；事件顺序必须 **`move → down → move → up`**。 |
| **`pack.ps1` / frame 协议改一处必须双端**（`E52`） | 帧头固定 9 字节：`ts u32BE ‖ flags u8 ‖ len u32BE`。历史上单边改成 13 字节 → 解码崩溃（`received 2671 / decoded 460`），已回退，别重试。 |
| **手搓 NV_ENC_CONFIG 必须按 codec 写 codec 段**（2026-11-19，第二路 H.264） | H.264 与 HEVC 的 codec union 布局不同：H.264 的 **chromaFormatIDC 在 +192、必须=1**（HEVC 的 chroma 位在 +16），漏写就报 `rc=8 Unsupported color format`。<br>这个错误曾被误判成"本机 API 11 编不了 H.264"，实际是配置漏字段。**改完用独立探针 init 验证**：在 pwsh 里反复试失败会话再 Destroy 会 **AV 崩溃**（0xC0000005），要做成独立 exe。 |
| **双路 init 的"参数集齐全"不能要求 VPS**（2026-11-19） | H.264 只有 SPS/PPS（无 VPS）。判据必须按 codec 分开：`sps && pps && (codec=="h264" \|\| vps)`。<br>否则合并 init 永远发不出去 → 客户端连 init 都拿不到 → 13 秒后被 `[h264-wdog]` 判定无帧并重启。 |
| **每路出帧要用累计节拍**（2026-11-19） | 主路 90fps 时采集循环 11ms 一圈，第二路 60fps（16ms）若用 `lastEncodeAt=now` 判断，只能每 2 圈出一次 → 实测 **43.6fps**。<br>改成 `nextDueAt += interval`（落后多了对齐到现在）后 **62.8fps**。 |
| **第二路档位要取"不超过上限的最大档"**（2026-11-19） | `for (tw of 降序数组) if (tw <= cap) w2 = tw` 的最后一次赋值永远是 1280 → 第二路不管设备多强都锁在 1280×800（实测发现）。<br>改成 `if (tw <= cap && tw > w2)`；与主路相等时**只退一档**（1920→1600），别掉到 1280。 |
| **热改（Reconfigure）必须带本路 max 尺寸 + frameFieldMode=1**（2026-11-19） | 第二路初始化只申请 `outW×outH`，热改却传 `Math.Max(outW,2560)` → `rc=8 MaxWidth 超限`；`frameFieldMode` 留 0 时 init 能过、reconfigure 报 `rc=8 frame field mode not supported`。<br>两处都修后 `[s2] reconfigure ok kbps=... fps=...（未重启）`，且第二路真实帧率随之变化。 |
| **第二路换宽要给主路让路**（2026-11-19） | 宽度变了必须重建编码器；主路有观众时**不重启**，只记 `dualPending`，等主路观众走光再应用（`h264DualApplyPending`）。<br>帧率/码率变化走热改，不重启。gap 也必须按流分开（`h264WsGap1/2` + `ABR2`），否则第二路卡顿会压低主路码率。 |
| **`install.cmd` 打印 `exit code -196608`**（2026-11-20 客户实例 + 本机复现） | 这个码 = PowerShell 的 `-File` **找不到脚本**，也就是 `install.ps1` 不在 `install.cmd` 旁边（本机三种方式复现：缺文件 / 目标是目录 / 路径含非法字符都是 **-196608**；被占用 / 无读取权限 / 解析错都是 **1**；脚本自己 `exit N` 就是 N）。`install.ps1` 全文只返回 0/2/3/4，所以**看到 -196608 就不要查安装逻辑**，先看 `install.ps1` 在不在（从压缩包里直接双击 cmd、只复制一部分文件、安全软件删文件三种）。2026-11-20 已修：Sfx 不再静默回退 install.cmd，install.cmd 先判存在性并给中文提示。 |
| **控制台的"文字重叠"**（2026-11-20 客户反馈） | 我们自己的输出里能造成重叠的机制只有一种：`\r` 原地重画且**新内容比旧内容短**（尾部残留），或该行超过窗口宽度折行后 `\r` 回到半截。安装器现规定：**进度只许整行输出**（`Wait-ProcessWithBeat` / Sunshine 步骤都按整行打），开窗时把窗口拉到 100 列，子进程加 `-NoLogo`。若客户仍报重叠，先要截图再动输出编码 —— `[Console]::OutputEncoding` 改成 UTF-8 在部分控制台字体下会重影，但去掉它会破坏非中文系统的中文显示，不能盲改。 |
| **`devProfLoad()` 是白名单重建，新字段会被静默丢弃**（2026-11-20 实测踩到） | 它把 `device-profiles.json` 里每台设备**按固定字段重建**，没列进去的字段读进来就没了。症状极具误导性：**当场测永远正常，"重启/更新一次就失效"**。任何往 `DEVPROF[cid]` 加持久字段的人都会踩（这次加 `bwCapW/bwCapAt` 就踩了）。**加字段必须同时改 `devProfLoad()`**，否则等于给自己埋一个"只在重启后复发"的 bug。 |
| **改"宽度/帧率上限"前先确认真实的决策点**（2026-11-20，真机才暴露） | 想限制宽度，**不能假设 `devProfCeiling()` 就是最终决策** —— `/h264-quality` 里还有一条"**客户端自报 devCap × 1.25 → 取标准档**"的钳位（真机：自报 1920 → 上限 2400 → 请求 2560 被压到 **2368**），后跑的会覆盖先算的。台架上"读档"是通的（`prof.w=1600`），**真机上一路 2368，机制等于没做**。→ 改任何档位上限前，先 grep 出所有会改 `m.width` / `prof.w` 的地方。 |
| **降帧率 ≠ 省带宽**（2026-11-20，`tier-lab.cjs` 实测 5Mbps） | 码率被 ABR 钉死时，降帧率只是**把每帧变大**（5M/30 帧≈20KB vs 5M/120 帧≈5KB），大帧更容易被 96KB 发送队列卡住 → 更卡。实测：`2560x1600@30` **只输出 2.4fps、帧超时 p95 1222ms**；同码率下 `1280x800@60` 是 **46fps / 30ms**、bpp 高 8 倍。**极弱链路的正解是降分辨率，不是降帧率**（`2560x1600@120` 的 bpp 只有 0.0101，等于马赛克）。 |
| **Gitee 发行版附件只有 1 GB 配额**（2026-11-20 发 v1.0.27 撞到） | 每个安装包 ≈90 MB，**10 个版本就把 1 GB 顶满**，第 11 个上传直接失败：`验证失败：文件大小已超出仓库附件配额：1 GB`。**最坑的是失败时机**：发行版已经建好了、只是附件没上去 → 应用内更新读到「最新发行版里没有安装包」会直接抛错，**连上一版都不提示**。GitHub 侧官方原文（`docs.github.com` about-releases 的「Storage and bandwidth quotas」）：单附件 < 2 GiB、单个 release 约 1000 个附件、**发布总大小与带宽都不限**。<br>**规则：Gitee 只保留最近 4 个版本的 exe（够回滚），更老的只留 GitHub；发版时顺手清掉第 5 个往前的。**<br>删除必须走 `GET/DELETE /repos/{o}/{r}/releases/{rid}/attach_files[/{aid}]` —— release 详情的 assets 里**没有 id**，只能从这个接口拿。发行版条目和更新说明一律保留（只删二进制）。工具：`tools/gitee-prune-exes.mjs --keep 4`。 |
| **混合显卡（Optimus）上 NVENC 物理上不可能**（2026-11-21 定论，别再试共享纹理） | 桌面输出挂在核显时，NVENC 只能编 **NVIDIA 显存**里的帧；要么跨适配器搬帧，要么用核显自己的编码器。<br>**跨适配器共享在 D3D11 里不存在**：`D3D11_RESOURCE_MISC_FLAG` 没有这一项（只有 D3D12 有 `SHARED_CROSS_ADAPTER`）；本机实测 `OpenSharedResource1` 直接 `E_INVALIDARG`（探针 `bin\xadapter-probe.exe`），而且就算能用，2560×1600 BGRA@90 也要 **1.37GB/s** 跨卡拷贝。<br>**正解 = 谁驱动桌面谁编码**：`nvenc.exe --probe`（只枚举、不复制）判定桌面归属 → 桌面不在 NVIDIA 就跳过 nvenc、改用 `bin\mf-dual.exe`（核显硬件 MFT，一次 NV12 回读）。代码位置：`app\nvenc-dual.cs` 的 `ProbeMode`/`InitDxgi`，`app\screen-server.mjs` 的 `h264NvencProbe`/`h264AdapterState`/`h264MfWanted`。<br>另有硬洞已补：**默认适配器那条路必须验厂商**（核显当默认设备时会去建 NVENC 会话 → 真机 rc=15、100% 黑屏）。 |
| **自研 WS 后端（nvenc / mf）必须让页面走 WS**（2026-11-21 混合模式实测踩到） | 页面原来只认 `nativeEncoder`（= nvenc）才走 WS。混合显卡上 nvenc 不可用 → 页面走了 **RTC**，而 **WebRTC 不认 H.265** → 只能 H.264 1496×934@35fps，**mf 的 HEVC 完全白做**（平板 Chrome 155 实测）。<br>修法：`/h264-status` 新增 `wsHevc`（**能力**，不看当前 codec/进程 —— 否则死锁：编码器为某个 h264 观众切成 h264 → mfWanted=false → 页面永远不试 WS+HEVC），页面用 `__paWsBackend` 纳入 `_isWv`（页面版本 `2026-11-21.35`）。<br>**加任何新 WS 后端，第一件事是让页面知道"这台机器的 HEVC 走 WS"**，否则播放端永远看不到它。 |
| **ABR 只数"进入等关键帧的次数"会漏掉真正的拥塞**（2026-11-21 手机真机实测） | `h264SendFrame` 在 `bufferedAmount > 96KB` 时进入"等关键帧"状态：**入口只 +1 个 gap**，之后每一帧 delta 都只 `h264WsDropCount++`。所以**一次持续拥塞只算 1 次 gap** → ABR 判定"没卡"继续往上爬。真机现场：`abrKbps` 顶满 30000、`wsDrops=1394`、`audioDropChunks=912`，手机端 worklet `ur≈5175 / sk≈4806` —— 音频被视频挤到没带宽（微小电音、开声音瞬间变形、换网后卡很久）。<br>修法：ABR 窗口里把**丢帧 / 丢音频块**并进同一个拥塞信号（≥30 帧≈1/3 秒 或 ≥20 音频块≈200ms → 当重降；只要丢过 → 至少温和降）。位置：`screen-server.mjs` 的 `h264AbrTick` 里 `dDrops/dAudio/hardBad/softBad`。<br>**验证**：`release-tools\abr-probe.cjs --after 40` → 日志应出现 `本窗口丢帧 N` 并降档（实测 24025→12304，回升 +50%、0 振荡）。 |
| **相对鼠标必须走 SendInput 相对位移（真光标），不能拿绝对定位凑**（2026-11-21，游戏适配） | 3D 游戏/指针锁定类程序每帧把光标锁回窗口中心，**绝对定位（SetCursorPos / ABSOLUTE）对它们完全无效**；也可能是"游戏视角一秒甩到底"。正解：`{t:"mm",dx,dy}` → `SendInput(MOUSEEVENTF_MOVE)`（**不加** ABSOLUTE/VIRTUALDESK），单次夹 ±2048（弱网重连积压的旧事件会甩视角）。<br>**实测事实**：真光标位移会被 Windows 的「指针加速」放大（同一次注入 dx=10→1.0×、30→1.6×、100→2.48×）——这不是重复注入；**游戏走 raw input 拿的是原始位移，不受影响**。<br>页面侧：`游戏鼠标` 开关（`window.__paGameMouse`，localStorage `paGameMouse`）打开后拖动=相对位移（灵敏度 1.6）、**不发绝对 move、不画虚拟光标（#dot）**；点=左键/长按=右键/两指=滚轮保持原样。输入事件类型 `mm` 要**立即 flush**（不能等 8ms 批次）。<br>**已知限制**：非指针锁定的 3D 程序里真光标会被推到屏幕边缘后失效 —— 需要"光标回中"策略（未做，要先测会不会干扰 raw input 游戏）。<br>**"真光标"的准确定义（2026-11-21 用户截图澄清）**：= 设置 → 光标显示 → **「电脑真实光标」**（真正的元素是 **`#expCursor`**，不是 `#mcur`；位置由 `/ws-exp` 推的 `{t:"cur"}` 自动跟随），**不是黄点、也不是什么都不画**。游戏模式（页面 `.49`）已改成：开游戏鼠标 + 已选「电脑真实光标」时显示它并隐藏系统光标，黄点仍然不画。<br>**坑**：真实光标的绘制循环靠 `window.__paCurLocal()` 启动；上一版在游戏模式里调了 `hideMouseCur()` 又没启动这条循环 → 两个光标都没了（用户实测"什么都没有"）。 |
| **真光标的"倒钩/台阶"**（2026-11-21 用户两轮反馈："还是有很多倒钩"） | 机制：单色光标（I 字/十字/手形）是 **1bit 硬掩码**，48px 位图又被页面按 ~0.8 缩放 → 任何"硬描边"（8 邻域涂白、甚至加权覆盖）在斜角/曲线上都会长出方块疙瘩。<br>**正解：4× 超采样 + 圆形软化描边 + 高质量缩回**（`input.cs` 的 `CursorPng`，只在"白字光标"分支）：<br>① 笔画按 4×4 块填纯黑（粗细、颜色与系统一致）；<br>② 白描边按"到最近笔画中心的**欧氏距离**"给 alpha（`dMax = 4×1.35`，圆形核），斜角自然衰减；<br>③ `InterpolationMode.HighQualityBicubic` 缩回 48×48 → 边缘是抗锯齿软边。<br>**验证口径**：抓注入器真实位图（`/ws-exp` 的 `cur.img`）→ 统计**半透明像素数**（修前 `semi=0` 全是硬边；修后 `semi=106`），并放大 8× 看边缘无方块。 |
| **黑窗口自己弹出来（`input.exe`）**（2026-11-21 用户截图："把这个黑色窗口给我隐藏了，弹都不要弹出来"） | 症状：屏幕正中一个标题为 `C:\Program Files\PhoneAccessInput\input.exe` 的黑窗。真机枚举确认：`input.exe` 拥有一个可见的 `ConsoleWindowClass` 窗口。<br>**根因**：`input.exe` 原来按 **控制台子系统**（`csc /target:exe`）编译。服务端 `spawn(..., windowsHide:true)` 那条路是隐形的，但计划任务 `PhoneAccess Input`（`LogonType=Interactive`）、双击、`Start-Process` 这些路径**没有 windowsHide** → 必然弹窗。<br>**修法**：`input.exe` 必须编成 **`/target:winexe`（PE Subsystem=2）** —— winexe 进程**永远不会分配控制台**，谁启动都不弹；注入器只写日志文件、不写 stdout，所以没有副作用。<br>**防复发**：新增 `release-tools\build-input.ps1`（UTF-8 BOM），编完**断言 PE 子系统 == 2**，不是 2 直接 throw。以后不要手敲 csc。<br>**排查口径**：枚举可见窗口找 `ConsoleWindowClass` + 标题含 `input.exe`；查 PE 子系统：读 `0x3C -> PE 头 + 0x5C` 的 u16（2=GUI / 3=Console）。<br>**注意**：`capture.exe` / `nvenc.exe` / `mf-dual.exe` 仍是 Console 子系统（**允许**：它们只由服务端 `windowsHide:true` 启动）；`audio.exe` / `input.exe` 是 GUI。 |
| **外接鼠标在 App 里"多键组合 / 屏幕边缘 / 按钮失灵"一整套坑**（2026-11-21 真机逐条实测，最终全通） | 这台平板（TB335FC，Chrome 内核 WebView）的鼠标行为有 5 条硬限制，逐条踩过：<br>① **`getActionButton()` 恒为 0**（靠它判断"按了哪个键"全部落空）；<br>② 组合键时 **`getButtonState()` 只含最后按下的那个键**（按住右键再按左键，state 一直是 2 不会变 3）；<br>③ **第二个鼠标键根本不投递**：按住一个键时再按另一个，logcat 里没有任何 `ACTION_BUTTON_PRESS(11)`，页面也没有第二次 `pointerdown` → 系统层就拿不到，任何映射都无从谈起；<br>④ 页面侧 **`e.button` 在抬起时会报错**（右键按下报 2、抬起报 0）→ 按键身份只能认 **`e.buttons` 位掩码**（左1/右2/中4）；<br>⑤ **指针到屏幕边缘就卡住**，不再产生移动事件 → 相对位移断了，游戏里视角也跟着停。<br>**正解（按顺序）**：<br>· **`View.requestPointerCapture()`（Android 原生指针捕获）** 解决 ⑤，并且捕获事件里带**完整可靠**的 `getButtonState()` → 同时解决 ②③；<br>· **WebView 自己的 `requestPointerLock()` 是死路**：真机每次都 `LOCKERR`（日志实测）；<br>· **捕获后 WebView 收不到 `pointerdown`** → 按键必须在 `onCapturedPointerEvent` 里按掩码差分转发给页面（`window.__paMouseButton`），否则"移动正常、左右键全失灵"；<br>· 页面按键身份**只认 `e.buttons`**，不要用 `e.button`；<br>· 游戏模式**右键改"开关式按住"**（点一下保持瞄准、再点一下松开）—— 因为 ③ 决定了"按住右键再点左键"在系统层就不可能；<br>· 指针图标：`setPointerIcon` 要设到 **WebView + root + DecorView** 三层，且**粘滞**（页面重载/evaluate 返回空时不能当成"关闭"）。<br>· 手势排除区：`setSystemGestureExclusionRects` 必须在**布局完成后重设**（attach 时 `postDelayed` 的 w/h 常为 0 → 静默失败），验证看 `dumpsys window \| grep mSystemGestureExclusion`；**底部上划（home/任务栏）是系统保留手势，应用无法排除**。<br>版本：APK v4.0 / versionCode 317；页面 `.70`。 |
| **硬件键盘在 App（WebView）里根本进不了页面**（2026-11-21 用户实测"外接键盘没反应"） | 真因不在我们前端：`MainActivity` 只处理返回键/音量键，其余 `return super.onKeyDown(...)`，而 **WebView 也不会把硬件按键转给 JS** → 页面的 `keydown` 监听从未触发（手指/鼠标正常，只有键盘死）。<br>修法：`MainActivity.dispatchKeyEvent` 里把按键映射成 DOM `code`/`key` 注入 `KeyboardEvent`（字母 `KeyA`、数字 `Digit0`、`Space/Enter/Tab/Arrow*/Shift/Ctrl/Alt/F1..F12/标点`），页面既有转发逻辑接管；焦点在页面输入框时用 `execCommand('insertText')` 保住本机打字。返回键/音量键/Home/Menu 保持原语义。<br>**实测**：adb 发键 → `A=vk65 W=vk87 Space=32 Enter=13 Tab=9 ↑=38 Shift=16 Ctrl=17 Alt=18`，`/h264-status` 的 `inKey` 同步增长。**Esc 例外**：Android 把 ESC 当返回键，需要 Esc 请用页面键盘栏的按钮。<br>**打包坑**：平板已装 2.3/`versionCode 300` 时，用脚本默认 200 会被 `INSTALL_FAILED_VERSION_DOWNGRADE` 拒装 → 必须 `-VersionCode 301 -VersionName 2.4`；打包真正读的是 `D:\android-toolchain\lightscreen-app`，**仓库里的 Java 副本要同步改**。 |
| **主路档位不能"最后请求的那台说了算"**（2026-11-21 用户实测"画质一下糊一下清晰，反复横跳"） | 主路只有一条共享流，原来**谁最后发 `/h264-quality` 就按谁重建**：实测平板单看是 1920x1200@90/23~28M，**第二台设备一连上主路立刻变 1496x934@90、ABR 砍到 17075（−62%）**；那台走了 40 秒**仍停在 1496x934**（不恢复），只有再发一次质量请求才回 1920。用户看到的横跳 = 这两态之间来回。<br>修法（`screen-server.mjs`）：① (`h264ReplanMain()`) 观众连上/断开都重新协商；② **只有主路主人能改档位**（非主人的自动请求回绝并记日志；手动档=用户选择，接受并成为主人）；③ 主人身份 30 秒租约 (`primaryOwnerExpected()`)，短暂断线不让位、真闲置才交棒；④ 10 秒巡检交棒；⑤ 输入 WS 有动作的那台立刻当主人；⑥ **重设时目标用设备上次真实请求 (`lastCap`) 且只降不升**（用纸面 devCap 会把流推到 2560，实测过）。<br>**第二路仍是 H.264**：它是"设备解不了主流"的兜底，**不要**为了省事把第二台 HEVC 设备分流过去。<br>**2026-11-21 事故（反复重连）**：`h264ReplanMain()` 原来在**每次观众变化**都用档案（cap/lastCap=2560×90）重设主路，把平板每 8 秒实时请求的 1920×60 顶掉 → 解不动 → 掉线 → 重连 → 又 replan，实测几十次/分钟。修法：`h264.liveReq[cid]` 记实时请求；**replan 目标不得高于它**，且该设备 15 秒内刚请求过就整个跳过（`[replan] 跳过：…实时请求过（以它为准）`）；**帧率也只降不升**（原来只对宽度做了）。修后 90 秒 `viewer closed` **0 次**。<br>**权威顺序（新增，写进代码注释）**：**设备实时请求 > 服务端设备记忆 > 服务端偏好**；服务端只在安全阀（丢帧/解不动）时动手。 |
| **画质优化只许作用在「全自动」档**（2026-11-21 用户定） | 用户原话：「用户不就是可以在设置里面改吗？只要用户开了全自动不就好了，我们只在全自动上面这样做」。所以：**不要为了自动策略去改 `screen.h264.kbps` 这类配置值**（那是给用户手选的），而是让自动档自己算上限。<br>实现：`H264_MODE_AUTO`（按最近一次生效请求的 auto 标志）+ `abrAutoCeiling()` = 像素率 × **0.12 bpp**（1920x1200@90 → 24.9M；2560x1600@60 → 29.5M；1280x800@60 → 7.4M，夹 6M~40M）；`h264AbrTick` 的 ceiling = 自动档用 `min(配置, bpp 上限)`、**手动档用配置值（完全限制）**。<br>为什么：实测 1920x1200@90 在 abr=30M 时实际已清晰，再往上肉眼无收益，但链路一抖 ABR 掉 30%×2 → 17M（明显发软）= 用户说的"一下糊一下清晰"。**下限 4M 与弱网降档策略一律不动**（抬下限会给真弱网添堵）。<br>实测：自动档 abr 稳在 24883、80 秒零切换零丢帧；手动选 50M → `autoMode=False`、abr 爬到 45198（不受限）。<br>**2026-11-21 职责分工（用户拍板，比 bpp 框架准）**：**码率调动只为流畅（应付网络波动）；分辨率优先只为减小电脑和手机的压力**。落地成两条独立规则 ——<br>· **规则 A（码率）**：分级降（真拥塞丢帧≥30/丢音频≥20 → ×0.7；软信号按连续窗口 0.9 → 0.82 → ≥3 次 0.7；干净窗口清零）+ **死区**（≥上限 70% 时只在连续 30 秒干净时 +5%，以下 15 秒/+8%）。原来一律 ×0.7 + 每 15 秒 +8% 顶到上限再摔 = 横跳本身。实测 90 秒内 17418→19284→20248→21260（间隔 30 秒）；`smoke --abr` 降 79%/回升 +125%/振荡 0。<br>· **规则 B（分辨率）**：`/h264-quality` 的**自动**请求想降宽度时，必须有设备压力证据（本次带 `devFail`，或 90 秒内该设备档位记忆降过档）；否则**不传 width**、只接受 fps/kbps（日志 `[规则B]`）。实测：主人发 1280（无证据）→ 保持 2560；带 `devFail` → 允许降到 1600。<br>**事故补充（同日）**：规则 B 起初不认**设备自报的 devCap**，导致平板"按自己的能力请求 1920"也被拦 → 永远降不下来（与"反复重连"叠加）。现在三源任一即可：本次 `devFail` / 90 秒内档位降过档 / **请求宽度 ≤ 设备自报 `devCap.w`（或低于档案能力）**。<br>**坑（自己踩的）**：拦截时不能写 `m.width = H264_W` —— 重启后它可能是配置默认值（实测把 1920 推到 2560）；要"不传字段"。 |
| **画面缩放后触屏偏移：自检拿错了元素**（2026-11-21 用户实测"放大之后触屏有问题"） | 画面缩放是 CSS transform 加在 `img/vid/canvas` 上（`applyView()`，`transform-origin:0 0`）；但 `toScreen()` 里"缩放状态自检"却用 `stage.getBoundingClientRect()/stage.offsetWidth` 量缩放比 —— **stage 从不变形**，realScale 恒为 1 → 只要放大就判"状态失效"，把 `view.scale` 重置成 1（**却没清 DOM 的 transform**）→ 坐标按未放大算、画面却是放大的 = **点哪都偏（离中心越远越偏）**。<br>三条修法：① 自检量 **media 元素**（`el.getBoundingClientRect().width / el.offsetWidth`）；② 状态归位时必须 `applyView()` 把 transform 一起清；③ 缩放锚点/坐标反算统一用 `contentBox()` 左上角（contain 黑边 / cover 裁切才正确）。位置：`page.mjs` 的 `toScreen` / `toPage` / `viewApplyGesture`。<br>**验证**：`toPage(toScreen(p)) === p` —— 放大 2× 时画面中心与 1/4 点误差 **0px**，且 `toScreen` 后 `view.scale` 仍为 2。 |
| **用合成 `devFail` 验证规则会写进真实设备档位记忆**（2026-11-21 实测） | 我为了验证规则 B，用主人 id 发了一个带 `devFail:"decode-error"` 的请求 → `devProfNoteFail` 把 `device-profiles.json` 里那台设备的 `step` 从 0 抬到 1（档位记忆永久降一档，页面随后只敢要 60fps）。<br>**规则：任何验证"失败/降档"路径的测试，必须换一个一次性 client id**（如 `test-ruleB`），跑完删掉；如果已经污染了，复位 `step/fails/lastStepAt/lastStepDownAt` 并重启让内存重读盘（先备份 `device-profiles.json.bak-*`）。 |
| **实时服务里不许同步跑子进程**（2026-11-21 再次踩到：`[lag] 事件循环卡了 2043ms`） | 混合显卡分流第一版用 `execFileSync(nvenc.exe --probe)`，起编码器那一刻事件循环被卡 **2043ms**，音频管道/视频 feed 一起停（和 2026-11-11 `/sources` 那次同一个坑，见记忆 cafe7253）。<br>规则：`screen-server.mjs` 里任何"起编码器 / 查状态 / 探测设备"都用**异步** `execFile` + 缓存；判慢半拍靠**失败退出码**兜底（nvenc exit=4 → 立刻改走 mf）。改完断言：日志 `[lag]` 0 条。 |
| **进出全屏后触控全废、必须刷新**（2026-11-21，页面 `.72`） | 全屏切换吞掉 `pointerup` → `ptr` 永久"按下" → `if (ptr && !ptr.up) return` 拦掉**所有**后续单指。三处修：`resetStuckPointer()` 在 `e.isPrimary` 时无条件清残留；`onFsChange` 兜底 `fullscreenchange`；`touchPan` 兜底平移（须置 `viewPan.moved=true` 防误点）。**另：双指捏合缩放做过又撤了** —— 判据已经收得很严（质心先判 + 70ms 窗），真机仍吃掉双指滚轮，用户拍板只保留三指。别再加回来。细节：`docs/踩坑-触控与全屏-2026-11-21.md` |
| **三指手势会被系统吃掉**（2026-11-21 Lenovo TB335FC/ZUI 实测） | 该机 `three_finger_spread_enabled=1` + 上/下滑、双击、长按、三指横滑**全开** → 系统识别器先吃，页面只在"没被识别"时才收到，表现就是「三指缩放只有小概率成功」。**前端抢不回来**（`preventDefault` 对系统手势无效）。所以**缩放不许依赖三指**，正解是右侧 ＋/－/⟳ 浮条（`zoomViewAt`，与手势同一套数学）。换机器先 `adb shell settings list system` 查 `three_finger`。 |

---

## 10. ⚠ 已过时的旧规则（记忆/旧文档里有，但**不要再信**）

> 这一节的存在意义：历史结论会过期，照抄会误导。每条都标了"现状"和验证位置。

| 旧规则（曾是对的） | 现状（已验证） | 为什么过时 |
|---|---|---|
| "**第二路 H.264 是硬件不支持**（本机 API 11 编不了），只能编 HEVC" | **已推翻并修复**（2026-11-19）：第二路默认编 H.264，实测 init `avc1.640028` 1280×800、**62.8fps**，主路 87fps 不受影响 | 真因是手搓 `NV_ENC_CONFIG` 漏了 H.264 的 `chromaFormatIDC`（+192 必须=1），不是驱动限制；见 §9 |
| "`hevcOffAt` 存 sessionStorage、强杀清不掉、hw=1 也被禁" | **三处全修**：纯内存 `HEVC_OFF_AT_MEM`（`page.mjs:3267`）；hw=1 最多 30 秒再试；被拦写 `window.__hevcBlocked` | 2026-11-13 黑屏事故后改的 |
| "`/wc264-diag` body 超 **2048** 字节会被 `req.destroy()`" | 阈值**已改成 8192**（`screen-server.mjs:8939`） | 正常 diag 有 2579B，2048 会把它整条断掉、诊断全丢 |
| "判断 HEVC 要看侧车 answer SDP / `RTCRtpReceiver.getCapabilities`" | 主路是 **WS+WebCodecs**，依据是页面 `__hevcCap`(wc/hw/main10/rtp)；侧车 SDP 只对 RTC 路径有效 | 架构已从 RTC 侧车迁到 WS |
| "静止桌面 CPU 4.53 核（UU 的 45 倍），必须修" | 实测 **0.04 核**，已优于 UU 的 0.10 | 原生编码器 + JPEG 需求分离后解决 |
| "要 2560 必须写原生解码（10 人日）" | **2368 用现有 WebCodecs 就能跑**；只有 2560 是真不行 | 2026-11-18 实测推翻 |
| "延迟输 UU 41ms，要 UDP 化 / 换掉 Tailscale" | 净延迟 **28~39ms** 同量级；协议不是主因（Wi-Fi 射频唤醒才是） | 2026-11-17 三段探针重测 |
| "局域网直连要么没有、要么应默认开" | **是内置功能、默认关是用户决策**（见第 1 节） | 一直有，是我误判 |
| "`docs/架构盘点.md` / `STATUS.md` 描述的是现状" | **已过期**（page.mjs 1,095 行时代），行号全失效 | 代码涨了 10 倍 |
| "`product.config.json` 里写着 GOP 已改成 0.5 秒" | **该注释是 2026-11-08 的陈旧文案**，实际 GOP=2 秒（`nvenc-dual.cs:57`）。注释已在 2026-11-18 修正 | 照抄注释会把 GOP 改回 0.5 → 1MB 巨帧 → 花屏 |
| "改 `page.mjs` 必须管理员/UAC 重启才生效" | **不需要管理员**：`POST /restart-service`（300ms 后 exit，守护进程拉起，`screen-server.mjs:8030`）。"必须重启"仍然对 | 早期没有可用的重启接口 |
| ~~"音频和视频共用一条 WebSocket，所以视频大帧把音频堵住"~~（2026-11-21 交接文档 B 的根因） | **音频从来是独立的 `/ws-audio`**（`attachAudioWs`：`setNoDelay`、10ms/1920B 一块）；视频走 `/ws-h264`。服务端在音频 socket `bufferedAmount > 64KB`（≈340ms）时**丢块**并每 200ms 发 `{"type":"audio-skip","ms":N}`，页面收到就整段清空缓冲重攒水位 —— 这才是弱网下"声音变怪"的**客户端侧**机制 | 当时那句根因是**猜的**，没核对代码。照它改会去动 WS 通道（白改）。核实位置：`screen-server.mjs` 的 `attachAudioWs`/`audioPush`、`page.mjs` 的 audio-skip 处理、`pcm-worklet.js` |
| ~~"`release-tools\check-page.mjs` 路径不存在"~~ | **该结论是错的**：文件存在且仍有效（2026-11-11）。它查"模板完整性+整文件语法"，`app\check-page-js.mjs` 查"内嵌 script 语法"，**两个都要跑** | 2026-11-18 一次审计误报，被 `check-agents.mjs` 抓到 —— 记这里当"审计也会错"的样本 |

### 10.1 已修：自动档码率曾被"设备记忆"架空（2026-11-18）

> **原问题**：`devProfCeiling()` / `devProfCapFromDevCap()` 里两处都写死
> `Math.max(8000, Math.min(20000, w*fps*0.12))` → 配置 `screen.h264.kbps=50000` 时，自动档**永远只给 20000**。
>
> **用户定**（2026-11-18）："自动档码率是优化时没做好，现在得改"。
>
> **改法**：两处都改成**以配置 kbps 为准**，公式只在配置没写时兜底：
> ```js
> const kbps = Math.max(8000, Number(cfgH264.kbps) > 0 ? Number(cfgH264.kbps) : Math.round(w * f * 0.12));
> ```
> 真跑不动由 **ABR（每 5 秒看 gap 降码率）+ 阶梯降档** 负责 —— 有证据才降，不再预先猜。
>
> **实测验证**：配置 30000 → `prof.kbps=30000`；配置 50000 → `prof.kbps=50000` 且 20 秒后仍 `2368@88/50000`（原来封顶 20000）。
>
> **留意**：现在自动档会直接按配置值起（比如 50M），弱设备/弱网一上来可能偏吃紧 —— 靠 ABR 兜底。
> 如果实测发现 ABR 来不及，再考虑"起步按配置 × 0.7、稳定后升满"这类缓启动。

---

## 11. 维护规则（**改这份文档本身的门槛**）

### 11.1 一条坑要写进本文，必须同时满足四条

| # | 门槛 | 判定 |
|---|---|---|
| 1 | **有代价** | 能说清"违反它会坏成什么样"。光"注意一下"不值得占篇幅 |
| 2 | **反复确认（≥2 条独立证据互相印证）** | 例如「文档/记忆里说的」+「当前代码里查到的」；或「两次不同时间的实测」<br>**只有一条证据 → 放 §12 疑点，不许进 §9 规则** |
| 3 | **可定位** | 给**函数名 / 常量名 / 可 grep 的字符串**。<br>**别只给行号** —— 代码改 3 行就全偏（2026-11-18 实测：8 个引用行号里 4 个已漂移） |
| 4 | **标明时间** | 写清"哪天的结论"，后人才能判断是否过期 |

### 11.2 什么时候必须复核（触发条件，不是"有空再说"）

- 改过 §2 里**任何一个参数** → 复核对应条目
- **发版前** → 全量跑 `check-agents.mjs`
- 距上次校验 **>14 天**，或 **>50 个 commit** → 全量复核
- 有人按本文操作**结果不符合预期** → 立刻复核那一条（文档可能已经错了，别先怀疑代码）

### 11.3 发现过期了怎么办

1. **不要直接删** —— 移到 §10「已过时」，写清"现状是什么、为什么过时"（后人才能判断该信哪个）
2. 如果一条规则被推翻，**同时**在它原来引用的代码位置加注释指向本文
3. 更新顶部「最后校验」日期，并在 §13 审计记录留一行

### 11.4 已知的失败模式（都真实发生过，写下来防重犯）

| 失败模式 | 真实例子 |
|---|---|
| **审计本身也会错** | 2026-11-18 一次审计判定 `release-tools\check-page.mjs`"不存在"，实际它好端端在（被 `check-agents.mjs` 抓到）。差一点把正确工具从文档里删掉 |
| **行号会漂移** | 引用 `page.mjs:1616` 这类行号，改几行就全偏。要么改用函数名，要么接受"仅作参考" |
| **照抄旧文档** | `product.config.json` 自己的注释写着"GOP 已改成 0.5 秒"——照抄就会踩 1MB 巨帧花屏 |
| **把"当时最优"当"永远最优"** | GOP 2 秒是实测最优，有人"理论上"改 8 秒，直接打崩两个体验 |
| **只信一条证据** | "HTML 入口有 5fps"当时差点被当成 HEVC 能力问题去改代码，真实原因是 HTTP 没有 WebCodecs |

---

## 12. 疑点（**待确认，不要当规则用**）

> 来自 2026-11-18 审计报告的 R 系列 + 当天实测留下的断点。用之前必须先验证。

| # | 疑点 |
|---|---|

| 2 | ~~收敛闭环页面侧断点~~ **已修**（2026-11-18）：`/h264-quality` 回包已带 `provenW`，页面 `__devCapPick()` 取 max(探测值, provenW)。实测 `provenW=2368` 已回传 |
| 3 | HEVC 能力判定有两套口径：自动档用「任一证据」，但 WS+HEVC 门禁仍是 `wc && hw` → 见 `page.mjs` 的 `_wsHevcCap` |
| 4 | ~~`h264-quality.state.json` 还留着 width/fps/kbps~~ **已修**（2026-11-18）：`saveH264QualityState()` 现在**只写 `irMs`**（load 也一直只读它）。实测文件已变成 `{"irMs":500,"at":...}` |
| 5 | 仓库配置（1.0.27/width 1920/kbps 50000）与生产（1.0.26/width 2368/90fps/20000）不一致，发版前需确认哪份是真相 |
| 6 | ~~Go 工具链两套没定论~~ **已有答案**：`release-tools\build-release.ps1` 直接用 `tools\go\bin\go.exe`（go1.23.4）；`C:\Users\ccj\gotool\go\bin\go.exe` 是 1.24.5，**构建不依赖它**。侧车测试照 build-release 的做法即可 |
| 7 | `?nohevc=1` 调试开关在发布版页面也可用，是否该像 `experiments` 一样被 profile 门控 |
| 8 | **别用外部 POST 去验证档位**：页面每 8 秒轮询会把自己的档位写回去（实测：POST 2368 后立刻被压回 1920）。要验档位只能①从设置面板手动选 ②用 `?forcew=` 打开 ③循环 POST 压住它 |
| 9 | **音频弱网已用工具量化**（用户暂时测不了听感）：`release-tools\audio-weaknet-probe.cjs` 周期卡顿实测 —— 偶发卡 2 秒 → 静音 **0.6%**；每 8 秒卡 3 秒（**37.5% 时间在卡**）→ 静音 **6.9%**（明显断续但能用）。<br>关键：**卡顿占 37.5% 时静音只有 6.9%**，说明 `audio-skip` 把卡住的时间压掉了约 80%（没有它那 37.5% 全是无声）。<br>**待办**：静音 >15% 时需要更激进降级（降采样率/单声道/加长缓冲），现在还没做 |

---


> ⚠ **做 S0 这类注入测试前必须同时备份两份文件**：`device-profiles.json` **和** `product.config.json`。
> 因为 `devProfNoteFail` 会"把配置宽度也同步降下来"（防下次开机先撞一次），
> 实测只恢复前者时，配置里仍是注入的 `1600/30` → 页面一直显示 1600×1000·30fps，看起来像"没修好"。
### 12.A 详情索引与红线（§12.1~§12.12 的细节在 docs，按需检索）

> **为什么**：本文由插件注入，上限 65536 字节（超了会被截断）。所以 §12 的细节都搬到了
> `docs/手册详情-原生播放器与事故复盘.md`，用 `node release-tools\remember.cjs <关键词>` 按需检索。

### 12.0 索引（按关键词找）

| 想知道 | 查什么关键词 |
|---|---|
| 原生播放器逐条缺陷 / 移植进度 | `缺陷对照表`、`原生播放器` |
| "偶尔卡一下"到底是谁的锅 | `arrgap`、`偶尔卡` |
| 触摸语义（点/拖/双击/长按右键/双指滚轮） | `触摸语义` |
| 产品上限 vs 设备上限、2560 能不能跑 | `产品上限` |
| 按设备分路（主路/第二路） | `分路`、`第二路` |
| 主路黑屏 / 反复重连两次事故 | `黑屏`、`重连` |
| 网页端多指缩放（中心锚点 / 时灵时不灵） | `缩放` |
| S0 收敛闭环验证 | `S0` |

**另有专门文档**：`docs/事故-2026-11-19-黑屏与反复重连.md`、`docs/历史-2026-11-18-原生播放器阶段.md`、
`docs/自适应收敛-包容性设计-2026-11-18.md`、`docs/踩坑-入口与画质-2026-11-18.md`、`docs/调研-2026-11-18/E-历史坑审计.md`。

### 12.1 必须记住的红线（详情见 docs）

| # | 红线 | 一句话理由 |
|---|---|---|
| R1 | 客户端档位**码率上限 50M**，永不拿 `caps.maxKbps`(100M) 当目标 | 100M 的 VBR 吐 1.1MB 关键帧 → 队头阻塞 → **主路黑屏** |
| R2 | `persist:true` 只配"验证过的档位" | 一次自动降级会变成**所有设备永久降级** |
| R3 | 自动请求**不得超过配置宽度**；抬档 ≤ 自报能力 ×1.25 | 记忆被抬到解不动的档 → **反复重连** |
| R4 | 分流前先问"那一路现在真在编码吗" | 第二路冷却关闭时仍把人送过去 = **纯黑** |
| R5 | **探测（isConfigSupported）只证明纸面支持** | 2560 探测全 true，真机持续 `Decoding error`；只能靠失败反馈收敛 |
| R6 | 画面缩放是**本机**操作，不受「控制」开关限制 | 关掉控制后三指没反应 = "时灵时不灵" |

### 12.2 排查抓手（先看这三行日志）

- `h264: viewer connected / viewer closed` 的**频率**（正常 1~2 次/分钟；>5 次=在抖）
- `[devprof] 自动档按 … 的记忆上限压到 WxH@F`（谁在压）
- `[devprof] 自动请求 W 超过配置宽度 → 压到 …` / `客户端自报 … → 压到 …`（两道闸是否在起作用）
- **`[bwcap]`**（2026-11-20 带宽维度）：`请求 … 宽 → 压到上次这条链路撑不住的 …`（降宽在起作用）/
  `会话结束 cid=… 中位码率=… → 网好（清空）|网差（降宽）|中间区间（不动）`（判定依据）/
  `无法判定：cid=(空)`（归因失败 → 机制会静默不生效，先查是不是多设备或没有 `client=`）
- **`abrKbps` 贴上上限 + `wsDrops`/`audioDropChunks` 同时在涨**（2026-11-21）：说明链路已被视频占满、ABR 没看见。修好后 ABR 会看丢帧/丢音频块；若还出现，先看日志里 `本窗口丢帧 N` 有没有被记进降档理由。
- **`backendWhy` / `nvencAdapter`**（2026-11-21 混合显卡）：`/h264-status` 里直接写清"谁在驱动桌面 + 为什么用这个后端"（`encoder=nvenc|mf|ffmpeg`）。若 `backendWhy` 说"桌面在核显"而 `encoder` 还是 `ffmpeg`，去看 `mfWhy`（多半是 mf 冷却 10 分钟，或 `bin\mf-dual.exe` 不在）。

## 13. 审计记录

| 日期 | 方法 | 结论 |
|---|---|---|
| 2026-11-18 | 4 路并读代码 + 13 份历史文档逐条验证（57 有效/27 过时/11 疑点）+ `check-agents.mjs` 15 项断言 | 初版建立；修正 1 条审计误报；发现自动档码率冲突（§10.1） |
| 2026-11-19 | 平板真机实测（原生播放器 4 个构建 v250→v254）+ 逐帧到达/呈现埋点 + 码率扫描两次 | §12.2 的"APP 端 41fps 是性能问题"证伪（测量口径）；"偶尔卡"根因定位到上游带宽；新增 §12.8 |
| 2026-11-19 | 触摸语义 adb 真机验证 + 桌面 Chrome `?forcew=2560` 能力实测 + 生产配置被写的现场复核 | 新增 §12.9（触摸/右键，证伪"钩子吞事件"）、§12.10（产品上限 2560/240/100M 实测成立；修掉"一台设备解不动 → 全体永久降档"的真 bug） |
| 2026-11-20 | 新建**限速台架**（`limit-lab.cjs`，用户态令牌桶，无需管理员）+ **档位 A/B 台架**（`tier-lab.cjs`）+ 修好 `abr-probe`/`smoke --abr` 的假红；平板真机（adb）端到端 | ①限速下**稳态利用率 ~90%**（20M→90.7% / 10M→90.1%）；此前报的 60% 是**瞬态**，不是稳态能力 ②**"降幅 0.7 太狠"这个假设被推翻**（降得猛才收敛快：70M→20M 仅 12 秒），改为修"升得慢"（快恢复 ×1.5） ③**降帧率 ≠ 省带宽**（5M 上 `2560@30` 只出 2.4fps），极弱链路正解是**降分辨率** ④新增带宽维度宽度上限（双向 + TTL + fail-open），真机三态验通 ⑤新增 §9 三条坑（`devProfLoad` 白名单 / 决策点不在 `devProfCeiling` / 降帧率反效果） |
| 2026-11-21 | 混合显卡后端分流（真机部署 + 测试钩子模拟混合模式）+ 新探针实测 D3D11 跨适配器 Open | ①原计划"跨适配器共享纹理"**不成立**（D3D11 无该语义；实测 `E_INVALIDARG`；且要 1.37GB/s 跨卡拷贝）②改成「谁驱动桌面谁编码」：`nvenc --probe` → 桌面在核显走 `mf-dual`，本机验通"进 mf / 回 nvenc"（smoke `--gop --cpu` 全绿，静止 0.039 核）③补"默认适配器不验厂商"的黑屏洞 ④新增 §9 一条 + §12.2 抓手 + §8 探针索引 |
| 2026-11-21 | **真混合模式端到端**（Legion Zone 切智能/混合 → 桌面落 AMD 610M）+ 平板真机（adb/Chrome 155）+ 跨适配器探针复测 | ①`--probe`/`/h264-status` 正确判成 `encoder=mf`；真异构对（AMD↔NVIDIA）跨适配器 Open 仍 `E_INVALIDARG` → 原计划彻底否决 ②平板真机解出 HEVC：HUD `1728×1080 · 91fps · 17.0M`，诊断 `hevc=1/1/0/1 ws=1 lat≈11/24ms`；`check-gop` 89.9fps / GOP 1.99s / max 2.01s ③**新发现并修**：页面只认 nvenc 才走 WS → 混合显卡走 RTC（WebRTC 不认 H.265）→ 只能 H.264 35fps；加 `wsHevc` + `__paWsBackend`（页面 .35）后 HEVC 才真正用上 ④**新发现并修**：同步探针使 `[lag]` 2043ms → 改异步后 0 条 ⑤`cpu-probe` 假红（无 nvenc 进程时 PowerShell exit 1）→ 逐名取进程 + 按后端分阈值 ⑥smoke `--gop --cpu` 13/14 全绿、CPU 0.219（mf 0.217） |

---

*本文只登记"错了会造成实际损失"的事实。新增条目请附上：日期 + 实测数据 + 代码位置。*
