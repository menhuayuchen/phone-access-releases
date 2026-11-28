# 排查 · 采集退 GDI + GameViewer 虚拟屏（2026-11-28，未改代码）

> 现场：用户问「画面宽度是怎么回事？怎么现在还在抓悠悠的虚拟屏」，随后**自行恢复**（「不用了，现在又变好了」）。
> 本文只把当时的证据和结论留下来，**没有改任何代码**；下次复发按这里三步走，不用重新猜。

## 1. 现象

- 手机上看画面"宽度不对 / 像手机形状"，怀疑采集抓到了 **GameViewer（网易 UU）虚拟显示器**。
- 当时 `/health`：`viewers=1 · mode=mjpeg · s264=0`（走的是低频 JPEG 通路，不是 WS 高清）。
- `/h264-status` 的 `w` 有时是 `2354`、`2048`，看起来"忽大忽小"。

## 2. 实测证据（2026-11-28 14:0x）

| 项 | 结果 |
|---|---|
| 显示适配器 | NVIDIA RTX 5070 Laptop `2560x1600@240`（真屏）· **GameViewer Virtual Display Adapter `2354x1080@144`** · MuMu Virtual Display Adapter |
| `capture.exe -probe` | `primary=2560x1600`；`adapter[0] NVIDIA output[0] \\.\DISPLAY1 2560x1600 <== 与主屏一致`，**选屏正确** |
| `screen-capture.log` | `dxgi init ok 2560x1600` → `pipeline(dxgi) 2560x1600 -> 2354x1471 … mode=mjpeg` → **`dxgi grab error E_INVALIDARG（0x80070057）→ 退回 GDI`** |
| GDI 兜底的取景 | `capture.cs:380-394 GetSourceRect()`：没选窗口/没选显示器时返回 **`SystemInformation.VirtualScreen`（所有显示器并集）** |

## 3. 结论

1. **`2354` 不是虚拟屏的宽度**，是**手机屏幕长边**（1080×2354）—— 页面按"屏幕能显示多大"请求出流，
   JPEG 通路就是 `2560×1600 → 2354×1471`。所以"宽度像手机"是设计如此。
2. **DXGI 路径没有抓虚拟屏**：它按"与主屏 bounds 一致"挑输出，实测挑中的是真屏。
3. **真正的风险在 GDI 兜底**：`GetSourceRect()` 用的是 VirtualScreen（并集）。
   一旦 GameViewer 把 2354×1080 那块虚拟屏激活/设为主屏，并集 = 真屏 + 虚拟屏 → 画面里就会带上虚拟屏。
4. 而之所以会走到 GDI，是 **DXGI 抓第一帧就 `E_INVALIDARG`**。本机桌面开着 **HDR** 且是**混合显卡**，
   最可能是 10-bit/HDR 桌面下 duplication 的格式不匹配（初始化成功、取帧失败）。

## 4. 待办（没做，等复发/排期）

1. **GDI 兜底只抓主屏**：`GetSourceRect()` 的 `SystemInformation.VirtualScreen` → `Screen.PrimaryScreen.Bounds`
   （"全部屏幕"语义下也取主屏）。改 1 行，虚拟屏立刻混不进来。
2. **查 `E_INVALIDARG`**：在 `AcquireNextFrame` 前后加一行日志（HRESULT + 输出尺寸 + 是否 HDR/格式），
   定位后按 HDR 路径给 DXGI 走 FP16/R16G16B16A16 或先做 SDR 归一化；修好后根本用不到 GDI。
3. 顺手看：**为什么这一段走了低频 MJPEG**（`mode=mjpeg / s264=0`）——WS 高清没起来，用户才会盯着"宽度"看。

## 5. 什么没动

- 没有改 `capture.cs`、没有重编 `capture.exe`、没有重启服务。
- 1.0.28 已发布，上述两条若要修，走**补丁版**（1.0.29 / hotfix）再验 `smoke --cpu`。
