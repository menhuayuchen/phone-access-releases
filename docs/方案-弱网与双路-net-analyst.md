# 方案：免管理员弱网复现台 + HEVC/H.264 双路混合压测

> **2026-11-13 17:0x 落地进展（本文件是方案；落地状态看这一段）**
>
> 方案 A 的**注入层已实现并验证**，不需要管理员、不碰生产：
>
> - 新增 `app/rtc-h264/netem.go`，用 **build tag `//go:build netem`** 隔离：
>   `go build .` **不含**它（实测默认构建 16,299,008 B，与基线一致，生产二进制零变化）；
>   `go build -tags netem .` 才编进去（16,415,744 B）。
> - 做法：`SettingEngine.SetICEUDPMux(webrtc.NewICEUDPMux(logger, wrapper))`，wrapper 实现 `net.PacketConn`，
>   入向丢包 + 按 `due` 排程延迟 + 抖动；配置 JSON **每 2 秒重读**，换档不用重启；内置护栏拒绝 9800/9801/9811。
> - 单元测试 `app/rtc-h264/netem_test.go`（`go test -tags netem -run TestNetem .`）实测通过：
>   30% 丢包 → 收到 **70.5%**；80ms 延迟 → 实测 **80.4ms**；关闭开关 → **0.0ms 透传**。
> - 隔离实例跑通：`-port 9813 -turn-port 0` + ICE UDP **9814**，`/health` 正常，日志确认换档生效。
>   产物在 `.p1-avsync/netlab/`（已 gitignore）。
>
> **踩坑**：`netem.json` **不能带 BOM**——PS 5.1 的 `Set-Content -Encoding UTF8` 会写 BOM，
> Go 的 `json.Unmarshal` 报 `invalid character 'ï'`，注入会静默退回关闭。
> 写 JSON 用 `[IO.File]::WriteAllText(p, json, (New-Object System.Text.UTF8Encoding($false)))`。
>
> **还差一步**：需要客户端连到 9813 才算"测出产品在丢包/抖动下的行为"。
> 侧车自带 `/` 测试页（`<video>` + `?codec=`）但要有帧源（`-tcp` 或 `-loop`）；
> 或按本文的"测试副本"另起一套 Node（独立端口）。
> **在此之前，弱网对产品的影响还没有实测数据，不要当结论。**
>
> **2026-11-13 17:1x 试过的两条帧源路，都不通，原因记在这：**
> 1. 合成源（ffmpeg lavfi `testsrc2` + libx264）——**不行**：生产 ffmpeg 是精简版，
>    只有 `h264_nvenc/hevc_nvenc/h264_mf`，**没有 lavfi 过滤器、没有 libx264**。
> 2. `app/rtc-h264/feed-live.cjs`（产品 /ws-h264 → 侧车 TCP 帧输入，本来就是为此写的）——**当前不行**：
>    `avcc()` 只解析 avcC（H.264），产品实际输出 HEVC 的 hvcC，结果 `pre` 永远为 null，
>    日志表现为 `frames=0 keys=0 skipped=NNN` 一路涨。
>    而"把产品切 H.264"也不通：`set-prod-codec.mjs h264` 只改 `product.config.json`，
>    **运行中的服务仍报 hevc**（配置在启动时读入），要生效又是**管理员重启**。
>    （已把 config 改回 hevc 并核对，运行中=hevc、capable=true。）
>
> **2026-11-13 17:2x 再进一步：连 hvcC 都拿不到，这条路彻底堵死。**
> 读码确认 `h264SendInit()`（`screen-server.mjs:582-597`）消息 type 恒为 `'h264-init'`，
> `description` 取 `ii.hvcC || ii.avcC`。但 HEVC 会话实测 `description` 是**空字符串**
> （feeder 日志 `frames=0 keys=0 skipped` 一路涨，正是卡在 `if (!desc)` 这一分支），
> 也就是**初始化信息里根本没有 VPS/SPS/PPS**；侧车那边是靠 Node 在 `/offer` 的 JSON body 里
> 另传 `h265Fmtp(opts)`（sprop-vps/sps/pps）来补的，不在这条 WS 上。
> 所以"从产品 WS 抓帧喂弱网台"需要同时拿到 hvcC——那属于 Node 侧改动（又回到要管理员重启）。
> **真正不需要权限的解法**：侧车测试页自己发 offer 时带上 sprop（它支持 `/offer` 的 JSON body），
> 再由 feeder 只喂纯帧数据；或干脆让弱网台走"测试副本 Node"（独立端口，能自己产出 hvcC）。
>
> **下一轮最省事的路**（纯仓库改动、不需重启）：给 `feed-live.cjs` 加 **hvcC→annexb** 解析
> （hvcC 结构：offset 22 起 numOfArrays，每个 array = 1 字节类型 + 2 字节数量 + 2 字节长度 + NAL，
> 取 VPS/SPS/PPS 拼成 `00 00 00 01` 前缀），测试页用 `?codec=hevc`，就能把**生产同款 HEVC 帧**
> 喂进弱网台，不需要碰生产配置。


- 作者：net-analyst（只读分析，未改任何生产文件、未启动/重启任何服务、未开浏览器页）
- 时间：2026-11-13 16:40~17:0x（Asia/Shanghai）
- 仓库：`D:\download\办共\phone-access-product`，HEAD `ca7362ac`，工作区 `app/page.mjs`、`app/screen-server.mjs` 有未提交改动（本次分析按工作区现状读码）
- 生产快照（只读核对）：`%LOCALAPPDATA%\PhoneAccess\product.config.json` → screen=8660；`h264.rtc264` port=9801 / feedPort=9900 / turnPort=3478 / enabled=true；`h264.codec=hevc`，生效 1920x1200@90 20000kbps（`h264-quality.state.json`），侧车 0.6.0。

**TL;DR**

