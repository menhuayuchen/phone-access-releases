# A · 服务端传输链路与自适应机制调研（`app/screen-server.mjs`）

> 只读调研，结论全部以代码为准。**行号口径 = read 工具 / grep 的行号（按 `\n` 分割）**，每条引用都可用 read 工具复现（已抽查 L3883、L4413、L9540、L10100 等）。
> 基线校正：本文件按 `\n` 分割为 **10,435 段**（`LF` 10,434，末段为空，read 工具最后一行编号 **10434**），字节 **483,111**。任务书"9056 行"是旧数且不可用；**不要用 PowerShell `Get-Content` 取行号**——文件 L3883 内有一处孤立 `CR`（`const evs = …;[CR]        const __bw = …`），`Get-Content` 会把它当换行，导致该行之后整体 +1、行数变 10435 项，错误偏移会一路污染引用。
> 配置基线：`app/product.config.json` → `screen.h264`：`enabled=true, nativeEncoder=true, codec="hevc", width=1920, fps=90, kbps=50000, intraRefreshMs=500`；`rtc264.enabled=true, port=9801, feedPort=9900, turnPort=3478, audioSync=true`；`screen.lan=false, offline=false`。

---

## ① 一分钟总览

1. **生产主路已经换成自研原生编码器**：`bin\nvenc.exe`（DXGI 桌面复制 + NVENC，零拷贝）产出 **HEVC**，经 `/ws-h264` 二进制 WS 交给页面 WebCodecs 解码；仅当 `codec=hevc && NVENC && 有 nvenc.exe && nativeEncoder=true && 不在冷却期` 时成立（`app/screen-server.mjs:1580-1588`）。
2. **ffmpeg（fMP4/pipe:1）退为回退路径**，产出格式与原生完全一致，所以 WS 广播、诊断、看门狗全部复用（`:1572-1577`、`:1888-1976`）。
3. **MJPEG 直播流（`/stream` 多部分流）已经从代码里消失**，只剩 `/frame.jpg` 轮询做低频兜底；`streams` 变量只被读、从不自增（`:4488`、`:4611`、`:4645`、`:4785`），`/stream/*` 现存路由只服务 Sunshine 局域网串流（`:8099`）。文档仍把它写成主链路，见 ⑦。
4. **三条并行的"清晰模式"通道**：`/ws-h264`（WS 二进制，WebCodecs）、`/rtc264/*`（Pion 侧车 `rtc-h264.exe`，真 WebRTC）、以及第二路（原生双编码 or ffmpeg fan-out → 命名管道 → 第二个侧车）。页面入口用 `/h264-stream-pick` 决定串哪一路（`:8269-8376`）。
5. **自适应是"多层叠加"的**：设备审查（整机能力）→ 每台终端的档位记忆/阶梯降级（按 client）→ 主路主人租约（谁能改档）→ ABR（按 gap 事件降码率，不重启）→ WS 发送侧 gap 丢帧（96KB 高水位）→ 抓屏侧帧预算（`capture.interval`）。每层都有防抖和历史 bug 注释。

---

## ② 链路全景表（模式 × 开关条件 × 通道 × 编解码 × 首帧）

| # | 链路/模式 | 开关条件（服务端判定） | 数据通道 | 编解码 | 首帧机制 | 证据 |
|---|---|---|---|---|---|---|
| 1 | **清晰·原生编码器（主路，当前生产）** | `h264NativeWanted()`：`H264_ENABLED` + `codec==="hevc"` + `H264_ENCODER==="nvenc"` + `bin\nvenc.exe` 存在 + `cfgH264.nativeEncoder===true` + 不在 `nativeDownUntil` 冷却 | `/ws-h264`（`noServer` upgrade，鉴权后 `setNoDelay`）；帧头 9B：`ts u32BE` + `flags(key \| gap)` + `len u32BE` | HEVC（`hevc_nvenc`），`-tag:v hvc1` | ①进程第一行输出 init JSON（`type:"h264-init"`、`description`=hvcC/avcC base64）→ 立刻 `h264SendInit` 给所有观众（`:1816-1818`）；②**新观众连入立刻要 IDR**：向编码器 stdin 写 `{"key":1 \| 2}`（`:3861-3868`） | `:1580-1588`、`:1724-1886`、`:1106-1111`、`:842-859` |
| 2 | **清晰·ffmpeg fMP4（回退）** | `H264_ENABLED`（`cfg.h264.enabled!==false` 且 `bin\ffmpeg.exe` 存在），原生不可用/失败/冷却 | 同上 `/ws-h264` | `h264_nvenc`（优先）或 `h264_mf`（`-hw_encoding 1` 时吃 MF 硬编） | 解析 fMP4 的 `ftyp+moov` → `moov→trak→mdia→minf→stbl→stsd→avc1/hvc1→avcC/hvcC` + `mdhd.timescale`（`:877-917`、`:1305-1326`）；IDR 靠 GOP/`intra-refresh` | `:188`、`:290-334`、`:861-917`、`:1488-1507` |
| 3 | **清晰·Pion 侧车（真 WebRTC）** | `CFG264.enabled` + `rtc-h264\rtc-h264.exe` 存在；页面默认走它 | `/rtc264/offer \| answer \| close` 信令（同源代理到 `127.0.0.1:9801`）+ SRTP/UDP | HEVC 或 H.264（offer 里带 hvcC 的 VPS/SPS/PPS 作 `sprop`） | offer 触发 `offerSessionCodec()`：等编码器 moov 出 `sampleEntry` 才定 codec（最多 5s/2.5s），再把 `spropVps/Sps/Pps + tierFlag:"0"` 交给侧车（`:2334-2424`） | `:231-232`、`:2605-2620`、`:7639-7730` |
| 4 | **清晰·双路 B2（ffmpeg fan-out）** | `h264WantDual()`：非原生、`PER_SESSION_Q` 或 `S2.codecFallback`、有 `S2.profile`、非单窗口、非熔断（`dualFailUntil`） | 主 ffmpeg 一次 `ddagrab` → 两个输出；第二路写命名管道 `\\.\pipe\dsh-screen-h264s2-<port>` → Node 解析 → 第二侧车 | 主路 HEVC/H264，第二路独立 `-filter:v` + NVENC | 每路各自的 fMP4 init；管道必须 `-y`（否则"File already exists"） | `:2846-2897`、`:2904-2928`、`:2930-2960`、`:2057-2067` |
| 5 | **清晰·原生双路** | `h264NativeDualOn()`：原生已开 + `nativeDual!==false` + 第二路目标档严格低于主路 | 同一 stdout，帧头 10B：`stream u8` + `ts u32BE` + `key u8` + `len u32BE` | 主路 HEVC；第二路 codec 由 `h264DualS2Codec()`（**默认 hevc**，`:1644-1653`） | 首行 `{dual:true, streams:[{stream,W,H,description,codec,kind}]}`，按上报编码分别建 init（`:1744-1781`） | `:1590-1628`、`:1744-1781`、`:1820-1847` |
| 6 | **流畅模式（进程内 WebRTC）** | `/rtc-on` → `rtcMode=true`；60s 无 peer 自动关 | `/rtc` 信令（`rtc.mjs`）+ wrtc 轨道 | 源：JPEG → `decode.mjs` 解码成 I420 → `rtc.video()`；或管道 `type=1` 直给 I420 | `createRtc({prime:{w,h}})` 建轨时先塞一帧黑帧锁尺寸（`rtc.mjs:21-33`）；`raw` 模式要求"先有帧再建轨"（`:4591-4598`） | `:145-171`、`:4591-4598`、`:9228-9248`、`rtc.mjs:21-33` |
| 7 | **WebRTC DataChannel `/h264-rtc`**（疑似退役） | 无独立开关，只判 `sourceAllowed+authorized` | `/h264-rtc` 信令 → `RTCPeerConnection`（`iceServers:[]`）→ DataChannel `frames` | 复用主编码器码流（不做 RTP，自己分片） | `ch.onopen` 时 `h264Start()`；每帧切 8000B，14B 头（`marker/ts/key/total/offset`），`bufferedAmount<256KB` 才发 | `:1390-1467`。`page.mjs` 中 `/h264-rtc` 命中 0 次 → 页面已不用 |
| 8 | **清晰模式音频** | `audioClients` 非空 | `/ws-audio`（48k/2ch/16bit/10ms 块，二进制 PCM） | 裸 PCM（客户端 AudioWorklet） | 连上先发一条 JSON 头 `{type:"audio",sampleRate:48000,channels:2,bits:16,chunkMs:10}` | `:3995-4012`、`:4394-4441` |
| 9 | **低频兜底（省流量）** | 页面轮询 `/frame.jpg` | HTTP GET，可带 `?w=&q=` | 抓屏侧 JPEG（透传或 `sharp` Lanczos 重编码） | 无握手；`frame` 为空返 503 `no frame yet` | `:10165-10194`、`:4811-4828` |
| 10 | **真光标** | `featureOn('realCursor')`（发布版也开） | `/ws-exp` | JSON 光标位图/形状 | 连上立刻 `tick()` 发当前状态；相同消息去重不占带宽 | `:4337-4390`、`:9330-9337` |
| 11 | **输入（常驻）** | 无（与画面模式无关） | `/ws-input`（`{t:"in",ev:[…]}`、`{t:"ping"}`→`{t:"pong"}`）；兜底 `/input` POST | JSON → `input.send()` → `input.exe` | 连上发 `{t:"ready"}` | `:3905-3950`、`:9491-9508` |

