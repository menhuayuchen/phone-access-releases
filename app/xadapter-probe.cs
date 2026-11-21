// xadapter-probe.cs —— **跨适配器共享纹理探针**（开发工具，不进生产链路，也不抓屏）
//
// 它只回答一个问题：**原计划 A "核显采集 → 共享纹理 → 独显 NVENC" 在这台机器上到底做不做得到？**
//
// 为什么需要实测：NVENC 只能编 NVIDIA 显存里的帧，而混合显卡（Optimus）模式下桌面复制只能
// 在核显上做。D3D11 的资源 misc 标志里**没有**"跨适配器"这一项（只有 Shared / SharedKeyedmutex /
// SharedNthandle），跨适配器共享是 D3D12 的 D3D12_HEAP_FLAG_SHARED_CROSS_ADAPTER /
// D3D12_RESOURCE_FLAG_ALLOW_CROSS_ADAPTER 才有的语义。所以要么驱动层放行 NT 句柄跨卡 Open，
// 要么这条路就根本走不通 —— 只能靠真机实测，不能靠猜。
//
// 探针做的事（全程不碰 DuplicateOutput，不会打扰正在跑的编码器）：
//   1) 枚举适配器，挑 A = 有桌面的那块（= 采集卡）、B = NVIDIA 那块（= 编码卡）
//      机器上只有一块真卡时，用 WARP（软件设备）当 B 做对照（结论只作参考）
//   2) 在 A 上建 2560x1600 BGRA 纹理，三种共享方式各试一次：
//        · SHARED_NTHANDLE                     → CreateSharedHandle → B.OpenSharedResource1
//        · SHARED_NTHANDLE | SHARED_KEYEDMUTEX → 同上 + KeyedMutex 可用性
//        · 旧式 SHARED + GetSharedHandle       → B.OpenSharedResource
//   3) 任何一种 Open 成功，就在 B 上做 N 次 CopyResource 并计时（= "多一次跨适配器拷贝" 的真实成本）
//
// 编译（x64，引用 SharpDX 四件套）：
//   csc /nologo /target:exe /platform:x64 /unsafe /optimize+ /out:bin\xadapter-probe.exe ^
//       /r:bin\SharpDX.dll /r:bin\SharpDX.DXGI.dll /r:bin\SharpDX.Direct3D11.dll /r:bin\SharpDX.Mathematics.dll xadapter-probe.cs
//
// 用法：
//   xadapter-probe.exe                     # 默认 2560x1600、每项 60 次拷贝
//   xadapter-probe.exe --w=1920 --h=1080 --iter=30
//
// 读法：
//   · "NT 句柄：OK"        → 计划 A 有戏，再看拷贝耗时（@90fps 预算 11.1ms/帧，跨卡拷贝应 <2ms）
//   · "NT 句柄：FAIL hr="  → 这条路在这台机器上**不存在**，别再试（改走"谁驱动桌面谁编码"）
//   · 只有 WARP 对照通过   → 不算数（WARP 是软件设备，跨卡语义与真硬件不同）
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;

class XAdapterProbe
{
    static int W = 2560, H = 1600, ITER = 60;

