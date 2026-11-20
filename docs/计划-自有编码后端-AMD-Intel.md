# 计划：自有编码后端补 AMD(AMF) 与 Intel(oneVPL/QSV)

> 用户决策（2026-11-19）：**做 B** —— 不用塞第三方 ffmpeg，自己写编码后端；
> 理由：**必须有自己的控制 + 总包体要小**。用户原话里同时提醒"这很危险你要注意"。

---

## 0. 现状（已核实的代码事实）

| 厂商 | 当前走哪条 | 能力上限 | 证据 |
|---|---|---|---|
| NVIDIA | ① 自研 `nvenc.exe`（DXGI 抓帧 → VideoProcessor → NVENC，**双路**）② ffmpeg `hevc_nvenc` 兜底 | 2560×1600@120+、双路、静止 ~0.04 核 | `app/nvenc-dual.cs`、AGENTS §2 |
| AMD | 只有 ffmpeg **`h264_mf`**（Media Foundation 编码 MFT，AMD 上可能落到 VCN 硬件） | 硬件可用 → 1920@60/20M；仅软编 → 1600@30/12M。**无 HEVC** | `screen-server.mjs` 的 `H264_MF_HW` 探测 |
| Intel | 同 AMD（QSV 走 MF） | 同上 | 同上 |

生产 ffmpeg 只编进了 3 个编码器：`h264_mf`、`h264_nvenc`、`hevc_nvenc`（无 amf/qsv/libx264）。

---

## 1. 为什么选"自有后端"而不是换 ffmpeg

| 维度 | 换完整 ffmpeg（方案 A） | 自有后端（方案 B，已选） |
|---|---|---|
| 包体 | **+25 MB 左右** | 每个后端 exe **~40 KB**（探针 8.5 KB） |
| 控制力 | 受 ffmpeg 参数/版本摆布 | 自己掌握抓帧→缩放→编码整条链 |
| 零拷贝 | 做不到（ddagrab d3d11 直喂只对我们手搓的 nvenc 通） | **可以复用同一套 DXGI+VideoProcessor 管线** |
| 风险 | 低（只是多一条分支） | **高：接口手搓、必须有真机验证** |

---

## 2. 铁律（先立规矩，再写代码）

1. **探针先行**：任何后端必须先有独立探针（`app/enc-probe.cs` 已建），只做"加载运行时 → 初始化 → 创建编码器组件"，
   **不进生产链路**。探针在目标机器上不通过 → 这个后端一律不启用。
2. **默认关闭 + 按后端灰度**：`screen.h264.encoders = { nvidia: true, amd: false, intel: false }`，
   没有真机验证过的后端**不许给用户**。
3. **失败必须安全**：任何异常 → 记一行 `[amf]/[qsv] ...` → 回落到现有 `h264_mf` 路径，**不许黑屏、不许重连风暴**。
4. **NVIDIA 路径一行不改**：现有 `nvenc-dual.cs` 与 ffmpeg 分支保持原样；新后端只在 `nvenc` 不可用时才考虑。
5. **包体预算**：每个后端 exe ≤ 200KB；不允许引入 NuGet/大 SDK 运行时；Intel 侧运行时要先确认"随驱动自带还是要我们带"。

---

## 3. 已完成（2026-11-19）

- `app/enc-probe.cs`（**8.5 KB**）：探测 AMF 与 oneVPL。
- 本机实测（只有 NVIDIA）：
  - `amfrt64.dll` **能加载**，但 `AMFInit` 在 1.4.36/1.4.30/1.4.24/1.4.18/1.4.9 全部 **rc=1（失败）**
    → 证明"有 DLL ≠ 有设备"，**探测不会误报**（这点很关键：ffmpeg 当年就因为探测通过、实际编不了踩过坑）。
  - Intel 侧 `libvpl.dll` / `libmfxhw64.dll` **都不存在** → 说明 Intel 后端除了写代码，**还要解决运行时来源**：
    随 Intel 驱动安装的机器才有；没装的机器要么我们带（+1~2MB），要么直接回落 MF。

---

## 4. 后续步骤（每步都要能独立回退）

| 步 | 做什么 | 验收 |
|---|---|---|
| 1 | 探针补齐"真正创建会话"：AMF `CreateComponent` 用正确 GUID + oneVPL `MFXCreateSession`（需结构体） | 在**真实 AMD/Intel 机器**上探针 exit=0 |
| 2 | 写 `amf-dual.cs`：复用 `nvenc-dual.cs` 的 DXGI 抓帧 + VideoProcessor 缩放段，只换编码段；单路先跑通 | AMD 机器上出首帧、`decode=present`、无花屏 |
| 3 | `amf-dual.cs` 双路 + 热改（码率/帧率） | 双路同比例、主路不受影响 |
| 4 | `qsv-dual.cs`（oneVPL）：同上 | Intel 机器上出首帧 |
| 5 | 服务端 `NATIVE_ENC_EXE` 选择器：nvidia → amd → intel → ffmpeg `h264_mf`；每次启动打一行"选了谁、为什么" | 日志可归因；配置开关可强制指定 |
| 6 | 真机矩阵回归：AMD 集显 / AMD 独显 / Intel 集显 / NVIDIA 各一台 | 每台：帧率、CPU、码率、断线恢复 |

