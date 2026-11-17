// nvpreset-spike.cs —— 隔离探针：摸清本机 NVENC DLL（API 11）到底接受哪些 preset / 版本字段
//
// 背景：nvenc-dual.cs 里 nvEncGetEncodePresetConfig（老）和 ...Ex 拿 P1 preset 都返回 rc=15
// （NV_ENC_ERR_INVALID_VERSION），于是编码器一直退到"手搓 NV_ENC_CONFIG"——那条路只对 HEVC 成立，
// H.264 用它就报 rc=8 Unsupported color format。所以先问清楚：这块 DLL 能用哪个 preset、哪个版本号。
//
// 做法（函数表索引/表基址与 nvenc-dual.cs **完全一致**，避免自己另搞一套）：
//   ① 枚举该 codec 支持的 preset GUID（不猜 GUID），并把 P1 也一起试；
//   ② 每个 GUID × {老 API, Ex API} × 版本号 {5..1, 带/不带高 bit} 逐个试，打印成功的组合；
//   ③ 命中后打印 config 的前 16 字节，确认不是空壳。
//
// 编译：csc /nologo /target:exe /platform:x64 /unsafe /optimize+ /out:nvpreset-spike.exe ^
//         /r:SharpDX.dll /r:SharpDX.DXGI.dll /r:SharpDX.Direct3D11.dll /r:SharpDX.Mathematics.dll nvpreset-spike.cs
// 运行：nvpreset-spike.exe [hevc|h264]
// 说明：只在隔离环境跑；占用一个 NVENC 会话几秒，不碰桌面复制（不和生产的采集冲突）。
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;

class NvPresetSpike
{
    const uint NVENCAPI_VERSION = 11;
    const int NV_ENC_SUCCESS = 0;
    const int NV_ENC_DEVICE_TYPE_DIRECTX = 0;
    const int NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY = 3;
    const int FnTableBase = 8;      // 与 nvenc-dual.cs 一致：表从 +8 开始

