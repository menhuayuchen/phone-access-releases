# 远控产品对比测试方案（轻屏 vs UU远程 及其他竞品）

> 建立于 2026-11-15 夜（第一轮实测后）。**换会话、换人、隔几个月都要能照着跑。**
> 本文档的价值主要在「第 1 节 测量原则」和「第 6 节 已知坑」——这两节是拿真实错误换来的，不要再犯。

---

## 0. 这份文档解决什么问题

回答三个问题：
1. **我们的产品（轻屏）在同场景下，比竞品（UU远程等）到底差在哪、强在哪？**
2. 差距是**物理必然**（帧率/分辨率更高就该更贵），还是**实现问题**（可以被改掉）？
3. 改完之后**有没有真的变好**？

---

## 1. 测量原则（最重要，违反会导致全盘错误）

### 1.1 码率必须测电脑网卡的「发送」字节，不是「接收」

```powershell
# ✅ 正确：电脑发出的画面流
$a = (Get-NetAdapterStatistics -Name 'WLAN').SentBytes
Start-Sleep -Seconds 15
$b = (Get-NetAdapterStatistics -Name 'WLAN').SentBytes
$mbps = ($b - $a) / 15 / 1KB * 8 / 1024
```

```powershell
# ❌ 错误：这是电脑"收到"的上行控制/反馈流量，不是画面
$rx = (Get-NetAdapterStatistics -Name 'WLAN').ReceivedBytes
```

**为什么会错**：远控画面是电脑 → 手机的单向大流量，控屏输入是手机 → 电脑的小流量。
用 ReceivedBytes 会得到 4~7 Mbps 这种"看起来合理"的数字，但它是控屏输入，跟画面码率无关。
**2026-11-15 第一轮就栽在这上面**，得出过"4K 144fps 只要 4Mbps"这种物理上不成立的结论。

**交叉验证（必做）**：同时读手机端 wlan0 的 rx，两者应该吻合：
```powershell
$adb shell "cat /proc/net/dev | grep wlan0"     # 第 1 列是 rx bytes
```
实测吻合案例：电脑发 35.75 Mbps ↔ 手机收 35.37 Mbps。

### 1.2 不信任任何软件自报的数据

实测（2026-11-15，UU远程 HUD）：

| 场景 | HUD 自报 | 网卡实测 | 可信？ |
|---|---|---|---|
| 静态画面 | 1.5 Mbps | 0.1 Mbps | ❌ 差 15 倍 |
| 动态画面 | 3.8 Mbps | 4.12 Mbps | ✅ 接近 |
| 动态高复杂度 | 45.3 Mbps | 35.75 Mbps | ⚠ 偏高 27% |
| 静态画面帧率 | 142 fps | 无法独立验证 | ❓ |

**结论**：HUD 只能当"趋势参考"，任何写进报告的码率/帧率都必须有独立测量。

### 1.3 切软件必须确认前台（竞品会自己抢回来）

UU远程有前台服务，`adb shell am force-stop` 之后会**自己恢复并抢回前台**。
如果不确认，就会把 A 的流量算到 B 头上（2026-11-15 踩过一次，整组数据作废）。

```powershell
# 切软件后必须确认
for($i=1; $i -le 5; $i++){
  adb shell am force-stop com.netease.uuremote
  Start-Sleep -Seconds 2
  $w = adb shell "dumpsys window | grep -m1 mCurrentFocus"
  if($w -notmatch 'uuremote'){ break }
}
```

### 1.4 每个数值至少测 3 遍

单次测量在这个场景下不可靠（画面内容、编码器状态、网络波动都会影响）。
本次实证：UU 动态画面 3 轮测得 3.40 / 2.48 / **0.13** Mbps，波动极大——只有多轮才能看出"不稳定"这个事实。

### 1.5 区分「初始爆发」和「稳态」

切换画面后编码器会全量重传（I 帧 + 整屏），码率会有数秒到数十秒的尖峰：
- UU 高复杂度画面：切换瞬间 **17.93 Mbps** → 稳定 60 秒后 **0.33 Mbps**
- 测稳态必须等画面静止 60 秒以上