**关键：`/ws-h264` 只有当 `H264_ENABLED` 为真才允许 upgrade，否则 503**（`:3834-3838`）；鉴权失败 401、来源非法 403，都是先写裸 HTTP 响应再 `destroy`。

---

## ③ 自适应与特殊机制（逐条：触发 / 动作 / 参数 / 出处）

### 3.1 抓屏宽度 vs 发送宽度（画质档位的真正含义）
- **抓屏永远按显示器原生宽度**：`CAPTURE_W/CAPTURE_H` 启动即定（来自第 6 个启动参数 `geometry`，否则配置，否则 2560×1600 兜底）（`:111-136`）。
- **档位只改"发送宽度"** `CAP_W`（`let`，可热改）：`setDeliveryWidth()` 取 `min(CAPTURE_W, n)`，`CAP_H` 按比例算（`:137-143`）。
- 实测依据写在注释里：让 `capture.exe` 缩到 1440 反而只有 18.6fps，且 GDI+ Bilinear 让小字发虚（`:127-132`）。
- `publishViewers()` 每 700ms 把 `viewers.count` 与 `capture.mode` 的 `width=` 都写成 **`CAPTURE_W`**（`:4652-4668`、`:4739-4749`）。注意这里**不是** `CAP_W`：抓屏侧不许按档位缩。

### 3.2 画质档位 / 超清配额
- `/set-quality`（POST，800..3840 整数）→ 写 `screen.maxCaptureWidth` → `setDeliveryWidth()` **立即生效、不重启**；抓屏宽度不变（`:7091-7147`）。
- `/h264-quality` 是编码侧的档位口（宽/fps/kbps/qf/irMs/mon/rect），带一整套守卫，见 3.5。
- 超清配额：`ULTRA_LIMIT=1920`，`CAP_W>1920` 且未授权且当日 3600s 用完 → `deliverCapW()` 压到 1920（只作用于 `/frame.jpg` 发帧处）（`:6005-6072`、`:10174-10180`）。**当前许可证恒 usable**（2026-11-08 删试用），故该闸门实际恒不生效（`:6043-6045`、`:6069`）。

### 3.3 设备审查（整机能力 → 三级上限）
- 探针：`ffmpeg` 是否存在、`nvenc` 可用性、`ddagrab` 采集 3 帧（640 宽、6s 超时，**必须显式指定编码器**，否则探针永远失败）（`:642-678`）。
- 等级与上限：`0 good` = `fpsCap/kbpsCap/CAPTURE_W`；`1 basic` = MF 硬编 `60fps/20M/1920` 或纯软编 `30fps/12M/1600`；`2 fallback` = `30fps/8M/1280`（`:392-407`）。`maxWidth` 用 **`CAPTURE_W`（物理）** 而非 `CAP_W`，否则会"自己把自己锁死"（`:401-404`）。
- 只降档、不阻断：审查异常按 good 处理（`:744-752`）；`deviceAudit()` 启动后 1.2s 跑一次、非 good 时每 5 分钟重审（`:10294`、`:10378-10387`）。
- **临时态不降档**：`access denied/超时` 判定为"熄屏/锁屏"，只记一笔 + `wakeDisplay()`，不改等级（`:709-716`）；探针失败但编码器在跑 → 视为抢 ddagrab，不判定（`:707-722`）。
- **出帧自愈**：真实解到帧就 `h264MarkAvailable()`，把 fallback 修正为 good，并把 `DEVICE.clamped` 记下的原值还回去（只还"没被别人改过"的字段）（`:769-810`）。
- 环境变量旁路：`PA_DEVICE_LEVEL=0/1/2` 强制等级（`:724-728`）。

### 3.4 每台终端的档位记忆 + 阶梯降级（`device-profiles.json`）
- 记录结构：`{step, fails, okSince, lastStepAt, lastStepDownAt, cap{w,h,fps,kbps}, at, devAt}`，>200 台淘汰最久未见的（`:458-500`）。
- `devCap → cap` 推算（页面每次打开上报 `devCap{max{w,h,f},hz,n}`）：`w=min(设备max.w, CAPTURE_W)`、`fps=min(设备max.f, fpsForHz(hz))`、`kbps=clamp(w*fps*0.12, 8000, 20000)`；**探测最多把宽度降到 1920**（更低只由"真失败"降）（`:511-538`）。
- 两条"莫名变慢"的真机根因已修：`fps` 与 `hz` **都缺** → 视为探测无效不动既有上限；`hz` 缺失时**不许用它封顶**（`:514-527`）。
- 阶梯表 `DEVPROF_PLAN=[[0,0],[0,60],[1,60],[1,30],[2,30],[3,30],…]`：先降帧率、再降分辨率（`:573-592`）。
- 降档：连续 **2 次**"有会话但 8s 没帧" → `step+1`，并把**配置文件里的 `width` 一起下调**（下次开机不再先撞一次）（`:593-625`）。
- 升档：稳定 **120s**，且距上次降档 **≥10 分钟**（防 90↔60 振荡）（`:626-640`）。
- 另一条快通道：页面 `devFail` 上报（"这次一帧没出"）→ **立即降一档**，同设备 60s 只降一次（`:8573-8591`）。
- 记忆文件 `device-profiles.json` / 画质文件 `h264-quality.state.json` 都是模块级单例 + 落盘（`:241`、`:458`）。

