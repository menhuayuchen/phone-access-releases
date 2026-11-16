// nvenc.cs —— 阶段 2 / N1 后半：DXGI 抓帧 → GPU 缩放成 NV12 → **NVENC 直接编码** → Annex-B 输出。
//
// 这是"自编原生编码"的核心：整条链路一帧都不落地（纹理在显存里从 VideoProcessor 交到 NVENC），
// CPU 只负责提交与取码流。相比现在 ffmpeg 的 hwdownload+bgra+scale 路径（生产实测 5.96 核），
// 目标是 < 1 核，并且后续可以用 nvEncReconfigureEncoder 做到换档不断流。
//
// 编译（x64 + /unsafe，引用 SharpDX 四件套）：
//   csc /nologo /target:exe /platform:x64 /unsafe /optimize+ /out:nvenc.exe ^
//       /r:SharpDX.dll /r:SharpDX.DXGI.dll /r:SharpDX.Direct3D11.dll /r:SharpDX.Mathematics.dll nvenc.cs
//
// 用法：
//   nvenc.exe <out.hevc> <outW> <outH> <seconds> [fps] [kbps] [hevc|h264] [vbr|cbr]
//
// 判定：
//   1) 控制台出现 "nvenc session ok"、"first keyframe N bytes"；
//   2) 产物能被 ffmpeg 解析：ffmpeg -f hevc -i out.hevc -f null -（或 -c copy 转 mp4）；
//   3) 整进程 CPU 明显低于 5.96 核。
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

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

    static Guid GUID_CODEC_HEVC = new Guid("790cdc88-4522-4d7b-9425-bda9975f7603");
    static Guid GUID_PROFILE_HEVC_MAIN = new Guid("b514c39a-b55b-40fa-878f-f1253b4dfdec");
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
    // 2026-11-17：API 11 里 nvEncGetEncodePresetConfigEx 位置不确定，先退化用非 Ex 版本（索引 10，固定 4 参数）
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPreset(IntPtr session, ref Guid codec, ref Guid preset, IntPtr presetCfg);
    // 2026-11-17（关键）：NVENC 的 GUID 参数是**按值**传的（16 字节 = 两个 8 字节槽），
    // 而 .NET 对 >8 字节的结构体默认按指针传 —— 所以必须拆成两个 long 才能对齐原生 ABI。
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

    // ---------- DXGI + VideoProcessor ----------
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)] static extern IntPtr CreateEvent(IntPtr sec, bool manual, bool init, string name);
    [DllImport("kernel32.dll")] static extern bool SetEvent(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool ResetEvent(IntPtr h);
    [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);
    // 2026-11-17（关键性能修复）：Windows 默认计时器粒度 15.6ms —— Thread.Sleep(6) 实际睡 ~15ms，
    // 120fps 目标只能跑到 65fps。timeBeginPeriod(1) 把粒度降到 1ms。
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] static extern uint timeEndPeriod(uint ms);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    static readonly IntPtr DPI_PER_MONITOR_V2 = new IntPtr(-4);

    static SharpDX.Direct3D11.Device dev;
    static SharpDX.DXGI.OutputDuplication dup;
    static SharpDX.Direct3D11.VideoDevice vdev;
    static SharpDX.Direct3D11.VideoContext vctx;
    static SharpDX.Direct3D11.VideoProcessorEnumerator venum;
    static SharpDX.Direct3D11.VideoProcessor vproc;
    static SharpDX.Direct3D11.Texture2D nv12Tex;
    static int srcW, srcH, outW, outH;

    static string[] s_args;
    static IntPtr session = IntPtr.Zero;
    static IntPtr bsBuf = IntPtr.Zero;
    static bool printedHex = false;
    static string codecName = "hevc";

    static void Main(string[] args)
    {
        string outPath = args.Length > 0 ? args[0] : "out.hevc";
        outW = args.Length > 1 ? int.Parse(args[1]) : 1920;
        outH = args.Length > 2 ? int.Parse(args[2]) : 1200;
        double seconds = args.Length > 3 ? double.Parse(args[3]) : 5;
        int fps = args.Length > 4 ? int.Parse(args[4]) : 60;
        int kbps = args.Length > 5 ? int.Parse(args[5]) : 20000;
        codecName = args.Length > 6 ? args[6].ToLowerInvariant() : "hevc";
        wsMode = args.Length > 8 && args[8] == "ws";
        bool cbr = args.Length > 7 && args[7].ToLowerInvariant() == "cbr";

        s_args = args;
        try { timeBeginPeriod(1); } catch { }
        if (wsMode) { try { Console.SetOut(Console.Error); } catch { } }   // ws 模式下 stdout 只放二进制协议，日志全部走 stderr
        else { try { Console.SetOut(new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true }); } catch { } }
        try { SetProcessDpiAwarenessContext(DPI_PER_MONITOR_V2); } catch { }

        if (!InitDxgi()) { Console.WriteLine("FAIL: dxgi"); return; }
        if (!InitVideoProcessor()) { Console.WriteLine("FAIL: videoproc"); return; }
        if (!LoadNvenc()) { return; }
        if (!OpenSession()) { return; }
        if (!InitEncoder(fps, kbps, cbr)) { return; }

        long frames = 0, bytes = 0, keyBytes = 0;
        long lastEncAt = 0;
        int _statTick = 0;
        bool statsOn = (Environment.GetEnvironmentVariable("NVENC_STATS") == "1");
        int gop = Math.Max(1, fps / 2);
        var sw = Stopwatch.StartNew();
        var proc = Process.GetCurrentProcess();
        var cpu0 = proc.TotalProcessorTime;
        int intervalMs = Math.Max(1, 1000 / Math.Max(1, fps));

        using (var fs = new FileStream(wsMode ? System.IO.Path.Combine(System.IO.Path.GetTempPath(), "nvenc-ws.tmp") : outPath, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20))
        {
            while (sw.Elapsed.TotalSeconds < seconds)
            {
                long t0 = sw.ElapsedMilliseconds;
                bool got;
                if (s_args != null && s_args.Length > 8 && s_args[8].StartsWith("tun")) { try { dev.ImmediateContext.Flush(); } catch { } got = true; }   // 隔离测试：不经过 VideoProcessor，直接编一块空纹理
                else { try { got = GrabAndScale(); } catch (Exception ex) { Console.WriteLine("grab err: " + ex.Message); got = false; } }
                // 2026-11-17（CFR 补帧）：DXGI 桌面复制只在画面变化时出帧 —— 静止桌面时会掉到 3~4fps，
                // 手机上看着像卡住（ffmpeg 路径靠 -r 做 CFR 补帧，没有这个问题）。
                // 这里在"这一拍没新帧"时把**上一帧纹理**再编一次：CPU/GPU 成本极低，但节奏保持恒定。
                if (!got)
                {
                    long sinceLast = sw.ElapsedMilliseconds - lastEncAt;
                    if (sinceLast >= intervalMs - 1 && nv12Tex != null && frames > 0) got = true;
                }
                if (got)
                {
                    lastEncAt = sw.ElapsedMilliseconds;
                    bool forceIdr = forceKeyNext || (frames % gop) == 0;
                    if (forceKeyNext) forceKeyNext = false;
                    long ts = frames * (1000000L / Math.Max(1, fps));
                    int n = EncodeOne(forceIdr, frames, ts, fs);
                    if (n > 0)
                    {
                        bytes += n;
                        if (forceIdr && frames == 0) { keyBytes = n; Console.WriteLine("first keyframe " + n + " bytes"); }
                        frames++;
                    }
                }
                if (statsOn && ++_statTick % Math.Max(1, fps) == 0 && nMeas > 0)
                {
                    double tf = (double)System.Diagnostics.Stopwatch.Frequency;
                    Console.Error.WriteLine("STATS 平均 每帧: encode=" + (tEncode * 1000.0 / tf / nMeas).ToString("F2") + "ms wait=" + (tWait * 1000.0 / tf / nMeas).ToString("F2") + "ms lock=" + (tLock * 1000.0 / tf / nMeas).ToString("F2") + "ms  n=" + nMeas);
                    tEncode = tWait = tLock = 0; nMeas = 0;
                }
                int spent = (int)(sw.ElapsedMilliseconds - t0);
                if (spent < intervalMs) System.Threading.Thread.Sleep(intervalMs - spent);
            }
        }

        sw.Stop();
        proc.Refresh();
        double cpuSec = (proc.TotalProcessorTime - cpu0).TotalSeconds;
        double wall = sw.Elapsed.TotalSeconds;
        Console.WriteLine("RESULT frames=" + frames + " bytes=" + bytes + " key1=" + keyBytes
            + " wall=" + wall.ToString("F2") + "s cpu=" + cpuSec.ToString("F2") + "s cores=" + (cpuSec / Math.Max(0.001, wall)).ToString("F2")
            + " mbps=" + (bytes * 8.0 / Math.Max(0.001, wall) / 1e6).ToString("F2"));
        Console.WriteLine(frames > 0 && bytes > 0 ? "PASS: 零拷贝 NVENC 编码成功" : "FAIL: 没有产出码流");

        try { if (session != IntPtr.Zero && fDestroy != null) fDestroy(session); } catch { }
    }

    // ---------- 初始化 ----------
    static bool InitDxgi()
    {
        try
        {
            dev = new SharpDX.Direct3D11.Device(SharpDX.Direct3D.DriverType.Hardware, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
            using (var d = dev.QueryInterface<SharpDX.DXGI.Device>())
            using (var a = d.Adapter)
            using (var o = a.GetOutput(0))
            using (var o1 = o.QueryInterface<SharpDX.DXGI.Output1>())
            {
                dup = o1.DuplicateOutput(dev);
                var desc = o.Description;
                srcW = desc.DesktopBounds.Right - desc.DesktopBounds.Left;
                srcH = desc.DesktopBounds.Bottom - desc.DesktopBounds.Top;
            }
            Console.WriteLine("dxgi ok " + srcW + "x" + srcH);
            return true;
        }
        catch (Exception ex) { Console.WriteLine("dxgi init failed: " + ex.Message); return false; }
    }

    static bool InitVideoProcessor()
    {
        try
        {
            vdev = dev.QueryInterface<SharpDX.Direct3D11.VideoDevice>();
            vctx = dev.ImmediateContext.QueryInterface<SharpDX.Direct3D11.VideoContext>();
            var cd = new SharpDX.Direct3D11.VideoProcessorContentDescription
            {
                InputFrameFormat = SharpDX.Direct3D11.VideoFrameFormat.Progressive,
                InputWidth = srcW,
                InputHeight = srcH,
                OutputWidth = outW,
                OutputHeight = outH,
                Usage = SharpDX.Direct3D11.VideoUsage.PlaybackNormal
            };
            vdev.CreateVideoProcessorEnumerator(ref cd, out venum);
            vdev.CreateVideoProcessor(venum, 0, out vproc);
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
            Console.WriteLine("videoproc ok " + srcW + "x" + srcH + " -> " + outW + "x" + outH + " NV12");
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
        FnTableBase = (s_args != null && s_args.Length > 8 && s_args[8] == "t4") ? 4 : 8;        listPtr = Marshal.AllocHGlobal(4096);
        Zero(listPtr, 4096);
        Marshal.WriteInt32(listPtr, 0, unchecked((int)SV(2)));
        var fnCreate = (FnCreateInstance)Marshal.GetDelegateForFunctionPointer(create, typeof(FnCreateInstance));
        int rc = fnCreate(listPtr);
        if (rc != NV_ENC_SUCCESS) { Console.WriteLine("FAIL: NvEncodeAPICreateInstance rc=" + rc); return false; }
        // 函数表：offset 8 起，每个 8 字节。
        // 2026-11-17 校准（重要）：本机表实际有 **43 项**（0..42，43 起为 null）。按头文件顺序数一遍：
        //   0 OpenEncodeSession, 1..9 GetEncode*, 10 GetEncodePresetConfig, 11 InitializeEncoder,
        //   12 CreateInputBuffer, 13 DestroyInputBuffer, 14 CreateBitstreamBuffer, 15 DestroyBitstreamBuffer,
        //   16 EncodePicture, 17 LockBitstream, 18 UnlockBitstream, 19 LockInputBuffer, 20 UnlockInputBuffer,
        //   21 GetEncodeStats, 22 GetSequenceParams, 23/24 Register/UnregisterAsyncEvent, 25/26 Map/UnmapInputResource,
        //   27 DestroyEncoder, 28 InvalidateRefFrames, 29 OpenEncodeSessionEx, 30/31 Register/UnregisterResource,
        //   32 ReconfigureEncoder, 33 reserved1, 34 CreateMVBuffer, 35 DestroyMVBuffer, 36 RunMotionEstimationOnly,
        //   37 GetLastErrorString, 38 SetIOCudaStreams, 39 GetEncodePresetConfigEx, 40 GetSequenceParamEx,
        //   41 RestoreEncoderState, 42 LookaheadPicture
        // 之前的索引整体偏了 1（InitializeEncoder 写成 12 其实是 CreateInputBuffer），只有 OpenEx=29 恰好对。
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

    static int FnTableBase = 8;   // 2026-11-17：API 11 的表可能没有 version 后面那个 reserved 字段，两种都要试
    static Delegate GetFn(int index, Type t)
    {
        IntPtr p = Marshal.ReadIntPtr(listPtr, FnTableBase + 8 * index);
        if (p == IntPtr.Zero) throw new Exception("NVENC 函数表第 " + index + " 项为空");
        return Marshal.GetDelegateForFunctionPointer(p, t);
    }

    static bool OpenSession()
    {
        var p = Marshal.AllocHGlobal(2048);
        try
        {
            // 2026-11-17：先探一圈版本组合 —— 头文件是 ffnvcodec 13.0，但驱动侧接受的
            // (struct version, apiVersion) 组合不一定等于宏算出来的值，直接试出来最省时间。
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
                        Console.WriteLine("nvenc session ok (sv=0x" + sv.ToString("X8") + " api=" + av + ")");
                        return true;
                    }
                    Console.WriteLine("  try sv=0x" + sv.ToString("X8") + " api=" + av + " -> rc=" + rc);
                }
            }
            Console.WriteLine("FAIL: OpenEncodeSessionEx 所有版本组合都失败");
            return false;
        }
        finally { Marshal.FreeHGlobal(p); }
    }

    static uint VER_PRESET_CFG_USED;
    static bool InitEncoder(int fps, int kbps, bool cbr)
    {
        // 1) 取 preset（P1 + UltraLowLatency）配置，作为 NV_ENC_CONFIG 的基底
        IntPtr presetBuf = Marshal.AllocHGlobal(8192);
        IntPtr configBuf = Marshal.AllocHGlobal(8192);
        try
        {
            Zero(presetBuf, 8192);
            Marshal.WriteInt32(presetBuf, 0, unchecked((int)VER_PRESET_CFG));
            var codecGuid = codecName == "h264" ? new Guid("6bc82762-4e63-4ca4-aa85-1e50f321f6bf") : GUID_CODEC_HEVC;
            try
            {
                uint cnt = 0;
                int crc = fPresetCount(session, ref codecGuid, out cnt);
                Console.WriteLine("preset count rc=" + crc + " n=" + cnt);
                if (crc == 0 && cnt > 0 && cnt <= 32)
                {
                    byte[] arr = new byte[cnt * 16]; uint got = 0;
                    int grc = fPresetGuids(session, ref codecGuid, arr, cnt, out got);
                    Console.WriteLine("preset guids rc=" + grc + " got=" + got);
                    for (int i = 0; i < got; i++)
                    {
                        byte[] one = new byte[16];
                        Array.Copy(arr, i * 16, one, 0, 16);
                        Console.WriteLine("  preset[" + i + "]=" + new Guid(one));
                    }
                }
            }
            catch (Exception pe) { Console.WriteLine("preset 枚举失败: " + pe.Message); }
            var presetGuid = GUID_PRESET_P1;
            // 2026-11-17：本机 DLL 是 API 11，结构体版本号不一定等于 13.0 头里的宏值 —— 逐个试，
            // 第一个成功的就是这台机器认的版本（顺便把 tuningInfo 也从 ULL 往下试）。
            int rc = -1;
            uint okVer = 0; int okTuning = -1;
            int[] tunings = { NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY, 2, 1, 0 };
            for (int ver = 5; ver >= 1 && rc != 0; ver--)
            {
                foreach (bool hi in new[] { true, false })
                {
                    foreach (int tun in tunings)
                    {
                        Zero(presetBuf, 8192);
                        uint sv = NVENCAPI_VERSION | ((uint)ver << 16) | (0x7u << 28);
                        if (hi) sv |= (1u << 31);
                        Marshal.WriteInt32(presetBuf, 0, unchecked((int)sv));
                        rc = fPreset(session, ref codecGuid, ref presetGuid, presetBuf);
                        if (rc == NV_ENC_SUCCESS) { okVer = sv; okTuning = tun; goto presetOk; }
                    }
                }
            }
            presetOk:
            // 2026-11-17（绕路）：nvEncGetEncodePresetConfigEx 的 GUID 是**按值**传的，
            // 而 .NET 对 >8 字节结构体按指针传 → 各种版本都失败/崩溃。失败就自己构造 NV_ENC_CONFIG
            //（GUID 只作为结构体数据写入，不经过 ABI，所以没有传参问题）。
            if (rc != NV_ENC_SUCCESS) Console.WriteLine("preset 取配置失败 rc=" + rc + " → 改为自建配置");
            Console.WriteLine("preset cfg ok (sv=0x" + okVer.ToString("X8") + " tuning=" + okTuning + ")");
            int configSize = Marshal.SizeOf(typeof(ConfigHead));
            Console.WriteLine("preset cfg ok, ConfigHead size=" + configSize
                + " rcOffset=" + Marshal.OffsetOf(typeof(ConfigHead), "rcParams")
                + " rc.rateControlMode=" + Marshal.OffsetOf(typeof(RcParamsHead), "rateControlMode")
                + " rc.averageBitRate=" + Marshal.OffsetOf(typeof(RcParamsHead), "averageBitRate"));

            // 把 preset 里的 NV_ENC_CONFIG 拷到独立缓冲区（失败时自建一份最小可用配置）
            IntPtr srcCfg = IntPtr.Add(presetBuf, 8);   // NV_ENC_PRESET_CONFIG: version(4) + pad(4) + presetCfg
            if (rc == 0)
            {
                Copy(srcCfg, configBuf, 4096);
            }
            else
            {
                Zero(configBuf, 8192);
                int _offRc0 = (int)Marshal.OffsetOf(typeof(ConfigHead), "rcParams");
                int _offProf0 = (int)Marshal.OffsetOf(typeof(ConfigHead), "profileGUID");
                int _offRcVer = (int)Marshal.OffsetOf(typeof(RcParamsHead), "version");
                int _rcSize = Marshal.SizeOf(typeof(RcParamsHead));
                int _offCodec = _offRc0 + _rcSize;      // NV_ENC_CONFIG::encodeCodecConfig（union，hevcConfig 在偏移 0）
                Marshal.WriteInt32(configBuf, 0, unchecked((int)(NVENCAPI_VERSION | (9u << 16) | (0x7u << 28) | (1u << 31))));
                Marshal.Copy(GUID_PROFILE_HEVC_MAIN.ToByteArray(), 0, IntPtr.Add(configBuf, _offProf0), 16);
                Marshal.WriteInt32(configBuf, _offRc0 + _offRcVer, unchecked((int)(NVENCAPI_VERSION | (1u << 16) | (0x7u << 28))));
                // HEVC 编解码配置：level=153（5.1，与现网 hvc1.1.6.L153.90 一致），
                // 位域里 chromaFormatIDC=1（YUV420，bit9-10）+ repeatSPSPPS=1（bit7）。
                int _hv = _offCodec;
                Marshal.WriteInt32(configBuf, _hv + 0, 153);   // level
                Marshal.WriteInt32(configBuf, _hv + 4, 0);     // tier: main
                Marshal.WriteInt32(configBuf, _hv + 8, 0);     // minCUSize: autoselect
                Marshal.WriteInt32(configBuf, _hv + 12, 0);    // maxCUSize: autoselect
                Marshal.WriteInt32(configBuf, _hv + 16, (1 << 9) | (1 << 7));
                Console.WriteLine("自建 NV_ENC_CONFIG：rcOffset=" + _offRc0 + " rcSize=" + _rcSize
                    + " codecOffset=" + _offCodec + " profileOffset=" + _offProf0);
            }

            int offRc = (int)Marshal.OffsetOf(typeof(ConfigHead), "rcParams");
            int offRcm = (int)Marshal.OffsetOf(typeof(RcParamsHead), "rateControlMode");
            int offAvg = (int)Marshal.OffsetOf(typeof(RcParamsHead), "averageBitRate");
            int offMax = (int)Marshal.OffsetOf(typeof(RcParamsHead), "maxBitRate");
            int offVbv = (int)Marshal.OffsetOf(typeof(RcParamsHead), "vbvBufferSize");
            int offGop = (int)Marshal.OffsetOf(typeof(ConfigHead), "gopLength");
            int offFip = (int)Marshal.OffsetOf(typeof(ConfigHead), "frameIntervalP");

            Marshal.WriteInt32(configBuf, offGop, Math.Max(1, fps / 2));            // 0.5 秒一个 IDR
            Marshal.WriteInt32(configBuf, offFip, 1);                               // 无 B 帧
            Marshal.WriteInt32(configBuf, offRc + offRcm, cbr ? NV_ENC_PARAMS_RC_CBR : NV_ENC_PARAMS_RC_VBR);
            Marshal.WriteInt32(configBuf, offRc + offAvg, kbps * 1000);
            Marshal.WriteInt32(configBuf, offRc + offMax, (int)(kbps * 1000L * 3 / 2));
            Marshal.WriteInt32(configBuf, offRc + offVbv, (int)(kbps * 1000L * 2));

            // 2) NV_ENC_INITIALIZE_PARAMS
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
                    enableEncodeAsync = 1,   // 异步：EncodePicture 立即返回，用完成事件轮询（同步模式在 DX 互操作下会卡住）
                    enablePTD = 1,
                    encodeConfig = configBuf,
                    maxEncodeWidth = (uint)Math.Max(outW, 2560),   // 会话级上限留给未来 reconfigure
                    maxEncodeHeight = (uint)Math.Max(outH, 1600),
                    tuningInfo = (s_args != null && s_args.Length > 8 && s_args[8].StartsWith("tun")) ? int.Parse(s_args[8].Substring(3)) : NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                    bufferFormat = NV_ENC_BUFFER_FORMAT_NV12
                };
                Marshal.StructureToPtr(ih, initBuf, false);
                int rc2 = fInit(session, initBuf);
                if (rc2 != NV_ENC_SUCCESS) { Console.WriteLine("FAIL: InitializeEncoder rc=" + rc2 + " " + LastErr()); return false; }
                Console.WriteLine("nvenc init ok " + outW + "x" + outH + "@" + fps + " " + kbps + "kbps " + codecName + (cbr ? " cbr" : " vbr"));
                configBufKeep = configBuf; curFps = fps; curKbps = kbps;
            }
            finally { Marshal.FreeHGlobal(initBuf); }

            // 3) 码流缓冲
            IntPtr cb = Marshal.AllocHGlobal(1024);
            try
            {
                Zero(cb, 1024);
                Marshal.WriteInt32(cb, 0, unchecked((int)VER_CREATE_BS));
                Marshal.WriteInt32(cb, 4, Math.Max(2 * 1024 * 1024, outW * outH * 2));
                int rc3 = fCreateBs(session, cb);
                if (rc3 != NV_ENC_SUCCESS) { Console.WriteLine("FAIL: CreateBitstreamBuffer rc=" + rc3 + " " + LastErr()); return false; }
                bsBuf = Marshal.ReadIntPtr(cb, 16);
            }
            finally { Marshal.FreeHGlobal(cb); }
            Console.WriteLine("bitstream buffer ok");
            if (!RegisterAndMapTexture()) return false;
            hEncEvent = CreateEvent(IntPtr.Zero, false, false, null);
            if (hEncEvent == IntPtr.Zero) { Console.WriteLine("FAIL: CreateEvent"); return false; }
            Console.WriteLine("completion event ok");
            try { StartControlReader(); } catch (Exception ce) { Console.Error.WriteLine("control reader 启动失败: " + ce.Message); }
            return true;
        }
        finally
        {
            Marshal.FreeHGlobal(presetBuf);
            if (configBufKeep == IntPtr.Zero) Marshal.FreeHGlobal(configBuf);   // 成功时保留给 reconfigure
        }
    }

    // ---------- 帧循环 ----------
    // 2026-11-17（关键，照 ffmpeg nvenc.c 的做法）：D3D11 纹理不能直接当 inputBuffer，
    // 必须先 nvEncRegisterResource 注册、再 nvEncMapInputResource 映射，
    // 然后把 mappedResource 当 inputBuffer、mappedBufferFmt 当 bufferFmt。
    static IntPtr hEncEvent = IntPtr.Zero;
    static IntPtr configBufKeep = IntPtr.Zero;      // reconfigure 要一直引用它，不能释放
    static int curFps = 60, curKbps = 20000;
    static IntPtr initParamsKeep = IntPtr.Zero;
    static bool reconfigOk = false;
    static volatile bool forceKeyNext = false;   // 客户端连入/请求关键帧时置位