    static void Main(string[] args)
    {
        foreach (var a in args)
        {
            if (a.StartsWith("--w=")) int.TryParse(a.Substring(4), out W);
            else if (a.StartsWith("--h=")) int.TryParse(a.Substring(4), out H);
            else if (a.StartsWith("--iter=")) int.TryParse(a.Substring(7), out ITER);
        }
        try { SetProcessDpiAwareness(); } catch { }
        Console.WriteLine("=== xadapter-probe：跨适配器共享纹理可行性（不抓屏）===");
        Console.WriteLine("纹理 " + W + "x" + H + " BGRA = " + (W * (long)H * 4 / 1048576.0).ToString("F1") + " MB/帧"
            + "；@90fps 需要 " + (W * (long)H * 4 * 90 / 1073741824.0).ToString("F2") + " GB/s");

        var ads = new List<AdInfo>();
        try
        {
            using (var f = new SharpDX.DXGI.Factory1())
            {
                int n = f.GetAdapterCount1();
                for (int i = 0; i < n; i++)
                {
                    try
                    {
                        using (var ad = f.GetAdapter1(i))
                        {
                            var d = ad.Description;
                            var ai = new AdInfo();
                            ai.idx = i; ai.vendor = d.VendorId; ai.name = (d.Description ?? "").Trim();
                            ai.nvidia = (d.VendorId == 0x10DE);
                            try { ai.outputs = ad.GetOutputCount(); } catch { }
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
                            ads.Add(ai);
                        }
                    }
                    catch { }
                }
            }
        }
        catch (Exception ex) { Console.WriteLine("枚举适配器失败: " + ex.Message); return; }

        Console.WriteLine();
        Console.WriteLine("--- 适配器 ---");
        foreach (var a in ads)
        {
            Console.WriteLine("  [" + a.idx + "] " + a.name + "  vendor=0x" + a.vendor.ToString("x4")
                + " outputs=" + a.outputs + (a.ownsDesktop ? (" 桌面 " + a.deskW + "x" + a.deskH) : "")
                + (a.nvidia ? "  ← NVIDIA" : ""));
        }

        // A = 采集卡（有桌面）；B = 编码卡（NVIDIA，且不是 A）
        AdInfo A = null, B = null;
        foreach (var a in ads) if (a.ownsDesktop) { A = a; break; }
        if (A == null) { Console.WriteLine("!! 没有任何适配器带桌面输出 —— 这台机器现在不适合测（锁屏/远程会话？）"); return; }
        foreach (var a in ads) if (a.nvidia && a.idx != A.idx) { B = a; break; }
        bool usingWarp = false;
        if (B == null) { usingWarp = true; }
        if (A.nvidia && B == null)
        {
            Console.WriteLine();
            Console.WriteLine("!! 桌面就在 NVIDIA 卡上（独显直连 / 单卡机器）→ 本来就不需要跨适配器。");
            if (!usingWarp) { }
        }

        SharpDX.Direct3D11.Device devA = null, devB = null;
        try
        {
            devA = MakeDevice(A.idx);
            if (devA == null) { Console.WriteLine("!! 适配器 A 建不了 D3D11 设备，无法测"); return; }
            if (usingWarp)
            {
                Console.WriteLine();
                Console.WriteLine("--- B 用 WARP（软件设备）做对照：机器上只有一块真适配器 ---");
                Console.WriteLine("    注意：WARP 的跨卡语义与真硬件不同，通过也**不能**证明 AMD/Intel↔NVIDIA 可行。");
                try { devB = new SharpDX.Direct3D11.Device(SharpDX.Direct3D.DriverType.Warp, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport); }
                catch (Exception ex) { Console.WriteLine("WARP 设备建不了: " + ex.Message); return; }
            }
            else
            {
                devB = MakeDevice(B.idx);
                if (devB == null) { Console.WriteLine("!! 适配器 B 建不了 D3D11 设备，无法测"); return; }
            }

            Console.WriteLine();
            Console.WriteLine("--- 方向：A[" + A.idx + "] " + A.name + "  →  B[" + (usingWarp ? "WARP" : (B.idx + "] " + B.name)) + " ---");
            if (!usingWarp && B.name == A.name)
            {
                Console.WriteLine("    注意：这两个适配器节点同名（同一块物理卡的不同节点）。失败只说明");
                Console.WriteLine("    D3D11 跨适配器 Open 在运行时/驱动层就被拒；Intel/AMD↔NVIDIA 的真异构组合");
                Console.WriteLine("    要在混合显卡模式（或另一台 Optimus 机器）上再跑一次。");
            }
            bool anyOk = false;
            anyOk |= TryVariant("NT 句柄（SHARED_NTHANDLE）", devA, devB, SharpDX.Direct3D11.ResourceOptionFlags.SharedNthandle, false);
            anyOk |= TryVariant("NT 句柄 + KEYEDMUTEX", devA, devB, SharpDX.Direct3D11.ResourceOptionFlags.SharedNthandle | SharpDX.Direct3D11.ResourceOptionFlags.SharedKeyedmutex, true);
            anyOk |= TryVariant("旧式共享句柄（SHARED）", devA, devB, SharpDX.Direct3D11.ResourceOptionFlags.Shared, false);
            Console.WriteLine();
            Console.WriteLine(anyOk
                ? "=== 结论：至少一种共享方式可用 → 计划 A 在这台机器上**技术上可行**，仍需量拷贝成本与稳定性 ==="
                : "=== 结论：D3D11 跨适配器共享在本机**全部失败** → 计划 A 不成立；正在用的是「谁驱动桌面谁编码」===");
        }
        catch (Exception ex) { Console.WriteLine("异常: " + ex.Message); }
        finally
        {
            if (devA != null) try { devA.Dispose(); } catch { }
            if (devB != null) try { devB.Dispose(); } catch { }
        }
    }

    class AdInfo
    {
        public int idx, vendor, outputs, deskW, deskH;
        public string name = "";
        public bool nvidia;
        public bool ownsDesktop { get { return deskW > 0 && deskH > 0; } }
    }

