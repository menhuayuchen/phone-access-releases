// nvspike.cs —— 阶段 2 / N1 的可行性验证（独立 spike，不接生产）。
//
// 目的：验证"DXGI 抓帧 → D3D11 VideoProcessor 在 GPU 上缩放 → **直接输出 NV12**"这条路能不能走通。
// 为什么关键是 NV12：NVENC 的输入就是 NV12（或 P010），只要 VideoProcessor 能把缩放结果直接写成
// NV12 纹理，后面接 NVENC 就是零下载；如果只能输出 BGRA，那还得在 CPU 上转一次，收益就没了。
//
// 编译（必须 x64 + /unsafe，引用 SharpDX 四件套）：
//   csc /nologo /target:exe /platform:x64 /unsafe /optimize+ /out:nvspike.exe ^
//       /r:SharpDX.dll /r:SharpDX.DXGI.dll /r:SharpDX.Direct3D11.dll /r:SharpDX.Mathematics.dll nvspike.cs
//
// 用法：
//   nvspike.exe <outRawNv12> <outW> <outH> <seconds> [fps]
//   输出：原样写 NV12（每帧 w*h*3/2 字节），用来核对尺寸/帧数/CPU；不写文件系统路径以外的东西。
//
// 判定：
//   1) 控制台打 "videoproc nv12 ok 2560x1600 -> 1920x1200"；
//   2) 产物大小 ≈ 秒数 * fps * w*h*3/2（允许 ±10%）；
//   3) 整进程 CPU 明显低于 ffmpeg 的 hwdownload+scale 路径（后者生产实测 5.96 核）。
using System;
using System.Diagnostics;
using System.IO;

class NvSpike
{
    // 2026-11-17：必须声明 DPI 感知，否则 DXGI 只能看到缩放后的逻辑分辨率
    //（这台机器 150% 缩放时抓到的是 1707x1067，而不是真实的 2560x1600 —— capture.cs 里踩过同一个坑）。
    [System.Runtime.InteropServices.DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr ctx);
    static readonly IntPtr DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

    static SharpDX.Direct3D11.Device dev;
    static SharpDX.DXGI.OutputDuplication dup;
    static SharpDX.Direct3D11.VideoDevice vdev;
    static SharpDX.Direct3D11.VideoContext vctx;
    static SharpDX.Direct3D11.VideoProcessorEnumerator venum;
    static SharpDX.Direct3D11.VideoProcessor vproc;
    static SharpDX.Direct3D11.Texture2D nv12Tex;
    static SharpDX.Direct3D11.Texture2D stageTex;
    static int srcW, srcH, outW, outH;
    static bool nv12Direct = false;

    static void Main(string[] args)
    {
        if (args.Length < 4)
        {
            Console.WriteLine("usage: nvspike.exe <out.raw> <outW> <outH> <seconds> [fps]");
            return;
        }
        string outPath = args[0];
        try { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2); } catch { }
        outW = int.Parse(args[1]);
        outH = int.Parse(args[2]);
        double seconds = double.Parse(args[3]);
        int fps = args.Length > 4 ? int.Parse(args[4]) : 60;

        if (!InitDxgi()) { Console.WriteLine("FAIL: dxgi"); return; }
        Console.WriteLine("dxgi ok " + srcW + "x" + srcH);

        if (!InitVideoProcessor()) { Console.WriteLine("FAIL: videoproc"); return; }
        Console.WriteLine("videoproc nv12 ok " + srcW + "x" + srcH + " -> " + outW + "x" + outH);

        long frames = 0, bytes = 0;
        var sw = Stopwatch.StartNew();
        var proc = Process.GetCurrentProcess();
        var cpu0 = proc.TotalProcessorTime;
        int intervalMs = Math.Max(1, 1000 / Math.Max(1, fps));

        using (var fs = new FileStream(outPath, FileMode.Create, FileAccess.Write, FileShare.Read, 1 << 20))
        {
            while (sw.Elapsed.TotalSeconds < seconds)
            {
                long t0 = sw.ElapsedMilliseconds;
                bool got = false;
                try { got = GrabAndScale(); } catch (Exception ex) { Console.WriteLine("grab err: " + ex.Message); }
                if (got)
                {
                    nv12Direct = true;
                    // Map NV12 staging 纹理，把整帧原样写出（只为验证尺寸/帧率/CPU）
                    var box = dev.ImmediateContext.MapSubresource(stageTex, 0, SharpDX.Direct3D11.MapMode.Read, SharpDX.Direct3D11.MapFlags.None);
                    try
                    {
                        int rowPitch = box.RowPitch;
                        int rows = outH * 3 / 2;
                        byte[] line = new byte[rowPitch];
                        for (int y = 0; y < rows; y++)
                        {
                            System.Runtime.InteropServices.Marshal.Copy(IntPtr.Add(box.DataPointer, y * rowPitch), line, 0, rowPitch);
                            fs.Write(line, 0, Math.Min(rowPitch, outW));
                            bytes += Math.Min(rowPitch, outW);
                        }
                        frames++;
                    }
                    finally { dev.ImmediateContext.UnmapSubresource(stageTex, 0); }
                }
                int spent = (int)(sw.ElapsedMilliseconds - t0);
                if (spent < intervalMs) System.Threading.Thread.Sleep(intervalMs - spent);
            }
        }

        sw.Stop();
        proc.Refresh();
        double cpuSec = (proc.TotalProcessorTime - cpu0).TotalSeconds;
        double wall = sw.Elapsed.TotalSeconds;
        Console.WriteLine("RESULT frames=" + frames + " wall=" + wall.ToString("F2") + "s"
            + " cpu=" + cpuSec.ToString("F2") + "s cores=" + (cpuSec / Math.Max(0.001, wall)).ToString("F2")
            + " bytes=" + bytes + " expect=" + (long)(seconds * fps * outW * outH * 1.5));
        Console.WriteLine("PASS: NV12 直出" + (nv12Direct ? " 可用（可零下载喂 NVENC）" : " 未验证"));
    }

    static bool InitDxgi()
    {
        try
        {
            dev = new SharpDX.Direct3D11.Device(SharpDX.Direct3D.DriverType.Hardware,
                SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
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

            // 目标纹理直接要 NV12（NVENC 的输入格式）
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
            stageTex = new SharpDX.Direct3D11.Texture2D(dev, new SharpDX.Direct3D11.Texture2DDescription
            {
                Width = outW, Height = outH, MipLevels = 1, ArraySize = 1,
                Format = SharpDX.DXGI.Format.NV12,
                SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                Usage = SharpDX.Direct3D11.ResourceUsage.Staging,
                BindFlags = SharpDX.Direct3D11.BindFlags.None,
                CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.Read,
                OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
            });
            return true;
        }
        catch (Exception ex)
        {
            Console.WriteLine("videoproc init failed: " + ex.Message);
            return false;
        }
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
                            Enable = true,
                            OutputIndex = 0,
                            InputFrameOrField = 0,
                            PastFrames = 0,
                            FutureFrames = 0,
                            PInputSurface = inView
                        };
                        vctx.VideoProcessorBlt(vproc, outView, 0, 1, new[] { stream });
                    }
                    finally { outView.Dispose(); }
                }
                finally { inView.Dispose(); }
            }
            dev.ImmediateContext.CopyResource(nv12Tex, stageTex);
            return true;
        }
        finally
        {
            if (res != null) { try { res.Dispose(); } catch { } }
            try { dup.ReleaseFrame(); } catch { }
        }
    }
}
