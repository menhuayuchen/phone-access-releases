# C · Windows 原生与部署层调研（只读）

> 调研对象：`D:\download\办共\phone-access-product\app\`（源码目录）。仓库 HEAD 状态、未改动任何文件。
> 方法：grep 定位 + read 片段 + 与 `docs/架构盘点.md` 交叉验证。**结论以代码为准**，与旧文档冲突处已在 §8 标注。
> 命名纠正：任务描述里的 `venc.exe` 在代码里实际叫 **`bin\nvenc.exe`**（无 `venc.exe`）；`supervise.ps1` 实际 28KB（非 19KB）。全文按实际名字。
> **行号口径**：所有 `文件:行号` 均为 **read 工具 / LF 分割**口径（与 grep 的 `行号` 一致），已验证可在 `read` 工具下复现。
> 注意 **不要用 PowerShell `Get-Content` 统计行数当基线**——它会吞行（例：`audio.cs` 在 `Get-Content` 下少报 45 行）。

---

## ① 一分钟总览

轻屏在 Windows 上是一套「**一个 Node 服务进程 + 四个原生小工具 + 两个可选子进程 + 两层 PowerShell 守护**」的结构，**所有进程间通信都不走网络，走命名管道/stdout**（因为都在同一台机器上，且要避开磁盘与共享冲突）。

- **数据面四件原生工具**：`capture.exe`（抓屏，DXGI/GDI 双路）、`audio.exe`（WASAPI 环回采音）、`input.exe`（SendInput 注入）、`bin\nvenc.exe`（DXGI+NVENC 零拷贝编码，源码是 `nvenc-dual.cs`）。四者各自持有一条**名字写死在两侧**的命名管道或 stdout 协议。
- **一个中枢**：`screen-server.mjs` 同时是四条管道的**客户端**（`dsh-screen-frames` / `dsh-audio` / `dsh-input`）、两个子进程的**父进程**（`nvenc.exe` / `rtc-h264.exe`）、以及唯一对外监听的 HTTP 服务（默认 8660）。
- **权限分三档**：`capture/audio/screen-server` 跑在**登录用户 Medium 完整性**；`input.exe` 可选跑在**计划任务 Highest**（绕 UIPI）；待机页跑在 **SYSTEM（会话 0）**。**产品当前没有任何"远程解锁锁屏"能力**，UIAccess 路线已在 2026-11-08 判死（§4.4）。
- **自愈三层**：进程内重连（200ms~1s）→ `supervise.ps1` 3 秒轮 → 计划任务 `DSH Phone Access` 每 2 分钟兜底。**没有 Windows 服务**，全部依赖"有人登录着"这个前提。
- **最大的结构性风险**：契约靠"**名字**"而不是接口约定——管道名/任务名/防火墙规则名/控制文件名全是跨语言硬编码的字符串，**没有任何 schema 或版本号**；任一侧改名、任一 `.ps1` 丢 BOM、任一端口被占，都会以"手机打不开"这种**无指向性症状**暴露。全部隐式契约已整理成矩阵（§7.3），附「改一处要连带改几处」速查表。

---

## ② 原生程序逐个契约表

### 2.1 `capture.exe`（源码 `app/capture.cs`，49229B）

| 项 | 实际契约 | 证据 |
|---|---|---|
| 启动参数 | `capture.exe <outFile> <width> <intervalMs> <logFile> [quality] [viewersFile] [pipeName] [intervalFile] [modeFile]` | `app/capture.cs:15`、`app/capture.cs:1073-1081` |
| 生产实际调用 | `capture.exe "<帧文件>" <geo.Width> 33 "<log>" 70 "<viewers.count>" dsh-screen-frames "<capture.interval>" "<capture.mode>"` | `app/start-screen.ps1:215`（`:212` 是"定义了但没人用"的历史死代码，注释自陈；但里面含 `2560`/`70` 等魔数，grep 到容易抄错） |
| 输入源 | 整屏：DXGI Desktop Duplication + GPU 缩放；窗口模式 `ctlWindow!=0` 或 DXGI 失败/丢失 → 回落 GDI `BitBlt`；被遮挡窗口走 `PrintWindow(PW_RENDERFULLCONTENT)` | `app/capture.cs:5`、`app/capture.cs:280-284`、`app/capture.cs:824` |
| 输出格式 | 命名管道帧 = `[u32 LE len][type u8][payload]`；`type=0` JPEG（内含 `TSD<ms>` COM 段做端到端时延测量），`type=1` I420（payload 前 4 字节 = `u16 LE w` + `u16 LE h`） | `app/capture.cs:64`、`app/capture.cs:93-95`、`app/capture.cs:173-187`、`app/capture.cs:877-887` |
| 管道 | **服务端** `\\.\pipe\dsh-screen-frames`，`PipeDirection.Out`，`maxAllowedServerInstances=1` | `app/capture.cs:81-82`；客户端 `app/screen-server.mjs:4832` |
| 无管道客户端时 | 退化为写文件 `outFile`（每帧最多重试 4 次，间隔 15ms） | `app/capture.cs:900-907` |
| 控制面（文件） | `viewersFile`：200ms 缓存，读不到=1（当作有人看）；`intervalFile`：300ms 缓存，服务端写 `CAP_LEVELS[33,45,60,80,110]`；`modeFile`：`mode=/monitor=/window=/width=` 四行，变了就重建管线 | `app/capture.cs:207-219`、`app/capture.cs:193-205`、`app/capture.cs:330-377`、`app/screen-server.mjs:4745-4746`、`app/screen-server.mjs:4750` |
| 反向请求 | 遮挡且 PrintWindow 也抓不到 → 写 `raise-window.txt`（hwnd 十六进制），服务端 2 秒轮询后转 `{t:'focus'}` 给注入器 | `app/capture.cs:302-317`、`app/screen-server.mjs:4723-4738` |
| DPI | 先试 `SetProcessDpiAwarenessContext(-4)`（**Per-Monitor V2**），失败退 `SetProcessDPIAware()` | `app/capture.cs:145-154` |
| 失败表现 | ① 管道写 5 秒超时 → 抛 `TimeoutException` → 记 `pipe-diag.log` → `Sleep(200)` 重新建管道（对半开客户端自愈）② 未捕获异常写 `capture-error.log` | `app/capture.cs:96-109`、`app/capture.cs:1064-1072` |
| 拉起方 | `start-screen.ps1`（经 `Win32_Process.Create` 脱离任务对象）；`supervise.ps1` 只在异常时杀它 | `app/start-screen.ps1:215`、`app/supervise.ps1:471-490` |

### 2.2 `audio.exe`（源码 `app/audio.cs`，40691B）

| 项 | 实际契约 | 证据 |
|---|---|---|
| 启动参数 | `audio.exe <pipeName> <logFile>`；**代码默认 `pa-audio`**，生产必须显式传 `dsh-audio` | `app/audio.cs:9-10`、`app/audio.cs:692-695`；调用 `app/start-screen.ps1:132` |
| 输入源 | `NAudio WasapiLoopbackCapture`（**默认渲染端点的环回＝系统声音，不是麦克风**）；每 2 秒重读默认端点，端点变了**在同一进程内**重建采集（管道/统计不动） | `app/audio.cs:12-18`、`app/audio.cs:36-46` |
| 输出格式 | `[u32 LE len=1920][PCM]`，48000Hz / 16bit / 2ch，**10ms 一块**，10ms 墙钟节拍写；无数据补零静音（保证下游节拍稳定）。来源非 48k 用线性插值重采样，>2ch 只取前两声道 | `app/audio.cs:20-29`、`app/audio.cs:627`、`app/audio.cs:846-850`、`app/audio.cs:856-861` |
| 管道 | **服务端** `\\.\pipe\dsh-audio`，`PipeDirection.Out`，实例数 1，in/out buffer 均 65536，**DACL 显式给 Everyone FullControl** | `app/audio.cs:807-819` |
| DACL 为什么放开 | 历史坑：`audio.exe` 曾以 High 完整性运行，默认管道 DACL 只给创建者 → Medium 的 `screen-server.mjs` 连不上，日志每秒 `EPERM`、`chunks` 永远 0 | `app/audio.cs:801-806` |
| 缓冲策略 | 2 秒环形缓冲，每次发送前 `TrimTo(MaxRingBytes)`「先裁掉积压，保证听到的是刚刚的声音」 | `app/audio.cs:26-27`、`app/audio.cs:856` |
| 失败表现 | 进程在、`rms` 还在写、`chunks` 还在涨，但**管道服务端僵死**不再接受新连接 → 现场"莫名其妙没声音，怎么操作都不会自己好"（历史发生 3 次） | `app/audio-watchdog.ps1:3-6`、`app/supervise.ps1:374-397` |
| 自愈 | ①`supervise.ps1` 连续 2 轮判 `audioAge` 陈旧 → 重启整条画面链 ②`audio-watchdog.ps1`（独立脚本，**未接线**，见 §7.6） | `app/supervise.ps1:380-397` |

### 2.3 `input.exe`（源码 `app/input.cs`，32166B）

| 项 | 实际契约 | 证据 |
|---|---|---|
| 启动参数 | `input.exe <pipeName> <logFile>`；代码默认 `pa-input`，生产传 `dsh-input` | `app/input.cs:13-14`、`app/input.cs:729-736`；`app/start-screen.ps1:190`、`app/install-elevated-input.ps1:114` |
| 协议 | **文本行，一行一条扁平 JSON**：`{"t":"move","x":..,"y":..}` / `down` / `up` / `click` / `wheel` / `hwheel` / `key` / `text` / `cursor` / `hello` / `unblock` / `status` / `focus` | `app/input.cs:15-21`、`app/input.cs:368-386`、`app/input.cs:431-451` |
| 管道 | **服务端** `\\.\pipe\dsh-input`，`PipeDirection.InOut`，实例 1，buffer 4096，同样 **Everyone FullControl** | `app/input.cs:705-710` |
| 坐标 | 虚拟桌面（物理）像素；绝对定位改用 `SetCursorPos`（`SendInput` 的 `ABSOLUTE|VIRTUALDESK` 在多显示器/DPI 组合下会被静默忽略） | `app/input.cs:21`、`app/input.cs:134-138` |
| UIPI 边界 | 前台是**高完整性（管理员）窗口**时，`SetCursorPos` 返回 FALSE、`SendInput` 返回 183，注入整段被丢弃 → 用户看到"点一下好、点一下没反应" | `app/input.cs:137-138`、`app/input.cs:175` |
| 完整性自报 | 启动写日志 `input service start pipe=... integrity=<level>`，`integrity=high` 是"提权生效"的验收标志 | `app/input.cs:87`、`app/input.cs:734`；验收方 `app/install-elevated-input.ps1:137-139` |
| DPI | 同样声明 Per-Monitor V2（否则 150% 缩放下 `SetCursorPos/GetCursorPos` 用的是逻辑坐标） | `app/input.cs:684-694` |
| 拉起方 | 二选一：①提权模式 `Start-ScheduledTask 'DSH Input Injector'` ②普通模式 `Start-Detached input.exe dsh-input` | `app/start-screen.ps1:177-193` |
| 失败表现 | 进程在但管道 `connected=false` 连续 2 轮 → supervisor 停/起该计划任务 | `app/supervise.ps1:459-469`、`app/supervise.ps1:418-424` |

### 2.4 `bin\nvenc.exe`（源码 `app/nvenc-dual.cs`，67486B；`nvenc.cs` 55178B 是单路旧版）

> **`nvenc.cs` ≠ 生产**：`nvenc.cs:11-12` 的用法是 `nvenc.exe <out.hevc> <W> <H> <seconds> ...`（落盘 spike）。**生产源码是 `nvenc-dual.cs`**，编译产物同名 `bin\nvenc.exe`。

| 项 | 实际契约 | 证据 |
|---|---|---|
| 启动参数 | 单路：`nvenc.exe ws <W> <H> <seconds> <fps> <kbps> hevc\|h264 <vbr\|cbr> ws`；两路：再加 `dual <W2> <H2> <fps2> <kbps2> <codec2>` | `app/nvenc-dual.cs:13-15`；调用方 `app/screen-server.mjs:2024-2031` |
| 输入源 | **自己抓屏**：DXGI Desktop Duplication 单消费者 → VideoProcessor（每路一个分辨率）→ 两个 NVENC 会话。**必须在一个进程内**，第二进程再抓同一块桌面会 `E_ACCESSDENIED`/`ACCESS_LOST` | `app/nvenc-dual.cs:3-6` |
| 输出格式 | stdout：**首行** `init` JSON（`{type:'h264-init',codec,W,H,description(base64 hvcC/avcC)}`；两路带 `dual:true,streams[]`），其后单路 `[ts u32BE][key u8][len u32BE][data]`、两路多一个 `[stream u8]` 前缀 | `app/nvenc-dual.cs:17-19`；解析 `app/screen-server.mjs:1724-1782` |
| 控制面（stdin） | `{"kbps":N,"fps":M}`→流 1；加 `"s2":true`→流 2；`{"key":1}`→全流立刻 IDR；`{"key":2}`→只流 2。**换档不重启进程** | `app/nvenc-dual.cs:21-24` |
| 编码参数 | `GOP_SEC=2`（**必须是 2 秒**；0.5s→IDR 1MB 队头阻塞+花屏，8s→最小化变慢+花屏恢复慢，均已实测回归；见 `docs/调研-2026-11-18/E-历史坑审计.md` E1）、`VBV_DIV=4`（VBV=250ms 预算）、`maxBitRate=1.3×`、`level=0`(AUTOSELECT，写死 5.1 会让 50Mbps 报 `rc=8`）；NVENCAPI 版本号硬写 `11`（本机 `nvEncodeAPI64.dll` 是 11.0，不是头文件的 13） | `app/nvenc-dual.cs:57`、`:58`、`:426-428`、`:449`、`:34` |
| 依赖 | 同目录 4 个 SharpDX DLL（`SharpDX / .DXGI / .Direct3D11 / .Mathematics`），缺一个就起不来 | `app/capture.cs:11`、`app/pack.ps1:558-568` |
| 拉起方 | `screen-server.mjs`，`stdio:['pipe','pipe','pipe']` | `app/screen-server.mjs:2035` |
| 失败表现 | ①首行不是 `h264-init` → 记 `native: 首行不是 h264-init` 并 kill，上层回退 ffmpeg ②启动抛异常 → 日志 `[native] 启动失败，回退 ffmpeg` | `app/screen-server.mjs:1737-1741`、`app/screen-server.mjs:2042-2045` |
| 兜底条件 | `screen.h264.nativeEncoder===true` **且** `H264_CODEC==='hevc'` **且** `bin\nvenc.exe` 存在；否则整路走 ffmpeg | `app/screen-server.mjs:1579`、`app/screen-server.mjs:2248`、`app/screen-server.mjs:2364` |

### 2.5 `rtc-h264\rtc-h264.exe`（源码 `app/rtc-h264/main.go`，40496B，`sidecarVersion="0.6.0"`）

| 项 | 实际契约 | 证据 |
|---|---|---|
| 启动参数 | `-port 9801 -tcp 127.0.0.1:9900 [-host 127.0.0.1] [-turn-port 3478] [-audio 127.0.0.1:9902] [-opus-dll opus.dll] [-audio-delay N] [-audio-align] [-fps] [-loop] [-log]` | `app/rtc-h264/main.go:947-959`；调用 `app/screen-server.mjs:2691-2700` |
| HTTP 接口 | 只监听 `127.0.0.1:<port>`，`/test` `/offer` `/answer` `/close` `/health` `/shutdown`（由 Node 同源代理，不对外） | `app/rtc-h264/main.go:1020-1028`、`app/rtc-h264/main.go:11` |
| 帧输入（TCP 9900） | **`[len u32BE][flags u8][payload]`**，`flags bit0=关键帧`、`bit1=gap`（上游丢过帧，本会话应等下一个关键帧）；`Accept` 循环 + 1MB read buffer，`n==0 || n>8MB` 直接跳过 | `app/rtc-h264/main.go:1139-1153`、`app/screen-server.mjs:2590-2597` |
| 为什么 Node 中转而不让 nvenc 直连 | Node 要统一做 Annex-B 转换（`annxB()`）、关键帧补 SPS/PPS 前缀、写 gap 标记、并统计丢帧 | `app/screen-server.mjs:2591-2597` |
| 编码/传输 | Pion WebRTC v4；每次 `/offer` 新建 PeerConnection；`RegisterDefaultInterceptors` + 自建 `nack.ResponderInterceptor(4096)`；内置 TURN（凭据每次启动随机）；ICE host 候选 = tailnet IP + 局域网 IP | `app/rtc-h264/main.go:3-11`、`app/rtc-h264/main.go:987-1014`、`app/rtc-h264/main.go:1016-1018` |
| 第二路 | 独立侧车子进程，端口 = 主路 **+10**（`9811 / 9910 / 9912`）；ffmpeg 两路模式下第二路 fMP4 走命名管道回 Node | `app/screen-server.mjs:2861-2863`、`app/screen-server.mjs:2897`、`app/screen-server.mjs:3184` |
| 构建约束 | **必须 `-trimpath -buildvcs=false -ldflags "-s -w"`**：不加 `-trimpath` 会把构建机绝对路径（含 `D:/download/办共/...`）写进 exe 上千处；`-s -w` 顺带消掉一处被"强特征扫描"误报成 `dsh` 的随机字节 | `app/rtc-h264/main.go:13-19` |
| 失败表现 | ①`bin` 里没有 `rtc-h264.exe` → 侧车停用，只剩 WS/MJPEG ②TCP 监听失败 → `os.Exit(1)` ③`/health` 有会话但 `lastFrameMs>2000` → Node 判"有观众没画面"，`wakeDisplay()` + `h264Ensure()` | `app/screen-server.mjs:2686`、`app/rtc-h264/main.go:1119-1122`、`app/screen-server.mjs:2793-2804` |

### 2.6 `app\bin\` 与 `app\rtc-h264\` 里的二进制清单（实际体量）

| 文件 | 大小 | 角色 | 证据/说明 |
|---|---|---|---|
| `bin\ffmpeg.exe` | 7.51MB | 网页 H.264/HEVC 编码兜底（`ddagrab` + NVENC 或软编）。**裁剪版 8.1.3**：没有 `split` 滤镜、没有 `tcp` 协议、没有 `tee` 复用器 | `app/pack.ps1:533-549`、`app/screen-server.mjs:2891-2892` |
| `bin\nvenc.exe` | 36KB | 自研零拷贝编码器（源码 `nvenc-dual.cs`） | `app/pack.ps1:551-572` |
| `bin\nvpreset-spike.exe` | 10KB | NVENC 预设探测 spike（非生产路径） | `bin/` 目录实测 |
| `bin\SharpDX*.dll` ×4 | 283+275+148+216KB | `capture.exe` 与 `nvenc.exe` 的硬依赖 | `app/capture.cs:11`、`app/pack.ps1:192-197` |
| `bin\sources.exe` | 7KB | 枚举可抓源，输出 `{"monitors":[{i,x,y,w,h}],"windows":[{hwnd,title,w,h}]}`（页面每 2 秒轮询） | `app/sources.cs:6-8`、`app/screen-server.mjs:4706` |
| `bin\win-capture.exe` | 7KB | 实验性**真·单窗口采集**：`win-capture.exe <hwnd> [fps] [maxWidth]`，stdout 连续 BGRA，`SIZE w h` 先发 stderr；退出码 2=尺寸变、3=窗口没了、4=参数错 | `app/win-capture.cs:1-5`、`app/screen-server.mjs:2110-2119` |
| `rtc-h264\rtc-h264.exe` | 11.09MB | B 方案侧车（生产） | `app/pack.ps1:588-598` |
| `rtc-h264\opus.dll` | 494KB | 侧车音频编码（P/Invoke） | `app/rtc-h264/opus.go:32`、`app/pack.ps1:595` |
| `rtc-h264\rtc-h264-{new,p1,trim,hevc-test}.exe` | 16.0~16.3MB ×4 | **历史构建残留**（未裁符号），不进包但留在源码目录，git/打包时要做排除（§7.5） | 目录实测 |
| `Sunshine-Windows-AMD64-installer.msi` | 33.7MB | 高性能模式可选组件，随包携带，安装器**不联网下载** | `app/install.ps1:1909-1910`、`app/install.ps1:1957` |

---

## ③ 进程与端口拓扑 + 冷启动顺序 + 计划任务清单

### 3.1 常驻进程清单

| 进程 | 监听 | 完整性/身份 | 谁拉起 | 证据 |
|---|---|---|---|---|
| `node screen-server.mjs "<hosts>" 8660 ...` | `127.0.0.1:8660` + `<tailnetIP>:8660`（离线模式再加局域网 IP） | 登录用户 Medium | `start-screen.ps1` | `app/start-screen.ps1:234-236`、`app/start-screen.ps1:95` |
| `capture.exe ...` | 无端口（管道服务端） | 登录用户 Medium | `start-screen.ps1` | `app/start-screen.ps1:215` |
| `audio.exe dsh-audio ...` | 无端口（管道服务端） | 登录用户 Medium | `start-screen.ps1` | `app/start-screen.ps1:132` |
| `input.exe dsh-input ...` | 无端口（管道服务端） | **Highest**（走计划任务）或 Medium（部署副本） | `DSH Input Injector` 计划任务 / `start-screen.ps1` | `app/install-elevated-input.ps1:114-123`、`app/start-screen.ps1:190` |
| `bin\nvenc.exe` 或 `ffmpeg.exe` | 无端口（stdout） | 登录用户 Medium | `screen-server.mjs` | `app/screen-server.mjs:2035`、`app/screen-server.mjs:2092` |
| `rtc-h264.exe`（主 + 可选第二路） | `127.0.0.1:9801` / `:9811`（HTTP 信令）；`127.0.0.1:9900` / `:9910`（TCP 帧输入）；`UDP 3478`（TURN） | 登录用户 Medium | `screen-server.mjs` | `app/screen-server.mjs:2691-2707`、`:2861-2863`、`:3184` |
| `powershell -File supervise.ps1` | 无端口（写心跳文件） | 登录用户（**安装器提权拉起时是 High**） | `start-phone-access.ps1` | `app/start-phone-access.ps1:253-256`、`app/supervise.ps1:18-20` |
| `node standby.mjs --port 8660 --sentinel app-ready.json` | `127.0.0.1:8660`（仅未登录期间） | **SYSTEM / 会话 0** | 计划任务 `LightScreen Standby` | `app/standby-task.ps1:9-13`、`app/standby.mjs:146` |
| `DeepSeek Harness.exe --profile web --port 8642` | `127.0.0.1:8642` | 登录用户 | `start-phone-access.ps1`（仅 `enableDsh=true`） | `app/start-phone-access.ps1:137-149` |
| `node tunnel-proxy.mjs` ×2 | `127.0.0.1:8650`；`<tailnetIP>:8642` | 登录用户 | `start-phone-access.ps1` | `app/start-phone-access.ps1:167-170` |
| `tailscaled` | Tailscale 接口 | Windows 服务 | 系统 | `app/start-phone-access.ps1:182-197` |

### 3.2 端口总表

| 端口 | 归属 | 谁能进 | 证据 |
|---|---|---|---|
| **8660** | 画面/输入/音频主服务（`screen-server.mjs`） | 回环 + tailnet（离线模式再加局域网） | `app/product-config.ps1:124`、`app/start-screen.ps1:95-112` |
| 8660（未登录时） | `standby.mjs` 待机页 | 同上 | `app/standby-task.ps1:44-50` |
| **8662** | 局域网直连 HTTPS（`ports.screen + 2`） | 局域网 | `app/start-screen.ps1:333`、`app/product-config.ps1:144-146` |
| **8642** | DSH 网页（可选，`enableDsh`） | 回环；另有 tailnet IP 门 | `app/product-config.ps1:126` |
| **8650** | tailnet 名字门（`tunnel-proxy.mjs`） | 回环，由 `tailscale serve` 转发 | `app/product-config.ps1:123`、`app/start-phone-access.ps1:167` |
| 8780 | `ports.record` 录屏模块 | **目录外，无代码**，仅配置位 | `app/PARAMETERIZATION.md:27`、`app/PARAMETERIZATION.md:283` |
| 9801 / 9900 / 9902 / 3478 | rtc264 信令 / 帧 / 音频 / TURN | 127.0.0.1（TURN 为 UDP） | `app/product.config.json`（`rtc264.port/feedPort/turnPort`）、`app/screen-server.mjs:2606-2607`、`:2616` |
| 9811 / 9910 / 9912 | 第二路侧车（全部 = 主路 +10） | 127.0.0.1 | `app/screen-server.mjs:2861-2863` |
| 80 / 443 / 8443 | `tailscale serve`（:80→8650；:443→8660；:8443→8650 的 HTTPS 控制台） | tailnet | `app/start-phone-access.ps1:182-197`、`app/product-config.ps1:128` |
| 47989 / 47990 | Sunshine（高性能模式）：服务端口 / 本机 API | tailnet（安装时收紧） | `app/sunshine-integration.ps1:33`、`app/sunshine-integration.ps1:156`、`app/sunshine-integration.ps1:269-273` |
| 8444 | `wt-server.mjs`（WebTransport 试验） | 配置里 `wt.enabled=false`，未启用 | `app/product.config.json`（`screen.h264.wt`）、`app/wt/wt-server.mjs` |

### 3.3 命名管道总表（名字即契约）

| 管道 | 服务端 | 客户端 | 帧/行格式 |
|---|---|---|---|
| `\\.\pipe\dsh-screen-frames` | `capture.exe`（单实例） | `screen-server.mjs` | `[u32 LE len][type][payload]`，`type=0` JPEG / `type=1` I420（含 `u16 w`,`u16 h`） |
| `\\.\pipe\dsh-audio` | `audio.exe`（单实例，DACL Everyone） | `screen-server.mjs` | `[u32 LE len=1920][PCM 48k/16/2]` |
| `\\.\pipe\dsh-input` | `input.exe`（单实例，DACL Everyone） | `screen-server.mjs` | 文本行（一行一 JSON） |
| `\\.\pipe\dsh-screen-h264s2-<9801>` | `screen-server.mjs`（`net.createServer`） | `ffmpeg.exe`（`-f mp4 ... file:\\.\pipe\...`） | fMP4 字节流（第二路，仅 ffmpeg 两路模式）**管道名内嵌端口号** |

证据：`app/capture.cs:81`、`app/audio.cs:811`、`app/input.cs:709`、`app/screen-server.mjs:2897`、`app/screen-server.mjs:4832`。

### 3.4 计划任务清单

| 任务名 | 触发器 | 身份/RunLevel | 动作 | 作用与关键参数 | 证据 |
|---|---|---|---|---|---|
| **`DSH Phone Access`** | ①`AtLogOn`（指定用户）②`Once + 每 2 分钟`，重复至 `3650 天` | 当前用户 / Interactive / **Limited**（**不提权**） | `wscript.exe //nologo run-autostart.vbs` | 幂等自检 + 兜底自愈；`ExecutionTimeLimit=Zero`、`MultipleInstances=IgnoreNew`、`StartWhenAvailable`、允许电池启动 | `app/install.ps1:1636-1647` |
| **`DSH Input Injector`** | **无触发器**（按需 `Start-ScheduledTask`） | 当前用户 / Interactive / **Highest** | `C:\Program Files\PhoneAccessInput\input.exe dsh-input "<...>\input.log"`，`WorkingDirectory` 也在 Program Files | 绕 UIPI；`RestartCount=3 / RestartInterval=1min`；安装时**先删后建** | `app/install-elevated-input.ps1:114-123` |
| **`LightScreen Standby`** | `AtStartup` | **SYSTEM / ServiceAccount / Highest** | `runtime\node.exe standby.mjs --port 8660 --sentinel app-ready.json --ts <ts> --log <log>` | 未登录时占住 8660 显示"电脑已开机请登录"；写 `app-ready.json` 后自退 | `app/standby-task.ps1:111-123`、`app/standby.mjs:170-179` |
| `轻屏-电源-<ruleId>` | `Once` / `Daily` / `Weekly(工作日\|周末)`（按规则） | 注册者当前用户（默认） | `shutdown.exe /s /t 60 /c "..."` 或 `shutdown.exe /h` | 定时关机/休眠。**刻意不带 `-StartWhenAvailable`**（见 §6.7） | `app/power-apply.ps1:18`、`app/power-apply.ps1:306-318` |
| `轻屏-电源-<ruleId>-唤醒` | `Once`/`Daily`/`Weekly` + `WakeToRun` | **SYSTEM / ServiceAccount / Highest**（需提权，否则固件不兑现 RTC 闹钟） | `powershell.exe ... -File power-hold.ps1 -Seconds <WakeHoldMin*60>` | 定时唤醒并**保持系统运行 30~720 分钟**（`SetThreadExecutionState(ES_SYSTEM_REQUIRED)`，**不加** `ES_DISPLAY_REQUIRED` → 屏幕保持黑） | `app/power-apply.ps1:327-354`、`app/power-apply.ps1:216-246` |

