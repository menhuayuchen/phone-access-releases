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
```

---

## 6. 三个"固化"陷阱（改参数时最容易踩）

这三个机制都会**把临时状态变成永久状态**，是"修好了又复现"的主要来源：

| 机制 | 风险 | 现有防护 |
|---|---|---|
| `product.config.json` 被服务端写回 | 临时降档 → 被固化成永久配置（重启也回不来） | 页面回放历史偏好时带 `persist:false`（2026-11-18 修） |
| `device-profiles.json` 每设备档位记忆 | 只向下修正，坏记忆会**永久压住**分辨率 | 已加"30 分钟无失败抬一档"的自我恢复；诊断可清 |
| 页面 `localStorage.paWsCapW2` | 解码宽度记忆，一次失败永久降 | 同上（30 分钟无失败抬一档） |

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
| `docs/架构盘点.md`、`STATUS.md` | **已过期**（写于 page.mjs 1,095 行时代），行号全部失效，只能当背景 |

---

*本文只登记"错了会造成实际损失"的事实。新增条目请附上：日期 + 实测数据 + 代码位置。*
