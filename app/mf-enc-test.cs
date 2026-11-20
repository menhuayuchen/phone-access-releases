// mf-enc-test.cs —— Windows Media Foundation HEVC 编码 MFT 实测探针（2026-11-20）
//
// 目的：mf-probe.cs 只证明了"AMDh265Encoder 这个 MFT 存在"，没证明"它真的能编码"。
//       本探针把 IMFActivate 激活成 IMFTransform，配 HEVC 输出 + NV12 输入，喂 3 秒帧，
//       量化：能否配置成功、有没有出码流、实际 fps、总字节、首帧字节。
//
// vtable 槽位（全部按微软文档化顺序，与 mf-probe.cs 里 GetAllocatedString=13 的成功经验一致）
//   IUnknown        : 0 QI / 1 AddRef / 2 Release
//   IMFAttributes   : 3 GetItem, 4 GetItemType, 5 CompareItem, 6 Compare, 7 GetUINT32, 8 GetUINT64,
//                     9 GetDouble, 10 GetGUID, 11 GetStringLength, 12 GetString, 13 GetAllocatedString,
//                     14 GetBlobSize, 15 GetBlob, 16 GetAllocatedBlob, 17 GetUnknown, 18 SetItem,
//                     19 DeleteItem, 20 DeleteAllItems, 21 SetUINT32, 22 SetUINT64, 23 SetDouble,
//                     24 SetGUID, 25 SetString, 26 SetBlob, 27 SetUnknown, 28 LockStore, 29 UnlockStore,
//                     30 GetCount, 31 GetItemByIndex, 32 CopyAllItems      → 共 33 槽
//   IMFActivate     : 33 ActivateObject / 34 ShutdownObject / 35 DetachObject
//   IMFTransform    : 3 GetStreamLimits, 4 GetStreamCount, 5 GetStreamIDs, 6 GetInputStreamInfo,
//                     7 GetOutputStreamInfo, 8 GetAttributes, 9 GetInputStreamAttributes,
//                     10 GetOutputStreamAttributes, 11 DeleteInputStream, 12 AddInputStreams,
//                     13 GetInputAvailableType, 14 GetOutputAvailableType, 15 SetInputType,
//                     16 SetOutputType, 17 GetInputCurrentType, 18 GetOutputCurrentType,
//                     19 GetInputStatus, 20 GetOutputStatus, 21 SetOutputBounds, 22 ProcessEvent,
//                     23 ProcessMessage, 24 ProcessInput, 25 ProcessOutput
//   IMFSample       : 33..46 (40 GetBufferByIndex, 41 ConvertToContiguousBuffer, 42 AddBuffer,
//                     44 RemoveAllBuffers, 45 GetTotalLength, 46 CopyToBuffer)
//   IMFMediaBuffer  : 3 Lock / 4 Unlock / 5 GetCurrentLength / 6 SetCurrentLength / 7 GetMaxLength
//
// 编译：
//   & "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe" /nologo /optimize+ /target:exe
//       /platform:x64 /out:app\bin\mf-enc-test.exe app\mf-enc-test.cs
// 之后必须检查 $LASTEXITCODE。
//
// 用法：mf-enc-test.exe [--list] [--only 720|1600] [--frames N]
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

internal static class MfEncTest
{
    // ---------------------------------------------------------------- 常量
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
    private const int T_GET_OUTPUT_AVAILABLE_TYPE = 14;
    private const int T_SET_INPUT_TYPE = 15;
    private const int T_SET_OUTPUT_TYPE = 16;
    private const int T_PROCESS_MESSAGE = 23;
    private const int T_PROCESS_INPUT = 24;
    private const int T_PROCESS_OUTPUT = 25;
    private const int S_SET_SAMPLE_TIME = 36;
    private const int S_SET_SAMPLE_DURATION = 38;
    private const int S_ADD_BUFFER = 42;
    private const int S_GET_TOTAL_LENGTH = 45;
    private const int B_LOCK = 3;
    private const int B_UNLOCK = 4;
    private const int B_SET_CURRENT_LENGTH = 6;

    // MFT 消息
    private const uint MSG_SET_D3D_MANAGER = 0x00000002;
    private const uint MSG_NOTIFY_BEGIN_STREAMING = 0x10000000;
    private const uint MSG_NOTIFY_END_STREAMING = 0x10000001;
    private const uint MSG_NOTIFY_END_OF_STREAM = 0x10000002;
    private const uint MSG_NOTIFY_START_OF_STREAM = 0x10000003;

    // 常用 HRESULT
    private const int S_OK = 0;
    private const int MF_E_TRANSFORM_NEED_MORE_INPUT = unchecked((int)0xC00D6D72);
    private const int MF_E_TRANSFORM_STREAM_CHANGE = unchecked((int)0xC00D6D61);
    private const int MF_E_NOTACCEPTING = unchecked((int)0xC00D36DA);
    // 实测 AMDh265Encoder 在"暂时没有输出"时返回 E_UNEXPECTED，而非文档说的 NEED_MORE_INPUT
    private const int E_UNEXPECTED_HR = unchecked((int)0x8000FFFF);

    // MFT_OUTPUT_STREAM_PROVIDES_SAMPLES
    private const uint MFT_OUTPUT_STREAM_PROVIDES_SAMPLES = 0x00000100;
    private const uint MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES = 0x00000080;

    // ---------------------------------------------------------------- GUID
    private static readonly Guid MFMediaType_Video = new Guid("73646976-0000-0010-8000-00AA00389B71");
    private static readonly Guid MFT_CATEGORY_VIDEO_ENCODER = new Guid("F79EAC7D-E545-4387-BDEE-D647D7BDE42A");
    private static readonly Guid MFT_FRIENDLY_NAME_Attribute = new Guid("314FFBAE-5B41-4C95-9C19-4E7D586FACE3");
    private static readonly Guid MF_SA_D3D11_AWARE = new Guid("206B4FC8-FCF9-4C51-AFE3-9764369E33A0");
    private static readonly Guid MF_TRANSFORM_ASYNC_UNLOCK = new Guid("E5666D6B-3422-4EB6-A421-DA7DB1F8E207");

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