### 3.5 谁能改档：主路主人租约 / 活跃设备 / 匿名 / 被动
`/h264-quality` POST 的判定顺序（`:8395-8850`）：
1. `devCap` 落盘（`:8489-8491`）。
2. **自动档 + 有 client** → 按 `devProfCeiling()` 压 `fps/width/kbps`（手挡一律不压，`forceW` 可跳过）（`:8492-8511`）。
3. **活跃设备优先**：`auto` 且最近 60s 有人在输入 WS 上操作（`h264.activeCid`）且请求方不是操作者、且请求是**下调** fps/kbps → 直接 `200 {skipped:"passive-viewer"}`（`:8512-8545`）。
4. **匿名不得降档**（只拦 `auto`）：无 `client` 的自动降档回 `200 {skipped:"anonymous-downgrade"}`（原来是 403，老页面会重试）（`:8468-8488`）。
5. **主人资格**：改任一画质字段（`fps/kbps/width/qf/ir/irMs`）必须能通过 `primaryOwnerAlive() && s2OwnerIsPrimary()`；`stream:2` 走第二路主人校验；只改 `mon/rect` 放行（`:8592-8628`）。主人租约：心跳 30s 内 / 建会话 60s 内 / 仅认领 20s（`:3511-3551`），断开 90s "才算释放"的语义由 `CLIENT_SEEN` 30s 窗口实现（`:3538-3551`）。
6. **第二路请求按设备上限压**（**手动也压**）：否则"点 2560 → H.264 解不动 → 重连 → 又 2560"（`:8629-8656`）。
7. **主路手动也受设备上限约束**（`forceW≥640` 例外）：平板点 2560 会 Decoding error，宁可压回去（`:8657-8676`）。
8. 采集参数：`mon`（`ddagrab output_idx`，0..7）变化会强制 `H264_NATIVE=false`；`rect` 全屏时清空以保住零拷贝（`:8677-8687`）。
9. 只改 `kbps` 且 `auto:true` → **不重建编码器**（`pendingKbps`）；原生编码器下 `kbps/fps` 变化走 stdin 热更新（`{kbps,fps}\n`）；其余（宽/帧率/codec/rect/qf/ir）才重建（`:8766-8825`）。

### 3.6 第二路（C 方案）的档位选择
- 观众口径：`h264DualAudience()` 取"当前正在看第二路的设备里最弱的一档"；没人看则沿用上次实际生效档位，再退回"24h 内最弱设备"启发式（`:1630-1697`）。
- 换档防抖：只按 `w/fps` 判断、12s 内最多一次、**重启前再等 4s**（`:1698-1722`）。
- 单设备永不进第二路（"单设备没有冲突"，甚至允许整体切 ffmpeg H.264）（`:8293-8325`、`:3590-3634`）。
- 第二路档位 == 主路档位 → `merge-to-primary`，省一份 GPU 编码（`:3653-3664`）。
- 像素预算：`S2_PIXEL_BUDGET=800000000`，按主路已占像素率算第二路可用 fps（`:3563-3572`、`:2871`）。

### 3.7 ABR（弱网降码率，不重启）
- 信号：**`h264WsGapCount`（gap 事件数）**，不是丢帧数（一次 gap 会累计几百 drop，用它做信号会砸到地板）（`:1122-1131`）。
- 周期 5s：`gap≥2 → ×0.65`；`gap==1 → ×0.85`；连续无 gap → 吃剩余差距的 `1/3`（至少 +8%）；下限 `max(2000, 上限×0.30)`，上限 = `H264_KBPS`（用户/配置值）；用户改档立即 `h264AbrReset()` 重新起算（`:1132-1176`、`:8462-8467`）。
- 只对原生编码器生效（其它路径直接 return）（`:1141`）。
- ⚠ 注释与代码不一致：头部注释写 `×0.7 / ×1.12`（`:1127-1129`），实现是 `0.65 / 1.08+1/3`（`:1161`、`:1169`）。

### 3.8 WS 发送侧：高水位 → gap → 要 IDR
- 高水位 `H264_WS_HIGH = cfg.screen.h264.wsHighBytes`（16384..1048576），默认 **96KB**（≈58ms 排队）；原 1MB→256KB→96KB 的演进与真机数据在注释里（`:1046-1064`）。
- 超水位：该连接进入 `ws.__gap=true`，**delta 帧一律不发**（只等关键帧），并限频 400ms 向原生编码器要 IDR（`:1069-1114`）。
- 帧头 `flags` bit1 = "这一帧之前丢过"，接收端双保险立刻等关键帧（`:1108-1109`）。
- 计数进 `/h264-status`：`wsDrops/wsGaps`（`:9220`）。

### 3.9 自适应帧预算（抓屏侧）
- 文件约定：`viewers.count`（谁需要 JPEG）、`capture.interval`（帧间隔）、`capture.mode`（源/宽）（`:4688-4749`）。
- 档位 `CAP_LEVELS=[33,45,60,80,110]`ms：4s 窗口内 `droppedTotal` 增量 >40 **连续 2 轮**才升一档；`delta==0` **连续 3 轮**降一档；`streams` 或抓屏宽度变化的那一轮整轮跳过（自伤丢帧）（`:4750-4809`）。
- `jpegWanted()` 与 `wanted()` 分离：原生编码器在服务清晰观众时**不再需要 JPEG**（否则 capture.exe 白烧 0.2~0.35 核，报告里"静止 4.53 核"的根因）（`:4617-4651`）。
- 丢帧统计按会话分桶（`dropBySid`，上限 64、TTL 5min），避免"手机链路差 → 电脑被降档"（`:4499-4539`）。

### 3.10 GOP / 关键帧
- 默认 `gop = round(fps/2)`（0.5s 一个 IDR）；`intraRefreshMs>0` 且 nvenc 时改为 `-intra-refresh 1 -forced-idr 1 -force_key_frames expr:gte(t,n_forced*sec)`，GOP 按**时间**折算帧数（任何帧率都是 0.5s）（`:1488-1507`）。
- 实测收益（注释）：关键帧 330~490KB → max 187KB/p99 118KB；真机 310KB→114KB，PLI 29→2（`:204-217`）。
- `-forced-idr 1` 必须给，否则 ffmpeg 在 intra-refresh 下不产生真 IDR（`:1494-1495`）。

### 3.11 看门狗四处（易混，逐个记）
| 名称 | 触发 | 动作 | 参数 | 出处 |
|---|---|---|---|---|
| 编码器无帧看门狗 | 有观众 + 进程在 + 距 `lastFrameAt` 久 | `kill()` 让 exit 逻辑重拉 | 4s 轮询；启动 12s 内不判；2~5s 观察；≥5s 动手；动过手 15s 观察期；连续 3 次 → `nativeDownUntil=+120s` 改用 ffmpeg | `:1263-1292` |
| 侧车会话无帧 | `sessions>0` 且 `lastFrameMs>8000` 且编码器已跑 >15s | `devProfNoteFail()` + `h264Stop()` + 1.2s/4s 后 `h264Ensure()` | 30s 限流（`rtc264RestartAt`）、5s 轮询 `/health` | `:2776-2821` |
| 空闲停编码器 | 无 WebRTC 会话、无 WS 观众、无第二路会话 | `h264Stop()` | **45s**（原 15s）；`pending>0` 视为"马上有人看"不计空闲 | `:2824-2842` |
| ffmpeg 秒退保护 | 存活 <2s | 连续 2 次 → 关零拷贝 / 或 `h264MarkUnavailable()` 冷却 60s | `quickFails` | `:1947-1968` |
| 原生编码器故障重试 | exit 且仍是当前进程 | 重试 1..3 次（延迟 3s×N）→ 超限则 2 分钟内改用 ffmpeg | 存活 >5s 则重置计数；`code===3`（分辨率变了）300ms 后重启 | `:1859-1885` |
| ffmpeg 起床即死 | 存活 <3s | `nativeDownUntil=0; nativeRetry=0`，**放回原生重试** | 2026-11-18 现场补 | `:1923-1931` |
| WS 观众全走 | `clients.size===0` | 15s 后 `h264Stop()` | — | `:3896-3898` |
| 管道无新帧 | `pipeOk` 且有人在看、`frameStamp` 超 6s | destroy 管道触发 1s 重连 | 2s 轮询 | `:4916-4919` |

