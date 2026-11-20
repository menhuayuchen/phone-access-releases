// mf-dual.cs —— 我们自己的 Media Foundation 硬件编码后端（原型，2026-11-20）
//
// 目的：替代 ffmpeg 做"零 CPU 缩放"的硬件编码，给 AMD / Intel 核显用。
//   路径：DXGI Desktop Duplication 抓桌面
//       → D3D11 VideoProcessor 缩放 + BGRA→NV12（GPU 做，CPU 不碰像素）
//       → staging texture Map 回读 NV12（全链路唯一一次回读，4 字节/像素 → 1.5 字节/像素）
//       → MF HEVC 编码 MFT（AMDh265Encoder / Intel / Microsoft HEVC DX12）
//       → Annex-B 写文件
//
// 事实来源（不要重新摸索）：
//   · app/mf-enc-test.cs 已证明 AMDh265Encoder 可用（系统内存 NV12 → MFCreateMemoryBuffer +
//     MFCreateSample → ProcessInput/ProcessOutput 出合法 HEVC IRAP），本文件复用它的 MF P/Invoke、
//     GUID、vtable 槽位与 6 个坑的处理。
//   · app/nvenc-dual.cs 已有 "DXGI 抓帧 + VideoProcessor 缩放 NV12" 的生产实现，本文件照搬这段思路，
//     只把最后一步 NVENC 换成 MF 编码器。
//
// 6 个已知坑（照抄处理）：
//   1) csc 4.0.30319 只支持 C# 5（不许数字分隔符 / nameof / out var / 表达式体成员）。
//   2) AMDh265Encoder "暂无输出" 返回 E_UNEXPECTED 0x8000FFFF（不是 MF_E_TRANSFORM_NEED_MORE_INPUT）。
//   3) EOS 后尾帧要真实 sleep 再取，否则丢尾帧。
//   4) GetOutputStreamInfo flags 含 PROVIDES_SAMPLES(0x100) → ProcessOutput 的 pSample 传 NULL。
//   5) 关键帧判定别被每帧开头的 AUD(35) 骗。
//   6) 造帧/预处理别算进 fps 计时窗口。
//
// 编译（x64，引用 SharpDX 四件套；csc 4.0.30319 = C# 5）：
//   & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /target:exe /platform:x64 /optimize+ ^
//       /out:app\bin\mf-dual.exe ^
//       /r:app\bin\SharpDX.dll /r:app\bin\SharpDX.DXGI.dll ^
//       /r:app\bin\SharpDX.Direct3D11.dll /r:app\bin\SharpDX.Mathematics.dll ^
//       app\mf-dual.cs
//   之后必须检查 $LASTEXITCODE（不许 grep stderr 关键字判成败）。
//
// 用法：
//   mf-dual.exe test <W> <H> <fps> <kbps> <outPath> <seconds>
//   例：mf-dual.exe test 1280 800 60 12000 D:\temp\a.h265 3
//
// 说明：只做原型验证，不连生产服务、不碰 8660 / capture.exe / nvenc.exe。
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using SharpDX;

internal static class MfDual
{
    // ================================================================ 常量
    private const uint MF_VERSION = 0x00020070;
    private const uint MFT_ENUM_FLAG_ALL = 0x3F;

    // IMFAttributes 槽位
    private const int A_GET_UINT32 = 7;
    private const int A_GET_GUID = 10;
    private const int A_GET_ALLOCATED_STRING = 13;
    private const int A_SET_UINT32 = 21;
    private const int A_SET_UINT64 = 22;
    private const int A_SET_GUID = 24;

    // IMFActivate / IMFTransform / IMFSample / IMFMediaBuffer 槽位
    private const int ACT_ACTIVATE_OBJECT = 33;
    private const int T_GET_INPUT_STREAM_INFO = 6;
    private const int T_GET_OUTPUT_STREAM_INFO = 7;
    private const int T_GET_ATTRIBUTES = 8;
    private const int T_SET_INPUT_TYPE = 15;
    private const int T_SET_OUTPUT_TYPE = 16;
    private const int T_PROCESS_MESSAGE = 23;
    private const int T_PROCESS_INPUT = 24;
    private const int T_PROCESS_OUTPUT = 25;
    private const int S_SET_SAMPLE_TIME = 36;
    private const int S_SET_SAMPLE_DURATION = 38;
    private const int S_ADD_BUFFER = 42;
    private const int S_GET_TOTAL_LENGTH = 45;
    private const int S_CONVERT_TO_CONTIGUOUS = 41;
    private const int B_LOCK = 3;
    private const int B_UNLOCK = 4;
    private const int B_SET_CURRENT_LENGTH = 6;

    // MFT 消息
    private const uint MSG_NOTIFY_BEGIN_STREAMING = 0x10000000;
    private const uint MSG_NOTIFY_END_STREAMING = 0x10000001;
    private const uint MSG_NOTIFY_END_OF_STREAM = 0x10000002;
    private const uint MSG_NOTIFY_START_OF_STREAM = 0x10000003;

    // 常用 HRESULT
    private const int MF_E_TRANSFORM_NEED_MORE_INPUT = unchecked((int)0xC00D6D72);
    private const int MF_E_TRANSFORM_STREAM_CHANGE = unchecked((int)0xC00D6D61);
    // 2026-11-20 实测更正：MF_E_NOTACCEPTING = 0xC00D36B5（原值 0xC00D36DA 是错的 →
    // 异步 MFT 忙时的返回值从来没被识别，直接当致命错误，NVIDIA MFT 第 2 帧就失败）
    private const int MF_E_NOTACCEPTING = unchecked((int)0xC00D36B5);
    // 坑 2：AMDh265Encoder 在"暂时没有输出"时返回 E_UNEXPECTED，而非文档说的 NEED_MORE_INPUT
    private const int E_UNEXPECTED_HR = unchecked((int)0x8000FFFF);

    // MFT_OUTPUT_STREAM_PROVIDES_SAMPLES（坑 4）
    private const uint MFT_OUTPUT_STREAM_PROVIDES_SAMPLES = 0x00000100;
    private const uint MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES = 0x00000080;

    // ================================================================ GUID
    private static readonly Guid MFMediaType_Video = new Guid("73646976-0000-0010-8000-00AA00389B71");
    private static readonly Guid MFT_CATEGORY_VIDEO_ENCODER = new Guid("F79EAC7D-E545-4387-BDEE-D647D7BDE42A");
    private static readonly Guid MFT_FRIENDLY_NAME_Attribute = new Guid("314FFBAE-5B41-4C95-9C19-4E7D586FACE3");
    private static readonly Guid MF_SA_D3D11_AWARE = new Guid("206B4FC8-FCF9-4C51-AFE3-9764369E33A0");
    private static readonly Guid MF_TRANSFORM_ASYNC_UNLOCK = new Guid("E5666D6B-3422-4EB6-A421-DA7DB1F8E207");
    private static readonly Guid IID_IMFTransform = new Guid("BF94C121-5B05-4E6F-8000-BA598961414D");