    static SharpDX.Direct3D11.Device MakeDevice(int adapterIndex)
    {
        try
        {
            using (var f = new SharpDX.DXGI.Factory1())
            using (var ad = f.GetAdapter1(adapterIndex))
                return new SharpDX.Direct3D11.Device(ad, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
        }
        catch (Exception ex) { Console.WriteLine("  建设备失败(adapter " + adapterIndex + "): " + ex.Message); return null; }
    }

    static SharpDX.Direct3D11.Texture2D MakeShared(SharpDX.Direct3D11.Device d, SharpDX.Direct3D11.ResourceOptionFlags opt)
    {
        var desc = new SharpDX.Direct3D11.Texture2DDescription
        {
            Width = W, Height = H, MipLevels = 1, ArraySize = 1,
            Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm,
            SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
            Usage = SharpDX.Direct3D11.ResourceUsage.Default,
            BindFlags = SharpDX.Direct3D11.BindFlags.ShaderResource | SharpDX.Direct3D11.BindFlags.RenderTarget,
            CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.None,
            OptionFlags = opt,
        };
        return new SharpDX.Direct3D11.Texture2D(d, desc);
    }

    static string Hr(Exception ex)
    {
        try
        {
            int hr = Marshal.GetHRForException(ex);
            return "0x" + (hr & 0xFFFFFFFFL).ToString("X8");
        }
        catch { return ex.Message; }
    }

    // 返回 true = 这次共享方式可用（并已测完拷贝耗时）
    static bool TryVariant(string label, SharpDX.Direct3D11.Device devA, SharpDX.Direct3D11.Device devB,
        SharpDX.Direct3D11.ResourceOptionFlags opt, bool wantKeyedMutex)
    {
        SharpDX.Direct3D11.Texture2D texA = null, texB = null, dstB = null;
        Console.Write("  " + label + "：");
        try
        {
            try
            {
                texA = MakeShared(devA, opt);
            }
            catch (Exception ex)
            {
                Console.WriteLine("A 上创建共享纹理就失败 hr=" + Hr(ex)
                    + (opt == SharpDX.Direct3D11.ResourceOptionFlags.SharedNthandle ? "（NT 句柄一般要配 KEYEDMUTEX 一起用）" : ""));
                return false;
            }
            IntPtr handle = IntPtr.Zero;
            bool legacy = (opt == SharpDX.Direct3D11.ResourceOptionFlags.Shared);
            if (legacy)
            {
                using (var r = texA.QueryInterface<SharpDX.DXGI.Resource>()) handle = r.SharedHandle;
                Console.Write("句柄=0x" + handle.ToInt64().ToString("X") + " … ");
            }
            else
            {
                using (var r = texA.QueryInterface<SharpDX.DXGI.Resource1>())
                    // ⚠ dwAccess 必须显式给 READ|WRITE（官方例子就是这么传的）。
                    // 传 SharedResourceFlags.None(0) 时 Open 会报 E_ACCESSDENIED —— 那是**权限**问题，
                    // 不是"跨适配器不行"，会得出错误结论（第一版探针就踩了这个坑）。
                    handle = r.CreateSharedHandle(null,
                        SharpDX.DXGI.SharedResourceFlags.Read | SharpDX.DXGI.SharedResourceFlags.Write, null);
                Console.Write("句柄=0x" + handle.ToInt64().ToString("X") + " … ");
            }

            if (wantKeyedMutex)
            {
                try
                {
                    using (var km = texA.QueryInterface<SharpDX.DXGI.KeyedMutex>()) { }
                    Console.Write("KeyedMutex=可用 ");
                }
                catch (Exception ex) { Console.Write("KeyedMutex=不可用(" + Hr(ex) + ") "); }
            }

            // ★ 跨适配器的那一步
            try
            {
                if (legacy)
                {
                    texB = devB.OpenSharedResource<SharpDX.Direct3D11.Texture2D>(handle);
                }
                else
                {
                    using (var devB1 = devB.QueryInterface<SharpDX.Direct3D11.Device1>())
                        texB = devB1.OpenSharedResource1<SharpDX.Direct3D11.Texture2D>(handle);
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("B.OpenSharedResource FAIL  hr=" + Hr(ex) + "  (" + ex.Message.Trim() + ")");
                return false;
            }

            // 成功：量"多一次跨适配器拷贝"的成本（仅测带宽，未做 keyed mutex 同步）
            var dd = new SharpDX.Direct3D11.Texture2DDescription
            {
                Width = W, Height = H, MipLevels = 1, ArraySize = 1,
                Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm,
                SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                Usage = SharpDX.Direct3D11.ResourceUsage.Default,
                BindFlags = SharpDX.Direct3D11.BindFlags.ShaderResource,
                CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.None,
                OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None,
            };
            dstB = new SharpDX.Direct3D11.Texture2D(devB, dd);
            devB.ImmediateContext.CopyResource(texB, dstB);
            devB.ImmediateContext.Flush();
            var sw = Stopwatch.StartNew();
            for (int i = 0; i < ITER; i++) devB.ImmediateContext.CopyResource(texB, dstB);
            devB.ImmediateContext.Flush();
            sw.Stop();
            double ms = sw.Elapsed.TotalMilliseconds / ITER;
            double mbps = (W * (double)H * 4 / 1048576.0) / (ms / 1000.0);
            Console.WriteLine("OK  → 拷贝 " + ms.ToString("F2") + " ms/帧 ≈ " + mbps.ToString("F0") + " MB/s"
                + "（@90fps 预算 11.1ms/帧）" + (ms > 4 ? "  ★ 偏慢" : ""));
            return true;
        }
        catch (Exception ex)
        {
            Console.WriteLine("异常 hr=" + Hr(ex) + " (" + ex.Message + ")");
            return false;
        }
        finally
        {
            if (texA != null) try { texA.Dispose(); } catch { }
            if (texB != null) try { texB.Dispose(); } catch { }
            if (dstB != null) try { dstB.Dispose(); } catch { }
        }
    }

    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    static void SetProcessDpiAwareness()
    {
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }   // PER_MONITOR_AWARE_V2
    }
}