1. 推荐**方案 A**：把侧车源码复制到 `.p1-avsync\netlab\`，加一个只存在于测试二进制的 `netem.go`（~150 行），在 **UDP 层**（`SettingEngine.SetICEUDPMux` + 包装 `net.DPacketConn`）注入丢包/延迟/抖动/限速；产物 `rtc-h264-netem.exe` 跑 **9813（HTTP）+9814（ICE UDP）**，`-turn-port 0`，参数每次 `/offer` 从 `netem.json` 重读 → 换档只刷新页面、不重启服务。
2. 隔离用**机制**保证而不靠自觉：二进制内置互锁（拒绝 9800/9801/9811 与 turn-port 3478）、端口/目录全避开生产、`node_modules` 走 junction、`fill .p1-avsync/` 本来就在 `.gitignore`。
3. 测试矩阵：**丢包 1/3/8% × 路径 (RTT80/±20, RTT150/±60, RTT300/±60)** 共 9 格 + 2 格基线；每格 90s（20s 预热 + 60s 采样 + 10s 收尾），5s 采样；判定以产品自身守卫为线（停摆=0、雪崩=0、PLI 上限、lost/NACK 恢复率、buf 无单调增长、音画残差 ≤50ms）。
4. 双路：**能**一路 HEVC 一路 H.264，但**必须两个侧车进程**——主侧车（HEVC，`newHEVCAPI` 每次 offer 复制 codec 表只注册 H265+Opus）＋第二路侧车 `S2_PORT=RTC264_PORT+10`（H.264，硬编码）。触发点是 `s2PickStream()` 的 `codec-fallback` 分支，不是页面随便选。
5. 最危险并发项不是 PLI，而是 **AUTOQ 越权改共享主路码率并重启 ffmpeg**（`autoqApply` 不带 client，绕过 `/h264-quality` 的"仅主人可改"守卫）——双路并发时弱网那路会把另一路拖断，必须在本机先复现。

---

## 0. 先纠正几条交接口径（读码 + 实测）

| 交接说法 | 实测/代码 | 依据 |
|---|---|---|
| 当前 sessions=0 | **实测 1 路 HEVC 在线**（16:41，`hevcSessions=1`，sid `f425e8902d6c`，framesIn=23879，gapMarks=0，dropped=0，avSkewMs=-7）。跑实验编码器前必须重查 | `GET 127.0.0.1:9801/health` |
| "1200ms 停摆阈值" | 停摆阈值是 **1000ms**；**2500ms 是雪崩**看门狗；1200ms 是"重建接收端"的延时 | `app/page.mjs:1665`、`:1692`、`:2851` |
| "AUTOQ 只降不升" | 有升档分支（连续 5 个 4s 窗口丢包<0.5% 且 RTT<150ms）；但**每次升/降都会 kill+重启 ffmpeg** | `app/page.mjs:2216-2217`、`app/screen-server.mjs:7148` |
| "独立测试二进制跑 9811" | **9811 是生产第二路侧车端口**（`RTC264_PORT+10`）；旧 `.p1-avsync/setup.cjs` 默认 9811 现在会撞生产 | `app/screen-server.mjs:1851-1853`、`.p1-avsync/setup.cjs:112-113` |
| "服务端 ht 参数决定 codec" | 没有 `ht`。codec 走页面 `?codec=` → Node `wantCodec` → `/offer` JSON body（HEVC 带 sprop）→ 侧车 | `app/page.mjs:2332`、`app/screen-server.mjs:6400-6405`、`app/rtc-h264/main.go:598-614` |
| 侧车有丢包/抖动开关 | **没有**。现有 flag 只有 port/host/fps/loop/tcp/audio/audio-delay/audio-align/turn-port/turn-ip/log | `app/rtc-h264/main.go:947-958` |

---

## 1. Q1 弱网复现台（免管理员、不碰 8660/9801）

### 1.1 约束与已排除方案

硬约束：当前进程非管理员；不得修改/重启生产；不得占用 8660 / 9801 / 9900 / 9902 / 3478 / 9811 / 9910 / 9912。

| 方案 | 为什么排除 |
|---|---|
| Clumsy / WinDivert | 需安装内核驱动 = 管理员。交接文档 §4.3 已确认（`docs/会话交接-2026-11-13-软件端与HEVC.md:80-81`） |
| `netsh`/`Set-NetQosPolicy`/`New-NetFirewallRule` | 管理员 |
| NetLimiter / 专业 WAN 模拟器 | 需装服务/驱动，且会全局影响生产链路 |
| 路由器侧限速 | 需要改外部设备，且只能整机限速、做不了逐包抖动；不属于本机可控 |
| Tailscale 自带整形 | 无此能力（DERP 只能换路径，不能注丢包） |
| 只改页面（`?rtc264=relay` 走内置 TURN） | 只能"换路径"，不能注参数；且 TURN 的 relayed 地址绕开任何端口代理（见 1.3 末尾），无法当注入点 |

结论：注入点只能落在**侧车自己**（方案 A）或**侧车与浏览器之间的用户态 UDP 链路**（方案 B）。

### 1.2 方案 A（推荐）：侧车测试二进制 netem（UDP 层注入）

#### 为什么必须做在 UDP 层，而不是 `pump()` 里丢包

侧车的发帧路径是 `session.pump()` → `track.WriteRTP(pkt)`（`app/rtc-h264/main.go:108-177`）。`WriteRTP` 之后进 Pion 拦截器链，NACK responder 在那之后缓存已发包（`main.go:1007`、`h265.go:153`）。若在 `pump()` 里按概率丢包：

- 丢的包**没进 NACK 缓存** → 浏览器重传请求必然失败 → 等价"链路无重传"，把伤害放大（真机 1% 丢包经 NACK 多半能补回来）；
- RTCP/DTLS/ICE 完全不受影响 → 与真弱网不同。

所以把注入点放到 `SettingEngine.SetICEUDPMux(udpMux)` 返回的 `net.PacketConn` 上（`tools\gopath\pkg\mod\github.com\pion\webrtc\v4@v4.2.26\settingengine.go:493-499` 确认 API 存在；`...\pion\ice\v4@v4.4.8\udp_mux.go:26-31,97` 确认 `UDPMux` 接口与构造函数）。这样丢失/延迟/限速作用在 **SRTP/RTCP/DTLS 全部报文**上，NACK 重传也要再穿一次劣化链路，才是真弱网。

副作用（可接受，且是好事）：所有会话共用一个固定 UDP 端口（9814），候选地址可预测；HEVC 会话走 `newHEVCAPI` 时 `se := *sePtr` 是**值拷贝**（`h265.go:156`），mux 指针被一起带过去，所以 H.264/HEVC 两条 API 都受控。

#### 目录（`app/` 一个字节都不动）

```
.p1-avsync\netlab\                      ← .gitignore 已忽略 .p1-avsync/，无需改 .gitignore
  src\          main.go h265.go opus.go go.sum  (从 app\rtc-h264 复制)
                netem.go                       (新增，附录 A 全文)
                go.mod                         (复制；go 1.24.0)
  bin\          rtc-h264-netem.exe             (构建产物)
  run\          screen-server.mjs page.mjs rtc.mjs audio.mjs decode.mjs input.mjs wc264-worker.js
                product.config.json            (改端口 + turnPort)
                screen-test.key  viewers.count  screen-latest.jpg
                audio.exe                      (复制，独立管道名)
                bin\ffmpeg.exe bin\win-capture.exe  (从生产只读 copy)
                rtc-h264\rtc-h264.exe          (= netem 二进制的副本)
                rtc-h264\opus.dll
                node_modules                   → junction 到 %LOCALAPPDATA%\PhoneAccess\node_modules
  tee.mjs  collect.mjs  netem.json  setup.ps1  cleanup.ps1
  runs\<时间戳>\<cell>.csv / *.jsonl