    private static readonly Guid MF_MT_MAJOR_TYPE = new Guid("48EBA18E-F8C9-4687-BF11-0A74C9F96A8F");
    private static readonly Guid MF_MT_SUBTYPE = new Guid("F7E34C9A-42E8-4714-B74B-CB29D72C35E5");
    private static readonly Guid MF_MT_AVG_BITRATE = new Guid("20332624-FB0D-4D9E-BD0D-CBF6786C102E");
    private static readonly Guid MF_MT_FRAME_SIZE = new Guid("1652C33D-D6B2-4012-B834-72030849A37D");
    private static readonly Guid MF_MT_FRAME_RATE = new Guid("C459A2E8-3D2C-4E44-B132-FEE5156C7BB0");
    private static readonly Guid MF_MT_INTERLACE_MODE = new Guid("E2724BB8-E676-4806-B4B2-A8D6EFB44CCD");
    private static readonly Guid MF_MT_PIXEL_ASPECT_RATIO = new Guid("C6376A1E-8D0A-4027-BE45-6D0A0BB68B42");
    private static readonly Guid MF_MT_MPEG2_PROFILE = new Guid("AD76A80B-2D5C-4E0B-B375-64E520137036");

    private static readonly Guid MFVideoFormat_NV12 = new Guid("3231564E-0000-0010-8000-00AA00389B71");
    private static readonly Guid MFVideoFormat_HEVC = FourCC("HEVC");

    private static Guid FourCC(string cc)
    {
        uint v = (uint)(cc[0] | (cc[1] << 8) | (cc[2] << 16) | (cc[3] << 24));
        return new Guid(unchecked((int)v), 0x0000, 0x0010,
            new byte[] { 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71 });
    }

