# 原生解码原型（④ / A1~A2）

> 目标：拿到 UU 同级的 **2560×1600@90 硬解**。这条路的必要性已经用真机数据确认：
> 平板的 `[devcap] maxAvc=1920x1200@120 maxHevc=1920x1200@90` —— **WebCodecs 的上限就是 1920×1200**，
> 而 UU 在同一块屏上跑 2560×1600 HEVC，它走的是 MediaCodec + SurfaceView。
> 完整设计、里程碑与排期见 `docs/方案-原生解码与追平UU-2026-11-17.md`。

## 这里有什么

| 文件 | 内容 |
|---|---|
| `FrameSource.java` | 传输层接口（**不 import android** —— 这样能在电脑上直接跑协议测试） |
| `NativeDecodeSpike.java` | 两个东西：①`probeHevc()` 打印本机 **MediaCodec** 的真实 HEVC 能力；②`Decoder` 最小解码内核（hvcC → MediaCodec → Surface，零拷贝上屏） |
| `WsFrameSource.java` | 最小 **WebSocket 客户端**（RFC6455 握手 + 帧解析），直连服务端现成的 `/ws-h264`；已对齐 `[ts int32BE][key u8][len uint32BE][data]` 与 `h264-init` JSON |
| `jvm-test/WsTest.java` + `run-test.ps1` | **纯 JVM 协议自测**（不需要设备）：连真实服务端，验证握手/init/hvcC/帧头/关键帧 |
| `standalone/` | **可安装的验证 APK**（独立 App，debug 签名，20.4 KB）：启动即跑探针；填 `ws://` 地址点"开始"就能把 HEVC 解到 SurfaceView 看帧率 |

**已经验证到的程度**：
1. 全部类 `javac` 对 `android-34/android.jar` **编译通过**（Java 8）；
2. **协议层已用真机服务端验证通过**（2026-11-17 01:0x，纯 JVM，无设备）：
   ```
   [init] codec=hvc1.1.6.H150.90 1920x1200 desc=132B
   frames=493  fps=54.3  mbps=6.18  wall=9082ms      ← 服务端 60fps 档位，首帧 key=1
   PASS（收到视频帧）
   ```
   即：握手、init JSON、hvcC base64 解码、帧头解析、关键帧标记**全部与产品服务端对齐**。
3. **可安装的验证 APK 已构建**：`standalone/dist/lightscreen-native-spike.apk`（20,883 B，debug 签名，
   `aapt2 dump badging` 校验：`com.lightscreen.spike` / minSdk 24 / targetSdk 34 / 启动 Activity 正确；
   包里含 `AndroidManifest.xml` + `classes.dex`）。该目录被 `.gitignore` 的 `dist/` 规则排除 —— **APK 只在本机**。
**还没验证**：MediaCodec 实际上屏（需要 adb 设备）—— 见下面"真机验证步骤"。

## 最快的一条验证路（不用等发布版 APK）

```powershell
$adb = 'D:\android-toolchain\sdk\platform-tools\adb.exe'
& $adb install -r 'D:\download\办共\phone-access-product\android\native-spike\standalone\dist\lightscreen-native-spike.apk'
& $adb shell am start -n com.lightscreen.spike/.SpikeActivity
```
启动后界面左上角会自动打出 **`[MediaCodec HEVC 能力]`** —— 重点看 `2560x1600=1` 还是 `0`：
- `1` → 原生路可行（UU 同级 2560 有戏）；
- `0` → 这块 SoC 真不支持，维持 1920×1200@90。

然后在 App 里填 `ws://<电脑IP>:8660/ws-h264?k=<密钥>&s=spike` 点「开始」，就能看到
`[init] hvc1…`、每 3 秒的 `frames/fps` 和 SurfaceView 上的画面（这一步验证 MediaCodec 上屏）。

## 为什么单独放这里、不塞进主 App

主 App（`MainActivity.java` 97KB）是 WebView 壳，把解码塞进去风险大、也没法灰度。
这个类只依赖 `android.media` / `android.view`，可以独立编译、独立接线：