---

## 5. 风险清单（用户提醒"很危险"，逐条对应措施）

| 风险 | 措施 |
|---|---|
| 手搓厂商接口写错 → 生产黑屏 | 探针隔离；后端默认关闭；任何失败回落 `h264_mf`；NVIDIA 路径不动 |
| 没有 AMD/Intel 机器 → 写出"看着对、跑不了"的代码 | **不许在未验证前开启**；文档/日志里明确标注"未验证" |
| Intel 运行时缺 DLL（本机已实证缺） | 选路前先 `LoadLibrary` 探测；缺就跳过，不报错 |
| AMF 版本差异（1.4.x 各版本 GUID/结构不同） | 探针里遍历多版本；只用"探到了"的那一版 |
| 包体膨胀 | 每个 exe ≤200KB；禁 NuGet；Intel 运行时若需自带，先评估体积再决定 |
| 与 ffmpeg 抓屏冲突（DXGI 单消费者） | 复用 nvenc 的"单进程一次抓帧、多路编码"模型；服务端保证只有一条采集链 |

---

## 6. 需要用户提供的东西（否则第 1 步之后无法推进）

- 一台 **AMD** 机器（有 Radeon 核显或独显，装 Adrenalin 驱动）
- 一台 **Intel** 机器（有核显，且 `libvpl.dll` 或 `libmfxhw64.dll` 存在 —— 探针会直接告诉我们）
- 允许在这两台上跑我们的探针（**只读探测，不装服务、不改系统**）

---

## 7. 重大发现（2026-11-19）：这台开发机**其实有 AMD 核显**，只是被关掉了

```
FriendlyName : AMD Radeon(TM) 610M
InstanceId   : PCI\VEN_1002&DEV_164E&SUBSYS_3E2617AA&REV_D8
Status       : Unknown / Disconnected
Problem      : CM_PROB_PHANTOM（Code 45：设备当前未连接）
DriverStore  : u0196529.inf_amd64_...（AMD 显示驱动包**已经在系统里**）
```

含义（三条，都很重要）：

1. **CPU 厂商和编码器无关**：这台是 **AMD CPU（Ryzen 9 8945HX）+ NVIDIA GPU（RTX 5070）**，
   现在走 NVENC 完全正常 —— 证明"AMD CPU"不影响编码选路。决定后端的是 **GPU 厂商**。
2. `DEV_164E` = Ryzen 7000/8000 系的 **Raphael iGPU（RDNA2，带 VCN 编码单元）**，
   **硬件在、驱动包也在**，但设备处于 **Code 45（phantom / 未连接）** —— 典型是 BIOS 里设成了
   "独显直连 / Discrete only"，核显被断电不枚举。
3. 因此 `AMFInit` 在本机所有版本都返回 rc=1 —— **不是代码问题，是没有可用设备**（这条已用探针证实）。

### 由此产生的新路径（能省掉"必须再找一台机器"）

| 选项 | 做法 | 代价/风险 |
|---|---|---|
| **A. 开核显（最省事）** | 进 BIOS 把图形模式改成 **Hybrid / iGPU enabled**（联想机型通常在 `Advanced → Graphics Device`），重启后 610M 会枚举出来；`amfrt64.dll` 已在，AMF 应能初始化 | **要重启、要动 BIOS**；切回独显直连可复原；个别机型切 Hybrid 后亮度/刷新率设置会变（可改回） |
| B. 另找一台 AMD 机器 | 用第 2 节方案 A 的测试包 | 需要第二台机器 |
| C. 先写代码、硬锁关闭 | `amf-dual.cs` / `qsv-dual.cs` 写出来但配置默认 `false` | 违反第 2 节铁律①的精神，**只在用户明确同意时做** |

> 若走 A：验证顺序是先跑 `enc-probe.exe amf`（30 秒），看到 `CreateComponent(HEVC) rc=0` 才开始写编码器；
> 看不到就说明 iGPU 虽然枚举了但 VCN 不可用（例如 610M 是 2 CU 的低端核显，编码能力有限），
> 那就直接判"这台只能测初始化，不能测性能"。

### Intel 侧的现实