任务名清理逻辑：安装器会扫"所有 `Actions.Arguments` 匹配 `run-autostart\.vbs` 的其它任务"并删除（历史别名 `PhoneAccess Autostart` 曾导致"每分钟重复启动一次"）——`app/install.ps1:1649-1661`。

### 3.5 冷启动顺序（登入后 0 → 约 40 秒）

```
① 用户登录 Windows（会话 1）
   └ 计划任务「DSH Phone Access」AtLogOn → wscript → run-autostart.vbs(隐藏窗口)
      run-autostart.vbs:11 / install.ps1:1636
② autostart.ps1
   ├ 70 秒内已跑过 → exit 0（防重复自启任务叠加）        autostart.ps1:13-20
   └ start-phone-access.ps1 -Quiet                     autostart.ps1:29
③ start-phone-access.ps1
   ├ 读 product.config.json（端口/开关/运行时路径）      :9-18
   ├ dsh-port.ps1 自动发现桌面版 DSH 动态端口           :11
   ├ licence-state.ps1 -Force（重算机器码，不吃缓存）    :44-51
   ├ enableDsh=false → 清理上一轮残留的 DSH/门进程       :201-227
   ├ supervisor 单例判定（锁 + 心跳 >3 分钟才替换）      :232-260
   ├ Start-Detached supervise.ps1                       :253-256
   ├ start-screen.ps1 -Quiet                            :263-268
   └ 拼 URL/二维码（仅 enableDsh）                       :272-310
④ start-screen.ps1
   ├ screen.key 不存在则生成 32 位十六进制               :62-67
   ├ tailscale ip -4 → tailnet IP；取不到先只绑回环      :69-95
   ├ hosts = [127.0.0.1, tailnetIP]（+离线局域网 IP）    :95-115
   ├ 端口冲突检查（认自己的 screen-server.mjs）           :118-125
   ├ audio.exe（进程不存在才起）                         :127-135
   ├ input.exe：有提权任务且 exe 在 Program Files → 启任务；否则部署副本普通启动  :137-194
   ├ capture.exe（缺 exe 先从 .bak 恢复）                :197-219
   ├ screen-server.mjs（监听地址少了/多了就整体重起）      :221-242
   └ Enable-HttpsServeForScreen + 打印网址/二维码         :244-300
⑤ screen-server.mjs 起来后
   ├ net.connect \\.\pipe\dsh-screen-frames / dsh-audio / dsh-input
   ├ h264 需要时 spawn bin\nvenc.exe（或 ffmpeg.exe）
   ├ rtc264 需要时 spawn rtc-h264\rtc-h264.exe 并连 9900
   └ 写 app-ready.json → SYSTEM 待机页看到后释放 8660 退出   standby.mjs:170-179
```