### 3.12 配置热重载 + 画质写回配置（双向写，危险区）
- 每 5s 读 `product.config.json` 的 `mtimeMs`，变了才解析；`width` 变 → 重建编码器；`fps/kbps` 变 → 热更新（`:1178-1228`）。
- 反向：用户手动改档（`auto!==true`）→ 1.5s 防抖后把 `width/fps/kbps` **写回配置文件**；`fps` 强制 `min(120, …)`（"现场：配置被写成 240fps → 看门狗连续失败"）（`:1230-1261`）。
- `/config-info` 用来回答"我改了配置怎么没反应"（返回真实路径、live/seen/file 三组值）（`:8379-8394`）。

### 3.13 两条硬护栏（都为历史事故而生）
- **每帧至少 900 字节**：`H264_KBPS` 低于 `fps*900*8/1000` 时自动抬到该值（`2560x1600@240 + 30000kbps` 曾让 ffmpeg 直接 `exit -8`）（`:8700-8714`）。
- **像素率上限 492,000,000 px/s**：超了按标准档 `[30,60,90,120,240]` 降帧率，并记 `H264_FPS_CLAMP{from,to}` 回给页面解释（`:8719-8742`、`:567`）。
- 另有一条"弱机 >1920 宽且非原生 → 降 30fps"（`DEVICE.level>=1`）（`:8743-8749`）。

### 3.14 多显示器 / 单窗口 / 裁剪
- 多显示器：`ddagrab output_idx=H264_MON`，切副屏必须换 `output_idx`，否则"抓主屏、裁副屏坐标"（2026-11-05 副屏 bug）（`:226-228`、`:8677-8681`）。
- 单窗口：`win-capture.exe` 出 BGRA → ffmpeg `rawvideo`（`PrintWindow` 挡不住），帧率封顶 30，宽度缩到 ≤1920；窗口尺寸变化 exit code 2 重启、窗口关闭 code 3 回全屏（`:2106-2195`）。
- `h264FilterChain(width)`：`hwdownload,format=bgra[,crop]`,scale=w:-2:flags=lanczos+accurate_rnd（两路各接一份）（`:1468-1486`）。

### 3.15 真息屏 / 唤醒 / 防窥屏
- **真息屏**用 WMI 背光 0，**不用** `SC_MONITORPOWER`（关屏会让桌面复制失败）（`:3061-3064`）；原亮度存 `screen-backlight.state.json`，HDR 屏读数不可靠所以 0 不当初值（`:3130-3143`）；状态持久化，重启继续息屏（`:3121-3128`、`:10296-10300`）。
- 息屏 = 黑遮罩（`privacyStart(sid,false,true)` + `privacy.hold=true`）+ 背光 0；恢复 = 撤遮罩 + 背光还原（`:3153-3170`）。
- **防窥屏**：`lock-screen.ps1` 全屏窗 + `WDA_EXCLUDEFROMCAPTURE`（ddagrab 抓不到），先开者为准、`-BlockHotkeys`、`-MaxMinutes 480`、父进程死了自己撤；3s beat、owner 120s 无心跳自动关（`:3693-3796`）。
- **唤醒**：`SendMessage(HWND_BROADCAST, WM_SYSCOMMAND, SC_MONITORPOWER, -1)` 发两次，20s 节流；触发点：设备审查探针失败、`/rtc264/offer`、侧车"有观众但没帧"（`:3038-3059`、`:715`、`:7652`、`:2798-2800`）。

### 3.16 UIPI 自愈 / 注入器权限
- `input.exe` 自己先试 `SwitchToThisWindow`；某些上下文被前台锁拒 → Node 侧再从 PowerShell 补一枪（`GetShellWindow` + `SwitchToThisWindow`），3s 节流（`:3952-3983`）。
- 自动触发：每秒读 `input.status()`，`blocked` 数在涨 + `ageMs≤15000` + `wanted()>0` 才抢前台（`:3985-3993`）。
- 真光标：抓屏侧一律 `draw_mouse=0`（`:2055`、`:330`），光标由 `/ws-exp` 单独下发（含 `cw/ch/chx/chy/img`，1.5s 过期判据）（`:4345-4356`）。

### 3.17 音画 / 音频侧
- 单路音频源：`startAudio(pipe 'dsh-audio')` → `onChunk` 同时喂 `rtc.audio()` / `audioPush()` / `send264Audio()`（`:4443-4448`）。
- `/ws-audio` 发送侧：`bufferedAmount>64KB`（≈340ms）就丢块并计数 `audioDropChunks`；原来 256KB≈1.37s 一次丢完 = 一声"咔"（`:4002-4012`）。`setNoDelay` 必须显式开（`:4422-4424`）。
- 侧车音频帧：`PAAU` 头（magic + µs 时间戳 + len）走 `9902`；同一条 PCM 同时喂两个侧车（第二路也要声音）（`:2744-2758`）。
- 对齐手段：`-audio-delay <ms>`、`-audio-align=true`（按"视频到达 − 音频内容"实测差压后）（`:2693-2699`）。

### 3.18 可观测性（排障靠这些）
- `/h264-status`：codec/hevcAvailable/width/fps/kbps/viewers/nativeEncoder/`inRecent`/`dual`/`abr`/`dualFrames`/`input{http,ws}`/`winRect`/`kf`/`touchMs`/`feedCad`/`wsDrops/wsGaps/audioDropChunks`/`device`（`:9154-9225`）。
- 事件循环卡顿探针：500ms tick，>300ms 记一条（限流 5s），>30s 判为休眠恢复并跳过（`:10325-10352`）。
- 解析耗时探针：`processH264Buffer()` 同步解析 >50ms 或缓冲 >1MB 就记（`:1895-1910`）。

---

## ④ HTTP / WS 接口与鉴权清单

### 4.1 闸门（按顺序）
| # | 闸门 | 规则 | 出处 |
|---|---|---|---|
| G0 | **监听地址白名单** | 只允许 `127.*` 与 `100.64.0.0/10`；`0.0.0.0` 直接拒；RFC1918 仅当 `screen.offline` 或 `screen.lan`；不绑 IPv6 | `:79-109` |
| G1 | **来源闸**（HTTP） | `127.0.0.1/::1` 或 tailnet，否则 403；`ALLOW_LAN` 时放行 LAN 段 | `:6170-6184` |
| G2 | **鉴权** | `?k=` 或 `screen-key` cookie 精确相等；`PUBLIC_PATHS`（`/health`,`/sw.js`,`/wc264-worker.js`,`/pcm-worklet.js`,`/ca.crt`,`/icon-192/512.png`）、`/branding/*.png \| jpg`、`/manifest.json`+短时 token 例外 | `:4931-4935`、`:6187-6200` |
| G3 | **CSRF** | 非 GET/HEAD/OPTIONS 且带 `Origin` → `Origin.host` 必须等于 `Host`，否则 403 `cross-origin` | `:6202-6219` |
| G4 | **兜底复检** | 文件类路由之前**再判一次** `authorized()` | `:10150-10153` |
| G5 | **失败锁定** | 同来源 10min 错 8 次 → 429 锁 10min；`tailscale-user-login` 优先做 key；回环且无身份头时**只记日志不锁**（否则会锁死整个 tailnet） | `:4965-5041` |
| G6 | **/exec 额外** | 必须 `?k=` + `content-type: application/json`（挡 `<form>` CSRF）| `:9261-9270` |

- manifest 短时签名：`HMAC-SHA256(KEY, "manifest|"+exp)`，TTL 1h，`timingSafeEqual` 比对；`start_url` 仍带密钥（真机 PWA 不共享 cookie 的血泪史写在注释里）（`:4937-4963`、`:10086-10116`）。
- `/health` 例外但要脱敏：不带头密钥时**不给** `fg=`（前台窗口标题曾泄露"Select Workspace Directory"）（`:6362-6396`）。
- WS 通道鉴权各自实现，**不统一**：
  - `/ws-h264`：`sourceAllowed` + `authorized` + `H264_ENABLED`（`:3820-3841`）
  - `/ws-input`：`sourceAllowed` + `authorized`（`:3912-3925`）
  - `/ws-exp`：`featureOn('realCursor')` + `sourceAllowed` + `authorized`（`:4358-4376`）
  - `/ws-audio`：`sourceAllowed` + **只认 `?k=`（不认 cookie）**（`:4412-4425`）
  - `/rtc`：交给 `rtc.mjs` 自己判（`applyHardeningHeaders` 之后由 rtc.attach 注入回调）（`:10224-10230`、`:4399-4409`）
  - `/h264-rtc`：`sourceAllowed` + `authorized`（`:1417-1428`）
  - **未知 upgrade 路径由 `attachAudioWs` 销毁**，白名单 `/rtc`,`/ws-h264`,`/ws-exp`,`/ws-input`（顺序敏感，见 ⑤）（`:4404-4411`）

