// nvenc.cs —— 原生编码器（DXGI 抓帧 → GPU 缩放 NV12 → NVENC 直接编码 → 服务端 WS 协议）
//
// 2026-11-17（阶段 3 / 两路）：重构为**一次采集、两路编码**。
//   - 为什么必须在一个进程里：DXGI Desktop Duplication 是**单消费者**，第二个进程再抓同一块桌面会
//     直接 E_ACCESSDENIED / ACCESS_LOST（之前的 nvenc.exe 与 ffmpeg ddagrab 也互相冲突）。
//   - 所以：一次 AcquireNextFrame → 两个 VideoProcessor（各自分辨率）→ 两个 NVENC 会话 → 同一 stdout。
//   - 单路模式行为与旧版**完全一致**（同样的 init 行、同样的帧格式），便于随时回退。
//
// 编译（x64 + /unsafe，引用 SharpDX 四件套）：
//   csc /nologo /target:exe /platform:x64 /unsafe /optimize+ /out:nvenc.exe ^
//       /r:SharpDX.dll /r:SharpDX.DXGI.dll /r:SharpDX.Direct3D11.dll /r:SharpDX.Mathematics.dll nvenc.cs
//
// 用法：
//   单路：nvenc.exe ws <W> <H> <seconds> <fps> <kbps> <hevc|h264> <vbr|cbr> ws
//   两路：nvenc.exe ws <W1> <H1> <seconds> <fps1> <kbps1> <hevc|h264> <vbr|cbr> ws dual <W2> <H2> <fps2> <kbps2>
//
// stdout 协议（服务端 screen-server.mjs 解析）：
//   单路：首行 init JSON，之后 [ts u32BE][key u8][len u32BE][data]
//   两路：首行 init JSON（带 "dual":true 与 streams[]），之后 [stream u8][ts u32BE][key u8][len u32BE][data]
//
// stdin 控制（换档不重启）：
//   {"kbps":N,"fps":M}             → 流 1
//   {"kbps":N,"fps":M,"s2":true}   → 流 2
//   {"key":1}                      → 所有流立刻出 IDR   {"key":2} → 只流 2
//
// 2026-11-21【HDR 桌面（方案 A：正确色调映射成 SDR）】—— 为什么这么改 / 怎么回退
//   症状：Windows 开 HDR 后被控端桌面是 HDR10（实测输出 ColorSpace = RgbFullG2084NoneP2020、10bit、
//         峰值 1411 nits）。老的 IDXGIOutput1.DuplicateOutput 只能交付 **8bit BGRA8**：高光被裁成死白、
//         中间调被抬灰 —— 实测改前整屏 **70.5% 的像素三通道全 ≥250**（一张几乎全白的画面）。
//   做法：色彩空间是 HDR 时改用 Output5.DuplicateOutput1(请求 R16G16B16A16_FLOAT)。DXGI 交付的是
//         **scRGB 线性（BT.709 基色，1.0 = 80 nits）**，所以数学只有一步：线性 →(软肩压高光)→ sRGB 编码。
//         全屏三角（SV_VertexID，无顶点缓冲）+ ps_4_0 画到**常驻 BGRA8 纹理**，再进原有
//         VideoProcessor → NV12 → NVENC（这条链路一字未改，所以码率/帧率/延迟特性不变）。
//         shader 用 %SystemRoot%\System32\d3dcompiler_47.dll 的 D3DCompile **运行时编译**
//         （bin 里没有 SharpDX.D3DCompiler，也没有 fxc.exe；VideoProcessor 那条路实测 E_INVALIDARG 已否决）。
//   回退（三道）：
//         ① 非 HDR（ColorSpace = RgbFullG22NoneP709 等）**完全走老路**，一行行为都没变；
//         ② HDR 路径任何一步失败（DuplicateOutput1 / shader 编译 / 纹理 / 转换）→ 立刻回退老
//            DuplicateOutput，只打一行 [hdr] 日志；hdrBroken 置位后本进程不再尝试 → 主路绝不因 HDR 挂；
//         ③ 彻底关掉：环境变量 **PA_HDR_OFF=1**（回到改前的纯 8bit 行为）。
//   测试钩子：**PA_HDR_FORCE=1** → 即使桌面是 SDR 也走 FP16 路径（此时 DXGI 给的是线性化 scRGB，
//         经转换后应与原来 BGRA8 画面**几乎一致**；用来验证 shader 数学没把颜色搞偏，SDR 老机器也能自测）。
//   重读时机：每次（重）建 duplication 都重读色彩空间（HDR 可运行时开关）；主循环另外每 2 秒复查一次，
//         变了立刻重建 duplication —— DXGI 不保证 HDR 切换一定给我们 ACCESS_LOST。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

class NvEncSpike
{
    // ---------- 常量（来自 ffnvcodec/nvEncodeAPI.h，NVENCAPI 13.0） ----------
    const uint NVENCAPI_VERSION = 11;                       // 本机 nvEncodeAPI64.dll 是 API 11.0（文件描述里写着），不是头文件的 13
    static uint SV(uint ver) { return NVENCAPI_VERSION | (ver << 16) | (0x7u << 28); }

    const int NV_ENC_SUCCESS = 0;
    const int NV_ENC_ERR_NEED_MORE_INPUT = 8;

    const int NV_ENC_DEVICE_TYPE_DIRECTX = 0;
    const int NV_ENC_BUFFER_FORMAT_NV12 = 1;
    const int NV_ENC_PARAMS_RC_VBR = 1;
    const int NV_ENC_PARAMS_RC_CBR = 2;
    const int NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY = 3;
    const uint NV_ENC_PIC_FLAG_FORCEIDR = 0x2;
    const uint NV_ENC_PIC_FLAG_OUTPUT_SPSPPS = 0x10;

    // 2026-11-17（又顺又卡根因）：关键帧间隔原来取 fps/2（= 0.5 秒），实测 1920x1200 HEVC 的 IDR
    // 平均 **1011KB**（VBV 给了 2 秒，RC 敢一次吐 8Mbit），26 秒里 52 个关键帧吃掉 **54% 的全部字节**。
    // 后果：TCP 队头阻塞 → 每 0.5 秒画面"噎住" 100~200ms（用户说的"又顺又卡"），
    // 并且单帧超过服务端 1MB 发送阈值就整帧丢 → P 帧参考链断裂 → 花屏。
    // 2026-11-18（回归修复）：8 秒 → 回到 2 秒。
    // 8 秒是为了把关键帧开销从 12.4% 压到 2.95%，但代价是"参考链断了要等最多 8 秒"：
    //   · 最小化/全屏这种整屏大幅变化时没有 I 帧兜底 → P 帧巨大 → 撑爆队列 → 画面明显变慢（用户实测）；
    //   · 一次丢帧/整帧丢弃后，花屏要持续最多 8 秒（原来最多 2 秒）。
    // 2 秒是 2026-11-17 真机验证过的最佳点（IDR ~350KB、最小化不造成可测量恶化）。省 9% 带宽不值得这两个体验回归。
    const int GOP_SEC = 2;          // 周期关键帧间隔（秒）
    const int VBV_DIV = 4;          // VBV = kbps/4 位 = 250ms 的预算

    static Guid GUID_CODEC_HEVC = new Guid("790cdc88-4522-4d7b-9425-bda9975f7603");
    static Guid GUID_CODEC_H264 = new Guid("6bc82762-4e63-4ca4-aa85-1e50f321f6bf");
    static Guid GUID_PROFILE_HEVC_MAIN = new Guid("b514c39a-b55b-40fa-878f-f1253b4dfdec");
    // 2026-11-17（第二路 H.264）：H.264 High profile —— 手搓配置时 profileGUID 必须和 codec 匹配
    // 2026-11-19 修正：原来写的是 af62-5370fb13d831（拼错），头文件里是 af2a-d537c92be310。
    static Guid GUID_PROFILE_H264_HIGH = new Guid("e7cbc309-4f7a-4b89-af2a-d537c92be310");
    static Guid GUID_PRESET_P1 = new Guid("fc0a8d3e-45f8-4cf8-80c7-298871590ebf");

    // ---------- 版本号（结构体 version 字段） ----------
    static uint VER_OPEN_EX = SV(1);
    static uint VER_PRESET_CFG = SV(5) | (1u << 31);
    static uint VER_CONFIG = SV(9) | (1u << 31);
    static uint VER_RC = SV(1);
    static uint VER_INIT = SV(7) | (1u << 31);
    static uint VER_CREATE_BS = SV(1);
    static uint VER_LOCK_BS = SV(2) | (1u << 31);
    static uint VER_PIC = SV(7) | (1u << 31);

    // ---------- 结构体（只定义要用到的前缀；缓冲区一律多分配，避免越界写） ----------
    [StructLayout(LayoutKind.Sequential)]
    struct NV_ENC_QP { public uint qpInterP, qpInterB, qpIntra; }