本机**没有任何 Intel GPU**，所以 Intel 后端（oneVPL）在这里**无法验证**，只能：
- 靠别人机器（测试包 / SSH）；或
- 先写代码并硬锁关闭（同选项 C）。
且注意：**很多 Intel 机器根本没装 oneVPL 运行时**（本机就 `libvpl.dll`、`libmfxhw64.dll` 都不存在），
"补 Intel" 的工作量取决于"要不要我们自带运行时"（约 1~2MB），这个要单独决策。
---

## 8. 2026-11-20 实测：核显开启成功，但 **AMF 手搓走到死路 → 改走 Media Foundation**

### 8.1 用户操作
Legion Zone → 显卡模式：**独显 → 智能**（要求重启）。重启后：

```
AMD Radeon(TM) 610M   Status=OK      ← 之前是 Unknown / Code 45
```

**关键进展**：AMF 运行时初始化成功

```
[amf] AMFInit(1.4.36.0) -> rc=0（成功）      ← 之前全版本 rc=1
[amf] CreateComponent(HEVC) -> rc=11665408   ← 0x00B20000
```

### 8.2 AMF 为什么走不通（实测证据，不是猜）
1. **vtable 槽位对不上**：`enc-probe2.exe ver` 逐个槽试 `GetAMFVersion`，
   slot3 返回非零、slot4~6 返回 0 但写出来的是**指针值**（如 1888706528），
   说明 AMF 1.4.36 的 `AMFFactory` 布局**不是**我假设的 `[QI,AddRef,Release,CreateComponent,...]`。
2. `System32` 里**只有 `amfrt64.dll`（144KB 加载器）**，没有 `amdh264enc64.dll` / `amdh265enc64.dll`。
3. GitHub raw / jsdelivr 取 AMF 头文件都失败（超时 / 403）→ **没有权威头文件就要继续猜 ABI**。

结论：**手搓 AMF = 赌博**，与"不能被用户当试验品"的铁律冲突。**暂停 AMF 路线**。

### 8.3 改走 Media Foundation（更稳、且一套覆盖 AMD + Intel）
实测：**AMD 610M 的 MF 硬件 H.264 编码可用**（这是生产 ffmpeg `h264_mf` 用的同一条路）：

```
ffmpeg -f lavfi -i color=black:s=1280x720:r=60 -t 2 -pix_fmt nv12 \
       -c:v h264_mf -hw_encoding 1 -b:v 6000k -f null -      → 退出码 0
```

| 维度 | 手搓 AMF | Media Foundation MFT |
|---|---|---|
| 接口文档 | 未公开、无头文件 | **微软官方文档** |
| 覆盖 | 只 AMD | **AMD + Intel**（两家都把编码器注册成 MF 变换） |
| 本机可测 | 只有初始化通 | **已有可用证据**（h264_mf 硬件编码成功） |
| 包体 | ~40KB | 同样几十 KB（自己写 exe，不塞 ffmpeg） |
| 缺口 | 需要魔改 ABI | 需要写 MFT 枚举/配置/送帧（工作量中等，但可控） |

**新计划**：写 `mfenc.exe`（DXGI 抓帧 → VideoProcessor → NV12 → MF HEVC/H.264 编码 MFT），
一套后端同时解决 AMD 与 Intel；NVIDIA 继续走现有 `nvenc.exe`（一行不改）。
第一步是 `mf-probe.exe`：`MFTEnumEx` 列出所有视频编码器 MFT，确认**有没有 AMD/Intel 的 HEVC 编码 MFT**
（有 → 2K HEVC 可做；没有 → AMD 只能 H.264 1080p，和现在 `h264_mf` 能力相同，就没必要自研了）。

### 8.4 仍未验证的风险
`/health` 显示 `mode=mjpeg`、`nvenc 未运行`、`viewers=0` —— 那是**没有观众时的正常空闲态**，
不能据此判断"混合模式把 NVENC 零拷贝搞坏了"。要验证必须有一个真实观众连上再看帧率。
---

## 9. 2026-11-20 决定性结果：非 N 卡**可以做 HEVC 硬编**（Media Foundation 路线）

`app/mf-probe.cs`（7.5KB，只读枚举）实测本机（AMD 610M + NVIDIA 5070 同时在场）：

```
=== 视频编码器 MFT 枚举（按输出格式过滤）===
[H.264] 找到 5 个：NVIDIA H.264 Encoder MFT / H264 Encoder MFT / **AMDh264Encoder ×2** / Microsoft AVC DX12 Encoder
[HEVC ] 找到 5 个：NVIDIA HEVC Encoder MFT / **AMDh265Encoder ×2** / HEVCVideoExtensionEncoder / Microsoft HEVC DX12 Encoder
[HEVS ] 找到 0 个（HEVC Main10 不可用）
```

**结论（三条，都很关键）**：
1. **AMD 核显有 HEVC 硬件编码器**（`AMDh265Encoder`）→ 自研 MF 后端能拿到 2K HEVC，
   不再是"只能 H.264 1080p"。**这条路值得做。**