### 4.2 HTTP 路由表（按功能分组，全部来自本文件）
| 分组 | 路径 | 方法 | 作用 | 关键副作用 | 行号 |
|---|---|---|---|---|---|
| 页面 | `/` | GET | 渲染 `PAGE(KEY, manifestHref())`，并下发 `screen-key` cookie（HttpOnly/SameSite=Strict/1年） | 每次打开写 cookie | `:10155-10163` |
| 页面 | `/page-ver` | GET | 页面版本号 | — | `:6355-6361` |
| 画面 | `/frame.jpg` | GET | 低频画面，`?w=&q=`，上限 `deliverCapW()` | 计入 `lastPoll`/`ultraNoteServe` | `:10165-10194` |
| 画面 | `/h264-init` | GET | 当前 `avcC`（**只返回 avcC，不返回 hvcC**） | — | `:8212-8224` |
| 画面 | `/h264-quality` | GET/POST | 编码档位查询/设置（见 3.5） | 可能重建编码器、写配置、落状态 | `:8395-8850` |
| 画面 | `/h264-streams` | GET | 主/第二路侧车与会话概览 | — | `:9145-9152` |
| 画面 | `/h264-status` | GET | 总诊断（见 3.18） | 冷却到期会把 `H264_CAPABLE` 归 null | `:9154-9226` |
| 画面 | `/h264-window` | POST | 单窗口采集 `{hwnd}`（参数没变就什么都不做） | 会 `h264Stop` + 600ms 后重启 | `:8237-8265` |
| 画面 | `/h264-stream-pick` | POST | 分路决策（见 3.6） | 可能改第二路档位/触发 replan | `:8269-8376` |
| 画面 | `/device-check` | GET | 设备审查结果（`?refresh=1` 且>60s 可重审） | 可能跑采集探针 | `:9079-9102` |
| 画面 | `/config-info` | GET | 配置真实路径与 live/seen/file | — | `:8379-8394` |
| 画面 | `/set-quality` | POST | 发送宽度（800..3840），立即生效 | 写 `maxCaptureWidth` | `:7091-7147` |
| 画面 | `/rtc-on` `/rtc-off` `/rtc-quality` | POST | 流畅模式开关 / 按 RTT 调码率 | 改 `sourceState`/`capture.mode` | `:9228-9257` |
| 画面 | `/mode` | POST | 源（mjpeg/raw）、monitor、window、width（钳到 `[0,CAP_W]`） | 写 `capture.mode`，切窗口顺带 focus | `:9418-9452` |
| 画面 | `/sources` | GET | 显示器/窗口枚举（600ms 缓存 + 异步刷新） | **绝不能同步枚举**（曾 2819ms 卡死） | `:9395-9416`、`:4692-4722` |
| 画面 | `/cursor` | GET | 光标坐标（必要时向注入器要一次） | — | `:9330-9337` |
| 画面 | `/rtc264/offer` `/answer` `/close` | POST | Pion 侧车信令代理（同源）；`?codec=` `?stream=2` `?client=` `?pv=` | 触发 `offerSessionCodec`/起侧车/记 `LAST_WATCH` | `:7639-7730` |
| 输入 | `/input` | POST | 老输入通道（`{events:[]}` 或单事件） | `input.send` | `:9491-9508` |
| 输入 | `/unblock` | GET | 抢前台（UIPI） | 起 PowerShell | `:7551-7562` |
| 输入 | `/showdesktop` | POST | 显示桌面 | — | `:7563-7594` |
| 音频 | `/ws-audio` | WS | PCM 广播 | — | `:4394-4441` |
| 屏 | `/screen/sleep` `/wake` `/off` `/on` `/state` | POST/GET | 息屏/唤醒/背光/状态 | 起 `lock-screen.ps1`、WMI 改背光 | `:9104-9144`、`:3061-3170` |
| 屏 | `/privacy/status` `/on` `/off` `/beat` `/image` | GET/POST | 防窥屏（先开者为准） | 起/停遮罩；上传锁屏图（png/jpg/webp ≤6MB） | `:7790-7860` |
| 文件 | `/files` `/files/dir` `/files/open` `/file` `/browse` `/download` | GET/POST | 浏览/下载/上传 | 大量磁盘 IO | `:6529-6889` |
| 文件 | `/upload/init` `/part` `/status` `/done` `/abort` `/pending` | POST/GET | 并行分片上传（100GB 级） | — | `:6662-6791` |
| 剪贴板 | `/clipboard` | GET/POST | 文本剪贴板 | — | `:6487-6528` |
| 许可 | `/licence` | GET/POST | 状态/机器码；粘贴安装 | 写 `licence.json` | `:6254-6354` |
| 网络 | `/tailscale-status` `/ts-netcheck` `/tailscale-install` `/tailscale-https` | GET/POST | Tailscale 体检/安装/HTTPS 入口 | 起安装器、写 serve 配置 | `:6401-6480` |
| 网络 | `/offline/on` `/offline/off` `/offline/repair` | POST | 离线模式与防火墙修复 | 改配置 + UAC + 重启自己 | `:8038-8095` |
| 网络 | `/lan-check` | GET | 局域网自检（监听/防火墙/证书/USB 网卡） | 多次 `execFileSync`（阻塞！） | `:7983-8028` |
| 网络 | `/hotspot/on` `/off` | POST | 电脑热点 | UAC | `:8147-8168` |
| 网络 | `/stream/lan/on` `/off` `/status` | POST/GET | Sunshine 局域网串流开关（**与画面 `/stream` 无关**） | 改配置 + 防火墙 | `:8099-8146` |
| 网络 | `/qr` `/offline-info` `/restart-service` | GET/POST | 二维码/离线信息/仅重启 | `process.exit(0)` | `:7944-8034` |
| 更新 | `/update-progress` `/update-check` `/update-install` | GET/POST | 更新（只有客户点才联网） | 下载安装包 | `:7151-7412` |
| 组件 | `/sunshine-*` | GET/POST | 高性能模式（Sunshine）代理/配对/修复/卸载 | 起 MSI/UAC | `:6889-7090` |
| 诊断 | `/diagnose` `/wc264-diag` `/page-ver` `/health` | GET/POST | 诊断包/客户端健康上报（含 `{bg:0 \| 1,sid}`）/健康 | 写日志、服务端计时断流 | `:8168-8212`、`:8926-8990` |
| 其他 | `/game-list` `/game-add` `/game-remove` `/power/status` `/power/apply` `/lock` `/sw.js` `/manifest.json` `/ca.crt` `/pcm-worklet.js` `/wc264-worker.js` `/icon-*` | 混合 | 游戏列表/定时开关机/锁屏/PWA 资源 | — | `:9531-10150` |

> 注：`/h264-init` 只回 `avcC`（`:8218`），而页面走的是 WS init（同时支持 hvcC）。HEVC 设备不应依赖 `/h264-init`。

---

## ⑤ 模块级单例与共享状态（bug 温床）