static long tGrab = 0, tEncode = 0, tLock = 0, tWait = 0, nMeas = 0;
    static IntPtr mappedResource = IntPtr.Zero;
    static int mappedFmt = NV_ENC_BUFFER_FORMAT_NV12;

    static bool RegisterAndMapTexture()
    {
        IntPtr reg = Marshal.AllocHGlobal(512);
        IntPtr map = Marshal.AllocHGlobal(512);
        try
        {
            Zero(reg, 512); Zero(map, 512);
            // NV_ENC_REGISTER_RESOURCE: version(0) type(4) w(8) h(12) pitch(16) subRes(20)
            //   resourceToRegister(24) registeredResource(32,out) bufferFormat(40) bufferUsage(44)
            // 版本逐个试（API 11 的 REGISTER_RESOURCE 版本号不确定）
            uint regVer = (uint)(NVENCAPI_VERSION | (1u << 16) | (0x7u << 28) | (1u << 31));
            Marshal.WriteInt32(reg, 0, unchecked((int)regVer));
            Marshal.WriteInt32(reg, 4, 0);              // resourceType = DIRECTX
            Marshal.WriteInt32(reg, 8, outW);
            Marshal.WriteInt32(reg, 12, outH);
            Marshal.WriteInt32(reg, 16, 0);             // pitch = 0（DX 资源）
            Marshal.WriteInt32(reg, 20, 0);             // subResourceIndex
            Marshal.WriteIntPtr(reg, 24, nv12Tex.NativePointer);
            Marshal.WriteInt32(reg, 40, NV_ENC_BUFFER_FORMAT_NV12);
            Marshal.WriteInt32(reg, 44, 0);             // bufferUsage = INPUT_IMAGE
            int rc = fRegisterRes(session, reg);
            for (int v = 1; v <= 3 && rc != NV_ENC_SUCCESS; v++)
            {
                foreach (bool hi in new[] { true, false })
                {
                    uint sv = (uint)(NVENCAPI_VERSION | ((uint)v << 16) | (0x7u << 28));
                    if (hi) sv |= (1u << 31);
                    Marshal.WriteInt32(reg, 0, unchecked((int)sv));
                    rc = fRegisterRes(session, reg);
                    if (rc != NV_ENC_SUCCESS) Console.WriteLine("  register ver=" + v + " hi=" + (hi ? 1 : 0) + " -> rc=" + rc);
                    if (rc == NV_ENC_SUCCESS) break;
                }
            }
            if (rc != NV_ENC_SUCCESS) { Console.WriteLine("FAIL: RegisterResource rc=" + rc + " " + LastErr()); return false; }
            IntPtr regPtr = Marshal.ReadIntPtr(reg, 32);
            Console.WriteLine("resource registered ok ptr=0x" + regPtr.ToString("X"));

            // NV_ENC_MAP_INPUT_RESOURCE: version(0) subRes(4) inputResource(8) registeredResource(16)
            //   mappedResource(24,out) mappedBufferFmt(32,out)
            Marshal.WriteInt32(map, 0, unchecked((int)(NVENCAPI_VERSION | (1u << 16) | (0x7u << 28))));
            Marshal.WriteInt32(map, 4, 0);
            Marshal.WriteIntPtr(map, 8, nv12Tex.NativePointer);
            Marshal.WriteIntPtr(map, 16, regPtr);
            int rc2 = fMapRes(session, map);
            if (rc2 != NV_ENC_SUCCESS) { Console.WriteLine("FAIL: MapInputResource rc=" + rc2 + " " + LastErr()); return false; }
            mappedResource = Marshal.ReadIntPtr(map, 24);
            mappedFmt = Marshal.ReadInt32(map, 32);
            Console.WriteLine("resource mapped ok ptr=0x" + mappedResource.ToString("X") + " fmt=" + mappedFmt);
            return true;
        }
        finally { Marshal.FreeHGlobal(reg); Marshal.FreeHGlobal(map); }
    }
    // ===== N2：输出成"服务端 /ws-h264 同款"格式，便于直接接入现有链路 =====
    // 约定（stdout）：第一行是人类可读的 init JSON（以 \n 结尾），之后全是二进制帧：
    //   [ts uint32 BE][key uint8][len uint32 BE][data=4 字节长度前缀的 NAL 序列]
    // 说明：这正好是 h264SendFrame() 发给浏览器的东西，服务端只要透传即可。
    static bool wsMode = false;
    static bool initSent = false;
    static byte[] vps, sps, pps;
    static long frameIdxOut = 0;

    static void EmitInitIfNeeded(long ts, byte[] frameData)
    {
        if (initSent) return;
        if (vps == null || sps == null || pps == null) return;
        byte[] hvcC = BuildHvcC();
        string json = "{\"type\":\"h264-init\",\"codec\":\"hvc1.1.6.L153.90\",\"kind\":\"hevc\",\"description\":\""
            + Convert.ToBase64String(hvcC) + "\",\"timescale\":90000,\"width\":" + outW + ",\"height\":" + outH + "}\n";
        byte[] jb = System.Text.Encoding.UTF8.GetBytes(json);
        var so = Console.OpenStandardOutput();
        so.Write(jb, 0, jb.Length);
        so.Flush();
        initSent = true;
        Console.Error.WriteLine("ws init 已发送，hvcC " + hvcC.Length + " 字节，首帧 " + frameData.Length + " 字节");
    }

    static byte[] BuildHvcC()
    {
        // HEVCDecoderConfigurationRecord：从 SPS 里取 profile/tier/level，再附 VPS/SPS/PPS 三个数组
        byte[] s = sps;   // 含 2 字节 NAL 头
        int p = 2;
        byte profByte = s[p + 1];
        int profileSpace = (profByte >> 6) & 3;
        int tierFlag = (profByte >> 5) & 1;
        int profileIdc = profByte & 0x1F;
        byte[] compat = new byte[4]; Array.Copy(s, p + 2, compat, 0, 4);
        byte[] constraint = new byte[6]; Array.Copy(s, p + 6, constraint, 0, 6);
        byte levelIdc = s[p + 12];

        var ms = new System.IO.MemoryStream();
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
        WriteArray(ms, 32, vps);
        WriteArray(ms, 33, sps);
        WriteArray(ms, 34, pps);
        return ms.ToArray();
    }

    static void WriteArray(System.IO.MemoryStream ms, int nalType, byte[] nal)
    {
        ms.WriteByte((byte)(0x80 | nalType));           // completeness=1
        ms.WriteByte(0x00); ms.WriteByte(0x01);         // numNalus = 1
        ms.WriteByte((byte)(nal.Length >> 8)); ms.WriteByte((byte)(nal.Length & 0xFF));
        ms.Write(nal, 0, nal.Length);
    }

    // 把一块 Annex-B 码流拆成 NAL，转成 4 字节长度前缀的 AVCC 帧，并顺手收集 VPS/SPS/PPS
    static byte[] AnnexBToAvcc(byte[] data, out bool isKey)
    {
        isKey = false;
        var list = new System.Collections.Generic.List<byte[]>();
        int i = 0;
        while (i < data.Length - 3)
        {
            int start = -1, hdr = 0;
            if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) { start = i; hdr = 3; }
            else if (i + 3 < data.Length && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) { start = i; hdr = 4; }
            if (start < 0) { i++; continue; }
            int nalStart = start + hdr;
            if (nalStart >= data.Length) break;
            int type = (data[nalStart] >> 1) & 0x3F;
            // 找下一个起始码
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
                if (type == 32) vps = nal;
                else if (type == 33) sps = nal;
                else if (type == 34) pps = nal;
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

    static void EmitWsFrame(byte[] annexb, long ts)
    {
        bool key;
        byte[] avcc = AnnexBToAvcc(annexb, out key);
        if (avcc.Length == 0) return;
        EmitInitIfNeeded(ts, avcc);
        if (!initSent) return;
        byte[] head = new byte[9];
        head[0] = (byte)(ts >> 24); head[1] = (byte)(ts >> 16); head[2] = (byte)(ts >> 8); head[3] = (byte)ts;
        head[4] = (byte)(key ? 1 : 0);
        head[5] = (byte)(avcc.Length >> 24); head[6] = (byte)(avcc.Length >> 16);
        head[7] = (byte)(avcc.Length >> 8); head[8] = (byte)avcc.Length;
        var so = Console.OpenStandardOutput();
        so.Write(head, 0, 9);
        so.Write(avcc, 0, avcc.Length);
        so.Flush();
        frameIdxOut++;
    }
    // ===== N3：换档不重启 =====
    // 服务端通过 stdin 发一行 JSON：{"kbps":20000,"fps":90}（分辨率变化仍要重启，这里直接报错退出让服务端拉新的）
    static void StartControlReader()
    {
        var th = new System.Threading.Thread(() =>
        {
            try
            {
                string line;
                var stdin = Console.OpenStandardInput();
                var sr = new System.IO.StreamReader(stdin);
                while ((line = sr.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    int kbps = -1, fps = -1, w = -1, h = -1, key = -1;
                    try
                    {
                        kbps = JsonInt(line, "kbps"); fps = JsonInt(line, "fps");
                        w = JsonInt(line, "w"); h = JsonInt(line, "h"); key = JsonInt(line, "key");
                    }
                    catch { }
                    if (w > 0 && h > 0 && (w != outW || h != outH))
                    {
                        Console.Error.WriteLine("reconfigure: 分辨率变化需要重启（" + w + "x" + h + " vs " + outW + "x" + outH + "）");
                        try { Environment.Exit(3); } catch { }
                        return;
                    }
                    if (key == 1) { forceKeyNext = true; Console.Error.WriteLine("收到立刻出 IDR 请求"); continue; }
                    if (kbps > 0 && fps > 0) ApplyReconfigure(kbps, fps);
                    else if (kbps > 0) ApplyReconfigure(kbps, curFps);
                    else if (fps > 0) ApplyReconfigure(curKbps, fps);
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

    static void ApplyReconfigure(int kbpsNew, int fpsNew)
    {
        if (configBufKeep == IntPtr.Zero || hEncEvent == IntPtr.Zero) { Console.Error.WriteLine("reconfigure: 未初始化"); return; }
        try
        {
            // 更新 NV_ENC_CONFIG 的码率目标
            int offRc = (int)Marshal.OffsetOf(typeof(ConfigHead), "rcParams");
            int offAvg = (int)Marshal.OffsetOf(typeof(RcParamsHead), "averageBitRate");
            int offMax = (int)Marshal.OffsetOf(typeof(RcParamsHead), "maxBitRate");
            int offVbv = (int)Marshal.OffsetOf(typeof(RcParamsHead), "vbvBufferSize");
            Marshal.WriteInt32(configBufKeep, offRc + offAvg, kbpsNew * 1000);
            Marshal.WriteInt32(configBufKeep, offRc + offMax, (int)(kbpsNew * 1000L * 3 / 2));
            Marshal.WriteInt32(configBufKeep, offRc + offVbv, (int)(kbpsNew * 1000L * 2));

            // NV_ENC_RECONFIGURE_PARAMS: version(0) reserved(4) reInitEncodeParams(8, 1800 字节)
            //   然后 resetEncoder:1 forceIDR:1 reserved1:30 (offset 8+1800=1808)，再 reserved2(1812)
            IntPtr rc = Marshal.AllocHGlobal(2048);
            try
            {
                Zero(rc, 2048);
                uint ver = (uint)(NVENCAPI_VERSION | (2u << 16) | (0x7u << 28) | (1u << 31));
                Marshal.WriteInt32(rc, 0, unchecked((int)ver));
                var ih = new InitHead
                {
                    version = VER_INIT,
                    encodeGUID = codecName == "h264" ? new Guid("6bc82762-4e63-4ca4-aa85-1e50f321f6bf") : GUID_CODEC_HEVC,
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
                    maxEncodeWidth = (uint)Math.Max(outW, 2560),
                    maxEncodeHeight = (uint)Math.Max(outH, 1600),
                    tuningInfo = NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY,
                    bufferFormat = NV_ENC_BUFFER_FORMAT_NV12
                };
                Marshal.StructureToPtr(ih, IntPtr.Add(rc, 8), false);
                Marshal.WriteInt32(rc, 8 + 1800, 0x3);      // resetEncoder=1 | forceIDR=1
                int ret = fReconfig(session, rc);
                if (ret == NV_ENC_SUCCESS)
                {
                    curFps = fpsNew; curKbps = kbpsNew;
                    Console.Error.WriteLine("reconfigure ok kbps=" + kbpsNew + " fps=" + fpsNew + "（未重启）");
                }
                else Console.Error.WriteLine("reconfigure rc=" + ret + " " + LastErr());
            }
            finally { Marshal.FreeHGlobal(rc); }
        }
        catch (Exception e) { Console.Error.WriteLine("reconfigure 异常: " + e.Message); }
    }
    static bool GrabAndScale()
    {
        SharpDX.DXGI.OutputDuplicateFrameInformation fi;
        SharpDX.DXGI.Resource res = null;
        try
        {
            var hr = dup.TryAcquireNextFrame(0, out fi, out res);
            if (hr.Code == SharpDX.DXGI.ResultCode.WaitTimeout.Code) return false;
            if (hr.Failure) throw new Exception("AcquireNextFrame 0x" + hr.Code.ToString("X8"));
            using (var tex = res.QueryInterface<SharpDX.Direct3D11.Texture2D>())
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
                    }
                    finally { outView.Dispose(); }
                }
                finally { inView.Dispose(); }
            }
            try { dev.ImmediateContext.Flush(); } catch { }   // 让 GPU 把 VP 结果写完，NVENC 才拿得到（否则 EncodePicture 会卡住）
            return true;
        }
        finally
        {
            if (res != null) { try { res.Dispose(); } catch { } }
            try { dup.ReleaseFrame(); } catch { }
        }
    }

    static IntPtr picBuf = IntPtr.Zero, lockBuf = IntPtr.Zero;

    static int EncodeOne(bool forceIdr, long frameIdx, long ts, FileStream fs)
    {
        if (picBuf == IntPtr.Zero) { picBuf = Marshal.AllocHGlobal(4096); Zero(picBuf, 4096); }
        if (lockBuf == IntPtr.Zero) { lockBuf = Marshal.AllocHGlobal(1024); Zero(lockBuf, 1024); }

        Zero(picBuf, 256);
        Marshal.WriteInt32(picBuf, 0, unchecked((int)VER_PIC));
        Marshal.WriteInt32(picBuf, 4, outW);
        Marshal.WriteInt32(picBuf, 8, outH);
        Marshal.WriteInt32(picBuf, 12, 0);
        Marshal.WriteInt32(picBuf, 16, unchecked((int)(forceIdr ? NV_ENC_PIC_FLAG_FORCEIDR : 0)));
        Marshal.WriteInt32(picBuf, 20, unchecked((int)frameIdx));
        Marshal.WriteInt64(picBuf, 24, ts);
        Marshal.WriteInt64(picBuf, 32, 0);       // duration: 0（试：某些版本对非 0 duration 校验严格）
        Marshal.WriteIntPtr(picBuf, 40, mappedResource);             // 映射后的资源句柄（不是纹理指针）
        Marshal.WriteIntPtr(picBuf, 48, bsBuf);
        Marshal.WriteIntPtr(picBuf, 56, hEncEvent);
        Marshal.WriteInt32(picBuf, 64, mappedFmt);
        Marshal.WriteInt32(picBuf, 68, 1);   // pictureStruct: NV_ENC_PIC_STRUCT_FRAME = 1（0 不是合法值）
        Marshal.WriteInt32(picBuf, 72, 0xFF); // pictureType: NV_ENC_PIC_TYPE_UNKNOWN = 0xFF

        long _t0 = System.Diagnostics.Stopwatch.GetTimestamp();
        int rc = fEncode(session, picBuf);
        tEncode += System.Diagnostics.Stopwatch.GetTimestamp() - _t0;
        if (rc != NV_ENC_SUCCESS && rc != NV_ENC_ERR_NEED_MORE_INPUT)
        {
            string le = LastErr(); Console.WriteLine("EncodePicture rc=" + rc + (le == "" ? "（无错误文本）" : (" err=" + le)));
            return 0;
        }

        // 2026-11-17：异步模式 —— 等完成事件（2 秒超时，够 4K 一帧）
        long _t1 = System.Diagnostics.Stopwatch.GetTimestamp();
        uint wr = WaitForSingleObject(hEncEvent, 2000);
        tWait += System.Diagnostics.Stopwatch.GetTimestamp() - _t1;
        if (wr != 0 && wr != 0x80) { Console.WriteLine("EncodePicture 等事件超时 wr=" + wr); }
        int total = 0;
        for (int guard = 0; guard < 8; guard++)
        {
            Zero(lockBuf, 256);
            Marshal.WriteInt32(lockBuf, 0, unchecked((int)VER_LOCK_BS));
            Marshal.WriteIntPtr(lockBuf, 8, bsBuf);
            long _t2 = System.Diagnostics.Stopwatch.GetTimestamp();
            int lrc = fLockBs(session, lockBuf);
            tLock += System.Diagnostics.Stopwatch.GetTimestamp() - _t2; nMeas++;
            if (lrc == NV_ENC_ERR_NEED_MORE_INPUT) return total;
            if (lrc != NV_ENC_SUCCESS) { Console.WriteLine("LockBitstream rc=" + lrc + " " + LastErr()); return total; }
            int size = Marshal.ReadInt32(lockBuf, 36);
            // NV_ENC_LOCK_BITSTREAM 真实布局：bitstreamSizeInBytes@36、outputTimeStamp@40(8B)、outputDuration@48(8B)、
            // **bitstreamBufferPtr@56**（之前写成 40，取到的是时间戳 → 空指针）
            IntPtr data = Marshal.ReadIntPtr(lockBuf, 56);
            if (size > 0 && data != IntPtr.Zero)
            {
                byte[] buf = new byte[size];
                Marshal.Copy(data, buf, 0, size);
                if (wsMode) EmitWsFrame(buf, frameIdx * 33333);
                else { fs.Write(buf, 0, size); fs.Flush(); }
                total += size;
            }
            fUnlockBs(session, bsBuf);
            if (total > 0) return total;
        }
        return total;
    }

    static string LastErr()
    {
        try
        {
            if (fLastError == null || session == IntPtr.Zero) return "";
            IntPtr p = fLastError(session);
            return p == IntPtr.Zero ? "" : Marshal.PtrToStringAnsi(p);
        }
        catch { return ""; }
    }

    static void Guid2(Guid g, out long a, out long b)
    {
        byte[] by = g.ToByteArray();
        a = BitConverter.ToInt64(by, 0);
        b = BitConverter.ToInt64(by, 8);
    }

    static void Zero(IntPtr p, int n)
    {
        byte[] z = new byte[n];
        Marshal.Copy(z, 0, p, n);
    }

    static void Copy(IntPtr src, IntPtr dst, int n)
    {
        byte[] t = new byte[n];
        Marshal.Copy(src, t, 0, n);
        Marshal.Copy(t, 0, dst, n);
    }
}