2. **一套 MF 代码同时覆盖 AMD 与 Intel**（Intel 也注册同族 MFT），省掉分别手搓 AMF/QSV 的一半工作。
3. **HEVC Main10（10bit）没有任何编码器** → 10bit/4K HDR 不在当前能力范围内，别承诺。

另外发现两个"通用编码器"：
- `Microsoft HEVC DX12 Encoder` / `Microsoft AVC DX12 Encoder`：**系统自带的 DX12 编码 MFT**，
  理论上任何 DX12 GPU 都能用 —— 如果它性能可接受，可以作为"兜底后端"，
  但画质/延迟未知，**必须先测**，不能当作主力。
- `HEVCVideoExtensionEncoder`：来自"HEVC 视频扩展"包，属于**软件/混合**编码，不能当硬编依赖。

### 下一步（不需要再猜任何 ABI）
`mf-enc-test.exe`：激活 `AMDh265Encoder` → 设 NV12 输入/HEVC 输出 → 喂 N 帧 → 报告
「产出字节数 / 实际 fps / 首个 IDR 大小 / 是否报错」。这一步通过后，再把
「DXGI 抓帧 → VideoProcessor → NV12 → MF 编码」串成 `mf-dual.cs`（与 nvenc-dual 同构，NVIDIA 路径不动）。
---

## 10. 2026-11-20 真机事故：混合显卡模式 100% 黑屏 → 已修（快速回落）

**用户现场**："用设备连接上了，没有画面，但可以操控。"

**根因链（实测）**：
1. Legion Zone 显卡模式切「智能」后，**显示输出改由 AMD 610M 驱动**（`610M=2560x1600`、`RTX 5070` 无分辨率）。
2. 我们的零拷贝链路 = **DXGI 复制"显示输出"的帧 → 直接喂 NVENC**。帧在 iGPU 上，NVIDIA 拿不到：
   `OpenEncodeSessionEx` 全版本失败（api13/12/10/9 → rc=15，api11 → rc=1）。
3. `nvenc.exe` 存活 **217~478ms** 就退出；服务端旧逻辑要"连续 4 次 + 有观众"才回落，
   而且这个错误是**确定性设备不匹配**（不是 MapInputResource 那种瞬时资源），重试毫无意义。
4. 视频链路空转 → **没画面**；输入通道独立 → **能操控**。

**修法（`screen-server.mjs` 原生 stderr 处理）**：见到 `FAIL: init stream` / `OpenEncodeSessionEx`
就认定"设备不匹配"，**立刻**设 `nativeDownUntil = now + 10min`、写 `lastError`、200ms 后
`h264ForceRestart('native-device-mismatch')` → 走 ffmpeg 路径（`hevc_nvenc` + 过滤器，CPU 中转）。

**实测修复后**：
```
[native] 初始化失败且属设备不匹配类 -> 10 分钟冷却，改用 ffmpeg（第 1 次）
重建编码器（native-device-mismatch）
[switch] 切档中断 1137ms → 首帧回来 2560x1600@120 codec=hevc
video-probe 探针：120 帧/秒、关键帧正常、最大缺口 <53ms
```

**代价（要记住）**：混合模式下零拷贝不可用（`零拷贝=不可用（走过滤器）`），改走
`ddagrab → CPU 下载 → swscale → hevc_nvenc`，**CPU 明显更高**（ffmpeg 进程持续吃 CPU）。
真正的正解是"混合模式用核显编码器"（AMD MF / Intel oneVPL），也就是 §9 正在做的 MF 后端。

**顺带确认**：产品不该假设"显示在 N 卡上"。任何双显卡笔记本（混合模式）、台式机接核显输出，
都会命中这条 —— **必须检测 + 回落，永不黑屏**（task-4）。
---

## 11. 2026-11-20 **AMD HEVC 编码器实测通过**（mf-enc-test，系统内存输入）

`app/mf-enc-test.cs`（子会话实现，48.7KB，独立 exe，不进生产）实测 **AMDh265Encoder**：

| 项 | 结果 |
|---|---|
| MFT | `AMDh265Encoder`（ActivateObject 走 IMFActivate vtable 槽 33，rc=0） |
| 1280×720@60 / 6M | 180/180 帧、**60.0fps**、1.24MB；吞吐上限 **605fps** |
| **2560×1600@60 / 40M** | 180/180 帧、**60.0fps**、1.74MB；吞吐上限 **162fps（≥2.7 倍实时余量）** |
| 首帧 | 720p=19,241B；1600p=**47,291B**；NAL 序列 `AUD+VPS+SPS+PPS+CRA`，起始码 `00 00 00 01` → **合法 HEVC IRAP，可解** |
| 是否必须 D3D11 纹理 | **不必须**：系统内存 NV12 + MFCreateMemoryBuffer/Sample 直接喂通 |