### 5.1 会被"多路复用"的全局对象
| 状态 | 定义处 | 被谁共享 | 串味/踩踏风险 |
|---|---|---|---|
| `h264`（`proc/init/initInfo/pending/clients/bytes/frames/dualMode/dualInit/frames1/2/lastFrameAt/killPending/startQueued/offerPending/cap`） | `:813-825` | 所有 `/ws-h264` 观众 + 侧车会话 + 双路 | 全进程只有一只编码器；重启会清 `initInfo` 并需要给每个观众重发 init（`:1816-1818`、`:8824`） |
| `h264Wss` / `inputWss` / `audioWss` | `:2453`、`:3909`、`:3998` | **模块级单例**，所有监听（回环/tailnet/LAN）共用 | `wireServer` 会被调 N 次（见 5.3），故每个都有 `__xxxConnBound` 幂等守卫（`:3818`、`:3910`、`:4393`、`:4427`） |
| `H264_W/H/FPS/KBPS/REQ/AUTO/IR_MS/CODEC/WANT_CODEC/NATIVE/ZEROCOPY/MON/RECT/WIN/QF` | `:199-235`、`:275-279`、`:344-346`、`:567-573` | 全进程 + 多条链路 | 只有一条主路档位 → 任何设备改档影响所有共享主路的人（靠 3.5 的租约/匿名/被动三重约束缓解） |
| `DEVICE` / `DEVPROF` | `:380-391`、`:461` | 整机 / 每设备 | `DEVICE.clamped` 是"还原原值"的唯一凭据，被 `deviceApplyCaps` 与 `h264MarkAvailable` 双方改写（`:409-449`、`:791-804`） |
| `ABR` | `:1132` | 主路 | 只跟 `H264_KBPS` 走；用户改档必须 reset（`:8462-8467`） |
| `PRIMARY_OWNER` / `LAST_WATCH` / `CLIENT_SEEN` | `:3511-3537` | 所有设备 | 主人租约是"共享主路"的唯一仲裁；`CLIENT_SEEN` >64 才清理（`:3535`） |
| `S2`（`side/proc/pending/initInfo/profile/ownerClient/status/audio`） | `:2872-2883` | 第二路整套 | 设计上**不复用 `h264.*`**；但 B2 模式下第二路复用主 ffmpeg 输出 → **停主路=冻第二路**（`:2833-2836`） |
| `sourceState` / `capLevel` / `published` | `:4690`、`:4753`、`:4589` | 抓屏侧 | `/mode` 与 `publishViewers` 都在写；宽度写错整条画质链偏（`:4741-4747`） |
| `encCache`（帧+参数 → JPEG） | `:4553-4570` | 所有 `/frame.jpg` 观众 | key=`stamp:w:q`，>16 清空；多端共享同一份缩图 |
| `frame` / `frameStamp` / `dropBySid` | `:4812-4813`、`:4503` | 全进程 | 内存里保留"最后一帧好图"，避免读到写了一半的文件（`:4811-4828`） |
| `authFails` | `:4967` | 全进程 | >256 清理过期项（`:4992-4997`） |
| `privacy` / `backlightOff` | `:3702`、`:3067` | 全进程 | 先开者为准；`privacy.hold` 区分"控制端断开自动撤"与"保持型息屏"（`:3703`、`:3795`） |
| `globalThis.__paBgTimers` / `__paLastDiag` / `__paDiagSweep` | `:8861`、`:8907-8908` | 全进程 | **这些定义写在 HTTP handler 内**，每个请求都会执行，所以必须挂 `globalThis` 并加一次初始化守卫（注释明写这是 2026-11-14 踩到的坑） |
| `INPUT_STATS` / `INPUT_RECENT` / `INPUT_BATCH` / `TOUCH_PROBE` | `:159-168`、`:2528` | 两条输入通道 | 只做观测；`INPUT_RECENT` 上限 24（`:167`） |

### 5.2 必须遵守的**顺序**约束（写死的）
1. `wireServer()` 里 `attachExpWs` **必须早于** `attachAudioWs`：后者会销毁白名单外的 upgrade socket，注册晚了光标通道会被自己人掐掉（`:10235-10238`）。
2. `attachAudioWs` 的"未知路径销毁"白名单必须同时含 `/rtc`（rtc.mjs 已升级成功，若这里再 destroy → 信令 1006，"流畅模式一直连不上"就是 2026-10-29 的真实回归）与 `/ws-input`（2026-11-17 新增，漏了就让输入 WS 一连就断）（`:4399-4410`）。
3. `h264Start()` 前必须确认 `killPending===false && h264.cap===null`，否则并发多只编码器共用一个解析缓冲（2026-11-05 卡死 node）（`:1978-1982`）。
4. `h264Stop()` → 等 `exit` → 才 `h264Start()`；`startQueued` 只在"确有观众或 `offerPending>0`"时兑现，否则会 5 秒一轮空转（`:2197-2236`）。
5. B2 两路必须先让命名管道 `listening`（`h264DualOn` 已门控），否则 ffmpeg 报 `No such file or directory` 秒退两次 → 整条清晰模式被标不可用 60s（`:2001-2006`）。
6. 原生编码器占着 DXGI（单消费者），**不能再起第二只 ddagrab 进程**（`s2StartEncoder` 里显式跳过）（`:3330-3348`）。
7. `persistQualityToConfig` 与 `h264CfgReload` 互相写同一文件：写完必须同步 `cfgH264Seen` 与 `cfgMtime`，否则热重载会把自己的写入当成外部改动（`:1252-1256`）。

### 5.3 `wireServer` 被调用几次
- 每个监听 host 调一次：`hosts = ['127.0.0.1', <tailscale IP>]`，离线/LAN 时再加 LAN IP（`app/start-screen.ps1:95,109,234`）；然后离线模式额外为 8661(http) 与 8662(https) 各调一次（`:10395-10418`）。
- 即**正常 2 次、局域网上限 4~5 次**；注释里写的"3 次"是含 LAN http/https 的口径（`:1413`、`:3814`、`:4337`、`:4392`）。

---

## ⑥ 脆弱点与历史雷区（带日期，全部有注释证据）