---

## 2. 测试矩阵

### 2.1 画面维度（用户重点：画面变化是竞品调码率的主要依据）

用 `motion-scene.html`（/quality-test.html）构造，5 档：

| 档位 | 构造 | 编码难度 |
|---|---|---|
| `static` | 纯色/静止时钟 | 极低 |
| `slow` | 单个大圆缓慢移动 | 低 |
| `medium` | 横向滚动条纹 | 中 |
| `fast` | 十几个高速运动彩色球 | 中高 |
| `extreme` | 60 个高速球 + 全屏 | 高 |
| `quality-test.html`（静态） | 文字墙 + 渐变噪点 + 1px 棋盘 + 随机噪点 | **极高**（压缩杀手） |
| `quality-test.html?motion=scroll` | 上面那幅图整幅每秒平移 120px | **最高**（≈4K 视频） |

**为什么必须包含 quality-test**：2026-11-15 用"几十个色球"测出 UU 只要 4~5 Mbps，
换成文字墙+噪点后立刻飙到 35.75 Mbps。**简单画面测不出码率上限。**

### 2.2 网络维度（需要管理员权限）

| 档位 | 参数 | 工具 |
|---|---|---|
| N0 | 直连（同 WiFi / Tailscale 直连） | — |
| N1 | 限速 20 Mbps | Clumsy（`tools/clumsy/clumsy.exe`，需管理员） |
| N2 | 限速 5 Mbps | 同上 |
| N3 | 丢包 3% + 延迟 90ms | 同上 |
| N4 | 丢包 8% + 延迟 150ms | 同上 |

**注意**：轻屏有自研 netem（侧车层，build tag `netem`），**只能作用于轻屏自己**；
要和竞品同场对比，必须用**系统级**工具（Clumsy / NetLimiter / 路由器 QoS）。

### 2.3 主机维度

| 档位 | 构造 |
|---|---|
| H0 | 空闲 |
| H1 | CPU 压满（16 核忙循环） |
| H2 | GPU 压（4K 视频播放） |

### 2.4 设备维度（用户特别指出：UU 会按设备能力改编码方式）

| 档位 | 构造 | 观察什么 |
|---|---|---|
| D0 | 正常手机 | 基线 |
| D1 | 手机 CPU 压满（后台跑密集任务） | 竞品是否降低帧率/码率 |
| D2 | 改分辨率 `adb shell wm size 1280x720` | 是否改变编码分辨率 |
| D3 | 改 density `adb shell wm density 320` | 同上 |
| D4 | 低电量/省电模式 | 是否降级 |

**恢复命令**：`adb shell wm size reset` / `adb shell wm density reset`

### 2.5 精选场景表（每次完整回归跑这 8 格）

| # | 画面 | 网络 | 主机 | 目的 |
|---|---|---|---|---|
| 1 | static（quality-test） | N0 | H0 | 静态画质 + 省流量能力 |
| 2 | fast | N0 | H0 | 常规动态 |
| 3 | scroll（quality-test） | N0 | H0 | **码率上限 + 画质极限** |
| 4 | scroll | N1（20M） | H0 | 中带宽自适应 |
| 5 | scroll | N2（5M） | H0 | 低带宽自适应 |
| 6 | scroll | N4（8%丢包150ms） | H0 | 弱网抗性 |
| 7 | scroll | N0 | H1（CPU满） | 主机压力下的抗干扰 |
| 8 | scroll | N0 | H0 | D1 手机压满，看设备自适应 |

**每格每款软件至少 3 轮 × 60 秒。**

---

## 3. 指标与测量方法

