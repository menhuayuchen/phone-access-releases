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
//   mf-dual.exe x <W> <H> <seconds> <fps> <kbps> <hevc|h264> <vbr|cbr> ws
//   例：mf-dual.exe x 1280 800 86400 60 12000 hevc vbr ws > ws.bin
//
// 说明：只做原型验证，不连生产服务、不碰 8660 / capture.exe / nvenc.exe。
//
// ============================================================================
// 2026-11-20 新增两个能力（本次改动）：
//
// ① ws 模式 —— 与 app/nvenc-dual.cs 的 ws 模式**字节级一致**，可直接接服务端：
//    · 首帧前先写一行 init JSON（UTF-8 + '\n'），字段与顺序照抄 nvenc-dual：
//        {"type":"h264-init","codec":"hvc1.1.6.L153.90","kind":"hevc",
//         "sampleEntry":"hvc1","description":"<base64 hvcC>",
//         "timescale":90000,"width":W,"height":H}
//      HEVC 用 hvcC（VPS/SPS/PPS 三数组），H.264 用 avcC（SPS/PPS）+ avc1.PPCCLL。
//    · 每帧：9 字节头 + 负载（与 nvenc-dual 同一行代码逻辑）
//        ts u32BE ‖ flags u8 ‖ len u32BE       ts = 启动后经过的**微秒**（低 32 位）
//        flags bit0 = 1 表示关键帧（HEVC 19/20、H.264 5）；参数集不进负载（只在 init 里）
//      负载是 AVCC（4 字节大端长度前缀），Annex-B 的起始码在这里全部剥掉。
//    · stdout 只写二进制协议；日志一律 stderr（沿用 nvenc-dual 的
//      `Console.SetOut(Console.Error)` + `Console.OpenStandardOutput()` 做法）。
//    · seconds 给个很大的数（如 86400）= 常驻，直到 stdin 关闭或被 kill。
//      另外支持 stdin 收 {"key":1} → 立刻强制一个 IDR（服务端切换/丢包恢复用）。
//
// ② GOP = fps×2（生产硬要求，2 秒一个 IDR）：
//    用 ICodecAPI::SetValue(CODECAPI_AVEncMPVGOPSize = fps*2) 设 MFT 的周期 IDR；
//    若该 MFT 不支持（IsSupported 返回非 S_OK / SetValue 失败），自动退化成
//    "每 fps*2 帧主动强制一个 IDR"（ICodecAPI AVEncVideoForceKeyFrame），保证间隔仍是 2 秒。
//    test 模式同样生效，所以 `test` 出的 .h265 可以直接扫 NAL 验证 IRAP 间隔。
//    可选参数：--gop-seconds N（默认 2）。
//
// 不变的东西：适配器选择（有显示输出 + DuplicateOutput 成功）、MFT 选型顺延、
// 双 staging 回读、GPU VideoProcessor 缩放、test 模式的 Annex-B 文件输出。
// ============================================================================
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
    private static readonly Guid MFVideoFormat_H264 = FourCC("H264");

    // ---- ICodecAPI（GOP 控制 + 强制 IDR）----
    // 槽位：0-2 IUnknown，3 IsSupported，4 IsModifiable，5 GetParameterRange，6 GetParameterValues，
    //       7 GetDefaultValue，8 GetValue，9 SetValue，10 RegisterForEvent …
    private const int C_IS_SUPPORTED = 3;
    private const int C_GET_VALUE = 8;
    private const int C_SET_VALUE = 9;
    private const short VT_UI4 = 19;
    private const short VT_BOOL = 11;

    private static readonly Guid IID_ICodecAPI = new Guid("901DB4C7-31CE-41A2-85DC-8FA0BF41B8DA");
    // CODECAPI_AVEncMPVGOPSize：周期 IDR 间隔（单位 = 帧）
    private static readonly Guid CODECAPI_AVEncMPVGOPSize = new Guid("95F31B26-95A4-41AA-9303-246A7FC6EEF1");
    // CODECAPI_AVEncVideoForceKeyFrame：让"下一帧"成为关键帧
    private static readonly Guid CODECAPI_AVEncVideoForceKeyFrame = new Guid("398C1B98-08D5-475A-9EF2-267548C0B8E8");
    // CODECAPI_AVEncCommonRateControlMode：0=CBR 2=UnconstrainedVBR
    private static readonly Guid CODECAPI_AVEncCommonRateControlMode = new Guid("1C0608E9-370C-4710-8A58-CB6181C42423");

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

    // ---------- 2026-11-29 媒体优先级（MMCSS + 关电源节流）----------
    // 与 nvenc-dual.cs 同一套做法（那边注释写了完整理由，这里不重复）：
    // 后台的编码进程会被 Win11 降速（效率模式 + 普通优先级），画面一动才掉帧。
    //   ① 进程 AboveNormal ② 关 EcoQoS/电源节流 ③ 主线程登记 MMCSS "Games"
    // 全部失败即静默，绝不影响出帧。
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetPriorityClass(IntPtr h, uint cls);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetProcessInformation(IntPtr h, int cls, ref PowerThrottlingState st, int size);
    [DllImport("avrt.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern IntPtr AvSetMmThreadCharacteristicsW(string task, ref uint index);

    [StructLayout(LayoutKind.Sequential)]
    private struct PowerThrottlingState { public uint Version; public uint ControlMask; public uint StateMask; }

    private const uint ABOVE_NORMAL_PRIORITY_CLASS = 0x00008000;
    private const int ProcessPowerThrottlingInfo = 4;
    private const uint POWER_THROTTLING_VERSION = 1;
    private const uint POWER_THROTTLING_EXECUTION_SPEED = 0x1;

    private static string MediaBoost()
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
    // IUnknown::QueryInterface（槽 0） —— 从 IMFTransform 拿到 ICodecAPI
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int QueryInterfaceFn(IntPtr self, ref Guid riid, out IntPtr ppv);
    // ICodecAPI 的三个方法（VARIANT 用裸内存传，见下面的 VariantAllocU32）
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int IsSupportedFn(IntPtr self, ref Guid api);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetValueVariantFn(IntPtr self, ref Guid api, IntPtr variant);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetValueVariantFn(IntPtr self, ref Guid api, IntPtr variant);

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

    private static List<Candidate> EnumEncoders(Guid subtype, out int rc)
    {
        rc = 0;
        var list = new List<Candidate>();
        var info = new MFT_REGISTER_TYPE_INFO { guidMajorType = MFMediaType_Video, guidSubtype = subtype };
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
        SetGuidAttr(mt, MF_MT_SUBTYPE, SubtypeOf(codecName));
        SetU32Attr(mt, MF_MT_AVG_BITRATE, (uint)bitrate);
        SetU64Attr(mt, MF_MT_FRAME_SIZE, ((ulong)(uint)w << 32) | (uint)h);
        SetU64Attr(mt, MF_MT_FRAME_RATE, ((ulong)(uint)fps << 32) | 1u);
        SetU32Attr(mt, MF_MT_INTERLACE_MODE, 2);
        SetU64Attr(mt, MF_MT_PIXEL_ASPECT_RATIO, (1UL << 32) | 1UL);
        // HEVC: eAVEncH265VProfile_Main_420_8 = 1（H.264 的 profile 取值不同，这里不硬塞）
        if (withProfile && codecName != "h264") SetU32Attr(mt, MF_MT_MPEG2_PROFILE, 1);
        return mt;
    }

    private static Guid SubtypeOf(string codec)
    {
        return codec == "h264" ? MFVideoFormat_H264 : MFVideoFormat_HEVC;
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
    // 2026-11-26【热改帧率】：服务端自动档按内容调帧率时会发 {"fps":N}。
    // 只改节拍和 sample duration（不重建 MFT 输出类型）—— 实测这条路足够让客户端看到真实帧率变化。
    private static volatile int fpsWant;   // 0 = 不热改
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
    // 2026-11-22【HDR 硬件通路】：让 VideoProcessor 直接吃 FP16（scRGB）→ 输出 NV12，
    // 由硬件做 HDR→SDR（色彩/伽马/映射），省掉"像素着色器 tonemap + BGRA8 中间纹理"那一趟。
    // 建不起来就自动回退到老的着色器路径（hdrVpHdrBroken）。
    private static SharpDX.Direct3D11.VideoContext1 vctx1;
    private static SharpDX.Direct3D11.VideoProcessorEnumerator venumF;   // FP16 输入的枚举器
    private static SharpDX.Direct3D11.VideoProcessor vprocF;             // FP16 输入的处理器
    private static SharpDX.Direct3D11.VideoProcessorOutputView outViewF; // FP16 处理器的输出视图
    private static bool vpHdrReady;
    private static bool vpHdrBroken;
    // 2026-11-22 实测（AMD Radeon 610M，2304×1440 + HDR）：这条路**比着色器 tonemap 慢约 12%**
    // （21.6fps vs 24.7fps，map 42ms vs 36ms）—— 这台核显的硬件 VP 处理 FP16→NV12 并不便宜。
    // 所以默认关闭，只留实验开关 PA_MF_HDR_VP=1（换 Intel/NVIDIA 或新驱动可以再验一次）。
    private static readonly bool vpHdrWanted = Environment.GetEnvironmentVariable("PA_MF_HDR_VP") == "1";
    private static int srcW, srcH;
    private static string vpNote = "否";

    // MF
    private static IntPtr transform = IntPtr.Zero;
    private static bool providesSamples;
    private static int outCbSize;
    private static FileStream outFile;
    private static readonly byte[] StartCode4 = new byte[] { 0, 0, 0, 1 };

    // ---- 模式 / ws 协议状态（2026-11-20）----
    private static bool wsMode;                 // true = ws 模式（stdout 出协议）
    // 2026-11-22【延迟优化】双 staging 原来"回读上一帧"换吞吐（Map 不阻塞），代价是**固定 1 帧管线延迟**
    // （60fps = 16.7ms，对远控跟手是实打实的延迟）。实测 Map 只等 0.36~0.7ms（罕见 4.6ms），
    // 也就是说：为省不到 1ms 的阻塞硬加 16.7ms —— 不划算。现在默认"低延迟"：拷完立刻回读本帧那块。
    // 想恢复老行为：环境变量 PA_MF_STAGE_DELAY=1。
    private static readonly bool noPipeDelay = Environment.GetEnvironmentVariable("PA_MF_STAGE_DELAY") != "1";
    private static bool cbrMode;                // <vbr|cbr>（只在 cbr 时显式设码控模式）
    private static string codecName = "hevc";   // hevc | h264
    private static Stream wsOut;                // 真 stdout（Console.SetOut 之后 OpenStandardOutput 仍是真句柄）
    private static bool wsInitSent;             // init JSON 是否已写
    private static string wsInitJson = "";      // 报告用（不含 description 正文）
    private static long wsInitBytes;            // init 那一行占的字节数
    private static byte[] psVps, psSps, psPps;  // 从码流里抓到的参数集（NALU 含头部）
    private static byte[] wsAvccBuf = new byte[1 << 20];
    // ts：喂进去时按输入顺序记账（µs），取输出时按顺序取 → 时间戳 = 真实时刻（nvenc-dual 同口径）。
    // 用 List + 读指针而不是 Queue：丢帧（MF_E_NOTACCEPTING 超预算）时要把"最后一条"撤掉，
    // Queue 只能从头删，会把顺序搞错。
    private static readonly List<long> tsList = new List<long>();
    private static int tsHead;

    private static void TsPush(long ts) { tsList.Add(ts); }

    private static long TsPop()
    {
        long now = (LoopSw != null ? LoopSw.Elapsed.Ticks : RunSw.Elapsed.Ticks) / 10;
        if (tsHead >= tsList.Count) return now;
        long v = tsList[tsHead++];
        if (tsHead > 8192) { tsList.RemoveRange(0, tsHead); tsHead = 0; }
        return v;
    }

    private static void TsDropLast()
    {
        if (tsList.Count > tsHead) tsList.RemoveAt(tsList.Count - 1);
    }

    // ---- GOP 控制（2026-11-20）----
    private static IntPtr codecApi = IntPtr.Zero;
    private static int gopFrames;               // fps * gopSeconds（默认 fps*2）
    private static double gopSeconds = 2.0;
    private static bool gopByCodecApi;          // true = GOPSize 设置成功；false = 退化到周期性强制 IDR
    private static volatile bool forceKeyNext;  // stdin {"key":1} 或周期强制
    private static int feedIndex;               // 已成功喂入的帧号（强制 IDR 的位置判据）
    private static long wsKeyForceOk, wsKeyForceFail;

    // 统计
    private static long encFrames, encBytes, firstFrameBytes, keyFrames, outSoft;
    private static long capGrabbed, dupFrames;
    private static long notAccept, notAcceptRetry, drops;   // 异步 MFT 的忙/重试/丢帧计数
    // ws 模式 / GOP 实测（本次新增）
    private static long wsFrames, wsKeyFrames, wsBytes;
    private static long outFrameIdx;                        // 输出序号（1 起）
    private static readonly List<long> irapAt = new List<long>();   // 每个 IRAP 是第几帧（输出序号）
    private static volatile bool stdInClosed;               // stdin 关闭 = 该收尾了
    private static double stdinEofAt = -1;                  // EOF 发生的时刻（秒）
    private static readonly Stopwatch RunSw = Stopwatch.StartNew();
    private static Stopwatch LoopSw;                        // 主循环的 sw（ts 的时间基准，和 nvenc-dual 一致）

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
                    catch (Exception ex)
                    {
                        // 生产正在跑零拷贝（2368x1480@90）时，DuplicateOutput 可能报"已被占用"
                        // （E_ACCESSDENIED / 0x80070005）。按约定：**报错并停止，不反复重试**。
                        int hrc = 0;
                        try { hrc = Marshal.GetHRForException(ex); } catch { }
                        if (hrc == unchecked((int)0x80070005) || ex.Message.IndexOf("already", StringComparison.OrdinalIgnoreCase) >= 0
                            || ex.Message.IndexOf("access is denied", StringComparison.OrdinalIgnoreCase) >= 0)
                        {
                            L("!! DuplicateOutput 被拒绝（HRESULT=" + Hr(hrc) + "）= 桌面复制已被占用/无权限。");
                            L("!! 可能是生产 capture 正在抓同一块桌面。按约定停止，不重试。");
                            return false;
                        }
                        L("      该适配器 DuplicateOutput 失败: " + ex.Message);
                        continue;
                    }

                    dup = dp; dp = null;
                    dev = d; d = null;
                    srcW = w; srcH = h;
                    SwitchToHdrIfNeeded(o1);   // 2026-11-21 夜：HDR 桌面换 FP16 + 色调映射（失败自动退回 8bit）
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

    // ---------- 2026-11-21 夜【HDR（方案 A）】：与 nvenc-dual 同一套（FP16 → 软肩 → sRGB → BGRA8） ----------
    // 为什么这个后端也要做：mf-dual 是"桌面在核显（混合显卡/Optimus）"时的生产后端，
    // 原来只用 DuplicateOutput 拿 8bit BGRA8 —— HDR 桌面下等于把高光全裁掉。
    static bool srcHdr;                                   // 当前 duplication 交付 FP16 scRGB（HDR 桌面）
    static readonly bool hdrOff = Environment.GetEnvironmentVariable("PA_HDR_OFF") == "1";
    static readonly bool hdrForce = Environment.GetEnvironmentVariable("PA_HDR_FORCE") == "1";
    static bool hdrBroken;                                // 建不起来 → 本进程永久回退 8bit，绝不让主路反复炸
    static bool csLogged;
    static SharpDX.DXGI.ColorSpaceType curCs = SharpDX.DXGI.ColorSpaceType.RgbFullG22NoneP709;
    static int csCheckAt;
    static SharpDX.Direct3D11.Texture2D tmTex;            // 常驻 BGRA8 目标（尺寸跟抓帧走）
    static SharpDX.Direct3D11.RenderTargetView tmRtv;
    static SharpDX.Direct3D11.ClassLinkage tmLink;
    static SharpDX.Direct3D11.VertexShader tmVS;
    static SharpDX.Direct3D11.PixelShader tmPS;
    static SharpDX.Direct3D11.SamplerState tmSamp;
    static SharpDX.Direct3D11.RasterizerState tmRast;
    static SharpDX.Direct3D11.Buffer tmCB;
    static int tmW, tmH;
    static int tmFrames, tmFails;
    // 2026-11-26【高光 A/B 开关】：与 nvenc-dual.cs **同一份逻辑、同一个文件**（只改这一处，两条路径一致）。
    // mf-dual 同时承担：①混合显卡/纯 A-I 的核显硬编 ②ffmpeg 兜底路的 HDR 预处理器（--pre）。
    // 写 %LOCALAPPDATA%\PhoneAccess\hdr-knee.txt → 下一次起流生效；默认 0.75 行为不变。
    static float TM_KNEE = TmKneeRead();                    // 软肩起点（归一化后，1.0 = SDR 白点）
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
    static float tmScale = 1.0f;                          // = SDR 白点 / 80nits（HDR 关时 1.0）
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

                if (!HdrRebuild()) Console.Error.WriteLine("[hdr] 重建 duplication 失败（下一圈再试）");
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
    // 选完适配器后决定要不要换成「FP16 + 色调映射」那条路。
    // 桌面复制是**单消费者**：必须先放掉 8bit 那个 duplication，才能再要 DuplicateOutput1(FP16)。
    // 任何一步失败都退回 8bit（hdrBroken 置位后本进程不再试），主路不受影响。
    private static void SwitchToHdrIfNeeded(SharpDX.DXGI.Output1 o1)
    {
        if (hdrOff) { Console.Error.WriteLine("[hdr] mf: PA_HDR_OFF=1 → 保持老 8bit"); return; }
        SharpDX.DXGI.ColorSpaceType cs;
        try { cs = ReadColorSpace(o1); } catch { return; }
        curCs = cs; csLogged = true;
        bool wantHdr = IsHdrCs(cs) || hdrForce;
        Console.Error.WriteLine("[hdr] mf: 桌面色彩空间 = " + cs + (IsHdrCs(cs) ? "（HDR）" : "（SDR）")
            + " → " + (wantHdr ? "换 FP16 scRGB + GPU 软肩/sRGB" : "保持老 8bit BGRA8（行为与改前一致）")
            + (hdrForce && !IsHdrCs(cs) ? " [PA_HDR_FORCE=1]" : ""));
        if (!wantHdr) return;
        var old = dup; dup = null;
        if (old != null) { try { old.Dispose(); } catch { } }
        if (TryDupHdr(dev, o1)) return;
        try
        {
            dup = o1.DuplicateOutput(dev);
            srcHdr = false;
            Console.Error.WriteLine("[hdr] mf: 已退回 8bit 桌面复制（HDR 这条路本进程不再尝试）");
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("[hdr] mf: !! 8bit duplication 也拿不回来: " + ex.Message);
            throw;
        }
    }

    // 色彩空间变了（用户开关 HDR）时重建 duplication：先放掉旧的，再走统一的 CreateDup 选路。
    private static bool HdrRebuild()
    {
        if (dup == null || dev == null) return false;
        try
        {
            using (var dxdev = dev.QueryInterface<SharpDX.DXGI.Device>())
            using (var ad = dxdev.Adapter)
            using (var o = ad.GetOutput(0))
            using (var o1 = o.QueryInterface<SharpDX.DXGI.Output1>())
            {
                var old = dup; dup = null;
                if (old != null) { try { old.Dispose(); } catch { } }
                if (CreateDup(dev, o1)) return true;
                dup = o1.DuplicateOutput(dev);
                srcHdr = false;
                return true;
            }
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("[hdr] mf: 重建 duplication 失败（下一圈再试）: " + ex.Message);
            return false;
        }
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
            // 2026-11-26【色彩范围修复 · 与 nvenc-dual 同一结论】：
            // 不显式声明时 VP 输出 **full-range** YUV，而解码端按 **limited(16~235)** 解释 →
            // 实测灰阶 64→56、128→130、192→205、224→242、240→255(裁白)（正好是 (Y-16)*255/219）。
            // 本条同时覆盖两条路径：①mf 核显硬编的 NV12 输入 ②ffmpeg 兜底路的 --pre 预处理器。
            try
            {
                SharpDX.Direct3D11.VideoContext1 _vc1 = null;
                try { _vc1 = dev.ImmediateContext.QueryInterface<SharpDX.Direct3D11.VideoContext1>(); } catch { _vc1 = null; }
                if (_vc1 == null) L("VP 色彩范围：没有 VideoContext1（需 Win10+）→ 保持默认");
                else
                {
                    try
                    {
                        _vc1.VideoProcessorSetStreamColorSpace1(vproc, 0, SharpDX.DXGI.ColorSpaceType.RgbFullG22NoneP709);
                        _vc1.VideoProcessorSetOutputColorSpace1(vproc, SharpDX.DXGI.ColorSpaceType.YcbcrStudioG22LeftP709);
                        L("VP 色彩范围 = limited（YUV Studio 709）· 输入 RGB full sRGB");
                    }
                    finally { _vc1.Dispose(); }
                }
            }
            catch (Exception exCs) { L("VP 色彩范围设置失败（继续默认）: " + exCs.Message); }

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
            // VideoContext1 只在"HDR 硬件通路"里用；拿不到就让 EnsureVpHdr 回退，不影响主流程。
            try { vctx1 = dev.ImmediateContext.QueryInterface<SharpDX.Direct3D11.VideoContext1>(); }
            catch { vctx1 = null; }
            return true;
        }
        catch (Exception ex)
        {
            L("!! VideoProcessor 初始化失败(step " + step + " " + VpStepName[Math.Min(step, 9)] + "): "
              + ex.GetType().Name + ": " + ex.Message);
            return false;
        }
    }

    // 2026-11-22【HDR 硬件通路】：FP16(scRGB) → VideoProcessor → NV12。
    // 老路径是 FP16 →(像素着色器 软肩+sRGB)→ BGRA8 →(VP)→ NV12，多一趟全屏渲染 + 一张 BGRA8 中间纹理；
    // 核显上这两趟很贵（实测 map 等 GPU 10~25ms/帧）。这条路让硬件视频处理器一步做完色彩/伽马/缩放。
    private static bool EnsureVpHdr()
    {
        if (vpHdrReady) return true;
        if (vpHdrBroken || !vpHdrWanted) return false;
        try
        {
            if (vctx1 == null) { vpHdrBroken = true; L("[hdr] 没有 VideoContext1（需 Win10+）→ 保持着色器 tonemap"); return false; }
            var cd = new SharpDX.Direct3D11.VideoProcessorContentDescription
            {
                InputFrameFormat = SharpDX.Direct3D11.VideoFrameFormat.Progressive,
                InputWidth = srcW,
                InputHeight = srcH,
                OutputWidth = outW,
                OutputHeight = outH,
                Usage = SharpDX.Direct3D11.VideoUsage.PlaybackNormal
            };
            vdev.CreateVideoProcessorEnumerator(ref cd, out venumF);
            // 这个版本的 SharpDX 没有 InputFormat 字段（格式由"输入视图"决定），
            // 所以先问一句硬件支不支持 FP16 输入，不支持就老实回退着色器路径。
            {
                int sup = 0;
                venumF.CheckVideoProcessorFormat(SharpDX.DXGI.Format.R16G16B16A16_Float, out sup);
                if ((sup & (int)SharpDX.Direct3D11.VideoProcessorFormatSupport.Input) == 0)
                {
                    vpHdrBroken = true;
                    try { venumF.Dispose(); venumF = null; } catch { }
                    L("[hdr] 这台机器的 VideoProcessor 不支持 FP16 输入 → 回退着色器 tonemap");
                    return false;
                }
            }
            vdev.CreateVideoProcessor(venumF, 0, out vprocF);
            var outDesc = new SharpDX.Direct3D11.VideoProcessorOutputViewDescription
            {
                Dimension = SharpDX.Direct3D11.VpovDimension.Texture2D,
                Texture2D = new SharpDX.Direct3D11.Texture2DVpov { MipSlice = 0 }
            };
            vdev.CreateVideoProcessorOutputView(nv12Tex, venumF, outDesc, out outViewF);
            // 输入声明成 scRGB 线性（DuplicateOutput1 给的 FP16 就是线性 scRGB），
            // 输出声明成 NV12 有限范围 BT.709 —— 中间的 HDR→SDR 转换交给硬件视频处理器。
            vctx1.VideoProcessorSetStreamColorSpace1(vprocF, 0, SharpDX.DXGI.ColorSpaceType.RgbFullG10NoneP709);
            vctx1.VideoProcessorSetOutputColorSpace1(vprocF, SharpDX.DXGI.ColorSpaceType.YcbcrStudioG22LeftP709);
            vpHdrReady = true;
            L("[hdr] 硬件通路启用：VideoProcessor 直接 FP16 scRGB → NV12（省掉着色器 tonemap + BGRA8 中间纹理）");
            return true;
        }
        catch (Exception ex)
        {
            vpHdrBroken = true;
            try { if (vprocF != null) { vprocF.Dispose(); vprocF = null; } } catch { }
            try { if (venumF != null) { venumF.Dispose(); venumF = null; } } catch { }
            try { if (outViewF != null) { outViewF.Dispose(); outViewF = null; } } catch { }
            L("[hdr] 硬件通路建不起来（" + ex.GetType().Name + ": " + ex.Message + "）→ 回退着色器 tonemap");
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

        // ★ GOP 必须在这里设（SetOutputType 之前）：MF 编码器通常在提交输出类型时就把 CODECAPI
        //   配置快照下来，之后再 SetValue 会返回 S_OK 但被静默忽略（实测回读仍是默认 60 帧）。
        CodecApiInitEarly();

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
        L("  SetOutputType(" + codecName.ToUpperInvariant() + "/" + outW + "x" + outH + "@" + targetFps + " " + kbps + "kbps) rc=" + Hr(rcOut));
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

        // GOP 相关设置分两段：
        //   early（在 SetOutputType **之前**，见本函数开头）—— 多数 MF 编码器在这一步就把
        //        CODECAPI 快照进配置，之后再 SetValue 会被静默忽略（2026-11-20 实测踩到）。
        //   late（流已启动、第一帧之前）—— 少数 MFT 只认这里；顺手再确认一次回读。
        CodecApiSetGop("late");
        CodecApiSetRateControl();
        return true;
    }

    // ================================================================ ICodecAPI：GOP = fps*2
    private static IntPtr VariantAllocU32(uint v)
    {
        // VARIANT 在 x64 上是 24 字节：vt 在 +0（VARTYPE=2 字节），联合体按 8 字节对齐 → 数据在 +8
        IntPtr p = Marshal.AllocHGlobal(32);
        for (int i = 0; i < 32; i++) Marshal.WriteByte(p, i, 0);
        Marshal.WriteInt16(p, 0, VT_UI4);
        Marshal.WriteInt32(p, 8, unchecked((int)v));
        return p;
    }

    private static IntPtr VariantAllocBool(bool v)
    {
        IntPtr p = Marshal.AllocHGlobal(32);
        for (int i = 0; i < 32; i++) Marshal.WriteByte(p, i, 0);
        Marshal.WriteInt16(p, 0, VT_BOOL);
        Marshal.WriteInt16(p, 8, v ? (short)-1 : (short)0);   // VARIANT_TRUE = -1
        return p;
    }

    private static bool VariantReadU32(IntPtr p, out uint v)
    {
        v = 0;
        short vt = Marshal.ReadInt16(p, 0);
        if (vt == VT_UI4) { v = unchecked((uint)Marshal.ReadInt32(p, 8)); return true; }
        if (vt == VT_BOOL) { v = unchecked((uint)Marshal.ReadInt16(p, 8)); return true; }
        if (vt == 3 /*VT_I4*/) { v = unchecked((uint)Marshal.ReadInt32(p, 8)); return true; }
        return false;
    }

    private static bool CodecApiSupported(Guid api, out int rc)
    {
        rc = -1;
        if (codecApi == IntPtr.Zero) return false;
        Guid g = api;
        rc = Fn<IsSupportedFn>(codecApi, C_IS_SUPPORTED)(codecApi, ref g);
        return rc == 0;
    }

    private static int CodecApiSetU32(Guid api, uint val, out bool readBack, out uint backVal)
    {
        readBack = false; backVal = 0;
        if (codecApi == IntPtr.Zero) return unchecked((int)0x80004005);   // E_FAIL
        Guid g = api;
        IntPtr v = VariantAllocU32(val);
        IntPtr rv = VariantAllocU32(0);
        try
        {
            int rc = Fn<SetValueVariantFn>(codecApi, C_SET_VALUE)(codecApi, ref g, v);
            if (rc == 0)
            {
                int rcGet = Fn<GetValueVariantFn>(codecApi, C_GET_VALUE)(codecApi, ref g, rv);
                if (rcGet == 0) readBack = VariantReadU32(rv, out backVal);
            }
            return rc;
        }
        finally { Marshal.FreeHGlobal(v); Marshal.FreeHGlobal(rv); }
    }

    private static void CodecApiInitEarly()
    {
        Guid riid = IID_ICodecAPI;
        IntPtr p;
        int rcQi;
        try { rcQi = Fn<QueryInterfaceFn>(transform, 0)(transform, ref riid, out p); }
        catch (Exception ex) { L("  QI(ICodecAPI) 异常: " + ex.GetType().Name); rcQi = -1; p = IntPtr.Zero; }
        if (rcQi != 0 || p == IntPtr.Zero)
        {
            L("  QI(ICodecAPI) rc=" + Hr(rcQi) + " → 拿不到 ICodecAPI，GOP 尽力而为（见报告回读值）");
            codecApi = IntPtr.Zero;
            return;
        }
        codecApi = p;
        CodecApiSetGop("early");
        // 强制 IDR 能力（周期兜底 + stdin {"key":1} 都用它；有的 MFT 直接 E_NOTIMPL）
        int fkRc;
        bool fkSup = CodecApiSupported(CODECAPI_AVEncVideoForceKeyFrame, out fkRc);
        L("  IsSupported(AVEncVideoForceKeyFrame) rc=" + Hr(fkRc) + (fkSup ? "（支持）" : "（不支持）"));
    }

    // 设 GOPSize 并**回读**。rc==0 不代表生效 —— 2026-11-20 实测 NVIDIA HEVC MFT：
    // SetValue(GOPSize=120) 返回 S_OK，回读却是 60（默认 1 秒）→ 只有回读值可信。
    private static void CodecApiSetGop(string when)
    {
        if (codecApi == IntPtr.Zero) return;
        int supRc;
        bool sup = CodecApiSupported(CODECAPI_AVEncMPVGOPSize, out supRc);
        if (!sup)
        {
            L("  [" + when + "] IsSupported(GOPSize) rc=" + Hr(supRc) + "（不支持）");
            return;
        }
        bool back; uint backVal;
        int rcSet = CodecApiSetU32(CODECAPI_AVEncMPVGOPSize, (uint)gopFrames, out back, out backVal);
        bool ok = (rcSet == 0) && (!back || backVal == (uint)gopFrames);
        L("  [" + when + "] SetValue(GOPSize=" + gopFrames + " = " + gopSeconds.ToString("F1") + "s@" + targetFps
          + "fps) rc=" + Hr(rcSet) + "  回读=" + (back ? backVal.ToString() : "?")
          + (ok ? "  ✔ 生效" : "  ✘ 未生效（返回成功但没采纳）"));
        if (ok) gopByCodecApi = true;
        else if (when == "late")
            L("  → GOPSize 最终未生效；退化为每 " + gopFrames + " 帧强制 IDR（若 ForceKeyFrame 也不支持，则间隔由 MFT 默认决定）");
    }

    // 码控模式：只在 cbr 时显式设（vbr 保持 MFT 默认，避免 UnconstrainedVBR 吐巨帧 → 队头阻塞）
    private static void CodecApiSetRateControl()
    {
        if (!cbrMode || codecApi == IntPtr.Zero) return;
        int rcv;
        bool sup = CodecApiSupported(CODECAPI_AVEncCommonRateControlMode, out rcv);
        if (!sup) { L("  IsSupported(RateControlMode) rc=" + Hr(rcv) + " → 保持 MFT 默认码控"); return; }
        bool back; uint backVal;
        int rcSet = CodecApiSetU32(CODECAPI_AVEncCommonRateControlMode, 0, out back, out backVal);   // 0 = CBR
        L("  SetValue(RateControlMode=CBR/0) rc=" + Hr(rcSet) + (back ? "  回读=" + backVal : ""));
    }

    // 让"下一帧"成为 IDR。VT_UI4=1 是文档口径，个别 MFT 只吃 VT_BOOL，两种都试。
    private static bool ForceKeyFrame()
    {
        if (codecApi == IntPtr.Zero) return false;
        Guid g = CODECAPI_AVEncVideoForceKeyFrame;
        IntPtr v = VariantAllocU32(1);
        try
        {
            int rc = Fn<SetValueVariantFn>(codecApi, C_SET_VALUE)(codecApi, ref g, v);
            if (rc == 0) return true;
        }
        finally { Marshal.FreeHGlobal(v); }
        IntPtr b = VariantAllocBool(true);
        try
        {
            int rc = Fn<SetValueVariantFn>(codecApi, C_SET_VALUE)(codecApi, ref g, b);
            return rc == 0;
        }
        finally { Marshal.FreeHGlobal(b); }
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
            HdrCheckColorSpace();   // HDR 开关是运行时的：每 2 秒复查，必要时在这里重建 duplication
            SharpDX.DXGI.OutputDuplicateFrameInformation fi;
            var hr = dup.TryAcquireNextFrame(waitMs, out fi, out res);
            if (hr.Failure || hr.Code == SharpDX.DXGI.ResultCode.WaitTimeout.Code) return false;
            acquired = true;
            tex = res.QueryInterface<SharpDX.Direct3D11.Texture2D>();
            // 【2026-11-21 夜】HDR：FP16 抓帧纹理先过一遍色调映射 → BGRA8，再喂给 VideoProcessor。
            // 映射失败 → hdrBroken 置位并重建（下次 CreateDup 自动走 8bit），本帧跳过。
            // ⚠ 用 useTex 而不是改写 tex：tex 是 duplication 的 surface（必须 Dispose），
            //   色调映射的产物是**常驻** tmTex（绝不能 Dispose，否则下一帧就没目标了）。
            SharpDX.Direct3D11.Texture2D useTex = tex;
            SharpDX.Direct3D11.VideoProcessor useVp = vproc;
            SharpDX.Direct3D11.VideoProcessorEnumerator useNum = venum;
            SharpDX.Direct3D11.VideoProcessorOutputView useOut = outView;
            if (srcHdr)
            {
                // 2026-11-22：优先走硬件通路（FP16 直接进 VideoProcessor）；建不起来才用着色器 tonemap。
                if (EnsureVpHdr())
                {
                    useVp = vprocF; useNum = venumF; useOut = outViewF;
                }
                else
                {
                    var tm = TonemapToSdr(tex);
                    if (tm == null) { hdrBroken = true; HdrRebuild(); return false; }
                    useTex = tm;
                }
            }
            var inDesc = new SharpDX.Direct3D11.VideoProcessorInputViewDescription
            {
                FourCC = 0,
                Dimension = SharpDX.Direct3D11.VpivDimension.Texture2D,
                Texture2D = new SharpDX.Direct3D11.Texture2DVpiv { MipSlice = 0, ArraySlice = 0 }
            };
            vdev.CreateVideoProcessorInputView(useTex, useNum, inDesc, out iv);
            var stream = new SharpDX.Direct3D11.VideoProcessorStream
            {
                Enable = true,
                OutputIndex = 0,
                InputFrameOrField = 0,
                PastFrames = 0,
                FutureFrames = 0,
                PInputSurface = iv
            };
            vctx.VideoProcessorBlt(useVp, useOut, 0, 1, new SharpDX.Direct3D11.VideoProcessorStream[] { stream });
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
    // 2026-11-26【运动探针 · 与 nvenc-dual 同口径】：每 15 帧在 NV12 亮面上按 16 像素抽样算帧差（≈1.6 万点），
    // 打到 stderr `[motion] 0.0012` 给服务端做"自动档按内容调帧率"。这里本来就要 Map 回读，额外成本≈0。
    private static int mTick;
    private static long mLastPrintAt;
    private static byte[] mPrev;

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
            // 2026-11-26【运动探针】在已经 Map 好的亮面上抽样算帧差（额外成本≈0，每 15 帧一次）
            try
            {
                if ((++mTick % 15) == 0 && outW > 16 && outH > 16)
                {
                    int cols = outW / 16 + 1, rows = outH / 16 + 1;
                    if (mPrev == null || mPrev.Length != cols * rows) mPrev = new byte[cols * rows];
                    int k = 0; long sum = 0;
                    for (int yy = 0; yy < outH; yy += 16)
                    {
                        IntPtr row = IntPtr.Add(p, yy * box.RowPitch);
                        for (int xx = 0; xx < outW; xx += 16)
                        {
                            byte v = System.Runtime.InteropServices.Marshal.ReadByte(row, xx);
                            sum += Math.Abs(v - mPrev[k]);
                            mPrev[k++] = v;
                        }
                    }
                    double score = k > 0 ? (sum / (double)k) / 255.0 : 0;
                    long tNow = Environment.TickCount;
                    if (tNow - mLastPrintAt >= 500) { mLastPrintAt = tNow; Console.Error.WriteLine("[motion] " + score.ToString("F4")); }
                }
            }
            catch { }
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
                outFrameIdx++;
                // ts = 喂这帧时的真实时刻（µs），由 tsList 与输入顺序对齐（与 nvenc-dual 同口径）
                long ts = TsPop();
                if (wsMode)
                {
                    byte[] avcc = AnnexBToAvcc(frameBuf, n, out isKey);
                    encFrames++;
                    encBytes += avcc.Length;
                    if (encFrames == 1) firstFrameBytes = avcc.Length;
                    if (isKey) keyFrames++;
                    EmitWsFrame(avcc, ts, isKey);
                }
                else
                {
                    WriteAnnexB(frameBuf, n, out isKey);
                    encFrames++;
                    if (encFrames == 1) firstFrameBytes = encBytes - before;
                    if (isKey) keyFrames++;
                }
                if (isKey) irapAt.Add(outFrameIdx);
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

    // ================================================================ ws 模式：Annex-B → AVCC
    // 这一段**照抄 app/nvenc-dual.cs 的 AnnexBToAvcc / BuildHvcC / BuildAvcC / EmitFrame**：
    // 服务端（screen-server.mjs h264AttachNative）解析的是同一套字节，字段/顺序/位定义不许改。
    private static Stream WsOut()
    {
        if (wsOut == null) wsOut = Console.OpenStandardOutput();
        return wsOut;
    }

    // 返回 AVCC（4 字节大端长度前缀）；同时更新 psVps/psSps/psPps 与 isKey。
    // 注意：参数集 NAL **不进** AVCC（只在 init 的 hvcC/avcC 里），这一点和 nvenc-dual 完全一致。
    private static byte[] AnnexBToAvcc(byte[] data, int dataLen, out bool isKey)
    {
        isKey = false;
        bool h264 = (codecName == "h264");
        // 先收集 NAL 的偏移/长度，不分配一堆小数组
        int cap = 256;
        int[] offs = new int[cap];
        int[] lens = new int[cap];
        int cnt = 0;
        int i = 0;
        while (i < dataLen - 3)
        {
            int start = -1, hdr = 0;
            if (data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 1) { start = i; hdr = 3; }
            else if (i + 3 < dataLen && data[i] == 0 && data[i + 1] == 0 && data[i + 2] == 0 && data[i + 3] == 1) { start = i; hdr = 4; }
            if (start < 0) { i++; continue; }
            int nalStart = start + hdr;
            if (nalStart >= dataLen) break;
            int type = h264 ? (data[nalStart] & 0x1F) : ((data[nalStart] >> 1) & 0x3F);
            int next = dataLen;
            for (int j = nalStart + 1; j < dataLen - 2; j++)
            {
                if (data[j] == 0 && data[j + 1] == 0
                    && (data[j + 2] == 1 || (data[j + 2] == 0 && j + 3 < dataLen && data[j + 3] == 1)))
                { next = j; break; }
            }
            int len = next - nalStart;
            if (len > 0)
            {
                bool isPs = h264 ? (type == 7 || type == 8) : (type == 32 || type == 33 || type == 34);
                if (isPs)
                {
                    byte[] nal = new byte[len];
                    Array.Copy(data, nalStart, nal, 0, len);
                    if (h264)
                    {
                        if (type == 7) psSps = nal; else psPps = nal;
                    }
                    else
                    {
                        if (type == 32) psVps = nal;
                        else if (type == 33) psSps = nal;
                        else psPps = nal;
                    }
                }
                else
                {
                    if (h264) { if (type == 5) isKey = true; }
                    else { if (type == 19 || type == 20) isKey = true; }
                    if (cnt == cap)
                    {
                        cap *= 2;
                        int[] o2 = new int[cap]; Array.Copy(offs, o2, cnt); offs = o2;
                        int[] l2 = new int[cap]; Array.Copy(lens, l2, cnt); lens = l2;
                    }
                    offs[cnt] = nalStart; lens[cnt] = len; cnt++;
                }
            }
            i = next;
        }
        int total = 0;
        for (int k = 0; k < cnt; k++) total += 4 + lens[k];
        if (total == 0) return new byte[0];
        if (wsAvccBuf.Length < total) wsAvccBuf = new byte[total + 4096];
        int o = 0;
        for (int k = 0; k < cnt; k++)
        {
            int len = lens[k];
            wsAvccBuf[o] = (byte)(len >> 24); wsAvccBuf[o + 1] = (byte)(len >> 16);
            wsAvccBuf[o + 2] = (byte)(len >> 8); wsAvccBuf[o + 3] = (byte)len;
            o += 4;
            Array.Copy(data, offs[k], wsAvccBuf, o, len);
            o += len;
        }
        byte[] result = new byte[total];
        Array.Copy(wsAvccBuf, result, total);
        return result;
    }

    private static void WriteArray(MemoryStream ms, int nalType, byte[] nal)
    {
        ms.WriteByte((byte)(0x80 | nalType));
        ms.WriteByte(0x00); ms.WriteByte(0x01);
        ms.WriteByte((byte)(nal.Length >> 8)); ms.WriteByte((byte)(nal.Length & 0xFF));
        ms.Write(nal, 0, nal.Length);
    }

    // HEVCDecoderConfigurationRecord（hvcC）—— 构造方式与 nvenc-dual.cs 的 BuildHvcC 逐字节一致
    private static byte[] BuildHvcC()
    {
        byte[] s = psSps;
        if (s == null || s.Length < 16 || psVps == null || psPps == null) return null;
        int p = 2;   // SPS 含 2 字节 NAL 头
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
        WriteArray(ms, 32, psVps);
        WriteArray(ms, 33, psSps);
        WriteArray(ms, 34, psPps);
        return ms.ToArray();
    }

    // AVCDecoderConfigurationRecord（avcC）—— 与 nvenc-dual.cs 的 BuildAvcC 逐字节一致
    private static byte[] BuildAvcC()
    {
        byte[] s = psSps, p = psPps;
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

    private static string AvcCodecString()
    {
        byte[] s = psSps;
        if (s == null || s.Length < 4) return "avc1.42E01E";
        return "avc1." + s[1].ToString("X2") + s[2].ToString("X2") + s[3].ToString("X2");
    }

    // 写一行 init JSON（字段名/顺序/取值与 nvenc-dual.cs 的 EmitFrame 单路分支完全一致）
    private static void EmitWsInit()
    {
        bool h264 = (codecName == "h264");
        if (h264) { if (psSps == null || psPps == null) return; }
        else { if (psVps == null || psSps == null || psPps == null) return; }
        byte[] desc = h264 ? BuildAvcC() : BuildHvcC();
        if (desc == null) { L("    [ws] 参数集不完整，init 构造失败（desc=null）"); return; }
        string json = "{\"type\":\"h264-init\",\"codec\":\"" + (h264 ? AvcCodecString() : "hvc1.1.6.L153.90")
            + "\",\"kind\":\"" + (h264 ? "h264" : "hevc") + "\",\"sampleEntry\":\"" + (h264 ? "avc1" : "hvc1")
            + "\",\"description\":\"" + Convert.ToBase64String(desc)
            + "\",\"timescale\":90000,\"width\":" + outW + ",\"height\":" + outH + "}\n";
        byte[] jb = Encoding.UTF8.GetBytes(json);
        WsOut().Write(jb, 0, jb.Length);
        WsOut().Flush();
        wsInitSent = true;
        wsInitBytes = jb.Length;
        wsInitJson = "{\"type\":\"h264-init\",\"codec\":\"" + (h264 ? AvcCodecString() : "hvc1.1.6.L153.90")
            + "\",\"kind\":\"" + (h264 ? "h264" : "hevc") + "\",\"sampleEntry\":\"" + (h264 ? "avc1" : "hvc1")
            + "\",\"description\":\"<base64 " + desc.Length + "B>\",\"timescale\":90000,\"width\":" + outW
            + ",\"height\":" + outH + "}";
        L("[ws] init 已写 stdout（" + jb.Length + "B）: " + wsInitJson);
    }

    // 一帧：9 字节头 + AVCC 负载（ts u32BE | flags u8 | len u32BE）
    private static void EmitWsFrame(byte[] avcc, long ts, bool key)
    {
        if (avcc.Length == 0) return;
        if (!wsInitSent) EmitWsInit();
        if (!wsInitSent) return;    // 参数集还没齐，这帧先不发（nvenc-dual 同样处理）
        byte[] head = new byte[9];
        head[0] = (byte)(ts >> 24); head[1] = (byte)(ts >> 16); head[2] = (byte)(ts >> 8); head[3] = (byte)ts;
        head[4] = (byte)(key ? 1 : 0);
        head[5] = (byte)(avcc.Length >> 24); head[6] = (byte)(avcc.Length >> 16);
        head[7] = (byte)(avcc.Length >> 8); head[8] = (byte)avcc.Length;
        WsOut().Write(head, 0, 9);
        WsOut().Write(avcc, 0, avcc.Length);
        WsOut().Flush();
        wsFrames++;
        wsBytes += avcc.Length;
        if (key) wsKeyFrames++;
    }

    // ================================================================ stdin：常驻 + 控制
    // 生产用法：服务端 spawn 时给管道 stdin，服务端一关管道我们就该退出（常驻语义）。
    // 手工 `mf-dual.exe x ... > ws.bin` 时 stdin 常常一启动就是 EOF（不是终端），
    // 所以"启动 1.5 秒内就 EOF"按"没接管道"处理，继续常驻到 seconds 到 / 被 kill。
    private static void StartStdinWatcher()
    {
        var th = new Thread(() =>
        {
            try
            {
                var sr = new StreamReader(Console.OpenStandardInput());
                string line;
                while ((line = sr.ReadLine()) != null)
                {
                    line = line.Trim();
                    if (line.Length == 0) continue;
                    if (line.IndexOf("\"key\"", StringComparison.Ordinal) >= 0)
                    {
                        forceKeyNext = true;
                        Console.Error.WriteLine("[stdin] 收到 IDR 请求");
                        continue;
                    }
                    // 2026-11-26：{"fps":N} → 热改节拍（自动档按内容调帧率用）
                    try
                    {
                        int qi = line.IndexOf("\"fps\"", StringComparison.Ordinal);
                        if (qi >= 0)
                        {
                            int co = line.IndexOf(':', qi);
                            if (co > 0)
                            {
                                int end = co + 1;
                                while (end < line.Length && (char.IsDigit(line[end]) || line[end] == ' ')) end++;
                                int nv;
                                if (int.TryParse(line.Substring(co + 1, end - co - 1).Trim(), out nv) && nv >= 15 && nv <= 240)
                                {
                                    fpsWant = nv;
                                    Console.Error.WriteLine("[stdin] 帧率热改 → " + nv + "fps");
                                    continue;
                                }
                            }
                        }
                    }
                    catch { }
                    // 服务端还会发 {"kbps":..,"fps":..} / {"s2on":..}：mf-dual 暂不支持热改，
                    // 只记一行日志，不退出（不能因为一条控制消息把画面停了）
                    Console.Error.WriteLine("[stdin] 忽略控制: " + line);
                }
            }
            catch (Exception ex) { Console.Error.WriteLine("[stdin] watcher: " + ex.GetType().Name + ": " + ex.Message); }
            stdinEofAt = RunSw.Elapsed.TotalSeconds;
            if (stdinEofAt < 1.5)
            {
                Console.Error.WriteLine("[stdin] 启动即 EOF（没有接管道）→ 按常驻处理，直到 seconds 到或被 kill");
                return;
            }
            Console.Error.WriteLine("[stdin] 管道关闭（t=" + stdinEofAt.ToString("F1") + "s）→ 收尾退出");
            stdInClosed = true;
        });
        th.IsBackground = true;
        th.Start();
    }

    // ================================================================ Main
    // ============================================================================
    // 2026-11-21 夜【ffmpeg 兜底路的 HDR】--pre <W> <H> <fps>
    //   ffmpeg 自己抓 ddagrab 时没有 tonemap 滤镜（生产是 7.16MB 精简版，实测无 tonemap/zscale），
    //   8bit ddagrab 在 HDR 桌面上会削高光。所以把「抓帧 + 软肩/sRGB 色调映射 + 缩放到 NV12」
    //   放在本进程做，NV12 原始帧直接写 stdout，ffmpeg 用 `-f rawvideo -pix_fmt nv12` 吃。
    // 体积：0 个新文件（就本 exe 多一个分支）；数据量：1.5B/px，比项目里已有的
    //   screen-capture.exe → BGRA rawvideo 先例（4B/px）还小 2.7 倍。
    // 只在这一条兜底路上跑；失败由服务端退回 ddagrab 8bit（fail-open）。
    private static int PreMode(int w, int h, int fps)
    {
        outW = w; outH = h; targetFps = fps;
        // stdout 只许放 NV12 二进制；所有日志一律走 stderr（与 ws 模式同一规则）
        try { Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardError(), new System.Text.UTF8Encoding(false)) { AutoFlush = true }); } catch { }
        try { SetProcessDpiAwarenessContext(DPI_PER_MONITOR_V2); } catch { }
        try { timeBeginPeriod(1); } catch { }
        L("=== mf-dual --pre：DXGI -> tonemap(HDR) -> VideoProcessor(NV12) -> stdout ===");
        L("目标 " + outW + "x" + outH + "@" + targetFps + "  NV12 raw（无帧头，ffmpeg -f rawvideo 吃）");

        if (!InitDxgi()) { L("!! DXGI/DuplicateOutput 初始化失败"); return 3; }
        if (!InitVideoProc()) { L("!! VideoProcessor 初始化失败"); return 4; }
        L("[pre] ready  src=" + srcW + "x" + srcH + " -> " + outW + "x" + outH
          + "  srcHdr=" + srcHdr + "  NVENC 不参与（本模式只用 D3D11）");

        int size = outW * outH * 3 / 2;
        IntPtr buf = Marshal.AllocHGlobal(size);
        byte[] arr = new byte[size];
        var so = Console.OpenStandardOutput();
        var sw = Stopwatch.StartNew();
        long nextDue = 0, frames = 0, grabFail = 0, pipeErr = 0;
        try
        {
            while (true)
            {
                long now = sw.ElapsedMilliseconds;
                if (nextDue > now)
                {
                    long wait = nextDue - now;
                    System.Threading.Thread.Sleep((int)Math.Min(5, wait));
                    continue;
                }
                nextDue += Math.Max(1, 1000 / Math.Max(1, targetFps));

                string err;
                // 抓到新帧才做 VP；桌面没变化时 nv12Tex 里仍是上次的内容，直接复用（与 ws 模式一致）
                if (!GrabAndBlit(0, out err)) { if (err != null && grabFail++ < 3) L("[pre] grab: " + err); }
                // 单槽立即回读（这条兜底路上不追极限，先要正确）
                StageCopy(0);
                int rp, copied;
                DownloadFrom(0, buf, out rp, out copied);
                if (copied <= 0) { L("[pre] 回读 0 字节，跳过本帧"); continue; }
                Marshal.Copy(buf, arr, 0, copied);
                so.Write(arr, 0, copied);
                so.Flush();
                frames++;
                if ((frames % 600) == 0)
                {
                    L("[pre] " + frames + " 帧 / " + (sw.ElapsedMilliseconds / 1000.0).ToString("F1") + "s = "
                      + (frames * 1000.0 / Math.Max(1, sw.ElapsedMilliseconds)).ToString("F1") + "fps"
                      + "  srcHdr=" + srcHdr);
                }
            }
        }
        catch (Exception ex)
        {
            // 管道断了（ffmpeg 退出/被杀）就是正常收工，不当失败
            if (pipeErr++ == 0) L("[pre] stdout 结束：" + ex.GetType().Name + "（对端关了管道就退出）");
            return 0;
        }
        finally { if (buf != IntPtr.Zero) Marshal.FreeHGlobal(buf); }
    }

    private static int Main(string[] args)
    {
        // 2026-11-27【日志编码】：stderr 一律 UTF-8。
        // 现场（发版审计 S2）：node 端按 UTF-8 解子进程 stderr，而 .NET 的 Console.Error 默认用
        // 系统代码页(936/GBK) → 服务端日志里的 [hdr]/[motion] 全成乱码（"������飺bits=10"），
        // 排障最依赖的那条通道等于废掉。**只包 stderr**：stdout 上的二进制帧协议一个字都不动。
        try { Console.SetError(new System.IO.StreamWriter(Console.OpenStandardError(), new System.Text.UTF8Encoding(false)) { AutoFlush = true }); } catch { }
        // 2026-11-21 夜：ffmpeg 兜底路的 HDR 预处理器（见 PreMode 注释）。必须放在 usage 检查之前。
        if (args.Length >= 3 && args[0] == "--pre")
        {
            int pw = int.Parse(args[1]), ph = int.Parse(args[2]);
            int pf = (args.Length >= 4) ? int.Parse(args[3]) : 60;
            return PreMode(pw, ph, pf);
        }
        if (args.Length < 7 || (args[0] != "test" && args[0] != "x"))
        {
            Console.WriteLine("usage:");
            Console.WriteLine("  mf-dual.exe test <W> <H> <fps> <kbps> <outPath> <seconds>   # Annex-B 写文件");
            Console.WriteLine("  mf-dual.exe x <W> <H> <seconds> <fps> <kbps> <hevc|h264> <vbr|cbr> ws [--gop-seconds 2]");
            return 2;
        }
        wsMode = (args[0] == "x");
        string outPath = null;
        double seconds;
        if (wsMode)
        {
            // x <W> <H> <seconds> <fps> <kbps> <hevc|h264> <vbr|cbr> ws
            if (args.Length < 9 || args[8] != "ws")
            {
                Console.WriteLine("usage: mf-dual.exe x <W> <H> <seconds> <fps> <kbps> <hevc|h264> <vbr|cbr> ws");
                return 2;
            }
            outW = int.Parse(args[1]);
            outH = int.Parse(args[2]);
            seconds = double.Parse(args[3]);
            targetFps = int.Parse(args[4]);
            kbps = int.Parse(args[5]);
            codecName = args[6].ToLowerInvariant();
            if (codecName != "h264") codecName = "hevc";
            cbrMode = (args[7].ToLowerInvariant() == "cbr");
        }
        else
        {
            outW = int.Parse(args[1]);
            outH = int.Parse(args[2]);
            targetFps = int.Parse(args[3]);
            kbps = int.Parse(args[4]);
            outPath = args[5];
            seconds = double.Parse(args[6]);
        }
        if (seconds <= 0) seconds = 3;

        // 可选 --gop-seconds N（也接受 --gop-seconds=N）；默认 2 秒（生产硬要求）
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == null) continue;
            if (args[i] == "--gop-seconds" && i + 1 < args.Length)
            {
                try { gopSeconds = double.Parse(args[i + 1], System.Globalization.CultureInfo.InvariantCulture); } catch { }
            }
            else if (args[i].StartsWith("--gop-seconds="))
            {
                try { gopSeconds = double.Parse(args[i].Substring(14), System.Globalization.CultureInfo.InvariantCulture); } catch { }
            }
        }
        if (gopSeconds <= 0) gopSeconds = 2.0;
        gopFrames = (int)Math.Round(targetFps * gopSeconds);
        if (gopFrames < 1) gopFrames = 1;

        try { timeBeginPeriod(1); } catch { }
        // 2026-11-29：媒体优先级（进程 AboveNormal / 关电源节流 / 主线程 MMCSS）。失败静默，只留一行日志。
        try { Console.Error.WriteLine("[prio] " + MediaBoost()); } catch { }
        // ws 模式：stdout 只许放二进制协议，所有日志一律 stderr（与 nvenc-dual.cs 同一做法）
        if (wsMode) { try { Console.SetOut(new System.IO.StreamWriter(Console.OpenStandardError(), new System.Text.UTF8Encoding(false)) { AutoFlush = true }); } catch { } }
        try { SetProcessDpiAwarenessContext(DPI_PER_MONITOR_V2); } catch { }   // 拿物理像素（2560x1600），不是 DPI 缩放后的 1707x1067
        if (wsMode) StartStdinWatcher();   // 早启动：EOF 的"1.5 秒宽限"要从进程启动算

        L("=== mf-dual: DXGI -> VideoProcessor(NV12) -> MF " + codecName.ToUpperInvariant() + " 硬编 ===");
        L("mode " + (wsMode ? "ws（stdout 只放二进制协议，日志全部 stderr）" : "test（Annex-B 写文件）"));
        L("time " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));
        L("目标 " + outW + "x" + outH + "@" + targetFps + " " + kbps + "kbps " + seconds.ToString("F1") + "s"
          + (wsMode ? "" : " → " + outPath));
        L("gop " + gopFrames + " 帧 = " + gopSeconds.ToString("F2") + "s（ICodecAPI GOPSize，失败则周期强制 IDR）");

        int rcMf = MFStartup(MF_VERSION, 0);
        L("MFStartup rc=" + Hr(rcMf));
        if (rcMf != 0) return 1;

        int exit = 1;
        try
        {
            // 1) MFT 枚举 + 选型
            int enumRc;
            List<Candidate> all = EnumEncoders(SubtypeOf(codecName), out enumRc);
            L("MFTEnumEx(" + codecName.ToUpperInvariant() + " encoder) rc=" + Hr(enumRc) + " count=" + all.Count);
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
            if (pick == null) { L("!! 没有可用的 " + codecName.ToUpperInvariant() + " 编码 MFT"); return 1; }
            mftName = pick.Name ?? "?";
            L("选中 MFT = " + mftName + "（优先级 AMD > Intel > NVIDIA > Microsoft 硬编，激活失败自动顺延）");
            foreach (var c in all) if (!object.ReferenceEquals(c, pick)) Release(c.Ptr);

            // 2) DXGI：选有显示输出的适配器
            if (!InitDxgi()) return 1;

            // 3) VideoProcessor + NV12 纹理
            if (!InitVideoProc()) return 1;

            // 4) MF 编码器已在选型循环里完成（先输出后输入）

            // 5) 输出文件（test 模式才有；ws 模式的输出是 stdout）
            if (!wsMode) outFile = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20);

            // 先把画面拿进来：桌面静止时 DuplicateOutput 不给帧，所以这里允许等一会儿
            string capErr;
            bool primed = false;
            for (int i = 0; i < 20 && !primed; i++) primed = GrabAndBlit(150, out capErr);
            L("预抓首帧 = " + (primed ? "ok" : "桌面静止（无变化帧）；首帧内容可能偏黑，码流仍然有效"));

            // 6) 主循环（坑 6：造帧/预处理不算进 fps 计时窗口 → 计时从第一帧喂入开始）
            var proc = Process.GetCurrentProcess();
            TimeSpan cpu0 = proc.TotalProcessorTime;
            var sw = Stopwatch.StartNew();
            LoopSw = sw;                       // ts 的时间基准（与 nvenc-dual 一样：从主循环起点算）
            int totalFrames = (int)Math.Round(targetFps * seconds);
            if (totalFrames <= 0) totalFrames = 1;
            double frameMs = 1000.0 / targetFps;
            long frameDur = 10000000L / targetFps;
            double nextAt = 0;   // 2026-11-26：热改帧率用的累计节拍锚点

            long capCpuTicks = 0;
            double capWallMs = 0;
            long tgGrab = 0, tgDl = 0, tgMf = 0, tgDrain = 0;
            double peakCpu = 0;
            TimeSpan winCpu = cpu0;
            double winAt = 0;
            string fail = null;
            int fed = 0;
            double ageSum = 0, ageMax = 0;
            long[] tStampSlot = new long[2];

            for (int f = 0; f < totalFrames; f++)
            {
                if (stdInClosed) { L(""); L("stdin 已关闭 → 结束常驻（第 " + fed + " 帧）"); break; }
                // 2026-11-26【热改帧率·节拍】：原来锚在 (f+1)*frameMs 的固定时间轴，
                // 中途改 fps 会一次算出巨大的 remain（或负数）→ 卡顿/暴走。改成"累计下一拍"。
                if (fpsWant > 0 && fpsWant != targetFps)
                {
                    targetFps = fpsWant;
                    frameMs = 1000.0 / targetFps;
                    frameDur = 10000000L / targetFps;
                    if (nextAt < sw.Elapsed.TotalMilliseconds) nextAt = sw.Elapsed.TotalMilliseconds;
                    // 2026-11-26【热改帧率必须同步改 GOP】：GOP 按"帧数"设（fps×2s）。只改节拍不改 GOP →
                    // 60fps 时的 120 帧在 30fps 下变成 4 秒 → smoke 的 GOP 检查报红（>3.5s），
                    // 用户侧就是"花屏恢复慢 / 最小化变慢"（AGENTS §2 已记过 GOP=2s 的重要性）。
                    try
                    {
                        int newGop = Math.Max(2, (int)Math.Round(targetFps * gopSeconds));
                        if (newGop != gopFrames)
                        {
                            gopFrames = newGop;
                            // 2026-11-26【不要在运行中改 MFT 参数】：真机实测 mf-dual 跑到 181 秒后
                            // 以 code=-1 退出（服务端据此冷却 10 分钟 → 回落 CPU 软编 2560×1600 = 15fps）。
                            // 怀疑就是"边流边调 ICodecAPI"引起。改成：只更新帧数，关掉 CodecApi 路径，
                            // 由主循环按 gopFrames **周期强制 IDR**（这条路径本来就是 GOPSize 不可用时的兜底）。
                            gopByCodecApi = false;
                            L("[stdin] GOP 改为周期强制 IDR：" + gopFrames + " 帧（运行中不再改 MFT 参数）");
                        }
                    }
                    catch { }
                    L("[stdin] 帧率已热改为 " + targetFps + "fps（未重建编码器，GOP=" + gopFrames + " 帧）");
                }
                nextAt += frameMs;
                double remain = nextAt - sw.Elapsed.TotalMilliseconds;
                if (remain > 2.0) Thread.Sleep((int)(remain - 1.0));
                while (sw.Elapsed.TotalMilliseconds < nextAt) Thread.SpinWait(40);

                // ---- 计时窗口：抓帧 + VP 缩放/转换 + 回读（不含 MF 编码） ----
                long c0 = proc.TotalProcessorTime.Ticks;
                long t0 = sw.Elapsed.Ticks;

                long tGrabStamp = sw.Elapsed.Ticks;      // 帧龄起点（管线延迟的直接量度）
                bool got = GrabAndBlit(0, out capErr);
                if (got) capGrabbed++; else dupFrames++;

                // ★ 双 staging 第 1 步：本帧画面拷进 staging[stageNow]。
                //   CopyResource 只是把命令丢进 GPU 队列就返回（不等），所以这一步 CPU 几乎不花时间。
                StageCopy(stageNow);
                tStampSlot[stageNow] = tGrabStamp;      // 记下"这一槽里装的是哪一帧"
                long t1 = sw.Elapsed.Ticks; tgGrab += t1 - t0;

                // ★ 双 staging 第 2 步：本轮回读的是**上一轮**已经拷好的那块（GPU 早在 ~16ms 前就完成了，
                //   Map 不会再阻塞）。内容因此滞后 1 帧，但吞吐不受影响（尾帧在循环外补发）。
                int readSlot;
                if (noPipeDelay)
                {
                    // 低延迟：立刻回读本帧刚拷进去的槽（Map 等 GPU 把 CopyResource 做完，实测 ~0.4ms）
                    readSlot = stageNow;
                    stagePrev = stageNow;
                    stageNow ^= 1;
                }
                else
                {
                    readSlot = stagePrev;
                    stagePrev = stageNow;
                    stageNow ^= 1;
                    if (readSlot < 0) continue;    // 老行为：第 1 帧没有"上一帧"可读
                }

                long sampleTime = sw.Elapsed.Ticks;
                IntPtr buf, sample;
                string feedErr;
                if (!PrepareNv12(readSlot, sampleTime, frameDur, out buf, out sample, out feedErr))
                {
                    if (buf != IntPtr.Zero) Release(buf);
                    if (sample != IntPtr.Zero) Release(sample);
                    fail = feedErr; break;
                }
                {   // 帧龄：被回读那一帧"从开始抓"到"交给 MFT"，才算真实管线延迟
                    double ageMs = (sw.Elapsed.Ticks - tStampSlot[readSlot]) / 10000.0;
                    if (ageMs > 0 && ageMs < 5000) { ageSum += ageMs; if (ageMs > ageMax) ageMax = ageMs; }
                }
                long t3 = sw.Elapsed.Ticks; tgDl += t3 - t1;
                long cCapEnd = proc.TotalProcessorTime.Ticks;

                // ★ 强制 IDR（2026-11-20）：
                //   ① GOPSize 设置没生效时，按帧号周期补一个 IDR（保证 IRAP 间隔仍是 gopFrames）
                //   ② stdin 收到 {"key":1} → 立刻补一个
                bool wantKey = forceKeyNext || (!gopByCodecApi && gopFrames > 0 && (feedIndex % gopFrames) == 0);
                if (wantKey)
                {
                    if (ForceKeyFrame()) wsKeyForceOk++; else wsKeyForceFail++;
                    forceKeyNext = false;
                }

                int submitRc = SubmitEx(sample, out feedErr);
                Release(sample);
                Release(buf);
                long t4 = sw.Elapsed.Ticks; tgMf += t4 - t3;
                if (submitRc == 2) { fail = feedErr; break; }
                if (submitRc == 1) { drops++; continue; }
                TsPush(sw.Elapsed.Ticks / 10);   // µs：这帧的真实喂入时刻（nvenc-dual 同口径）
                fed++;
                feedIndex++;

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
                    if (frc == 0) { TsPush(sw.Elapsed.Ticks / 10); fed++; }
                    else if (frc == 2) fail = ferr;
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
            L("feed_age_ms  = 平均 " + (ageSum / Math.Max(1, fed)).ToString("F2") + "  最大 " + ageMax.ToString("F2")
              + "   ← 抓帧→交给 MFT 的真实帧龄（" + (noPipeDelay ? "低延迟" : "PA_MF_STAGE_DELAY=1 老模式") + "）");
            L("readback_ms/f= copyres=" + (tg[0] / 10000.0 / nf).ToString("F2")
              + " map=" + (tg[1] / 10000.0 / nf).ToString("F2")
              + " memcpy=" + (tg[2] / 10000.0 / nf).ToString("F2")
              + " unmap=" + (tg[3] / 10000.0 / nf).ToString("F2"));
            L("wall         = " + wall.ToString("F3") + "s  out_soft(E_UNEXPECTED) = " + outSoft);
            L("videoproc    = " + vpNote);

            // ---- GOP 实测（本次新增）：IRAP 出现在第几帧、间隔多少帧/秒 ----
            L("gop_setting  = " + gopFrames + " 帧 = " + gopSeconds.ToString("F2") + "s@"
              + targetFps + "fps  来源=" + (gopByCodecApi ? "ICodecAPI CODECAPI_AVEncMPVGOPSize" : "周期强制 IDR（GOPSize 不可用）")
              + "  force_key ok=" + wsKeyForceOk + " fail=" + wsKeyForceFail);
            L("irap_frames  = [" + JoinLongs(irapAt, 40) + "]  (共 " + irapAt.Count + " 个)");
            if (irapAt.Count >= 3)
            {
                var gaps = new List<long>();
                for (int i = 2; i < irapAt.Count; i++) gaps.Add(irapAt[i] - irapAt[i - 1]);
                long sum = 0, gmax = 0, gmin = long.MaxValue;
                foreach (long g in gaps) { sum += g; if (g > gmax) gmax = g; if (g < gmin) gmin = g; }
                double gavg = gaps.Count > 0 ? (double)sum / gaps.Count : 0;
                L("irap_gap     = 平均 " + gavg.ToString("F1") + " 帧 = " + (gavg / targetFps).ToString("F3")
                  + "s   最大 " + gmax + " 帧 = " + ((double)gmax / targetFps).ToString("F3")
                  + "s   最小 " + gmin + " 帧   样本 " + gaps.Count + " 段（跳过第 1 段）");
                L("  " + (gmax <= gopFrames * 1.5 ? "[PASS]" : "[FAIL]") + " 最大间隔 "
                  + ((double)gmax / targetFps).ToString("F2") + "s vs 目标 " + gopSeconds.ToString("F2") + "s");
            }
            else L("irap_gap     = 样本不足（要 ≥3 个 IRAP 才能算间隔）");

            if (wsMode)
            {
                L("ws_init      = " + wsInitBytes + "B  " + (wsInitSent ? "" : "[!! init 未发送]"));
                L("ws_init_json = " + wsInitJson + "   ← 注意：nvenc-dual 的行**不含 fps 字段**，这里保持一致");
                L("ws_stdout    = frames=" + wsFrames + " keys=" + wsKeyFrames + " bytes=" + wsBytes
                  + "  avg_framesize=" + (wsFrames > 0 ? (wsBytes / wsFrames) : 0) + "B");
                L("ws_stdout 只含二进制协议（日志已全部改到 stderr）");
            }
            else L("out          = " + outPath);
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

    private static string JoinLongs(List<long> xs, int max)
    {
        var sb = new StringBuilder();
        for (int i = 0; i < xs.Count && i < max; i++)
        {
            if (i > 0) sb.Append(',');
            sb.Append(xs[i]);
        }
        if (xs.Count > max) sb.Append(",...");
        return sb.ToString();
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