### 6.1 已经踩过的坑（按时间）
| 日期 | 现象 | 根因 | 现修法 | 出处 |
|---|---|---|---|---|
| 2026-10-29 | 流畅模式一直连不上，几秒退回清晰 | P4-4 让 `attachAudioWs` 把 `/rtc` 也 destroy，Node upgrade 派发给所有监听器 → 信令被掐（1006） | `/rtc` 进白名单，绝不碰 | `:4399-4410` |
| 2026-10-30 | 手机 PWA 装上后打开 401"缺了钥匙" | 安卓/Safari 安装后的 web app 不共享 cookie，`start_url='/'` 既无 cookie 也无 `?k=` | `start_url` 重新带密钥；manifest 走短时签名 token | `:10093-10105`、`:4937-4946` |
| 2026-10-31 | 同 tailnet 任意人可免密钥读 `/health` 并拿到 `fg=<窗口标题>` | tailscale serve 让来源变 127.0.0.1，命中"本机自连"豁免 | 统一鉴权 + `/health` 脱敏 | `:6165-6169`、`:6365-6374` |
| 2026-10-31 | 一台拿旧书签的手机错 8 次把整个 tailnet 锁死 | 按 IP 计失败次数，serve 后全同 IP | 优先用 `tailscale-user-login`；回环无身份只记日志 | `:4972-4984` |
| 2026-11-05 | 整条画面服务黑屏后 node 卡死 | 多只 ffmpeg 同时喂一个解析缓冲 | `killPending` + `h264.cap` 双门 | `:1979-1981` |
| 2026-11-05 | stop→exit→start→stop 每 5 秒空转 | `startQueued` 无条件兑现 | 只在有观众/offerPending 时兑现 | `:2227-2229` |
| 2026-11-05 | 侧车残留服侍新页面（旧版本/旧 TURN） | Node 被 supervisor 重启，子进程不退 | 先请残留退出再拉起 | `:2602-2604` |
| 2026-11-05 | 副屏画面与操控对不上 | 只改裁剪矩形，没换 `ddagrab output_idx` | `H264_MON` 同步切换 | `:226-228` |
| 2026-11-05 | 所有机器都退回 `h264_mf` 软编 | NVENC 探测帧 64x64 小于最小尺寸 → 永远失败 | 640x480 探测 | `:287-289` |
| 2026-11-06 | GPU 侧缩放不可用 | `ddagrab video_size` 是裁剪不是缩放；`scale_d3d11` 创建 NV12 纹理失败 | 缩放留在 CPU，但把"缩放+转 NV12"合成一次 pass | `:1996-2000` |
| 2026-11-2023 后台冻结 | 客户端进后台后一直在传 | 页面 `setTimeout` 与原生 `evaluateJavascript` 两条停流路都不触发 | 服务端计时（`PA_BG_STOP_MS`，默认 120s）+ diag 心跳超时（`PA_DIAG_TIMEOUT_MS` 180s） | `:8856-8925` |
| 2026-11-10 | 高帧率+低码率 → ffmpeg `exit -8` 黑屏 | 每帧码率预算不足（125B/帧） | 每帧 ≥900B 自动抬码率 | `:8700-8714` |
| 2026-11-10 | `2560x1600@240` 反复 exit -8 | 数据量超 Node 解析管道 | 像素率 492M px/s 封顶 + 标准档降帧 | `:8719-8742` |
| 2026-11-10 | 页面画质下拉框变空白 | 降到 `213fps` 这种非标准档 | 对齐 `[30,60,90,120,240]` | `:8730-8735` |
| 2026-11-10 | 两台设备各调一次画质互相打断（黑 1~2s） | 无条件 `kill+spawn` | 幂等：真变了才重启 | `:8427-8436`、`:8789-8790` |
| 2026-11-11 | 压测 churn 时事件循环卡 2819ms → 音频丢 3.5s | 解析函数同步、`mp4Boxes` 整段扫描 | 记录耗时 + 8MB 安全阀 | `:1895-1907`、`:1293-1300` |
| 2026-11-11 | 页面 2 秒轮询 `/sources` 导致全链停摆 | `execFileSync` 同步枚举窗口（卡死程序能跑几秒） | 异步 + 后台刷新 + 600ms 缓存 | `:4692-4722` |
| 2026-11-11 | 两路模式互相拖死、dropped=1321 | 第二路是另一只 ffmpeg 自己 ddagrab 同一块屏 | 一次采集 fan-out 到两个输出（B2） | `:2884-2896` |
| 2026-11-11 | ffmpeg 报 `File already exists` 秒退 | 命名管道被 file 协议当成已存在文件 | 必须加 `-y` | `:2049-2052` |
| 2026-11-11 | 熄屏/锁屏时探针失败 → 画质被永久压成 fallback | 临时态当成能力不足 | `transient` 判据不降档 + `clamped` 还原 + 5 分钟重审 | `:709-716`、`:775-807` |
| 2026-11-13 | 两台 HEVC 设备互相抢主路主人 | 租约只认 60s 内的 offer，稳定观看不再发 offer | 心跳窗口 30s + 观看 60s + 仅认领 20s | `:3524-3551` |
| 2026-11-13 | 走第二路的设备仍占"主人"→ 主路空着没人用 | 没在分到第二路时撤销主路认领 | `releasePrimaryIf()` | `:3552-3562` |
| 2026-11-13 | 页面 `AUTOQ` 不带 client 就把主路画质改掉并重启 | 只在有 `m.client` 时校验主人 | 任何画质字段都要求"有资格的 client" | `:8595-8616` |
| 2026-11-16 | 平板被锁在 1280x800 | `s2ApplyProfile` 缺字段时用 `1280/30/12000` 兜底 | 缺字段保留当前值 | `:3402-3415` |
| 2026-11-16 | 第二路被旧页面永久占着 | 只在"无主/90s 过期"才换主人 | 最后请求者拥有 + 幂等应用 | `:3611-3621` |
| 2026-11-17 | **单击变双击** | `wireServer()` 跑多次 + 四个 WS 的 `WebSocketServer` 是模块级单例 → 每个连接挂多个 message 监听 | 每个 wss 加 `__xxxConnBound` 幂等守卫 | `:3814-3817`、`:1413`、`:4337`、`:4392` |
| 2026-11-17 | 输入 WS 一连就断、兜底模式永远退回 HTTP POST | `attachAudioWs` 的销毁白名单没加 `/ws-input` | 白名单补齐 | `:4407-4409` |
| 2026-11-17 | 花屏 | WS 发送侧 `bufferedAmount>1MB` 就静默丢 P 帧 | 阈值降到 96KB + gap 状态 + 只等关键帧 + 要 IDR | `:1046-1064` |
| 2026-11-17 | 声音"偶尔电声 + 音画不同步" | 音频 1920B/10ms 吃 Nagle 攒包；256KB 一次丢 1.37s | `setNoDelay` + 阈值 64KB | `:4422-4424`、`:4006-4009` |
| 2026-11-17 | 关键帧突发造成"规律性顿一下" | `-g 60` 每 0.5s 一个 330~490KB 的 IDR | intra-refresh（`forced-idr` + 按时间强制真 IDR） | `:204-222`、`:1488-1507` |
| 2026-11-17 | 换档黑 523~1000ms | 重建编码器 | 原生编码器 stdin 热更新 `{kbps,fps}`（0ms） | `:8791-8805` |
| 2026-11-17 | 零拷贝从没真正跑过（CPU 一直 2.7 核） | 探测与 spawn 都写 `-pix_fmt nv12`，ffmpeg 插 `auto_scale` 失败 | 必须写 `-pix_fmt d3d11`（0.18 核） | `:321-326`、`:2070-2075` |
| 2026-11-17 | 平板点 2560 → H.264 解不动 → 重连循环 | 第二路请求照单全收（手动不压） | 第二路按 `devProfCeiling` 压（手动也压） | `:8629-8656` |
| 2026-11-17 | 设备被永久压 60fps | `devCap` 偶发只报 `max{w,h}`，缺 fps 时用 `\|\| 30` 兜底、缺 hz 时 `fpsForHz(0)`，把上限算成 60 并落盘 | fps+hz 都缺 → 不动；hz 缺 → 不封顶 | `:511-538` |
| 2026-11-17 | 画质被匿名来源反复压回 1920 | 共享主路谁都能改 | 匿名 auto 降档拒绝（回 `200 skipped`） | `:8468-8488` |
| 2026-11-17 | 后台标签一重连就把正在用的平板降档 | 无"谁在操作"概念 | `activeCid` + 被动设备不降档 | `:8512-8545` |
| 2026-11-17 | 第二路默认 hevc 却按 H.264 解 | 双路 init 里每条流的编码被写死 hevc | 按 `streams[].kind/codec` 分别建 avcC/hvcC | `:1745-1761` |
| 2026-11-17 | 一台设备回落 H.264 拖全家 | 全局编码器被切成 H.264，原生/两路全失效（自锁） | 只有"没有其他观众"才允许整体切 | `:2244-2276` |
| 2026-11-18 | 连上了但黑屏 | ffmpeg 起来就死（存活 <3s）却停在死链上 | 判定该路不可用并放回原生重试 | `:1923-1931` |
| 2026-11-18 | 看门狗连续失败撞 rc=8 | 原生编码器被杀后显存没回收 + 重试太快（原 600ms） | 重试延迟 `3000×N`，连 4 次失败 → 2 分钟走 ffmpeg | `:1875-1884` |
| 2026-11-18 | 配置被写成 240fps | 面板持久化直写用户值 | 写配置时 `fps=min(120,…)` | `:1249-1250` |
| 2026-11-18 | 单设备被塞进 1280x800 第二路 / 主路在 HEVC↔H.264 反复重启 | 用"客户端自称只解 h264"决定主路编码 | 单设备永远给主路；主路 codec **只由配置决定** | `:8293-8325`、`:8305-8316` |