**必须遵守的先后依赖**（违反后的现象）：

| 依赖 | 原因 | 证据 |
|---|---|---|
| 登录会话 → 全部 | 所有任务（除 Standby / 电源唤醒）都是 Interactive 用户级 | `app/install.ps1:1637`、`app/install-elevated-input.ps1:115` |
| `screen.key` → `screen-server` / `tunnel-proxy` | 两者读同一把 key，缺则 401/503 | `app/start-screen.ps1:62-67` |
| `supervise.ps1` 先于 `start-screen.ps1` | supervisor 的 `Restart-Service` 直接重跑 `start-phone-access.ps1`，若先起画面则可能双拉 | `app/supervise.ps1:47`、`app/supervise.ps1:162` |
| tailnet IP → 8660 绑定 | `ts serve` :80 转发到 `127.0.0.1:8650`，而 8660 靠独立绑定 | `app/start-screen.ps1:83-95` |
| 待机页退出 → `screen-server` 绑 8660 | `EADDRINUSE` 时待机页"不抢、安静退出"；但若真服务先起，待机页也会因为端口在听而退出 | `app/standby.mjs:137-142`、`app/standby.mjs:150` |

---

## ④ 权限与安全模型

### 4.1 三档完整性 + 一条提权链

| 组件 | 身份 | 为什么 | 证据 |
|---|---|---|---|
| `capture/audio/screen-server/ffmpeg/nvenc/rtc-h264` | 登录用户 **Medium** | 只需读屏、采音、本机回环通信 | `app/start-screen.ps1:215` |
| `input.exe`（可选） | 当前用户 **Highest** | 只有 High 进程能绕 UIPI 往"前台是管理员窗口"注入 | `app/install-elevated-input.ps1:1-6`、`app/start-screen.ps1:179-181` |
| `standby.mjs` | **SYSTEM（会话 0）** | 无人登录时也要占住 8660 回一张说明页 | `app/standby-task.ps1:117` |
| 唤醒任务 | **SYSTEM / Highest** | 普通用户身份注册的唤醒任务固件不兑现 RTC 闹钟（联想 83LT 实测 4 败 1 成） | `app/power-apply.ps1:329-352` |
| 安装器 | 一次 UAC 提权，之后防火墙/任务都在同一提权进程内做 | 避免多次弹窗；"点了否要能看懂、要知道重新双击就行" | `app/install.ps1:11-12`、`app/install.ps1:482-512` |

### 4.2 提权链的自我加固（第二轮 P0-2 / I1）

旧实现把注入器部署在 `%LOCALAPPDATA%\DshInput`（**标准用户可写**），而计划任务以 `RunLevel=Highest` 执行它 → **标准用户替换 `input.exe` 即可无 UAC 拿到管理员**，且该目录还在 Defender 排除里。

现实现：整链搬到 `%ProgramFiles%\PhoneAccessInput`（用户只有读+执行），日志/标记/工作目录一并搬走；`elevated.enabled` 标记只有在管理员能写的位置才算数；任务是否"真指向 Program Files 那份 exe"成为安装器的**成功判据**。
证据：`app/install-elevated-input.ps1:8-16`、`app/install-elevated-input.ps1:29-42`、`app/install.ps1:1726-1740`。非提权回退仍用 `%LOCALAPPDATA%\DshInput`——不跨权限边界，故保留（`app/install-elevated-input.ps1:15-16`）。

### 4.3 `input.exe` 为什么必须先"搬出去"

