// mf-probe.cs —— Media Foundation 编码器 MFT 枚举探针（2026-11-20）
//
// 为什么用它替代手搓 AMF：
//   AMF 的 AMFFactory vtable 布局实测对不上（enc-probe2 槽位探测），System32 里也只有 144KB 的
//   amfrt64.dll 加载器、拿不到头文件 → 继续猜 ABI 等于赌博。Media Foundation 是微软公开文档的稳定接口，
//   而且 AMD/Intel/NVIDIA 都把硬件编码器注册成 MF 变换 —— 一套接口能覆盖三家。
//
// 本探针只做一件最关键的事：**按输出格式枚举"谁能编"**。
//   · 有 HEVC(HEVC) 编码器   → 非 N 卡也能做 2K HEVC，值得自研 mfenc.exe
//   · 只有 H264             → 和现在 ffmpeg h264_mf 能力相同，自研无意义
//   · 全程只读，不编码、不改系统
//
// 编译：
//   %WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize+ /target:exe ^
//       /platform:x64 /out:app\bin\mf-probe.exe app\mf-probe.cs
//
// 用法：mf-probe.exe            # 枚举 H264 / HEVC / HEVC-Main10
using System;
using System.Runtime.InteropServices;

internal static class MfProbe
{
    // MF_VERSION = (MF_SDK_VERSION<<16)|MF_API_VERSION = 0x00020070
    private const uint MF_VERSION = 0x00020070;
    private const uint MFT_ENUM_FLAG_ALL = 0x0000003F;

    [DllImport("mfplat.dll")] private static extern int MFStartup(uint version, uint flags);
    [DllImport("mfplat.dll")] private static extern int MFShutdown();
    [DllImport("mfplat.dll")]
    private static extern int MFTEnumEx(Guid category, uint flags, IntPtr inType, IntPtr outType, out IntPtr activates, out uint count);

    [StructLayout(LayoutKind.Sequential)]
    private struct MFT_REGISTER_TYPE_INFO { public Guid guidMajorType; public Guid guidSubtype; }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ReleaseFn(IntPtr self);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetAllocatedStringFn(IntPtr self, ref Guid key, out IntPtr value, out uint len);

    // IMFAttributes 文档化的 vtable 顺序里 GetAllocatedString 是第 13 槽（0=QI,1=AddRef,2=Release,3=GetItem...）
    private const int IDX_GET_ALLOCATED_STRING = 13;
    private static readonly Guid MFT_FRIENDLY_NAME_Attribute = new Guid("314FFBAE-5B41-4C95-9C19-4E7D586FACE3");

    // 四字符码 GUID：{fourcc_le, 0x0000, 0x0010, {0x80,0,0,0xAA,0,0x38,0x9B,0x71}}
    private static Guid FourCC(string cc)
    {
        uint v = (uint)(cc[0] | (cc[1] << 8) | (cc[2] << 16) | (cc[3] << 24));
        return new Guid(unchecked((int)v), 0x0000, 0x0010,
            new byte[] { 0x80, 0x00, 0x00, 0xAA, 0x00, 0x38, 0x9B, 0x71 });
    }

    private static readonly Guid MFMediaType_Video = new Guid("73646976-0000-0010-8000-00AA00389B71");
    private static readonly Guid MFT_CATEGORY_VIDEO_ENCODER = new Guid("F79EAC7D-E545-4387-BDEE-D647D7BDE42A");

    private static string NameOf(IntPtr activate)
    {
        try
        {
            IntPtr vtbl = Marshal.ReadIntPtr(activate);
            IntPtr p = Marshal.ReadIntPtr(vtbl, IntPtr.Size * IDX_GET_ALLOCATED_STRING);
            var fn = (GetAllocatedStringFn)Marshal.GetDelegateForFunctionPointer(p, typeof(GetAllocatedStringFn));
            Guid key = MFT_FRIENDLY_NAME_Attribute;
            IntPtr val; uint len;
            if (fn(activate, ref key, out val, out len) == 0 && val != IntPtr.Zero)
            {
                string s = Marshal.PtrToStringUni(val);
                Marshal.FreeCoTaskMem(val);
                return s;
            }
        }
        catch { }
        return null;
    }