```

`node_modules` 用 junction（`mklink /J`，免管理员）；清理时**必须先 `cmd /c rmdir` 只删链接**，绝不能递归删（`.p1-avsync/setup.cjs:18-29` 已经踩过这个坑并留了安全清理函数，照抄即可）。

#### 端口表（实验侧；生产端口一律禁碰）

| 用途 | 端口 | 备注 |
|---|---|---|
| 生产 Node / 侧车 / feed / audio / TURN | 8660 / 9801 / 9900 / 9902 / 3478udp | **禁碰** |
| 生产 S2 侧车 / feed / audio | 9811 / 9910 / 9912 | **禁碰**（`RTC264_PORT+10`） |
| 实验 Node | **8671** | 只绑 `127.0.0.1` |
| 实验侧车 HTTP | **9813** | `-host 127.0.0.1`；真机测试才绑 tailnet IP |
| 实验侧车 ICE UDP | **9814** | netem mux 固定端口（`-port+1`） |
| 实验 feed（Node→tee→侧车） | **9913**（tee）→ **9914**（侧车 `-tcp`） | 见 L1 录制 |
| 实验 audio | **9915** | `CFG264.audioSync=true` 时自动 = feedPort+2 |
| 实验 S2 侧车 / ICE UDP / feed / audio | 9823 / 9824 / 9923 / 9925 | 由 `+10 / +1 / +10 / +10` 规则自动派生，勿手动指定 |
| 实验 TURN（可选） | **3480** | 用前 `netstat -ano | findstr :3480` 确认空闲 |
| 方案 B 中继（备选） | **9840** | 仅在无 Go 构建能力时启用 |

#### 接线（对复制件 `src/main.go` 的 4 处最小改动；`app/` 原文件不动）

1. `main()` 解析参数后（`main.go:959` 之后）：`if err := netemInit(&settingEngine, *port); err != nil { logf(...); os.Exit(1) }`。
2. 必须发生在 `api = webrtc.NewAPI(...)`（`main.go:1014`）之前——`SetICEUDPMux` 要求"PeerConnection 创建前"设置。
3. `handleOffer()` 解析出 `opts.Codec` 之后（`main.go:614` 之后）：`if netemOn() { p, _ := netemLoad(); logf("*** NETEM 会话 %s: loss=%.1f%% ... ***", s.id, ...) }`（此时还没 `newSession`，所以本次会话拿到的是最新参数）。
4. `/health` 的 JSON（`main.go:858-895`）追加一个 `"netem": netemStatus()`（参数 + 当前会话数），让采集脚本能证明"这一格到底注了什么"。

互锁（写进 `netemInit`，硬拒绝、不是警告）：

- `*port ∈ {9800,9801,9811}` → 直接退出（生产侧车/生产 S2 端口）；
- `*turnPort == 3478` → 直接退出（要开 netem 就必须 `-turn-port 0` 或换成实验端口）；
- 没设 `PA_NETEM_CFG` 环境变量 → **完全保持原行为**（不 bind 9814、不装 mux），保证同一个二进制不带参数时等于 0.6.0 原样。

#### 构建（离线；工具链已在 module cache，**本轮未实际执行**）

已核实：`tools\go\bin\go.exe` = go1.23.4，`GOTOOLCHAIN=auto`；`tools\gopath\pkg\mod\golang.org\toolchain@v0.0.1-go1.24.0.windows-amd64` 存在 → 可用 `GOPROXY=off` 离线拿到 go1.24 工具链（`go.mod` 要求 1.24.0）。

```powershell
$repo = 'D:\download\办共\phone-access-product'
$lab  = Join-Path $repo '.p1-avsync\netlab'
$env:GOPATH      = "$repo\tools\gopath"
$env:GOMODCACHE  = "$repo\tools\gopath\pkg\mod"
$env:GOPROXY     = 'off'
$env:GOTOOLCHAIN = 'auto'
Push-Location "$lab\src"
& "$repo\tools\go\bin\go.exe" build -o "$lab\bin\rtc-h264-netem.exe" .
Pop-Location
```

（若离线工具链解析失败，退化路径：把 `src\go.mod` 的 `go 1.24.0` 改成 `go 1.23` 再离线构建——依赖集合没用到 1.24 新特性，但**属未经实测的改动**，优先用上面的 toolchain。）

#### L1 / L2 两条测试车道

**L2 产品车道（首选，验产品阈值）**：完整隔离 bench + 真 `page.mjs`（当前 `PAGE_VER=2026-11-13.14`，`app/page.mjs:10184`）。

```powershell
# 0) 一次性准备（见 setup.ps1 要点：junction、只读 copy、config 改写、key 生成）
#    config 改：ports.screen=8671；screen.h264.rtc264={enabled:true, port:9813, feedPort:9913,
#    turn:true, turnPort:3480, audioSync:true}
#    run\screen-server.mjs 里把 startAudio 的 pipeName 改成本实验专用（app/screen-server.mjs:3205-3206）
#    同时起实验 audio.exe：& "$lab\run\audio.exe" 'pa-audio-netlab' "$lab\run\audio.log"
# 1) 起实验服务（等它自己拉 netem 侧车）
$env:PA_NETEM_CFG = "$lab\netem.json"
$node = 'C:\Users\ccj\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node "$lab\run\screen-server.mjs" 127.0.0.1 8671 screen-latest.jpg screen-test.key viewers.count 2560x1600
# 2) 打开页面（另一个 Chrome 窗口，不要用标签页——见 §2.5）
#    http://127.0.0.1:8671/?k=<screen-test.key 内容>&codec=hevc
```

**L1 链路车道（长跑/确定性/编码器忙时用）**：netem 侧车 `-loop` 回放录制帧，用侧车自带 `/test` 页（`main.go:898-942`），不启编码器、不启 capture。

```powershell
# 录制一次（跑 L2 时挂 tee 把 Node→侧车的原始喂帧落盘；格式就是侧车的 5 字节头 + Annex-B）
& $node "$lab\tee.mjs" 9913 9914 "$lab\frames.bin"
# 之后 L1 只跑侧车（注意：PowerShell 不支持 < 重定向，必须 cmd /c）
cmd /c "\"$lab\bin\rtc-h264-netem.exe\" -port 9813 -host 127.0.0.1 -loop -fps 90 -turn-port 0 -log \"$lab\sidecar.log\" < \"$lab\frames.bin\""
# 浏览器： http://127.0.0.1:9813/test?codec=hevc
```

L1 的限制（必须写进报告，不能冒充产品结论）：`/test` 页是侧车自带的最小 `<video>` 页，**没有**产品的抖动缓冲/呈现调度/1200ms 停摆/2500ms 雪崩/AUTOQ，只能验传输层（NACK/PLI/丢包恢复/帧到达节奏）。

#### 隔离保证（8 条，验收时逐条打勾）

1. 只读生产：`%LOCALAPPDATA%\PhoneAccess` 只做 junction 目标和 `bin/`、`*.exe` 的**读复制**，不写入；
2. 不启动/不重启生产服务：实验 Node 是独立进程，PID 不同；生产 `screen-server` 不停；
3. 端口互斥：实验端口集合（8671/9813/9814/9913/9914/9915/9823/9923/9925/3480）与生产集合无交集；启动前 `netstat -ano | findstr ":9813 :9814 :9913 :8671"` 必须为空；
4. 二进制互锁：netem 拒绝 9800/9801/9811 与 turn-port 3478；
5. 版本可辨：实验侧车日志首行打 `*** NETEM ... ***` 横幅，且 `/health` 有 `netem` 字段；生产 `/health` 没有该字段；
6. 生产状态不被扰动：实验前后各取一次 `GET 127.0.0.1:9801/health` 的 `uptimeSec`/`framesIn`，只增不减、会话数只应因用户行为变化；
7. 产物不进 git：`.p1-avsync/` 已在 `.gitignore`；实验侧车 exe 落在 netlab，不覆盖 `app\rtc-h264\rtc-h264.exe`；
8. 编码器互斥（**重要**）：生产当前有 1 路 HEVC 观众，实验 L2 会再起一路 NVENC（B2 两路时是同一 ffmpeg 两个输出）。**只要 `GET 127.0.0.1:9801/health` 的 `sessions>0`，就优先跑 L1，或明确记录"本次实验与生产观众并行"**，否则 GPU/编码器争用会污染两边数据。

#### 清理

```powershell
# 1) 停实验进程（按端口找 PID，别按名字杀：生产也叫 node.exe / rtc-h264.exe）
Get-NetTCPConnection -LocalPort 8671,9813,9913,9914,9915,9823 -State Listen -ErrorAction SilentlyContinue |
  Select-Object -ExpandProperty OwningProcess -Unique | ForEach-Object { Stop-Process -Id $_ -Force }