工作区（`app\` 源码目录）里的文件带**低完整性标签**，低 IL 进程会被 UIPI 拦住（`SetCursorPos`/`SendInput` 报 **1300**）。所以 `start-screen.ps1` 把 `input.exe` 复制到 `%LOCALAPPDATA%\DshInput` 或 Program Files 再启动。证据：`app/start-screen.ps1:137-138`。

### 4.4 UIAccess / 远程解锁锁屏：**判死，未落地**

- 目标场景：手机端输入 Windows 登录密码解锁锁屏。
- SYSTEM 路线实测结论（`docs/远程解锁-设计-2026-11-07.md:175-187`）：SYSTEM→复制令牌→`TokenSessionId=1`→`CreateProcessAsUser` 能进会话 1、能挂 `winsta0\Winlogon`、`SetThreadDesktop=1`，但 `GetForegroundWindow()` 恒 0、`SendInput` 全部返回成功（6/6）而密码框无任何字符 → **Win11 在系统层面禁止非受信进程向安全桌面合成输入**，不是权限问题（SYSTEM + `SeTcbPrivilege` 都试过）。
- UIAccess 路线实测（`docs/远程解锁-设计-2026-11-07.md:203-228`）：自签名 + 根证书装 `LocalMachine\Root` + 放 `C:\Program Files\LightScreenP0` + `Set-AuthenticodeSignature` → 令牌**确实拿到 `uiaccess=1`**，但①拿标志后 `OpenInputDesktop` 检测不到 Winlogon 桌面，"能否往锁屏打字"**仍未验证**；②重编译/重签时 `Set-AuthenticodeSignature` 静默失败，未签名 + uiAccess 清单的 exe 被系统直接拒（`The requested operation requires elevation`），时好时坏。
- 结论：**"技术上能看到门，但要稳定可用必须买公开受信任的代码签名证书（OV/EV），或走凭据提供程序（CP）路线"**。测试用的 SYSTEM 任务、`C:\Program Files\LightScreenP0`、自签名证书都已清理。
- 代码层交叉验证：`app/` 下 grep `UIAccess|uiAccess` **零命中**（只有 `sfx\Sfx.manifest:10` 的 `uiAccess="false"`）；`app/lock-screen.ps1` 是**防窥屏**（`SetWindowDisplayAffinity`），不是解锁。→ **产品当前没有"远程解锁锁屏"这条功能**，"锁屏没关系但注销不行"是 `selfcheck` 的官方口径（`app/selfcheck.ps1:784-787`）。

### 4.5 Defender / 防火墙 / DPI

| 项 | 现状 | 证据 |
|---|---|---|
| **Defender 排除** | 从"整目录"改成**逐文件**：`capture.exe / input.exe / audio.exe / sources.exe / runtime\node.exe` + `%ProgramFiles%\PhoneAccessInput\input.exe`。且先显式 `Remove-MpPreference` 删旧目录排除（"只加不减"） | `app/install.ps1:1594-1613` |
| **防火墙** | 每端口两条规则：`PhoneAccess 轻屏 : 只允许 Tailscale <port>`（Allow, TCP, `100.64.0.0/10`）+ `... : 拒绝局域网 <port>`（Block, TCP, 10/8 + 172.16/12 + 192.168/16）；**先删后建**，不叠加 | `app/install.ps1:758-782` |
| 历史规则名清理 | 旧名 `DSH phone access` / `DSH Web (phone access)` 必须删——实测旧 block 规则会让离线模式 8660 一直超时 | `app/install.ps1:765-769`、`app/offline-firewall.ps1:8-9` |
| **DPI** | `capture.cs` / `input.cs` / `sources.cs` / `win-capture.cs` 全部声明 **Per-Monitor V2**（否则 150% 缩放下读到 1707×1067 逻辑像素，抓到的是裁剪碎片/点哪偏哪） | `app/capture.cs:21-22`、`app/capture.cs:145-154`、`app/input.cs:684-694`、`app/sources.cs:15`、`app/win-capture.cs:21` |
| **UIPI** | 已如 §2.3/§4.1：High 注入器=根治；Medium 注入器只能"抢回前台"（服务端检测 `blocked` 增长补一枪 PowerShell / 页面红条"抢回前台"） | `app/input.cs:137-138`、`app/supervise.ps1:459-469` |
| 安装器单实例 | `System.Threading.Mutex($false, 'Local\PhoneAccessInstall_v1')` + `WaitOne(0)` | `app/install.ps1:878-879` |

---

## ⑤ 运维脚本职责表（含"改了它要连带改什么"）

| 脚本 | 职责 | 关键分支 | 改了要连带改 |
|---|---|---|---|
| **`install.ps1`**（126KB，12 步） | 客户版安装器：①检查包 ②机器门槛 ③Tailscale ④复制文件 ⑤现场生成 32 位新密钥 ⑥防火墙 + Defender ⑦注册 `DSH Phone Access` ⑧调 `install-elevated-input.ps1` ⑨启动 ⑩调 `selfcheck.ps1` ⑪可选 Sunshine ⑫桌面图标 + 手机入口 | `-DryRun`/`-NoPause`/`-NonInteractive`/`-SkipDefender`/`-SkipHighPerformance`/`-HighPerformance`；**可重入**（每步先查"是否已做好"）；失败即生成可发卖家的 txt 报告（**不含密钥/网址**） | ①第 7 步的任务名/动作必须与 `start-phone-access.ps1`、`supervise.ps1` 认的任务名一致 ②第 6 步端口来自 `product.config.json` ③第 8 步成功判据依赖 `install-elevated-input.ps1` 的 marker + 任务路径 ④`install.ps1:17` **必须 UTF-8 with BOM** |
| **`start-phone-access.ps1`**（20KB） | 顶层启动器：配置 → 端口发现 → 许可证 → （可选）DSH + 两扇门 + `tailscale serve` → supervisor → `start-screen.ps1` → 网址/二维码 | `-Quiet`；`enableDsh=false` 时额外清理上一轮残留 DSH/门进程；supervisor 用**锁+心跳**判单例（心跳 >3 **分钟**才替换，注意单位注释） | ①端口读 `cfg.ports.*`，换端口要同步 `product-config.ps1` 与防火墙 ②`$screenScript` 名字 ③prompt 里 `servePort` 来自 `cfg.tailnetServePort` |
| **`supervise.ps1`**（28KB） | 常驻守护，**3 秒轮**：画面链（capture/screen-server/audio/input）+ （仅 `enableDsh`）DSH 存活/内存/HTTP 探活 + tailnet IP 变化重绑 + 维护窗口 + 日志轮转 + 心跳文件 | 单例 = `supervisor.lock` 独占句柄（不是进程名扫描）；`memLimitMB=4500`；`notListeningGrace=2`；`capFat>300MB`；帧陈旧 >10 秒且 `viewers>0`；音频陈旧连续 2 轮；`input.connected=false` 连续 2 轮 | ①`Restart-Service` 重跑 `start-phone-access.ps1`，改启动器接口要同步 ②`/health` 文本字段 `age=`/`viewers=` 是与 `screen-server.mjs` 的隐式契约 ③配置增量重读只切换 `enableDsh`，**换端口必须重启守护**（`supervise.ps1:18-21`、`:235-236`） |
| **`selfcheck.ps1`**（64KB） | 客户一键自检（**严格只读**，不启动服务/不改配置/不读不打印密钥与完整网址）：17 项探针 + 三档结论（🔴必须处理/🟡建议处理/小提示）+ 可贴给卖家的 txt 报告 | 注册表式设计：加检查只改"探针函数 + `Register-SelfCheck` 一行"，**不动主流程**；`-Severity` ∈ `blocker/caution/cosmetic` | ①探针依赖 `/health` 字段（`age=`,`viewers=`,`input={...}`）②依赖任务名 `DSH Phone Access` / `DSH Input Injector` ③`session` 项依赖 `query session` 文本格式 |
| **`pack.ps1`**（46KB，7 步） | 打包：①检查源 + 生产二进制齐 ②**编码守卫** ③找自带 node（**锁 v24.21.0**，`wrtc` 是原生模块，换 node = 黑屏）④干跑/体积 ⑤复制 + 补二进制 + 补 `node_modules` ⑥打包后自检 ⑦出 zip | **编码守卫**：`.ps1` 必须有 BOM / `.cmd` 必须纯 ASCII / `.mjs`+`.json` 必须无 BOM，任一不满足 `Stop-Pack`；打包前拒绝"生产目录 == 产品目录"；扫描生产 `screen.key` 任一字节、带密钥 URL/token、生产 tailnet IP | ①改 `product.config.json` 端口不影响包，但改 `.ps1` 会**先被 BOM 守卫拦下** ②新增原生工具必须同时进 `pack.ps1` 的"必需清单"与 `install.ps1`/`uninstall.ps1` 的清理列表 ③`pack.ps1:859-873` 有第二道 BOM 守卫，别只补一处 |
| **`power-apply.ps1`**（23KB） | 定时开关机引擎（**由 `screen-server.mjs` 调用**）：解析 `power-schedule.json` → 建/删 `轻屏-电源-*` 任务 → 查休眠支持与唤醒定时器 → 可选联动 `unlock-on-wake.ps1` | `-StatusOnly` 只读不落地；`-OutPath` 写结果供服务端读；`wakeHoldMin` 夹在 30~720；关机/休眠任务**刻意不带** `-StartWhenAvailable`（见 §6.7）；"关机+唤醒时间"只告警不建 | ①任务名前缀 `轻屏-电源-` 是删除判据（`Get-ScheduledTask -TaskName ($PREFIX + '*')`），改名 = 旧任务永不清理 ②输出 JSON 字段名被页面消费 |
| **`stop-phone-access.ps1`** | 停：`tailscale serve --http=80 off` → **先杀 supervisor**（否则几秒内全被拉回）→ 杀 `tunnel-proxy.mjs` / `capture` / `screen-server.mjs` / `--profile web` 的 DSH | 直接 `Get-CimInstance` 按命令行匹配 | ①`$ts` **硬编码** `C:\Program Files\Tailscale\tailscale.exe`（`stop-phone-access.ps1:3`）——非默认安装路径的机器这一句静默失败 ②不杀 `input.exe`/`audio.exe`（它们由 supervisor/start-screen 管理）；但 supervisor 已先杀，两个 helper 会孤儿 |
| **`uninstall.ps1`**（14KB） | 卸：安全闸（见下）→ 停守护 → 按"exe 所在目录"杀进程 → 删两个计划任务 → 删防火墙规则（`DisplayName -like 'PhoneAccess*'`）→ 可选卸 Sunshine → **保留许可证**（先挪到临时目录，删完放回）→ 删安装目录 + `DshInput` + `PhoneAccessInput` | 安全闸：若"同时有打包脚本和源码素材"判定为开发目录则**拒绝卸载**（历史坑：从 `app\` 直接跑会把源码全删） | ①`-like 'PhoneAccess*'` 意味着**新命名 `轻屏 : ...` 的规则删不掉**（`install.ps1:762` 用的是 `PhoneAccess 轻屏` 前缀，恰好命中；`offline-firewall.ps1` 的 `轻屏 : 离线模式...` 不命中）②新加的任务名必须加进这里的清单 |
| `offline-mode.ps1` / `offline-mode-off.ps1` | 开/关离线模式：写 `screen.offline` → （提权）`offline-firewall.ps1` 放行 → `POST /offline/on` 让服务自己按新配置退出重起 → 打开 `https://<LAN IP>:8660/?k=KEY` | UAC 最多等 30 秒不无限卡；`/offline/on` 失败则退化为直接跑 `start-phone-access.ps1` | ①端口来源 `product.config.json` ②写回配置用 **UTF-8 无 BOM**（Node 的 `JSON.parse` 不接受 BOM） |
| `offline-firewall.ps1`（9KB） | 离线模式放行局域网/热点/USB 共享；同时**停用**历史 block 规则并记录到 state 文件，关闭时恢复 | 按 `DisplayName` 正则匹配 `phone ?access\|轻屏` + `lan\|局域网\|block`，或按端口匹配；漏名字=手机一直超时 | 防火墙规则**改名即断**（新名 `轻屏 : 拒绝局域网 8660` vs 旧名 `DSH phone access : block lan 8660`） |
| `harden-firewall.ps1` / `lan-firewall.ps1` / `stream-firewall.ps1` | 安全收紧 / 局域网直连 8662 / 同 Wi-Fi 串流（Sunshine）放行 | 三者都按 `DisplayName` 增删规则 | 与 `install.ps1` 的规则名必须同一套前缀，否则互相打脸 |
| `restart.ps1` / `restart.cmd` | 面向用户的"重启"：查端口/进程后重跑启动链 | 报 3 档结论（Ok/Warn） | — |
| `check-health.ps1`（17KB） | 开发者/卖家体检（读任务状态、进程数、`/health`、注入器任务） | — | 依赖任务名 |
| `standby-task.ps1`（7.9KB） | 安装/移除/状态：`LightScreen Standby`（SYSTEM, AtStartup）+ `tailscale set --unattended` | 需要管理员；输出最后一行 JSON | 任务名 `LightScreen Standby` 改名要同步 `uninstall.ps1`/`selfcheck.ps1` |
| `install-elevated-input.ps1` | 单次提权：复制 exe → ACL 自检 → 注册 Highest 任务 → 打 marker → 重启注入器 → 确认 `integrity=high` 后才删旧副本 | `-Uninstall` 回退；`ProgramW6432` 兜底防 32 位 PowerShell 目录分叉 | 任务名 `DSH Input Injector`；`elevated.enabled` marker 语义 |
| `unlock-on-wake.ps1` | 自用版"唤醒后不要求登录"（改 `consoleLock` 类电源/登录策略），**发布版由 `mark-release.ps1` 强制 `security.unlockOnWake=false`** | `on/off` + state 文件记录原值以便恢复 | 与 `product-config.ps1:150-155` 的 `security` 字段、`power-apply.ps1:253-272` 联动 |
| `audio-watchdog.ps1`（9KB） | 音频管道僵死看门狗（三条判据 + 反误杀 + 120 秒 cooldown） | `-DryRun`；`IntervalSeconds=30` | **未接线**（见 §7.6）：既不进 `supervise.ps1`、也没有计划任务；只有 `pack.ps1` 把它打进包 |
| `dsh-port.ps1` / `licence*.ps1` / `https-setup.ps1` / `make-entry-html.ps1` / `sync-profile*.ps1` / `hotspot-ctl.ps1` / `power-hold.ps1` / `maintenance.ps1` | 端口发现 / 许可证与试用台账 / `tailscale serve` HTTPS 探测 / 手机入口 HTML / 插件 profile 同步 / 移动热点（WinRT `NetworkOperatorTetheringManager`）/ 唤醒后保活 / 维护窗口旗标 | 见各文件头注释 | — |