    [StructLayout(LayoutKind.Sequential)]
    struct RcParamsHead
    {
        public uint version;
        public int rateControlMode;
        public NV_ENC_QP constQP;
        public uint averageBitRate, maxBitRate, vbvBufferSize, vbvInitialDelay;
        public uint bitFields;
        public NV_ENC_QP minQP, maxQP, initialRCQP;
        public uint temporallayerIdxMask;
        // 2026-11-17：按头文件补全尾部字段 —— 只为让 Marshal.SizeOf 算出真实大小（128），
        // 因为 NV_ENC_CONFIG::encodeCodecConfig(union) 的偏移 = rcParams 偏移 + sizeof(rcParams)。
        public byte tqp0, tqp1, tqp2, tqp3, tqp4, tqp5, tqp6, tqp7;
        public byte targetQuality, targetQualityLSB;
        public sbyte yDcQPIndexOffset, uDcQPIndexOffset, vDcQPIndexOffset;
        public int qpMapMode;
        public int multiPass;
        public uint alphaLayerBitrateRatio;
        public sbyte cbQPIndexOffset, crQPIndexOffset;
        public ushort reserved2;
        public int lookaheadLevel;
        public byte vbr0, vbr1, vbr2, vbr3, vbr4, vbr5, vbr6;
        public byte reserved3;
        public uint reserved1;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct ConfigHead
    {
        public uint version;
        public Guid profileGUID;
        public uint gopLength;
        public int frameIntervalP;
        public uint monoChromeEncoding;
        public int frameFieldMode;
        public int mvPrecision;
        public RcParamsHead rcParams;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct InitHead
    {
        public uint version;
        public Guid encodeGUID;
        public Guid presetGUID;
        public uint encodeWidth, encodeHeight, darWidth, darHeight, frameRateNum, frameRateDen;
        public uint enableEncodeAsync, enablePTD;
        public uint bitFields;
        public uint privDataSize, reserved;
        public IntPtr privData;
        public IntPtr encodeConfig;
        public uint maxEncodeWidth, maxEncodeHeight;
        public uint mh0, mh1, mh2, mh3;      // meHintCountsPerBlock[0]
        public uint mh4, mh5, mh6, mh7;      // meHintCountsPerBlock[1]
        public int tuningInfo;
        public int bufferFormat;
        public uint numStateBuffers;
        public int outputStatsLevel;
    }

    // ---------- P/Invoke ----------
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
    static extern IntPtr LoadLibrary(string name);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
    static extern IntPtr GetProcAddress(IntPtr h, string name);
    [DllImport("kernel32.dll")]
    static extern bool FreeLibrary(IntPtr h);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnOpenEx(IntPtr prm, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnInit(IntPtr session, IntPtr prm);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPresetEx(IntPtr session, ref Guid codec, ref Guid preset, int tuning, IntPtr presetCfg);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPreset(IntPtr session, ref Guid codec, ref Guid preset, IntPtr presetCfg);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPresetEx2(IntPtr session, long g1a, long g1b, long g2a, long g2b, int tuning, IntPtr presetCfg);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnCreateBs(IntPtr session, IntPtr prm);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnEncode(IntPtr session, IntPtr pic);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnLockBs(IntPtr session, IntPtr prm);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnUnlockBs(IntPtr session, IntPtr bs);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPresetCount(IntPtr session, ref Guid codec, out uint n);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPresetGuids(IntPtr session, ref Guid codec, byte[] guids, uint cap, out uint n);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnRegisterRes(IntPtr session, IntPtr prm);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnMapRes(IntPtr session, IntPtr prm);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnReconfig(IntPtr session, IntPtr prm);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnUnmapRes(IntPtr session, IntPtr res);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnDestroy(IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate IntPtr FnLastError(IntPtr session);

    static IntPtr hLib, listPtr;
    static FnOpenEx fOpenEx; static FnInit fInit; static FnPresetEx fPresetEx; static FnPreset fPreset; static FnPresetCount fPresetCount; static FnPresetGuids fPresetGuids;
    static FnRegisterRes fRegisterRes; static FnMapRes fMapRes; static FnUnmapRes fUnmapRes; static FnReconfig fReconfig;
    static FnCreateBs fCreateBs; static FnEncode fEncode; static FnLockBs fLockBs;
    static FnUnlockBs fUnlockBs; static FnDestroy fDestroy; static FnLastError fLastError;

    // ---------- DXGI + VideoProcessor（共享，一次采集） ----------
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)] static extern IntPtr CreateEvent(IntPtr sec, bool manual, bool init, string name);
    [DllImport("kernel32.dll")] static extern bool SetEvent(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool ResetEvent(IntPtr h);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    static readonly IntPtr DPI_PER_MONITOR_V2 = new IntPtr(-4);

    // ---------- 2026-11-29 媒体优先级（MMCSS + 关电源节流）----------
    // 为什么：编码器是"无窗口的后台进程"，Win11 会把这类进程丢进效率模式 + 普通优先级
    // （同一个坑 NexaDesk 在 0.1.47 用一整版修过）。表现是**画面一动才掉帧、打字发闷**，
    // 静止时完全看不出来 —— 所以 smoke 的"静止 CPU"抓不到它，别用那个数字判断。
    // 三条都失败即静默：拿不到就按原样跑，绝不许因为"提权失败"影响出帧。
    //   ① 进程提到 AboveNormal（不用 High：只跟普通进程抢，别抢前台交互）
    //   ② 明确关掉 EcoQoS/电源节流（EXECUTION_SPEED 不受限）
    //   ③ 当前线程登记 MMCSS "Games"（短周期、按时唤醒；编码循环就在主线程上）
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetPriorityClass(IntPtr h, uint cls);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessInformation(IntPtr h, int cls, ref PowerThrottlingState st, int size);
    [DllImport("avrt.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern IntPtr AvSetMmThreadCharacteristicsW(string task, ref uint index);

    [StructLayout(LayoutKind.Sequential)]
    struct PowerThrottlingState { public uint Version; public uint ControlMask; public uint StateMask; }

    const uint ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000;
    const int ProcessPowerThrottlingInfo = 4;
    const uint POWER_THROTTLING_VERSION = 1;
    const uint POWER_THROTTLING_EXECUTION_SPEED = 0x1;

    static string MediaBoost()
    {
        string prio = "unchanged";
        try { if (SetPriorityClass(GetCurrentProcess(), ABOVE_NORMAL_PRIORITY_CLASS)) prio = "AboveNormal"; } catch { }
        bool throttleOff = false;
        try
        {
            var st = new PowerThrottlingState();
            st.Version = POWER_THROTTLING_VERSION;
            st.ControlMask = POWER_THROTTLING_EXECUTION_SPEED;
            st.StateMask = 0;   // 0 = 不要"执行速度受限"
            throttleOff = SetProcessInformation(GetCurrentProcess(), ProcessPowerThrottlingInfo, ref st, Marshal.SizeOf(typeof(PowerThrottlingState)));
        }
        catch { }
        bool mmcss = false;
        try { uint idx = 0; mmcss = AvSetMmThreadCharacteristicsW("Games", ref idx) != IntPtr.Zero; } catch { }
        return prio + " / power-throttle=" + (throttleOff ? "off" : "unknown") + " / mmcss=" + (mmcss ? "Games" : "off");
    }

    static SharpDX.Direct3D11.Device dev;
    static SharpDX.DXGI.OutputDuplication dup;
    // ---------- 2026-11-21 HDR（方案 A）----------
    // srcHdr = 当前这个 duplication 交付的是 FP16 scRGB（HDR 桌面）→ 每帧先过 TonemapToSdr 再进 VideoProcessor。
    static bool srcHdr;
    static readonly bool hdrOff = Environment.GetEnvironmentVariable("PA_HDR_OFF") == "1";     // 彻底关（回退开关）
    static readonly bool hdrForce = Environment.GetEnvironmentVariable("PA_HDR_FORCE") == "1"; // SDR 桌面也走 FP16（自测钩子）
    static bool hdrBroken;                    // 管线/复制建不起来 → 本进程永久回退老 8bit 路
    static bool dupRebuildPending;            // 转换失败 → 下一圈开头重建 duplication（退 SDR）
    static bool csLogged;                     // 色彩空间只在"第一次/变化时"打一行，避免 2 秒一次刷屏
    static SharpDX.DXGI.ColorSpaceType curCs = SharpDX.DXGI.ColorSpaceType.RgbFullG22NoneP709;
    static int csCheckAt;                     // 上次复查色彩空间的 TickCount
    static SharpDX.Direct3D11.Texture2D tmTex;      // 常驻 BGRA8 目标（尺寸跟抓帧走，变了就重建）
    static SharpDX.Direct3D11.RenderTargetView tmRtv;
    static SharpDX.Direct3D11.ClassLinkage tmLink;
    static SharpDX.Direct3D11.VertexShader tmVS;
    static SharpDX.Direct3D11.PixelShader tmPS;
    static SharpDX.Direct3D11.SamplerState tmSamp;
    static SharpDX.Direct3D11.RasterizerState tmRast;
    static SharpDX.Direct3D11.Buffer tmCB;
    static int tmW, tmH;                      // tmTex 的尺寸
    static int tmFrames, tmFails;             // 转换计数（日志/排障用）
    // 2026-11-26【高光 A/B 开关】：软肩起点改成可配置，**默认仍是 0.75（行为不变）**。
    // 写 %LOCALAPPDATA%\PhoneAccess\hdr-knee.txt（内容如 0.9 / 0.995）→ 下一次起流生效，不用改代码、不用重编。
    //   0.75 = 现行（高光有层次，SDR 白约 244）；
    //   0.90 = 白字更白（约 251）、高光层次少一半；
    //   0.995 ≈ SDR 内容 1:1（白≈255），真 HDR 高光直接裁切。
    // 上限夹 0.995：shader 里有 /(1.0-Knee)，等于 1.0 会除零 → NaN → 整屏花。
    static float TM_KNEE = TmKneeRead();            // 软肩起点（**归一化后**的线性，1.0 = SDR 白点）；> knee 压进 (knee,1)
    static float TmKneeRead()
    {
        try
        {
            string p = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "PhoneAccess", "hdr-knee.txt");
            if (File.Exists(p))
            {
                string s = File.ReadAllText(p).Trim();
                float v;
                if (float.TryParse(s, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out v))
                {
                    if (v < 0.50f) v = 0.50f;
                    if (v > 0.995f) v = 0.995f;
                    Console.Error.WriteLine("[hdr] 软肩 knee=" + v.ToString("F2") + "（hdr-knee.txt 覆盖；默认 0.75）");
                    return v;
                }
            }
        }
        catch { }
        return 0.75f;
    }
    // 2026-11-21【关键·真机踩出来的】scRGB 里 1.0 = 80 nits，但 Windows 把 SDR 内容按「SDR 白点」放大后再合成：
    // 本机 HDR 开时 SDR 白点 = 240 nits ⇒ SDR 白在缓冲区里是 **3.0** 而不是 1.0。
    // 不先除以这个倍数，SDR 内容会被整体提亮 3 倍 → 整屏发灰发白（真机实测：不归一化时仍是 70% 死白、
    // 文字发灰；归一化后与关 HDR 的 SDR 画面几乎一致）。取值见 ReadSdrWhiteScale()。
    static float tmScale = 1.0f;              // = SDR 白点 / 80nits（HDR 关时是 1.0）
    static SharpDX.Direct3D11.VideoDevice vdev;
    static SharpDX.Direct3D11.VideoContext vctx;
    static int srcW, srcH;

    // 2026-11-19（用户要求：服务端按客户端屏幕比例出流，做到"无黑边且不变形"）：
    // 做法 = **在 DXVA 视频处理器里对源画面做保比例居中裁剪**，再把裁剪结果缩放到 outW×outH。
    // 这样：①客户端拿到的是"屏幕比例"的流，contain 就正好满屏 → 没有黑边；
    //      ②画面只是被裁掉多余的边，**不是拉伸** → 不变形；
    //      ③完全不碰手搓的 NV_ENC_CONFIG（历史上改那里出过 rc=8 / 花屏），风险最低。
    // 由服务端计算并传入（第 16 个参数）：crop = "L,T,W,H"，0/缺省 = 不裁（保持旧行为）。
    static int cropX = 0, cropY = 0, cropW = 0, cropH = 0;

    static string[] s_args;
    static string codecName = "hevc";
    static bool wsMode = false;
    static bool dualMode = false;
    // 2026-11-24：单帧上限（bit）。0 = 不限制（沿用 kbps/4 的 250ms 预算）。
    static int vbvOverrideBits = 0;
    // 2026-11-29【滚动刷新】：>0 = 启用 intra-refresh，单位**毫秒**（= 刷新完一整帧所需的时长，
    // 也就是"丢包/新观众要等多久才能恢复"）。0 = 老行为（每 GOP_SEC 插一个真 IDR）。
    // 为什么：真机录屏实测每 2 秒一次的 IDR 会让手机"整块画面重影/半帧"一下（锐度峰-峰 9~56%，
    // 而 UU 是 0.3%）——周期性全帧内解码对这台设备太重。滚动刷新把"一次全帧内"摊成"每帧一小条"，
    // 峰值消失，恢复时间还从 2 秒缩到 intraRefreshMs。
    static int intraRefreshMs = 0;
    static IntPtr picBufShared = IntPtr.Zero, lockBufShared = IntPtr.Zero;

    // =====================================================================
    //  单条流（一个 VideoProcessor + 一个 NVENC 会话）
    // =====================================================================
    class Enc
    {
        public int idx;                 // 1 或 2
        // 2026-11-17（第二路改 H.264）：**每路自己的编码**。以前是全局一个 codecName，
        // 两路只能同编码；而 H.264 是所有设备都能解的，让第二路固定 H.264 后，
        // 吃不动 HEVC 的设备也能走第二路拿到高清（不用再掉 5fps 兜底）。
        public string codec = "hevc";
        public int outW, outH, fps, kbps;
        // 2026-11-19：本路初始化时**真正申请的** max 尺寸。热改（Reconfigure）必须原样带回去 ——
        // 第二路当初只申请了 outW×outH，热改却传 Math.Max(outW,2560) 会被驱动拒（rc=8 MaxWidth 超限），
        // 表现是"日志说热改成功、实际帧率没变"。
        public uint maxW, maxH;
        public bool cbr;
        public SharpDX.Direct3D11.VideoProcessor vproc;
        public SharpDX.Direct3D11.VideoProcessorEnumerator venum;
        public SharpDX.Direct3D11.Texture2D nv12Tex;
        public IntPtr session = IntPtr.Zero, bsBuf = IntPtr.Zero;
        public IntPtr configBufKeep = IntPtr.Zero, hEncEvent = IntPtr.Zero;
        public IntPtr mappedResource = IntPtr.Zero;
        public int mappedFmt = NV_ENC_BUFFER_FORMAT_NV12;
        public byte[] vps, sps, pps;
        public bool initSent;
        public long frames, bytes, keys;
        public volatile bool forceKeyNext;
        public int curFps, curKbps;
        public long lastEncodeAt = 0;
        // 2026-11-19：每条流自己的**累计节拍**。原来用 lastEncodeAt=now 判断，
        // 主路 90fps 时循环 11ms 一圈、第二路 60fps 要 16ms → 只能每 2 圈出一次 = 实测 43.6fps。
        // 改成 nextDueAt 累加，快慢圈自动补回来，平均帧率才等于设定值。
        public long nextDueAt = 0;
        public bool paused = false;   // 没人看这一路时暂停编码（会话保留，恢复即用）
        public bool logVerbose;
        // 2026-11-26【运动探针】：每 15 帧把当前帧缩到 96×58 读回一次（≈22KB），
        // 算"与上一帧的平均差"报给服务端；自动档据此在静止时降帧、动起来升帧。
        // 为什么不用"每帧字节数"当信号：实测静态壁纸 133KB/帧、动态场景 111KB/帧（CQ 的 VBR 为了保质量，
        // 静态也会把码率用满），帧大小根本区分不出动没动。
        public SharpDX.Direct3D11.VideoProcessor mVp;
        public SharpDX.Direct3D11.VideoProcessorEnumerator mVenum;
        public SharpDX.Direct3D11.VideoProcessorOutputView mOv;
        public SharpDX.Direct3D11.Texture2D mTex, mStage;
        public byte[] mPrev, mCur;
        public int mTick;
        public long mLastPrintAt;
        public bool mOff;

        public bool Scale(SharpDX.Direct3D11.Texture2D tex)
        {
            var inDesc = new SharpDX.Direct3D11.VideoProcessorInputViewDescription
            {
                FourCC = 0,
                Dimension = SharpDX.Direct3D11.VpivDimension.Texture2D,
                Texture2D = new SharpDX.Direct3D11.Texture2DVpiv { MipSlice = 0, ArraySlice = 0 }
            };
            SharpDX.Direct3D11.VideoProcessorInputView inView;
            vdev.CreateVideoProcessorInputView(tex, venum, inDesc, out inView);
            try
            {
                var outDesc = new SharpDX.Direct3D11.VideoProcessorOutputViewDescription
                {
                    Dimension = SharpDX.Direct3D11.VpovDimension.Texture2D,
                    Texture2D = new SharpDX.Direct3D11.Texture2DVpov { MipSlice = 0 }
                };
                SharpDX.Direct3D11.VideoProcessorOutputView outView;
                vdev.CreateVideoProcessorOutputView(nv12Tex, venum, outDesc, out outView);
                try
                {
                    var stream = new SharpDX.Direct3D11.VideoProcessorStream
                    {
                        Enable = true, OutputIndex = 0, InputFrameOrField = 0,
                        PastFrames = 0, FutureFrames = 0, PInputSurface = inView
                    };
                    vctx.VideoProcessorBlt(vproc, outView, 0, 1, new[] { stream });
                    // 2026-11-26：运动探针（每 15 帧一次；读回 96×58，CPU 可忽略；失败自动停用，不影响编码）
                    try { if (!mOff && (++mTick % 15) == 0) MotionTick(inView); } catch { mOff = true; Console.Error.WriteLine("[motion] 探针异常，已停用（不影响编码）"); }
                    return true;
                }
                finally { outView.Dispose(); }
            }
            finally { inView.Dispose(); }
        }

        public bool Init()
        {
            if (!CreateVp()) return false;
            if (idx == 1) CreateMotionProbe();     // 2026-11-26：运动探针只建在主路（第二路不用）
            if (!OpenSession()) return false;
            if (!InitEncoder()) return false;
            hEncEvent = CreateEvent(IntPtr.Zero, false, false, null);
            if (hEncEvent == IntPtr.Zero) { Console.WriteLine("FAIL: CreateEvent"); return false; }
            return true;
        }

        bool CreateVp()
        {
            try
            {
                var cd = new SharpDX.Direct3D11.VideoProcessorContentDescription
                {
                    InputFrameFormat = SharpDX.Direct3D11.VideoFrameFormat.Progressive,
                    InputWidth = srcW,
                    InputHeight = srcH,
                    OutputWidth = outW,
                    OutputHeight = outH,
                    Usage = SharpDX.Direct3D11.VideoUsage.PlaybackNormal
                };
                vdev.CreateVideoProcessorEnumerator(ref cd, out venum);   // 每流一个（输出尺寸不同）
                vdev.CreateVideoProcessor(venum, 0, out vproc);
                // 2026-11-26【色彩范围修复 · 实测】：
                // 不显式设置时，D3D11 VideoProcessor 把 RGB 转成 **full-range** YUV（Y=原值），
                // 而 H.264/HEVC 解码端默认按 **limited（16~235）** 解释 → 双向对不上：
                //   实测灰阶（手机截屏量我们的流）：64→56、128→130、192→205、224→242、240→255(裁白)。
                //   正好等于 (Y-16)*255/219 —— 即"被当成 limited 又扩成 full"。
                // 后果：白字/高光 ≥235 全部裁白（太阳盘过曝 4.4% vs Windows 截图 2.2%）、
                //       中间调整体提亮 ~8%、暗部被压（64→56）——这才是"白字发黄/发糊"的根。
                // 正解：显式声明 输入=RGB full sRGB(709)、输出=YUV Studio(limited) 709，
                //       与流里没有 VUI 时的默认解释对齐（也无需手搓 NVENC VUI 偏移）。
                try
                {
                    SharpDX.Direct3D11.VideoContext1 vc1 = null;
                    try { vc1 = dev.ImmediateContext.QueryInterface<SharpDX.Direct3D11.VideoContext1>(); } catch { vc1 = null; }
                    if (vc1 == null) Console.WriteLine("[s" + idx + "] 没有 VideoContext1（需 Win10+）→ VP 色彩范围保持默认");
                    else
                    {
                        try
                        {
                            vc1.VideoProcessorSetStreamColorSpace1(vproc, 0, SharpDX.DXGI.ColorSpaceType.RgbFullG22NoneP709);
                            vc1.VideoProcessorSetOutputColorSpace1(vproc, SharpDX.DXGI.ColorSpaceType.YcbcrStudioG22LeftP709);
                            Console.WriteLine("[s" + idx + "] VP 色彩范围 = limited（YUV Studio 709）· 输入 RGB full sRGB");
                        }
                        finally { vc1.Dispose(); }
                    }
                }
                catch (Exception exCs) { Console.WriteLine("[s" + idx + "] VP 色彩范围设置失败（继续默认）: " + exCs.Message); }
                // 2026-11-19：保比例居中裁剪（源矩形），由服务端按客户端屏幕比例算好传进来。
                // 注意：**必须在 VideoProcessorBlt 之前**设置；SetStreamSourceRect 的 rect 是"右下开区间"。
                if (cropW > 0 && cropH > 0)
                {
                    try
                    {
                        if (vctx == null) Console.WriteLine("[s" + idx + "] crop 跳过：vctx 还没就绪");
                        else
                        {
                            int x = Math.Max(0, Math.Min(srcW - cropW, cropX));
                            int y = Math.Max(0, Math.Min(srcH - cropH, cropY));
                            vctx.VideoProcessorSetStreamSourceRect(vproc, 0, true,
                                new SharpDX.Mathematics.Interop.RawRectangle(x, y, x + cropW, y + cropH));
                            Console.WriteLine("[s" + idx + "] crop " + x + "," + y + " " + cropW + "x" + cropH
                                + " -> " + outW + "x" + outH + "（保比例，无拉伸）");
                        }
                    }
                    catch (Exception ex) { Console.WriteLine("[s" + idx + "] crop 设置失败（继续不裁）: " + ex.Message); }
                }
                nv12Tex = new SharpDX.Direct3D11.Texture2D(dev, new SharpDX.Direct3D11.Texture2DDescription
                {
                    Width = outW, Height = outH, MipLevels = 1, ArraySize = 1,
                    Format = SharpDX.DXGI.Format.NV12,
                    SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                    Usage = SharpDX.Direct3D11.ResourceUsage.Default,
                    BindFlags = SharpDX.Direct3D11.BindFlags.RenderTarget,
                    CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.None,
                    OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
                });
                Console.WriteLine("[s" + idx + "] videoproc ok " + srcW + "x" + srcH + " -> " + outW + "x" + outH + " NV12");
                return true;
            }
            catch (Exception ex) { Console.WriteLine("[s" + idx + "] videoproc init failed: " + ex.Message); return false; }
        }

        // 2026-11-26【运动探针】建一个小 VP（96×58 BGRA8 渲染目标 + staging），每 15 帧读回一次算帧差。
        // 全程 try/catch：建不起来就置 mOff，**绝不影响编码主链路**。
        bool CreateMotionProbe()
        {
            try
            {
                var cd = new SharpDX.Direct3D11.VideoProcessorContentDescription
                {
                    InputFrameFormat = SharpDX.Direct3D11.VideoFrameFormat.Progressive,
                    InputWidth = srcW,
                    InputHeight = srcH,
                    OutputWidth = 96,
                    OutputHeight = 58,
                    Usage = SharpDX.Direct3D11.VideoUsage.PlaybackNormal
                };
                vdev.CreateVideoProcessorEnumerator(ref cd, out mVenum);
                vdev.CreateVideoProcessor(mVenum, 0, out mVp);
                mTex = MakeProbeTex(SharpDX.Direct3D11.ResourceUsage.Default, SharpDX.Direct3D11.BindFlags.RenderTarget, SharpDX.Direct3D11.CpuAccessFlags.None);
                mStage = MakeProbeTex(SharpDX.Direct3D11.ResourceUsage.Staging, SharpDX.Direct3D11.BindFlags.None, SharpDX.Direct3D11.CpuAccessFlags.Read);
                var od = new SharpDX.Direct3D11.VideoProcessorOutputViewDescription
                {
                    Dimension = SharpDX.Direct3D11.VpovDimension.Texture2D,
                    Texture2D = new SharpDX.Direct3D11.Texture2DVpov { MipSlice = 0 }
                };
                vdev.CreateVideoProcessorOutputView(mTex, mVenum, od, out mOv);
                mPrev = new byte[96 * 58 * 4];
                mCur = new byte[96 * 58 * 4];
                Console.Error.WriteLine("[motion] 探针就绪（96×58，每 15 帧一次）");
                return true;
            }
            catch (Exception ex)
            {
                mOff = true;
                Console.Error.WriteLine("[motion] 探针建不起来（不影响编码）: " + ex.Message);
                return false;
            }
        }

        SharpDX.Direct3D11.Texture2D MakeProbeTex(SharpDX.Direct3D11.ResourceUsage usage, SharpDX.Direct3D11.BindFlags bind, SharpDX.Direct3D11.CpuAccessFlags cpu)
        {
            return new SharpDX.Direct3D11.Texture2D(dev, new SharpDX.Direct3D11.Texture2DDescription
            {
                Width = 96,
                Height = 58,
                MipLevels = 1,
                ArraySize = 1,
                Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm,
                SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                Usage = usage,
                BindFlags = bind,
                CpuAccessFlags = cpu,
                OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
            });
        }

        void MotionTick(SharpDX.Direct3D11.VideoProcessorInputView inView)
        {
            var sm = new SharpDX.Direct3D11.VideoProcessorStream
            {
                Enable = true, OutputIndex = 0, InputFrameOrField = 0,
                PastFrames = 0, FutureFrames = 0, PInputSurface = inView
            };
            vctx.VideoProcessorBlt(mVp, mOv, 0, 1, new[] { sm });
            var c = dev.ImmediateContext;
            c.CopyResource(mTex, mStage);
            var box = c.MapSubresource(mStage, 0, SharpDX.Direct3D11.MapMode.Read, SharpDX.Direct3D11.MapFlags.None);
            try
            {
                int w4 = 96 * 4;
                int pitch = box.RowPitch;      // ⚠ staging 行距可能被补齐，必须按行拷
                for (int y = 0; y < 58; y++)
                    System.Runtime.InteropServices.Marshal.Copy(IntPtr.Add(box.DataPointer, y * pitch), mCur, y * w4, w4);
            }
            finally { c.UnmapSubresource(mStage, 0); }
            double sum = 0; long cnt = 0;
            for (int i = 0; i < mCur.Length; i += 4)
            {
                sum += Math.Abs(mCur[i] - mPrev[i]) + Math.Abs(mCur[i + 1] - mPrev[i + 1]) + Math.Abs(mCur[i + 2] - mPrev[i + 2]);
                cnt += 3;
            }
            Array.Copy(mCur, mPrev, mCur.Length);
            double score = cnt > 0 ? (sum / cnt) / 255.0 : 0;
            long nowMs = Environment.TickCount;
            if (nowMs - mLastPrintAt >= 500)
            {
                mLastPrintAt = nowMs;
                Console.Error.WriteLine("[motion] " + score.ToString("F4"));
            }
        }

        bool OpenSession()
        {
            // 2026-11-17：版本组合要探（struct version 与 apiVersion 不一定是宏算出来的值）。
            // 布局：version@0、deviceType@4、device@8、apiVersion@24。
            var p = Marshal.AllocHGlobal(2048);
            try
            {
                int[] apiVers = { 13, 12, 11, 10, 9 };
                foreach (int av in apiVers)
                {
                    foreach (bool hi in new[] { false, true })
                    {
                        Zero(p, 2048);
                        uint sv = (uint)av | (1u << 16) | (0x7u << 28);
                        if (hi) sv |= (1u << 31);
                        Marshal.WriteInt32(p, 0, unchecked((int)sv));
                        Marshal.WriteInt32(p, 4, NV_ENC_DEVICE_TYPE_DIRECTX);
                        Marshal.WriteIntPtr(p, 8, dev.NativePointer);
                        Marshal.WriteInt32(p, 24, av);
                        IntPtr s;
                        int rc = fOpenEx(p, out s);
                        if (rc == NV_ENC_SUCCESS)
                        {
                            session = s;
                            Console.WriteLine("[s" + idx + "] nvenc session ok (sv=0x" + sv.ToString("X8") + " api=" + av + ")");
                            return true;
                        }
                        if (logVerbose) Console.WriteLine("  [s" + idx + "] try sv=0x" + sv.ToString("X8") + " api=" + av + " -> rc=" + rc);
                    }
                }
                Console.WriteLine("[s" + idx + "] FAIL: OpenEncodeSessionEx 所有版本组合都失败");
                return false;
            }
            finally { Marshal.FreeHGlobal(p); }
        }

        bool InitEncoder()
        {
            IntPtr presetBuf = Marshal.AllocHGlobal(8192);
            IntPtr configBuf = Marshal.AllocHGlobal(8192);
            try
            {
                Zero(presetBuf, 8192);
                Marshal.WriteInt32(presetBuf, 0, unchecked((int)VER_PRESET_CFG));
                var codecGuid = codec == "h264" ? GUID_CODEC_H264 : GUID_CODEC_HEVC;

                // 取 preset 配置（失败就自建配置；日志只让流 1 打）
                int rc = -1;
                uint okVer = 0;
                var presetGuid = GUID_PRESET_P1;
                if (logVerbose)
                {
                    try
                    {
                        uint cnt = 0;
                        int crc = fPresetCount(session, ref codecGuid, out cnt);
                        Console.WriteLine("preset count rc=" + crc + " n=" + cnt);
                    }
                    catch { }
                }
                for (int ver = 5; ver >= 1 && rc != 0; ver--)
                {
                    foreach (bool hi in new[] { true, false })
                    {
                        Zero(presetBuf, 8192);
                        uint sv = NVENCAPI_VERSION | ((uint)ver << 16) | (0x7u << 28);
                        if (hi) sv |= (1u << 31);
                        Marshal.WriteInt32(presetBuf, 0, unchecked((int)sv));
                        rc = fPreset(session, ref codecGuid, ref presetGuid, presetBuf);
                        if (rc == NV_ENC_SUCCESS) { okVer = sv; break; }
                    }
                }

                // 2026-11-17（第二路改 H.264 踩到）：老的 nvEncGetEncodePresetConfig **不认 P1 preset**
                // （P1~P7 是新版 API 的 preset），所以一直走下面"自建最小配置"那条路。
                // 手搓的 NV_ENC_CONFIG 是按 HEVC 写的；H.264 的 codec 配置是另一个 union 布局，
                // 直接套会报 `rc=8 Unsupported color format`（实测第二路就死在这）。
                // 修法：H.264 这条流改用 **nvEncGetEncodePresetConfigEx**（支持 P1 + tuning）拿驱动真实配置，
                // HEVC 主路仍走原来的老路，一行不动 —— 把改动范围限制在第二路。
                if (rc != 0 && codec == "h264" && fPresetEx != null)
                {
                    int tuning = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY;
                    for (int ver = 5; ver >= 1 && rc != 0; ver--)
                    {
                        foreach (bool hi in new[] { true, false })
                        {
                            Zero(presetBuf, 8192);
                            uint sv = NVENCAPI_VERSION | ((uint)ver << 16) | (0x7u << 28);
                            if (hi) sv |= (1u << 31);
                            Marshal.WriteInt32(presetBuf, 0, unchecked((int)sv));
                            rc = fPresetEx(session, ref codecGuid, ref presetGuid, tuning, presetBuf);
                            if (rc == NV_ENC_SUCCESS)
                            {
                                okVer = sv;
                                if (logVerbose || idx == 2) Console.WriteLine("[s" + idx + "] preset(Ex) ok ver=0x" + sv.ToString("X8"));
                                break;
                            }
                        }
                    }
                }

                IntPtr srcCfg = IntPtr.Add(presetBuf, 8);
                if (rc == 0)
                {
                    Copy(srcCfg, configBuf, 4096);
                }
                else
                {
                    // 自建最小可用 NV_ENC_CONFIG。注意 **profileGUID 必须和 codec 匹配**：
                    // 以前这里写死 HEVC main，H.264 拿它去 InitializeEncoder 就会报
                    // rc8 Unsupported color format（实测第二路正是死在这）。
                    if (codec == "h264")
                    {
                        Console.WriteLine("[s" + idx + "] preset 不可用（rc=" + rc + "），改用手搓 H.264 配置（profile=HIGH）");
                    }
                    Zero(configBuf, 8192);
                    int _offRc0 = (int)Marshal.OffsetOf(typeof(ConfigHead), "rcParams");
                    int _offProf0 = (int)Marshal.OffsetOf(typeof(ConfigHead), "profileGUID");
                    int _offRcVer = (int)Marshal.OffsetOf(typeof(RcParamsHead), "version");
                    int _rcSize = Marshal.SizeOf(typeof(RcParamsHead));
                    int _offCodec = _offRc0 + _rcSize;
                    Marshal.WriteInt32(configBuf, 0, unchecked((int)(NVENCAPI_VERSION | (9u << 16) | (0x7u << 28) | (1u << 31))));
                    // 2026-11-19（第二路热改 rc=8 "Reconfiguration of frame field mode not supported"）：
                    // frameFieldMode 必须显式写 FRAME(1)。留 0 时初始化能过，但热改时驱动会严格比较并拒绝
                    // → 码率/帧率热更新整个失败（日志却已先打印"热改"）。
                    Marshal.WriteInt32(configBuf, (int)Marshal.OffsetOf(typeof(ConfigHead), "frameFieldMode"), 1);
                    // 2026-11-17：profileGUID 按本路 codec 选（H.264 用 HIGH，HEVC 用 MAIN）
                    Marshal.Copy((codec == "h264" ? GUID_PROFILE_H264_HIGH : GUID_PROFILE_HEVC_MAIN).ToByteArray(), 0, IntPtr.Add(configBuf, _offProf0), 16);
                    Marshal.WriteInt32(configBuf, _offRc0 + _offRcVer, unchecked((int)(NVENCAPI_VERSION | (1u << 16) | (0x7u << 28))));
                    int _hv = _offCodec;
                    // 2026-11-17（真机 bug：设 50Mbps 时原生编码器直接起不来）：
                    // 这里原来写死 153（HEVC L5.1），而 L5.1 的码率上限约 40Mbps —— 用户把码率设到 50M，
                    // NVENC 立刻报 `rc=8 Invalid Level`，连续 4 次失败后整条流掉到 ffmpeg（CPU 暴涨、码率也不对）。
                    // 改成 0 = NVENC **自动选 level**（按分辨率 × 帧率 × 码率算），这样调到 50M/100M 也不会顶死。
                    // 2026-11-19：**按 codec 分别写 codec 段**（两者 union 布局不同）。
                    // 之前两个 codec 都按 HEVC 布局写 → H.264 初始化报 rc=8 "Unsupported color format"，
                    // 一直被误判成"本机 API 11 编不了 H.264"。真因是 H.264 的 chromaFormatIDC 没写（必须 =1）。
                    if (codec == "h264")
                    {
                        // H.264：union 首字段是 32bit 位域（repeatSPSPPS=bit12），level@4、idrPeriod@8、
                        // entropyCodingMode@44（1=CABAC）、maxNumRefFrames@60、chromaFormatIDC@192（必须=1）。
                        // 偏移来自 nv-codec-headers API 11 头文件逐字段累加，已在独立探针里实测 init rc=0。
                        // 2026-11-29：intra-refresh 的位/偏移用**同一份头文件里被夹在两个已验证锚点之间**的字段：
                        //   位域 bit10 = enableIntraRefresh（锚点：repeatSPSPPS=bit12 已生效）；
                        //   intraRefreshPeriod@+52、intraRefreshCnt@+56（锚点：entropyCodingMode@+44、maxNumRefFrames@+60）。
                        int irPeriod = 0, irCnt = 0;
                        int bits0 = (1 << 12);
                        if (intraRefreshMs > 0)
                        {
                            bits0 |= (1 << 10);                                     // enableIntraRefresh
                            irPeriod = Math.Max(2, (int)Math.Round(fps * intraRefreshMs / 1000.0));
                            irCnt = Math.Max(1, irPeriod - 1);
                        }
                        Marshal.WriteInt32(configBuf, _hv + 0, bits0);               // repeatSPSPPS (+intraRefresh)
                        Marshal.WriteInt32(configBuf, _hv + 4, 0);                          // level = AUTOSELECT
                        Marshal.WriteInt32(configBuf, _hv + 8, Math.Max(1, fps * GOP_SEC)); // idrPeriod
                        Marshal.WriteInt32(configBuf, _hv + 44, 1);                         // entropy = CABAC
                        Marshal.WriteInt32(configBuf, _hv + 52, irPeriod);                  // intraRefreshPeriod
                        Marshal.WriteInt32(configBuf, _hv + 56, irCnt);                     // intraRefreshCnt
                        Marshal.WriteInt32(configBuf, _hv + 60, 1);                         // maxNumRefFrames
                        Marshal.WriteInt32(configBuf, _hv + 192, 1);                        // chromaFormatIDC = 4:2:0（缺了就是 rc=8）
                        if (intraRefreshMs > 0) Console.Error.WriteLine("[ir] H.264 滚动刷新 period=" + irPeriod + " cnt=" + irCnt + "（≈" + intraRefreshMs + "ms 刷完一轮）");
                    }
                    else
                    {
                        Marshal.WriteInt32(configBuf, _hv + 0, 0);     // level = AUTOSELECT（不再写死 5.1）
                        Marshal.WriteInt32(configBuf, _hv + 4, 0);     // tier main
                        Marshal.WriteInt32(configBuf, _hv + 8, 0);
                        Marshal.WriteInt32(configBuf, _hv + 12, 0);
                        int irPeriod2 = 0, irCnt2 = 0;
                        if (intraRefreshMs > 0)
                        {
                            irPeriod2 = Math.Max(2, (int)Math.Round(fps * intraRefreshMs / 1000.0));
                            irCnt2 = Math.Max(1, irPeriod2 - 1);
                        }
                        // 位域 bit8 = enableIntraRefresh（锚点：chromaFormatIDC=bit9、repeatSPSPPS=bit7 已生效）；
                        // intraRefreshPeriod@+24、intraRefreshCnt@+28（同位域字之后：level@0/tier@4/minCU@8/maxCU@12/位域@16/idrPeriod@20）。
                        Marshal.WriteInt32(configBuf, _hv + 16, (1 << 9) | (1 << 7) | (intraRefreshMs > 0 ? (1 << 8) : 0));
                        if (intraRefreshMs > 0)
                        {
                            Marshal.WriteInt32(configBuf, _hv + 24, irPeriod2);   // intraRefreshPeriod
                            Marshal.WriteInt32(configBuf, _hv + 28, irCnt2);      // intraRefreshCnt
                            Console.Error.WriteLine("[ir] HEVC 滚动刷新 period=" + irPeriod2 + " cnt=" + irCnt2 + "（≈" + intraRefreshMs + "ms 刷完一轮）");
                        }
                    }
                    if (logVerbose) Console.WriteLine("自建 NV_ENC_CONFIG：rcOffset=" + _offRc0 + " rcSize=" + _rcSize + " codecOffset=" + _offCodec);
                }

                int offRc = (int)Marshal.OffsetOf(typeof(ConfigHead), "rcParams");
                int offRcm = (int)Marshal.OffsetOf(typeof(RcParamsHead), "rateControlMode");
                int offAvg = (int)Marshal.OffsetOf(typeof(RcParamsHead), "averageBitRate");
                int offMax = (int)Marshal.OffsetOf(typeof(RcParamsHead), "maxBitRate");
                int offVbv = (int)Marshal.OffsetOf(typeof(RcParamsHead), "vbvBufferSize");
                int offGop = (int)Marshal.OffsetOf(typeof(ConfigHead), "gopLength");
                int offFip = (int)Marshal.OffsetOf(typeof(ConfigHead), "frameIntervalP");

                // 2026-11-17：GOP 从 fps/2（0.5s）改成 fps*GOP_SEC（2s）；VBV 从 2 秒收到 250ms。
                // 2026-11-29：开了滚动刷新就不能再周期性插真 IDR（头文件要求 gopLength=INFINITE），
                // 恢复由 intra-refresh 自己保证；新观众/丢包/最小化仍然靠主循环 forceIdr 按需强制 IDR。
                Marshal.WriteInt32(configBuf, offGop, intraRefreshMs > 0 ? unchecked((int)0xffffffff) : Math.Max(1, fps * GOP_SEC));
                Marshal.WriteInt32(configBuf, offFip, 1);
                Marshal.WriteInt32(configBuf, offRc + offRcm, cbr ? NV_ENC_PARAMS_RC_CBR : NV_ENC_PARAMS_RC_VBR);
                Marshal.WriteInt32(configBuf, offRc + offAvg, kbps * 1000);
                Marshal.WriteInt32(configBuf, offRc + offMax, (int)(kbps * 1000L * 13 / 10));
                Marshal.WriteInt32(configBuf, offRc + offVbv, VbvBits(kbps));

                IntPtr initBuf = Marshal.AllocHGlobal(4096);
                try
                {
                    Zero(initBuf, 4096);
                    var ih = new InitHead
                    {
                        version = VER_INIT,
                        encodeGUID = codecGuid,
                        presetGUID = presetGuid,
                        encodeWidth = (uint)outW,
                        encodeHeight = (uint)outH,
                        darWidth = (uint)srcW,
                        darHeight = (uint)srcH,
                        frameRateNum = (uint)fps,
                        frameRateDen = 1,
                        enableEncodeAsync = 1,
                        enablePTD = 1,
                        encodeConfig = configBuf,
                        // 2026-11-17：第二路不留 2560x1600 的余量 —— 实测主路 2560 时两路同时
                        // 预留大余量会导致第二路 MapInputResource rc=8（显存）。
                        // 2026-11-19：把这次真正申请的 max 记下来（maxW/maxH），热改要用同一组值。
                        maxEncodeWidth = (maxW = (uint)(idx == 2 ? outW : Math.Max(outW, 2560))),
                        maxEncodeHeight = (maxH = (uint)(idx == 2 ? outH : Math.Max(outH, 1600))),
                        tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                        bufferFormat = NV_ENC_BUFFER_FORMAT_NV12
                    };
                    Marshal.StructureToPtr(ih, initBuf, false);
                    int rc2 = fInit(session, initBuf);
                    if (rc2 != NV_ENC_SUCCESS) { Console.WriteLine("[s" + idx + "] FAIL: InitializeEncoder rc=" + rc2 + " " + LastErr()); return false; }
                    configBufKeep = configBuf;
                    curFps = fps; curKbps = kbps;
                    Console.WriteLine("[s" + idx + "] nvenc init ok " + outW + "x" + outH + "@" + fps + " " + kbps + "kbps " + codec + (cbr ? " cbr" : " vbr"));
                }
                finally { Marshal.FreeHGlobal(initBuf); }

                IntPtr cb = Marshal.AllocHGlobal(1024);
                try
                {
                    Zero(cb, 1024);
                    Marshal.WriteInt32(cb, 0, unchecked((int)VER_CREATE_BS));
                    Marshal.WriteInt32(cb, 4, Math.Max(2 * 1024 * 1024, outW * outH * 2));
                    int rc3 = fCreateBs(session, cb);
                    if (rc3 != NV_ENC_SUCCESS) { Console.WriteLine("[s" + idx + "] FAIL: CreateBitstreamBuffer rc=" + rc3 + " " + LastErr()); return false; }
                    bsBuf = Marshal.ReadIntPtr(cb, 16);
                }
                finally { Marshal.FreeHGlobal(cb); }

                if (!RegisterAndMapTexture()) return false;
                return true;
            }
            finally
            {
                Marshal.FreeHGlobal(presetBuf);
                if (configBufKeep == IntPtr.Zero) Marshal.FreeHGlobal(configBuf);
            }
        }

        bool RegisterAndMapTexture()
        {
            IntPtr reg = Marshal.AllocHGlobal(512);
            IntPtr map = Marshal.AllocHGlobal(512);
            try
            {
                Zero(reg, 512); Zero(map, 512);
                uint regVer = (uint)(NVENCAPI_VERSION | (1u << 16) | (0x7u << 28) | (1u << 31));
                Marshal.WriteInt32(reg, 0, unchecked((int)regVer));
                Marshal.WriteInt32(reg, 4, 0);
                Marshal.WriteInt32(reg, 8, outW);
                Marshal.WriteInt32(reg, 12, outH);
                Marshal.WriteInt32(reg, 16, 0);
                Marshal.WriteInt32(reg, 20, 0);
                Marshal.WriteIntPtr(reg, 24, nv12Tex.NativePointer);
                Marshal.WriteInt32(reg, 40, NV_ENC_BUFFER_FORMAT_NV12);
                Marshal.WriteInt32(reg, 44, 0);
                int rc = fRegisterRes(session, reg);
                for (int v = 1; v <= 3 && rc != NV_ENC_SUCCESS; v++)
                {
                    foreach (bool hi in new[] { true, false })
                    {
                        uint sv = (uint)(NVENCAPI_VERSION | ((uint)v << 16) | (0x7u << 28));
                        if (hi) sv |= (1u << 31);
                        Marshal.WriteInt32(reg, 0, unchecked((int)sv));
                        rc = fRegisterRes(session, reg);
                        if (rc == NV_ENC_SUCCESS) break;
                    }
                }
                if (rc != NV_ENC_SUCCESS) { Console.WriteLine("[s" + idx + "] FAIL: RegisterResource rc=" + rc + " " + LastErr()); return false; }
                IntPtr regPtr = Marshal.ReadIntPtr(reg, 32);

                Marshal.WriteInt32(map, 0, unchecked((int)(NVENCAPI_VERSION | (1u << 16) | (0x7u << 28))));
                Marshal.WriteInt32(map, 4, 0);
                Marshal.WriteIntPtr(map, 8, nv12Tex.NativePointer);
                Marshal.WriteIntPtr(map, 16, regPtr);
                int rc2 = fMapRes(session, map);
                // 2026-11-17：实测偶发 rc=8（OUT_OF_MEMORY）—— 上个编码器被杀后显存还没回收。
                // 2026-11-19：4×250ms 在"服务刚重启、两路同时起"时不够（实测第二路映射失败、
                // 按兜底退化成单路，直到下次重启才恢复）。放宽到 8×300ms（约 2.4 秒）。
                for (int attempt = 1; rc2 != NV_ENC_SUCCESS && attempt <= 8; attempt++)
                {
                    Console.WriteLine("[s" + idx + "] MapInputResource rc=" + rc2 + " → 第 " + attempt + " 次重试");
                    System.Threading.Thread.Sleep(300);
                    rc2 = fMapRes(session, map);
                }
                if (rc2 != NV_ENC_SUCCESS) { Console.WriteLine("[s" + idx + "] FAIL: MapInputResource rc=" + rc2 + " " + LastErr()); return false; }
                mappedResource = Marshal.ReadIntPtr(map, 24);
                mappedFmt = Marshal.ReadInt32(map, 32);
                Console.WriteLine("[s" + idx + "] resource mapped ok fmt=" + mappedFmt);
                return true;
            }
            finally { Marshal.FreeHGlobal(reg); Marshal.FreeHGlobal(map); }
        }

        public byte[] Encode(bool forceIdr, long ts)
        {
            if (picBufShared == IntPtr.Zero) { picBufShared = Marshal.AllocHGlobal(4096); Zero(picBufShared, 4096); }
            if (lockBufShared == IntPtr.Zero) { lockBufShared = Marshal.AllocHGlobal(1024); Zero(lockBufShared, 1024); }
            IntPtr picBuf = picBufShared, lockBuf = lockBufShared;

            Zero(picBuf, 256);
            Marshal.WriteInt32(picBuf, 0, unchecked((int)VER_PIC));
            Marshal.WriteInt32(picBuf, 4, outW);
            Marshal.WriteInt32(picBuf, 8, outH);
            Marshal.WriteInt32(picBuf, 12, 0);
            Marshal.WriteInt32(picBuf, 16, unchecked((int)(forceIdr ? NV_ENC_PIC_FLAG_FORCEIDR : 0)));
            Marshal.WriteInt32(picBuf, 20, unchecked((int)(frames & 0x7FFFFFFF)));
            Marshal.WriteInt64(picBuf, 24, ts);
            Marshal.WriteInt64(picBuf, 32, 0);
            Marshal.WriteIntPtr(picBuf, 40, mappedResource);
            Marshal.WriteIntPtr(picBuf, 48, bsBuf);
            Marshal.WriteIntPtr(picBuf, 56, hEncEvent);
            Marshal.WriteInt32(picBuf, 64, mappedFmt);
            Marshal.WriteInt32(picBuf, 68, 1);
            Marshal.WriteInt32(picBuf, 72, 0xFF);

            int rc = fEncode(session, picBuf);
            if (rc != NV_ENC_SUCCESS && rc != NV_ENC_ERR_NEED_MORE_INPUT)
            {
                string le = LastErr();
                Console.WriteLine("[s" + idx + "] EncodePicture rc=" + rc + (le == "" ? "" : (" err=" + le)));
                return null;
            }

            uint wr = WaitForSingleObject(hEncEvent, 2000);
            if (wr != 0 && wr != 0x80) Console.WriteLine("[s" + idx + "] 等事件超时 wr=" + wr);

            for (int guard = 0; guard < 8; guard++)
            {
                Zero(lockBuf, 256);
                Marshal.WriteInt32(lockBuf, 0, unchecked((int)VER_LOCK_BS));
                Marshal.WriteIntPtr(lockBuf, 8, bsBuf);
                int lrc = fLockBs(session, lockBuf);
                if (lrc == NV_ENC_ERR_NEED_MORE_INPUT) return null;
                if (lrc != NV_ENC_SUCCESS) { Console.WriteLine("[s" + idx + "] LockBitstream rc=" + lrc + " " + LastErr()); return null; }
                int size = Marshal.ReadInt32(lockBuf, 36);
                IntPtr data = Marshal.ReadIntPtr(lockBuf, 56);   // 关键偏移（40 是时间戳）
                byte[] buf = null;
                if (size > 0 && data != IntPtr.Zero)
                {
                    buf = new byte[size];
                    Marshal.Copy(data, buf, 0, size);
                }
                fUnlockBs(session, bsBuf);
                if (buf != null) return buf;
            }
            return null;
        }

        public void Reconfigure(int kbpsNew, int fpsNew)
        {
            if (configBufKeep == IntPtr.Zero || hEncEvent == IntPtr.Zero) { Console.Error.WriteLine("[s" + idx + "] reconfigure: 未初始化"); return; }
            try
            {
                int offRc = (int)Marshal.OffsetOf(typeof(ConfigHead), "rcParams");
                int offAvg = (int)Marshal.OffsetOf(typeof(RcParamsHead), "averageBitRate");
                int offMax = (int)Marshal.OffsetOf(typeof(RcParamsHead), "maxBitRate");
                int offVbv = (int)Marshal.OffsetOf(typeof(RcParamsHead), "vbvBufferSize");
                int offGop = (int)Marshal.OffsetOf(typeof(ConfigHead), "gopLength");
                Marshal.WriteInt32(configBufKeep, offRc + offAvg, kbpsNew * 1000);
                Marshal.WriteInt32(configBufKeep, offRc + offMax, (int)(kbpsNew * 1000L * 13 / 10));
                Marshal.WriteInt32(configBufKeep, offRc + offVbv, VbvBits(kbpsNew));
                // 2026-11-17（实测踩到）：**GOP 长度不能在热更新里改** —— NVENC 直接拒绝整个
                // reconfigure（rc=8 "Reconfiguration of GOP length / number of B-frames not supported"），
                // 于是连码率/帧率都一起不生效。GOP 保持初始化时的值（按初始 fps 算），
                // 周期关键帧由主循环按 forceIdr 自己控（那里会跟 fps 走）。
                // 2026-11-17（热更新 fps 之前只改了 curFps，出帧节奏用的还是构造时的 fps → 帧率根本
                // 没变，而 RC 被告知了新的 fps，于是被喂 4 倍帧率、码率失控到 3 倍）。现在两处一起改。

                IntPtr rc = Marshal.AllocHGlobal(2048);
                try
                {
                    Zero(rc, 2048);
                    uint ver = (uint)(NVENCAPI_VERSION | (2u << 16) | (0x7u << 28) | (1u << 31));
                    Marshal.WriteInt32(rc, 0, unchecked((int)ver));
                    var ih = new InitHead
                    {
                        version = VER_INIT,
                        encodeGUID = codec == "h264" ? GUID_CODEC_H264 : GUID_CODEC_HEVC,
                        presetGUID = GUID_PRESET_P1,
                        encodeWidth = (uint)outW,
                        encodeHeight = (uint)outH,
                        darWidth = (uint)srcW,
                        darHeight = (uint)srcH,
                        frameRateNum = (uint)fpsNew,
                        frameRateDen = 1,
                        enableEncodeAsync = 1,
                        enablePTD = 1,
                        encodeConfig = configBufKeep,
                        // 2026-11-19：必须用**本路初始化时申请的** max 尺寸；以前对第二路也传
                        // Math.Max(outW,2560) → 超过它当初申请的 1280×800 → 驱动 rc=8，
                        // 整个 reconfigure 失败（码率/帧率一起不生效）。
                        maxEncodeWidth = (maxW != 0 ? maxW : (uint)Math.Max(outW, 2560)),
                        maxEncodeHeight = (maxH != 0 ? maxH : (uint)Math.Max(outH, 1600)),
                        tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                        bufferFormat = NV_ENC_BUFFER_FORMAT_NV12
                    };
                    Marshal.StructureToPtr(ih, IntPtr.Add(rc, 8), false);
                    Marshal.WriteInt32(rc, 8 + 1800, 0x3);      // resetEncoder | forceIDR
                    int ret = fReconfig(session, rc);
                    if (ret == NV_ENC_SUCCESS)
                    {
                        curFps = fpsNew; curKbps = kbpsNew;
                        // 2026-11-17：**出帧节奏才是 fps 的唯一真相**。主循环读的是 fps，
                        // 以前这里只写 curFps → 服务端"热更新到 30fps"对实际出帧毫无影响（实测仍 118.7fps）。
                        fps = fpsNew;
                        Console.Error.WriteLine("[s" + idx + "] reconfigure ok kbps=" + kbpsNew + " fps=" + fpsNew + "（未重启）");
                    }
                    else Console.Error.WriteLine("[s" + idx + "] reconfigure rc=" + ret + " " + LastErr());
                }
                finally { Marshal.FreeHGlobal(rc); }
            }
            catch (Exception e) { Console.Error.WriteLine("[s" + idx + "] reconfigure 异常: " + e.Message); }
        }

        string LastErr()
        {
            try
            {
                if (fLastError == null || session == IntPtr.Zero) return "";
                IntPtr p = fLastError(session);
                return p == IntPtr.Zero ? "" : Marshal.PtrToStringAnsi(p);
            }
            catch { return ""; }
        }
    }

    // =====================================================================
    //  Annex-B → AVCC
    // =====================================================================
    static void WriteArray(MemoryStream ms, int nalType, byte[] nal)
    {
        ms.WriteByte((byte)(0x80 | nalType));
        ms.WriteByte(0x00); ms.WriteByte(0x01);
        ms.WriteByte((byte)(nal.Length >> 8)); ms.WriteByte((byte)(nal.Length & 0xFF));
        ms.Write(nal, 0, nal.Length);
    }

    static byte[] AnnexBToAvcc(byte[] data, Enc e, out bool isKey)
    {
        isKey = false;
        // 2026-11-17（第二路改 H.264）：NAL 头解析按本路编码走 —— HEVC 的类型在 (b>>1)&0x3F，
        // H.264 在 b&0x1F；参数集编号也不同（HEVC 32/33/34=VPS/SPS/PPS，H.264 7/8=SPS/PPS），
        // 关键帧 HEVC 19/20、H.264 是 5(IDR)。
        bool h264 = (e.codec == "h264");
        var list = new List<byte[]>();
        int i = 0;
        while (i < data.Length - 3)
        {
            int start = -1, hdr = 0;
            if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) { start = i; hdr = 3; }
            else if (i + 3 < data.Length && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) { start = i; hdr = 4; }
            if (start < 0) { i++; continue; }
            int nalStart = start + hdr;
            if (nalStart >= data.Length) break;
            int type = h264 ? (data[nalStart] & 0x1F) : ((data[nalStart] >> 1) & 0x3F);
            int next = data.Length;
            for (int j = nalStart + 1; j < data.Length - 2; j++)
            {
                if (data[j] == 0 && data[j + 1] == 0 && (data[j + 2] == 1 || (data[j + 2] == 0 && j + 3 < data.Length && data[j + 3] == 1))) { next = j; break; }
            }
            int len = next - nalStart;
            if (len > 0)
            {
                byte[] nal = new byte[len];
                Array.Copy(data, nalStart, nal, 0, len);
                if (h264)
                {
                    if (type == 7) e.sps = nal;             // H.264 SPS
                    else if (type == 8) e.pps = nal;        // H.264 PPS
                    else
                    {
                        if (type == 5) isKey = true;        // IDR
                        list.Add(nal);
                    }
                }
                else if (type == 32) e.vps = nal;
                else if (type == 33) e.sps = nal;
                else if (type == 34) e.pps = nal;
                else
                {
                    if (type == 19 || type == 20) isKey = true;
                    list.Add(nal);
                }
            }
            i = next;
        }
        int total = 0;
        foreach (var n in list) total += 4 + n.Length;
        byte[] avcc = new byte[total];
        int o = 0;
        foreach (var n in list)
        {
            avcc[o] = (byte)(n.Length >> 24); avcc[o + 1] = (byte)(n.Length >> 16);
            avcc[o + 2] = (byte)(n.Length >> 8); avcc[o + 3] = (byte)n.Length;
            o += 4;
            Array.Copy(n, 0, avcc, o, n.Length);
            o += n.Length;
        }
        return avcc;
    }

    static byte[] BuildHvcC(Enc e)
    {
        // HEVCDecoderConfigurationRecord：从 SPS 里取 profile/tier/level，再附 VPS/SPS/PPS 三个数组
        byte[] s = e.sps;   // 含 2 字节 NAL 头
        int p = 2;
        byte profByte = s[p + 1];
        int profileSpace = (profByte >> 6) & 3;
        int tierFlag = (profByte >> 5) & 1;
        int profileIdc = profByte & 0x1F;
        byte[] compat = new byte[4]; Array.Copy(s, p + 2, compat, 0, 4);
        byte[] constraint = new byte[6]; Array.Copy(s, p + 6, constraint, 0, 6);
        byte levelIdc = s[p + 12];

        var ms = new MemoryStream();
        ms.WriteByte(1);
        ms.WriteByte((byte)((profileSpace << 6) | (tierFlag << 5) | profileIdc));
        ms.Write(compat, 0, 4);
        ms.Write(constraint, 0, 6);
        ms.WriteByte(levelIdc);
        ms.WriteByte(0xF0); ms.WriteByte(0x00);        // min_spatial_segmentation_idc = 0
        ms.WriteByte(0xFC);                             // parallelismType = 0
        ms.WriteByte(0xFD);                             // chromaFormat = 1 (420)
        ms.WriteByte(0xF8);                             // bitDepthLuma = 8
        ms.WriteByte(0xF8);                             // bitDepthChroma = 8
        ms.WriteByte(0x00); ms.WriteByte(0x00);         // avgFrameRate
        ms.WriteByte(0x0F);                             // numTemporalLayers=1, temporalIdNested=1, lengthSizeMinusOne=3
        ms.WriteByte(3);                                // numOfArrays
        WriteArray(ms, 32, e.vps);
        WriteArray(ms, 33, e.sps);
        WriteArray(ms, 34, e.pps);
        return ms.ToArray();
    }

    // 2026-11-17（第二路改 H.264）：H.264 的 AVCDecoderConfigurationRecord（avcC）。
    // 和 hvcC 的区别：只有 SPS/PPS 两组，前 4 字节就是 profile/compat/level，
    // lengthSizeMinusOne=3（和 AVCC 的 4 字节长度前缀对应）。client 的 VideoDecoder 直接吃。
    static byte[] BuildAvcC(Enc e)
    {
        byte[] s = e.sps, p = e.pps;
        if (s == null || p == null || s.Length < 4) return null;
        var ms = new MemoryStream();
        ms.WriteByte(1);                    // configurationVersion
        ms.WriteByte(s[1]);                 // AVCProfileIndication
        ms.WriteByte(s[2]);                 // profile_compatibility
        ms.WriteByte(s[3]);                 // AVCLevelIndication
        ms.WriteByte(0xFF);                 // reserved(6) + lengthSizeMinusOne=3
        ms.WriteByte(0xE1);                 // reserved(3) + numOfSequenceParameterSets=1
        ms.WriteByte((byte)(s.Length >> 8)); ms.WriteByte((byte)s.Length);
        ms.Write(s, 0, s.Length);
        ms.WriteByte(1);                    // numOfPictureParameterSets
        ms.WriteByte((byte)(p.Length >> 8)); ms.WriteByte((byte)p.Length);
        ms.Write(p, 0, p.Length);
        return ms.ToArray();
    }
    // avc1.PPCCLL（profile/compat/level 三个字节的十六进制）
    static string AvcCodecString(Enc e)
    {
        byte[] s = e.sps;
        if (s == null || s.Length < 4) return "avc1.42E01E";
        return "avc1." + s[1].ToString("X2") + s[2].ToString("X2") + s[3].ToString("X2");
    }
    static Stream stdout_ = null;
    static bool initAllSent = false;

    static Stream Out()
    {
        if (stdout_ == null) stdout_ = Console.OpenStandardOutput();
        return stdout_;
    }

    static void EmitFrame(Enc e, byte[] annexb, long ts)
    {
        bool key;
        byte[] avcc = AnnexBToAvcc(annexb, e, out key);
        if (avcc.Length == 0) return;
        if (key) e.keys++;

        if (!dualMode)
        {
            // 单路：与服务端老格式完全一致（H.264 时换成 avc1 + avcC）
            if (!e.initSent)
            {
                bool h264 = (e.codec == "h264");
                if (h264) { if (e.sps == null || e.pps == null) return; }
                else { if (e.vps == null || e.sps == null || e.pps == null) return; }
                byte[] desc = h264 ? BuildAvcC(e) : BuildHvcC(e);
                if (desc == null) return;
                string json = "{\"type\":\"h264-init\",\"codec\":\"" + (h264 ? AvcCodecString(e) : "hvc1.1.6.L153.90")
                    + "\",\"kind\":\"" + (h264 ? "h264" : "hevc") + "\",\"sampleEntry\":\"" + (h264 ? "avc1" : "hvc1")
                    + "\",\"description\":\"" + Convert.ToBase64String(desc)
                    + "\",\"timescale\":90000,\"width\":" + e.outW + ",\"height\":" + e.outH + "}\n";
                byte[] jb = System.Text.Encoding.UTF8.GetBytes(json);
                Out().Write(jb, 0, jb.Length);
                Out().Flush();
                e.initSent = true;
            }
            if (!e.initSent) return;
            byte[] head = new byte[9];
            head[0] = (byte)(ts >> 24); head[1] = (byte)(ts >> 16); head[2] = (byte)(ts >> 8); head[3] = (byte)ts;
            head[4] = (byte)(key ? 1 : 0);
            head[5] = (byte)(avcc.Length >> 24); head[6] = (byte)(avcc.Length >> 16);
            head[7] = (byte)(avcc.Length >> 8); head[8] = (byte)avcc.Length;
            Out().Write(head, 0, 9);
            Out().Write(avcc, 0, avcc.Length);
            Out().Flush();
        }
        else
        {
            // 双路：等两条流都拿到参数集再发 init（一帧都不丢，客户端连上就有画面）
            e.initSent = true;
            if (!initAllSent) return;
            byte[] head = new byte[10];
            head[0] = (byte)e.idx;
            head[1] = (byte)(ts >> 24); head[2] = (byte)(ts >> 16); head[3] = (byte)(ts >> 8); head[4] = (byte)ts;
            head[5] = (byte)(key ? 1 : 0);
            head[6] = (byte)(avcc.Length >> 24); head[7] = (byte)(avcc.Length >> 16);
            head[8] = (byte)(avcc.Length >> 8); head[9] = (byte)avcc.Length;
            Out().Write(head, 0, 10);
            Out().Write(avcc, 0, avcc.Length);
            Out().Flush();
        }
        e.frames++;
        e.bytes += avcc.Length;
    }

    static void EmitDualInit(List<Enc> encs)
    {
        var sb = new System.Text.StringBuilder();
        sb.Append("{\"type\":\"h264-init\",\"dual\":true,\"streams\":[");
        for (int i = 0; i < encs.Count; i++)
        {
            var e = encs[i];
            // 2026-11-17（第二路改 H.264）：每条流各自报自己的编码/参数集/采样入口，
            // 客户端据此 configure 对应的解码器（主路 HEVC + 第二路 H.264 可以同时在一条 stdout 上跑）。
            bool h264 = (e.codec == "h264");
            byte[] desc = h264 ? BuildAvcC(e) : BuildHvcC(e);
            if (i > 0) sb.Append(",");
            sb.Append("{\"stream\":").Append(e.idx)
              .Append(",\"codec\":\"").Append(h264 ? AvcCodecString(e) : "hvc1.1.6.L153.90")
              .Append("\",\"kind\":\"").Append(h264 ? "h264" : "hevc")
              .Append("\",\"sampleEntry\":\"").Append(h264 ? "avc1" : "hvc1")
              .Append("\",\"description\":\"")
              .Append(desc == null ? "" : Convert.ToBase64String(desc))
              .Append("\",\"timescale\":90000,\"width\":").Append(e.outW)
              .Append(",\"height\":").Append(e.outH).Append("}");
        }
        sb.Append("]}\n");
        byte[] jb = System.Text.Encoding.UTF8.GetBytes(sb.ToString());
        Out().Write(jb, 0, jb.Length);
        Out().Flush();
    }

    // =====================================================================
    //  stdin 控制
    // =====================================================================
    static void StartControlReader(List<Enc> encs)
    {
        var th = new System.Threading.Thread(() =>
        {
            try
            {
                string line;
                var sr = new StreamReader(Console.OpenStandardInput());
                while ((line = sr.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    int kbps = -1, fps = -1, w = -1, h = -1, key = -1, vbv = -1;
                    bool s2 = line.IndexOf("\"s2\":true") >= 0 || line.IndexOf("\"s2\":1") >= 0;
                    // 2026-11-17：没人看第二路就暂停编码（省 GPU/带宽），有人看立刻恢复
                    if (line.IndexOf("\"s2on\":1") >= 0 || line.IndexOf("\"s2on\":true") >= 0) { foreach (var e in encs) if (e.idx == 2) { e.paused = false; e.forceKeyNext = true; } Console.Error.WriteLine("流2 恢复编码"); continue; }
                    if (line.IndexOf("\"s2on\":0") >= 0 || line.IndexOf("\"s2on\":false") >= 0) { foreach (var e in encs) if (e.idx == 2) e.paused = true; Console.Error.WriteLine("流2 暂停编码"); continue; }
                    try
                    {
                        kbps = JsonInt(line, "kbps"); fps = JsonInt(line, "fps");
                        w = JsonInt(line, "w"); h = JsonInt(line, "h"); key = JsonInt(line, "key");
                        vbv = JsonInt(line, "vbv");
                    }
                    catch { }

                    if (key == 1) { foreach (var e in encs) e.forceKeyNext = true; Console.Error.WriteLine("收到 IDR 请求（全部流）"); continue; }
                    if (key == 2) { foreach (var e in encs) if (e.idx == 2) e.forceKeyNext = true; Console.Error.WriteLine("收到 IDR 请求（流 2）"); continue; }

                    var target = encs.Find(x => x.idx == (s2 ? 2 : 1)) ?? encs[0];
                    if (w > 0 && h > 0 && (w != target.outW || h != target.outH))
                    {
                        Console.Error.WriteLine("reconfigure: 分辨率变化需要重启（流" + target.idx + " " + w + "x" + h + " vs " + target.outW + "x" + target.outH + "）");
                        try { Environment.Exit(3); } catch { }
                        return;
                    }
                    // 2026-11-29【单帧上限跟随码率】：服务端每次热改码率都会带 "vbv"（bit），
                    // 必须**先**写进 vbvOverrideBits，Reconfigure 里的 VbvBits() 才会用新值。
                    // 原来这个值只在命令行算一次、且"只许缩小"，于是低码率时刻起过编码器之后，
                    // 升到 100Mbps 仍被那个小 VBV 压着（画面被 RC 追债 → 每 2 秒软一下）。
                    if (vbv > 0 && vbv != vbvOverrideBits)
                    {
                        vbvOverrideBits = vbv;
                        Console.Error.WriteLine("vbv 上限更新 " + vbv + "bit（"
                            + (vbv / 8 / 1024) + "KB/frame）");
                    }
                    if (kbps > 0 && fps > 0) target.Reconfigure(kbps, fps);
                    else if (kbps > 0) target.Reconfigure(kbps, target.curFps);
                    else if (fps > 0) target.Reconfigure(target.curKbps, fps);
                    else if (vbv > 0) target.Reconfigure(target.curKbps, target.curFps);   // 只有上限变了也要生效
                }
            }
            catch (Exception e) { Console.Error.WriteLine("control reader: " + e.Message); }
        });
        th.IsBackground = true;
        th.Start();
    }

    static int JsonInt(string s, string key)
    {
        int i = s.IndexOf("\"" + key + "\"");
        if (i < 0) return -1;
        int c = s.IndexOf(':', i);
        if (c < 0) return -1;
        int j = c + 1;
        while (j < s.Length && (s[j] == ' ' || s[j] == '\t')) j++;
        int st = j;
        while (j < s.Length && char.IsDigit(s[j])) j++;
        if (j <= st) return -1;
        return int.Parse(s.Substring(st, j - st));
    }

    // =====================================================================
    //  共享初始化
    // =====================================================================
    // 2026-11-21【A 的落地 · 跨适配器"两全其美"】退出码（服务端 screen-server.mjs 据此选后端）：
    //   4 = 机器上有 NVIDIA 卡，但桌面输出挂在**别的适配器**上（Optimus / 混合显卡）。
    //       NVENC 只能编 NVIDIA 显存里的帧；跨适配器共享纹理在 D3D11 的资源 misc 标志里**没有**
    //       对应项（D3D12 才有 ALLOW_CROSS_ADAPTER / SHARED_CROSS_ADAPTER）。所以这不是
    //       "这台机器不行"，而是"这个后端不行"：上层应改用 bin\mf-dual.exe —— 在**驱动桌面的
    //       那块卡**上做硬件编码，只需要一次 NV12 回读，不需要跨适配器。
    //   5 = 一个桌面输出都拿不到（虚拟机 / 远程会话 / 锁屏）—— mf 同样没戏，上层走 GDI 兜底。
    //   6 = DXGI 通了但 NVENC 初始化失败（驱动 / 会话 / 资源）。
    const int EXIT_NO_NVIDIA_DESKTOP = 4;
    const int EXIT_NO_DESKTOP = 5;
    const int EXIT_ENC_FAIL = 6;

    static bool forceNonNvidia = false;         // 仅测试：把 NVIDIA 适配器当成"非 NVIDIA"，用来在本机复现混合显卡路径
    static bool sawNvidiaAdapter = false;       // 机器里存在 NVIDIA 适配器
    static bool sawOtherDesktopOutput = false;  // 有非 NVIDIA 适配器在驱动桌面（= 真混合显卡）

    static bool HasArg(string name)
    {
        if (s_args == null) return false;
        foreach (var a in s_args) if (a == name) return true;
        return false;
    }

    class AdInfo
    {
        public int idx, vendor, outputs, deskW, deskH;
        public string name = "";
        public bool nvidia;
        public bool ownsDesktop { get { return deskW > 0 && deskH > 0; } }
    }

    // 枚举所有适配器 + 每块适配器的"桌面区域"。只查描述，**不建 device、不复制**
    // （DuplicateOutput 是单消费者，探测时绝不能去抢生产的桌面复制）。
    static List<AdInfo> EnumAdapters()
    {
        var list = new List<AdInfo>();
        try
        {
            using (var factory = new SharpDX.DXGI.Factory1())
            {
                int n = factory.GetAdapterCount1();
                for (int i = 0; i < n; i++)
                {
                    try
                    {
                        using (var ad = factory.GetAdapter1(i))
                        {
                            var d = ad.Description;
                            var ai = new AdInfo();
                            ai.idx = i;
                            ai.vendor = d.VendorId;
                            ai.name = (d.Description ?? "").Trim();
                            ai.nvidia = (d.VendorId == 0x10DE);
                            try { ai.outputs = ad.GetOutputCount(); } catch { }
                            // 没接显示器的输出 DesktopBounds 是 0；取面积最大的那个当"这块卡上的桌面"。
                            // （这个 SharpDX 版本的 OutputDescription 没有 AttachedToDesktop。）
                            for (int oi = 0; oi < ai.outputs; oi++)
                            {
                                try
                                {
                                    using (var o = ad.GetOutput(oi))
                                    {
                                        var od = o.Description;
                                        int w = od.DesktopBounds.Right - od.DesktopBounds.Left;
                                        int h = od.DesktopBounds.Bottom - od.DesktopBounds.Top;
                                        if (w > 0 && h > 0 && w * h > ai.deskW * ai.deskH) { ai.deskW = w; ai.deskH = h; }
                                    }
                                }
                                catch { }
                            }
                            list.Add(ai);
                        }
                    }
                    catch (Exception ex) { Console.Error.WriteLine("dxgi enum adapter " + i + ": " + ex.Message); }
                }
            }
        }
        catch (Exception ex) { Console.Error.WriteLine("dxgi enum failed: " + ex.Message); }
        return list;
    }

    static int VendorOf(SharpDX.Direct3D11.Device dv)
    {
        try
        {
            using (var d = dv.QueryInterface<SharpDX.DXGI.Device>())
            using (var a = d.Adapter) return a.Description.VendorId;
        }
        catch { return 0; }
    }

    // 2026-11-21：--probe 只回答一个问题「谁在驱动桌面」，不复制、不建 NVENC 会话。
    // 输出**一行 JSON 到 stdout**（调用方也用它做"这台机器该用哪个后端"的判定）：
    //   nvidia=true + nvidiaOwnsDesktop=false + desktop!=null  → 混合显卡，NVENC 用不了 → 走 mf-dual
    static int ProbeMode()
    {
        var ads = EnumAdapters();
        bool nvidiaPresent = false, nvidiaOwnsDesktop = false;
        string desktopJson = "null";
        var sb = new StringBuilder();
        foreach (var a in ads)
        {
            if (a.nvidia) nvidiaPresent = true;
            // forceNonNvidia 只影响"谁算桌面主人"，不影响 nvidiaPresent（用来在本机模拟混合显卡）
            bool nvForDesktop = a.nvidia && !forceNonNvidia;
            if (a.ownsDesktop && nvForDesktop) nvidiaOwnsDesktop = true;
            if (a.ownsDesktop)
            {
                desktopJson = "{\"idx\":" + a.idx + ",\"vendor\":\"0x" + a.vendor.ToString("x4") + "\",\"name\":\""
                    + JsonStr(a.name) + "\",\"w\":" + a.deskW + ",\"h\":" + a.deskH + "}";
            }
            if (sb.Length > 0) sb.Append(',');
            sb.Append("{\"idx\":").Append(a.idx)
              .Append(",\"vendor\":\"0x").Append(a.vendor.ToString("x4")).Append('"')
              .Append(",\"name\":\"").Append(JsonStr(a.name)).Append('"')
              .Append(",\"nvidia\":").Append(a.nvidia ? "true" : "false")
              .Append(",\"outputs\":").Append(a.outputs)
              .Append(",\"desktopW\":").Append(a.deskW)
              .Append(",\"desktopH\":").Append(a.deskH)
              .Append('}');
        }
        // adapters 为空 = 枚举失败 / 没有适配器 → 上层按"不知道"处理（宁可按老路试一次），
        // 绝不能因为探测失败就永久禁用 nvenc。
        // 2026-11-21 夜【ffmpeg 兜底路的 HDR】：探针顺便回答「桌面是不是 HDR」，
        // 服务端据此决定 ffmpeg 那条路要不要先过 mf-dual.exe --pre（色调映射）。
        bool probeHdr = false; string probeCs = "?";
        try { ProbeColorSpace(out probeHdr, out probeCs); } catch { }
        string json = "{\"probe\":1"
            + ",\"fakeNoNvidia\":" + (forceNonNvidia ? "true" : "false")
            + ",\"nvidia\":" + (nvidiaPresent ? "true" : "false")
            + ",\"nvidiaOwnsDesktop\":" + (nvidiaOwnsDesktop ? "true" : "false")
            + ",\"desktop\":" + desktopJson
            + ",\"desktopHdr\":" + (probeHdr ? "true" : "false")
            + ",\"desktopColorSpace\":\"" + JsonStr(probeCs) + "\""
            + ",\"adapters\":[" + sb + "]}";
        Console.Out.WriteLine(json);
        Console.Out.Flush();
        return 0;
    }

    // 探针用：读桌面输出的色彩空间，回答「是不是 HDR」（与 mf-dual 的 IsHdrCs 同一判据）。
    // 自包含地重新枚举一遍适配器 —— 只跑在 --probe 模式，开销可以忽略，
    // 而且不碰原探针逻辑（那条逻辑关系到后端分流，不许为了个字段去改它）。
    static void ProbeColorSpace(out bool hdr, out string csName)
    {
        hdr = false; csName = "?";
        SharpDX.DXGI.Factory1 f = null;
        try
        {
            f = new SharpDX.DXGI.Factory1();
            int n = f.GetAdapterCount1();
            for (int i = 0; i < n; i++)
            {
                SharpDX.DXGI.Adapter1 a = null; SharpDX.DXGI.Output o = null; SharpDX.DXGI.Output1 o1 = null;
                try
                {
                    a = f.GetAdapter1(i);
                    if (a.GetOutputCount() <= 0) continue;
                    o = a.GetOutput(0);
                    o1 = o.QueryInterface<SharpDX.DXGI.Output1>();
                    string nm; bool h;
                    ReadCsOf(o1, out h, out nm);
                    hdr = h; csName = nm;
                    return;
                }
                catch { }
                finally
                {
                    if (o1 != null) { try { o1.Dispose(); } catch { } }
                    if (o != null) { try { o.Dispose(); } catch { } }
                    if (a != null) { try { a.Dispose(); } catch { } }
                }
            }
        }
        finally { if (f != null) { try { f.Dispose(); } catch { } } }
    }

    static void ReadCsOf(SharpDX.DXGI.Output1 o1, out bool hdr, out string csName)
    {
        hdr = false; csName = "?";
        try
        {
            using (var o6 = o1.QueryInterface<SharpDX.DXGI.Output6>())
            {
                var cd = o6.Description1.ColorSpace;
                csName = cd.ToString();
                hdr = IsHdrCs(cd);
            }
        }
        catch { }
    }
    static string JsonStr(string s)
    {
        if (s == null) return "";
        var sb = new StringBuilder();
        foreach (char c in s)
        {
            if (c == '\\' || c == '"') sb.Append('\\').Append(c);
            else if (c < 0x20) sb.Append(' ');
            else sb.Append(c);
        }
        return sb.ToString();
    }

    static int ExitNoDesktopOrMismatch()
    {
        // 有 NVIDIA 卡 + 桌面挂在别的卡上 = 真混合显卡（Optimus）→ 让上层改走核显硬编（mf）
        if (sawNvidiaAdapter && sawOtherDesktopOutput) return EXIT_NO_NVIDIA_DESKTOP;
        return EXIT_NO_DESKTOP;
    }

    static bool InitDxgi()
    {
        // 2026-11-21【Optimus/双显卡】：默认适配器不一定是"驱动桌面输出的那块"。
        // 实测：i7-9750H + GTX 1660Ti 笔记本，桌面挂在 Intel 核显上，而 D3D11 默认给 dGPU，
        // 于是 GetOutput(0)/DuplicateOutput 失败（ffmpeg 侧报 Selected output not supported）。
        // 做法：先按原逻辑试默认适配器（**但必须先验厂商**），失败则枚举所有适配器，
        // 找有桌面的那个，用**它所属的适配器**建 device 再复制。
        forceNonNvidia = HasArg("--force-nonNvidia");
        var ads = EnumAdapters();
        foreach (var a in ads)
        {
            if (a.nvidia) sawNvidiaAdapter = true;
            if (a.ownsDesktop && !(a.nvidia && !forceNonNvidia)) sawOtherDesktopOutput = true;
            Console.WriteLine("dxgi: 适配器 [" + a.idx + "] " + a.name + " vendor=0x" + a.vendor.ToString("x4")
                + " outputs=" + a.outputs + (a.ownsDesktop ? (" 桌面 " + a.deskW + "x" + a.deskH) : " 无桌面"));
        }

        try
        {
            dev = new SharpDX.Direct3D11.Device(SharpDX.Direct3D.DriverType.Hardware, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
            int dvVendor = VendorOf(dev);
            // 2026-11-21【关键边界·补洞】：原来这里直接 TryDuplicateOn，不看厂商。
            // 若默认适配器恰好是核显（不少笔记本就是这样），复制会成功，但后面 NVENC 必然失败
            // → 用户侧"没画面但能操控"（真机 2026-11-20 事故：OpenEncodeSessionEx rc=15/1）。
            if (dvVendor == 0x10DE && !forceNonNvidia && TryDuplicateOn(dev))
            {
                Console.WriteLine("dxgi ok " + srcW + "x" + srcH);
                return true;
            }
            Console.WriteLine("dxgi: 默认适配器 vendor=0x" + dvVendor.ToString("x4")
                + " 不可用（NVENC 要求 NVIDIA 且能复制桌面），开始枚举（Optimus/双显卡）");
            try { dev.Dispose(); } catch { }
            dev = null;
        }
        catch (Exception ex) { Console.WriteLine("dxgi default adapter failed: " + ex.Message); }

        try
        {
            using (var factory = new SharpDX.DXGI.Factory1())
            {
                foreach (var ai in ads)
                {
                    if (!ai.ownsDesktop) continue;      // 没接显示器的适配器不可能复制出桌面
                    try
                    {
                        using (var ad = factory.GetAdapter1(ai.idx))
                        {
                            // 2026-11-21【关键边界】：NVENC 只能跑在 NVIDIA 适配器上。
                            // 桌面挂在 Intel/AMD 核显上时 DuplicateOutput 会成功，但之后的
                            // NVENC 初始化必然失败 —— 与其反复重试，不如直接判失败，
                            // 让上层换后端（混合显卡 → mf-dual；其它 → GDI 兜底）。
                            int vendorId = ad.Description.VendorId;
                            if (vendorId != 0x10DE || forceNonNvidia)
                            {
                                Console.WriteLine("dxgi: 桌面挂在非 NVIDIA 适配器(vendor=0x" + vendorId.ToString("x4")
                                    + ")，跳过（NVENC 用不了）");
                                continue;
                            }
                            var d2 = new SharpDX.Direct3D11.Device(ad, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
                            if (TryDuplicateOn(d2))
                            {
                                dev = d2;
                                Console.WriteLine("dxgi ok (adapter " + ai.idx + ") " + srcW + "x" + srcH);
                                return true;
                            }
                            d2.Dispose();
                        }
                    }
                    catch (Exception ex2) { Console.WriteLine("dxgi adapter " + ai.idx + " failed: " + ex2.Message); }
                }
            }
        }
        catch (Exception ex) { Console.WriteLine("dxgi enumerate failed: " + ex.Message); }

        Console.WriteLine("dxgi init failed: 所有适配器都拿不到桌面复制");
        return false;
    }

    // 用给定 device 试复制它所属适配器的 0 号输出；成功则把 dup/srcW/srcH 落定
    static bool TryDuplicateOn(SharpDX.Direct3D11.Device dv)
    {
        try
        {
            using (var d = dv.QueryInterface<SharpDX.DXGI.Device>())
            using (var a = d.Adapter)
            using (var o = a.GetOutput(0))
            using (var o1 = o.QueryInterface<SharpDX.DXGI.Output1>())
            {
                // 2026-11-21 HDR：统一入口 —— HDR 时拿 FP16（并建 tonemap），否则/失败回老 8bit 路
                if (!CreateDup(dv, o1)) return false;
                var desc = o.Description;
                srcW = Math.Abs(desc.DesktopBounds.Right - desc.DesktopBounds.Left);
                srcH = Math.Abs(desc.DesktopBounds.Bottom - desc.DesktopBounds.Top);
                return srcW > 0 && srcH > 0;
            }
        }
        catch (Exception ex) { Console.WriteLine("duplicate failed: " + ex.Message); return false; }
    }

    // 2026-11-20：桌面复制失效（DXGI_ERROR_ACCESS_LOST）后重建 duplication（不动编码器会话）。
    // 触发场景：独占全屏、改分辨率/刷新率、UAC 安全桌面、锁屏、双显卡切换。
    static int dupRebuilds = 0;
    // 2026-11-20：无帧看门狗用的时间戳（Environment.TickCount，毫秒）
    static int lastGoodFrameAt = 0;
    static int lastStallRebuildAt = 0;
    static int stallRebuilds = 0;
    static bool RebuildDup()
    {
        try { if (dup != null) { try { dup.Dispose(); } catch { } dup = null; } } catch { }
        for (int i = 0; i < 20; i++)
        {
            try
            {
                using (var d = dev.QueryInterface<SharpDX.DXGI.Device>())
                using (var a = d.Adapter)
                using (var o = a.GetOutput(0))
                using (var o1 = o.QueryInterface<SharpDX.DXGI.Output1>())
                {
                    // 2026-11-21 HDR：每次（重）建都**重读色彩空间**（HDR 可在运行时开关）
                    if (!CreateDup(dev, o1)) throw new Exception("CreateDup 失败（HDR 与老 8bit 都建不起来）");
                    // MSDN：重建后第一帧不是真实桌面内容，必须丢掉，否则会编出黑帧/花帧
                    try
                    {
                        SharpDX.DXGI.OutputDuplicateFrameInformation fi0;
                        SharpDX.DXGI.Resource r0;
                        if (!dup.TryAcquireNextFrame(10, out fi0, out r0).Failure)
                        {
                            try { if (r0 != null) r0.Dispose(); } catch { }
                            try { dup.ReleaseFrame(); } catch { }
                        }
                    }
                    catch { }
                    dupRebuilds++;
                    Console.Error.WriteLine("dup rebuilt after ACCESS_LOST (n=" + dupRebuilds + ")");
                    return true;
                }
            }
            catch (Exception ex)
            {
                if (i == 0) Console.Error.WriteLine("dup rebuild retry: " + ex.Message);
                System.Threading.Thread.Sleep(50);
            }
        }
        return false;
    }

    // =====================================================================
    //  2026-11-21 HDR（方案 A）：FP16 scRGB → 软肩压高光 → sRGB → BGRA8（全在 GPU 上）
    //  为什么需要：HDR 桌面用老的 DuplicateOutput 只能拿 8bit BGRA8，高光被裁成死白（实测 70.5%）。
    //  为什么只一步数学：DuplicateOutput1 请求 FP16 时 DXGI 交付的就是 scRGB 线性（BT.709 基色，
    //  1.0 = 80 nits），所以没有 BT.2020→BT.709 矩阵，只有「线性 → 软肩 → sRGB gamma」。
    // =====================================================================
    static int csFails;

    // 这几种色彩空间才是"必须做色调映射的 HDR"。其余（含普通 SDR、BT.2020/G22 这类宽色域 SDR）
    // 一律走老路 —— 宁可宽色域略有偏差，也不赌一个没验证过的矩阵（非 HDR 行为必须与改前完全一致）。
    static bool IsHdrCs(SharpDX.DXGI.ColorSpaceType cs)
    {
        return cs == SharpDX.DXGI.ColorSpaceType.RgbFullG10NoneP709        // scRGB 线性（Win 开 HDR 的常态）
            || cs == SharpDX.DXGI.ColorSpaceType.RgbFullG2084NoneP2020     // HDR10（PQ + BT.2020）
            || cs == SharpDX.DXGI.ColorSpaceType.RgbStudioG2084NoneP2020;
    }

    // 读输出的色彩空间（Output6.Description1）。读不到就按 SDR 处理 —— 保守方向永远是"走老路"。
    static SharpDX.DXGI.ColorSpaceType ReadColorSpace(SharpDX.DXGI.Output1 o1)
    {
        try
        {
            using (var o6 = o1.QueryInterface<SharpDX.DXGI.Output6>())
            {
                var d1 = o6.Description1;
                if (IsHdrCs(d1.ColorSpace) && !csLogged)
                {
                    Console.Error.WriteLine("[hdr] 输出详情：bits=" + d1.BitsPerColor
                        + " minLum=" + d1.MinLuminance.ToString("F1") + " maxLum=" + d1.MaxLuminance.ToString("F1")
                        + " maxFullFrame=" + d1.MaxFullFrameLuminance.ToString("F1"));
                }
                return d1.ColorSpace;
            }
        }
        catch (Exception ex)
        {
            if (csFails++ < 3) Console.Error.WriteLine("[hdr] Output6.Description1 读不到（按 SDR 处理）: " + ex.Message);
            return SharpDX.DXGI.ColorSpaceType.RgbFullG22NoneP709;
        }
    }

    // 统一的 duplication 创建入口（TryDuplicateOn / RebuildDup 都走这里）：
    //   HDR → DuplicateOutput1(FP16) + tonemap 管线；否则/失败 → 老的 DuplicateOutput（8bit BGRA8）。
    static bool CreateDup(SharpDX.Direct3D11.Device dv, SharpDX.DXGI.Output1 o1)
    {
        var cs = ReadColorSpace(o1);
        bool changed = (cs != curCs) || !csLogged;
        curCs = cs;
        bool wantHdr = !hdrOff && !hdrBroken && (IsHdrCs(cs) || hdrForce);
        if (changed || hdrForce)
        {
            Console.Error.WriteLine("[hdr] 桌面色彩空间 = " + cs + (IsHdrCs(cs) ? "（HDR）" : "（SDR）")
                + " → " + (wantHdr ? "FP16 scRGB + GPU 软肩/sRGB + sRGB 编码" : "老 8bit BGRA8 老路")
                + (hdrForce && !IsHdrCs(cs) ? " [PA_HDR_FORCE=1]" : ""));
        }
        csLogged = true;
        if (wantHdr && TryDupHdr(dv, o1)) return true;

        var nd = o1.DuplicateOutput(dv);
        if (dup != null) { try { dup.Dispose(); } catch { } }
        dup = nd;
        srcHdr = false;
        return true;
    }

    // HDR 那条：DuplicateOutput1 要 FP16，并且把 tonemap 管线一并建好（建不起来就不换，直接回退）。
    static bool TryDupHdr(SharpDX.Direct3D11.Device dv, SharpDX.DXGI.Output1 o1)
    {
        SharpDX.DXGI.OutputDuplication nd = null;
        try
        {
            var fmts = new[] { SharpDX.DXGI.Format.R16G16B16A16_Float };
            using (var o5 = o1.QueryInterface<SharpDX.DXGI.Output5>())
                nd = o5.DuplicateOutput1(dv, 0, fmts.Length, fmts);
            // SDR 白点必须在建 shader 前读好：它要写进常量缓冲的 SdrWhite（shader 靠它归一化）。
            // 取值失败返回 1.0（= 老行为，略亮但不炸），日志会写清楚。
            tmScale = ReadSdrWhiteScale();
            if (!TonemapInit(dv))
            {
                try { nd.Dispose(); } catch { }
                return false;                          // TonemapInit 里已置 hdrBroken 并打日志
            }
            if (dup != null) { try { dup.Dispose(); } catch { } }
            dup = nd;
            srcHdr = true;
            Console.Error.WriteLine("[hdr] HDR 路径已启用：DuplicateOutput1(FP16 scRGB) → GPU 软肩+sRGB → BGRA8 → VideoProcessor");
            return true;
        }
        catch (Exception ex)
        {
            if (nd != null) { try { nd.Dispose(); } catch { } }
            hdrBroken = true;   // 本进程不再试：宁可整机继续用老的 8bit，也绝不让主路反复炸
            Console.Error.WriteLine("[hdr] DuplicateOutput1(FP16) 失败 → 回退老 8bit 路径（本进程不再尝试）: " + ex.Message);
            return false;
        }
    }

    // 2026-11-21：SDR 白点（scRGB 倍数）。Windows 把 SDR 内容按「SDR 内容亮度」放大后再合成到 HDR 桌面，
    // 所以 FP16 缓冲区里 SDR 白 = (SDR白点nits / 80)。例：本机 240 nits → 3.0。
    // 取不到就返回 1.0（= 老行为，宁可略亮也不炸），并打一行日志。
    [StructLayout(LayoutKind.Sequential)] struct SdLuid { public uint Low; public int High; }
    [StructLayout(LayoutKind.Sequential)] struct SdRational { public uint Num; public uint Den; }
    [StructLayout(LayoutKind.Sequential)] struct SdPathSource { public SdLuid adapterId; public uint id; public uint modeInfoIdx; public uint statusFlags; }
    [StructLayout(LayoutKind.Sequential)] struct SdPathTarget
    {
        public SdLuid adapterId; public uint id; public uint modeInfoIdx;
        public uint outputTechnology; public uint rotation; public uint scaling;
        public SdRational refreshRate; public uint scanLineOrdering; public int targetAvailable; public uint statusFlags;
    }
    [StructLayout(LayoutKind.Sequential)] struct SdPathInfo { public SdPathSource source; public SdPathTarget target; public uint flags; }
    [StructLayout(LayoutKind.Sequential)] struct SdModeInfo { public uint a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p; }
    [StructLayout(LayoutKind.Sequential)] struct SdHeader { public uint type; public uint size; public SdLuid adapterId; public uint id; }
    [StructLayout(LayoutKind.Sequential)] struct SdSdrWhite { public SdHeader header; public uint SDRWhiteLevel; }
    [DllImport("user32.dll")] static extern int GetDisplayConfigBufferSizes(uint flags, out uint numPath, out uint numMode);
    [DllImport("user32.dll")] static extern int QueryDisplayConfig(uint flags, ref uint numPath, [Out] SdPathInfo[] paths,
        ref uint numMode, [Out] SdModeInfo[] modes, IntPtr currentTopologyId);
    [DllImport("user32.dll")] static extern int DisplayConfigGetDeviceInfo(ref SdSdrWhite info);

    static float ReadSdrWhiteScale(bool log = true)
    {
        try
        {
            uint np, nm;
            if (GetDisplayConfigBufferSizes(2 /*QDC_ONLY_ACTIVE_PATHS*/, out np, out nm) != 0 || np == 0) return 1.0f;
            var paths = new SdPathInfo[np];
            var modes = new SdModeInfo[nm];
            if (QueryDisplayConfig(2, ref np, paths, ref nm, modes, IntPtr.Zero) != 0) return 1.0f;
            for (uint i = 0; i < np; i++)
            {
                var info = new SdSdrWhite();
                info.header.type = 11;      // DISPLAYCONFIG_DEVICE_INFO_GET_SDR_WHITE_LEVEL
                info.header.size = (uint)Marshal.SizeOf(typeof(SdSdrWhite));
                info.header.adapterId = paths[i].target.adapterId;
                info.header.id = paths[i].target.id;
                if (DisplayConfigGetDeviceInfo(ref info) != 0) continue;
                if (info.SDRWhiteLevel == 0) continue;
                float scale = info.SDRWhiteLevel / 1000.0f;      // 单位 = 1/1000 × 80nits → 直接就是 scRGB 倍数
                if (log) Console.Error.WriteLine("[hdr] SDR 白点 = " + (info.SDRWhiteLevel * 0.08f).ToString("F0")
                    + " nits → scRGB 归一化倍数 " + scale.ToString("F2"));
                return scale;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("[hdr] 读 SDR 白点失败（按 1.0 处理）: " + ex.Message);
        }
        return 1.0f;
    }

    // 把 knee / SDR 白点倍数写进常量缓冲（每次重建 duplication 都刷新 —— HDR 白点也会随系统设置变）
    static void TonemapSetParams()
    {
        if (tmCB == null) return;
        var k = new SharpDX.Vector4(TM_KNEE, tmScale <= 0 ? 1.0f : tmScale, 0f, 0f);
        dev.ImmediateContext.UpdateSubresource(ref k, tmCB);
    }

    // 建 shader / 采样器 / 光栅化状态 / 常量缓冲（一次；纹理按尺寸另建）
    static bool TonemapInit(SharpDX.Direct3D11.Device dv)
    {
        try
        {
            if (tmLink == null) tmLink = new SharpDX.Direct3D11.ClassLinkage(dv);
            if (tmVS == null)
            {
                byte[] vsb = CompileShader(TM_HLSL, "vs_main", "vs_4_0");
                byte[] psb = CompileShader(TM_HLSL, "ps_main", "ps_4_0");
                tmVS = new SharpDX.Direct3D11.VertexShader(dv, vsb, tmLink);
                tmPS = new SharpDX.Direct3D11.PixelShader(dv, psb, tmLink);
                Console.Error.WriteLine("[hdr] shader 运行时编译成功：vs=" + vsb.Length + "B ps=" + psb.Length + "B");
            }
            if (tmSamp == null)
            {
                var sd = SharpDX.Direct3D11.SamplerStateDescription.Default();
                sd.Filter = SharpDX.Direct3D11.Filter.MinMagMipPoint;     // 1:1 点采样：像素值精确，不糊
                sd.AddressU = SharpDX.Direct3D11.TextureAddressMode.Clamp;
                sd.AddressV = SharpDX.Direct3D11.TextureAddressMode.Clamp;
                sd.AddressW = SharpDX.Direct3D11.TextureAddressMode.Clamp;
                tmSamp = new SharpDX.Direct3D11.SamplerState(dv, sd);
            }
            if (tmRast == null)
            {
                var rd = SharpDX.Direct3D11.RasterizerStateDescription.Default();
                rd.FillMode = SharpDX.Direct3D11.FillMode.Solid;
                rd.CullMode = SharpDX.Direct3D11.CullMode.None;           // 全屏三角别被背面剔除吃掉
                tmRast = new SharpDX.Direct3D11.RasterizerState(dv, rd);
            }
            if (tmCB == null)
            {
                var bd = new SharpDX.Direct3D11.BufferDescription(16,
                    SharpDX.Direct3D11.ResourceUsage.Default, SharpDX.Direct3D11.BindFlags.ConstantBuffer,
                    SharpDX.Direct3D11.CpuAccessFlags.None, SharpDX.Direct3D11.ResourceOptionFlags.None, 0);
                tmCB = new SharpDX.Direct3D11.Buffer(dv, bd);
            }
            // 每次重建 duplication 都刷新参数：SDR 白点会随系统设置变，Knee/SdrWhite 只在一个地方写
            TonemapSetParams();
            return true;
        }
        catch (Exception ex)
        {
            hdrBroken = true;
            Console.Error.WriteLine("[hdr] 建 HDR 转换管线失败 → 回退老 8bit 路径: " + ex.Message);
            return false;
        }
    }

    // 常驻 BGRA8 目标纹理（尺寸 = 抓帧尺寸）；分辨率变了就重建
    static bool TonemapEnsureTarget(SharpDX.Direct3D11.Device dv, int w, int h)
    {
        if (tmTex != null && tmW == w && tmH == h) return true;
        try
        {
            if (tmRtv != null) { try { tmRtv.Dispose(); } catch { } tmRtv = null; }
            if (tmTex != null) { try { tmTex.Dispose(); } catch { } tmTex = null; }
            var desc = new SharpDX.Direct3D11.Texture2DDescription();
            desc.Width = w; desc.Height = h;
            desc.MipLevels = 1; desc.ArraySize = 1;
            desc.Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm;
            desc.SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0);
            desc.Usage = SharpDX.Direct3D11.ResourceUsage.Default;
            // ShaderResource：转换结果要当 VP/读的来源；RenderTarget：shader 往这里画
            desc.BindFlags = SharpDX.Direct3D11.BindFlags.ShaderResource | SharpDX.Direct3D11.BindFlags.RenderTarget;
            desc.CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.None;
            desc.OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None;
            tmTex = new SharpDX.Direct3D11.Texture2D(dv, desc);
            tmRtv = new SharpDX.Direct3D11.RenderTargetView(dv, tmTex);
            tmW = w; tmH = h;
            Console.Error.WriteLine("[hdr] 常驻 BGRA8 目标纹理 " + w + "x" + h + "（FP16 → BGRA8 的唯一落点）");
            return true;
        }
        catch (Exception ex)
        {
            hdrBroken = true;
            Console.Error.WriteLine("[hdr] 建 BGRA8 目标纹理失败 → 回退老 8bit 路径: " + ex.Message);
            return false;
        }
    }

    // 一帧：SRV(FP16 抓帧) → 全屏三角 → RTV(BGRA8)。失败返回 null（调用方会退 SDR，绝不把 FP16 喂给 VP）。
    static SharpDX.Direct3D11.Texture2D TonemapToSdr(SharpDX.Direct3D11.Texture2D src)
    {
        SharpDX.Direct3D11.ShaderResourceView srv = null;
        try
        {
            int w = src.Description.Width, h = src.Description.Height;
            if (!TonemapEnsureTarget(dev, w, h)) return null;
            // 抓帧纹理每帧都是**新资源** → SRV 必须每帧重建（这里不缓存，缓存反而会拿到失效资源）
            srv = new SharpDX.Direct3D11.ShaderResourceView(dev, src);
            var ctx = dev.ImmediateContext;
            ctx.Rasterizer.SetViewport(0f, 0f, (float)w, (float)h, 0f, 1f);
            ctx.Rasterizer.State = tmRast;
            ctx.InputAssembler.PrimitiveTopology = SharpDX.Direct3D.PrimitiveTopology.TriangleList;
            ctx.VertexShader.Set(tmVS);
            ctx.VertexShader.SetConstantBuffer(0, tmCB);
            ctx.PixelShader.Set(tmPS);
            ctx.PixelShader.SetConstantBuffer(0, tmCB);
            ctx.PixelShader.SetSampler(0, tmSamp);
            ctx.PixelShader.SetShaderResource(0, srv);
            ctx.OutputMerger.SetRenderTargets(tmRtv);
            ctx.Draw(3, 0);
            // 立刻解绑：这一帧的抓帧纹理随后就要 ReleaseFrame，不能让管线还挂着它
            ctx.PixelShader.SetShaderResource(0, null);
            ctx.OutputMerger.SetRenderTargets((SharpDX.Direct3D11.RenderTargetView)null);
            tmFrames++;
            return tmTex;
        }
        catch (Exception ex)
        {
            if (tmFails++ < 3) Console.Error.WriteLine("[hdr] 色调映射失败（本帧跳过）: " + ex.Message);
            return null;
        }
        finally { if (srv != null) { try { srv.Dispose(); } catch { } } }
    }

    // 每 2 秒复查一次色彩空间：HDR 开关是运行时的，DXGI 不保证一定给 ACCESS_LOST。
    static void HdrCheckColorSpace()
    {
        if (dev == null || dup == null) return;
        int now = Environment.TickCount;
        if (now - csCheckAt < 2000) return;
        csCheckAt = now;
        // 【2026-11-21 夜·踩到】白点复查必须放在"色彩空间有没有变"之外：
        // 用户只关 HDR（或系统改了"SDR 内容亮度"）时，色彩空间可能压根不变、也不会发 ACCESS_LOST，
        // 旧实现只在建管线时读一次白点 → 残留的 3.00 会把画面除成一片暗（实测关 HDR 后明显发暗）。
        // 这里每 2 秒（同一节流）核一次，变了只刷常量缓冲，不重建 duplication。
        if (srcHdr)
        {
            float s = ReadSdrWhiteScale(false);
            if (Math.Abs(s - tmScale) > Math.Max(0.02f, tmScale * 0.02f))
            {
                tmScale = s;
                TonemapSetParams();
                Console.Error.WriteLine("[hdr] SDR 白点变了 → 归一化倍数 " + s.ToString("F2") + "（只刷参数，未重建 duplication）");
            }
        }

        try
        {
            using (var d = dev.QueryInterface<SharpDX.DXGI.Device>())
            using (var a = d.Adapter)
            using (var o = a.GetOutput(0))
            using (var o1 = o.QueryInterface<SharpDX.DXGI.Output1>())
            {
                var cs = ReadColorSpace(o1);
                if (cs == curCs) return;
                Console.Error.WriteLine("[hdr] 桌面色彩空间变了 " + curCs + " → " + cs + "，重建 duplication");

                if (!RebuildDup()) Console.Error.WriteLine("[hdr] 重建 duplication 失败（下一圈再试）");
            }
        }
        catch (Exception ex)
        {
            if (csFails++ < 3) Console.Error.WriteLine("[hdr] 复查色彩空间失败: " + ex.Message);
        }
    }

    // ---------------- 运行时编译 HLSL（bin 里没有 SharpDX.D3DCompiler，只能用 d3dcompiler_47） ----------------
    [DllImport("d3dcompiler_47.dll", CallingConvention = CallingConvention.StdCall, CharSet = CharSet.Ansi)]
    static extern int D3DCompile(byte[] srcData, IntPtr srcDataSize, string sourceName, IntPtr defines, IntPtr include,
        string entryPoint, string target, uint flags1, uint flags2, out IntPtr code, out IntPtr errMsgs);
    // ID3DBlob vtable：0 QueryInterface / 1 AddRef / 2 Release / 3 GetBufferPointer / 4 GetBufferSize
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate IntPtr FnBlobPtr(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnBlobRelease(IntPtr self);

    static byte[] CompileShader(string src, string entry, string target)
    {
        byte[] utf8 = Encoding.UTF8.GetBytes(src);
        IntPtr code = IntPtr.Zero, err = IntPtr.Zero;
        // flags1 = 0x8000 (D3DCOMPILE_OPTIMIZATION_LEVEL3)，flags2 = 0
        int hr = D3DCompile(utf8, new IntPtr(utf8.Length), "nvenc-hdr", IntPtr.Zero, IntPtr.Zero,
            entry, target, 0x8000u, 0u, out code, out err);
        string errText = null;
        if (err != IntPtr.Zero)
        {
            try { byte[] eb = BlobBytes(err); if (eb.Length > 0) errText = Encoding.UTF8.GetString(eb).Trim(); } catch { }
            BlobRelease(err);
        }
        if (hr != 0 || code == IntPtr.Zero)
        {
            if (code != IntPtr.Zero) BlobRelease(code);
            throw new Exception("D3DCompile(" + entry + "/" + target + ") hr=0x" + hr.ToString("x8")
                + (string.IsNullOrEmpty(errText) ? "" : " " + errText));
        }
        byte[] bc = BlobBytes(code);
        BlobRelease(code);
        return bc;
    }

    static byte[] BlobBytes(IntPtr blob)
    {
        IntPtr vt = Marshal.ReadIntPtr(blob);
        var getPtr = (FnBlobPtr)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vt, 3 * IntPtr.Size), typeof(FnBlobPtr));
        var getSize = (FnBlobPtr)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vt, 4 * IntPtr.Size), typeof(FnBlobPtr));
        IntPtr p = getPtr(blob);
        int len = getSize(blob).ToInt32();
        var b = new byte[len];
        Marshal.Copy(p, b, 0, len);
        return b;
    }

    static void BlobRelease(IntPtr blob)
    {
        try
        {
            IntPtr vt = Marshal.ReadIntPtr(blob);
            var rel = (FnBlobRelease)Marshal.GetDelegateForFunctionPointer(Marshal.ReadIntPtr(vt, 2 * IntPtr.Size), typeof(FnBlobRelease));
            rel(blob);
        }
        catch { }
    }

    // 软肩：x<=knee 原样；x>knee 压进 (knee,1) 且**永不裁白**。
    // 注意 exp 的参数必须 clamp 到 ≥0，否则 x<knee 时 exp(+大) = inf，inf*0 会变 NaN（整屏黑/花的经典坑）。
    const string TM_HLSL = @"
Texture2D<float4> Src : register(t0);
SamplerState Smp : register(s0);
cbuffer Params : register(b0) { float Knee; float SdrWhite; float2 Pad; };

struct VToP { float4 pos : SV_Position; float2 uv : TEXCOORD0; };

VToP vs_main(uint id : SV_VertexID)
{
    VToP o;
    float2 uv = float2((id << 1) & 2, id & 2);          // 全屏三角 (0,0)(2,0)(0,2)
    o.pos = float4(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, 0.0, 1.0);
    o.uv = uv;
    return o;
}

float3 softShoulder(float3 x)
{
    float3 d = max(x - Knee, 0.0) / (1.0 - Knee);
    float3 v = Knee + (1.0 - Knee) * (1.0 - exp(-d));
    float3 t = x > Knee ? float3(1.0, 1.0, 1.0) : float3(0.0, 0.0, 0.0);
    return lerp(x, v, t);
}

float3 linearToSrgb(float3 c)
{
    c = saturate(c);
    float3 lo = 12.92 * c;
    float3 hi = 1.055 * pow(c, 1.0 / 2.4) - 0.055;
    float3 t = c <= 0.0031308 ? float3(0.0, 0.0, 0.0) : float3(1.0, 1.0, 1.0);
    return lerp(lo, hi, t);
}

float4 ps_main(VToP i) : SV_Target
{
    // 归一化：scRGB 里 1.0 = 80 nits，而 SDR 内容在 HDR 桌面上是被 SDR 白点放大的
    // （本机 240 nits ⇒ SDR 白 = 3.0）。先除以 SdrWhite 让 1.0 = SDR 白点，
    // 软肩的 Knee 才是「相对 SDR 白」的比例；不除则整屏提亮 3 倍、文字发灰。
    float white = SdrWhite > 0.0 ? SdrWhite : 1.0;
    float3 lin = max(Src.SampleLevel(Smp, i.uv, 0).rgb, 0.0) / white;
    return float4(linearToSrgb(softShoulder(lin)), 1.0);
}
";

    static bool InitShared()
    {
        try
        {
            vdev = dev.QueryInterface<SharpDX.Direct3D11.VideoDevice>();
            vctx = dev.ImmediateContext.QueryInterface<SharpDX.Direct3D11.VideoContext>();
            return true;
        }
        catch (Exception ex) { Console.WriteLine("videoproc init failed: " + ex.Message); return false; }
    }

    static bool LoadNvenc()
    {
        hLib = LoadLibrary("nvEncodeAPI64.dll");
        if (hLib == IntPtr.Zero) { Console.WriteLine("FAIL: 加载 nvEncodeAPI64.dll"); return false; }
        IntPtr create = GetProcAddress(hLib, "NvEncodeAPICreateInstance");
        if (create == IntPtr.Zero) { Console.WriteLine("FAIL: 找不到 NvEncodeAPICreateInstance"); return false; }
        FnTableBase = (s_args != null && s_args.Length > 8 && s_args[8] == "t4") ? 4 : 8; listPtr = Marshal.AllocHGlobal(4096);
        Zero(listPtr, 4096);
        Marshal.WriteInt32(listPtr, 0, unchecked((int)SV(2)));
        var fnCreate = (FnCreateInstance)Marshal.GetDelegateForFunctionPointer(create, typeof(FnCreateInstance));
        int rc = fnCreate(listPtr);
        if (rc != NV_ENC_SUCCESS) { Console.WriteLine("FAIL: NvEncodeAPICreateInstance rc=" + rc); return false; }
        fOpenEx = (FnOpenEx)GetFn(29, typeof(FnOpenEx));
        fInit = (FnInit)GetFn(11, typeof(FnInit));
        fPreset = (FnPreset)GetFn(10, typeof(FnPreset));
        try { fPresetEx = (FnPresetEx)GetFn(39, typeof(FnPresetEx)); } catch { fPresetEx = null; }
        fCreateBs = (FnCreateBs)GetFn(14, typeof(FnCreateBs));
        fEncode = (FnEncode)GetFn(16, typeof(FnEncode));
        fLockBs = (FnLockBs)GetFn(17, typeof(FnLockBs));
        fUnlockBs = (FnUnlockBs)GetFn(18, typeof(FnUnlockBs));
        fRegisterRes = (FnRegisterRes)GetFn(30, typeof(FnRegisterRes));
        fReconfig = (FnReconfig)GetFn(32, typeof(FnReconfig));
        fMapRes = (FnMapRes)GetFn(25, typeof(FnMapRes));
        fUnmapRes = (FnUnmapRes)GetFn(26, typeof(FnUnmapRes));
        fPresetCount = (FnPresetCount)GetFn(8, typeof(FnPresetCount));
        fPresetGuids = (FnPresetGuids)GetFn(9, typeof(FnPresetGuids));
        fDestroy = (FnDestroy)GetFn(27, typeof(FnDestroy));
        fLastError = (FnLastError)GetFn(37, typeof(FnLastError));
        Console.WriteLine("nvenc api ok (fn list wired, base=" + FnTableBase + ")");
        return true;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnCreateInstance(IntPtr fnList);
    static int FnTableBase = 8;
    static Delegate GetFn(int index, Type t)
    {
        IntPtr p = Marshal.ReadIntPtr(listPtr, FnTableBase + 8 * index);
        if (p == IntPtr.Zero) throw new Exception("NVENC 函数表第 " + index + " 项为空");
        return Marshal.GetDelegateForFunctionPointer(p, t);
    }

    // =====================================================================
    //  Main
    // =====================================================================
    static int Main(string[] args)
    {
        s_args = args;
        // 2026-11-27【日志编码】：stderr 一律 UTF-8（同 mf-dual.cs 的同类修复）。
        // node 按 UTF-8 解 stderr，.NET 默认按系统代码页(936)写 → `[native] 自定义 NV_ENC_CONFIG…`
        // 这类关键行在服务端日志里是乱码。**只包 stderr**：stdout 的二进制帧协议不动。
        try { Console.SetError(new System.IO.StreamWriter(Console.OpenStandardError(), new System.Text.UTF8Encoding(false)) { AutoFlush = true }); } catch { }
        // 2026-11-21：--probe 只枚举适配器、输出一行 JSON，不抓屏、不建会话。
        // 必须在 Console.SetOut(Console.Error) 之前返回 —— 它要往真正的 stdout 写。
        // DPI 感知要在探测**之前**设：不设的话 DesktopBounds 会被 DPI 虚拟化（实测 2560x1600 报成 1707x1067）。
        forceNonNvidia = HasArg("--force-nonNvidia")
            // 仅测试钩子：让 --probe 在"这台机器其实有 NVIDIA 驱动桌面"的情况下也报混合显卡，
            // 用来验证服务端的后端分流（生产环境永远不设这个环境变量）。
            || Environment.GetEnvironmentVariable("PA_PROBE_FORCE_NON_NVIDIA") == "1";
        try { SetProcessDpiAwarenessContext(DPI_PER_MONITOR_V2); } catch { }
        if (HasArg("--probe")) return ProbeMode();
        // 参数：0=out(ws) 1=w1 2=h1 3=seconds 4=fps1 5=kbps1 6=codec 7=rc 8=ws  [9=dual 10=w2 11=h2 12=fps2 13=kbps2]
        int w1 = args.Length > 1 ? int.Parse(args[1]) : 1920;
        int h1 = args.Length > 2 ? int.Parse(args[2]) : 1200;
        double seconds = args.Length > 3 ? double.Parse(args[3]) : 5;
        int fps1 = args.Length > 4 ? int.Parse(args[4]) : 60;
        int kbps1 = args.Length > 5 ? int.Parse(args[5]) : 20000;
        codecName = args.Length > 6 ? args[6].ToLowerInvariant() : "hevc";
        bool cbr = args.Length > 7 && args[7].ToLowerInvariant() == "cbr";
        wsMode = args.Length > 8 && args[8] == "ws";
        dualMode = args.Length > 9 && args[9] == "dual";
        // 2026-11-24：参数错位保护 —— 如果 args[10] 是 --xxx（附加参数被插到位置参数中间），
        // 就别按 dual 解析（否则 int.Parse 抛异常 → 进程退出 → HEVC/H.264 都起不来）。
        if (dualMode && args.Length > 10 && args[10] != null && args[10].StartsWith("--")) dualMode = false;        // 2026-11-24：--vbv-bits N / --vbv-bits=N（单帧上限，单位 bit；只缩小 VBV）
        for (int ai = 0; ai < args.Length; ai++)
        {
            string a = args[ai] == null ? "" : args[ai];
            if (a == "--vbv-bits" && ai + 1 < args.Length)
            {
                int vv; if (int.TryParse(args[ai + 1], out vv) && vv > 0) vbvOverrideBits = vv;
            }
            else if (a.StartsWith("--vbv-bits="))
            {
                int vv; if (int.TryParse(a.Substring(11), out vv) && vv > 0) vbvOverrideBits = vv;
            }
            else if (a == "--intra-refresh" && ai + 1 < args.Length)
            {
                int vv; if (int.TryParse(args[ai + 1], out vv) && vv > 0) intraRefreshMs = vv;
            }
            else if (a.StartsWith("--intra-refresh="))
            {
                int vv; if (int.TryParse(a.Substring(16), out vv) && vv > 0) intraRefreshMs = vv;
            }
        }

        try { timeBeginPeriod(1); } catch { }
        // 2026-11-29：媒体优先级（进程 AboveNormal / 关电源节流 / 主线程 MMCSS）。失败静默，只留一行日志。
        try { Console.Error.WriteLine("[prio] " + MediaBoost()); } catch { }
        // stdout 只放二进制协议，日志走 stderr；**用显式 UTF-8 写入器**（Console.SetOut(Console.Error) 会
        // 继承 Console.Out 的 GBK 编码器 → 服务端日志里中文全成乱码。2026-11-27 审计修）。
        try { Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardError(), new System.Text.UTF8Encoding(false)) { AutoFlush = true }); } catch { }
        // （DPI 感知已在 Main 开头设过；这里不再重复。）

        // 2026-11-21：失败必须带**可区分**的退出码 —— 服务端靠它决定"换后端"还是"重试"。
        if (!InitDxgi()) { Console.Error.WriteLine("FAIL: dxgi"); return ExitNoDesktopOrMismatch(); }
        if (!InitShared()) { Console.Error.WriteLine("FAIL: videoproc"); return EXIT_ENC_FAIL; }
        if (!LoadNvenc()) return EXIT_ENC_FAIL;

        var encs = new List<Enc>();
        // 2026-11-19：源裁剪矩形用**具名参数** --crop=L,T,W,H（缺省/0 = 不裁，保持老行为）。
        // 用具名而不是位置参数，是因为两路（dual）会改变参数个数，位置会错位。
        foreach (var a in args)
        {
            if (a == null || !a.StartsWith("--crop=")) continue;
            try
            {
                var p15 = a.Substring(7).Split(',');
                if (p15.Length == 4)
                {
                    cropX = int.Parse(p15[0]); cropY = int.Parse(p15[1]);
                    cropW = int.Parse(p15[2]); cropH = int.Parse(p15[3]);
                }
            }
            catch { cropW = 0; cropH = 0; }
        }
        // 2026-11-17（第二路改 H.264）：每路各自一个 codec。主路跟 argv[6]，第二路可选 argv[14]（默认 hevc，
        // 保持老行为；服务端需要"给吃不动 HEVC 的设备一条高清路"时才传 h264）。
        var e1 = new Enc { idx = 1, outW = w1, outH = h1, fps = fps1, kbps = kbps1, cbr = cbr, codec = codecName, logVerbose = true };
        encs.Add(e1);
        if (dualMode)
        {
            int w2 = args.Length > 10 ? int.Parse(args[10]) : 1280;
            int h2 = args.Length > 11 ? int.Parse(args[11]) : 720;
            int fps2 = args.Length > 12 ? int.Parse(args[12]) : 30;
            int kbps2 = args.Length > 13 ? int.Parse(args[13]) : 8000;
            string codec2 = args.Length > 14 ? args[14].ToLowerInvariant() : "hevc";
            if (codec2 != "h264") codec2 = "hevc";
            encs.Add(new Enc { idx = 2, outW = w2, outH = h2, fps = fps2, kbps = kbps2, cbr = cbr, codec = codec2, logVerbose = false });
        }

        // 2026-11-19：**第二路初始化失败不许拖垮主路**。
        // 之前任意一路失败就 return（进程退出）→ 服务端重试几次后整体回落 ffmpeg，主路黑屏几秒。
        // 现在：流 2 失败只放弃第二路（主路照常出画面），流 1 失败才退出。
        for (int i = 0; i < encs.Count; i++)
        {
            var e = encs[i];
            if (!e.Init())
            {
                if (e.idx == 2 && encs.Count > 1)
                {
                    Console.Error.WriteLine("FAIL: init stream 2（" + e.codec + "）→ 放弃第二路，主路继续");
                    encs.RemoveAt(i);
                    dualMode = false;
                    break;
                }
                Console.Error.WriteLine("FAIL: init stream " + e.idx);
                return EXIT_ENC_FAIL;
            }
        }
        StartControlReader(encs);
        Console.Error.WriteLine("encoder ready: " + (dualMode ? "dual " + encs[0].outW + "x" + encs[0].outH + "@" + encs[0].fps + " + " + encs[1].outW + "x" + encs[1].outH + "@" + encs[1].fps : "single " + encs[0].outW + "x" + encs[0].outH + "@" + encs[0].fps));

        var sw = Stopwatch.StartNew();
        var proc = Process.GetCurrentProcess();
        var cpu0 = proc.TotalProcessorTime;
        bool haveScaled = false;
        // 2026-11-17：节拍改成每圈重算 —— 热更新 fps 之后（例如 120→90）采集循环必须跟着变，
        // 否则从 30 升到 120 时会被固定成 30fps 的旧节拍卡住。
        int baseInterval = Math.Max(1, 1000 / Math.Max(1, encs[0].fps));
        var statsOn = Environment.GetEnvironmentVariable("NVENC_STATS") == "1";
        // 2026-11-22 深夜（D：延迟分段埋点）：grab（抓帧完成）/enc（编码+发送）的 EMA，每 120 帧打一行。
        // 目的：把"采集→编码"这一段从端到端 80ms 里拆出来（客户端已上报 到达→上屏 3~6ms、RTT 14ms）。
        double[] latGrabEma = new double[4];
        double[] latEncEma = new double[4];
        long[] latN = new long[4];

        while (sw.Elapsed.TotalSeconds < seconds)
        {
            long loopStart = sw.ElapsedMilliseconds;
            long loopStartTicks = sw.Elapsed.Ticks;
            // 两路 fps 可能不同：取**最快那一路**的间隔当采集节拍（多醒几次不花钱，少醒了会掉帧）
            {
                int bi = int.MaxValue;
                foreach (var e in encs) { int iv = Math.Max(1, 1000 / Math.Max(1, e.fps)); if (iv < bi) bi = iv; }
                if (bi != int.MaxValue) baseInterval = bi;
            }

            // 0) 2026-11-21 HDR 的两件"圈首"维护：
            //   ① 上一帧转换失败过 → 立刻回退 SDR（hdrBroken 置位后 CreateDup 只走老路）；
            //   ② 每 2 秒复查色彩空间：用户在系统里开/关 HDR 时，DXGI 不保证给我们 ACCESS_LOST。
            if (dupRebuildPending)
            {
                dupRebuildPending = false;
                hdrBroken = true;
                Console.Error.WriteLine("[hdr] 转换失败 → 回退老 8bit 路径（重建 duplication）");
                if (RebuildDup()) lastGoodFrameAt = Environment.TickCount;
            }
            HdrCheckColorSpace();

            // 1) 采集（一次）
            SharpDX.DXGI.Resource res = null;
            SharpDX.Direct3D11.Texture2D tex = null;
            bool got = false;
            try
            {
                SharpDX.DXGI.OutputDuplicateFrameInformation fi;
                var hr = dup.TryAcquireNextFrame(0, out fi, out res);
                if (hr.Code == SharpDX.DXGI.ResultCode.AccessLost.Code)
                {
                    // 2026-11-20：桌面复制失效（独占全屏 / 改分辨率 / UAC / 锁屏 / 切显卡）后重建，
                    // 不重启整个编码器 —— 原来这里只认 WaitTimeout，失效后会一直重编旧帧（画面冻结）
                    // 直到看门狗重启编码器，用户感觉"卡了好一会儿"。
                    RebuildDup();
                }
                else if (!hr.Failure && hr.Code != SharpDX.DXGI.ResultCode.WaitTimeout.Code)
                {
                    tex = res.QueryInterface<SharpDX.Direct3D11.Texture2D>();
                    got = true; lastGoodFrameAt = Environment.TickCount;
                }
            }
            catch (SharpDX.SharpDXException sx)
            {
                if (sx.ResultCode.Code == SharpDX.DXGI.ResultCode.AccessLost.Code) RebuildDup();
                else Console.Error.WriteLine("grab err: " + sx.Message);
            }
            catch (Exception ex) { Console.Error.WriteLine("grab err: " + ex.Message); }
            long latGrabTicks = sw.Elapsed.Ticks;

            // 2026-11-20【无帧看门狗】：显示器休眠 / 锁屏 / 独占全屏 / 换显卡时，
            // TryAcquireNextFrame 会永远返回 WAIT_TIMEOUT（不是 ACCESS_LOST），于是我们一直重编上一帧：
            // 客户端看到冻结，进程却活着、字节照流 —— 服务端"无字节才重启"的看门狗永远不会触发
            // （实测显示器休眠后冻结 90 秒不自愈）。这里自己判：连续 3 秒没真抓到新帧就重建，最多 2 秒一次。
            if (!got && lastGoodFrameAt != 0 && (Environment.TickCount - lastGoodFrameAt) > 3000)
            {
                if ((Environment.TickCount - lastStallRebuildAt) > 5000)
                {
                    lastStallRebuildAt = Environment.TickCount;
                    stallRebuilds++;
                    if (stallRebuilds <= 2 || (stallRebuilds % 10) == 1) Console.Error.WriteLine("no new frame for >3s -> rebuild dup (stall=" + stallRebuilds + ")");
                    if (RebuildDup()) lastGoodFrameAt = Environment.TickCount;
                }
            }

            try
            {
                // 2) 缩放（每路一次）
                if (got)
                {
                    // 2026-11-21 HDR：HDR 时先把 FP16 scRGB 转成常驻 BGRA8，再进原有 VideoProcessor 链路。
                    // ⚠ 转换结果**不能**赋回 tex：tex 在 finally 里会被 Dispose，FP16 抓帧资源会泄漏；
                    //    而且 VideoProcessor 实测不接受 FP16 输入（CreateVideoProcessorInputView 直接 E_INVALIDARG），
                    //    所以转换失败时这一帧宁可不出（got=false），也绝不能把 FP16 递给 Scale。
                    var srcTex = tex;
                    if (srcHdr)
                    {
                        srcTex = TonemapToSdr(tex);
                        if (srcTex == null) { got = false; dupRebuildPending = true; }
                    }
                    if (got)
                    {
                        foreach (var e in encs) e.Scale(srcTex);
                        try { dev.ImmediateContext.Flush(); } catch { }   // 让 GPU 把 VP 结果写完，NVENC 才拿得到
                        haveScaled = true;
                    }
                }

                // 3) 编码（CFR：没新帧就把上一帧纹理再编一次）
                if (haveScaled)
                {
                    long nowMs = sw.ElapsedMilliseconds;
                    foreach (var e in encs)
                    {
                        // 每路按自己的 fps 出帧（流 2 常常是 30fps，不能跟着流 1 的 60fps 编）
                        // 2026-11-17（体检修复）：暂停必须等这条流**至少编出一帧**之后再生效 ——
                        // 两条流都没出齐参数集时，合并 init 发不出去，客户端会一帧都收不到。
                        if (e.paused && e.frames > 0) continue;
                        int intervalE = Math.Max(1, 1000 / Math.Max(1, e.fps));
                        // 只按自己的节奏出帧（累计节拍，快慢圈自动补）。
                        if (e.nextDueAt == 0) e.nextDueAt = nowMs;
                        bool dueE = nowMs >= (e.nextDueAt - 1);
                        if (!dueE) continue;
                        e.nextDueAt = Math.Max(e.nextDueAt + intervalE, nowMs);
                        e.lastEncodeAt = nowMs;
                        // 2026-11-17：时间戳用**真实时刻**（µs），不再用 frames*1e6/fps。
                        // 后者有两个毛病：① 实际出帧节奏与名义 fps 差 1% 时，媒体时钟就越漂越远
                        // （实测比值 1.01，播放端按时间戳算帧时长 → 久了就会积压/丢帧）；
                        // ② fps 热更新会让同一个 frames 算出跳变的时间戳。
                        // 用真实经过时间：单调、和墙钟完全一致、fps 怎么变都连续。
                        // 32 位回绕（71 分钟一次）由客户端展开处理（见 page.mjs 的 tsUnwrapped）。
                        long ts = sw.Elapsed.Ticks / 10;
                        // 2026-11-17：周期关键帧从 fps/2（0.5 秒）改成 fps*GOP_SEC（2 秒）。
                        // 0.5 秒一个 IDR 让关键帧吃掉了 54% 的带宽（实测每个 ~1011KB），
                        // 是"又顺又卡"和"小范围花屏"的主因。按需关键帧（forceKeyNext）不变。
                        // 2026-11-17：周期关键帧从 fps/2（0.5 秒）改成 fps*GOP_SEC（2 秒）。
                // 2026-11-29：开了 intra-refresh 就**不再**周期插真 IDR —— 那正是"每 2 秒重影一下"的来源；
                // 只保留按需强制（forceKeyNext：新观众/丢包恢复/最小化/切档）。
                bool forceIdr = e.forceKeyNext || (intraRefreshMs <= 0 && e.frames % Math.Max(1, e.fps * GOP_SEC) == 0);
                        if (e.forceKeyNext) e.forceKeyNext = false;
                        long latE0 = sw.Elapsed.Ticks;
                        byte[] annexb = e.Encode(forceIdr, ts);
                        if (annexb != null) EmitFrame(e, annexb, ts);
                        long latE1 = sw.Elapsed.Ticks;
                        int latIdx = Math.Min(3, Math.Max(0, e.idx));
                        double latGrabMs = (latGrabTicks - loopStartTicks) / 10000.0;   // loopStart→抓帧完成
                        double latEncMs = (latE1 - latE0) / 10000.0;                     // 编码+发送
                        latN[latIdx]++;
                        latGrabEma[latIdx] = latGrabEma[latIdx] * 0.95 + latGrabMs * 0.05;
                        latEncEma[latIdx] = latEncEma[latIdx] * 0.95 + latEncMs * 0.05;
                        if (latN[latIdx] % 120 == 0)
                        {
                            Console.Error.WriteLine("[lat] s" + e.idx + " grab=" + latGrabEma[latIdx].ToString("F1") + "ms enc=" + latEncEma[latIdx].ToString("F1") + "ms");
                        }
                    }
                    // 双路：两条流都拿到参数集后，发一次合并 init。
                    // 2026-11-19：H.264 没有 VPS（参数集只有 SPS/PPS），不能再要求 vps != null，
                    // 否则第二路编 H.264 时合并 init 永远发不出去 → 客户端连 init 都拿不到 → 看门狗重启。
                    if (dualMode && !initAllSent && encs.TrueForAll(x => x.sps != null && x.pps != null && (x.codec == "h264" || x.vps != null)))
                    {
                        EmitDualInit(encs);
                        initAllSent = true;
                        Console.Error.WriteLine("dual init 已发送（" + encs[0].outW + "x" + encs[0].outH + " + " + encs[1].outW + "x" + encs[1].outH + "）");
                    }
                    
                }
            }
            finally
            {
                if (tex != null) { try { tex.Dispose(); } catch { } }
                if (res != null) { try { res.Dispose(); } catch { } }
                try { dup.ReleaseFrame(); } catch { }
            }

            // 4) 节拍：按主流的 fps 对齐（Sleep 粒度已由 timeBeginPeriod(1) 压到 1ms）
            long spent = sw.ElapsedMilliseconds - loopStart;
            int sleep = (int)(baseInterval - spent);
            if (sleep > 0) System.Threading.Thread.Sleep(sleep);

            if (statsOn && sw.ElapsedMilliseconds % 2000 < baseInterval)
            {
                var cpu = Process.GetCurrentProcess().TotalProcessorTime - cpu0;
                Console.Error.WriteLine("STATS t=" + (sw.ElapsedMilliseconds / 1000) + "s cpu=" + cpu.TotalSeconds.ToString("F2")
                    + "s " + string.Join(" | ", encs.ConvertAll(x => ("s" + x.idx + " " + x.outW + "x" + x.outH + " frames=" + x.frames + " keys=" + x.keys + " MB=" + (x.bytes / 1048576.0).ToString("F1"))).ToArray()));
            }
        }

        foreach (var e in encs)
        {
            Console.Error.WriteLine("[s" + e.idx + "] " + e.outW + "x" + e.outH + " frames=" + e.frames + " bytes=" + e.bytes);
            try { if (e.session != IntPtr.Zero && fDestroy != null) fDestroy(e.session); } catch { }
        }
        Console.Error.WriteLine("PASS: 编码结束");
        return 0;
    }

    static void Zero(IntPtr p, int n)
    {        byte[] z = new byte[n];
        Marshal.Copy(z, 0, p, n);
    }

    // VBV 缓冲（单位 bit）。原来是 2 秒（kbps*1000*2），太大：RC 允许单帧一次吐 2 秒的预算，
    // 于是每个 IDR 长到 ~1MB，在 TCP 上等于"每 0.5 秒卡 100~200ms"。
    // 250ms 既能吸收场景切换，又能把单帧最大体积压回 1/8。
    static int VbvBits(int kbps)
    {
        int v = (int)(kbps * 1000L / VBV_DIV);
        if (v < 200000) v = 200000;                 // 下限 200kbit，避免极低码率下 VBV 太小
        // 2026-11-24【单帧上限】：服务端按"发送队列 + 平均帧字节"算出单帧上限（--vbv-bits N，单位 bit），
        // 只**缩小** VBV。全屏/最小化这类整屏变化会吐巨帧，在中继/弱网上能一帧堵满队列。
        if (vbvOverrideBits > 0 && v > vbvOverrideBits) v = vbvOverrideBits;
        if (v < 200000) v = 200000;
        return v;
    }

    static void Copy(IntPtr src, IntPtr dst, int n)
    {
        byte[] t = new byte[n];
        Marshal.Copy(src, t, 0, n);
        Marshal.Copy(t, 0, dst, n);
    }
}