| 指标 | 方法 | 精度 | 备注 |
|---|---|---|---|
| **发送码率** | 电脑 WLAN `SentBytes` 增量 | 高 | 见 1.1，唯一可信方式 |
| **手机接收** | 手机 wlan0 rx 增量 | 高 | 用于交叉验证 |
| **手机 CPU/内存** | `adb shell top -b -n 1` 累加主进程+子进程 | 中 | 必须累加子进程（UU 有 `:watchdog`） |
| **电脑 CPU** | `Get-Process .CPU` 两次采样差 ÷ 时间 | 高 | 按路径关键字过滤（如 `PhoneAccess` / `GameViewer`） |
| **GPU** | `nvidia-smi --query-gpu=utilization.gpu,utilization.encoder,power.draw` | 高 | `utilization.encoder` 是 NVENC 占用，关键指标 |
| **手机帧率（轻屏）** | `adb shell dumpsys gfxinfo <pkg>` 两次采样 | 高 | canvas 渲染的 App 可用（实测轻屏 121.8fps） |
| **手机帧率（竞品）** | **无法用软件测** | — | UU 用 SurfaceView，gfxinfo 只统计到 UI（3fps）。只能物理拍屏或 screenrecord（Android 14 受限） |
| **端到端延迟** | 电脑全屏毫秒时钟 → 手机截图 → 读时钟差 | ±300ms | `screencap` 耗时 700ms 导致误差大；改进方向见 §7 |
| **画质** | 手机截图 vs 电脑原图，肉眼看：棋盘锐度/噪点保留/渐变 banding/小字可读性 | 定性 | PSNR 量化是 TODO |
| **冷启动** | `am force-stop` → `monkey` 启动 → 计时到画面出现 | 中 | 需要人工确认"画面出现"的时刻 |
| **手机电流** | `cat /sys/class/power_supply/battery/current_now` | 高 | `dumpsys battery` 在新 Android 上取不到 |

---

## 4. 工具清单与用法

全部在 `phone-access-product/test-tools/`（**已进 git，可复用**；`.p1-avsync/netlab/` 是当时的工作目录，可能被清）：

| 文件 | 用途 |
|---|---|
| `compare-remote.cjs` | 主采集脚本。`--discover` 找包名；`--app=名字 --pkg=包名 --proc=电脑进程关键字 --sec=秒 [--no-restart]` |
| `motion-scene.html` | 5 档画面变化 + 毫秒时钟 + 帧号 |
| `quality-test.html` | 高复杂度压力图（静态）；`?motion=scroll` = 动态 |
| `latency-clock.html` | 纯毫秒时钟（延迟测量专用） |
| `serve-netlab.cjs` | 静态服务（8099），给 kiosk 用 |
| `device-test.cjs` | 轻屏专项：`--case=A` 后台停流转正测试 |
| `clumsy/clumsy.exe` | 网络模拟（需管理员） |
| `README.md` | 依赖、快开、参数、换机器要改什么 |

**kiosk 全屏启动**（手机看到的就是这个画面）：
```powershell
$ud = Join-Path $env:TEMP ('pa-kiosk-' + (Get-Random))
Start-Process chrome -ArgumentList @('--kiosk','--new-window','--no-first-run',
  '--no-default-browser-check', ("--user-data-dir=$ud"),
  'http://127.0.0.1:8099/quality-test.html?motion=scroll')
```

**关键包名**：轻屏 `com.lightscreen.app`；UU远程 `com.netease.uuremote`（电脑端是 `D:\uu远程\GameViewer\bin\GameViewerLauncher.exe`，引擎进程 `GameViewer.exe`）。

---

## 5. 单格执行 SOP

```
1. 启动 kiosk 到目标画面 → 等 12 秒
2. 切到目标软件（循环 force-stop 竞品 → 启动 → dumpsys 确认前台）
3. 等 20~60 秒（首次连接/全量传输收敛；测稳态必须等 60s）
4. 跑 3 轮测量，每轮：
   - 记 SentBytes 起点 → 15 秒 → 记终点 → 算 Mbps
   - nvidia-smi 记 GPU/NVENC/功耗
   - adb 记手机 CPU/PSS/温度
5. 手机截图（画质）
6. 切下一款软件，重复 2~5
7. 数据写进 §8 的表格
```

---

## 6. 已知坑（都是踩过的）