---

## ⑥ 特殊机制逐条

### 6.1 抓屏看门狗（三层，分别管不同故障）

| 层 | 判据 | 动作 | 证据 |
|---|---|---|---|
| 管道层（进程内） | `WriteAsync` 5 秒未完成 | 抛超时 → 记 `pipe-diag.log` → 丢弃该管道重建（防半开客户端把管道锁死给所有未来 viewer） | `app/capture.cs:91-109` |
| 服务层（`screen-server.mjs`） | `/health` 的 `age` / 帧龄 | `onHealth264` 类逻辑：有会话但 `lastFrameMs>2000` → `wakeDisplay()` + 重启编码器 | `app/screen-server.mjs:2793-2804` |
| 系统层（`supervise.ps1`） | `viewers>0` 且帧龄 >10 秒；`capture` 内存 >300MB；`audio`/`input` 进程缺失 | 杀 `capture.exe` → 重跑 `start-screen.ps1` | `app/supervise.ps1:370`、`:431-493` |

**关键设计**：无人观看时**故意不判帧新鲜度**——`capture.exe` 本来就该停着（`viewers.count==0` → 循环 sleep）。这也是"别再退回看 `screen-latest.jpg` 时间戳"的原因：管道模式下那个文件根本不写（`app/supervise.ps1:38-41`、`app/capture.cs:900-907`）。

### 6.2 真息屏（背光 0，不是关屏）

**为什么不用 `SC_MONITORPOWER`**：那是"关屏"，桌面复制会失败 → 手机看不到画面。改成把显示器**背光调到 0**：显示通路还活着，抓屏正常，但屏幕真的不发光（省电、无光污染）；本机实测背光 0 时 `ddagrab` 抓帧 OK。
实现：PowerShell → `root\wmi:WmiMonitorBrightnessMethods.WmiSetBrightness`（`psViaFile`：从服务里 spawn powershell 拿不到 stdout，改成"powershell 写临时文件、Node 读文件"）；状态持久化到 `screen-backlight.state.json` / `screen-sleep.state.json`，服务重启也保持。
**坑**：这块 HDR 屏的 WMI 亮度读数不可靠（亮着也可能读成 0），所以 `0` 不能当"原值"保存，否则恢复后永远是黑的（`backlightSaved = cur>0 ? cur : (saved>0 ? saved : 80)`）。
外接显示器通常不支持背光 → 返回 `{ok:false, message:'这台电脑的屏幕不支持调背光…改用「防窥屏」遮罩'}`。
证据：`app/screen-server.mjs:3061-3150`。

### 6.3 防窥屏（privacy mode）

原理：在被控电脑**每块屏幕最上层盖一个全屏窗口**，并用 `SetWindowDisplayAffinity(WDA_EXCLUDEFROMCAPTURE)` 让该窗口**不出现在屏幕捕获里** → 本机的人只看到黑屏/自定义锁屏图，而远端通过 `ddagrab` 捕获的仍是真实桌面。
- 鼠标穿透：`WM_NCHITTEST → HTTRANSPARENT(-1)`（只设 `WS_EX_TRANSPARENT` 不够，`WindowFromPoint` 仍会命中遮罩 → "只能看不能操作"）。
- 保命三件套（防止把客户锁在电脑外）：`ParentPid` 进程没了 / 心跳文件 `privacy.beat` 过期 / 超 `MaxMinutes=480` → 任一条立刻撤窗口。
- 附加开关：`-BlockHotkeys`（拦 Win 键等，写 `privacy.hook`）、`-LockInput`（默认锁键鼠）、`-WakeOnInput`（**本机真人**动键鼠就退出，远程注入不算）。
- 单所有者：先开者为准，第二台设备只读（`note:'另一台设备已开启防窥屏'`）。
证据：`app/lock-screen.ps1:1-11`、`app/lock-screen.ps1:36-50`、`app/lock-screen.ps1:246`、`app/screen-server.mjs:3693-3760`。

### 6.4 离线模式（局域网 / 热点 / USB 共享）

三条独立路径，**都不动 8660 的 tailnet 姿态**：

| 路径 | 端口 | 机制 | 证据 |
|---|---|---|---|
| **离线模式**（`screen.offline`） | 8660 额外绑局域网 IP | 服务端把本机 `10./192.168./172.16-31.` 地址加进监听列表（排除 `100.*` tailnet）；防火墙停用历史 block 规则 | `app/start-screen.ps1:96-112`、`app/offline-mode.ps1:18-46` |
| **局域网直连**（`screen.lan`） | **另开 8662 HTTPS** | 8660 仍只给回环+tailnet，这样不用停用"拒绝局域网 8660"规则 | `app/start-screen.ps1:113-115`、`app/start-screen.ps1:320-338` |
| **电脑热点** | — | WinRT `NetworkOperatorTetheringManager`（SSID 默认 `PhoneAccess-Offline`）；完全离线时 API 不可用要提前告知 | `app/hotspot-ctl.ps1:1-6`、`app/hotspot-ctl.ps1:41`、`app/hotspot-ctl.ps1:44` |

补充细节：rtc-h264 的 ICE host 候选也把**局域网 IP** 一起广播，所以离线模式 WebRTC 能直连（`app/rtc-h264/main.go:988-998`）。`sources` 侧 `stream-firewall.ps1` 单独负责"同一 Wi-Fi 串流（Sunshine）"的放行，理由是"打开整个离线模式代价太大（8660/8661 明文 HTTP 都暴露）"（`app/stream-firewall.ps1:4`）。

### 6.5 Tailscale「三件只读」诊断

三件事**全是只读**：`tailscale netcheck`（纯网络探测）、`funnel status`（只读 serve/funnel 配置）、`serve status`（只读）。不写任何 Tailscale 配置、不登录后台、不改状态。
- 缓存与失败策略（注释明确写"别改回去"）：`netcheck` 探 28 个 DERP 区域、实测 10~20 秒 → **成功结果缓存 60 秒**、同一时刻只跑一个；`funnel status` ~90ms → 缓存 30 秒；**失败一律不写永久状态**、也不缓存（10287a02 教训：能力/状态缓存 + 页面硬门禁一旦没有恢复路径就会死锁）。
- 用**人类可读**输出而不是 `--format=json`：JSON 只给数字 region id，还得自己维护 id→城市表；人类可读版 `sin: 107.2ms (Singapore)` 一次给全。代价是格式变了要跟着改 → 因此解析器要求"至少认出一样东西"才算成功（否则传 `hello world` 也会返回 `ok:true`，被单测抓到过）。
- 输出被翻译成"人话 + 可操作建议"：强制门户 / UDP 出不去→只能中继 / 对称 NAT→打洞成功率低 / 路由器没开 UPnP-NAT-PMP。
证据：`app/screen-server.mjs:5158-5229`、`app/screen-server.mjs:6424-6439`。

### 6.6 高性能模式（Moonlight / Sunshine）

定位：客户自己装 Sunshine 并配置一天是"劝退点" → 产品侧脚本把"装 MSI + 改配置文件 + 收紧防火墙到 tailnet + 配对凭据"全代劳，客户只需在手机上装 Moonlight 输 PIN。
- MSI **随包携带**（`Sunshine-Windows-AMD64-installer.msi`，33.7MB），安装器第 11 步可选；`Wait-Process -Timeout 240`，超时 `Stop-Process`。
- **已安装则不再询问、不重装**：检测顺序 = 四个常见 `sunshine.exe` 路径 → `SunshineService` 服务 → `sunshine` 进程 → 注册表 Uninstall 项（`DisplayName -match 'Sunshine'`）；`sunshine-integration.json` marker 表示"本产品已集成过"。
- 防火墙：把所有 `*Sunshine*` 规则的 `RemoteAddress` 改成 tailnet 段。
- 配置写盘必须 **UTF-8 无 BOM**（`WriteAllText(..., UTF8Encoding($false))`）——写 ASCII 会让中文名变 `????-???`（真机踩到）。
- 卸载只卸"我们装的"（看 marker）。
证据：`app/install.ps1:1903-1951`、`app/sunshine-integration.ps1:24-33`、`app/sunshine-integration.ps1:81-99`、`app/sunshine-integration.ps1:296-302`。

### 6.7 定时开关机的两个"反直觉"设计

1. **关机/休眠任务绝对不能带 `-StartWhenAvailable`**：计划点那一刻机器正睡/正关机 → 这次被跳过 → Windows 在**下次唤醒后补跑** → 表现"刚开机 6 分钟又被它睡了，我什么都没干"。现场证据：13:11 进 S3、14:00 那条被跳过、17:14 唤醒、17:20:06 补跑 `shutdown.exe /h`（事件 187 ApiCallerName 写着 `…\System32\shutdown.exe`，事件 42 睡眠原因 = Application API）。**唤醒任务仍保留** `-StartWhenAvailable`（那条链路"修过很多回"，别动）。
2. **唤醒任务只保活、不亮屏**：原来是 `cmd.exe /c exit`（醒一秒就结束 → 系统立刻按空闲策略睡回去，"7:30 醒了又睡、醒了又睡"）；现在 `SetThreadExecutionState(ES_SYSTEM_REQUIRED|ES_CONTINUOUS)` 保持 `WakeHoldMin`（30~720）分钟，**不加 `ES_DISPLAY_REQUIRED`** → "准时唤醒、屏幕不亮，等人连上或物理碰一下才亮"。
证据：`app/power-apply.ps1:308-316`、`app/power-apply.ps1:327-354`、`app/power-apply.ps1:216-246`。