    // 四字符码 GUID：{fourcc_le, 0x0000, 0x0010, {0x80,0,0,0xAA,0,0x38,0x9B,0x71}}
    private static Guid FourCC(string cc)
    {
        uint v = (uint)(cc[0] | (cc[1] << 8) | (cc[2] << 16) | (cc[3] << 24));
        return new Guid(unchecked((int)v), 0x0000, 0x0010,
            new byte[] { 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71 });
    }

    // ---------------------------------------------------------------- 结构体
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

    // ---------------------------------------------------------------- P/Invoke
    [DllImport("mfplat.dll")] private static extern int MFStartup(uint version, uint flags);
    [DllImport("mfplat.dll")] private static extern int MFShutdown();
    [DllImport("mfplat.dll")]
    private static extern int MFTEnumEx(Guid category, uint flags, IntPtr inType, IntPtr outType,
                                        out IntPtr activates, out uint count);
    [DllImport("mfplat.dll")] private static extern int MFCreateMediaType(out IntPtr ppMFType);
    [DllImport("mfplat.dll")] private static extern int MFCreateMemoryBuffer(uint cbMaxLength, out IntPtr ppBuffer);
    [DllImport("mfplat.dll")] private static extern int MFCreateSample(out IntPtr ppIMFSample);

    // ---------------------------------------------------------------- 委托
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ReleaseFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetAllocatedStringFn(IntPtr self, ref Guid key, out IntPtr value, out uint len);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetUInt32Fn(IntPtr self, ref Guid key, out uint value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetGuidFn(IntPtr self, ref Guid key, out Guid value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetGuidFn(IntPtr self, ref Guid key, ref Guid value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetUInt32Fn(IntPtr self, ref Guid key, uint value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetUInt64Fn(IntPtr self, ref Guid key, ulong value);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int ActivateObjectFn(IntPtr self, ref Guid riid, out IntPtr ppv);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetAttributesFn(IntPtr self, out IntPtr attrs);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int SetTypeFn(IntPtr self, uint id, IntPtr type, uint flags);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] private delegate int GetAvailableTypeFn(IntPtr self, uint id, uint index, out IntPtr type);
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

    // ---------------------------------------------------------------- 通用 COM 小工具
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

    // ---------------------------------------------------------------- 属性读写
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

    private static bool GetGuidAttr(IntPtr obj, Guid key, out Guid val)
    {
        val = Guid.Empty;
        try { return Fn<GetGuidFn>(obj, A_GET_GUID)(obj, ref key, out val) == 0; }
        catch { return false; }
    }

    // ---------------------------------------------------------------- 报告
    private static readonly StringBuilder Log = new StringBuilder();
    private static void L(string s)
    {
        Log.AppendLine(s);
        // 控制台只打 ASCII，避免 PS 5.1 代码页把中文打乱；中文只进报告文件
        Console.WriteLine(AsciiOnly(s));
    }
    private static string AsciiOnly(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (char c in s) sb.Append(c < 0x20 || c > 0x7E ? '?' : c);
        return sb.ToString();
    }

    // ---------------------------------------------------------------- 选 MFT
    private sealed class Candidate { public IntPtr Ptr; public string Name; }

    private static List<Candidate> EnumHevcEncoders(out int rc, out string err)
    {
        rc = 0; err = null;
        var list = new List<Candidate>();
        var info = new MFT_REGISTER_TYPE_INFO { guidMajorType = MFMediaType_Video, guidSubtype = MFVideoFormat_HEVC };
        IntPtr buf = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(MFT_REGISTER_TYPE_INFO)));
        IntPtr activates = IntPtr.Zero; uint count = 0;
        try
        {
            Marshal.StructureToPtr(info, buf, false);
            rc = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_ALL, IntPtr.Zero, buf, out activates, out count);
            if (rc != 0) { err = "MFTEnumEx failed"; return list; }
            for (int i = 0; i < count; i++)
            {
                IntPtr a = Marshal.ReadIntPtr(activates, IntPtr.Size * i);
                if (a == IntPtr.Zero) continue;
                list.Add(new Candidate { Ptr = a, Name = GetName(a) });
            }
        }
        catch (Exception ex) { err = ex.GetType().Name + ": " + ex.Message; }
        finally
        {
            if (activates != IntPtr.Zero) Marshal.FreeCoTaskMem(activates);
            Marshal.FreeHGlobal(buf);
        }
        return list;
    }

    private static Candidate PickAmd(List<Candidate> all)
    {
        // 1) 名字含 AMD 的（这是本次目标）
        foreach (var c in all)
            if (c.Name != null && c.Name.IndexOf("AMD", StringComparison.OrdinalIgnoreCase) >= 0)
                return c;
        // 2) 退化：第一个不是 HEVCVideoExtension 的
        foreach (var c in all)
            if (c.Name != null) { }
        foreach (var c in all)
        {
            if (c.Name != null && c.Name.IndexOf("VideoExtension", StringComparison.OrdinalIgnoreCase) >= 0) continue;
            return c;
        }
        // 3) 最后兜底
        return all.Count > 0 ? all[0] : null;
    }

