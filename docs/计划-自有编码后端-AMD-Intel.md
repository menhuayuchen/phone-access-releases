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