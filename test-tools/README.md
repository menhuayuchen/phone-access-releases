# test-tools —— 远控产品对比测试工具包

给「轻屏 vs UU远程（或其他竞品）」做**客观、可复现**对比测试用。
完整方法论见 [`../docs/对比测试方案-轻屏vs竞品.md`](../docs/对比测试方案-轻屏vs竞品.md)，**跑之前先读那份文档的 §1（测量原则）和 §6（已知坑）**。

---

## 环境依赖

| 依赖 | 用途 | 备注 |
|---|---|---|
| Node.js | 跑所有 `.cjs` 脚本 | 本机用 `C:\Users\ccj\.dsh\dsh-runtimes\...\node.exe` 也行 |
| `adb` | 驱动手机（截图/记录 CPU/启停 App） | 默认路径 `D:/android-toolchain/sdk/platform-tools/adb.exe`；**换机器设环境变量 `PA_ADB` 即可** |
| `nvidia-smi` | 读 GPU / NVENC 占用 | 非 N 卡可跳过（脚本会返回空） |
| Chrome | `--kiosk` 全屏跑测试画面 | 路径 `C:\Program Files\Google\Chrome\Application\chrome.exe` |
| 管理员权限 | 仅弱网测试需要（Clumsy） | 其余测试不需要 |

---

## 工具清单

### 核心脚本

| 文件 | 作用 | 怎么用 |
|---|---|---|
| **`compare-remote.cjs`** | **主采集脚本**：同时记录手机端（CPU/内存/温度/流量）+ 电脑端（进程 CPU/GPU） | `node compare-remote.cjs --discover` 先找包名；再 `--app=名字 --pkg=包名 --proc=进程关键字 --sec=60 [--no-restart]` |
| **`device-test.cjs`** | **轻屏专项回归**：验证"切后台 120 秒自动停流"整条链路，自己判 PASS/FAIL | `node device-test.cjs --case=A`（需手机连着、App 连的是生产） |
| `serve-netlab.cjs` | 静态 HTTP 服务（8099），给 kiosk 加载画面用 | `node serve-netlab.cjs 8099` |

### 测试画面

| 文件 | 画面内容 | 参数 |
|---|---|---|
| **`quality-test.html`** | **码率/画质压力图**：文字墙 + 渐变噪点 + 1px 棋盘 + 随机噪点（极难压缩） | `?motion=off`（静态画质对比）/ `?motion=scroll`（整幅平移 = 4K 视频级动态） |
| `motion-scene.html` | 5 档画面变化 + 毫秒时钟 + 帧号 | `?motion=static\|slow\|medium\|fast\|extreme` |
| `latency-clock.html` | 纯毫秒时钟（延迟测量专用） | — |
| `video-test.html` | 播放 `runs/test4k.mp4`（需自备该文件） | — |

### 网络模拟

| 文件 | 说明 |
|---|---|
| `clumsy/clumsy.exe` | 系统级网络模拟（限速/丢包/延迟），**需要管理员**。开源工具，来源 https://github.com/jagt/clumsy |

---

## 快速开始（3 步）

```powershell
# 0) 起静态服务 + kiosk 全屏（另开一个窗口跑）
cd <repo>\test-tools
node serve-netlab.cjs 8099

$ud = Join-Path $env:TEMP ('pa-kiosk-' + (Get-Random))
Start-Process 'C:\Program Files\Google\Chrome\Application\chrome.exe' -ArgumentList @(
  '--kiosk','--new-window','--no-first-run','--no-default-browser-check',
  ("--user-data-dir=$ud"),
  'http://127.0.0.1:8099/quality-test.html?motion=scroll')

# 1) 找竞品包名
node compare-remote.cjs --discover

# 2) 采一档（60 秒）
node compare-remote.cjs --app=lightscreen --pkg=com.lightscreen.app --proc=PhoneAccess --sec=60 --no-restart
node compare-remote.cjs --app=uu --pkg=com.netease.uuremote --proc=GameViewer --sec=60 --no-restart
```

**测完一定要收尾**（见方案文档 §10），否则会留 40 个 Chrome 进程 + 几百 MB 临时文件。

---

## 关键参数说明

| 参数 | 含义 |
|---|---|
| `--pkg=` | 手机端包名（`--discover` 会列出来） |
| `--proc=` | 电脑端进程匹配关键字（按「进程名 + 命令行」正则匹配）。轻屏用 `PhoneAccess`，UU 用 `GameViewer` |
| `--sec=` | 采集时长（秒），建议 ≥60 |
| `--no-restart` | 不重启 App，直接采当前已连接的画面（**测竞品时必加**，否则重启后要手工重连） |
| `--adb=` | 覆盖 adb 路径 |
| `--discover` | 只列出手机上的候选 App + 电脑端候选进程，不采集 |

---

## 数据在哪

- 采集结果 JSON：`<repo>\.p1-avsync\netlab\runs\compare-*.json`（被 gitignore，只在本机）
- 截图：同目录下 `*.png`
- **结论不要留在 runs 里**——整理进 `docs/对比测试方案-轻屏vs竞品.md` 的 §8

---

## 换机器时要改的

1. `PA_ADB` 环境变量 → 指向你的 adb
2. Chrome 路径（脚本里写死了 `C:\Program Files\Google\Chrome\Application\chrome.exe`）
3. `device-test.cjs` 里 `PROD` 默认读 `%LOCALAPPDATA%\PhoneAccess`，装到别处要加 `--prod=`
