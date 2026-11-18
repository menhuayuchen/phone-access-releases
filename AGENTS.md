# 轻屏（LightScreen）· Agent 开工必读

> 这份文件存在的唯一目的：**让正确性不依赖"我记不记得"**。
> 新会话进门第一件事是读完它，再动任何代码。本文没写的结论 = 未验证 = 先查代码或问用户。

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

---

## 2. 已验证的物理/工程极限（别再试，别再"发现"一次）

| 项 | 结论（实测） |
|---|---|
| **平板解码上限** | **2368×1480@88 ✔**；2432×1520 ✘；**2560×1600 ✘**（持续 `Decoding error`）→ 所以 `PA_MAX_W = 2368`，不是 2560 |
| **延迟** | 净 **28~39ms**（三段探针）。局域网直连 18.1ms **反而比** Tailscale 常热通道 13ms **慢**（主项是 Wi-Fi 射频唤醒）。**"TCP/UDP/Tailscale 是延迟主因"已被实测推翻**，不要再提"UDP 化追延迟" |
| **静止桌面 CPU** | `capture.exe` 0.01 核 + `screen-server` 0.03 核（原生编码器 + JPEG 需求分离后）→ **优于 UU 的 0.10 核**，不需要"大修" |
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

---

## 5. 改完必须验（否则不算改完）

```powershell
$node = "$env:LOCALAPPDATA\PhoneAccess\runtime\node.exe"
cd D:\download\办共\phone-access-product

# ① 一键体检（10 项，3 秒）
& $node release-tools\smoke.mjs

# ①b 改过编码参数时：加上 --gop 一起跑（11 项，17 秒）
#     它连 WS 数关键帧，最大间隔 >3.5s 就报红（= GOP 被改长了）
& $node release-tools\smoke.mjs --gop

# ② 改了 page.mjs：必须查内嵌脚本
& $node app/check-page-js.mjs app/page.mjs      # 外层 --check 看不到模板里的 <script>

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
| 已知雷区与历史根因 | `app/page.mjs` / `app/screen-server.mjs` 里的**日期注释**（最高可信度） |
| 架构与脆弱性诊断 | `docs/轻屏-全景总结-2026-11-18.md` |
| 自适应为何这样设计 | `docs/自适应收敛-包容性设计-2026-11-18.md` |
| 入口/画质排查顺序 | `docs/踩坑-入口与画质-2026-11-18.md` |
| 产品方向与排期 | `docs/路线图-追平UU-2026-11-18.md` |
| **完整历史坑字典**（57 条仍有效 / 27 条已过时 / 11 条疑点，逐条验证过） | `docs/调研-2026-11-18/E-历史坑审计.md` ← 本文只摘了最高频的，细节查这里 |
| `docs/架构盘点.md`、`STATUS.md` | **已过期**（写于 page.mjs 1,095 行时代），行号全部失效，只能当背景 |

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
| **不要几分钟内反复重启 screen-server**（`E47`） | `capture.exe` 是**单实例命名管道**（`capture.cs:81`），旧进程的半开连接会把管道占死 → 永久无帧。卡住时正确顺序：**停 capture → `/restart-service` → `start-screen.ps1 -Quiet`**。 |
| **重启用 `POST /restart-service`，不要 `/offline/on`**（`E46`） | `/offline/on` 会把 `screen.offline` 写成 true（用户多次发现"离线模式自己开了"）。`/restart-service` 需密钥；`/offline/on` 会把配置改坏。 |
| **打包取的是生产目录的二进制**（`E53`） | `pack.ps1:24` 从 `%LOCALAPPDATA%\PhoneAccess` 取，**不是从 `app\`**。改完 `.cs` 的正确顺序：编译 → 部署到生产 → 打包。只放回 `app\` 不会进包。 |
| **生产 ffmpeg 是精简版**（`E45`） | 实测只有 **21 个 filter**、**没有 `libx264`**（只有 `hevc_nvenc` / `h264_mf`）。所以"合成源 A/B 台架"跑不起来，编码参数 A/B 只能走真抓屏（`enc-ab.mjs` + `scene-motion.html`）。 |
| **安卓坐标与事件顺序**（`E42`/`E43`） | 输入坐标必须用**采集分辨率**（`/h264-quality` 的 `maxCapture`），不是流分辨率（用流尺寸 = 0.75 倍偏移）；事件顺序必须 **`move → down → move → up`**。 |
| **`pack.ps1` / frame 协议改一处必须双端**（`E52`） | 帧头固定 9 字节：`ts u32BE ‖ flags u8 ‖ len u32BE`。历史上单边改成 13 字节 → 解码崩溃（`received 2671 / decoded 460`），已回退，别重试。 |

---

## 10. ⚠ 已过时的旧规则（记忆/旧文档里有，但**不要再信**）

> 这一节的存在意义：历史结论会过期，照抄会误导。每条都标了"现状"和验证位置。

| 旧规则（曾是对的） | 现状（已验证） | 为什么过时 |
|---|---|---|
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
| "改完页面用 `release-tools\check-page.mjs` 检查" | **该路径不存在**；正确是 `app\check-page-js.mjs` | 文件被移过，且只有后者能查模板内嵌脚本 |

### 10.1 待决策的一个真冲突（2026-11-18 审计发现）

> **自动档的码率其实仍被"设备记忆"封在 ≤20000kbps**：
> `devProfCeiling()` 返回 `max(8000, min(20000, w*fps*0.12))`（`screen-server.mjs:590`），
> 主路自动档会用它封顶（`:8512`）。
> 而配置里 `screen.h264.kbps = 50000` → **"配置 50M + 自动档"实际只有 20M**。
>
> 这与设计意图（"自动档以配置 target 为目标"）冲突。**没找到注释说明是有意还是漏拆。**
> 要么是"防解码端扛不住码率"的有意限制（那就该写进注释），要么是漏拆的旧闸门（那就该拆）。
> **下次动码率相关逻辑前，先问用户这条的意图**。

---

*本文只登记"错了会造成实际损失"的事实。新增条目请附上：日期 + 实测数据 + 代码位置。*