    private static void Release(IntPtr o)
    {
        try
        {
            IntPtr vtbl = Marshal.ReadIntPtr(o);
            IntPtr p = Marshal.ReadIntPtr(vtbl, IntPtr.Size * 2);
            var fn = (ReleaseFn)Marshal.GetDelegateForFunctionPointer(p, typeof(ReleaseFn));
            fn(o);
        }
        catch { }
    }

    private static int ProbeOne(string label, string fourcc, out int hw, out int sw)
    {
        hw = 0; sw = 0;
        Guid subtype = FourCC(fourcc);
        var info = new MFT_REGISTER_TYPE_INFO { guidMajorType = MFMediaType_Video, guidSubtype = subtype };
        IntPtr buf = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(MFT_REGISTER_TYPE_INFO)));
        IntPtr activates = IntPtr.Zero; uint count = 0;
        try
        {
            Marshal.StructureToPtr(info, buf, false);
            int rc = MFTEnumEx(MFT_CATEGORY_VIDEO_ENCODER, MFT_ENUM_FLAG_ALL, IntPtr.Zero, buf, out activates, out count);
            if (rc != 0) { Console.WriteLine("  [" + label + "] MFTEnumEx rc=" + rc); return rc; }
            Console.WriteLine("  [" + label + "] 找到 " + count + " 个编码器");
            for (int i = 0; i < count; i++)
            {
                IntPtr a = Marshal.ReadIntPtr(activates, IntPtr.Size * i);
                string nm = NameOf(a);
                if (nm == null) nm = "(名字读不到)";
                bool isHw = nm.IndexOf("hardware", StringComparison.OrdinalIgnoreCase) >= 0
                         || nm.IndexOf("AMD", StringComparison.OrdinalIgnoreCase) >= 0
                         || nm.IndexOf("Intel", StringComparison.OrdinalIgnoreCase) >= 0
                         || nm.IndexOf("NVIDIA", StringComparison.OrdinalIgnoreCase) >= 0
                         || nm.IndexOf("H.264 Encoder MFT", StringComparison.OrdinalIgnoreCase) >= 0
                         || nm.IndexOf("HEVC Encoder MFT", StringComparison.OrdinalIgnoreCase) >= 0;
                if (isHw) hw++; else sw++;
                Console.WriteLine("    - " + nm);
                Release(a);
            }
            return 0;
        }
        finally
        {
            if (activates != IntPtr.Zero) Marshal.FreeCoTaskMem(activates);
            Marshal.FreeHGlobal(buf);
        }
    }

    private static int Main()
    {
        int rc = MFStartup(MF_VERSION, 0);
        Console.WriteLine("MFStartup rc=" + rc);
        if (rc != 0) return 1;
        try
        {
            Console.WriteLine("=== 视频编码器 MFT 枚举（按输出格式过滤）===");
            int hw = 0, sw = 0;
            Console.WriteLine("[H.264 / 'H264']");
            ProbeOne("H264", "H264", out hw, out sw);
            Console.WriteLine("[HEVC / 'HEVC']");
            int hw2 = 0, sw2 = 0;
            ProbeOne("HEVC", "HEVC", out hw2, out sw2);
            Console.WriteLine("[HEVC Main10 / 'HEVS']");
            int hw3 = 0, sw3 = 0;
            ProbeOne("HEVS", "HEVS", out hw3, out sw3);

            Console.WriteLine("");
            Console.WriteLine("=== 结论 ===");
            Console.WriteLine("  能编 H.264 的硬件编码器: " + hw);
            Console.WriteLine("  能编 HEVC  的硬件编码器: " + hw2);
            Console.WriteLine("  能编 HEVC10 的硬件编码器: " + hw3);
            if (hw2 > 0 || hw3 > 0) Console.WriteLine("  => 非 NVIDIA 设备可以做 HEVC 硬编（值得自研 mfenc）");
            else Console.WriteLine("  => 只有 H.264 硬编：自研 mfenc 的上限与现有 ffmpeg h264_mf 相同，需重新评估");
            return 0;
        }
        finally { MFShutdown(); }
    }
}