Get-Process rtc-h264-netem -ErrorAction SilentlyContinue | Stop-Process -Force
# 2) 只删 junction（绝不递归）
cmd /c rmdir "$lab\run\node_modules"
# 3) 产物留档，不删 frames.bin / runs\（可复用做回归）
# 4) 复位核对：netstat 上述端口为空；GET 9801/health 与 8660/h264-status 仍正常
```

### 1.3 方案 B（备选）：用户态 UDP 中继 + SDP 双向改写

不写 Go，纯 Node，但需要对实验 Node 的 `/rtc264/{offer,answer}` 代理（`app/screen-server.mjs:6397-6469` 的复制件）做 ~20 行改写：

1. `/offer` 回来的 SDP 里所有 `a=candidate:... typ host` 的 IP:port 改写成 `<relayIP>:9840`，把侧车真实候选地址 POST 给中继（中继据此设 target）；
2. `/answer` 转给侧车前，把 answer 里的候选同样改写成 `<relayIP>:9840`。

**为什么 answer 也必须改**：只改 offer 时，侧车看到的对端源地址会是中继而不是 answer 里声明的浏览器地址，Pion 会走 peer-reflexive 路径，ICE consent 有可能直接失败（**待验证**；这正是"透明 UDP 代理"最容易踩的坑）。双向改写后两端都只认中继，中继按"最后见到的一侧源地址"做双向转发。

中继本身（~100 行）：`dgram` 单 socket，读 `netem.json`，对 `send` 做丢包/延迟/抖动/令牌桶；`--listen 0.0.0.0:9840`。
优点：不依赖 Go 工具链；SRTP/RTCP/DTLS 全穿透，保真度与 A 同级；可做非对称丢包。
缺点：改动面在 Node 侧（复制件），多了 SDP 解析/改写这个可能出错的地方；JS 定时器抖动 ±1~2ms，且 20~50Mbps 下 GC 抖动会污染"抖动"这项测量；只能同机（中继是新程序，手机侧入站被防火墙挡，见 §1.6）。

### 1.4 方案对比

| 维度 | A 侧车 netem | B UDP 中继 + SDP 改写 |
|---|---|---|
| 注入层 | UDP（DTLS/SRTP/RTCP 全覆盖） | 同左 |
| 保真度 | 高；NACK 重传同样受劣化 | 高；另叠加 JS 定时器抖动/GC 噪声 |
| 需要构建 Go | 是（离线工具链已在 cache） | 否 |
| 改动面 | 侧车复制件 1 个新文件 + 4 处接线 | 实验 Node 复制件 ~20 行 + 新中继脚本 |
| 换档方式 | 改 `netem.json` → 刷新页面（新会话生效） | 改 `netem.json` → 刷新页面（中继常驻读文件） |
| 逐会话参数 | 天然支持（参数在 offer 时快照） | 需按会话区分映射，复杂 |
| 带宽整形 | 令牌桶（Go 定时精度好） | 令牌桶（受事件循环影响） |
| 双路（S2）同时受控 | 是（同一 exe，两个进程各自 mux 端口） | 要起两个中继实例/两套映射 |
| 真机可用 | 同机可；真机需白名单 exe 路径（§1.6） | 仅同机（新程序无入站规则） |
| 风险 | Go 代码 bug（限速/延迟队列） | SDP 改写错 → ICE 直接失败 |

**推荐 A**。B 只在"Go 构建被卡死"时启用；两者可以共存（A 做骨架，B 做交叉验证）。

### 1.5 隔离自检脚本（只读，建议每轮实验前后各跑一次）

```powershell
function Invoke-Check {
  Write-Host '--- 端口 ---'
  netstat -ano | Select-String ':8660|:9801|:9811|:9900|:9813|:9814|:9913|:8671' | Select-String 'LISTENING'
  Write-Host '--- 生产侧车 ---'
  try { Invoke-RestMethod 'http://127.0.0.1:9801/health' | ConvertTo-Json -Compress } catch { '9801 unreachable' }
  Write-Host '--- 生产页面/编码器 ---'
  $k = (Get-Content (Join-Path $env:LOCALAPPDATA 'PhoneAccess\screen.key') -Raw).Trim()
  try { Invoke-RestMethod ('http://127.0.0.1:8660/h264-status?k=' + [uri]::EscapeDataString($k)) | ConvertTo-Json -Depth 2 -Compress } catch { '8660 unreachable' }
}
```
注意：这里读的是**生产**的 key 与只读接口（任务允许）；不要拿它去 POST `/h264-quality`。

---

### 1.6 真机能力的硬约束（防火墙实测，决定"能不能上手机"）

只读核对了本机入站规则（`Get-NetFirewallRule -Direction Inbound -Action Allow` + `Get-NetFirewallPortFilter`/`ApplicationFilter`）：

| 类型 | 现状 | 对实验的含义 |
|---|---|---|
| 端口制放行 | 只有 `8660`、`8650`（且限定 Tailscale 源地址）；8661/8662/8671/98xx 都**没有**允许规则 | 实验 Node 绑 8671 → **手机打不开实验页面**（产品页真机弱网只能去真实弱网点，不可控注入） |
| 程序路径制放行 | `%LOCALAPPDATA%\PhoneAccess\rtc-h264\rtc-h264.exe`（生产）、`.p1-avsync\hevc-app\rtc-h264\rtc-h264.exe`、`.p1-avsync\test-app\rtc-h264\rtc-h264.exe`、`app\rtc-h264\rtc-h264-hevc-test.exe`（UDP+TCP 均 Allow） | 把 netem 二进制放到**已白名单的路径**（首选 `.p1-avsync\hevc-app\rtc-h264\rtc-h264.exe`）→ 手机可以直接连它的 UDP 入站，**不需要管理员加规则** |
| 同机浏览器 | 走本机地址（127/自身 LAN/tailnet IP），不经过入站过滤 | 可控注入的**主场**：产品页 + netem 全部指标都能在本机 Chromium 拿到 |
| 新增规则 | `New-NetFirewallRule` 需管理员 | 被排除；不要为此去申请提权 |

结论（三档能力，照实写进报告）：

1. **本机 PC 浏览器 + netem**：能力最全（产品页、停摆/雪崩/AUTOQ/音画全部可测）；
2. **真机 + 侧车内置 `/test` 页 + 已白名单 exe 路径**：可控注入，但只有链路层指标（NACK/PLI/丢包恢复/帧节奏），**没有**产品页的呈现层守卫；
3. **真机 + 产品页**：只能"真实弱网点 + 生产二进制"，不可控注入。

启动参数差异：真机档要用 `-host 100.108.92.22`（只绑 tailnet，别绑 0.0.0.0——侧车 HTTP 没有鉴权，`main.go:1020-1028`），浏览器开 `http://100.108.92.22:9813/test?codec=hevc`。核对命令（只读）：

```powershell
Get-NetFirewallRule -Direction Inbound -Action Allow |
  ForEach-Object { $a = $_ | Get-NetFirewallApplicationFilter; $p = $_ | Get-NetFirewallPortFilter
    if ($a.Program -match 'rtc-h264') { "$($_.DisplayName)`t$($p.Protocol)`t$($a.Program)" } }
```

---

## 2. Q2 测试矩阵

### 2.1 要采的信号（全部现成，无需改产品代码）

| 信号 | 来源 | 字段 | 采样 | 用途 |
|---|---|---|---|---|
| 注入参数（真值） | netem 侧车 `/health` | `netem`（本次新增：loss/inLoss/delay/jitter/kbps/seed） | 1s | 证明这一格注了什么 |
| 侧车会话/收帧/丢帧 | `127.0.0.1:9813/health` | `sessions h264Sessions hevcSessions framesIn dropped gapMarks lastFrameMs` | 1s | `gapMarks`/`dropped` 增长=上游喂帧问题→样本无效 |
| 音画 | 同左 | `avSkewMs avResidualMs audioDelayMs audioBlocks audioDropped audioQueued audioPeak` | 1s | 音画漂移/断音 |
| PLI 次数 | `sidecar.log` | `收到 PLI/FIR` 行计数（按会话） | 滚动 | 500ms 节流上限 120/min，顶满=PLI 风暴 |
| 丢包/PLI/缓冲（页面真值） | CDP `pc.getStats()` | `packetsLost pliCount jitter jitterBufferDelay jitterBufferEmittedCount framesReceived framesDecoded framesDropped freezeCount totalFreezesDuration` | 1s | lost、buf 均值、冻结次数 |
| 解码端内部 | CDP `window.__wc264.stats` | `rtp decoded dropped cfg spsChanges queue gaps arrN arrAvg arrP90 arrMax arrOver arrUnder` | 1s | `arrP90`=帧到达节奏（抖动直接证据）；`queue`=解码队列 |
| 呈现/自愈 | CDP `window.__pq` | `stalls avalanches stallGaps starveLong thrGaps throttled starveN skipN capDrop arrived drawn drawMs` | 1s | 停摆/雪崩/节流（判定有效性） |
| 页面/流 | CDP `window.__rtc264` | `codec stream pc.connectionState` + `document.visibilityState` | 1s | 确认 HEVC 没被回落、页面没被隐身 |
| 服务端健康 | `8671/h264-status?k=` | `enabled capable codec kbps fps kf{n,keyN,keyAvgKB,keyMaxKB} feedDrops device` | 5~10s | AUTOQ 是否改档、关键帧突发 |
| 双路 | `8671/h264-streams` | `primary{sessions,fps,kbps,proc}` `second{on,port,sessions,framesIn,proc}` | 5~10s | 双路压测专用 |
| 页面自报（30s 一条，含全部字段） | `screen-server.log` | `[wc264-diag]`（lost/pli/buf/stalls/雪崩/停摆间隔/节流/隐藏/断流长/分账/hevc） | 30s | 离线取证的金标准（`screen-server.mjs:7197-7226`） |

> `freezeCount/totalFreezesDuration` 是 WebRTC 标准字段，Chrome 有；若实验浏览器版本不返回，按 0 记并在报告里注明"该项不可用"，不要当成 0 次冻结。

采集实现建议：`collect.mjs`（`e2e.cjs` 的 CDP 骨架 + `tools/hevc-test/cdp-metrics.mjs:50-95` 的轮询骨架，`awaitPromise:true` 直接求值 `pc.getStats()`），每 1s 一行 CSV；`run_id/cell/loss/delay/jitter` 作为列前缀，便于事后按格聚合。

### 2.2 档位矩阵

路径档（单向延迟 = RTT/2 注入；抖动为 ±均匀）：

| 档 | RTT | 抖动 | 注入 `delayMs` | `jitterMs` |
|---|---|---|---|---|
| P1 好链路（基线） | ~10ms | ±5ms | 5 | 5 |
| P2 热点/一般 Wi-Fi | 80ms | ±20ms | 40 | 20 |
| P3 4G 一般 | 150ms | ±60ms | 75 | 60 |
| P4 4G 差 | 300ms | ±60ms | 150 | 60 |