**结论**：非 N 卡做 **2K HEVC 硬编**在技术上成立；我们自己的后端可以走
「GPU 缩放 → NV12 回读 → MF 编码」，替掉现在吃 6 核的 `hwdownload→BGRA→lanczos`。

### 子会话踩到的 6 个坑（写下来，做 mf-dual.cs 时别再踩）
1. `csc v4.0.30319` 只支持 **C# 5**：数字分隔符（`10_000_000L`）、对象初始化器里写分号都会编译错，
   而 PowerShell 里 stderr 关键字判断不可靠 → **只能看 `$LASTEXITCODE`**。
2. **`AMDh265Encoder` 在"暂无输出"时返回 `E_UNEXPECTED 0x8000FFFF`**，不是文档写的
   `MF_E_TRANSFORM_NEED_MORE_INPUT`。当成失败会误报 + 刷屏（实测 180 次）。
3. **EOS 后尾帧要真实 sleep** 才吐；立即轮询 3 次就放弃 → 180 帧只出 164（丢 16 帧）。
4. `GetOutputStreamInfo` flags=`0x103` → **PROVIDES_SAMPLES(0x100) 为真，ProcessOutput 的 pSample 必须传 NULL**。
5. 关键帧判定别"遇到每帧开头的 AUD(35) 就 return false" → 会假报 key=0。
6. 逐像素造帧若算进计时窗口会严重压低 fps（1600p 从 148 掉到失真）→ 预生成底图 + memcpy 滚动。

### 延迟的另一个真凶（已修，独立于编码器）
ffmpeg 命令里 `-bufsize = 2×码率`（20M → 40Mbit）等于**编码器内可排队 2 秒**。
改为 **0.5×码率**（实测新命令行 `bufsize=6000K`@12M）后 `touchMs p90` 从 **42ms → 10ms**。
---

## 12. 2026-11-20 `mf-dual.exe` 原型跑通（自研管线，替代 ffmpeg）

`app/mf-dual.cs`（50KB）+ `app/bin/mf-dual.exe`。命令行：`mf-dual.exe test <W> <H> <fps> <kbps> <outPath> <seconds>`

### 实测（混合模式，桌面 2560×1600，显示在 AMD 610M）

| | 1280×800@60 / 12M | 2560×1600@60 / 40M |
|---|---|---|
| 编码帧 | 180/180 | 180/180 |
| 实际 fps | **57.9（96.5%）** | **45.8（76%）** |
| 字节 / 首帧 | 1.07MB / 118KB | 3.41MB / 368KB |
| 总 CPU 平均/峰值 | 0.12 / 0.18 核 | 0.19 / 0.28 核 |
| **抓帧+缩放+回读 CPU** | **0.07 核** | **0.08 核** |

对比生产 ffmpeg 路径（同场景同档位）：**1.34 / 4.82 / 6.82 核** → 自研管线快 60~80 倍的 CPU 代价。
适配器自动选中 `AMD Radeon 610M`（判据：`EnumOutputs(0)` + `DuplicateOutput` 成功，**没写死索引**）；
MFT 自动选 `AMDh265Encoder`（AMD>Intel>MS DX12 优先级）。

### 唯一剩余卡点：单 staging 的 `Map` 是 GPU 同步等待
分段计时：`grab+blit=0.21ms / readback=10.97ms / mf_submit=0.59ms / drain=0.08ms`；
readback 内部 `copyres=0.00 / map=10.58 / memcpy=0.34 / unmap=0.01`。
CPU 只有 0.07 核 → **纯等待**，不是算力不够。解法：**双 staging 轮换，Map 上一帧**（预计 1600p 回到 60fps）。

### SharpDX VideoProcessor 的坑（做后续版本必看）
1. `new Device(DriverType.Hardware)` 会取 adapter 0 —— 混合模式下**不保证有显示输出**。必须
   `Factory1 → GetAdapter1(i) → GetOutputCount()>0 → 在该 adapter 建 Device → DuplicateOutput 成功`。
2. **E_INVALIDARG 元凶**：不要做"持久 BGRA 中转纹理 + 复用 InputView"；正确做法（同 nvenc-dual）：
   **每帧对 duplication surface 新建 InputView 再 Blit**；NV12 目标用 Default 纹理（跨帧保留），
   桌面静止时直接复用回读 —— 这一条把 47.8fps 提到 57.9fps。
3. NV12 staging 布局：Y 从 `DataPointer`（pitch=`RowPitch`）；UV 在 `DataPointer + RowPitch*Height`；
   **不要假设 `RowPitch == Width`**。
4. VP 描述符：`InputFrameFormat=Progressive`、`Usage=PlaybackNormal`；NV12 目标纹理必须
   `BindFlags.RenderTarget`；staging 必须 `Usage.Staging + BindFlags.None + CpuAccessFlags.Read`。