### 6.2 我在代码里看到、但**没有运行验证**的潜在问题（标注"未确认"）
1. **`attachExpWs` / `attachH264Rtc` 的 wss 是函数局部变量，但"只绑一次 connection"的守卫是全局的**：第二次 `wireServer()` 会注册新的 upgrade 处理器，并用**新的** `wss` 升级成功，而该 `wss` 上没有 `connection` 处理器 → 第二个监听（如 8662/LAN、或 hosts 里的第二个地址）上的 `/ws-exp`、`/h264-rtc` 连接会被接受但**永不下发数据**（`:4340`+`:4378-4380`；`:1416`+`:1429-1431`）。同理 `attachExpWs` 的 `clients/timer/lastSent` 也是每 server 一份，第二个 server 的定时器永远不启动。**未确认**（需双地址实测）。
2. `/ws-audio` 的 403 响应用了**双转义**：`:4413` 是 `'HTTP/1.1 403 Forbidden\\r\\n…'`（字面量 `\r\n`），而同类代码（`:1422`、`:3825`、`:3917`、`:4370`）都是 `\r\n` → 该分支写到 socket 上的不是合法 HTTP 响应头。**未确认**（只在"来源非法"这一条极窄分支触发）。
3. `steamLibDirs()` 在 ESM 里用 `require('node:child_process')`（`:9540`），`require` 未定义 → 抛异常被 `catch` 吞掉，Steam 注册表探测**永远静默失效**（只靠 `C:\Program Files (x86)\Steam` 等硬编码路径兜底）。**未确认**（未实调 `/game-list`）。
4. `/h264-quality` 里"自动档按设备上限压宽度"写了**两遍**（`:8492-8511` 与 `:8561-8572`），条件略有差异（一个有 `forceW` 判断、一个用 `_lim.fps` 连带压 fps）→ 后续改动容易只改一处。
5. `/lan-check`、`/stream/status`、`/power/*` 等仍用 `execFileSync`（`:7990`、`:7997`、`:8011`、`:8108`、`:6474` 70s 超时）→ 与 2026-11-11 那次"同步枚举卡死全链"同一类风险，只是这些路由调用频率低。
6. `devProfNoteFail()` 会**直接改写用户的 `product.config.json`**（`:608-624`），与 `persistQualityToConfig()`、`h264CfgReload()` 三方同时写同一文件；虽有 `cfgMtime/cfgH264Seen` 对齐，但三者写的是不同字段（`width` vs `width/fps/kbps`），存在"配置被服务端悄悄改窄"的观感风险。
7. 注释与实现不一致（不影响功能，但会误导后来人）：
   - ABR 注释 `×0.7 / ×1.12`（`:1127-1129`）vs 代码 `0.65 / 1.08+1/3`（`:1161`、`:1169`）。
   - `:8631-8634` 注释称"第二路永远是 **H.264**"，而 `h264DualS2Codec()` 默认返回 `hevc`（`:1651`），且 `:1641-1650` 明说暂时仍编 HEVC。
   - `:4486` 仍写"两种看画面方式：MJPEG 流（实时）或 `/frame.jpg` 轮询"，实际只剩后者（见 ⑦）。
   - `:6009` 提到"清晰模式 `/stream` + 流畅模式 RTC"的并发上限，`/stream` 已不存在。

---

## ⑦ 无法确认 / 二手文档与代码冲突

| # | 事项 | 结论 |
|---|---|---|
| 1 | 文件规模 | 任务书"9056 行 / 581KB"过期；实际 **10,435 段（按 `\n` 分割，read 工具末行 10434）/ 483,111 字节**。不要用 `Get-Content` 校准行号（见文首口径）。 |
| 2 | **`/stream`（MJPEG 多部分流）是否存在** | **代码里不存在**。`docs/架构盘点.md` §2.1（`:118-146`、`:492`）与 `docs/README.md`（`:183`、`:884`）仍把它写成清晰模式主链路 + 双缓冲换流；实际 `streams` 只读不自增（`screen-server.mjs:4488`、`:4611`、`:4645`、`:4785`），`page.mjs` 对 `/stream?...` 命中 0 次（只有 `/stream/status`、`/stream/lan/*`，那是 Sunshine 串流开关）。**以代码为准：MJPEG 直播流已退役，仅剩 `/frame.jpg` 轮询。** |
| 3 | `STRICT_AUTH_PATHS` | **变量不存在**。只在 L10100 的一句注释里出现（`"…自 P0-1 起就在 STRICT_AUTH_PATHS 里…"`）；现行是 `PUBLIC_PATHS` 白名单（`:6191`）+ manifest token（`:6196`）+ 文件路由前的兜底复检（`:10150`）。任务书里的 `STRICT_AUTH_PATHS` 属于历史名称。 |
| 4 | `/ws-audio` 头字段 `chunkMs` | 代码发 `chunkMs:10`（`:4433`）；`docs/架构盘点.md:212` 写 `chunkMs:20`。代码为准（与内存记录"10.00ms 一块"一致）。 |
| 5 | `page.mjs` 规模与《架构盘点》可信度 | `docs/架构盘点.md:46` 写"page.mjs（1095 行）"；实际 **12,070 行 / 736,908 字节**（前端同事已确认）。它是"page.mjs 1095 行、screen-server 约千行"时代的旧文档，其中所有 `文件:行号`（如 `screen-server.mjs:195,256,779,814`、`capture.cs:712-722`）**一律不可作为证据**，只能当背景/意图参考。 |
| 6 | 侧车端口 | 代码默认 `RTC264_PORT=9800`（`:2605`），生产配置是 **9801**（`product.config.json`）；第二路默认 9810/9910/9912（注释 `:2851`）。引用端口时以配置为准。 |
| 7 | `/h264-rtc`（DataChannel 传输） | 服务端实现完整（`:1390-1467`），但 `page.mjs` 里 0 处引用，`/h264-status` 也不暴露它的计数。**疑似退役/仅实验保留**——未确认是否有外部客户端在用。 |
| 8 | `wt`（`cfgH264.wt`，`{enabled:false,port:8444,hash}`）与 `wtSrv` | 配置里有、代码里只剩 `let wtSrv = null`（`:229`），**没有实现**（疑似废弃的 WebTransport 试验）。未确认。 |
| 9 | `H264_UI_TRACK`（渲染路径开关，`:568-572`） | 服务端可下发 `ui.track`，`page.mjs` 是否真的按它切 track/canvas **未验证**（不在本次调研范围）。 |
| 10 | `/health` 的 `503 no-frame` | `frame` 为 null 时返回 503（`:6388`）。若 supervisor 以 2xx 为存活判据，冷启动/无帧期会被判"服务死了"——`docs` 里提到过 supervisor 行为，但我**没有读 `supervise.ps1`** 验证它的判据，**未确认**。 |
| 11 | 双地址（回环 + tailnet）下的实际 upgrade 行为 | 见 6.2-1：理论上 `/ws-exp`、`/h264-rtc` 在"第二个监听"上不可用，但**没有实机验证**（需要 `ss`/`curl` 级别实测或加日志）。 |
| 12 | `PA_FORCE_MF`、`PA_DEVICE_LEVEL`、`PA_FORCE_*` 等测试开关 | 只列代码里存在的：`PA_FORCE_MF`（`:292`）、`PA_DEVICE_LEVEL`（`:724`）、`PA_BG_STOP_MS`（`:8860`）、`PA_DIAG_TIMEOUT_MS`（`:8906`）、`SCREEN_PIPE`（`:4832`）。是否有其它环境变量影响生产，未逐一排查（全文只有这些 `process.env` 读取点）。 |