格子（每格 90s = 20s 预热 + 60s 采样 + 10s 收尾）：

| # | loss | 路径 | kbps 限速 | 目的 |
|---|---|---|---|---|
| B0 | 0% | P1 | 不限 | 基线（与生产 16:41 数据对照） |
| B1 | 0% | P3 | 不限 | 纯延迟/抖动，不得出现任何停摆 |
| 1 | 1% | P2 | 不限 | 轻丢包 + 80ms |
| 2 | 1% | P3 | 不限 | 轻丢包 + 150ms |
| 3 | 1% | P4 | 不限 | 轻丢包 + 300ms |
| 4 | 3% | P2 | 不限 | 中丢包 + 80ms |
| 5 | 3% | P3 | 不限 | 中丢包 + 150ms（主力回归格） |
| 6 | 3% | P4 | 不限 | 中丢包 + 300ms |
| 7 | 8% | P2 | 不限 | 重丢包 + 80ms |
| 8 | 8% | P3 | 不限 | 重丢包 + 150ms |
| 9 | 8% | P4 | 不限 | 重丢包 + 300ms（最差格） |
| C1 | 3% | P3 | 8 Mbps（编码 20Mbps） | 带宽不足 → 队列/雪崩 |
| C2 | 8% | P4 | 不限，10 分钟 | 长跑：AUTOQ 降档、会话回收、雪崩累积 |

执行顺序建议：B0 → B1 → C1 → 1/2/3 → 4/5/6 → 7/8/9 → C2。每格结束后**等 15s 再进下一格**（让 `rtc264Retry` 的 15s 断开自愈窗口过去，`main.go:496-508`）。同一格重复 2 次取中位数，两次差异 >20% 记"不稳定"。

### 2.3 判定阈值（以产品自身守卫为线）

| 指标 | 1% | 3% | 8% | 说明 |
|---|---|---|---|---|
| `stalls`（停摆，>1000ms 有帧却画不出）增量 | **0** | **0** | ≤1/60s | 任何一格出现 >1 次即不合格（`page.mjs:1665-1678`） |
| `avalanches`（雪崩，>2500ms） | **0** | **0** | **0** | 3 次/60s 会触发重建（`page.mjs:1692-1709`）→ 硬失败 |
| `starveLong`（断流计数，队列空） | ≤2/60s | ≤6/60s | ≤15/60s | 断流属链路，需记录但不直接判死 |
| `pli`（页面 pliCount 增量） | ≤2/min | ≤10/min | ≤30/min | ≥60/min 视为 PLI 风暴（节流上限 120/min） |
| `lost` 占接收包比 | ≤0.5% | ≤1.5% | ≤4% | 与注入值比 = NACK 恢复率：1% 档应恢复 ≥50~80% |
| NACK 恢复率（1 - lost/注入） | ≥80% | ≥60% | ≥40% | 低于下限说明重传链路本身被打穿（RTT 太高/中继丢两次） |
| `arrP90`（帧到达间隔 p90） | ≤1.5×理想 | ≤1.8× | ≤2.5× | 理想=1000/fps（90fps→11.1ms；生产基线 16.2ms） |
| `buf`（WebCodecs 下=帧龄；非 WC 下=jitterBufferDelay/emitted） | ≤60ms | ≤80ms | ≤150ms | 且**末值与首值差 ≤40ms**（禁止单调增长） |
| `framesDecoded/framesReceived` | ≥0.98 | ≥0.95 | ≥0.85 | |
| `freezeCount` 增量 | 0 | 0 | ≤1 | 浏览器侧冻结次数 |
| `avResidualMs` | ≤50ms | ≤50ms | ≤80ms | 生产基线 -7ms |
| `audioDropped` 增量 | 0 | ≤2/min | ≤5/min | 音频队列 40 包≈400ms 上限（`main.go:244`） |
| 恢复（停注后 10s 内） | PLI ≤2/min 且 fps 回到基线 ≥90% | 同左 | 同左 | 不满足记"未恢复" |
| AUTOQ 观察项（不判死） | — | 记录 | 记录 | kbps 变化次数、每次是否重启 ffmpeg（`screen-server.mjs:7148`）、降档后 lost 是否下降 |

### 2.4 样本有效性校验（不合格就作废重跑，不写进结论）

1. `thr=0 && hid=0`（页面没被节流/隐身，`page.mjs:1664`）；出现 `节流=1` 的样本直接丢弃——否则停摆计数会被放大（`page.mjs:1654-1658` 记录过这个坑）；
2. 侧车 `gapMarks`、`dropped` 在采样窗口内增量 = 0（否则是 Node→侧车喂帧丢了，不是网络）；
3. `sessions == 1`（双路实验除外）；`pending == 0`；
4. `codec` 与预期一致（HEVC 回落成 H.264 时，那一格数据不能用）；
5. 起始点：每格第一个 `answer` 之后至少 5s 才开始计时（ICE/DTLS 在丢包下可能重试，握手期的丢包不该算进稳态）。

### 2.5 已知坑（会污染数据）

- **AUTOQ 会重启编码器**：`autoqApply` → `POST /h264-quality {kbps, auto:true}` → 参数变则 `h264.proc.kill()`（`screen-server.mjs:7148`）→ 所有会话断流 1~4s。8% 档每 8s 可能触发一次，**必须把 `[h264-quality]`/`h264: 画质变更` 日志与采样时间对齐**，否则会把"编码器重启造成的停摆"算到网络头上。
- **WebCodecs 下 `jitterBufferDelay` 无意义**（`page.mjs:2781-2783` 明确写了）；HEVC 真机/本机都走 x264? → 走 WebCodecs，所以 `buf` 要用帧龄/`__wc264.stats.queue`，别只看 jitterBufferDelay。
- **Chrome 标签页节流**：同一窗口的第二个标签会 `hid=1/thr=1`，停摆统计失真。双路验证必须**两个 Chrome 窗口**（不是标签页）。
- **首帧/首次 IDR**：每格开头等待首个 IDR（GOP 0.25~0.5s，`app/screen-server.mjs:191-196` 注释），预热 20s 足够。
- **录制帧回放（L1）**：`-loop` 用 stdin 帧的时间戳是"喂入时刻"（`main.go:1086-1114`），内容与真实桌面不同；L1 数据只用于传输层对比，不写进产品结论。

---

## 3. Q3 HEVC / H.264 双路混合

### 3.1 codec 决策链（谁在哪一步决定）

1. **编码器 codec（全局、单值）**：`H264_CODEC_CFG` 读 `product.config.json → screen.h264.codec`（`screen-server.mjs:300-303`）；`HEVC_AVAIL` 由 `ffmpeg -encoders` 里是否有 `hevc_nvenc` 决定（`:314-321`）。生产 `codec=hevc`、`hevcAvailable=true`（实测 `/h264-status`）。
2. **页面请求哪个 codec**：URL `?codec=hevc|h264` 优先；否则跟 `/h264-status.codec`（`page.mjs:2609-2656`，`hevcFallbackBlocked` 10 分钟记忆）。请求值写进 `/rtc264/offer?codec=`（`page.mjs:2332,2390`）。
3. **Node 决定会话 codec（关键）**：`wantCodec` 来自 query，缺省 `H264_CODEC_CFG`（`screen-server.mjs:6400-6405`）；`offerSessionCodec(wantCodec)` 会**等 fMP4 init 段**，以**编码器实际产出的 codec**为准返回（`:1388-1443`，`铁律` 注释在 `:1388`）——因为"hvc1 里塞 H.264 帧=黑屏且不报错"。
4. **HEVC 用独立的 Pion API**：`newSession` 调 `newHEVCAPI(h265Fmtp(opts), &settingEngine)`（`main.go:413-425`）。`newHEVCAPI` **新建 MediaEngine，只注册 H265（PT 116）+ Opus**，并重新注册默认拦截器 + NACK responder（4096），SettingEngine 是**值拷贝**（`h265.go:125-158`）。H.264 会话继续用全局 `api`（默认 codec 表，含 H264+Opus）。
5. **HEVC 的 SDP 参数**：`h265Fmtp` 生成 `level-id/profile-id/tier-flag/tx-mode=SRST` + `sprop-vps/sps/pps`（base64，来自 Node 解析的 hvcC，`h265.go:71-100`）；`PT=116`（`h265.go:103-113`）。
6. **侧车把 codec 写进会话**：`session.codec` 只用于日志/`/health` 统计；真正的打包器按 `opts.isHEVC()` 选 `H265Payloader{SkipAggregation:true}` 或 `H264Payloader`（`main.go:435-457`）。

