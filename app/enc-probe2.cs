// enc-probe2.cs —— AMF 调用形态实证探针（2026-11-20）
//
// 背景：enc-probe.cs 在第一轮里 AMFInit 已经 rc=0（核显生效后），但 CreateComponent 返回
// 11665408(0x00B20000)。那是我**签名写错**：AMF 的 CreateComponent 不是"两个 GUID"，
// 而是一个组件名字符串 + 出参。AMF 的组件名到底是宽字符还是 ASCII、参数顺序如何，
// 官方头文件在 GitHub 上抓不到（网络超时），所以这里用**实证**：
//   每个调用形态跑一个独立进程；崩了（0xC0000005）也只崩这一个，下一次继续。
//
// 用法（由 PowerShell 驱动）：
//   enc-probe2.exe ver                              # 读 AMF_VERSION 验证 vtable 槽位
//   enc-probe2.exe nameout  <componentName>         # CreateComponent(名字, &comp)
//   enc-probe2.exe outname  <componentName>         # CreateComponent(&comp, 名字)
//   enc-probe2.exe nameouta <componentName>         # CreateComponent(ASCII 名字, &comp)
//
// 退出码：0 = 成功创建；其它 = AMF 返回码低 8 位；200 = 本进程收到异常；崩溃由 OS 报 0xC0000005
using System;
using System.Runtime.InteropServices;
using System.Text;

internal static class EncProbe2
{
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern IntPtr LoadLibraryW(string path);
    [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Ansi)]
    private static extern IntPtr GetProcAddress(IntPtr mod, string name);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int AmfInitFn(ulong version, out IntPtr factory);

    // 形态 A：CreateComponent(const wchar_t* name, AMFComponent** out)
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CCFn_NameOut(IntPtr self, [MarshalAs(UnmanagedType.LPWStr)] string name, out IntPtr comp);
    // 形态 B：CreateComponent(AMFComponent** out, const wchar_t* name)
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CCFn_OutName(IntPtr self, out IntPtr comp, [MarshalAs(UnmanagedType.LPWStr)] string name);
    // 形态 C：ASCII 名字版
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int CCFn_NameOutA(IntPtr self, [MarshalAs(UnmanagedType.LPStr)] string name, out IntPtr comp);

    // AMF_VERSION { amf_uint32 major, minor, release, build; }
    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    private delegate int GetVersionFn(IntPtr self, IntPtr versionOut);

    private static ulong AmfVer(int a, int b, int c, int d)
    {
        return ((ulong)a << 48) | ((ulong)b << 32) | ((ulong)c << 16) | (ulong)d;
    }

    private static IntPtr Factory()
    {
        IntPtr mod = LoadLibraryW("amfrt64.dll");
        if (mod == IntPtr.Zero) { Console.WriteLine("LOAD_FAIL"); return IntPtr.Zero; }
        IntPtr fn = GetProcAddress(mod, "AMFInit");
        if (fn == IntPtr.Zero) { Console.WriteLine("NO_AMFINIT"); return IntPtr.Zero; }
        AmfInitFn init = (AmfInitFn)Marshal.GetDelegateForFunctionPointer(fn, typeof(AmfInitFn));
        IntPtr fac = IntPtr.Zero;
        int rc = init(AmfVer(1, 4, 36, 0), out fac);
        Console.WriteLine("AMFInit rc=" + rc + " factory=0x" + fac.ToInt64().ToString("X"));
        return rc == 0 ? fac : IntPtr.Zero;
    }

    private static IntPtr Slot(IntPtr obj, int index)
    {
        IntPtr vtbl = Marshal.ReadIntPtr(obj);
        return Marshal.ReadIntPtr(vtbl, IntPtr.Size * index);
    }

    private static int Main(string[] args)
    {
        string mode = args.Length > 0 ? args[0] : "ver";
        string name = args.Length > 1 ? args[1] : "AMFVideoEncoder_HEVC";
        try
        {
            IntPtr fac = Factory();
            if (fac == IntPtr.Zero) return 99;

            if (mode == "ver")
            {
                // 依次读 3/4/5 槽，看哪一个是 GetAMFVersion（能返回 0 且字段合理）
                for (int slot = 3; slot <= 6; slot++)
                {
                    IntPtr buf = Marshal.AllocHGlobal(32);
                    try
                    {
                        for (int i = 0; i < 32; i += 4) Marshal.WriteInt32(buf, i, -1);
                        GetVersionFn fn = (GetVersionFn)Marshal.GetDelegateForFunctionPointer(Slot(fac, slot), typeof(GetVersionFn));
                        int rc = fn(fac, buf);
                        int a = Marshal.ReadInt32(buf, 0), b = Marshal.ReadInt32(buf, 4);
                        int c = Marshal.ReadInt32(buf, 8), d = Marshal.ReadInt32(buf, 12);
                        Console.WriteLine("slot" + slot + " rc=" + rc + " ver=" + a + "." + b + "." + c + "." + d);
                    }
                    catch (Exception e) { Console.WriteLine("slot" + slot + " 异常: " + e.Message); }
                    finally { Marshal.FreeHGlobal(buf); }
                }
                return 0;
            }

            // slot 3 当 CreateComponent
            IntPtr cc = Slot(fac, 3);
            Console.WriteLine("mode=" + mode + " name=" + name + " slot3=0x" + cc.ToInt64().ToString("X"));
            IntPtr comp = IntPtr.Zero;
            int r;
            if (mode == "nameout")
            {
                var fn = (CCFn_NameOut)Marshal.GetDelegateForFunctionPointer(cc, typeof(CCFn_NameOut));
                r = fn(fac, name, out comp);
            }
            else if (mode == "outname")
            {
                var fn = (CCFn_OutName)Marshal.GetDelegateForFunctionPointer(cc, typeof(CCFn_OutName));
                r = fn(fac, out comp, name);
            }
            else if (mode == "nameouta")
            {
                var fn = (CCFn_NameOutA)Marshal.GetDelegateForFunctionPointer(cc, typeof(CCFn_NameOutA));
                r = fn(fac, name, out comp);
            }
            else { Console.WriteLine("未知 mode"); return 98; }

            Console.WriteLine("rc=" + r + " (0x" + r.ToString("X8") + ") comp=0x" + comp.ToInt64().ToString("X"));
            return r == 0 ? 0 : 1;
        }
        catch (Exception e)
        {
            Console.WriteLine("EXCEPTION: " + e.GetType().Name + " " + e.Message);
            return 200;
        }
    }
}