```
android/native-spike/NativeDecodeSpike.java      ← 原型源码（本文件所在目录）
D:\android-toolchain\lightscreen-app\app\src\main\java\com\lightscreen\app\   ← 真正参与 APK 构建的目录
```

> 注意：仓库里的 `android/lightscreen-app/src/main/java/com/lightscreen/app/MainActivity.java` 只有 457 字节（壳），
> **真正的主 Activity 在工具链目录里**（97KB）。接原生解码时把 `NativeDecodeSpike.java` 拷到工具链那个目录，
> 再新建一个开关 Activity（见下）。

## 接线步骤（A1 + A2，约 2~3 天）

1. 拷贝：`NativeDecodeSpike.java` → `D:\android-toolchain\lightscreen-app\app\src\main\java\com\lightscreen\spike\`
   （包名 `com.lightscreen.spike`，与主 App 同 APK 不同包）。
2. 新建 `NativePlayerActivity`（约 80 行）：
   ```java
   // 伪代码：SurfaceView + Decoder
   SurfaceView sv = new SurfaceView(this);
   setContentView(sv);
   sv.getHolder().addCallback(new SurfaceHolder.Callback() {
       public void surfaceCreated(SurfaceHolder h) {
           dec = new NativeDecodeSpike.Decoder(h.getSurface());
           src = new WsFrameSource(url);   // 见下：接 /ws-h264
           src.start(dec);
       }
       public void surfaceDestroyed(SurfaceHolder h) { src.stop(); dec.release(); }
       ...
   });
   ```
3. 传输层：**已写好** `WsFrameSource`（接现成的 `/ws-h264`；服务端发 `h264-init{codec,description(base64),width,height}`
   + 每帧 `[ts int32BE][key u8][len uint32BE][data]`）。注意 **wss/TLS 未实现** —— 局域网/回环直接用 `ws://`，
   走 tailnet 的 https 域名时要换成本机 http 端口（或后续补 TLS）。
4. Manifest 里加 `<activity android:name=".NativePlayerActivity" android:exported="false" />`，
   入口做成"设置里连点 5 次版本号"这类隐藏开关，默认关闭。
5. `AndroidManifest` 不改权限（INTERNET 已有），SurfaceView 不接收触摸，输入仍走 WebView。

## 真机验证步骤（有 adb 时）

```powershell
$adb = 'D:\android-toolchain\sdk\platform-tools\adb.exe'
& $adb devices                       # 需要看到设备
# 1) 探针（最重要的一步）：打印 MediaCodec 真实 HEVC 上限
& $adb shell am start -n com.lightscreen.app/.NativeProbeActivity   # 或先跑一次 logcat
& $adb logcat -s NativeDecodeSpike | Select-Object -First 20
# 2) 期望输出（示例）：
#   c2.mtk.hevc.decoder hw=1 size=16x16-4096x4096 fps=... 2560x1600=1 2560x1600@90=1
# 3) 如果 2560x1600=1 → 原生路可行（UU 就是这么做的）；=0 → 这块 SoC 真不支持，维持 1920
```

## 构建（工具链，约 20 秒，零第三方依赖）

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File 'D:\android-toolchain\lightscreen-app\build-apk.ps1' `
  -VersionCode 300 -VersionName '2.3-spike' -OutName 'lightscreen-native-spike.apk'
```

> ⚠ 该脚本最后会把产物拷到 `%USERPROFILE%\Downloads\PhoneAccess\light-screen-spike.apk` 和
> 仓库 `dist/android/LightScreen-Android-v<版本>.apk`。**只出候选包、不上传**（发版规则）。

## 风险与回退

| 风险 | 缓解 |
|---|---|
| 不同 SoC 的 HEVC 支持差异 | `probeHevc()` 先探测；`Decoder.configure` 失败就自动回 WebView 路径 |
| SurfaceView 吃触摸 | SurfaceView 不接收触摸事件，输入仍由 WebView 处理 |
| 旋转/切档导致 Surface 变化 | A3 阶段处理（重建 decoder + 等关键帧，和网页端同一套 needKey 逻辑） |
| 整体回退 | 隐藏开关默认关闭，`app.nativeDecode=false`；APK 版本号递增，旧版永久留档 |