> 结论：**没有"服务端 ht 参数"**；codec 是"页面请求 + 编码器实际输出"协商出来的，最终以 `/offer` 的 JSON body 生效（`?codec=` 仅用于手工验证，`main.go:600-614`）。

### 3.2 同一个侧车里混两种 codec：技术上能建、实际必然黑屏

- 侧车允许一条 HEVC 会话和一条 H.264 会话同时挂在**同一个进程**上（各自一个 `PeerConnection`/`MediaEngine`/`payloader`），`maxSessions=4` 也管得下；
- 但 `feedFrameGap` 把**同一份 Annex-B 帧**广播给所有会话（`main.go:544-587`），而打包器是**按会话**选的：H.264 会话会拿 HRD 码流喂 `H264Payloader`（`main.go:456`）→ 打包出乱码/黑屏；
- Node 侧用 `offerSessionCodec` 的"铁律"堵住这条路（`screen-server.mjs:1388,1410`，`H264_CODEC !== desired` 时先切编码器）；
- **所以：一个侧车 = 一个 codec。要混必须两个侧车。**

### 3.3 真正的双路：主路 HEVC + 第二路 H.264（现成代码，只是默认不显式开）

| 环节 | 实现 | 位置 |
|---|---|---|
| 第二路侧车端口 | `S2_PORT = RTC264_PORT + 10`（生产 9801→**9811**；实验 9813→9823） | `screen-server.mjs:1851` |
| 第二路喂帧 | `S2_FEED_PORT = feed+10`（生产 9910） | `:1852` |
| 第二路音频 | `S2_AUDIO_PORT = audio+10`（生产 9912） | `:1853` |
| 第二路侧车启动 | 复用同一个 exe，**强制 `-turn-port 0`** | `:2168-2202`（`:2175`） |
| 第二路编码器 | `s2EncArgs()` 只有 `h264_nvenc` / `h264_mf` 两种情况 → **第二路固定 H.264** | `:2231-2239` |
| 触发条件 | `s2PickStream()` 的 `codec-fallback` 分支：设备要 h264、主编码器是 hevc、且主路有 HEVC 观众（或第二路已有会话） | `:2500-2520` |
| 怎么告诉第二路"用 h264" | `/rtc264/offer` 里 `useStream2` 时 body 硬编码 `{codec:'h264'}` | `:6441-6443` |
| 一次采集两路编码 | `h264WantDual()`：`PER_SESSION_Q || S2.codecFallback`，且非单窗口采集、非熔断 | `:1894-1905` |
| 两路怎么出 | 主 ffmpeg 一次 `ddagrab`，fan-out 到命名管道 `\\.\pipe\dsh-screen-h264s2-<port>`，S2 复用原有解析/喂帧/侧车 | `:1874-1919` |
| 降级路径 | 不支持两路时（`H264_WIN>0`/熔断）退回"第二只 ffmpeg 自己 ddagrab"——**已知会互相拖死** | `:1875-1876`、`:2335-2347` |
| 前端 | 页面 `/h264-stream-pick` → `stream:2` → `/rtc264/offer?stream=2` | `page.mjs:2336-2357,2387` |

结论：**能一路 HEVC 一路 H.264 同时在线**，形态是"主侧车 HEVC + 第二侧车 H.264"，第二路只能是 H.264；单侧车内混 codec 是无效组合。

### 3.4 并发风险（按严重度排）

1. **AUTOQ 越权改共享主路码率（最高危，且会重启编码器）**
   `autoqApply` 只发 `{kbps, auto:true}`，**不带 `client`/`stream`**（`page.mjs:2188-2192`）；而 `/h264-quality` 的"非主人不许改档"守卫要求 `m.client` 非空才拒绝（`screen-server.mjs:7028`）→ **任何观众（包括被分到共享主路的弱网设备）都能通过 AUTOQ 改主编码器码率**，参数一变就 `kill()` 重启 ffmpeg（`:7148`），所有会话断 1~4s。
   验证：两个窗口，A 好链路、B 加 8% 丢包；观察 B 的 AUTOQ 是否把 A 的 `kbps` 拉低、A 是否出现 1~4s 断流（Node 日志 `h264: 画质变更 ... auto=true`）。
2. **开/关两路必然重启主编码器**：`h264RestartForDual` 在 `want !== h264DualOn` 时 `h264Stop()` + `startQueued`（`:1986-2013`，`:2002`/`:2009`）。所以第二台设备连上（H.264 回落）时，**第一台 HEVC 设备会被打断 1~4s**（`:1637-1645` 的注释也写了"拆两路会打断主路 1~4 秒"）。
3. **`H264_WIN>0`（单窗口采集）时两路不成立**：`h264WantDual()` 直接 false（`:1902`）→ 退回第二只 ffmpeg 独立 ddagrab（`:2341`）→ 两个桌面复制客户端互相拖死（历史 `dropped=1321`，`:1875-1876`）。**双路压测前必须确认 `win=0`**（`/h264-status.win`）。
4. **PLI 风暴（可控但会淹没信号）**：每会话独立 RTCP 读协程、500ms 节流、只记日志不置 `needKey`（`main.go:726-766`，`:753-760`）。8% 丢包 × 2 路 → 最多 4 条 PLI 日志/秒；不会冻屏（这是 2026-11-10 修过的坑），但日志 I/O 与噪声会干扰判定，压测时按会话分别计数。
5. **sessions 计数 / 第 5 路回收**：`maxSessions = 4`（`main.go:262`）；第 5 路 `answer` 时回收 `live[0]`（最旧），并顺手回收 10s 无输出的僵死会话（`main.go:769-790`，日志 `回收僵死/超量会话`）。两个侧车各自 4 路 → 理论最多 8 路。Node 侧 `rtc264Status` 是 5s 轮询（`poll264`），`h264AnyViewer()` 决定"没人看就停编码器"（`:1630-1635`）——存在最长 5s 的误判窗口；`offerSessionCodec` 特意改用实时 `/health` 规避（`:1404-1409`）。
6. **双路音频**：同一路 PCM 同时喂两个侧车（`:1741-1754`），各自 Opus 编码；同机两窗口同时开声音会互相串（测试时静音，只看到 `avSkewMs/audioBlocks` 指标）。
7. **第 5 路回收 × 页面看门狗**：被回收的页面看到 `pc-closed` → `rtc264Retry` → 可能再次触发 `/h264-stream-pick`（20s 缓存，`page.mjs:2338`）与两路切换 → 级联重启。压测第 5 路时别在同一时间改画质。

### 3.5 本机两窗口先验（能验什么、怎么验）

**能验**：双路同时在线、codec 分流、S2 侧车/编码器起没起、主路是否被打断、AUTOQ 是否互相污染、第 5 路回收。
**不能验**：真机解码能力（HEVC 硬解差异）、真机刷新率/呈现路径、真实网络（那要靠 §1 的 netem + 真机或真弱网点）。

步骤（实验 bench，端口见 §1.2）：

1. 确认生产空闲或明确并行：`GET 127.0.0.1:9801/health` → `sessions`；`GET 8671/h264-status?k=` → `win=0`、`codec=hevc`。
2. 窗口 A（Chrome 窗口，不是标签页）：`http://127.0.0.1:8671/?k=<key>&codec=hevc`
   - 预期：`/h264-status` → `codec=hevc`；`9813/health` → `hevcSessions=1`；`/h264-streams` → `primary.sessions=1, second.on=false`。
3. 窗口 B（第二个 Chrome 窗口）：`http://127.0.0.1:8671/?k=<key>&codec=h264`
   - 预期 Node 日志：`rtc264: 分配线路 stream=2（codec-fallback）`（`screen-server.mjs:6993`）、`rtc264: [第二路] 侧车已拉起 pid=... port=9823`、`h264: 切换两路（一次采集两路编码）`；
   - 预期接口：`/h264-streams` → `second.on=true, sessions=1`；`9823/health` → `h264Sessions=1`；`9813/health` → `hevcSessions=1`；
   - 预期副作用（要量）：窗口 A 的 `__pq.stalls`/帧间隔在切换瞬间出现 1~4s 空档。
