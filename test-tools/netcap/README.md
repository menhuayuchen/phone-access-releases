# netcap —— 抓包解析 UU 的核心参数（2026-11-16 实战沉淀）

> 目的：**不看对方 HUD 的虚标**，直接从链路上读出它的真实编码、真实码率、真实分辨率。
> 这套东西在 2026-11-16 实测出：UU 在平板上用的是 **HEVC**、**63.47 Mbps**、走 **IPv6**。

## 为什么需要它

- UU 的 HUD 不可信：它标"4K"实际是虚拟屏、标"142fps"其实是解码帧率、标"14M 码率"实测 63M。
- 平板/手机的 `dumpsys media.metrics` 在 Android 16 上**不导出视频解码器会话**（只有音频），所以拿不到编码信息。
- 结论：唯一可靠的证据是**链路本身**。

## 抓包（在电脑侧，不需要 root）

`capture.ps1`（**必须管理员**，pktmon 驱动要提权）：

```powershell
pktmon filter remove
pktmon filter add UDP
pktmon start --capture --pkt-size 0 --comp nics --file uu.etl
Start-Sleep 12
pktmon stop
pktmon etl2pcap uu.etl --out uu.pcapng
```

产物 `uu.pcapng` 里是 **802.11 帧**（不是以太网帧！pktmon 在 WiFi 层抓的）。

## 解析

```powershell
python parse_wifi.py uu.pcapng 10.120.175.86   # 先看流量分布，确认视频走哪个 IP
python parse_v6.py   uu.pcapng <平板IPv6地址> 10.0   # 只看视频流：RTP/HEVC/码率
python reasm_hevc2.py                           # HEVC RTP → Annex-B，供 ffprobe 读参数
```

`bits.py` 是手写的 H.264/H.265 SPS 解析器（`h264_sps_size` / `h265_sps_size`），拿到真实分辨率。

## 踩过的坑（按顺序）

1. **视频走 IPv6**：按平板 IPv4 过滤会一条都看不到。先 `parse_wifi.py` 看流量再定目标。
2. **pktmon 抓的是 802.11 帧**：802.11 头（24/26B，QoS 时 26B）+ LLC/SNAP(8B: `aa aa 03 00 00 00 <ethertype>`) 才是 IP。
3. **HEVC RTP 可能是 FU 分片**（type 49）：必须重组，否则 SPS 一定解析失败。
4. **可能有 2 字节 DONL**：`PayloadHdr(2B) + DONL(2B) + 数据`，偏移不对就解出 `8x0` 这种无意义值。
5. **SPS 仍可能不标准**：UU 的 parameter set 封装非标准，ffprobe 会报 `VPS 12 does not exist`；分辨率这块**还没完全攻克**。
6. **静态画面抓不到视频流**：桌面不动时 UU 只发控制包（12 秒 17KB）。抓包前一定要让画面动起来（kiosk 滚动页）。

## 结论性数据（供对照）

| 项 | 值 |
|---|---|
| 编码 | HEVC（ffprobe 确认 `codec_name=hevc`） |
| RTP payload type | 96 |
| 码率 | 63.47 Mbps（滚动画面，仅 UDP 载荷） |
| 包量 | 72,203 包 / 10 秒（≈7,200 pps） |
| 传输 | IPv6 UDP，目标 `240c:c035:0:6180:7c67:c3ff:fe70:b070` |