    // ---------------------------------------------------------------- 建媒体类型
    private static IntPtr BuildOutType(int w, int h, int fps, int bitrate, bool withProfile, out string rcText)
    {
        var sb = new StringBuilder();
        IntPtr mt; int rc = MFCreateMediaType(out mt);
        sb.Append("MFCreateMediaType=" + Hr(rc));
        if (rc != 0) { rcText = sb.ToString(); return IntPtr.Zero; }
        sb.Append(" set:" + SetGuidAttr(mt, MF_MT_MAJOR_TYPE, MFMediaType_Video));
        sb.Append("," + SetGuidAttr(mt, MF_MT_SUBTYPE, MFVideoFormat_HEVC));
        sb.Append("," + SetU32Attr(mt, MF_MT_AVG_BITRATE, (uint)bitrate));
        sb.Append("," + SetU64Attr(mt, MF_MT_FRAME_SIZE, ((ulong)(uint)w << 32) | (uint)h));
        sb.Append("," + SetU64Attr(mt, MF_MT_FRAME_RATE, ((ulong)(uint)fps << 32) | 1u));
        sb.Append("," + SetU32Attr(mt, MF_MT_INTERLACE_MODE, 2));
        sb.Append("," + SetU64Attr(mt, MF_MT_PIXEL_ASPECT_RATIO, (1UL << 32) | 1UL));
        if (withProfile) sb.Append("," + SetU32Attr(mt, MF_MT_MPEG2_PROFILE, 1)); // eAVEncH265VProfile_Main_420_8
        rcText = sb.ToString();
        return mt;
    }

    private static IntPtr BuildInType(int w, int h, int fps, out string rcText)
    {
        var sb = new StringBuilder();
        IntPtr mt; int rc = MFCreateMediaType(out mt);
        sb.Append("MFCreateMediaType=" + Hr(rc));
        if (rc != 0) { rcText = sb.ToString(); return IntPtr.Zero; }
        sb.Append(" set:" + SetGuidAttr(mt, MF_MT_MAJOR_TYPE, MFMediaType_Video));
        sb.Append("," + SetGuidAttr(mt, MF_MT_SUBTYPE, MFVideoFormat_NV12));
        sb.Append("," + SetU64Attr(mt, MF_MT_FRAME_SIZE, ((ulong)(uint)w << 32) | (uint)h));
        sb.Append("," + SetU64Attr(mt, MF_MT_FRAME_RATE, ((ulong)(uint)fps << 32) | 1u));
        sb.Append("," + SetU32Attr(mt, MF_MT_INTERLACE_MODE, 2));
        sb.Append("," + SetU64Attr(mt, MF_MT_PIXEL_ASPECT_RATIO, (1UL << 32) | 1UL));
        rcText = sb.ToString();
        return mt;
    }

    // ---------------------------------------------------------------- 输出可用类型列举（失败诊断）
    private static void DumpAvailableOutputTypes(IntPtr transform)
    {
        for (uint i = 0; i < 12; i++)
        {
            IntPtr mt = IntPtr.Zero;
            int rc = Fn<GetAvailableTypeFn>(transform, T_GET_OUTPUT_AVAILABLE_TYPE)(transform, 0, i, out mt);
            if (rc != 0 || mt == IntPtr.Zero) { L("      [avail out " + i + "] rc=" + Hr(rc) + " (end)"); break; }
            Guid major, sub; ulong fs = 0, fr = 0; uint br = 0, prof = 0;
            GetGuidAttr(mt, MF_MT_MAJOR_TYPE, out major);
            GetGuidAttr(mt, MF_MT_SUBTYPE, out sub);
            GetU32Attr(mt, MF_MT_AVG_BITRATE, out br);
            GetU32Attr(mt, MF_MT_MPEG2_PROFILE, out prof);
            ReadU64(mt, MF_MT_FRAME_SIZE, out fs);
            ReadU64(mt, MF_MT_FRAME_RATE, out fr);
            L("      [avail out " + i + "] major=" + major + " sub=" + sub
              + " area=" + ((fs >> 32) & 0xFFFFFFFF) + "x" + (fs & 0xFFFFFFFF)
              + " rate=" + ((fr >> 32) & 0xFFFFFFFF) + "/" + (fr & 0xFFFFFFFF) + " bitrate=" + br);
            Release(mt);
        }
    }