4. 关窗口 A：观察窗口 B 是否被 `merge-to-primary`/`s2StopAll` 迁移，迁移时窗口 B 会重连一次（`page.mjs:2338` 20s 缓存内不会重问 → 需要等 20s 才重新分流，这点要记录）。
5. 第 5 路：再开 4 个窗口（或 CDP 建 4 路）→ 检查 `回收僵死/超量会话`、旧页面是否 `rtc264Retry`。
6. AUTOQ 污染复现：窗口 B 在 P4+8% 下跑 2 分钟，观察窗口 A 的 `kbps`/`mbps` 与停摆；记录是否出现 `h264: 画质变更 ... auto=true`。

### 3.6 真机要特别验什么

1. **HEVC 能力门禁**：真机 `__hevcCap`（rtp/wc/hw），不满足会自动请求 H.264 并 `markHevcFallback` 10 分钟（`page.mjs:2613-2656`）→ 这时根本不该有双路，验的是回落而不是双路。
2. **两台设备顺序**：先 HEVC 设备（占主路），再 H.264-only 设备 → 第二路。反过来（H.264 先连）会把主编码器切 H.264，后连的 HEVC 设备反而没有 HEVC 主路（`offerSessionCodec` 以编码器实际 codec 为准）。
3. **切换瞬间的通话/画面中断**：A 设备在 B 接入时 1~4s 断流是否被用户感知（`stalls`/`融雪`/`雪崩` 是否触发）。
4. **AUTOQ 交叉影响**：真弱网手机（8% 档）会不会把好网络那台拖到 6Mbps（`autoqApply` 的 floor=6000，`page.mjs:2189`）。
5. **音频**：双路各自 Opus（`screen-server.mjs:1741-1754`），验两台都能出声、`avResidualMs` 不漂、没有一个 4 秒后没声（历史 P1 坑）。
6. **第 5 路**：三台手机 + 两个实验窗口，验"回收最旧"是否可接受（被回收方看到的是黑屏重连而非明确提示）。
7. **真机可控弱网**：受防火墙限制，真机只能"侧车内置 `/test` 页 + 已白名单 exe 路径"做链路层（见 §1.6），产品页的真机弱网只能去真实弱网点（不可控注入）。

### 3.7 建议落地顺序

1. 先做 `netem.go` + 构建 + L1 跑通（B0/B1），确认注入生效且隔离自检全绿；
2. 做 L2（实验 Node/页面/音频管道），跑 9 格矩阵；期间生产 `sessions==0` 才允许并行；
3. 用 2 个窗口做 §3.5，**先复现 AUTOQ 越权**（这是双路最可能翻车处）；
4. 最后再上真机（能力门禁 → 双设备顺序 → 切换中断 → AUTOQ 交叉 → 音频 → 第 5 路）。

---

## 4. 待测 / 未验证清单（照实写，不猜）

| 项 | 状态 |
|---|---|
| `netem.go` 实际编译与运行 | **未验证**（本轮只读；工具链与依赖已确认在 `tools\go`+`tools\gopath`） |
| `SetICEUDPMux` + `NAT1To1IPs` 组合在本项目候选下的实际表现（候选数量/端口） | 待测 |
| 丢包 8% 时 DTLS/ICE 握手是否会被拖慢到 >5s | 待测 |
| 方案 B 的 answer SDP 双向改写能否让 Pion 接受中继地址（prflx/consent） | 待测 |
| 真机可控注入（防火墙只覆盖特定 exe 路径） | 已查清规则（见 §1.6），真机产品页注入**不可行** |
| 本机两窗口能否稳定判"哪一个窗口是 `hid=1`" | 待测（必须两窗口，别用标签页） |
| AUTOQ 越权改主路（§3.4-1） | **代码已确认路径存在**，功能级复现待测 |
| 双路切换对主路的中断时长（1~4s 来自注释，非本次实测） | 待测 |

---

## 5. 附：端口/路径速查 + 关键行号

**生产禁碰**：8660 / 9801 / 9811 / 9900 / 9902 / 9910 / 9912 / 3478udp / 8444。
**实验**：8671(Node) / 9813(侧车 HTTP) / 9814(ICE UDP) / 9913→9914(feed) / 9915(audio) / 9823+9923+9925(S2) / 3480(TURN，可选) / 9840(方案 B 中继)。

关键行号索引：

- 侧车：`main.go:70-94`(session) `108-177`(pump) `179-196`(feed 丢帧→needKey) `225,567-580`(gapMarks) `262`(maxSessions=4) `413-425`(newSession 选 API) `435-457`(payloader) `489`(needKey=true) `544-587`(广播) `598-689`(offer) `691-793`(answer/PLI 读/回收) `726-766`(PLI 节流) `825-896`(health) `898-942`(自带 /test) `947-958`(flags) `986-1014`(ICE/NACK/API) `1117-1157`(TCP 喂帧)
- HEVC：`h265.go:25-40`(offerOpts/isHEVC) `71-100`(fmtp) `103-113`(PT116) `125-158`(newHEVCAPI 只 H265+Opus) `153`(NACK)
- Node：`screen-server.mjs:300-321`(codec/HEVC_AVAIL) `1388-1443`(offerSessionCodec 铁律) `1507-1542`(spsPpsPrefix) `1548-1596`(feed264) `1688-1697`(主侧车启动参数) `1741-1754`(双路音频) `1849-1905`(PER_SESSION_Q/S2 端口/B2 两路) `1986-2013`(两路切换重启) `2168-2202`(S2 启动) `2231-2239`(S2 编码器仅 H.264) `2322-2347`(S2 独立 ffmpeg 回退) `2500-2564`(s2PickStream/codec-fallback) `3205-3206`(audio pipeName) `6397-6469`(信令代理) `6957-6999`(stream-pick) `7001-7160`(h264-quality) `7179-7226`(wc264-diag 日志) `7302-7334`(streams/status)
- 页面：`page.mjs:1572-1720`(PQ 停摆/雪崩/队列) `2174-2220`(AUTOQ) `2332-2401`(codec/stream-pick/offer) `2404-2418`(ICE) `2566-2656`(HEVC 能力) `2659-2700`(getStats) `2753-2779`(freeze) `2820-2885`(WC 看门狗/buf) `3240-3311`(30s 诊断上报) `10184`(PAGE_VER)
- 既有测试资产：`.p1-avsync/setup.cjs`(隔离 bench 搭法，**端口默认值已过时**) `app/rtc-h264/e2e.cjs`(headless Chrome+CDP) `tools/hevc-test/cdp-metrics.mjs`(1Hz 页面采样) `release-tools/recovery-test.mjs`(服务端判定口径) `app/rtc-h264/{record-annexb.cjs,feed-live.cjs,run-test.cmd}`(录制/喂帧，**只支持 H.264**：`/h264-init` 只回 avcC，`screen-server.mjs:6900-6911`)
- 防火墙现状（只读核对）：入站允许规则是**程序路径制**（`%LOCALAPPDATA%\PhoneAccess\rtc-h264\rtc-h264.exe`）+ 端口制只放行 8660/8650（Tailscale）；另有既有实验路径白名单：`.p1-avsync\hevc-app\rtc-h264\rtc-h264.exe`、`.p1-avsync\test-app\rtc-h264\rtc-h264.exe`、`app\rtc-h264\rtc-h264-hevc-test.exe`（UDP+TCP 都允许）。**这就是 §1.6 的依据**：真机可控注入只能复用这些已白名单的 exe 路径；而实验 Node（8671）没有入站规则 → 手机加载不到实验页面（产品页真机弱网只能去真实弱网点）。

---

## 附录 A：`netem.go`（新增文件，仅测试二进制；本仓库未落盘）