| 坑 | 现象 | 解法 |
|---|---|---|
| **码率测反方向** | 4K 144fps 只有 4Mbps（不可能） | 测 SentBytes，见 §1.1 |
| **竞品抢前台** | force-stop 后画面还是竞品，流量算错 | 循环 force-stop + dumpsys 确认 |
| **简单画面测不出上限** | 两者码率都很低，看起来"差不多" | 用 quality-test（文字墙+噪点+棋盘） |
| **初始爆发当稳态** | 切换瞬间测到 17.93 Mbps | 等 60 秒再测 |
| **`dumpsys gfxinfo` 对 SurfaceView 无效** | 竞品只统计到 3fps | 竞品帧率只能物理拍屏 |
| **`screenrecord` 在 Android 14 受限** | `/data/local/tmp` 权限拒绝、`exec-out` 不返回 EOF | 放弃，改用帧号法或物理拍屏 |
| **`dumpsys battery` 无电流** | 取到 null | 改读 `/sys/class/power_supply/battery/current_now` |
| **PowerShell 5.1 不认 `??`** | 脚本解析报错 | 用 `if(...){...}else{...}` |
| **PowerShell 重定向损坏二进制** | 截图/录屏文件打不开 | 用 `adb pull`，或 `cmd /c "... > file"` |
| **线程/进程匹配误伤** | `--proc=GameViewer` 匹配到 msedgewebview2 | 逐进程打印核对名称与路径 |
| **手机端 top 只取主进程** | 低估竞品 CPU（它有多进程） | 累加 `pkg` 和 `pkg:*` 全部进程 |
| **手机系统锁 60Hz**（2026-11-16 新增） | 没进性能模式时，非游戏应用被系统锁 60Hz → 竞品呈现只有 60fps、手机 CPU 也偏低，看上去「它更差/更省」，其实是模式不同 | **两边都先开「游戏助手 → GT 性能模式」再用 `dumpsys display` 的 `mActiveModeId` 确认是 120Hz（modeId 6）才开始测**；否则帧率与手机负担的对比全部作废 |

---

## 7. 待改进的测量（以后要补）

1. **端到端延迟**：现在截图法 ±300ms 误差太大。
   改进：`screenrecord` 录 4 秒 → 逐帧提取滚动条纹的相位差 → 精度可到 ±16ms。
   或物理拍屏（一台相机同时拍电脑和手机屏幕）。
2. **画质 PSNR**：手机截图 vs 电脑原图，先对齐（静态画面易对齐），再用 ffmpeg 算 PSNR/SSIM。
3. **竞品帧率**：物理拍屏（用另一台手机以 240fps 拍屏，数帧号跳变）。
4. **弱网**：Clumsy 授权后补 N1~N4。
5. **冷启动**：两款软件各测 5 次取中位数。
6. **手机耗电**：用 `/sys/class/power_supply/battery/current_now` 积分 5 分钟。

---

## 8. 已测结果（2026-11-15 首轮，供后续对照）

条件：RMX8899（Android 16）/ 同 WiFi / 4K 压力图 / 各 3 轮。

### 8.1 动态高复杂度（`quality-test.html?motion=scroll`）

| 指标 | 轻屏 | UU远程 |
|---|---|---|
| 发送码率 | **51.8 / 51.8 / 52.2 Mbps** | 35.75 Mbps（波动大） |
| NVENC 编码器 | 22.6% | **73.6%** |
| 电脑 CPU | **4.8 核** | 0.04 核 |
| 手机 CPU | **217%** | 94.9% |
| 手机 PSS | **184.6 MB** | 291.4 MB |
| GPU 整体 / 功耗 | 34.4% / 32.5W | 27.1% / 33.8W |

**画质**（同一张压力图肉眼对比）：
- 轻屏：1px 棋盘竖纹**完整可辨**、随机噪点保留、渐变平滑
- UU：棋盘**糊成灰面**、噪点大量抹掉、渐变**明显色带**

### 8.2 静态高复杂度（`quality-test.html`，稳态）

| 指标 | 轻屏 | UU远程 |
|---|---|---|
| 码率（稳态） | **0.03~0.05 Mbps** | 0.33~0.48 Mbps |
| 码率（切换瞬间） | — | 17.93 Mbps |
| 画质 | 棋盘/噪点/渐变**全部清晰** | 明显下降 |