    // ================================================================ 结构体
    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_REGISTER_TYPE_INFO { public Guid guidMajorType; public Guid guidSubtype; }

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_INPUT_STREAM_INFO
    {
        public long hnsMaxLatency;
        public uint dwFlags;
        public uint cbSize;
        public uint cbMaxLookahead;
        public uint cbAlignment;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_OUTPUT_STREAM_INFO
    {
        public uint dwFlags;
        public uint cbSize;
        public uint cbAlignment;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_OUTPUT_DATA_BUFFER
    {
        public uint dwStreamID;
        public IntPtr pSample;
        public uint dwStatus;
        public IntPtr pEvents;
    }

    // ================================================================ P/Invoke
    [DllImport("mfplat.dll")] private static extern int MFStartup(uint version, uint flags);
    [DllImport("mfplat.dll")] private static extern int MFShutdown();
    [DllImport("mfplat.dll")]
    private static extern int MFTEnumEx(Guid category, uint flags, IntPtr inType, IntPtr outType,
                                        out IntPtr activates, out uint count);
    [DllImport("mfplat.dll")] private static extern int MFCreateMediaType(out IntPtr ppMFType);
    [DllImport("mfplat.dll")] private static extern int MFCreateMemoryBuffer(uint cbMaxLength, out IntPtr ppBuffer);
    [DllImport("mfplat.dll")] private static extern int MFCreateSample(out IntPtr ppIMFSample);

    [DllImport("kernel32.dll", EntryPoint = "RtlMoveMemory")]
    private static extern void RtlMoveMemory(IntPtr dest, IntPtr src, IntPtr count);
    [DllImport("winmm.dll")] private static extern uint timeBeginPeriod(uint ms);
    [DllImport("winmm.dll")] private static extern uint timeEndPeriod(uint ms);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    private static readonly IntPtr DPI_PER_MONITOR_V2 = new IntPtr(-4);

    // ================================================================ 委托
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ReleaseFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetAllocatedStringFn(IntPtr self, ref Guid key, out IntPtr value, out uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetUInt32Fn(IntPtr self, ref Guid key, out uint value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetGuidFn(IntPtr self, ref Guid key, ref Guid value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetUInt32Fn(IntPtr self, ref Guid key, uint value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetUInt64Fn(IntPtr self, ref Guid key, ulong value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ActivateObjectFn(IntPtr self, ref Guid riid, out IntPtr ppv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetAttributesFn(IntPtr self, out IntPtr attrs);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetTypeFn(IntPtr self, uint id, IntPtr type, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetInInfoFn(IntPtr self, uint id, out MFT_INPUT_STREAM_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetOutInfoFn(IntPtr self, uint id, out MFT_OUTPUT_STREAM_INFO info);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ProcessMessageFn(IntPtr self, uint msg, IntPtr param);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ProcessInputFn(IntPtr self, uint id, IntPtr sample, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ProcessOutputFn(IntPtr self, uint flags, uint count, [In, Out] MFT_OUTPUT_DATA_BUFFER[] outBufs, out uint status);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int LockFn(IntPtr self, out IntPtr buf, out uint maxLen, out uint curLen);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int UnlockFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetCurrentLengthFn(IntPtr self, uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetTotalLengthFn(IntPtr self, out uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int AddBufferFn(IntPtr self, IntPtr buffer);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetSampleTimeFn(IntPtr self, long t);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetSampleDurationFn(IntPtr self, long d);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ConvertToContiguousBufferFn(IntPtr self, out IntPtr buf);

    // ================================================================ 通用 COM 小工具
    private static IntPtr Slot(IntPtr obj, int index)
    {
        IntPtr vtbl = Marshal.ReadIntPtr(obj);
        return Marshal.ReadIntPtr(vtbl, IntPtr.Size * index);
    }

    private static T Fn<T>(IntPtr obj, int index) where T : class
    {
        return (T)(object)Marshal.GetDelegateForFunctionPointer(Slot(obj, index), typeof(T));
    }

    private static void Release(IntPtr o)
    {
        if (o == IntPtr.Zero) return;
        try { Fn<ReleaseFn>(o, 2)(o); } catch { }
    }

    private static string Hr(int rc) { return "0x" + ((uint)rc).ToString("X8"); }

    // ================================================================ 日志
    private static readonly StringBuilder Log = new StringBuilder();
    private static void L(string s)
    {
        Log.AppendLine(s);
        // 控制台只打 ASCII（PS 5.1 代码页会把中文打乱）；中文只进报告文件
        Console.WriteLine(AsciiOnly(s));
    }
    private static string AsciiOnly(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (char c in s) sb.Append(c < 0x20 || c > 0x7E ? '?' : c);
        return sb.ToString();
    }

    // ================================================================ 属性读写
    private static string GetName(IntPtr activate)
    {
        try
        {
            IntPtr val; uint len;
            Guid key = MFT_FRIENDLY_NAME_Attribute;
            if (Fn<GetAllocatedStringFn>(activate, A_GET_ALLOCATED_STRING)(activate, ref key, out val, out len) == 0
                && val != IntPtr.Zero)
            {
                string s = Marshal.PtrToStringUni(val);
                Marshal.FreeCoTaskMem(val);
                return s;
            }
        }
        catch { }
        return null;
    }

    private static string SetGuidAttr(IntPtr obj, Guid key, Guid val)
    {
        int rc = Fn<SetGuidFn>(obj, A_SET_GUID)(obj, ref key, ref val);
        return Hr(rc);
    }

    private static string SetU32Attr(IntPtr obj, Guid key, uint val)
    {
        int rc = Fn<SetUInt32Fn>(obj, A_SET_UINT32)(obj, ref key, val);
        return Hr(rc);
    }

    private static string SetU64Attr(IntPtr obj, Guid key, ulong val)
    {
        int rc = Fn<SetUInt64Fn>(obj, A_SET_UINT64)(obj, ref key, val);
        return Hr(rc);
    }

    private static bool GetU32Attr(IntPtr obj, Guid key, out uint val)
    {
        val = 0;
        try { return Fn<GetUInt32Fn>(obj, A_GET_UINT32)(obj, ref key, out val) == 0; }
        catch { return false; }
    }

    // ================================================================ 选 MFT
    private sealed class Candidate { public IntPtr Ptr; public string Name; public int Score; }

    private static List<Candidate> EnumHevcEncoders(out int rc)
    {
        rc = 0;
        var list = new List<Candidate>();
        var info = new MFT_REGISTER_TYPE_INFO { guidMajorType = MFMediaType_Video, guidSubtype = MFVideoFormat_HEVC };
        IntPtr buf = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(MFT_REGISTER_TYPE_INFO)));
        IntPtr activates = IntPtr.Zero; uint count = 0;
        try
        {
            Marshal.StructureToPtr(info, buf, false);
            rc = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_ALL, IntPtr.Zero, buf, out activates, out count);
            if (rc != 0) return list;
            for (int i = 0; i < count; i++)
            {
                IntPtr a = Marshal.ReadIntPtr(activates, IntPtr.Size * i);
                if (a == IntPtr.Zero) continue;
                list.Add(new Candidate { Ptr = a, Name = GetName(a) });
            }
        }
        finally
        {
            if (activates != IntPtr.Zero) Marshal.FreeCoTaskMem(activates);
            Marshal.FreeHGlobal(buf);
        }
        return list;
    }

    // 选型顺序：AMD > Intel > NVIDIA > Microsoft HEVC DX12 > 其它（HEVCVideoExtension 永远最后）。
    //
    // 2026-11-20 实测坑：**枚举里的 MFT ≠ 能用**。换成独显直连后（AMD 610M 已经不在系统里），
    // AMDh265Encoder 仍然留在 MFTEnumEx 列表里，但 ActivateObject 直接返回 0x8007000E(E_OUTOFMEMORY)。
    // 所以这里只给出"尝试顺序"，真正选谁由 InitEncoder 的激活 + 配置结果决定（见 Main 里的循环）。
    private static List<Candidate> OrderEncoders(List<Candidate> all)
    {
        var order = new List<Candidate>();
        string[] prefs = new string[] { "AMD", "Intel", "NVIDIA" };
        foreach (var p in prefs)
            foreach (var c in all) if (Has(c.Name, p) && !order.Contains(c)) order.Add(c);
        foreach (var c in all) if (Has(c.Name, "HEVC DX12") || Has(c.Name, "Microsoft HEVC")) if (!order.Contains(c)) order.Add(c);
        foreach (var c in all) if (!Has(c.Name, "VideoExtension") && !order.Contains(c)) order.Add(c);
        foreach (var c in all) if (!order.Contains(c)) order.Add(c);
        return order;
    }

    private static bool Has(string s, string sub)
    {
        return s != null && s.IndexOf(sub, StringComparison.OrdinalIgnoreCase) >= 0;
    }

    // ================================================================ 媒体类型
    private static IntPtr BuildOutType(int w, int h, int fps, int bitrate, bool withProfile)
    {
        IntPtr mt; if (MFCreateMediaType(out mt) != 0) return IntPtr.Zero;
        SetGuidAttr(mt, MF_MT_MAJOR_TYPE, MFMediaType_Video);
        SetGuidAttr(mt, MF_MT_SUBTYPE, MFVideoFormat_HEVC);
        SetU32Attr(mt, MF_MT_AVG_BITRATE, (uint)bitrate);
        SetU64Attr(mt, MF_MT_FRAME_SIZE, ((ulong)(uint)w << 32) | (uint)h);
        SetU64Attr(mt, MF_MT_FRAME_RATE, ((ulong)(uint)fps << 32) | 1u);
        SetU32Attr(mt, MF_MT_INTERLACE_MODE, 2);
        SetU64Attr(mt, MF_MT_PIXEL_ASPECT_RATIO, (1UL << 32) | 1UL);
        if (withProfile) SetU32Attr(mt, MF_MT_MPEG2_PROFILE, 1);   // eAVEncH265VProfile_Main_420_8
        return mt;
    }

    private static IntPtr BuildInType(int w, int h, int fps)
    {
        IntPtr mt; if (MFCreateMediaType(out mt) != 0) return IntPtr.Zero;
        SetGuidAttr(mt, MF_MT_MAJOR_TYPE, MFMediaType_Video);
        SetGuidAttr(mt, MF_MT_SUBTYPE, MFVideoFormat_NV12);
        SetU64Attr(mt, MF_MT_FRAME_SIZE, ((ulong)(uint)w << 32) | (uint)h);
        SetU64Attr(mt, MF_MT_FRAME_RATE, ((ulong)(uint)fps << 32) | 1u);
        SetU32Attr(mt, MF_MT_INTERLACE_MODE, 2);
        SetU64Attr(mt, MF_MT_PIXEL_ASPECT_RATIO, (1UL << 32) | 1UL);
        return mt;
    }

    // ================================================================ 全局状态
    private static int outW, outH, targetFps, kbps;
    private static string adapterName = "?";
    private static string mftName = "?";

    // DXGI / D3D11 / VideoProcessor
    private static SharpDX.Direct3D11.Device dev;
    private static SharpDX.DXGI.OutputDuplication dup;
    private static SharpDX.Direct3D11.VideoDevice vdev;
    private static SharpDX.Direct3D11.VideoContext vctx;
    private static SharpDX.Direct3D11.VideoProcessor vproc;
    private static SharpDX.Direct3D11.VideoProcessorEnumerator venum;
    private static SharpDX.Direct3D11.Texture2D nv12Tex;      // VideoProcessor 输出（GPU 上，NV12，内容跨帧保留）
    // 双 staging 轮换（2026-11-20）：处理第 N 帧时 Map 第 N-1 帧那块，消除"Map 纯等 GPU"的串行等待。
    // 单槽时 2560x1600 的 map 等待约 10.6ms/帧，是 45.8fps 的唯一瓶颈。
    private static SharpDX.Direct3D11.Texture2D[] stagings = new SharpDX.Direct3D11.Texture2D[2];
    private static int stageNow;                              // 本轮 CopyResource 的目标槽
    private static int stagePrev = -1;                        // 上一轮已拷好、本轮回读的槽
    private static long mapStall;                             // Map 阻塞 >2ms 的帧数（双槽生效后应≈0）
    private static long mapTicksMax;                          // 单帧 Map 最长耗时
    private static SharpDX.Direct3D11.VideoProcessorOutputView outView;
    private static int srcW, srcH;
    private static string vpNote = "否";

    // MF
    private static IntPtr transform = IntPtr.Zero;
    private static bool providesSamples;
    private static int outCbSize;
    private static FileStream outFile;
    private static readonly byte[] StartCode4 = new byte[] { 0, 0, 0, 1 };

    // 统计
    private static long encFrames, encBytes, firstFrameBytes, keyFrames, outSoft;
    private static long capGrabbed, dupFrames;
    private static long notAccept, notAcceptRetry, drops;   // 异步 MFT 的忙/重试/丢帧计数

    // ================================================================ DXGI：选"有显示输出"的适配器
    // 判据（不用写死索引）：EnumOutputs(0) 拿得到输出 **且** DuplicateOutput 成功。
    // 混合模式下显示输出挂在 AMD 核显；独显直连时挂在 NVIDIA。
    private static bool InitDxgi()
    {
        var factory = new SharpDX.DXGI.Factory1();
        try
        {
            int n = factory.GetAdapterCount1();
            L("DXGI 适配器数 = " + n);
            for (int i = 0; i < n; i++)
            {
                SharpDX.DXGI.Adapter1 a = null;
                SharpDX.Direct3D11.Device d = null;
                SharpDX.DXGI.Output o = null;
                SharpDX.DXGI.Output1 o1 = null;
                SharpDX.DXGI.OutputDuplication dp = null;
                try
                {
                    a = factory.GetAdapter1(i);
                    SharpDX.DXGI.AdapterDescription1 ad = a.Description1;
                    int outCount = 0;
                    try { outCount = a.GetOutputCount(); } catch { }
                    L("  [" + i + "] " + (ad.Description ?? "?").Trim()
                      + "  vendor=0x" + ad.VendorId.ToString("X4")
                      + "  device=0x" + ad.DeviceId.ToString("X4")
                      + "  outputs=" + outCount);
                    if (outCount <= 0) continue;

                    o = a.GetOutput(0);
                    o1 = o.QueryInterface<SharpDX.DXGI.Output1>();
                    SharpDX.DXGI.OutputDescription od = o.Description;
                    int w = od.DesktopBounds.Right - od.DesktopBounds.Left;
                    int h = od.DesktopBounds.Bottom - od.DesktopBounds.Top;

                    d = new SharpDX.Direct3D11.Device(a, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
                    try { dp = o1.DuplicateOutput(d); }
                    catch (Exception ex) { L("      该适配器 DuplicateOutput 失败: " + ex.Message); continue; }

                    dup = dp; dp = null;
                    dev = d; d = null;
                    srcW = w; srcH = h;
                    adapterName = (ad.Description ?? "?").Trim();
                    L("  → 选中适配器 [" + i + "] " + adapterName + "  桌面 " + srcW + "x" + srcH
                      + "（DuplicateOutput 成功）");
                    return true;
                }
                catch (Exception ex) { L("  [" + i + "] 跳过: " + ex.Message); }
                finally
                {
                    if (dp != null) { try { dp.Dispose(); } catch { } }
                    if (o1 != null) { try { o1.Dispose(); } catch { } }
                    if (o != null) { try { o.Dispose(); } catch { } }
                    if (d != null) { try { d.Dispose(); } catch { } }
                    if (a != null) { try { a.Dispose(); } catch { } }
                }
            }
        }
        finally { factory.Dispose(); }
        L("!! 没有任何适配器能 DuplicateOutput");
        return false;
    }

    // ================================================================ VideoProcessor + NV12 纹理
    private static readonly string[] VpStepName = new string[]
    {
        "?", "VideoDevice QI", "VideoContext QI", "CreateVideoProcessorEnumerator", "CreateVideoProcessor",
        "-", "create nv12Tex", "create staging x2", "-", "CreateVideoProcessorOutputView"
    };

    private static bool InitVideoProc()
    {
        int step = 0;
        try
        {
            step = 1;
            vdev = dev.QueryInterface<SharpDX.Direct3D11.VideoDevice>();
            step = 2;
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
            step = 3;
            vdev.CreateVideoProcessorEnumerator(ref cd, out venum);
            step = 4;
            vdev.CreateVideoProcessor(venum, 0, out vproc);

            // VP 输出：GPU 上的 NV12 渲染目标（Default 纹理内容会保留，
            // 桌面没变化时直接复用它回读，不必再为"重复帧"做一次 GPU 拷贝）
            step = 6;
            nv12Tex = MakeTex(outW, outH, SharpDX.DXGI.Format.NV12,
                SharpDX.Direct3D11.ResourceUsage.Default,
                SharpDX.Direct3D11.BindFlags.RenderTarget,
                SharpDX.Direct3D11.CpuAccessFlags.None);
            // 回读：两块 staging 轮换（全链路唯一一次 CPU 可见的读）。
            // 两块的作用：本轮把画面拷进 A，同时回读上一轮已经拷好（GPU 早已完成）的 B → Map 不再纯等。
            step = 7;
            for (int i = 0; i < 2; i++)
                stagings[i] = MakeTex(outW, outH, SharpDX.DXGI.Format.NV12,
                    SharpDX.Direct3D11.ResourceUsage.Staging,
                    SharpDX.Direct3D11.BindFlags.None,
                    SharpDX.Direct3D11.CpuAccessFlags.Read);

            step = 9;
            var outDesc = new SharpDX.Direct3D11.VideoProcessorOutputViewDescription
            {
                Dimension = SharpDX.Direct3D11.VpovDimension.Texture2D,
                Texture2D = new SharpDX.Direct3D11.Texture2DVpov { MipSlice = 0 }
            };
            vdev.CreateVideoProcessorOutputView(nv12Tex, venum, outDesc, out outView);

            vpNote = "是（D3D11 VideoProcessor，GPU 缩放 + BGRA→NV12）";
            L("VideoProcessor ok: " + srcW + "x" + srcH + " BGRA -> " + outW + "x" + outH + " NV12（GPU 内完成）");
            return true;
        }
        catch (Exception ex)
        {
            L("!! VideoProcessor 初始化失败(step " + step + " " + VpStepName[Math.Min(step, 9)] + "): "
              + ex.GetType().Name + ": " + ex.Message);
            return false;
        }
    }

    private static SharpDX.Direct3D11.Texture2D MakeTex(int w, int h, SharpDX.DXGI.Format fmt,
        SharpDX.Direct3D11.ResourceUsage usage, SharpDX.Direct3D11.BindFlags bind,
        SharpDX.Direct3D11.CpuAccessFlags cpu)
    {
        var desc = new SharpDX.Direct3D11.Texture2DDescription
        {
            Width = w,
            Height = h,
            MipLevels = 1,
            ArraySize = 1,
            Format = fmt,
            SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
            Usage = usage,
            BindFlags = bind,
            CpuAccessFlags = cpu,
            OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
        };
        return new SharpDX.Direct3D11.Texture2D(dev, desc);
    }

    // ================================================================ MF 编码器配置
    private static bool InitEncoder(Candidate cand)
    {
        IntPtr tr = IntPtr.Zero;
        Guid riid = IID_IMFTransform;
        int rcAct = Fn<ActivateObjectFn>(cand.Ptr, ACT_ACTIVATE_OBJECT)(cand.Ptr, ref riid, out tr);
        L("  IMFActivate::ActivateObject(slot 33) rc=" + Hr(rcAct));
        if (rcAct != 0 || tr == IntPtr.Zero) return false;
        transform = tr;

        IntPtr attrs;
        if (Fn<GetAttributesFn>(transform, T_GET_ATTRIBUTES)(transform, out attrs) == 0 && attrs != IntPtr.Zero)
        {
            uint d3dAware;
            bool hasD3D = GetU32Attr(attrs, MF_SA_D3D11_AWARE, out d3dAware);
            L("  MF_SA_D3D11_AWARE=" + (hasD3D ? d3dAware.ToString() : "(absent)") + "（只是声明位，系统内存 NV12 已实测可用）");
            Guid k = MF_TRANSFORM_ASYNC_UNLOCK;
            Fn<SetUInt32Fn>(attrs, A_SET_UINT32)(attrs, ref k, 1);
            Release(attrs);
        }

        // 先输出后输入（MF 的顺序要求）
        IntPtr outType = BuildOutType(outW, outH, targetFps, kbps * 1000, true);
        int rcOut = Fn<SetTypeFn>(transform, T_SET_OUTPUT_TYPE)(transform, 0, outType, 0);
        if (rcOut != 0)
        {
            Release(outType);
            outType = BuildOutType(outW, outH, targetFps, kbps * 1000, false);
            rcOut = Fn<SetTypeFn>(transform, T_SET_OUTPUT_TYPE)(transform, 0, outType, 0);
        }
        Release(outType);
        L("  SetOutputType(HEVC/" + outW + "x" + outH + "@" + targetFps + " " + kbps + "kbps) rc=" + Hr(rcOut));
        if (rcOut != 0) return false;

        IntPtr inType = BuildInType(outW, outH, targetFps);
        int rcIn = Fn<SetTypeFn>(transform, T_SET_INPUT_TYPE)(transform, 0, inType, 0);
        Release(inType);
        L("  SetInputType(NV12/" + outW + "x" + outH + ") rc=" + Hr(rcIn));
        if (rcIn != 0) return false;

        MFT_INPUT_STREAM_INFO ii;
        Fn<GetInInfoFn>(transform, T_GET_INPUT_STREAM_INFO)(transform, 0, out ii);
        MFT_OUTPUT_STREAM_INFO oi;
        Fn<GetOutInfoFn>(transform, T_GET_OUTPUT_STREAM_INFO)(transform, 0, out oi);
        providesSamples = (oi.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) != 0;
        outCbSize = (int)oi.cbSize;
        L("  GetOutputStreamInfo flags=0x" + oi.dwFlags.ToString("X8") + " cbSize=" + oi.cbSize
          + " → PROVIDES_SAMPLES=" + (providesSamples ? "YES(pSample 传 NULL)" : "no")
          + " CAN_PROVIDE=" + ((oi.dwFlags & MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES) != 0 ? "yes" : "no")
          + "  InFlags=0x" + ii.dwFlags.ToString("X8"));

        Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_BEGIN_STREAMING, IntPtr.Zero);
        Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_START_OF_STREAM, IntPtr.Zero);
        return true;
    }

    // ================================================================ 抓帧 + 缩放（GPU）
    // 抓到新帧才做 VP：桌面没变化时 nv12Tex 里仍是上次的内容，直接复用它回读。
    // 输入视图按帧建（源纹理每次都是新拿到的 duplication surface，和 nvenc-dual 一致）。
    private static bool GrabAndBlit(int waitMs, out string err)
    {
        err = null;
        SharpDX.DXGI.Resource res = null;
        SharpDX.Direct3D11.Texture2D tex = null;
        SharpDX.Direct3D11.VideoProcessorInputView iv = null;
        bool acquired = false;
        try
        {
            SharpDX.DXGI.OutputDuplicateFrameInformation fi;
            var hr = dup.TryAcquireNextFrame(waitMs, out fi, out res);
            if (hr.Failure || hr.Code == SharpDX.DXGI.ResultCode.WaitTimeout.Code) return false;
            acquired = true;
            tex = res.QueryInterface<SharpDX.Direct3D11.Texture2D>();

            var inDesc = new SharpDX.Direct3D11.VideoProcessorInputViewDescription
            {
                FourCC = 0,
                Dimension = SharpDX.Direct3D11.VpivDimension.Texture2D,
                Texture2D = new SharpDX.Direct3D11.Texture2DVpiv { MipSlice = 0, ArraySlice = 0 }
            };
            vdev.CreateVideoProcessorInputView(tex, venum, inDesc, out iv);
            var stream = new SharpDX.Direct3D11.VideoProcessorStream
            {
                Enable = true,
                OutputIndex = 0,
                InputFrameOrField = 0,
                PastFrames = 0,
                FutureFrames = 0,
                PInputSurface = iv
            };
            vctx.VideoProcessorBlt(vproc, outView, 0, 1, new SharpDX.Direct3D11.VideoProcessorStream[] { stream });
            return true;
        }
        catch (Exception ex) { err = ex.GetType().Name + ": " + ex.Message; return false; }
        finally
        {
            if (iv != null) { try { iv.Dispose(); } catch { } }
            if (tex != null) { try { tex.Dispose(); } catch { } }
            if (res != null) { try { res.Dispose(); } catch { } }
            if (acquired) { try { dup.ReleaseFrame(); } catch { } }
        }
    }

    // 回读第一步：把 GPU 上的 NV12 渲染目标拷进 staging 槽（**只提交 GPU 命令，不等**）。
    // 分段计时进 tg[]：0=CopyResource 1=Map 2=memcpy 3=Unmap，便于定位驱动慢在哪一步
    private static long[] tg = new long[4];
    private static readonly Stopwatch TgSw = Stopwatch.StartNew();

    private static void StageCopy(int slot)
    {
        long t = TgSw.ElapsedTicks;
        dev.ImmediateContext.CopyResource(nv12Tex, stagings[slot]);
        tg[0] += TgSw.ElapsedTicks - t;
    }

    // 回读第二步：Map 那个**上一轮就发起过拷贝**的槽 → 逐平面 RtlMoveMemory 进 MF 的 memory buffer。
    // 双槽轮换的关键就是这里：Map 等的是上一帧的拷贝（16.6ms 前提交，早完成）→ 不再阻塞。
    private static void DownloadFrom(int slot, IntPtr dst, out int rowPitch, out int copied)
    {
        long t = TgSw.ElapsedTicks;
        DataBox box = dev.ImmediateContext.MapSubresource(stagings[slot], 0,
            SharpDX.Direct3D11.MapMode.Read, SharpDX.Direct3D11.MapFlags.None);
        long mapTicks = TgSw.ElapsedTicks - t;
        tg[1] += mapTicks;
        if (mapTicks > 20000) mapStall++;      // >2ms 记为"真的在等 GPU"
        if (mapTicks > mapTicksMax) mapTicksMax = mapTicks;
        t = TgSw.ElapsedTicks;
        try
        {
            rowPitch = box.RowPitch;
            copied = 0;
            IntPtr p = box.DataPointer;
            int ySize = outW * outH;
            if (box.RowPitch == outW)
            {
                RtlMoveMemory(dst, p, new IntPtr(ySize + ySize / 2));
                copied = ySize + ySize / 2;
            }
            else
            {
                for (int y = 0; y < outH; y++)
                    RtlMoveMemory(IntPtr.Add(dst, y * outW), IntPtr.Add(p, y * box.RowPitch), new IntPtr(outW));
                IntPtr cs = IntPtr.Add(p, box.RowPitch * outH);
                IntPtr cd = IntPtr.Add(dst, ySize);
                for (int y = 0; y < outH / 2; y++)
                    RtlMoveMemory(IntPtr.Add(cd, y * outW), IntPtr.Add(cs, y * box.RowPitch), new IntPtr(outW));
                copied = ySize + ySize / 2;
            }
        }
        finally
        {
            tg[2] += TgSw.ElapsedTicks - t; t = TgSw.ElapsedTicks;
            dev.ImmediateContext.UnmapSubresource(stagings[slot], 0);
            tg[3] += TgSw.ElapsedTicks - t;
        }
    }

    // ================================================================ 喂一帧给 MF
    // 拆成两段，便于把"抓帧+缩放+回读"的 CPU 单独量出来（不含 MF 编码本身）：
    //   PrepareNv12 : MFCreateMemoryBuffer → Lock → 回读 NV12(slot) → SetCurrentLength → 建 sample
    //   SubmitEx    : ProcessInput（异步 MFT 的 MF_E_NOTACCEPTING 要边取输出边重试）
    private static bool PrepareNv12(int slot, long sampleTime, long sampleDur, out IntPtr buf, out IntPtr sample, out string err)
    {
        buf = IntPtr.Zero; sample = IntPtr.Zero; err = null;
        int size = outW * outH * 3 / 2;
        int rc = MFCreateMemoryBuffer((uint)size, out buf);
        if (rc != 0) { err = "MFCreateMemoryBuffer=" + Hr(rc); return false; }
        IntPtr p; uint maxLen, curLen;
        rc = Fn<LockFn>(buf, B_LOCK)(buf, out p, out maxLen, out curLen);
        if (rc != 0) { err = "IMFMediaBuffer.Lock=" + Hr(rc); return false; }
        int rowPitch, copied;
        try { DownloadFrom(slot, p, out rowPitch, out copied); }
        catch (Exception ex) { err = "DownloadFrom: " + ex.GetType().Name + ": " + ex.Message; return false; }
        finally { Fn<UnlockFn>(buf, B_UNLOCK)(buf); }
        if (copied <= 0) { err = "DownloadFrom copied=0"; return false; }
        Fn<SetCurrentLengthFn>(buf, B_SET_CURRENT_LENGTH)(buf, (uint)copied);

        rc = MFCreateSample(out sample);
        if (rc != 0) { err = "MFCreateSample=" + Hr(rc); return false; }
        Fn<AddBufferFn>(sample, S_ADD_BUFFER)(sample, buf);
        Fn<SetSampleTimeFn>(sample, S_SET_SAMPLE_TIME)(sample, sampleTime);
        Fn<SetSampleDurationFn>(sample, S_SET_SAMPLE_DURATION)(sample, sampleDur);
        return true;
    }

    // 0 = 已喂进去   1 = 本帧丢掉（编码器一直忙，不致命）   2 = 致命错误
    //
    // 2026-11-20 实测：NVIDIA HEVC Encoder MFT 是**异步 MFT**（QI 能拿到 IMFMediaEventGenerator），
    // 输入队列一满 ProcessInput 就返回 MF_E_NOTACCEPTING(0xC00D36B5)。原来"先 Drain 再重试一次"
    // 的第二帧就失败（ProcessInput=0xC00D36B5）。这里改成"边取输出边重试"，最多等一个约 3 帧的预算。
    private static int SubmitEx(IntPtr sample, out string err)
    {
        err = null;
        var swSub = Stopwatch.StartNew();
        for (int attempt = 0; ; attempt++)
        {
            int rc = Fn<ProcessInputFn>(transform, T_PROCESS_INPUT)(transform, 0, sample, 0);
            if (rc == 0) { if (attempt > 0) notAcceptRetry++; return 0; }
            if (rc != MF_E_NOTACCEPTING) { err = "ProcessInput=" + Hr(rc); return 2; }
            notAccept++;
            DrainOutputs();
            if (swSub.Elapsed.TotalMilliseconds > 50.0) { err = "ProcessInput 持续 MF_E_NOTACCEPTING"; return 1; }
            if (attempt < 8) Thread.Sleep(0); else Thread.Sleep(1);
        }
    }

    // ================================================================ 取输出（写成 Annex-B）
    private static byte[] frameBuf = new byte[1 << 20];

    private static void DrainOutputs()
    {
        var bufs = new MFT_OUTPUT_DATA_BUFFER[1];
        for (int guard = 0; guard < 64; guard++)
        {
            IntPtr sample = IntPtr.Zero, buffer = IntPtr.Zero;
            bool ownSample = false;
            try
            {
                if (!providesSamples)
                {
                    if (MFCreateSample(out sample) != 0) return;
                    ownSample = true;
                    if (MFCreateMemoryBuffer((uint)Math.Max(outCbSize, outW * outH * 3 / 2 + (1 << 20)), out buffer) != 0) return;
                    Fn<AddBufferFn>(sample, S_ADD_BUFFER)(sample, buffer);
                }

                bufs[0] = new MFT_OUTPUT_DATA_BUFFER();
                bufs[0].dwStreamID = 0;
                bufs[0].pSample = sample;
                bufs[0].dwStatus = 0;
                bufs[0].pEvents = IntPtr.Zero;

                uint status;
                int rc = Fn<ProcessOutputFn>(transform, T_PROCESS_OUTPUT)(transform, 0, 1, bufs, out status);
                if (rc == MF_E_TRANSFORM_NEED_MORE_INPUT) return;
                if (rc == MF_E_TRANSFORM_STREAM_CHANGE) { L("    [ProcessOutput] MF_E_TRANSFORM_STREAM_CHANGE"); continue; }
                // 坑 2：当作"暂无输出"
                if (rc == E_UNEXPECTED_HR) { outSoft++; return; }
                if (rc != 0)
                {
                    L("    [ProcessOutput] rc=" + Hr(rc) + " status=" + status);
                    return;
                }

                IntPtr got = bufs[0].pSample != IntPtr.Zero ? bufs[0].pSample : sample;
                if (got != IntPtr.Zero) EmitSample(got);

                if (bufs[0].pSample != IntPtr.Zero && bufs[0].pSample != sample) Release(bufs[0].pSample);
                if (bufs[0].pEvents != IntPtr.Zero) Release(bufs[0].pEvents);
            }
            finally
            {
                if (ownSample) { Release(buffer); Release(sample); }
            }
        }
    }

    private static void EmitSample(IntPtr sample)
    {
        uint len;
        if (Fn<GetTotalLengthFn>(sample, S_GET_TOTAL_LENGTH)(sample, out len) != 0 || len == 0) return;
        IntPtr cb;
        if (Fn<ConvertToContiguousBufferFn>(sample, S_CONVERT_TO_CONTIGUOUS)(sample, out cb) != 0 || cb == IntPtr.Zero) return;
        try
        {
            IntPtr p; uint maxLen, curLen;
            if (Fn<LockFn>(cb, B_LOCK)(cb, out p, out maxLen, out curLen) != 0) return;
            try
            {
                int n = (int)len;
                if (frameBuf.Length < n) frameBuf = new byte[n + 4096];
                Marshal.Copy(p, frameBuf, 0, n);
                long before = encBytes;
                bool isKey;
                WriteAnnexB(frameBuf, n, out isKey);
                encFrames++;
                if (encFrames == 1) firstFrameBytes = encBytes - before;
                if (isKey) keyFrames++;
            }
            finally { Fn<UnlockFn>(cb, B_UNLOCK)(cb); }
        }
        finally { Release(cb); }
    }

    // MF 输出一般是 Annex-B；若是 AVCC（4 字节长度前缀）就在这里转换。
    // 每帧保证以 4 字节起始码 00 00 00 01 开头（3 字节起始码补 1 个 0）。
    private static void WriteAnnexB(byte[] d, int n, out bool isKey)
    {
        isKey = LooksLikeKeyframe(d, Math.Min(n, 400));
        int sc = StartCodeLen(d, n);
        if (sc == 4) { outFile.Write(d, 0, n); encBytes += n; return; }
        if (sc == 3) { outFile.Write(StartCode4, 0, 4); outFile.Write(d, 3, n - 3); encBytes += n + 1; return; }
        // AVCC
        int i = 0;
        while (i + 4 <= n)
        {
            uint len = ((uint)d[i] << 24) | ((uint)d[i + 1] << 16) | ((uint)d[i + 2] << 8) | d[i + 3];
            i += 4;
            if (len == 0 || (long)i + len > n) break;
            outFile.Write(StartCode4, 0, 4);
            outFile.Write(d, i, (int)len);
            encBytes += 4 + len;
            i += (int)len;
        }
    }

    private static int StartCodeLen(byte[] d, int n)
    {
        if (n >= 4 && d[0] == 0 && d[1] == 0 && d[2] == 0 && d[3] == 1) return 4;
        if (n >= 3 && d[0] == 0 && d[1] == 0 && d[2] == 1) return 3;
        return 0;
    }

    // 坑 5：AMD 每帧以 AUD(35) 开头 —— 不能只看第一个 NAL，要扫前 400 字节
    private static bool LooksLikeKeyframe(byte[] d, int n)
    {
        int i = 0;
        while (i + 4 < n)
        {
            int sc = -1;
            if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1) sc = 3;
            else if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 0 && d[i + 3] == 1) sc = 4;
            if (sc < 0) { i++; continue; }
            int h = i + sc;
            if (h + 1 >= n) break;
            int nalType = (d[h] >> 1) & 0x3F;
            if (nalType == 32 || nalType == 33 || nalType == 34 || nalType == 19 || nalType == 20) return true;
            i = h + 1;
        }
        return false;
    }

    // ================================================================ Main
    private static int Main(string[] args)
    {
        if (args.Length < 7 || args[0] != "test")
        {
            Console.WriteLine("usage: mf-dual.exe test <W> <H> <fps> <kbps> <outPath> <seconds>");
            return 2;
        }
        outW = int.Parse(args[1]);
        outH = int.Parse(args[2]);
        targetFps = int.Parse(args[3]);
        kbps = int.Parse(args[4]);
        string outPath = args[5];
        double seconds = double.Parse(args[6]);
        if (seconds <= 0) seconds = 3;

        try { timeBeginPeriod(1); } catch { }
        try { SetProcessDpiAwarenessContext(DPI_PER_MONITOR_V2); } catch { }   // 拿物理像素（2560x1600），不是 DPI 缩放后的 1707x1067

        L("=== mf-dual: DXGI -> VideoProcessor(NV12) -> MF HEVC 硬编 ===");
        L("time " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
        L("目标 " + outW + "x" + outH + "@" + targetFps + " " + kbps + "kbps " + seconds.ToString("F1") + "s → " + outPath);

        int rcMf = MFStartup(MF_VERSION, 0);
        L("MFStartup rc=" + Hr(rcMf));
        if (rcMf != 0) return 1;

        int exit = 1;
        try
        {
            // 1) MFT 枚举 + 选型
            int enumRc;
            List<Candidate> all = EnumHevcEncoders(out enumRc);
            L("MFTEnumEx(HEVC encoder) rc=" + Hr(enumRc) + " count=" + all.Count);
            for (int i = 0; i < all.Count; i++) L("  [" + i + "] " + (all[i].Name ?? "(name unreadable)"));
            // 按优先级逐个**真试**：第一个能激活 + 配置成功的才是入选者。
            // （MFT 注册表里可能挂着"硬件已经不在"的编码器，例如 AMD 核显消失后的 AMDh265Encoder）
            List<Candidate> order = OrderEncoders(all);
            Candidate pick = null;
            for (int i = 0; i < order.Count; i++)
            {
                L("尝试 MFT[" + i + "] = " + (order[i].Name ?? "?"));
                if (InitEncoder(order[i])) { pick = order[i]; break; }
                L("  → 该 MFT 不可用（激活/配置失败），换下一个");
                Release(transform);
                transform = IntPtr.Zero;
            }
            if (pick == null) { L("!! 没有可用的 HEVC 编码 MFT"); return 1; }
            mftName = pick.Name ?? "?";
            L("选中 MFT = " + mftName + "（优先级 AMD > Intel > NVIDIA > Microsoft HEVC DX12，激活失败自动顺延）");
            foreach (var c in all) if (!object.ReferenceEquals(c, pick)) Release(c.Ptr);

            // 2) DXGI：选有显示输出的适配器
            if (!InitDxgi()) return 1;

            // 3) VideoProcessor + NV12 纹理
            if (!InitVideoProc()) return 1;

            // 4) MF 编码器已在选型循环里完成（先输出后输入）

            // 5) 输出文件
            outFile = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20);

            // 先把画面拿进来：桌面静止时 DuplicateOutput 不给帧，所以这里允许等一会儿
            string capErr;
            bool primed = false;
            for (int i = 0; i < 20 && !primed; i++) primed = GrabAndBlit(150, out capErr);
            L("预抓首帧 = " + (primed ? "ok" : "桌面静止（无变化帧）；首帧内容可能偏黑，码流仍然有效"));

            // 6) 主循环（坑 6：造帧/预处理不算进 fps 计时窗口 → 计时从第一帧喂入开始）
            var proc = Process.GetCurrentProcess();
            TimeSpan cpu0 = proc.TotalProcessorTime;
            var sw = Stopwatch.StartNew();
            int totalFrames = (int)Math.Round(targetFps * seconds);
            if (totalFrames <= 0) totalFrames = 1;
            double frameMs = 1000.0 / targetFps;
            long frameDur = 10000000L / targetFps;

            long capCpuTicks = 0;
            double capWallMs = 0;
            long tgGrab = 0, tgDl = 0, tgMf = 0, tgDrain = 0;
            double peakCpu = 0;
            TimeSpan winCpu = cpu0;
            double winAt = 0;
            string fail = null;
            int fed = 0;

            for (int f = 0; f < totalFrames; f++)
            {
                double targetMs = (f + 1) * frameMs;
                double remain = targetMs - sw.Elapsed.TotalMilliseconds;
                if (remain > 2.0) Thread.Sleep((int)(remain - 1.0));
                while (sw.Elapsed.TotalMilliseconds < targetMs) Thread.SpinWait(40);

                // ---- 计时窗口：抓帧 + VP 缩放/转换 + 回读（不含 MF 编码） ----
                long c0 = proc.TotalProcessorTime.Ticks;
                long t0 = sw.Elapsed.Ticks;

                bool got = GrabAndBlit(0, out capErr);
                if (got) capGrabbed++; else dupFrames++;

                // ★ 双 staging 第 1 步：本帧画面拷进 staging[stageNow]。
                //   CopyResource 只是把命令丢进 GPU 队列就返回（不等），所以这一步 CPU 几乎不花时间。
                StageCopy(stageNow);
                long t1 = sw.Elapsed.Ticks; tgGrab += t1 - t0;

                // ★ 双 staging 第 2 步：本轮回读的是**上一轮**已经拷好的那块（GPU 早在 ~16ms 前就完成了，
                //   Map 不会再阻塞）。内容因此滞后 1 帧，但吞吐不受影响（尾帧在循环外补发）。
                int readSlot = stagePrev;
                stagePrev = stageNow;
                stageNow ^= 1;
                if (readSlot < 0) continue;    // 第 1 帧没有"上一帧"可读，只把拷贝排进队列

                long sampleTime = sw.Elapsed.Ticks;
                IntPtr buf, sample;
                string feedErr;
                if (!PrepareNv12(readSlot, sampleTime, frameDur, out buf, out sample, out feedErr))
                {
                    if (buf != IntPtr.Zero) Release(buf);
                    if (sample != IntPtr.Zero) Release(sample);
                    fail = feedErr; break;
                }
                long t3 = sw.Elapsed.Ticks; tgDl += t3 - t1;
                long cCapEnd = proc.TotalProcessorTime.Ticks;

                int submitRc = SubmitEx(sample, out feedErr);
                Release(sample);
                Release(buf);
                long t4 = sw.Elapsed.Ticks; tgMf += t4 - t3;
                if (submitRc == 2) { fail = feedErr; break; }
                if (submitRc == 1) { drops++; continue; }
                fed++;

                capCpuTicks += cCapEnd - c0;
                capWallMs += (t3 - t0) / 10000.0;

                DrainOutputs();
                long t5 = sw.Elapsed.Ticks; tgDrain += t5 - t4;

                // 峰值 CPU：0.5 秒窗口
                double nowSec = sw.Elapsed.TotalSeconds;
                if (nowSec - winAt >= 0.5)
                {
                    double cores = (proc.TotalProcessorTime - winCpu).TotalSeconds / (nowSec - winAt);
                    if (cores > peakCpu) peakCpu = cores;
                    winCpu = proc.TotalProcessorTime;
                    winAt = nowSec;
                }
            }
            double loopWall = sw.Elapsed.TotalSeconds;   // 定速循环自己的时长（不含下面的冲尾）

            // 6b) 尾帧：最后一轮那个 CopyResource 还没被回读过，补发一帧（内容 = 最后一帧）
            if (fail == null && stagePrev >= 0)
            {
                IntPtr fbuf, fsample; string ferr;
                if (PrepareNv12(stagePrev, sw.Elapsed.Ticks, frameDur, out fbuf, out fsample, out ferr))
                {
                    int frc = SubmitEx(fsample, out ferr);
                    Release(fsample); Release(fbuf);
                    if (frc == 0) fed++; else if (frc == 2) fail = ferr;
                }
            }

            // 7) EOS 冲尾（坑 3：真实 sleep 才吐尾帧）
            Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_END_OF_STREAM, IntPtr.Zero);
            int idle = 0;
            for (int i = 0; i < 200; i++)
            {
                long before = encFrames;
                DrainOutputs();
                if (encFrames == before) { if (++idle >= 5) break; Thread.Sleep(20); }
                else { idle = 0; Thread.Sleep(1); }
            }
            Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_END_OF_STREAM, IntPtr.Zero);
            Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_END_STREAMING, IntPtr.Zero);

            sw.Stop();
            if (outFile != null) { outFile.Flush(); outFile.Close(); outFile = null; }

            double wall = sw.Elapsed.TotalSeconds;
            TimeSpan cpuAll = Process.GetCurrentProcess().TotalProcessorTime - cpu0;
            double cpuAvg = wall > 0.0001 ? cpuAll.TotalSeconds / wall : 0;
            double capCores = wall > 0.0001 ? (capCpuTicks / 10000000.0) / wall : 0;

            L("");
            L("=== RESULT ===");
            L("adapter      = " + adapterName + "  (desktop " + srcW + "x" + srcH + ")");
            L("mft          = " + mftName);
            L("mode         = " + outW + "x" + outH + "@" + targetFps + " " + kbps + "kbps");
            L("frames_fed   = " + fed + "  frames_out = " + encFrames + "  keyframes(rough) = " + keyFrames);
            L("target_fps   = " + targetFps + "  actual_fps = " + (wall > 0.0001 ? (encFrames / wall).ToString("F1") : "?")
              + "  fps_loop = " + (loopWall > 0.0001 ? (fed / loopWall).ToString("F1") : "?")
              + "  capture_fps = " + (wall > 0.0001 ? (capGrabbed / wall).ToString("F1") : "?")
              + "  (grabbed=" + capGrabbed + " dup=" + dupFrames + ")");
            L("staging      = 双槽轮换 x2  map_stall(>2ms) = " + mapStall
              + "  map_max_ms = " + (mapTicksMax / 10000.0).ToString("F2")
              + "  not_accept = " + notAccept + "  retried_ok = " + notAcceptRetry + "  drops = " + drops);
            L("bytes        = " + encBytes + "  first_frame = " + firstFrameBytes);
            L("cpu_avg_cores= " + cpuAvg.ToString("F2") + "  cpu_peak_cores = " + peakCpu.ToString("F2")
              + "  cap_stage_cores = " + capCores.ToString("F2") + "  (capture+scale+readback only)");
            double nf = fed > 0 ? fed : 1;
            L("stage_ms/f   = grab+blit=" + (tgGrab / 10000.0 / nf).ToString("F2")
              + " readback=" + (tgDl / 10000.0 / nf).ToString("F2")
              + " mf_submit=" + (tgMf / 10000.0 / nf).ToString("F2")
              + " drain=" + (tgDrain / 10000.0 / nf).ToString("F2")
              + "  | cap_window=" + (capWallMs / nf).ToString("F2") + "ms/f");
            L("readback_ms/f= copyres=" + (tg[0] / 10000.0 / nf).ToString("F2")
              + " map=" + (tg[1] / 10000.0 / nf).ToString("F2")
              + " memcpy=" + (tg[2] / 10000.0 / nf).ToString("F2")
              + " unmap=" + (tg[3] / 10000.0 / nf).ToString("F2"));
            L("wall         = " + wall.ToString("F3") + "s  out_soft(E_UNEXPECTED) = " + outSoft);
            L("videoproc    = " + vpNote);
            L("out          = " + outPath);
            if (fail != null) L("FAIL         = " + fail);

            bool pass = (fail == null) && encFrames > 0 && encBytes > 0 && firstFrameBytes > 0;
            L(pass ? "PASS: 编码闭环完成" : "FAIL: 闭环未完成");
            exit = pass ? 0 : 1;
        }
        catch (Exception ex)
        {
            L("!! 异常 " + ex.GetType().Name + ": " + ex.Message);
            L(ex.StackTrace);
            exit = 1;
        }
        finally
        {
            try { if (outFile != null) { outFile.Flush(); outFile.Close(); } } catch { }
            Release(transform);
            transform = IntPtr.Zero;
            try { MFShutdown(); } catch { }
            try { timeEndPeriod(1); } catch { }
            DumpReport();
        }
        return exit;
    }

    private static void DumpReport()
    {
        try
        {
            string path = Path.Combine(Path.GetTempPath(), "mf-dual-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".txt");
            File.WriteAllText(path, Log.ToString(), new UTF8Encoding(false));
            Console.WriteLine("REPORT=" + path);
        }
        catch (Exception ex) { Console.WriteLine("REPORT-WRITE-FAIL " + ex.GetType().Name); }
        Console.Out.Flush();
    }
}