    static Guid GUID_CODEC_HEVC = new Guid("790cdc88-4522-4d7b-9425-bda9975f7603");
    static Guid GUID_CODEC_H264 = new Guid("6bc82762-4e63-4ca4-aa85-1e50f321f6bf");
    static Guid GUID_PRESET_P1 = new Guid("fc0a8d3e-45f8-4cf8-80c7-298871590ebf");

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
    static extern IntPtr LoadLibrary(string name);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Ansi)]
    static extern IntPtr GetProcAddress(IntPtr h, string name);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnCreateInstance(IntPtr fnList);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnOpenEx(IntPtr p, out IntPtr session);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPreset(IntPtr s, ref Guid c, ref Guid p, IntPtr cfg);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPresetEx(IntPtr s, ref Guid c, ref Guid p, int tuning, IntPtr cfg);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnPresetGuids(IntPtr s, ref Guid c, byte[] guids, uint cap, out uint n);
    [UnmanagedFunctionPointer(CallingConvention.StdCall)] delegate int FnDestroy(IntPtr s);

    static IntPtr listPtr;
    static T GetFn<T>(int index) where T : class
    {
        IntPtr p = Marshal.ReadIntPtr(listPtr, FnTableBase + IntPtr.Size * index);
        if (p == IntPtr.Zero) return null;
        return (T)(object)Marshal.GetDelegateForFunctionPointer(p, typeof(T));
    }
    static uint SV(int ver) { return NVENCAPI_VERSION | ((uint)ver << 16) | (0x7u << 28); }

    static void Main(string[] args)
    {
        string only = args.Length > 0 ? args[0].ToLowerInvariant() : "";
        IntPtr h = LoadLibrary("nvEncodeAPI64.dll");
        if (h == IntPtr.Zero) { Console.WriteLine("nvEncodeAPI64.dll 加载失败"); return; }
        IntPtr createPtr = GetProcAddress(h, "NvEncodeAPICreateInstance");
        if (createPtr == IntPtr.Zero) { Console.WriteLine("找不到 NvEncodeAPICreateInstance"); return; }

        listPtr = Marshal.AllocHGlobal(4096);
        for (int i = 0; i < 1024; i++) Marshal.WriteInt32(listPtr, i * 4, 0);
        Marshal.WriteInt32(listPtr, 0, unchecked((int)SV(2)));
        var fnCreate = (FnCreateInstance)Marshal.GetDelegateForFunctionPointer(createPtr, typeof(FnCreateInstance));
        int rc = fnCreate(listPtr);
        if (rc != 0) { Console.WriteLine("NvEncodeAPICreateInstance rc=" + rc); return; }
        Console.WriteLine("函数表 ok (base=" + FnTableBase + ")");

        var fOpenEx = GetFn<FnOpenEx>(29);
        var fPreset = GetFn<FnPreset>(10);
        var fPresetGuids = GetFn<FnPresetGuids>(9);
        var fPresetEx = GetFn<FnPresetEx>(39);
        var fDestroy = GetFn<FnDestroy>(27);
        Console.WriteLine("fn: openEx=" + (fOpenEx != null) + " preset=" + (fPreset != null) + " guids=" + (fPresetGuids != null) + " presetEx=" + (fPresetEx != null));

        // 建一个 D3D11 设备（会话需要）
        IntPtr devPtr = IntPtr.Zero;
        SharpDX.Direct3D11.Device dev = null;
        try { dev = new SharpDX.Direct3D11.Device(SharpDX.Direct3D.DriverType.Hardware, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport); devPtr = dev.NativePointer; }
        catch (Exception e) { Console.WriteLine("D3D11 设备失败: " + e.Message); }

        var codecs = new List<KeyValuePair<string, Guid>>();
        codecs.Add(new KeyValuePair<string, Guid>("hevc", GUID_CODEC_HEVC));
        codecs.Add(new KeyValuePair<string, Guid>("h264", GUID_CODEC_H264));

        foreach (var c in codecs)
        {
            if (only != "" && only != c.Key) continue;
            Console.WriteLine("\n========== " + c.Key + " ==========");
            IntPtr p = Marshal.AllocHGlobal(256);
            for (int i = 0; i < 64; i++) Marshal.WriteInt32(p, i * 4, 0);
            Marshal.WriteInt32(p, 0, unchecked((int)SV(1)));
            Marshal.WriteInt32(p, 4, NV_ENC_DEVICE_TYPE_DIRECTX);
            Marshal.WriteIntPtr(p, 8, devPtr);
            IntPtr session = IntPtr.Zero;
            int orc = fOpenEx(p, out session);
            Marshal.FreeHGlobal(p);
            if (orc != 0) { Console.WriteLine("OpenEncodeSessionEx rc=" + orc + "（跳过）"); continue; }
            Console.WriteLine("会话 ok");

            var cg0 = c.Value;
            uint n = 0;
            var buf = new byte[64 * 16];
            int grc = fPresetGuids == null ? -1 : fPresetGuids(session, ref cg0, buf, 64, out n);
            Console.WriteLine("presetGuids rc=" + grc + " n=" + n);
            var presets = new List<Guid>();
            for (int i = 0; i < Math.Min(n, 64); i++)
            {
                var b = new byte[16]; Array.Copy(buf, i * 16, b, 0, 16);
                presets.Add(new Guid(b));
            }
            presets.Add(GUID_PRESET_P1);   // 代码里一直用的那个，也试

            int hitOld = 0, hitEx = 0;
            foreach (var pg in presets)
            {
                bool any = false;
                for (int ver = 5; ver >= 1; ver--)
                {
                    foreach (bool hi in new[] { true, false })
                    {
                        uint sv = SV(ver);
                        if (hi) sv |= (1u << 31);
                        int r1 = -999, r2 = -999;
                        string hx = "";
                        IntPtr cfg = Marshal.AllocHGlobal(8192);
                        for (int i = 0; i < 2048; i++) Marshal.WriteInt32(cfg, i * 4, 0);
                        Marshal.WriteInt32(cfg, 0, unchecked((int)sv));
                        // 2026-11-17：内层 NV_ENC_CONFIG 自己的 version 也填上（驱动会校验嵌套版本号）
                        Marshal.WriteInt32(cfg, 8, unchecked((int)(NVENCAPI_VERSION | (9u << 16) | (0x7u << 28) | (1u << 31))));
                        if (fPreset != null) { var a = c.Value; var b2 = pg; r1 = fPreset(session, ref a, ref b2, cfg); }
                        if (hitOld == 0 && hitEx == 0 && pg.Equals(presets[0])) Console.WriteLine("   rc: ver=" + ver + (hi ? "+" : "-") + " old=" + r1 + " ex=" + r2);
                        if (r1 == NV_ENC_SUCCESS) { hx = Hex(cfg, 8, 16); any = true; hitOld++; Console.WriteLine("老API ok: preset=" + pg + " sv=0x" + sv.ToString("X8") + " presetCfg[8..]=" + hx); }
                        for (int i = 0; i < 2048; i++) Marshal.WriteInt32(cfg, i * 4, 0);
                        Marshal.WriteInt32(cfg, 0, unchecked((int)sv));
                        if (fPresetEx != null) { var a = c.Value; var b2 = pg; r2 = fPresetEx(session, ref a, ref b2, NV_ENC_TUNING_INFO_ULTRA_LOW_LATENCY, cfg); }
                        if (r2 == NV_ENC_SUCCESS) { any = true; hitEx++; Console.WriteLine("Ex  ok: preset=" + pg + " sv=0x" + sv.ToString("X8") + " presetCfg[8..]=" + Hex(cfg, 8, 16)); }
                        Marshal.FreeHGlobal(cfg);
                    }
                }
                if (!any) Console.WriteLine("全失败: preset=" + pg);
            }
            Console.WriteLine("小计: 老API 命中 " + hitOld + " 次，Ex 命中 " + hitEx + " 次");
            if (fDestroy != null) fDestroy(session);
        }
        if (dev != null) try { dev.Dispose(); } catch { }
        Console.WriteLine("\n完成");
    }

    static string Hex(IntPtr p, int off, int len)
    {
        var sb = new System.Text.StringBuilder();
        for (int i = 0; i < len; i++) sb.Append(Marshal.ReadByte(p, off + i).ToString("X2"));
        return sb.ToString();
    }
}