```go
// netem.go —— 仅用于「弱网复现」测试二进制，绝不进发布包。
// 注入点在 UDP 层：SettingEngine.SetICEUDPMux 返回的 PacketConn。
// 因此丢包/延迟/抖动/限速作用在 SRTP/RTCP/DTLS 全部报文上，NACK 重传也要再穿一次。
package main

import (
	"encoding/json"
	"fmt"
	"math/rand"
	"net"
	"os"
	"strconv"
	"sync"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

type netemParams struct {
	Loss     float64 `json:"loss"`     // 出方向丢包 0..1（侧车→浏览器）
	InLoss   float64 `json:"inLoss"`   // 入方向丢包 0..1（浏览器→侧车，默认 0）
	DelayMs  int     `json:"delayMs"`  // 单向基础延迟
	JitterMs int     `json:"jitterMs"` // ±均匀抖动
	Kbps     int     `json:"kbps"`     // 0=不限速；>0 时用令牌桶
	BurstMs  int     `json:"burstMs"`  // 桶可缓存的时长，默认 100ms
	Seed     int64   `json:"seed"`
	Note     string  `json:"note"` // 人类可读的档位标签，进日志与 /health
}

var (
	netemMu     sync.RWMutex
	netemCur    netemParams
	netemActive bool
	netemCfg    string
	netemUDAddr string
)

func netemOn() bool { return netemActive }

func netemStatus() map[string]any {
	netemMu.RLock()
	defer netemMu.RUnlock()
	return map[string]any{
		"on": netemActive, "udp": netemUDAddr, "loss": netemCur.Loss, "inLoss": netemCur.InLoss,
		"delayMs": netemCur.DelayMs, "jitterMs": netemCur.JitterMs, "kbps": netemCur.Kbps,
		"seed": netemCur.Seed, "note": netemCur.Note,
	}
}

// netemLoad 每次 /offer 重读一次文件：换档只需刷新页面，不重启服务。
func netemLoad() netemParams {
	p := netemParams{BurstMs: 100, Seed: time.Now().UnixNano()}
	if b, err := os.ReadFile(netemCfg); err == nil {
		_ = json.Unmarshal(b, &p)
	}
	if p.BurstMs <= 0 {
		p.BurstMs = 100
	}
	if p.Kbps < 0 {
		p.Kbps = 0
	}
	netemMu.Lock()
	netemCur = p
	netemMu.Unlock()
	return p
}

func netemInit(se *webrtc.SettingEngine, httpPort int) error {
	netemCfg = os.Getenv("PA_NETEM_CFG")
	if netemCfg == "" {
		return nil // 不设环境变量 = 完全等于 0.6.0 原行为
	}
	switch httpPort {
	case 9800, 9801, 9811:
		return fmt.Errorf("拒绝在 %d 上开 netem（9800/9801=生产主侧车，9811=生产第二路）", httpPort)
	}
	udpPort := httpPort + 1
	if v := os.Getenv("PA_NETEM_UDP_PORT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			udpPort = n
		}
	}
	netemLoad()
	conn, err := net.ListenPacket("udp4", ":"+strconv.Itoa(udpPort))
	if err != nil {
		return fmt.Errorf("netem 监听 udp :%d 失败: %w", udpPort, err)
	}
	inner := ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: conn})
	se.SetICEUDPMux(&netemMux{inner: inner}) // 必须在 NewAPI/NewPeerConnection 之前
	netemActive = true
	netemUDAddr = ":" + strconv.Itoa(udpPort)
	netemMu.RLock()
	p := netemCur
	netemMu.RUnlock()
	logf("*** NETEM 已启用 udp=%d loss=%.2f%% inloss=%.2f%% delay=%dms jitter=±%dms kbps=%d seed=%d  cfg=%s ***",
		udpPort, p.Loss*100, p.InLoss*100, p.DelayMs, p.JitterMs, p.Kbps, p.Seed, netemCfg)
	return nil
}

// ---------------------------------------------------------------- mux 包装

type netemMux struct{ inner ice.UDPMux }

func (m *netemMux) GetConn(ufrag string, addr net.Addr) (net.PacketConn, error) {
	pc, err := m.inner.GetConn(ufrag, addr)
	if err != nil {
		return nil, err
	}
	netemMu.RLock()
	p := netemCur
	netemMu.RUnlock()
	seed := p.Seed
	for i := 0; i < len(ufrag); i++ { // 每个会话用确定性子种子，A/B 可复现
		seed = seed*131 + int64(ufrag[i])
	}
	return &netemConn{pc: pc, p: p, rng: rand.New(rand.NewSource(seed)), last: time.Now()}, nil
}
func (m *netemMux) RemoveConnByUfrag(u string)    { m.inner.RemoveConnByUfrag(u) }
func (m *netemMux) GetListenAddresses() []net.Addr { return m.inner.GetListenAddresses() }
func (m *netemMux) Close() error                  { return m.inner.Close() }

// ---------------------------------------------------------------- 报文层

type netemConn struct {
	pc   net.PacketConn
	p    netemParams
	rng  *rand.Rand
	mu   sync.Mutex
	tok  float64
	last time.Time
}

func (c *netemConn) capBytes() float64 {
	if c.p.Kbps <= 0 {
		return 0
	}
	return float64(c.p.Kbps) * 1000 / 8 * float64(c.p.BurstMs) / 1000
}

// dropLocked 必须在持有 c.mu 时调用。
func (c *netemConn) dropLocked(n int, loss float64) bool {
	if loss > 0 && c.rng.Float64() < loss {
		return true
	}
	if c.p.Kbps <= 0 {
		return false
	}
	now := time.Now()
	if !c.last.IsZero() {
		c.tok += now.Sub(c.last).Seconds() * float64(c.p.Kbps) * 1000 / 8
	}
	c.last = now
	if cap := c.capBytes(); c.tok > cap {
		c.tok = cap
	}
	if float64(n) > c.tok {
		return true
	}
	c.tok -= float64(n)
	return false
}

func (c *netemConn) WriteTo(b []byte, addr net.Addr) (int, error) {
	c.mu.Lock()
	drop := c.dropLocked(len(b), c.p.Loss)
	d := time.Duration(c.p.DelayMs) * time.Millisecond
	if c.p.JitterMs > 0 {
		d += time.Duration(c.rng.Intn(2*c.p.JitterMs+1)-c.p.JitterMs) * time.Millisecond
	}
	c.mu.Unlock()
	if drop {
		return len(b), nil // 像"网络丢了"：本端认为已发出
	}
	if d <= 0 {
		return c.pc.WriteTo(b, addr)
	}
	cp := make([]byte, len(b))
	copy(cp, b) // Pion 可能复用缓冲，必须拷贝
	time.AfterFunc(d, func() { _, _ = c.pc.WriteTo(cp, addr) })
	return len(b), nil
}

func (c *netemConn) ReadFrom(b []byte) (int, net.Addr, error) {
	for {
		n, addr, err := c.pc.ReadFrom(b)
		if err != nil || c.p.InLoss <= 0 {
			return n, addr, err
		}
		c.mu.Lock()
		drop := c.rng.Float64() < c.p.InLoss
		c.mu.Unlock()
		if !drop {
			return n, addr, err
		}
	}
}
```

（其余方法 `LocalAddr/SetDeadline/SetReadDeadline/SetWriteDeadline/Close` 由嵌入的 `net.PacketConn` 提供；`ReadFrom` 用"丢弃后重读"而不是返回 0 字节，避免上层把零长数据报当成合法包。）

## 附录 B：`tee.mjs`（Node→侧车喂帧录制/旁路，~30 行）

```js
// tee.mjs <listenPort> <forwardPort> <outFile>
// 放在 Node 与 netem 侧车之间：一边转发，一边把原始 5 字节头 + Annex-B 落盘（= 侧车 -loop 的输入格式）。
import net from 'node:net';
import fs from 'node:fs';
const [lp, fp, out] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const fd = fs.openSync(out, 'w');
let frames = 0;
net.createServer((c) => {
  const up = net.connect(fp, '127.0.0.1');
  c.on('data', (d) => { try { fs.writeSync(fd, d); } catch {}; up.write(d); });
  up.on('data', (d) => c.write(d));
  c.on('error', () => up.destroy());
  up.on('error', () => c.destroy());
  c.on('close', () => up.destroy());
  up.on('close', () => c.destroy());
}).listen(lp, '127.0.0.1', () => console.log('tee ' + lp + ' -> ' + fp + '  out=' + out));
setInterval(() => console.log('tee frames bytes=' + fs.statSync(out).size), 5000).unref();
```

## 附录 C：`netem.json` 示例（与 §2 矩阵对齐）

```json
{ "loss": 0.03, "inLoss": 0.0, "delayMs": 75, "jitterMs": 60, "kbps": 0, "burstMs": 100, "seed": 20261113, "note": "cell-5 3% RTT150 jit60" }
```

---

*本文件只读分析产物；所有"实施步骤"都需要在 `.p1-avsync/netlab/` 内落地，`app/` 下的生产文件本轮未做任何修改。*