5. `csc v4.0.30319` 是 **C# 5**：不能 `out bool x` 内联声明。

### 验证手段的坑
生产 ffmpeg 是 `--disable-everything`：**没有 raw HEVC demuxer**（`-f hevc` 报 Unknown input format）。
所以裸 `.h265` 不能用它解码验证；本轮的替代验证 = 全文件 NAL 扫描
（363 NAL、bad header 0、`AUD=180`/`TRAIL_R=179`/`CRA=1`/VPS+SPS+PPS 各 1）。**后续要真解码验证，得换完整 ffmpeg 或先封 MP4。**
---

## 13. 2026-11-20 `mf-dual` 在独显上达到 60fps（并修掉两个真 bug）

**环境**：显卡模式切回独显，显示输出 = NVIDIA RTX 5070 2560×1600；MFT = `NVIDIA HEVC Encoder MFT`。

### 实测（同一份自研代码，独显）

| 档位 | fps | CPU（均值/峰值） |
|---|---|---|
| **2560×1600@60** | **59.2（loop 60.0）** | **0.23 / 0.34 核** |
| 1280×800@60 | 59.2（loop 60.0） | 0.15 / 0.21 核 |
| 2560×1600@**120** | 197fps 上限 | 0.54 核 |

对比生产 ffmpeg 同档位（2560×1600@60 ≈ **6.82 核**）→ **CPU 低约 30 倍**，且这是我们自己的代码。
NAL 验证：984 NAL / 480 帧，`AUD=480`、`TRAIL_R=472`、VPS/SPS/PPS 各 8、IRAP 8、**bad_header=0**。

### 修掉的两个真 bug（都会在生产里咬人）
1. **死 MFT 被优先选中**：AMD 核显消失后，`AMDh265Encoder` 仍在 `MFTEnumEx` 列表里，但
   `ActivateObject=0x8007000E`。原来"按名字优先级选"→ 直接失败。
   **改成：按优先级逐个真 `ActivateObject`，失败顺延**。
2. **`MF_E_NOTACCEPTING` 常量写错**：代码写成 `0xC00D36DA`，实际是 **`0xC00D36B5`**。
   异步 MFT 的"忙"被当成致命错误 → 第 2 帧就 `FAIL ProcessInput`。

### 双 staging 的实际收益（比预期小，但结论清楚）
`Map` 从 1.10ms → 0.76ms，>2ms 阻塞帧 49~68 → 29~44，@200fps 时 CPU 0.69 → 0.54 核。
**残留 0.7~1.0ms 是驱动每帧固定成本**，双槽只能削掉约 0.3ms 纯等待。
（历史 45.8fps 复现不了 —— 那是 AMD 610M 的 VP+MFT 路径，NVIDIA 上 Map 只要 1.1ms。）

### 接入生产还缺的四件事（清单，别漏）
1. **WS 协议模式**：现在只有 `test` 模式写文件；要按 nvenc-dual 的方式把帧打到 stdout
   （9 字节头 `ts u32BE ‖ flags u8 ‖ len u32BE` + 首帧 init JSON）。
2. **GOP**：MFT 默认 1 秒；生产要求 **2 秒**，需显式设 IDR 周期（对应 `nvenc-dual.cs:57` 那条结论）。
3. **按厂商选后端 + 默认关闭**：`nvidia → nvenc`（不动）、`amd/intel → mf-dual`（`screen.h264.encoders.mf=false` 灰度），
   任何失败回落 ffmpeg `h264_mf`。
4. **异步 MFT 用事件而非轮询**：目前每帧 1 次无效重试（`not_accept ≈ 480/480`），
   应改用 `METransformNeedInput/HaveOutput`；不改也能跑，但白费 CPU。
5. （可选）D3D11 纹理直喂 MFT，彻底消掉回读。
---

## 14. 后端定位（2026-11-20，用户纠正后明确）

用户指出："我们原本不也是自研了一个 ffmpeg，CPU 占用本来就不是很高。" —— 我之前拿 `ffmpeg = 6.82 核` 和
`mf-dual = 0.23 核` 对比，**对比对象错了**：6.82 核是"混合模式下被迫回落到 ffmpeg 路径"的数字，
不是我们原本的零拷贝。三个后端的正确定位：

| 后端 | 归属 | 适用场景 | CPU（2560×1600@60） |
|---|---|---|---|
| `nvenc.exe` | **我们自研**（DXGI 零拷贝 → NVENC） | **独显 + NVIDIA（首选）** | **≈0.04 核** |
| `mf-dual.exe` | **我们自研**（DXGI → VideoProcessor → NV12 回读 → MF 编码 MFT） | AMD / Intel 核显；**混合显卡模式下的 N 卡** | **0.15~0.23 核** |
| `ffmpeg` | 第三方（**兜底**，不属自研） | 上面两条都不可用时 | 1.34~**6.82 核** |