### 8.3 常规动态（fast，几十个色球）—— 码率数据因方向错误不可用，CPU/GPU 部分可用

| 指标 | 轻屏 | UU远程 |
|---|---|---|
| 手机 CPU | 210% | 80% |
| 电脑 CPU | 4.9 核 | 0.1 核 |
| NVENC | 20.4% | 57.6% |

### 8.4 延迟（截图法，±300ms 误差，仅供参考）

| 软件 | 延迟 |
|---|---|
| 轻屏 | ~282 ms |
| UU远程 | ~163~184 ms |

### 8.5 手机帧率

- 轻屏：`gfxinfo` 实测 **121.8 fps**（Janky 0.25%），与配置 120fps 一致
- UU：自报 142~145 fps，**无法独立验证**（SurfaceView）

---

## 9. 由本轮数据得出的改进方向（轻屏侧）

| 优先级 | 方向 | 依据 |
|---|---|---|
| **P0** | **静态/低变化时降帧率**（120 → 15~30） | 静态下轻屏仍 120fps 全速编码（CPU 203%），而画面没变，纯浪费 |
| **P0** | **把 ffmpeg 的 CPU 侧转换搬到 GPU** | 4.8 核里约 2.6 核是 `hwdownload + format + scale`；UU 同样编码负载只用 0.04 核 |
| P1 | 码率按画面复杂度自适应 | 现在固定 50Mbps，静态时也应能降到极低 |
| P2 | 学 UU 的「按设备能力改编码方式」 | 竞品会根据终端能力切换编码档位，我们目前固定一套 |
| P3 | 延迟对标 | UU 163~184ms vs 轻屏 282ms（待精确测量确认） |

**注**：P0 两条互不冲突——降帧率省的是"编解码与传输"，转 GPU 省的是"格式转换"。

---

## 10. 测试收尾（每次测完必做，否则会留下大量残留）

**踩过的坑**：2026-11-15 首轮跑完，留下 **40 个 kiosk Chrome 进程 + 740 MB 临时目录**，
原因是关闭命令用窗口标题匹配（`^\d{10,}$`）而 kiosk 标题实际是 `1794752595822 - Google Chrome`，没匹配上。

**正确清理方式**：按 `--user-data-dir` 精确匹配，连带子进程一起杀。

```powershell
# ① 清 kiosk 浏览器（按 user-data-dir 精确匹配，不会误伤用户自己的 Chrome）
$victims = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Where-Object { $_.CommandLine -match 'pa-kiosk' }
foreach($v in $victims){
  $dir = ($v.CommandLine -replace '.*--user-data-dir=([^\s"]+).*','$1')
  Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
    Where-Object { $_.CommandLine -match [regex]::Escape($dir) } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

# ② 删临时目录（每个约 150 MB）
Get-ChildItem $env:TEMP -Directory -Filter 'pa-kiosk-*' | Remove-Item -Recurse -Force

# ③ 停静态服务
$c = Get-NetTCPConnection -LocalPort 8099 -State Listen -ErrorAction SilentlyContinue
if($c){ Stop-Process -Id $c.OwningProcess -Force }

# ④ 手机回桌面，别把 App 留在前台
adb shell am force-stop com.lightscreen.app
adb shell am force-stop com.netease.uuremote
adb shell input keyevent KEYCODE_HOME

# ⑤ 确认生产没被动过（这是最要紧的）
foreach($p in 8660,9801){ Get-NetTCPConnection -LocalPort $p -State Listen -ErrorAction SilentlyContinue | Select-Object LocalPort,OwningProcess }
```

**不要动的东西**：
- 生产轻屏进程（`screen-server` / `rtc-h264` / `capture` / `audio` / `supervise`）——这是日常服务
- 竞品电脑端的开机自启进程（如 UU 的 `GameViewer*`）——那是用户自己的配置
- `runs/` 里的测试数据（几十 MB，是复盘的依据）