### 6.8 可选组件与升级路径

`bin\ffmpeg.exe`、`bin\nvenc.exe` + 4×SharpDX、`rtc-h264\rtc-h264.exe` + `opus.dll`、Sunshine MSI 都是**"有就带上、没有就降级"**——`pack.ps1` 逐项 `Write-WarnLine` 但不停包（`app/pack.ps1:533-598`），运行时再逐级回退（原生→ffmpeg→MJPEG）。`/tailscale-install` 只认安装目录里固定的 `bin\tailscale-setup.exe`、**不接受任何参数**，由安装程序自己申请管理员（`app/screen-server.mjs:6441-6457`）。

---

## ⑦ 脆弱点

### 7.1 重启竞态（最高风险）

| 竞态 | 机理 | 证据 |
|---|---|---|
| **supervisor 重跑整个启动链** | `Restart-Service` 直接 `& powershell -File start-phone-access.ps1`，后者又会 `Start-Detached supervise.ps1`（若锁已释放）。守护被杀→重启的过程中，可能短暂出现两个启动链 | `app/supervise.ps1:147-165`、`app/start-phone-access.ps1:253-260` |
| **锁+心跳的判定窗口** | 锁被占且心跳 >3 分钟才替换；3 秒一轮 → 最坏情况"僵尸守护持有锁"最长 3 分钟无法自愈 | `app/start-phone-access.ps1:232-251` |
| **待机页 vs 真服务抢 8660** | SYSTEM 待机页与用户会话 `screen-server` 抢同一端口；靠 `app-ready.json`（须比待机页自身启动更新）+ `EADDRINUSE 不抢` 两条规则化解。任一条时序错 = 手机看到"请登录"而实际已登录 | `app/standby.mjs:7-14`、`app/standby.mjs:137-142`、`app/standby.mjs:170-179` |
| **启动链把 supervisor 拉起来之前先杀 screen-server** | `start-screen.ps1` 发现监听地址集合不符就 `Stop-Process` 所有 `screen-server.mjs` 再起，期间 8660 完全空窗（实测 5~6 秒） | `app/start-screen.ps1:222-239` |
| **安装/更新窗口** | 桌面端自更新期间 8642 本来就会断；守护若十几秒内拉起 DSH，安装器会因"程序仍在运行/文件被占用"放弃（0.2.1-rc.3 真实事故）。靠三重压制：`maintenance.flag` / 安装器进程在跑 / 刚下完包 | `app/supervise.ps1:55-62`、`app/supervise.ps1:126-146` |
| **两个自启任务各每 2 分钟跑一次** | 历史别名 `PhoneAccess Autostart` 未被清理时"约每分钟重复启动一次"。现在靠 `autostart.stamp` 70 秒去重 + 安装器扫 `run-autostart.vbs` 删重复任务 | `app/autostart.ps1:13-20`、`app/install.ps1:1649-1661` |

### 7.2 多实例