**结论**：`mf-dual` **不替代** `nvenc`（在 N 卡独显上 nvenc 仍然最优，且一行不改）；
它的价值是 (a) 给 AMD/Intel 一条自研硬编路，(b) 混合模式下把 6.82 核降到 0.23 核。
对外表述时**不许**把"ffmpeg 的 CPU 很高"说成"我们原来很费 CPU"。
---

## 15. 2026-11-20 `mf-dual` 已具备接入条件（WS + GOP 实测）

### 与 `nvenc-dual` 的协议对齐（字节级）
init 行实拍：
```
{"type":"h264-init","codec":"hvc1.1.6.L153.90","kind":"hevc","sampleEntry":"hvc1",
 "description":"<base64 109B hvcC>","timescale":90000,"width":1280,"height":800}
```
注意：**`nvenc-dual` 的 init 本来就没有 `fps` 字段**（服务端也不读），为字节一致没有加。
帧头 = `ts u32BE ‖ flags u8（bit0=关键帧）‖ len u32BE`，`ts` 是经过微秒。

### 实测数据
| 模式 | 结果 |
|---|---|
| ws 1280×800@60 | 282 帧 / 3 关键帧 / 60.1fps；`badLen=0 badAvcc=0`、残字节 0、ts 单调 |
| ws 2368×1480@**90** | 88.8fps、**0.34 核**（峰 0.47）、IRAP 间隔 180 帧 = **2.000s** |
| test 2560×1600@60 | **59.3fps、0.20 核**（峰 0.27）、IRAP 间隔 120 帧 = **2.000s** |
| stdout 洁净度 | 31 行日志全在 **stderr**，stdout 解析 100% 干净 |

**服务端兼容性预演**：把 `screen-server.mjs` 的 `hevcHvcCInfo` + init 解析 + 9 字节头循环
**原样复制**到独立脚本上跑 ws.bin → init 识别为 `hvc1.1.6.L153.90 1280x800`、sprop 解出 vps/sps/pps、
逐帧消费干净 → **PASS**。也就是说接进服务端不需要改协议。

### GOP 的关键坑（静默失效）
用 `ICodecAPI::SetValue(CODECAPI_AVEncMPVGOPSize = fps×2)`，**必须在 `SetOutputType` 之前设**；
之后再设会返回 **S_OK 但回读仍是 60（1 秒）**，静默失效。**判据只看回读值**（现回读 120/180）。

### 剩余限制（接入时要知道）
1. 本机 NVIDIA MFT 上 `CODECAPI_AVEncVideoForceKeyFrame = E_NOTIMPL` → "按需强制 IDR"兜底在此卡无效（AMD/Intel 未验）。
2. stdin 的 `{kbps/fps}` 热改被忽略（只记 stderr，不断流）；`{key:1}` 在此 MFT 也无效。
3. `cbr` 分支未实测；H.264（avcC/avc1）路径已实现但**只验了 HEVC**。
4. 常驻语义：stdin 在启动 1.5s 内 EOF 视为"没接管道"继续常驻；真管道关闭 → 0.38s 干净退出（exit 0）。
---

## 16. 2026-11-20 接入生产完成（灰度 + 两处修正）

### 做了什么（`app/screen-server.mjs`）
- 新增配置键 **`screen.h264.encoders.mf`**，代码默认 **false**。false 时行为与改动前**逐字节一致**（连 `bin\mf-dual.exe` 是否在都不检查）。
- 选择顺序：`nvenc 可用 → nvenc`（不动）；否则 `mf 开关 true && mf-dual.exe 存在` → **mf-dual**（`x W H 86400 FPS KBPS hevc <rc> ws`）。
- mf-dual 的输出复用 native 解析器（进程带 `__native+__mf` 双标记），日志前缀按标记分 `[mf]` / `[native]`；**mf 模式强制单路**（`h264WantDual()` 对 mf 返回 false）。
- 失败回落：进程退出或 5 秒无帧 → `mfDownUntil=+10min` → 走 ffmpeg；`/h264-status` 新增 `mfWhy`，`encoder` 返回 `nvenc|mf|ffmpeg`（旧 ffmpeg 编码器名移到 `ffEncoder`）。
- 新增验证脚本 `release-tools\mf-switch.cjs`；备份 `.backups/screen-server-before-mf-20261120-185112.mjs`。

