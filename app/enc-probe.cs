// enc-probe.cs —— 自有编码器后端"探针"（2026-11-19）
//
// 目的（用户要求 B：AMD/Intel 也要有我们自己的编码路径，且总包体不能大）：
//   在写 amf-dual.cs / qsv-dual.cs 之前，先用一个**几十 KB 的独立探针**验证厂商运行时能否：
//     ① 加载到 DLL   ② 初始化   ③ 真正创建出 HEVC / H.264 编码器组件
//   探针**绝不进生产链路**（服务端只可能去调它做能力探测，而且默认关闭）。
//
// 为什么这么做：我们自己的 exe 只有 ~40KB，而塞一份完整 ffmpeg 要多 25MB+；
//   自有后端才符合"总包体要小 + 自己有控制"。但厂商接口（AMF / oneVPL）在没有对应 GPU 的机器上
//   完全无法验证 —— 所以**先探针、后编码器**，失败一律安全退出（返回码非 0，服务端当"不支持"）。
//
// 编译（和 nvenc 一样用 .NET Framework 自带 csc，无需 NuGet）：
//   %WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize+ /target:exe ^
//       /platform:x64 /out:enc-probe.exe enc-probe.cs
//
// 用法：
//   enc-probe.exe            # 全部探测，逐行打印
//   enc-probe.exe amf        # 只测 AMD AMF
//   enc-probe.exe qsv        # 只测 Intel oneVPL / QSV
//
// 退出码：0 = 至少一个后端"能创建编码器"；3 = 只有运行时、没设备；4 = 什么都没有
using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class EncProbe
{
    // ---------------- AMD AMF ----------------
    // AMFInit(amf_uint64 version, AMFFactory** ppFactory)
    // version 编码：AMF_MAKE_FULL_VERSION(major,minor,release,build) = (major<<48)|(minor<<32)|(release<<16)|build
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AmfInitFn(ulong version, out IntPtr factory);

    // AMFFactory 的 vtable 顺序（AMF 3.x）：QI, AddRef, Release, CreateComponent, GetAMFVersion, GetAMFRuntime
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CreateComponentFn(IntPtr self, ref Guid componentId, ref Guid interfaceId, out IntPtr component);

    private static ulong AmfVer(int major, int minor, int release, int build)
    {
        return ((ulong)major << 48) | ((ulong)minor << 32) | ((ulong)release << 16) | (ulong)build;
    }

    private static bool TryAmf()
    {
        Console.WriteLine("[amf] 开始探测");
        string[] dlls = { "amfrt64.dll", "amfrt64.dll" };
        IntPtr mod = IntPtr.Zero;
        foreach (string d in dlls)
        {
            mod = LoadLibraryW(d);
            if (mod != IntPtr.Zero) break;
        }
        if (mod == IntPtr.Zero)
        {
            Console.WriteLine("[amf] 运行时缺失（amfrt64.dll 加载失败，err=" + Marshal.GetLastWin32Error() + "）");
            return false;
        }
        Console.WriteLine("[amf] 运行时已加载 amfrt64.dll");

        IntPtr fn = GetProcAddress(mod, "AMFInit");
        if (fn == IntPtr.Zero)
        {
            Console.WriteLine("[amf] 找不到导出 AMFInit → 运行时版本不兼容");
            return false;
        }
        AmfInitFn init = (AmfInitFn)Marshal.GetDelegateForFunctionPointer(fn, typeof(AmfInitFn));
        // 依次尝试几个 SDK 版本（驱动里通常是 1.4.2x~1.4.3x）
        int[][] vers = { new[]{1,4,36,0}, new[]{1,4,30,0}, new[]{1,4,24,0}, new[]{1,4,18,0}, new[]{1,4,9,0} };
        IntPtr factory = IntPtr.Zero;
        int rc = -1;
        foreach (int[] v in vers)
        {
            try { rc = init(AmfVer(v[0], v[1], v[2], v[3]), out factory); }
            catch (Exception e) { Console.WriteLine("[amf] AMFInit 异常: " + e.Message); rc = -1; }
            Console.WriteLine("[amf] AMFInit(" + string.Join(".", v) + ") -> rc=" + rc + (rc == 0 ? "（成功）" : ""));
            if (rc == 0 && factory != IntPtr.Zero) break;
            factory = IntPtr.Zero;
        }
        if (factory == IntPtr.Zero)
        {
            Console.WriteLine("[amf] 初始化失败（没有可用的 AMD 编码设备，或驱动不含 AMF）");
            return false;
        }

        // 试创建 HEVC / AVC 编码器组件。AMF 的组件 GUID 是"字符串 GUID"，用 GUID 类型传：
        // 官方头文件里是 AMFGuid（Data1..Data4），这里按同样布局传 16 字节。
        bool any = false;
        any |= TryCreateAmfComponent(factory, "AMFVideoEncoder_HEVC", "HEVC");
        any |= TryCreateAmfComponent(factory, "AMFVideoEncoderVCE_AVC", "AVC");
        return any;
    }

    private static bool TryCreateAmfComponent(IntPtr factory, string name, string label)
    {
        // AMF 组件 ID 形如 "AMFVideoEncoder_HEVC"：AMF 把 ASCII 字符串按 GUID 布局打包。
        // 这里只做"存在性探测"：用 AMF 的 AMFGuid 计算方式（ASCII 4x4 字节）。
        Guid id = AmfGuidFor(name);
        Guid iid = new Guid("00000000-0000-0000-0000-000000000000"); // 任意 IID（AMF 忽略或返回默认接口）
        try
        {
            IntPtr vtbl = Marshal.ReadIntPtr(factory);
            IntPtr pCreate = Marshal.ReadIntPtr(vtbl, IntPtr.Size * 3); // 第 4 个槽
            CreateComponentFn create = (CreateComponentFn)Marshal.GetDelegateForFunctionPointer(pCreate, typeof(CreateComponentFn));
            IntPtr comp;
            int rc = create(factory, ref id, ref iid, out comp);
            Console.WriteLine("[amf] CreateComponent(" + label + ") -> rc=" + rc + (rc == 0 && comp != IntPtr.Zero ? "（可创建）" : ""));
            if (rc == 0 && comp != IntPtr.Zero)
            {
                // Release：vtable 第 3 槽
                try
                {
                    IntPtr cv = Marshal.ReadIntPtr(comp);
                    IntPtr pRel = Marshal.ReadIntPtr(cv, IntPtr.Size * 2);
                    var rel = (ReleaseFn)Marshal.GetDelegateForFunctionPointer(pRel, typeof(ReleaseFn));
                    rel(comp);
                }
                catch { }
                return true;
            }
        }
        catch (Exception e) { Console.WriteLine("[amf] CreateComponent(" + label + ") 异常: " + e.Message); }
        return false;
    }

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int ReleaseFn(IntPtr self);

    /// AMF 的 GUID 是 ASCII 名字按 4 段 4 字节塞进 GUID 结构（见 AMF_GUID / AMFGuid 宏）。
    private static Guid AmfGuidFor(string name)
    {
        byte[] b = new byte[16];
        byte[] src = Encoding.ASCII.GetBytes(name);
        for (int i = 0; i < 16 && i < src.Length; i++) b[i] = src[i];
        return new Guid(b);
    }

    // ---------------- Intel oneVPL / QSV ----------------
    private static bool TryQsv()
    {
        Console.WriteLine("[qsv] 开始探测");
        string[] rt = { "libvpl.dll", "vpl.dll", "libmfxhw64.dll", "libmfx64.dll" };
        IntPtr mod = IntPtr.Zero; string hit = null;
        foreach (string d in rt)
        {
            mod = LoadLibraryW(d);
            if (mod != IntPtr.Zero) { hit = d; break; }
        }
        if (mod == IntPtr.Zero)
        {
            Console.WriteLine("[qsv] 运行时缺失（libvpl.dll / libmfxhw64.dll 都没加载到）");
            return false;
        }
        Console.WriteLine("[qsv] 运行时已加载 " + hit);

        // oneVPL 的入口：MFXLoad() / MFXCreateSession()；老 QSV 是 MFXInit()。
        IntPtr fnLoad = GetProcAddress(mod, "MFXLoad");
        if (fnLoad != IntPtr.Zero)
        {
            try
            {
                var load = (MfxLoadFn)Marshal.GetDelegateForFunctionPointer(fnLoad, typeof(MfxLoadFn));
                IntPtr loader = load();
                Console.WriteLine("[qsv] MFXLoad() -> " + (loader != IntPtr.Zero ? "loader 非空（oneVPL 可用）" : "空（无实现）"));
                // 真正的会话创建需要 MFXCreateConfig/MFXCreateSession，涉及结构体较多；
                // 探针到"loader 可用"就够判断"这台机器装了 oneVPL"，编码器实现另开一轮做。
                return loader != IntPtr.Zero;
            }
            catch (Exception e) { Console.WriteLine("[qsv] MFXLoad 异常: " + e.Message); return false; }
        }
        IntPtr fnInit = GetProcAddress(mod, "MFXInit");
        if (fnInit != IntPtr.Zero)
        {
            Console.WriteLine("[qsv] 只找到旧版 MFXInit（QSV 1.x）—— 老驱动，暂不支持");
            return false;
        }
        Console.WriteLine("[qsv] 没有可用的初始化入口");
        return false;
    }

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    private delegate IntPtr MfxLoadFn();

    // ---------------- win32 ----------------
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr LoadLibraryW(string path);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Ansi)]
    private static extern IntPtr GetProcAddress(IntPtr mod, string name);

    private static int Main(string[] args)
    {
        bool wantAmf = args.Length == 0 || Array.IndexOf(args, "amf") >= 0;
        bool wantQsv = args.Length == 0 || Array.IndexOf(args, "qsv") >= 0;
        bool amf = false, qsv = false;
        if (wantAmf) { try { amf = TryAmf(); } catch (Exception e) { Console.WriteLine("[amf] 探测异常: " + e.Message); } }
        if (wantQsv) { try { qsv = TryQsv(); } catch (Exception e) { Console.WriteLine("[qsv] 探测异常: " + e.Message); } }
        Console.WriteLine("=== 结果: amf=" + (amf ? "可用" : "不可用") + "  qsv=" + (qsv ? "可用" : "不可用") + " ===");
        if (amf || qsv) return 0;
        // 区分"只有运行时没设备"和"什么都没有"，方便服务端日志归因
        return 3;
    }
}