    private static void ReadU64(IntPtr obj, Guid key, out ulong val)
    {
        val = 0;
        try
        {
            IntPtr vtbl = Marshal.ReadIntPtr(obj);
            IntPtr p = Marshal.ReadIntPtr(vtbl, IntPtr.Size * 8); // GetUINT64
            var fn = (GetUInt64Fn)Marshal.GetDelegateForFunctionPointer(p, typeof(GetUInt64Fn));
            fn(obj, ref key, out val);
        }
        catch { }
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetUInt64Fn(IntPtr self, ref Guid key, out ulong value);

    // ---------------------------------------------------------------- 单尺寸测试
    private sealed class Result
    {
        public int W, H, Fps, Bitrate;
        public string SetOutRc = "-", SetInRc = "-";
        public uint InFlags, OutFlags, OutCbSize;
        public bool Configured;
        public int FramesFed, FramesOut;
        public long TotalBytes, FirstFrameBytes;
        public int KeyFrames;
        public double ElapsedSec, RealFps, EncodeFps;
        public string FirstFrameHex = "-";
        public string NalTypes = "-";
        public int OutSoft;
        public string OutSoftHr = "-";
        public string FailHr = "-";
        public string Note = "";
        public bool D3D11Hint;          // 仅在"真的失败且错误码指向 D3D11"时置位
        public uint D3dAwareAttr;       // MFT 声明的 MF_SA_D3D11_AWARE（仅信息）
        public Phase Paced, Burst;
    }

    private static Result RunSize(Candidate cand, Guid riid, int w, int h, int fps, int bitrate, int seconds, bool viaActivate)
    {
        var r = new Result();
        r.W = w; r.H = h; r.Fps = fps; r.Bitrate = bitrate;
        L("");
        L("=== [" + w + "x" + h + "@" + fps + " bitrate=" + bitrate + "] ===");

        // --- 激活 ---
        IntPtr transform = IntPtr.Zero;
        if (viaActivate)
        {
            int rcAct = Fn<ActivateObjectFn>(cand.Ptr, ACT_ACTIVATE_OBJECT)(cand.Ptr, ref riid, out transform);
            L("  ActivateObject(IID_IMFTransform) rc=" + Hr(rcAct));
            if (rcAct != 0) transform = IntPtr.Zero;
        }
        else
        {
            int rcQi = Marshal.QueryInterface(cand.Ptr, ref riid, out transform);
            L("  QueryInterface(IID_IMFTransform) rc=" + Hr(rcQi) + " (非文档路径，仅供对照)");
            if (rcQi != 0) transform = IntPtr.Zero;
        }
        if (transform == IntPtr.Zero)
        {
            r.FailHr = "activate failed";
            L("  !! 拿不到 IMFTransform，跳过此尺寸");
            return r;
        }

        try
        {
            // --- 读 D3D11 / async 标志 ---
            IntPtr attrs;
            int rcAttr = Fn<GetAttributesFn>(transform, T_GET_ATTRIBUTES)(transform, out attrs);
            if (rcAttr == 0 && attrs != IntPtr.Zero)
            {
                uint d3dAware;
                bool hasD3D = GetU32Attr(attrs, MF_SA_D3D11_AWARE, out d3dAware);
                L("  transform.GetAttributes rc=0 ; MF_SA_D3D11_AWARE=" + (hasD3D ? d3dAware.ToString() : "(absent)")
                  + "  ← 只是声明的能力位；实测能否用系统内存喂要看下面 SetInputType/ProcessInput");
                if (hasD3D && d3dAware != 0) r.D3dAwareAttr = d3dAware;
                Guid k = MF_TRANSFORM_ASYNC_UNLOCK;
                int rcUnlock = Fn<SetUInt32Fn>(attrs, A_SET_UINT32)(attrs, ref k, 1);
                L("  set MF_TRANSFORM_ASYNC_UNLOCK=1 rc=" + Hr(rcUnlock) + " (non-zero = 该 MFT 不是 async，无害)");
                Release(attrs);
            }
            else L("  transform.GetAttributes rc=" + Hr(rcAttr));

            // --- 输出类型（先输出后输入）---
            string setRc;
            IntPtr outType = BuildOutType(w, h, fps, bitrate, true, out setRc);
            if (outType == IntPtr.Zero) { r.FailHr = "MFCreateMediaType(out) failed"; return r; }
            int rcOut = Fn<SetTypeFn>(transform, T_SET_OUTPUT_TYPE)(transform, 0, outType, 0);
            L("  SetOutputType(0, HEVC/" + w + "x" + h + "/" + bitrate + ") rc=" + Hr(rcOut) + "  [" + setRc + "]");
            if (rcOut != 0)
            {
                Release(outType);
                // 退一步：不带 MPEG2_PROFILE 再试
                outType = BuildOutType(w, h, fps, bitrate, false, out setRc);
                int rcOut2 = Fn<SetTypeFn>(transform, T_SET_OUTPUT_TYPE)(transform, 0, outType, 0);
                L("  SetOutputType 重试(不带 MPEG2_PROFILE) rc=" + Hr(rcOut2));
                if (rcOut2 != 0)
                {
                    r.SetOutRc = Hr(rcOut2);
                    r.FailHr = "SetOutputType=" + Hr(rcOut2);
                    L("  !! 输出类型都配不上，列出该 MFT 支持的输出类型：");
                    DumpAvailableOutputTypes(transform);
                    Release(outType);
                    return r;
                }
                r.SetOutRc = Hr(rcOut2);
            }
            else r.SetOutRc = "0x00000000";
            Release(outType);

            // --- 输入类型 ---
            IntPtr inType = BuildInType(w, h, fps, out setRc);
            if (inType == IntPtr.Zero) { r.FailHr = "MFCreateMediaType(in) failed"; return r; }
            int rcIn = Fn<SetTypeFn>(transform, T_SET_INPUT_TYPE)(transform, 0, inType, 0);
            L("  SetInputType(0, NV12/" + w + "x" + h + ") rc=" + Hr(rcIn) + "  [" + setRc + "]");
            Release(inType);
            r.SetInRc = Hr(rcIn);
            if (rcIn != 0)
            {
                r.FailHr = "SetInputType=" + Hr(rcIn);
                r.D3D11Hint = true;   // 只有真的配不上输入类型，才判定"需要 D3D11 纹理路径"
                L("  !! SetInputType 失败 —— 多半要求 D3D11 纹理输入（本探针走系统内存）");
                return r;
            }
            r.Configured = true;

            // --- 流信息 ---
            MFT_INPUT_STREAM_INFO ii;
            int rcIi = Fn<GetInInfoFn>(transform, T_GET_INPUT_STREAM_INFO)(transform, 0, out ii);
            L("  GetInputStreamInfo rc=" + Hr(rcIi) + " flags=0x" + ii.dwFlags.ToString("X8")
              + " cbSize=" + ii.cbSize + " cbAlignment=" + ii.cbAlignment + " hnsMaxLatency=" + ii.hnsMaxLatency);
            MFT_OUTPUT_STREAM_INFO oi;
            int rcOi = Fn<GetOutInfoFn>(transform, T_GET_OUTPUT_STREAM_INFO)(transform, 0, out oi);
            L("  GetOutputStreamInfo rc=" + Hr(rcOi) + " flags=0x" + oi.dwFlags.ToString("X8")
              + " cbSize=" + oi.cbSize + " cbAlignment=" + oi.cbAlignment);
            r.InFlags = ii.dwFlags; r.OutFlags = oi.dwFlags; r.OutCbSize = oi.cbSize;
            bool provides = (oi.dwFlags & MFT_OUTPUT_STREAM_PROVIDES_SAMPLES) != 0;
            L("  → MFT_OUTPUT_STREAM_PROVIDES_SAMPLES=" + (provides ? "YES(0x100)" : "no")
              + "  CAN_PROVIDE=" + ((oi.dwFlags & MFT_OUTPUT_STREAM_CAN_PROVIDE_SAMPLES) != 0 ? "yes" : "no"));

            // --- 准备 NV12 帧 ---
            // 只生成一次底图（灰 + 竖渐变 + 斜条纹），每帧靠一次 memcpy 做整体滚动来制造"画面在变"。
            // 这样计时窗口里只剩"喂帧必付的拷贝 + 编码本身"，不会被逐像素生成代码污染 fps。
            int ySize = w * h;
            int frameSize = ySize + ySize / 2;
            var baseFrame = new byte[frameSize];
            for (int i = 0; i < frameSize; i++) baseFrame[i] = 128;             // UV 平面统一 128
            for (int y = 0; y < h; y++)
            {
                int row = y * w;
                int baseV = y * 255 / h;
                for (int x = 0; x < w; x++)
                {
                    int v = (baseV + ((x & 0x3F) * 2)) & 0xFF;
                    baseFrame[row + x] = (byte)v;
                }
            }
            var frame = new byte[frameSize];
            Buffer.BlockCopy(baseFrame, 0, frame, 0, frameSize);
            int outMax = Math.Max((int)oi.cbSize, frameSize + (1 << 20));       // 输出缓冲给足（关键帧可能很大）

            // --- 开始流 ---
            int rcMsg = Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_BEGIN_STREAMING, IntPtr.Zero);
            L("  ProcessMessage(NOTIFY_BEGIN_STREAMING) rc=" + Hr(rcMsg));
            int rcMsg2 = Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_START_OF_STREAM, IntPtr.Zero);
            L("  ProcessMessage(NOTIFY_START_OF_STREAM) rc=" + Hr(rcMsg2));

            // --- 阶段 A：按实时节奏（1/fps 节拍）跑 3 秒 —— 这回答"能不能稳定 60fps" ---
            int totalFrames = fps * seconds;
            long frameDur = 10000000L / fps;
            var paced = new Phase();
            bool okA = RunPhase(transform, provides, outMax, baseFrame, frame, w, h,
                                totalFrames, frameDur, true, paced, r);

            // --- 阶段 B：全速轰，测吞吐 headroom（这一阶段允许它丢帧）---
            var burst = new Phase();
            if (okA)
                RunPhase(transform, provides, outMax, baseFrame, frame, w, h,
                         totalFrames, frameDur, false, burst, r);

            r.Paced = paced;
            r.Burst = burst;
            r.FramesFed = paced.Fed;
            r.FramesOut = paced.Out;
            r.ElapsedSec = paced.Elapsed;
            r.RealFps = paced.Fps;
            r.TotalBytes = paced.Bytes;
            r.FirstFrameBytes = paced.FirstFrameBytes;
            r.KeyFrames = paced.KeyFrames;
            r.FirstFrameHex = paced.FirstHex;
            r.NalTypes = paced.NalTypes;

            L("  [实时节奏 " + fps + "fps × " + seconds + "s] 喂=" + paced.Fed + " 出=" + paced.Out
              + " 墙钟=" + paced.Elapsed.ToString("F3") + "s"
              + " 实际fps=" + paced.Fps.ToString("F1")
              + " 总字节=" + paced.Bytes
              + " 等效码率=" + (paced.Elapsed > 0.001 ? (paced.Bytes * 8.0 / paced.Elapsed / 1000.0).ToString("F0") : "?") + "kbps");
            if (burst.Elapsed > 0.001)
                L("  [全速吞吐] 喂=" + burst.Fed + " 出=" + burst.Out
                  + " 墙钟=" + burst.Elapsed.ToString("F3") + "s"
                  + " → " + burst.Fps.ToString("F1") + "fps 喂入 / "
                  + (burst.Out / burst.Elapsed).ToString("F1") + "fps 输出");
            L("  首帧字节=" + paced.FirstFrameBytes + " 关键帧(粗略)=" + paced.KeyFrames);
            L("  首帧 NAL 类型(HEVC: 32=VPS 33=SPS 34=PPS 35=AUD 19/20=IDR/CRA) = " + paced.NalTypes);
            if (paced.OutSoft + burst.OutSoft > 0)
                L("  ProcessOutput 返回 " + paced.OutSoftHr + " 共 " + (paced.OutSoft + burst.OutSoft)
                  + " 次 → 按'暂无输出'处理（E_UNEXPECTED；该 MFT 没帧可取时用它而不是 MF_E_TRANSFORM_NEED_MORE_INPUT）");
        }
        catch (Exception ex)
        {
            r.FailHr = ex.GetType().Name + ": " + ex.Message;
            r.Note += "exception;";
            L("  !! 异常 " + ex.GetType().Name + ": " + ex.Message);
        }
        finally
        {
            Release(transform);
        }
        return r;
    }

    // ---------------------------------------------------------------- 单阶段跑帧
    private sealed class Phase
    {
        public int Fed, Out, KeyFrames, OutSoft;
        public long Bytes, FirstFrameBytes;
        public double Elapsed, Fps;
        public string FirstHex = "-", NalTypes = "-", OutSoftHr = "-";
    }

    private static bool RunPhase(IntPtr transform, bool provides, int outMax, byte[] baseFrame, byte[] frame,
                                 int w, int h, int totalFrames, long frameDur, bool paced, Phase ph, Result r)
    {
        int rcMsg = Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_BEGIN_STREAMING, IntPtr.Zero);
        int rcMsg2 = Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_START_OF_STREAM, IntPtr.Zero);
        if (rcMsg != 0 || rcMsg2 != 0)
            L("  ProcessMessage(BEGIN/START streaming) rc=" + Hr(rcMsg) + "/" + Hr(rcMsg2));

        var sw = Stopwatch.StartNew();
        bool aborted = false;
        double frameMs = 1000.0 / (totalFrames > 0 ? 1 : 1);   // 占位，下面按帧时长算
        frameMs = 1000.0 / (double)(10000000L / frameDur);

        for (int f = 0; f < totalFrames; f++)
        {
            // 实时节奏：睡到本帧的目标时刻（末尾用自旋，避免 Sleep 粒度把节拍拉歪）
            if (paced)
            {
                double targetMs = (f + 1) * frameMs;
                double now = sw.Elapsed.TotalMilliseconds;
                double remain = targetMs - now;
                if (remain > 2.0) Thread.Sleep((int)(remain - 1.0));
                while (sw.Elapsed.TotalMilliseconds < targetMs) Thread.SpinWait(40);
            }

            // 每帧把 Y 平面整体滚动几行（2 次 memcpy，成本可忽略），保证内容在变
            int shift = (f * 3) % h;
            int moved = h - shift;
            if (shift != 0)
            {
                Buffer.BlockCopy(baseFrame, shift * w, frame, 0, moved * w);
                Buffer.BlockCopy(baseFrame, 0, frame, moved * w, shift * w);
            }
            else Buffer.BlockCopy(baseFrame, 0, frame, 0, w * h);

            IntPtr buf = IntPtr.Zero, sample = IntPtr.Zero;
            int rc = MFCreateMemoryBuffer((uint)(w * h * 3 / 2), out buf);
            if (rc != 0) { r.FailHr = "MFCreateMemoryBuffer=" + Hr(rc); aborted = true; break; }
            try
            {
                IntPtr p; uint maxLen, curLen;
                rc = Fn<LockFn>(buf, B_LOCK)(buf, out p, out maxLen, out curLen);
                if (rc != 0) { r.FailHr = "IMFMediaBuffer.Lock=" + Hr(rc); aborted = true; break; }
                Marshal.Copy(frame, 0, p, w * h * 3 / 2);
                Fn<UnlockFn>(buf, B_UNLOCK)(buf);
                Fn<SetCurrentLengthFn>(buf, B_SET_CURRENT_LENGTH)(buf, (uint)(w * h * 3 / 2));

                rc = MFCreateSample(out sample);
                if (rc != 0) { r.FailHr = "MFCreateSample=" + Hr(rc); aborted = true; break; }
                Fn<AddBufferFn>(sample, S_ADD_BUFFER)(sample, buf);
                Fn<SetSampleTimeFn>(sample, S_SET_SAMPLE_TIME)(sample, f * frameDur);
                Fn<SetSampleDurationFn>(sample, S_SET_SAMPLE_DURATION)(sample, frameDur);

                int rcPi = Fn<ProcessInputFn>(transform, T_PROCESS_INPUT)(transform, 0, sample, 0);
                if (rcPi == MF_E_NOTACCEPTING)
                {
                    DrainOutputs(transform, provides, outMax, ph, r);
                    rcPi = Fn<ProcessInputFn>(transform, T_PROCESS_INPUT)(transform, 0, sample, 0);
                }
                if (rcPi != 0)
                {
                    if (r.FailHr == "-") r.FailHr = "ProcessInput=" + Hr(rcPi);
                    L("  !! ProcessInput 第 " + f + " 帧失败 rc=" + Hr(rcPi));
                    if (rcPi == unchecked((int)0xC00D6D6E) || rcPi == unchecked((int)0xC00D6D6F))
                        r.D3D11Hint = true;
                    aborted = true;
                    break;
                }
                ph.Fed++;
            }
            finally
            {
                Release(sample);
                Release(buf);
            }

            DrainOutputs(transform, provides, outMax, ph, r);
        }

        sw.Stop();
        ph.Elapsed = sw.Elapsed.TotalSeconds;
        ph.Fps = ph.Elapsed > 0.0001 ? ph.Fed / ph.Elapsed : 0;

        // 冲尾：END_OF_STREAM 后把编码器里缓着的帧冲出来。
        // 实测这 MFT 需要**真实时间**才吐尾帧，所以两次尝试之间要 sleep；连续 5 轮无进展才放弃。
        Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_END_OF_STREAM, IntPtr.Zero);
        int idle = 0;
        for (int i = 0; i < 100; i++)
        {
            int before = ph.Out;
            DrainOutputs(transform, provides, outMax, ph, r);
            if (ph.Out == before) { if (++idle >= 5) break; Thread.Sleep(5); }
            else { idle = 0; Thread.Sleep(1); }
        }
        Fn<ProcessMessageFn>(transform, T_PROCESS_MESSAGE)(transform, MSG_NOTIFY_END_STREAMING, IntPtr.Zero);
        return !aborted;
    }

    // 取输出（一次 ProcessOutput 可能出一帧，循环到"暂时没输出"为止）
    private static void DrainOutputs(IntPtr transform, bool provides, int outMax, Phase ph, Result r)
    {
        var bufs = new MFT_OUTPUT_DATA_BUFFER[1];
        for (int guard = 0; guard < 64; guard++)
        {
            IntPtr sample = IntPtr.Zero, buffer = IntPtr.Zero;
            bool ownSample = false;
            try
            {
                if (!provides)
                {
                    int rcNew = MFCreateSample(out sample);
                    if (rcNew != 0) { r.FailHr = "MFCreateSample(out)=" + Hr(rcNew); return; }
                    ownSample = true;
                    rcNew = MFCreateMemoryBuffer((uint)outMax, out buffer);
                    if (rcNew != 0) { r.FailHr = "MFCreateMemoryBuffer(out)=" + Hr(rcNew); return; }
                    Fn<AddBufferFn>(sample, S_ADD_BUFFER)(sample, buffer);
                }

                bufs[0] = new MFT_OUTPUT_DATA_BUFFER();
                bufs[0].dwStreamID = 0;
                bufs[0].pSample = sample;
                bufs[0].dwStatus = 0;
                bufs[0].pEvents = IntPtr.Zero;

                uint status;
                int rc = Fn<ProcessOutputFn>(transform, T_PROCESS_OUTPUT)(transform, 0, 1, bufs, out status);
                if (rc == MF_E_TRANSFORM_NEED_MORE_INPUT) return;                 // 正常：还不够帧
                if (rc == MF_E_TRANSFORM_STREAM_CHANGE)
                {
                    L("    [ProcessOutput] MF_E_TRANSFORM_STREAM_CHANGE (0xC00D6D61)");
                    if (!provides) return;
                    continue;
                }
                // 实测 AMDh265Encoder 在"当前没有可取的输出"时返回 E_UNEXPECTED(0x8000FFFF)，
                // 而不是文档说的 MF_E_TRANSFORM_NEED_MORE_INPUT —— 按"暂无输出"处理，不算失败。
                if (rc == E_UNEXPECTED_HR)
                {
                    ph.OutSoft++;
                    ph.OutSoftHr = Hr(rc);
                    return;
                }
                if (rc != 0)
                {
                    if (r.FailHr == "-") r.FailHr = "ProcessOutput=" + Hr(rc);
                    L("    [ProcessOutput] rc=" + Hr(rc) + " status=" + status);
                    if (r.OutCbSize > 0 && rc == unchecked((int)0x8007007A))
                        L("    → 输出缓冲可能太小 (outMax=" + outMax + ", MFT 报 cbSize=" + r.OutCbSize + ")");
                    return;
                }

                IntPtr got = bufs[0].pSample != IntPtr.Zero ? bufs[0].pSample : sample;
                if (got == IntPtr.Zero) return;
                uint len;
                int rcLen = Fn<GetTotalLengthFn>(got, S_GET_TOTAL_LENGTH)(got, out len);
                if (rcLen != 0) { r.FailHr = "GetTotalLength=" + Hr(rcLen); }
                ph.Out++;
                ph.Bytes += len;
                if (ph.Out == 1)
                {
                    ph.FirstFrameBytes = len;
                    ph.FirstHex = FirstBytesHex(got, 24);
                    ph.NalTypes = NalTypesOf(got);
                }
                if (LooksLikeKeyframe(got)) ph.KeyFrames++;

                if (bufs[0].pSample != IntPtr.Zero && bufs[0].pSample != sample)
                    Release(bufs[0].pSample);
                if (bufs[0].pEvents != IntPtr.Zero) Release(bufs[0].pEvents);
            }
            finally
            {
                if (ownSample) { Release(buffer); Release(sample); }
            }
        }
    }

    // 把 sample 的前 n 字节读出来（失败返回 null）
    private static byte[] ReadHead(IntPtr sample, int n, out uint totalLen)
    {
        totalLen = 0;
        try
        {
            IntPtr vtbl = Marshal.ReadIntPtr(sample);
            IntPtr p41 = Marshal.ReadIntPtr(vtbl, IntPtr.Size * 41);   // IMFSample::ConvertToContiguousBuffer
            var conv = (ConvertToContiguousBufferFn)Marshal.GetDelegateForFunctionPointer(p41, typeof(ConvertToContiguousBufferFn));
            IntPtr mb;
            if (conv(sample, out mb) != 0 || mb == IntPtr.Zero) return null;
            try
            {
                IntPtr p; uint maxLen, curLen;
                if (Fn<LockFn>(mb, B_LOCK)(mb, out p, out maxLen, out curLen) != 0) return null;
                try
                {
                    Fn<GetTotalLengthFn>(sample, S_GET_TOTAL_LENGTH)(sample, out totalLen);
                    int cnt = (int)Math.Min((uint)n, totalLen);
                    if (cnt <= 0) return new byte[0];
                    var tmp = new byte[cnt];
                    Marshal.Copy(p, tmp, 0, cnt);
                    return tmp;
                }
                finally { Fn<UnlockFn>(mb, B_UNLOCK)(mb); }
            }
            finally { Release(mb); }
        }
        catch { return null; }
    }

    // 列出前若干字节里所有 Annex-B NAL 的类型（证明码流结构合法）
    private static string NalTypesOf(IntPtr sample)
    {
        uint total;
        byte[] head = ReadHead(sample, 400, out total);
        if (head == null || head.Length < 5) return "(n/a)";
        var sb = new StringBuilder();
        int i = 0;
        while (i + 4 < head.Length)
        {
            int sc = -1;
            if (head[i] == 0 && head[i + 1] == 0 && head[i + 2] == 1) sc = 3;
            else if (head[i] == 0 && head[i + 1] == 0 && head[i + 2] == 0 && head[i + 3] == 1) sc = 4;
            if (sc < 0) { i++; continue; }
            int h = i + sc;
            if (h + 1 >= head.Length) break;
            int nalType = (head[h] >> 1) & 0x3F;
            if (sb.Length > 0) sb.Append(",");
            sb.Append(nalType);
            i = h + 1;
        }
        return sb.Length > 0 ? sb.ToString() : "(no start code)";
    }

    private static string FirstBytesHex(IntPtr sample, int n)
    {
        try
        {
            uint total;
            byte[] head = ReadHead(sample, n, out total);
            if (head == null) return "(n/a)";
            if (head.Length == 0) return "(empty)";
            var sb = new StringBuilder();
            foreach (byte b in head) sb.Append(b.ToString("X2") + " ");
            return sb.ToString().Trim();
        }
        catch { return "(err)"; }
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ConvertToContiguousBufferFn(IntPtr self, out IntPtr buf);

    // HEVC 粗略关键帧判定：前 400 字节里出现 VPS(32)/SPS(33)/PPS(34) 或 IDR(19)/CRA(20) 参数集/IRAP NAL。
    // 注意：AMD 的输出每帧以 AUD(35) 开头，所以**不能**在第一个 NAL 不匹配时就返回 false。
    private static bool LooksLikeKeyframe(IntPtr sample)
    {
        try
        {
            uint total;
            byte[] head = ReadHead(sample, 400, out total);
            if (head == null || head.Length < 6) return false;
            int i = 0;
            while (i + 4 < head.Length)
            {
                int sc = -1;
                if (head[i] == 0 && head[i + 1] == 0 && head[i + 2] == 1) sc = 3;
                else if (head[i] == 0 && head[i + 1] == 0 && head[i + 2] == 0 && head[i + 3] == 1) sc = 4;
                if (sc < 0) { i++; continue; }
                int h = i + sc;
                if (h + 1 >= head.Length) break;
                int nalType = (head[h] >> 1) & 0x3F;
                if (nalType == 32 || nalType == 33 || nalType == 34 || nalType == 19 || nalType == 20)
                    return true;
                i = h + 1;
            }
            return false;
        }
        catch { return false; }
    }

    // ---------------------------------------------------------------- Main
    private static int Main(string[] args)
    {
        string mode = "both";
        int seconds = 3;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--list") mode = "list";
            else if (args[i] == "--only" && i + 1 < args.Length) { mode = args[i + 1]; i++; }
            else if (args[i] == "--frames" && i + 1 < args.Length) { int v; int.TryParse(args[i + 1], out v); if (v > 0) seconds = -v; i++; }
        }

        L("=== MF HEVC 编码 MFT 实测探针 ===");
        L("时间 " + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss"));

        int rc = MFStartup(MF_VERSION, 0);
        L("MFStartup(0x00020070) rc=" + Hr(rc));
        if (rc != 0) { DumpReport(); return 1; }

        try
        {
            int enumRc; string enumErr;
            var all = EnumHevcEncoders(out enumRc, out enumErr);
            L("MFTEnumEx(video encoder, HEVC, FLAG_ALL) rc=" + Hr(enumRc) + " count=" + all.Count
              + (enumErr != null ? " err=" + enumErr : ""));
            for (int i = 0; i < all.Count; i++)
                L("  [" + i + "] " + (all[i].Name ?? "(name unreadable)"));

            var pick = PickAmd(all);
            if (pick == null) { L("!! 没有可用的 HEVC 编码 MFT"); DumpReport(); return 1; }
            L("选中 MFT = " + (pick.Name ?? "(name unreadable)"));
            foreach (var c in all) if (!object.ReferenceEquals(c, pick)) Release(c.Ptr);
            all = new List<Candidate> { pick };

            if (mode == "list") { DumpReport(); return 0; }

            Guid riidTransform = new Guid("BF94C121-5B05-4E6F-8000-BA598961414D");

            // 先用文档化的 ActivateObject（槽 33）；失败再退到 QI
            bool viaActivate = true;
            {
                IntPtr probe = IntPtr.Zero;
                int rcA = Fn<ActivateObjectFn>(pick.Ptr, ACT_ACTIVATE_OBJECT)(pick.Ptr, ref riidTransform, out probe);
                L("[路径选择] IMFActivate::ActivateObject(vtable 槽 33) rc=" + Hr(rcA));
                if (rcA == 0 && probe != IntPtr.Zero) { Release(probe); viaActivate = true; }
                else
                {
                    IntPtr probe2;
                    int rcQ = Marshal.QueryInterface(pick.Ptr, ref riidTransform, out probe2);
                    L("[路径选择] QueryInterface(IMFTransform) rc=" + Hr(rcQ));
                    if (rcQ == 0) { Release(probe2); viaActivate = false; }
                    else { L("!! 两条路都拿不到 IMFTransform"); DumpReport(); return 1; }
                }
                L("[路径选择] 实际走 = " + (viaActivate ? "ActivateObject" : "QueryInterface"));
            }

            var results = new List<Result>();
            if (mode == "both" || mode == "720")
            {
                int secs = seconds > 0 ? seconds : 3;
                results.Add(RunSize(pick, riidTransform, 1280, 720, 60, 6000000, secs, viaActivate));
            }
            if (mode == "both" || mode == "1600")
            {
                int secs = seconds > 0 ? seconds : 3;
                results.Add(RunSize(pick, riidTransform, 2560, 1600, 60, 40000000, secs, viaActivate));
            }

            // ---- 汇总 ----
            L("");
            L("=== 汇总 ===");
            L("MFT = " + (pick.Name ?? "(name unreadable)"));
            L("激活路径 = " + (viaActivate ? "ActivateObject(slot 33)" : "QueryInterface"));
            bool needD3D = false;
            bool anyEncoded = false;
            foreach (var r in results)
            {
                if (r.D3D11Hint) needD3D = true;
                if (r.FramesOut > 0) anyEncoded = true;
                L("[" + r.W + "x" + r.H + "] SetOutputType=" + r.SetOutRc + " SetInputType=" + r.SetInRc
                  + " configured=" + r.Configured + " fed=" + r.FramesFed + " out=" + r.FramesOut
                  + " fps=" + r.RealFps.ToString("F1") + " bytes=" + r.TotalBytes
                  + " first=" + r.FirstFrameBytes + " key=" + r.KeyFrames
                  + (r.Burst != null && r.Burst.Elapsed > 0.001
                        ? " burst=" + (r.Burst.Fed / r.Burst.Elapsed).ToString("F1") + "fps喂/"
                          + (r.Burst.Out / r.Burst.Elapsed).ToString("F1") + "fps出"
                        : "")
                  + (r.FailHr != "-" ? " FAIL=" + r.FailHr : ""));
            }
            uint aware = 0;
            foreach (var r in results) if (r.D3dAwareAttr != 0) aware = r.D3dAwareAttr;
            L("MF_SA_D3D11_AWARE(声明位) = " + (aware != 0 ? aware.ToString() : "0/absent"));
            L("需要 D3D11 纹理输入 = "
              + (needD3D ? "是（配置/喂帧真的失败了，下一步要做 D3D11 纹理路径）"
                         : (anyEncoded ? "否 —— 系统内存 NV12 直接喂通了（声明 D3D11-aware 不等于必须用纹理）"
                                      : "未知（没跑到编码步）")));
            foreach (var r in results)
                if (r.FirstFrameHex != "-") { L("[" + r.W + "x" + r.H + "] 首帧前几字节: " + r.FirstFrameHex); break; }
        }
        finally
        {
            MFShutdown();
        }

        DumpReport();
        return 0;
    }

    private static void DumpReport()
    {
        try
        {
            string path = Path.Combine(Path.GetTempPath(),
                "mf-enc-test-" + DateTime.Now.ToString("yyyyMMdd-HHmmss") + ".txt");
            File.WriteAllText(path, Log.ToString(), new UTF8Encoding(false));
            Console.WriteLine("REPORT=" + path);
        }
        catch (Exception ex)
        {
            Console.WriteLine("REPORT-WRITE-FAIL " + ex.GetType().Name);
        }
        Console.Out.Flush();
    }
}