### 三态实测
| 状态 | 结果 |
|---|---|
| 开关 false | `encoder=nvenc`、probe **87.4fps**、`mfWhy="nvenc 可用（优先用 nvenc，mf 不参与）"` |
| 开关 true + 临时移走 nvenc.exe | `encoder=mf`、probe **90.07fps / 40.1Mbps**、`mf-dual` **0.406 核**、日志 `[mf] init hvc1.1.6.L153.90 2560x1600 desc=111B` |
| 再移走 mf-dual.exe | `encoder=ffmpeg`、`mfWhy="缺 bin\mf-dual.exe"`、日志 `[mf] 冷却 10 分钟 → 回落 ffmpeg`，ffmpeg 仍出帧 |
| 收尾 | 两个 exe 改回原名（hash 与仓库一致）、开关回 false、`encoder=nvenc`、probe 87.4fps、`smoke` 全绿、生产配置**逐字节未变** |

### 顺带修掉的**既有真 bug（影响所有 ffmpeg 兜底用户）**
`h264.lastFrameAt` **只有 native 解析器写**，ffmpeg 路径完全不写 →
`[h264-wdog]` 每约 **16 秒**判定"编码器没出帧（进程在、观众在）"并强制重启 ffmpeg。
影响面：AMD/Intel 核显、混合显卡模式、无 NVENC 的机器 —— 全部周期性卡一下。
**修法**：ffmpeg 帧发射循环里补 `if (samples.length) h264.lastFrameAt = Date.now();`。
**实测**：人为制造 ffmpeg 兜底，25 秒内看门狗告警 **0 次**（修复前约每 16 秒 1 次）。

### 我自己的过判（也修了）
"设备不匹配 → 10 分钟冷却"第一版**一次失败就触发**。实测发现 NVENC 在**连续快速启停**时可能短暂失败
（同一 exe 连跑 4 次，第 4 次 `rc=15`；等几秒再跑就 PASS）。改为**60 秒内连续 2 次**才判永久，
第一次失败走短重试。这条对混合模式仍有效，但不会再因为一次抖动把 nvenc 停 10 分钟。

### mf 模式已知限制
1. **不支持双路**（强制单路）；2. stdin 只认 `{"key":1}`，**不认 `{kbps,fps}`** → ABR/配置热改对 mf 只记录不生效，等下次起流；3. `nativeEncoder` 语义仍是 nvenc（mf 模式下为 false），页面分路逻辑未改；4. `deploy.ps1` 不识别 `mf-dual.exe`，装到生产要手动复制。
---

## 17. 2026-11-20 自查审计（用户要求："仔细查查有没有问题 / 是否守规则 / 有无 bug"）

### 逐条对照今天的改动

| 项 | 结论 |
|---|---|
| **GOP 仍 2 秒**（AGENTS §2 硬规则） | ✅ `smoke --gop` 实测"关键帧间隔≈2s"，`irMs=500` 未动 |
| **零拷贝路径未改** | ✅ `encoder=nvenc`、`native=True`、`2368×1480@90`、`dual=True`、`kf.keyAvgKB=211`（比 §2 记的 350KB 更健康） |
| **mf 默认关闭** | ✅ 代码默认 false；`mfWhy="nvenc 可用（优先用 nvenc，mf 不参与）"` |
| **mf 不做双路** | ✅ mf 分支里 `h264.dualMode=false`（单路），`h264WantDual()` 对 mf 返回 false |
| **失败回落** | ✅ 三态实测过（nvenc→mf→ffmpeg 各自回落有日志） |
| **bufsize 0.5×**（今天为降延迟改的） | ⚠️ 不是 §2 登记项，但**需要观察**：`maxrate=1.5×码率` 时 `bufsize=0.5×码率` 偏小，理论上会造成运动画面质量起伏（quality pumping）。当前实测 87~90fps、`kf.keyAvgKB=211`、bpp≈0.158，没有异常。**若用户报"运动时画质忽好忽坏"，把它调到 0.75~1×** |

### 自查发现的**真 bug（我引入的）并已修
`h264.nativeFailStrikes` **只加不减**：两次相隔很久的偶发失败（各自都已恢复）会累加到 2，
导致第二次误触发"10 分钟冷却"。**修法**：见到 `session ok / nvenc init ok / PASS / resource mapped ok`
就清零。已部署，`smoke` 全绿、GOP 仍 2s。

### 发现的**不一致**（不算 bug，但记下来）
页面用 `status.nativeEncoder === true` 决定两件事：HUD 显示"零拷贝/直连"，以及两处回落判断
（`page.mjs:4737` / `4955`）。**mf 模式下服务端报 `nativeEncoder=false`**（它是"非零拷贝的自研硬编"），
页面会把它当"直连"处理 —— 功能上不影响（都是 WS+HEVC），但语义不准。
**如果 mf 未来要成为 AMD/Intel 的默认后端，应加一个 `encBackend: 'nvenc'|'mf'|'ffmpeg'` 字段给页面用**，
而不是复用 `nativeEncoder`。现在 mf 默认关，不动页面（改页面风险大于收益）。

### 遗留限制（已在上文 §16 记录）
mf：不支持双路、stdin 不认 `kbps/fps` 热改、`deploy.ps1` 不识别 `mf-dual.exe`。