| 资源 | 单例手段 | 漏洞 |
|---|---|---|
| supervisor | `supervisor.lock` 独占句柄（`[IO.File]::Open(...,'None')`）；注释明确"不是进程名扫描——那会 race 出第二个副本" | 无 |
| `capture/audio/input` 管道 | `NamedPipeServerStream(..., maxAllowedServerInstances: 1)` | 第二个进程创建同名管道会抛异常，但**不会有人告诉用户**"有两个 capture 在跑"；`selfcheck` 用"count 应等于 1"兜（`app/selfcheck.ps1:340`、`:445`、`:698`） |
| 安装器 | `Local\PhoneAccessInstall_v1` mutex | 只在同一会话内互斥（`Local\`）；跨用户会话不互斥 |
| `screen-server.mjs` | **无**内置单例；靠 `start-screen.ps1` 的端口检查 + `Get-CimInstance` 按命令行杀 | 若两次启动并发（计划任务 + 手工双击）可能都过检查 |
| 编码器（nvenc/ffmpeg） | 由 `screen-server` 单父进程持有（`h264.proc` / `h264.killPending`）；DXGI 单消费者本身就是硬约束 | Node 重启后子进程不跟着退 → 新进程 bind 失败留下"旧版本、旧 TURN 凭据"的侧车（已在 `screen-server.mjs:2602-2604` 描述并处理） |

### 7.3 隐式契约矩阵（**本报告的核心结论**）

这个仓库没有 IDL、没有 schema、没有版本化接口。**跨进程/跨语言/跨语言的契约全部是"字符串字面量 + 位置"**，而且**大多数违反是静默的**——不抛异常、不写错误日志，只表现为"手机上没画面 / 没声音 / 点不动"这类无指向性症状。下面按契约类型列全。

#### 7.3.1 `/health`：一行纯文本，被 **6 个程序、12 处正则 + 2 处非正则判据**消费

**生产方**：`screen-server.mjs:6388-6395` —— `writeHead(frame?200:503)` + 一行 `text/plain`，字段顺序与存在性都在这一句里决定：

```
ok viewers=N jv=V(s..,p..s,c..,nat..) s264=N source=pipe|file age=S dropped=N cap=MS
in=FPS out=FPS drop10=N lag=N mode=mjpeg|raw raw=S blk=N blkage=MS uq=.. [fg=".."]
rtc={...} input={...} pv=VER
```

| 消费方 | 位置 | 抽取的字段 | 用它在干什么 |
|---|---|---|---|
| `supervise.ps1`（守护，**最要紧**） | `supervise.ps1:381` | `viewers=(\d+)` | 只有 >0 才判帧新鲜度（否则抓屏本来就该停） |
| 同上 | `supervise.ps1:382` | `"audioChunks"\s*:\s*(\d+)` | 判断"用户是否真开了声音" |
| 同上 | `supervise.ps1:383` | `"audioAge"\s*:\s*(-?[\d.]+)` | 音频管道僵死判据 |
| 同上 | `supervise.ps1:449` | `age=([0-9.]+)` | 帧龄 >10 秒 → 杀 `capture.exe` |
| 同上（存活判据） | `supervise.ps1:353-362` | 只要求"3 秒内有内容" | 连续 2 轮无响应 → 按服务卡死重启 |
| `selfcheck.ps1` | `selfcheck.ps1:158-164` `Get-HealthToken` | 通用 `(?:^|\s)NAME=([^\s]+)` | 任何 `key=value` 都靠这条正则 |
| 同上 | `selfcheck.ps1:167-175` `Get-HealthJson` | 通用 `NAME=(\{[^}]*\})` | **嵌套 JSON 里不能再有 `}`**，否则正则截断 |
| 同上 | `selfcheck.ps1:501`、`:1111-1112` | `viewers`/`age`/`out`/`in`/`mode` | 客户报告的"画面刷新"项 |
| `check-health.ps1` | `check-health.ps1:151`、`:198` | `age=`、`blkage=` | 卖家体检 |
| `audio-watchdog.ps1` | `audio-watchdog.ps1:64`、`:159-160` | `viewers=`、`rtc={"audioChunks":..,"audioAge":..}` | 音频看门狗（未接线，见 §7.6） |
| `page.mjs`（手机页） | `page.mjs:5139`、`:5601`、`:6946` | `age=`、`viewers=` | 延迟显示、"服务端已无这条流"判定 |
| `standby.mjs`（**状态码契约**） | `standby.mjs:100-103` | 不看内容，只看**必须是 503** | 待机页占 8660 时若 `/health` 回 200，supervisor 会以为"一切正常"（2026-11-11 实测踩到） |

**改一处的连带**：改字段名 → 同时改 **12 处正则**（跨 PowerShell / JS / 手机页三种语言）+ 1 处状态码语义；改字段顺序 → 只有 `Get-HealthToken` 这类通用正则和按空格切分的消费者会坏；给某字段加空格或换行 → 全线坏；把 `input={...}` 里塞进嵌套 `}` → `Get-HealthJson` 截断。
**额外的隐式契约**：同一行里 `fg=` 与 `input.foreground` **只对带密钥请求存在**（`screen-server.mjs:6371-6377`，防"不带密钥就拿到前台窗口标题"的信息泄露）。所以消费方"看到 `fg` 为空"既可能是"没有前台窗口"也可能是"没带密钥"——两者不可区分。

#### 7.3.2 命名管道：名字跨语言硬编码，两侧都写死

| 管道 | 硬编码位置（**至少 3 处**） | 改了的后果 |
|---|---|---|
| `dsh-screen-frames` | `start-screen.ps1:212`（死代码）、`start-screen.ps1:215`（真调用）、`screen-server.mjs:4832`（`process.env.SCREEN_PIPE` 可覆盖，但无人设） | 页面永久空白；`capture.exe` 转去写文件，`screen-server` 一直 `file` 模式兜底 → `supervise` 的帧龄判断失灵 |
| `dsh-audio` | `start-screen.ps1:132`、`audio.mjs:43`、`audio-watchdog.ps1:89`（用 `-match 'dsh-audio$'` 反查管道存在性） | 无声音 + `disconnected (EPERM/ETIMEDOUT)` 每秒刷屏 |
| `dsh-input` | `start-screen.ps1:190`、`install-elevated-input.ps1:114`（作为位置参数传入）、`input.mjs:4` | "能看不能点"；`input.cs` 会退到默认 `pa-input`（§8-6），那条管道没人连 |
| `dsh-screen-h264s2-<9801>` | `screen-server.mjs:2897` 一处生成、两处使用（Node `listen` + ffmpeg `file:` 参数） | 第二路永久无帧；**且名字内嵌端口号**，改 `ports`/`rtc264.port` 会让旧 ffmpeg 的参数失配（同一进程内自洽，跨重启不自洽） |

**为什么这类违反"静默"**：`NamedPipeServerStream` 创建/连接失败只写各自的 log（`capture.cs:102` 写 `pipe-diag.log`、`audio.cs:827-831` 写 `audio.log`、`input.cs:723` 写 `input.log`），**没有一个统一的地方汇总**，且 `pipe-diag.log` 落在 `AppContext.BaseDirectory`（就写在安装目录里），很容易没人看。

#### 7.3.3 位置参数：`capture.exe` 9 个、`nvenc.exe` 15 个，且**同一个位置承担多义**

| 程序 | 位置参数 | 证据 | 脆弱点 |
|---|---|---|---|
| `capture.exe` | **9 个**（`[0]outFile [1]width [2]intervalMs [3]logFile [4]quality [5]viewersFile [6]pipeName [7]intervalFile [8]modeFile`） | `capture.cs:1073-1081`；调用 `start-screen.ps1:215` | 只能**追加在末尾**；中间插入一位 → 画面尺寸/质量/管道名全部错位，**不报错**（`int.Parse` 只在非数字时抛） |
| `audio.exe` | 2 个（pipeName、logFile），默认 `pa-audio` | `audio.cs:692-695` | 少传第 1 个 = 静默监听一个没人连的管道 |
| `input.exe` | 2 个（pipeName、logFile），默认 `pa-input` | `input.cs:732-733` | 同上 |
| `nvenc.exe` | `[0]ws [1]W1 [2]H1 [3]seconds [4]fps1 [5]kbps1 [6]codec [7]vbr\|cbr [8]ws [9]dual [10]W2 [11]H2 [12]fps2 [13]kbps2 [14]codec2` = **15 个位置** | `nvenc-dual.cs:1059-1089` | **`args[8]` 一职三任**：`"ws"`=走 WS 协议、`"tun<N>"`=隔离测试调参、`"t4"`=改用 4 函数指针表（`nvenc-dual.cs:1018`）。写错一个字符串 = **不报错但走完全不同的代码路径** |
| `rtc-h264.exe` | **具名 flag**（`-port`/`-tcp`/`-turn-port`/…） | `rtc-h264/main.go:947-959` | 唯一"安全"的一个；但 `-tcp` 的值 `127.0.0.1:<port>` 是**字符串拼的**，端口变了要同步 `screen-server.mjs:2691` |

#### 7.3.4 任务名 / 防火墙规则名 / 进程名：靠字符串在系统里"认领"自己的东西

| 契约 | 生产（注册） | 消费（认领/清理） | 改了的后果 |
|---|---|---|---|
| `DSH Phone Access` | `install.ps1:1624`、`:1645` | `check-health.ps1:44`、`:48`、`selfcheck.ps1:387`、`:397`、`install.ps1:318`、`:469`、`:648`、`:1643` | 自检误报"任务不存在 → 重启后手机连不上"；安装器无法清理旧任务 → 重复注册 |
| `DSH Input Injector` | `install-elevated-input.ps1:45`、`:121` | `start-screen.ps1:153`、`:156`、`supervise.ps1:412`、`:463`、`:466`、`install.ps1:320`、`:1733`、`selfcheck.ps1:675`、`:1129`、`check-health.ps1:120` | 提权注入静默失效；`start-screen.ps1:159` 的"任务是否指向 Program Files"判定同时失效 → 降级为普通权限且只在提示里说一句 |
| `LightScreen Standby` | `standby-task.ps1:32`、`:122` | 仅 `standby-task.ps1:131`/`:133`；`uninstall.ps1` **未列**、`selfcheck.ps1` **无 check 项** | 卸载残留 SYSTEM 任务（无人登录时仍会占 8660）；坏掉也没人报 |
| `轻屏-电源-*`（前缀） | `power-apply.ps1:18`、`:306`、`:328` | `power-apply.ps1:367`、`:379`（用 `Get-ScheduledTask -TaskName ($PREFIX+'*')` 删多余任务） | 改名 = 旧任务**永不清理** → "暂停后到点照样休眠" |
| 防火墙规则名 | `install.ps1:762`/`:771-772` 产出 `PhoneAccess 轻屏 : 只允许 Tailscale <port>` / `... : 拒绝局域网 <port>` | `harden-firewall.ps1:37`/`:44`/`:60-65`、`lan-firewall.ps1:47`/`:61`、`offline-firewall.ps1:28-29`/`:111-122`、`uninstall.ps1:189`（`-like 'PhoneAccess*'`） | ①规则删不掉 → 装了旧的 block 规则 → 离线模式 8660 一直超时（真实事故，`offline-firewall.ps1:8-9`）②`轻屏 : 离线模式...` **不匹配** `PhoneAccess*` → 卸载残留、重装后"局域网还能进" |
| 进程名/命令行正则 | 各启动脚本 | `stop-phone-access.ps1:9-25`（`-File\s+\S+supervise\.ps1`、`tunnel-proxy\.mjs`、`screen-server\.mjs`、`--profile web.*8642`）、`start-screen.ps1:227-229`、`uninstall.ps1:153-156`、`standby-task.ps1:141-143`、`sync-profile.ps1:42` | 脚本/文件改名 → 停不掉、杀不干净；匹配过宽 → 误杀（`uninstall.ps1:154-156` 已因此从"按进程名"改成"按 exe 所在目录"） |

#### 7.3.5 控制面文件：文件名是接口，内容是"自己发明的小格式"

| 文件 | 写方 | 读方 | 格式契约 | 失效表现 |
|---|---|---|---|---|
| `viewers.count` | `screen-server.mjs`（`supervise.ps1:432` 也读） | `capture.cs:207-219`、`supervise.ps1:432` | 纯十进制整数 | 读不到=1（当作有人看）→ 无人观看时狂抓屏；`supervise` 读错→误判"有人在看" |
| `capture.interval` | `screen-server.mjs:4760-4763`（值域 `CAP_LEVELS=[33,45,60,80,110]`） | `capture.cs:193-205` | 纯整数毫秒，**300ms 缓存** | 值非法 → `capValue` 保持旧值；文件被删 → 退回 `intervalMs` |
| `capture.mode` | `screen-server.mjs:4745-4746` | `capture.cs:354-377` | **四行 `k=v`**：`mode=` `monitor=` `window=` `width=`；解析失败=保留旧值 | `width` **就是真实输出宽度**（写小了画面真变小，`screen-server.mjs:4741-4744`） |
| `raise-window.txt` | `capture.cs:313`（hwnd 十六进制） | `screen-server.mjs:4724-4736`（2 秒轮询，读完即删） | 大写十六进制字符串 | 窗口名/格式不符 → `parseInt(raw,16)`=NaN → 静默不抬窗 |
| `privacy.stop` / `privacy.beat` / `privacy.hook` | `screen-server.mjs:3733-3753` | `lock-screen.ps1`（StopFile/BeatFile/HookFile 三个参数） | `stop`=存在即退；`beat`=毫秒时间戳；`hook`=内容必须是 `ok` | 防窥屏撤不掉（把客户锁在电脑外）或立刻自退 |
| `app-ready.json` | `screen-server`（Sentinel 路径由 `standby-task.ps1:111` 传入） | `standby.mjs:170-179`（500ms 轮询） | 必须**比待机页自身启动时间更新** | 待机页不退出 → 真服务 `EADDRINUSE` → 手机看到"请登录"而实际已登录 |
| `supervisor.lock` / `supervisor.heartbeat` | `supervise.ps1:169`/`:204` | `start-phone-access.ps1:232-251`、`selfcheck.ps1:428-435` | 锁=独占句柄（内容无关）；心跳=ISO 时间字符串（`-Format o`） | 心跳解析失败 → 3 分钟后误判僵死替换；锁语义改成"看文件在不在" → 静默出现两个守护 |
| `elevated.enabled` | `install-elevated-input.ps1:126` | `start-screen.ps1:141-159`（**实际不看 marker，只看任务 Actions[0].Execute**）、`install.ps1:1736`、`selfcheck.ps1:662-687` | 内容=时间字符串（无实际用途） | 三处判据不一致：改 marker 位置不会让 `start-screen` 改变行为（§8 疑点） |
| `screen-backlight.state.json` / `screen-sleep.state.json` | `screen-server.mjs:3116-3125` | `screen-server.mjs:3109-3127` | `{saved,off,at}` / `{on,at}` | 状态丢失 → 恢复亮度用默认 80；息屏"重启即失效" |
| `sunshine-integration.json` | `sunshine-integration.ps1:427` | `install.ps1:1918`/`:1946`、`uninstall.ps1:229-246` | marker（内容无关紧要） | 无 marker → 每次升级都重装 MSI |

#### 7.3.6 「改一处要连带改几处」速查表（**给改造/重命名时用**）

| 如果你要改… | 必须同时改 | 处数 | 漏改的第一症状 |
|---|---|---|---|
| 某个管道名 | 生产方 C#/JS + 消费方 JS/PS1 + 所有 `-match 'dsh-xxx$'` 反查逻辑 | **3~4** | "没画面/没声音/点不动"，无异常日志 |
| `/health` 任一字段名或顺序 | `supervise.ps1`×4 正则、`selfcheck.ps1` 2 个通用解析器 + 2 处消费、`check-health.ps1`×2、`audio-watchdog.ps1`×2、`page.mjs`×3、`standby.mjs` 状态码 | **11+** | 守护自愈全部静默失效（帧卡死/音频僵死/注入器僵死都不再自愈） |
| 任一计划任务名 | 注册方 + `Get-ScheduledTask` 全部消费点 + `uninstall.ps1` 清理表 + `selfcheck.ps1` 的 check 注册 + `check-health.ps1` | **6~11** | 自检报"任务不存在"，但服务当下还能用 → 重启后才断 |
| 任一防火墙规则名/前缀 | `install.ps1` 建、`harden/lan/stream/offline-firewall` 增删、`offline-firewall` 的停用匹配、`uninstall.ps1` 的 `-like` 清理 | **5~6** | 安全回归（局域网可进）或可用性回归（8660 超时） |
| `capture.exe` 加/删参数 | `capture.cs` 解析 + `start-screen.ps1` **两处**命令行字符串（`:212` 死代码 + `:215` 活代码） | **3** | 参数错位 → 尺寸/质量/管道名错乱，不报错 |
| 端口（`ports.*`） | `product.config.json` + `product-config.ps1` 白名单（缺一行就读不到）+ 防火墙规则 + `screen-server.mjs` 里由端口派生的 `S2_*`/`AUDIO_PORT`/`h264s2` 管道名 + `audio-watchdog.ps1:44` 硬编码 + `standby-task.ps1` 默认值 | **6+** | 服务起来了但没人连得上；或第二路/音频永久不通 |
| `unlockOnWake` 开关语义 | `product-config.ps1:150-155` + `power-apply.ps1:253-272` + `unlock-on-wake.ps1` + `mark-release.ps1`（发布版强制 false） | **4** | 自用版功能泄进发布版（安全回归） |
| 任一 `.ps1` 文本（哪怕只改注释） | 保存时**必须保住 UTF-8 BOM** | 每次 | PS 5.1 按 ANSI 读 → 中文乱码 → **整脚本语法报错**（`pack.ps1:306-333`、`pack.ps1:859-873` 两道守卫拦下） |
| `.mjs` / `.json` | **必须无 BOM** | 每次 | Node `JSON.parse` 失败 / 模块加载异常 |
| 注入器所在目录 | `install-elevated-input.ps1` 两个目录常量 + `install.ps1` Defender 排除列表 + `install.ps1:1726-1734` 成功判据 + `uninstall.ps1:269-271` 清理 + `start-screen.ps1:159` 判定 | **5** | 提权链断裂（UIPI 挡回注入）或留下"用户可写的提权 exe"（安全） |
| `app\bin\` 新增一个原生工具 | `pack.ps1` 必需清单 + `pack.ps1` 可选组件段 + `install.ps1` Defender 排除 + `uninstall.ps1` 清理 + `screen-server.mjs` 的 `fileExists()` 判定与回退分支 | **5** | 客户机上静默降级（功能没坏但"没生效"） |

### 7.4 端口/路径硬编码残留（已参数化但仍有漏网）

| 残留 | 位置 | 影响 |
|---|---|---|
| tailscale.exe 绝对路径 | `stop-phone-access.ps1:3` | 非默认安装路径机器：`serve --http=80 off` 静默失败，tailnet 入口残留 |
| `%LOCALAPPDATA%\PhoneAccess` | `audio-watchdog.ps1:40` | 自定义 `installDir` 的机器看门狗读不到任何日志/健康 |
| `http://127.0.0.1:8660/health` | `audio-watchdog.ps1:44` | 改 `ports.screen` 后失效 |
| `$screenPort = 8660` 兜底 | `install.ps1:1765`、`uninstall.ps1:45`、`standby-task.ps1:46`、`offline-mode.ps1:9` | 配置读失败时退回默认，与真实配置不一致 |
| `$dshServePort = 8443` | `start-phone-access.ps1:188` | 需配置覆盖才改（`dshServePort`） |
| `S2_MAX_W=2560 / S2_MAX_FPS=120 / S2_PIXEL_BUDGET=8e8` | `screen-server.mjs:2867-2871` | 4K/多显示器机器上第二路被硬压 |
| `memLimitMB = 4500` | `supervise.ps1:53` | 对 16GB 机器偏大（旧文档已提过） |
| 构建机绝对路径 | `rtc-h264/main.go:13-19`（`-trimpath` 约束） | 不加就泄漏 `D:/download/办共/...` 上千处 |
| `nvpreset-spike.exe`、`rtc-h264-*.exe`×4、`capture.cs.bak-*`、`nvenc.cs.bak-*`、`page.mjs.bak-*`、`supervise.ps1.bak-*`、`product-config.ps1.bak` | `app\` 根目录与 `app\rtc-h264\` | 源码目录里混着 ~65MB 历史二进制与多个 `.bak`；打包靠**白名单**才没带出去（`pack.ps1:100-257`），一旦有人改成"复制整个目录"就会全带出去 |

### 7.5 BOM / 编码约束（三个坑，已被两道守卫拦住）

| 类型 | 规则 | 违反后果 | 守卫 |
|---|---|---|---|
| `.ps1` | **必须 UTF-8 with BOM** | PS 5.1 按 ANSI 解析 → 中文注释变乱码 → **直接语法报错**（整脚本不执行） | `pack.ps1:306-333`（打包前）、`pack.ps1:859-873`（再次）、`install.ps1:17`（人工约定） |
| `.cmd` | 必须纯 ASCII | 中文路径/乱码 | `pack.ps1:326-331` |
| `.mjs` / `.json` | **必须无 BOM** | Node 把 BOM 当非法字符（`JSON.parse` 失败） | `pack.ps1:329`、`licence-state.ps1:15` |
| 写配置/状态文件 | 一律 `UTF8Encoding($false)` | Node 读不了；或写 ASCII 让中文名变 `????` | `offline-mode.ps1:24`、`sunshine-integration.ps1:301-302`、`power-apply.ps1:409` |
| 读配置/状态 | 有的地方要 `.replace(/^\uFEFF/,'')` 兜 BOM | — | `screen-server.mjs:3111`、`screen-server.mjs:3127` |
| 控制台 | 每个入口都有 `[Console]::OutputEncoding = UTF8Encoding($false)` | 中文提示乱码 | `install.ps1:42`、`selfcheck.ps1:37`、`supervise.ps1`（无，靠 `Out-File -Encoding utf8`） |

### 7.6 其它已确认的脆弱点

1. **`audio-watchdog.ps1` 是"孤岛"**：逻辑完整（三判据 + 反误杀 + cooldown）、被打进包，但**没有任何计划任务或脚本调用它**；实际生效的是 `supervise.ps1` 里另写的一套 `$audioStaleRounds`（`app/supervise.ps1:380-397`）。两套判据不一致（3 秒 vs 陈旧阈值、20 行 disconnected vs age），维护时容易只改一处。
2. **`capture.interval` 是全局的**：多设备同时观看时降档会互相影响（同一文件、同一 `capLevel`）。
3. **`capture.mode` 里的 `width` 会被当成真实输出宽度**（`capture.cs` 的 `wantW = ctlWidth>0 ? ctlWidth : targetWidth`），服务端写小了画面就真的变小——注释记着"`width` 长期是 1440 值得追"（`app/screen-server.mjs:4741-4746`）。
4. **`/sources` 曾经同步阻塞事件循环**：页面每 2 秒轮询，`sources.exe` 枚举到卡死程序能跑几秒 → 整个 Node 停摆 → 音频写超时丢 586KB PCM + 视频断帧 + 侧车每 30 秒 `pc-closed`。现改为异步 + 后台刷新（`app/screen-server.mjs:4691-4722`）。
5. **`EADDRINUSE` 语义被复用**：待机页把"端口在听"当成"真服务已起"而退出；若端口被**第三方**占用，待机页也会退出 → 无人登录时手机看到"连不上"而不是"请登录"（`app/standby.mjs:137-142`、`:150`）。
6. **`-File` 退出码不可信**：`powershell -File` 只有脚本显式 `exit N` 才回传，运行时报错仍是 0 → 安装器第 8 步**以 marker + 任务路径为成功判据**，退出码只作参考（`app/install.ps1:1703-1704`、`:1736`）。
7. **`Stop-ScheduledTask` 可能没权限**：supervisor 若以普通权限运行，停不掉 High 注入器任务；历史实现用 `-ErrorAction SilentlyContinue` 导致自愈永久静默失败，现在必须留痕（`app/supervise.ps1:461-467`）。

---

## ⑧ 未确认疑点 / 与旧文档的冲突

> 以下为**代码与旧文档不一致**或**代码本身存在但不便静态判定**之处，按"证据强度"排序。

| # | 疑点 | 代码证据 | 说明 |
|---|---|---|---|
| 1 | **`docs/架构盘点.md` §3.2 说注入器任务指向 `%LOCALAPPDATA%\DshInput\input.exe`** | 现实现指向 `%ProgramFiles%\PhoneAccessInput\input.exe`（`app/install-elevated-input.ps1:114`），且 `%LOCALAPPDATA%` 那份在新进程确认 `integrity=high` 后会被**主动删除**（`:144-150`） | **冲突，以代码为准**：旧文档描述的是第一轮加固前的形态 |
| 2 | **`docs/架构盘点.md` §4 说"需要一个 LAN IPv4，否则 `exit 1`"** | 现在已删掉 LAN 依赖：取不到 tailnet IP 时"先只绑 `127.0.0.1`，守护拿到 tailnet 地址后自动重启绑定"（`app/start-screen.ps1:78-89`） | **冲突，以代码为准**：有线上网机器不再整链不启动（旧文档 §8-11 那条风险已修） |
| 3 | **`docs/架构盘点.md` §4 说"三扇门含 LAN 门（`<LAN>:8642`）"** | 现在只有两扇：`127.0.0.1:8650` 与 `<tailnetIP>:8642`；LAN 门 2026-10-31 已移除（`app/start-phone-access.ps1:168`、`:100-101`） | **冲突，以代码为准** |
| 4 | **`docs/架构盘点.md` §3.1 列 `capture.exe ... 2560 40 ... 62`** | 现参数是 `<geo.Width> 33 ... 70`（帧间隔 40→33、质量 62→70、宽度按显示器推导） | 数值过时，机制一致 |
| 5 | `audio.cs` 默认管道名是 `pa-audio`，生产传 `dsh-audio` | `app/audio.cs:692`、`app/start-screen.ps1:132` | **不是 bug**，但意味着"不带参数直接跑 audio.exe"会得到一个没人连的管道——排查时容易误判"音频服务正常" |
| 6 | `input.cs` 默认 `pa-input`，生产传 `dsh-input` | `app/input.cs:732`、`app/start-screen.ps1:190` | 同上 |
| 7 | `nvenc.cs`（55178B）与 `nvenc-dual.cs`（67486B）**同时存在**，`bin\nvenc.exe` 只有一份 | `app/nvenc.cs:11-12`（落盘 spike 用法）vs `app/nvenc-dual.cs:13-24`（stdout WS 协议） | 需确认编译脚本用的是哪个。`release-tools/build-nvenc.ps1`、`release-tools/patch-pack-nvenc.cjs` 存在，但本次未读——**建议下一位调研员核对**（若非 `nvenc-dual.cs`，两路/换档能力会与配置不符） |
| 8 | `nvpreset-spike.exe` 在 `bin\` 里但不进包 | `app/pack.ps1:551-572` 只复制 `nvenc.exe` + SharpDX | 无害，但"源码目录 ≠ 发布内容"又多一处 |
| 9 | `ports.record=8780` 无任何代码 | `app/PARAMETERIZATION.md:27`、`:283`（自陈"录屏模块在本目录外，暂无代码"） | 配置位预留；自检里仍会把 8780 打印进报告（`app/selfcheck.ps1:1060`），会让人以为有录屏功能 |
| 10 | `screen.h264.wt`（WebTransport, 8444, 带 hash）`enabled:false` | `app/wt/wt-server.mjs` 存在 + `wt/node_modules`（含 quiche 原生模块） | 未启用的实验通路；`wt/node_modules` 体积不小，是否该进包需确认 |
| 11 | `supervise.ps1:18-20` 注释说"supervisor 由安装器以提权方式拉起时，普通权限进程根本杀不掉（实测 Access denied）" | 但 `install.ps1:1771-1775` 用 `start-phone-access.ps1` 启动；`start-phone-access` 里 `Start-Detached` 继承**当前进程**完整性 | 若安装器已提权，则 supervisor 是 High——这与"计划任务 Limited"不是同一路径。**本次未实测哪条路径生效**；影响是"改 `enableDsh` 需不需要重启守护"的结论。建议下一位用 `Get-Process`/`whoami /groups` 在真机确认 |
| 12 | `install.ps1` 第 7 步注册任务是 `RunLevel=Limited`，但同一步的注释说"每 2 分钟自动恢复" | 任务动作是 `wscript run-autostart.vbs` → `powershell autostart.ps1`（**均不请求提权**） | 一致；但意味着**网关/防火墙类操作无法每 2 分钟兜底**（那需要管理员），只有"起进程"能兜 |
| 13 | `uninstall.ps1:189` 用 `DisplayName -like 'PhoneAccess*'` 删防火墙规则 | `install.ps1:762` 的规则名是 `PhoneAccess 轻屏 : ...`（命中）；但 `offline-firewall.ps1` 用的是 `轻屏 : 离线模式...`（**不命中**） | 卸载可能残留离线模式规则 → 重装后"局域网还能进"的安全回归。**建议核对** |
| 14 | `supervise.ps1` 与 `start-phone-access.ps1` 都把 `start-screen.ps1` 当唯一画面入口 | `start-screen.ps1` 里 `$capCmd`（`:212`）是自陈的死代码，活的只有 `Start-Detached`（`:215`） | 死代码里含 `2560`/`70` 等魔数，`grep` 到容易抄错——注释已警告 |
| 15 | 待机页 SYSTEM 任务与 `screen-server` 抢 8660 的**真实时序** | `standby.mjs` 用"`app-ready.json` 比自身启动更新" + "`EADDRINUSE` 就退" | 代码逻辑自洽，但"两个进程同时 bind 的毫秒级窗口"无法静态结论；建议真机做一次"重启后 10 秒内开始连"的压测 |
| 16 | **`elevated.enabled` 这个 marker 有 3 套不同判据** | ①`start-screen.ps1:155-159` **完全不看 marker**，只看"计划任务 Action[0].Execute 是否落在 `%ProgramFiles%\PhoneAccessInput`"②`install.ps1:1736` 要求 `rc==0` **且** marker 存在 **且** 任务路径对 ③`selfcheck.ps1:662-687` 只看 marker + 目录 | 三处口径不一致 → 删掉 marker 不会让 `start-screen` 改变行为（它不读），但会让 `selfcheck` 报"没开启高权限"、让安装器判失败。**同一事实三个判据，是 §7.3 那类问题的典型样本** |
| 17 | `/health` 探测用的是 **tailnet IP 优先**，但 8660 在 Tailscale 未就绪时**只绑了 127.0.0.1** | 探测串见 `supervise.ps1:356`/`:421`/`:438`（`http://${screenIp}:${screenPort}/health`）；而 `start-screen.ps1:83-89` 在拿不到 tailnet IP 时只绑回环 | 这是**已知**的失效路径（`supervise.ps1:180`、`:444` 都留了告警），但告警只是"写日志"，判据仍会退回看 `screen-latest.jpg`——而管道模式下那个文件不更新 → 帧卡死不会被发现。建议真机断网验证一次"Tailscale 掉线时守护还看不看得见画面" |
| 18 | `release-tools\` 下的编译脚本本次**未读**（`build-nvenc.ps1`、`patch-pack-nvenc.cjs`） | 存在性已确认（`release-tools/` 目录实测） | 影响 §8-7 的结论强度：`bin\nvenc.exe`（36864B）到底来自 `nvenc.cs` 还是 `nvenc-dual.cs`，本报告只能从**行为**（两路 init JSON、stdin 换档）反推是后者。若要 100% 确认需读这两个脚本 |

---

### 附：本次调研用到的只读复核命令（不改变任何状态）

```powershell
# 谁在听、谁拉起（只读）
Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 8642,8650,8660,8662,9801,9901,3478 |
  Select-Object LocalAddress,LocalPort,OwningProcess

# 计划任务（只读）
Get-ScheduledTask -TaskName 'DSH Phone Access','DSH Input Injector','LightScreen Standby' |
  Select-Object TaskName,State,@{n='RunLevel';e={$_.Principal.RunLevel}}

# 画面服务自身状态（本机自连免密钥）
curl.exe -s http://127.0.0.1:8660/health

# 管道是否存在（只读）
[System.IO.Directory]::GetFiles('\\.\pipe\') | Where-Object { $_ -match 'dsh-' }
```

> ⚠️ 以上命令**本次调研中均未执行**（任务要求纯静态分析）；仅列出供真机复核时使用。
