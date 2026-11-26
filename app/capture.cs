// capture.cs — screen capture loop for the phone/tablet viewer.
//
// 【2026-11-09 DXGI 改造】整屏模式改用 DXGI Desktop Duplication + GPU 缩放（D3D11 VideoProcessor）。
// 实测：抓帧 0ms + GPU 缩放 0ms + JPEG 5~12ms，比原 GDI 路径（32ms）快 3~6 倍；用户实测"很顺"。
// 窗口模式（ctlWindow != 0）、DXGI 初始化失败、运行中丢失，全部自动退回原 GDI 路径。
//
// 编译命令（必须 x64 + /unsafe，并引用 SharpDX 4.2.0）：
//   csc /target:exe /platform:x64 /unsafe /optimize+ /out:capture.exe ^
//       /r:SharpDX.dll /r:SharpDX.DXGI.dll /r:SharpDX.Direct3D11.dll /r:SharpDX.Mathematics.dll ^
//       /r:System.Drawing.dll /r:System.Windows.Forms.dll capture.cs
// 依赖的 4 个 SharpDX DLL 必须和 capture.exe 放在同一目录（已加入 pack.ps1 打包清单）。
//// capture.cs — screen capture loop for the phone/tablet viewer.
// Compiled to capture.exe so Windows Defender's script (AMSI) scanner is not involved.
//
// usage: capture.exe <outFile> <width> <intervalMs> <logFile> [quality] [viewersFile]
//
//  * If viewersFile is given and contains 0, the loop idles (sleeps) instead of
//    capturing: nobody is watching the stream, so don't burn CPU/battery.
//
// Notes:
//  * The process declares per-monitor-DPI-awareness v2, otherwise on a 150% display it
//    only sees 1707x1067 logical pixels and the captured image is a cropped fragment.
//  * Capture and encode run as a 2-stage pipeline over two reusable buffers: CopyFromScreen
//    (~65 ms for 2560x1600) overlaps with scale+JPEG (~60 ms), so the frame period is the
//    slower stage instead of the sum — roughly doubles the frame rate at ~2x CPU, which is
//    still only a few percent of a modern multi-core box.
using System;
using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

class Capture
{
    static FramePipe pipe;

// ---- frame delivery over a named pipe ------------------------------------
// Writing a 300 KB JPEG to disk 30x/s made the viewer and the encoder fight over the
// same file handle (real write rate fell to ~21 fps). A pipe keeps everything in RAM:
// no disk churn, no sharing violations, and lower latency.
class FramePipe
{
    readonly string name;
    byte[] slot;
    readonly object sync = new object();
    readonly System.Threading.AutoResetEvent hasData = new System.Threading.AutoResetEvent(false);
    volatile bool hasClient;

    public bool HasClient { get { return hasClient; } }

    public FramePipe(string name)
    {
        this.name = name;
        System.Threading.Thread t = new System.Threading.Thread(Loop);
        t.IsBackground = true;
        t.Start();
    }

    // frame = [type byte][payload]; type 0 = JPEG, type 1 = I420 (u16 w, u16 h, planes)
    public void Publish(byte type, byte[] payload)
    {
        byte[] frame = new byte[payload.Length + 1];
        frame[0] = type;
        Buffer.BlockCopy(payload, 0, frame, 1, payload.Length);
        lock (sync) { slot = frame; }
        hasData.Set();
    }

    void Loop()
    {
        while (true)
        {
            NamedPipeServerStream s = null;
            try
            {
                s = new NamedPipeServerStream(name, PipeDirection.Out, 1,
                                              PipeTransmissionMode.Byte, PipeOptions.None);
                s.WaitForConnection();
                hasClient = true;
                while (s.IsConnected)
                {
                    hasData.WaitOne(500);
                    byte[] f;
                    lock (sync) { f = slot; }
                    if (f == null) continue;
                    // one buffer + a write timeout: a half-open client would otherwise make
                    // s.Write() block forever and lock the pipe against every future viewer
                    byte[] buf = new byte[4 + f.Length];
                    Buffer.BlockCopy(BitConverter.GetBytes(f.Length), 0, buf, 0, 4);
                    Buffer.BlockCopy(f, 0, buf, 4, f.Length);
                    System.Threading.Tasks.Task w = s.WriteAsync(buf, 0, buf.Length);
                    if (!w.Wait(5000)) throw new TimeoutException("pipe write timeout");
                }
            }
            catch (Exception ex)
            {
                try { File.AppendAllText("pipe-diag.log", DateTime.Now.ToString("HH:mm:ss.fff") + " " + ex.GetType().Name + ": " + ex.Message + Environment.NewLine); } catch { }
            }
            finally
            {
                hasClient = false;
                try { if (s != null) s.Dispose(); } catch { }
                System.Threading.Thread.Sleep(200);
            }
        }
    }
}

    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll")]
    static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll")]
    static extern bool BitBlt(IntPtr hDest, int x, int y, int width, int height,
                             IntPtr hSrc, int xSrc, int ySrc, int rop);

    [DllImport("winmm.dll")]
    static extern uint timeBeginPeriod(uint ms);

    const int SRCCOPY = 0x00CC0020;

    static string logFile;
    static ImageCodecInfo jpeg;
    static EncoderParameters enc;
    static string outFile, tmpFile;
    static string viewersFile;
static string intervalFile;          // server-written fps cap, so the link can adapt itself
    static int targetWidth;
    static long quality;
    static int intervalMs;

    static void EnableDpiAwareness()
    {
        try
        {
            // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    static void Log(string text)
    {
        try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + text + Environment.NewLine); }
        catch { }
    }

    static ImageCodecInfo FindJpeg()
    {
        foreach (ImageCodecInfo c in ImageCodecInfo.GetImageEncoders())
            if (c.MimeType == "image/jpeg") return c;
        return null;
    }

    static DateTime gateRead = DateTime.MinValue;
    static int gateValue = 1;

    // reading a file every frame costs several ms under real-time AV scanning; 200 ms is plenty
    // insert "TSD<unix ms>" as a JPEG COM segment right after SOI so a client can measure
    // end-to-end latency exactly; viewers ignore COM segments
    static byte[] StampJpeg(byte[] jpeg)
    {
        string text = "TSD" + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        byte[] payload = System.Text.Encoding.ASCII.GetBytes(text);
        byte[] outp = new byte[jpeg.Length + 4 + payload.Length];
        outp[0] = 0xFF; outp[1] = 0xD8;                       // SOI
        outp[2] = 0xFF; outp[3] = 0xFE;                       // COM
        int segLen = payload.Length + 2;
        outp[4] = (byte)(segLen >> 8); outp[5] = (byte)(segLen & 0xFF);
        Buffer.BlockCopy(payload, 0, outp, 6, payload.Length);
        Buffer.BlockCopy(jpeg, 2, outp, 6 + payload.Length, jpeg.Length - 2);
        return outp;
    }

    static DateTime capRead = DateTime.MinValue;
    static int capValue = -1;

    // server writes the current minimum frame period here when the link needs throttling
    static int ReadIntervalCap()
    {
        if (intervalFile == null) return intervalMs;
        if ((DateTime.UtcNow - capRead).TotalMilliseconds < 300) return capValue < 0 ? intervalMs : capValue;
        capRead = DateTime.UtcNow;
        try
        {
            int n;
            if (int.TryParse(File.ReadAllText(intervalFile).Trim(), out n) && n >= 0) capValue = n;
        }
        catch { capValue = intervalMs; }
        return capValue < 0 ? intervalMs : capValue;
    }

    static int ReadViewers()
    {
        if (viewersFile == null) return 1;      // standalone: always capture
        if ((DateTime.UtcNow - gateRead).TotalMilliseconds < 200) return gateValue;
        gateRead = DateTime.UtcNow;
        try
        {
            int n;
            if (int.TryParse(File.ReadAllText(viewersFile).Trim(), out n)) gateValue = n;
        }
        catch { gateValue = 1; }                 // missing/unreadable gate file: assume watching
        return gateValue;
    }

    // ---- capture source selection (whole desktop / one monitor / one window) ----
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);

    // ---- 被遮挡的窗口：用 PrintWindow 直接渲染窗口内容，而不是从屏幕上 BitBlt 一块 ----
    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    [DllImport("user32.dll")]
    static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
    const uint PW_RENDERFULLCONTENT = 2;

    [DllImport("user32.dll")]
    static extern IntPtr WindowFromPoint(POINT p);

    [DllImport("user32.dll")]
    static extern IntPtr GetAncestor(IntPtr hwnd, uint flags);
    const uint GA_ROOT = 2;

    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();

    // 采样窗口内的几个点，看最上面盖着的到底是不是它自己（含子窗口/同一顶层窗口）
    static bool WindowOccluded(IntPtr hwnd, Rectangle r)
    {
        if (r.Width <= 0 || r.Height <= 0) return false;
        if (GetForegroundWindow() == hwnd) return false;
        POINT[] pts = new POINT[]
        {
            new POINT { X = r.Left + r.Width / 2, Y = r.Top + r.Height / 2 },
            new POINT { X = r.Left + r.Width / 4, Y = r.Top + r.Height / 4 },
            new POINT { X = r.Left + r.Width * 3 / 4, Y = r.Top + r.Height / 4 },
            new POINT { X = r.Left + r.Width / 4, Y = r.Top + r.Height * 3 / 4 },
            new POINT { X = r.Left + r.Width * 3 / 4, Y = r.Top + r.Height * 3 / 4 },
        };
        int covered = 0, checkedPts = 0;
        foreach (POINT pt in pts)
        {
            IntPtr top = WindowFromPoint(pt);
            if (top == IntPtr.Zero) continue;
            checkedPts++;
            if (top != hwnd && GetAncestor(top, GA_ROOT) != hwnd) covered++;
        }
        if (checkedPts == 0) return false;
        // 窗口面积被挡住一半以上就当作遮挡（部分遮挡时整窗用 PrintWindow 内容更完整）
        return covered * 2 >= checkedPts;
    }

    static DateTime occlCheck = DateTime.MinValue;
    static bool occlNow = false;
    static int occlForWindow = 0;
    static DateTime occlLog = DateTime.MinValue;
    static DateTime occlDbg = DateTime.MinValue;

    // PrintWindow 渲染整窗内容（不受其他窗口遮挡影响）。
    // 注意：dc 必须是已经取到的位图 HDC，不能再对同一个 Graphics 调 GetHdc（会抛"对象正在其他地方使用"）。
    static bool PrintWindowInto(IntPtr hwnd, IntPtr dc)
    {
        try { return PrintWindow(hwnd, dc, PW_RENDERFULLCONTENT); }
        catch { return false; }
    }

    // PrintWindow 对硬件加速/分层窗口经常"返回成功但全黑"，所以要检查结果是不是几乎全黑。
    static bool NearlyBlack(Bitmap b)
    {
        int w = b.Width, h = b.Height;
        int stepX = Math.Max(8, w / 32), stepY = Math.Max(8, h / 32);
        int total = 0, dark = 0;
        for (int y = stepY / 2; y < h; y += stepY)
            for (int x = stepX / 2; x < w; x += stepX)
            {
                Color c = b.GetPixel(x, y);
                total++;
                if (c.R < 8 && c.G < 8 && c.B < 8) dark++;
            }
        return total > 0 && (long)dark * 1000 >= (long)total * 995;
    }

    // 被遮住又抓不到内容时，写一个"请把窗口提到前面"的请求，由 screen-server 转给注入器执行。
    static string raiseFile;
    static DateTime lastRaiseReq = DateTime.MinValue;

    static void RequestRaise(int hwnd)
    {
        if (raiseFile == null) return;
        if ((DateTime.Now - lastRaiseReq).TotalSeconds < 10) return;
        lastRaiseReq = DateTime.Now;
        try
        {
            System.IO.File.WriteAllText(raiseFile, hwnd.ToString("X"));
            Log("window 0x" + hwnd.ToString("X") + " occluded & not printable -> ask server to raise it");
        }
        catch { }
    }

    static void ClearRaise()
    {
        if (raiseFile == null) return;
        try { if (System.IO.File.Exists(raiseFile)) System.IO.File.Delete(raiseFile); } catch { }
    }

    [DllImport("user32.dll")]
    static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);

    delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, ref RECT lprcMonitor, IntPtr dwData);

    static string modeFile;
    static string ctlMode = "mjpeg";
    static int ctlMonitor = -1;
    static int ctlWindow = 0;
    static int ctlWidth = 0;
    static DateTime ctlRead = DateTime.MinValue;
    static readonly System.Collections.Generic.List<Rectangle> monitors =
        new System.Collections.Generic.List<Rectangle>();

    static void RefreshMonitors()
    {
        monitors.Clear();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, MonitorProc, IntPtr.Zero);
    }

    static bool MonitorProc(IntPtr h, IntPtr hdc, ref RECT r, IntPtr data)
    {
        monitors.Add(Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom));
        return true;
    }

    // returns true when the requested source/mode changed (the caller restarts the loop)
    static bool ReadControl()
    {
        if (modeFile == null) return false;
        if ((DateTime.UtcNow - ctlRead).TotalMilliseconds < 300) return false;
        ctlRead = DateTime.UtcNow;
        string text;
        try { text = File.ReadAllText(modeFile); }
        catch { return false; }

        string oldMode = ctlMode;
        int oldMon = ctlMonitor, oldWin = ctlWindow, oldW = ctlWidth;
        foreach (string raw in text.Split('\n'))
        {
            string line = raw.Trim();
            int eq = line.IndexOf('=');
            if (eq <= 0) continue;
            string k = line.Substring(0, eq).Trim().ToLowerInvariant();
            string v = line.Substring(eq + 1).Trim();
            int n;
            if (!int.TryParse(v, out n)) n = 0;
            if (k == "mode") ctlMode = v.ToLowerInvariant();
            else if (k == "monitor") ctlMonitor = n;
            else if (k == "window") ctlWindow = n;
            else if (k == "width") ctlWidth = n;
        }
        return oldMode != ctlMode || oldMon != ctlMonitor || oldWin != ctlWindow || oldW != ctlWidth;
    }

    static Rectangle GetSourceRect()
    {
        if (ctlWindow != 0)
        {
            RECT r;
            if (GetWindowRect(new IntPtr(ctlWindow), out r) && r.Right > r.Left && r.Bottom > r.Top)
                return Rectangle.FromLTRB(r.Left, r.Top, r.Right, r.Bottom);
        }
        if (ctlMonitor >= 0)
        {
            if (monitors.Count == 0) RefreshMonitors();
            if (ctlMonitor < monitors.Count) return monitors[ctlMonitor];
        }
        return SystemInformation.VirtualScreen;
    }

    // BGRA bitmap -> I420 (Y at full res, U/V 2x2 subsampled)
    static byte[] ToI420(Bitmap bmp)
    {
        int w = bmp.Width, h = bmp.Height;
        int ySize = w * h;
        int cw = (w + 1) / 2, ch = (h + 1) / 2;
        int uvSize = cw * ch;
        byte[] outp = new byte[ySize + uvSize * 2];

        BitmapData data = bmp.LockBits(new Rectangle(0, 0, w, h), ImageLockMode.ReadOnly, PixelFormat.Format32bppPArgb);
        try
        {
            unsafe
            {
                byte* basePtr = (byte*)data.Scan0.ToPointer();
                fixed (byte* p = outp)
                {
                    byte* yPlane = p;
                    byte* uPlane = p + ySize;
                    byte* vPlane = uPlane + uvSize;

                    for (int y = 0; y < h; y++)
                    {
                        byte* row = basePtr + y * data.Stride;
                        int yRow = y * w;
                        for (int x = 0; x < w; x++)
                        {
                            byte b = row[x * 4 + 0], g = row[x * 4 + 1], r = row[x * 4 + 2];
                            yPlane[yRow + x] = (byte)(((66 * r + 129 * g + 25 * b + 128) >> 8) + 16);
                        }
                    }

                    for (int y = 0; y < h; y += 2)
                    {
                        for (int x = 0; x < w; x += 2)
                        {
                            int rs = 0, gs = 0, bs = 0, n = 0;
                            for (int dy = 0; dy < 2 && y + dy < h; dy++)
                            {
                                byte* row = basePtr + (y + dy) * data.Stride;
                                for (int dx = 0; dx < 2 && x + dx < w; dx++)
                                {
                                    byte* px = row + (x + dx) * 4;
                                    bs += px[0]; gs += px[1]; rs += px[2]; n++;
                                }
                            }
                            int r = rs / n, g = gs / n, b = bs / n;
                            int idx = (y / 2) * cw + (x / 2);
                            uPlane[idx] = (byte)(((-38 * r - 74 * g + 112 * b + 128) >> 8) + 128);
                            vPlane[idx] = (byte)(((112 * r - 94 * g - 18 * b + 128) >> 8) + 128);
                        }
                    }
                }
            }
        }
        finally { bmp.UnlockBits(data); }
        return outp;
    }

    // ---- DXGI 抓屏路径（2026-11-09）-----------------------------------------
    // 只在「整屏」模式（ctlWindow == 0）且初始化成功时启用。
    // 窗口模式、初始化失败、运行中丢失 → 全部退回原 GDI 路径，现有行为完全不变。
    // 实测（独立原型）：DXGI 抓帧 0.04ms + Copy/Map 1.38ms + JPEG 10.1ms ≈ 11.5ms/帧。
    static bool dxgiTried = false;
    static bool dxgiOk = false;
    static SharpDX.Direct3D11.Device dxgiDev = null;
    static SharpDX.DXGI.OutputDuplication dxgiDup = null;
    static SharpDX.Direct3D11.Texture2D dxgiStage = null;
    static int dxgiW = 0, dxgiH = 0;
    // 2026-11-22 深夜：ACCESS_LOST 的处理计数 + GDI 冷却（别一掉就永久退 GDI）
    static int dxgiLostCount = 0;
    static DateTime dxgiCooldownUntil = DateTime.MinValue;
    // 2026-11-26【合盖采屏】：主屏变化（合盖切到虚拟屏 / 开盖切回内屏）检测用。
    // 为什么不能只靠 ACCESS_LOST：有的驱动在"输出被整体换掉"时不给 ACCESS_LOST，
    // 会继续抓旧输出（黑屏或冻住的旧帧）—— 必须自己比对主屏名字 + bounds。
    static string lastPrimaryName = null;
    static Rectangle lastPrimaryBounds = Rectangle.Empty;

    static void DxgiRelease()
    {
        try { if (dxgiDup != null) dxgiDup.Dispose(); } catch { }
        try { if (dxgiStage != null) dxgiStage.Dispose(); } catch { }
        try { if (dxgiDev != null) dxgiDev.Dispose(); } catch { }
        dxgiDup = null; dxgiStage = null; dxgiDev = null;
    }

    static bool DxgiInit()
    {
        if (dxgiTried) return dxgiOk;
        dxgiTried = true;
        // 2026-11-22 深夜（客户端应急开关）：exe 同目录放一个空文件 capture.nodxgi → 强制走 GDI。
        // 用途：某些机器上 UU/GameViewer 虚拟显示器会把 DXGI 抓到错误的桌面（客户 3192x1368 事故），
        // 换新 capture 之前/之后都可以用它一键验证"换成 GDI 是否恢复正常"，**不需要禁用虚拟显示器**。
        try
        {
            string mx = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "capture.nodxgi");
            if (File.Exists(mx))
            {
                Log("capture.nodxgi 存在 -> 强制 GDI（不用 DXGI，画面正确但帧率较低）");
                dxgiOk = false;
                return false;
            }
        }
        catch { }
        try
        {
            // 2026-11-22 深夜（客户现场定案）：**不能再"默认适配器 + 输出 0"了**。
            // 客户机上装了 GameViewer 虚拟显示器：默认适配器是它，输出 0 的桌面是
            // 3192x1368（21:9，正好 7:3），而真实桌面是 2560x1440 —— 结果抓到的是虚拟屏，
            // 再被缩放成 2560x1097/2560x1440，画面既变形又可能整块黑屏，采集线程还反复重来。
            // 现在改成：枚举所有适配器/输出，**只挑与主屏 bounds 完全一致（或宽高比一致）的那个**，
            // 对不上就退回 GDI（宁可慢一点，也要画面正确），并把候选全部写进日志。
            Rectangle pb = Rectangle.Empty;
            try { pb = Screen.PrimaryScreen.Bounds; } catch { }
            int bestA = -1, bestO = -1, bestScore = int.MaxValue, bestW = 0, bestH = 0;
            string bestAdapter = "", bestOut = "";
            using (var factory = new SharpDX.DXGI.Factory1())
            {
                for (int ai = 0; ; ai++)
                {
                    SharpDX.DXGI.Adapter a = null;
                    try { a = factory.GetAdapter(ai); } catch { break; }
                    using (a)
                    {
                        var ad = a.Description;
                        string aName = "";
                        long vramMB = 0;
                        try { aName = ad.Description; vramMB = ad.DedicatedVideoMemory / (1024 * 1024); } catch { }
                        for (int oi = 0; ; oi++)
                        {
                            SharpDX.DXGI.Output o = null;
                            try { o = a.GetOutput(oi); } catch { break; }
                            using (o)
                            {
                                var od = o.Description;
                                int w = od.DesktopBounds.Right - od.DesktopBounds.Left;
                                int h = od.DesktopBounds.Bottom - od.DesktopBounds.Top;
                                Log("dxgi candidate adapter[" + ai + "] " + aName + " vram=" + vramMB + "MB output[" + oi + "] "
                                    + od.DeviceName + " " + w + "x" + h);
                                if (w <= 0 || h <= 0) continue;
                                int score;
                                if (pb.Width > 0 && w == pb.Width && h == pb.Height) score = 0;
                                else if (pb.Width > 0)
                                {
                                    double ar = (double)w / (double)h;
                                    double pr = (double)pb.Width / (double)pb.Height;
                                    score = Math.Abs(ar - pr) < 0.02 ? (10 + Math.Abs(w - pb.Width)) : 100000;
                                }
                                else score = 10;
                                if (score < bestScore)
                                {
                                    bestScore = score; bestA = ai; bestO = oi;
                                    bestW = w; bestH = h; bestAdapter = aName; bestOut = od.DeviceName;
                                }
                            }
                        }
                    }
                }
                if (bestA < 0 || bestScore >= 10000)
                {
                    Log("dxgi: 没有与主屏 " + pb.Width + "x" + pb.Height + " 匹配的输出（最近 " + bestW + "x" + bestH
                        + ", score=" + bestScore + "） -> 走 GDI，保证画面正确（不抓虚拟屏）");
                    DxgiRelease();
                    return false;
                }
                using (var a = factory.GetAdapter(bestA))
                using (var o = a.GetOutput(bestO))
                using (var o1 = o.QueryInterface<SharpDX.DXGI.Output1>())
                {
                    dxgiDev = new SharpDX.Direct3D11.Device(a, SharpDX.Direct3D11.DeviceCreationFlags.BgraSupport);
                    dxgiDup = o1.DuplicateOutput(dxgiDev);
                    dxgiW = bestW;
                    dxgiH = bestH;
                    Log("dxgi picked adapter[" + bestA + "] " + bestAdapter + " output[" + bestO + "] " + bestOut
                        + " " + dxgiW + "x" + dxgiH + " (primary " + pb.Width + "x" + pb.Height + ")");
                }
            }
            dxgiStage = new SharpDX.Direct3D11.Texture2D(dxgiDev, new SharpDX.Direct3D11.Texture2DDescription
            {
                Width = dxgiW,
                Height = dxgiH,
                MipLevels = 1,
                ArraySize = 1,
                Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm,
                SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                Usage = SharpDX.Direct3D11.ResourceUsage.Staging,
                BindFlags = SharpDX.Direct3D11.BindFlags.None,
                CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.Read,
                OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
            });
            dxgiOk = true;
            Log("dxgi init ok " + dxgiW + "x" + dxgiH);
        }
        catch (Exception ex)
        {
            Log("dxgi init failed: " + ex.Message + " -> 走 GDI");
            dxgiOk = false;
            DxgiRelease();
        }
        return dxgiOk;
    }

    // 抓一帧进 staging 并 Map 出来。返回 true 时调用方必须 UnmapSubresource。
    static bool DxgiGrab(out int rowPitch, out IntPtr data)
    {
        rowPitch = 0; data = IntPtr.Zero;
        SharpDX.DXGI.OutputDuplicateFrameInformation fi;
        SharpDX.DXGI.Resource res = null;
        try
        {
            var hr = dxgiDup.TryAcquireNextFrame(0, out fi, out res);
            if (hr.Code == SharpDX.DXGI.ResultCode.WaitTimeout.Code) return false;   // 画面没变
            if (hr.Failure) throw new Exception("AcquireNextFrame hr=0x" + hr.Code.ToString("X8"));
            var ctx = dxgiDev.ImmediateContext;
            using (var tex = res.QueryInterface<SharpDX.Direct3D11.Texture2D>())
                ctx.CopyResource(tex, dxgiStage);
            var box = ctx.MapSubresource(dxgiStage, 0, SharpDX.Direct3D11.MapMode.Read, SharpDX.Direct3D11.MapFlags.None);
            rowPitch = box.RowPitch;
            data = box.DataPointer;
            return true;
        }
        finally
        {
            if (res != null) { try { res.Dispose(); } catch { } }
            try { dxgiDup.ReleaseFrame(); } catch { }
        }
    }

    // raw 模式要 I420，mjpeg 模式要 JPEG
    static byte[] EncodeForMode(Bitmap bmp)
    {
        if (ctlMode == "raw") return ToI420(bmp);
        using (MemoryStream ms = new MemoryStream(256 * 1024))
        {
            bmp.Save(ms, jpeg, enc);
            return ms.ToArray();
        }
    }

    // ---- GPU 缩放：D3D11 VideoProcessor（2026-11-09）----
    // 为什么要它：DXGI 抓帧 1ms + JPEG 9ms 都很快，但 GDI+ 的 Bilinear 降档缩放要 20ms，
    // 一个人把 60fps 吃掉了。VideoProcessor 在 GPU 上缩放，目标压到 1ms 级。
    // 任何一步失败都回落到 GDI+ 缩放（videoOk=false），不影响出图。
    static SharpDX.Direct3D11.VideoDevice videoDev = null;
    static SharpDX.Direct3D11.VideoProcessorEnumerator videoEnum = null;
    static SharpDX.Direct3D11.VideoProcessor videoProc = null;
    static SharpDX.Direct3D11.VideoContext videoCtx = null;
    static SharpDX.Direct3D11.Texture2D midTex = null;
    static SharpDX.Direct3D11.Texture2D scaledStage = null;
    static int scaledW = 0, scaledH = 0;
    static bool videoOk = false;

    static void VideoReleaseFrames()
    {
        try { if (videoProc != null) videoProc.Dispose(); } catch { }
        try { if (videoEnum != null) videoEnum.Dispose(); } catch { }
        try { if (midTex != null) midTex.Dispose(); } catch { }
        try { if (scaledStage != null) scaledStage.Dispose(); } catch { }
        videoProc = null; videoEnum = null; midTex = null; scaledStage = null;
    }

    static bool VideoInit(int outW, int outH)
    {
        if (videoOk && outW == scaledW && outH == scaledH) return true;
        try
        {
            if (videoDev == null)
            {
                videoDev = dxgiDev.QueryInterface<SharpDX.Direct3D11.VideoDevice>();   // 用 COM 查询而不是 IntPtr 构造
                videoCtx = dxgiDev.ImmediateContext.QueryInterface<SharpDX.Direct3D11.VideoContext>();
            }
            VideoReleaseFrames();

            var cd = new SharpDX.Direct3D11.VideoProcessorContentDescription
            {
                InputFrameFormat = SharpDX.Direct3D11.VideoFrameFormat.Progressive,
                InputWidth = dxgiW,
                InputHeight = dxgiH,
                OutputWidth = outW,
                OutputHeight = outH,
                Usage = SharpDX.Direct3D11.VideoUsage.PlaybackNormal
            };
            videoDev.CreateVideoProcessorEnumerator(ref cd, out videoEnum);
            videoDev.CreateVideoProcessor(videoEnum, 0, out videoProc);

            midTex = new SharpDX.Direct3D11.Texture2D(dxgiDev, new SharpDX.Direct3D11.Texture2DDescription
            {
                Width = outW, Height = outH, MipLevels = 1, ArraySize = 1,
                Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm,
                SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                Usage = SharpDX.Direct3D11.ResourceUsage.Default,
                BindFlags = SharpDX.Direct3D11.BindFlags.RenderTarget,
                CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.None,
                OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
            });
            scaledStage = new SharpDX.Direct3D11.Texture2D(dxgiDev, new SharpDX.Direct3D11.Texture2DDescription
            {
                Width = outW, Height = outH, MipLevels = 1, ArraySize = 1,
                Format = SharpDX.DXGI.Format.B8G8R8A8_UNorm,
                SampleDescription = new SharpDX.DXGI.SampleDescription(1, 0),
                Usage = SharpDX.Direct3D11.ResourceUsage.Staging,
                BindFlags = SharpDX.Direct3D11.BindFlags.None,
                CpuAccessFlags = SharpDX.Direct3D11.CpuAccessFlags.Read,
                OptionFlags = SharpDX.Direct3D11.ResourceOptionFlags.None
            });
            scaledW = outW; scaledH = outH;
            videoOk = true;
            Log("videoproc ok " + dxgiW + "x" + dxgiH + " -> " + outW + "x" + outH);
            return true;
        }
        catch (Exception ex)
        {
            Log("videoproc failed: " + ex.Message + " -> 回退 GDI+ 缩放");
            videoOk = false;
            return false;
        }
    }

    static bool DxgiGrabScaled(out int rowPitch, out IntPtr data)
    {
        rowPitch = 0; data = IntPtr.Zero;
        SharpDX.DXGI.OutputDuplicateFrameInformation fi;
        SharpDX.DXGI.Resource res = null;
        try
        {
            var hr = dxgiDup.TryAcquireNextFrame(0, out fi, out res);
            if (hr.Code == SharpDX.DXGI.ResultCode.WaitTimeout.Code) return false;
            if (hr.Failure) throw new Exception("AcquireNextFrame hr=0x" + hr.Code.ToString("X8"));

            using (var tex = res.QueryInterface<SharpDX.Direct3D11.Texture2D>())
            {
                var inDesc = new SharpDX.Direct3D11.VideoProcessorInputViewDescription
                {
                    FourCC = 0,
                    Dimension = SharpDX.Direct3D11.VpivDimension.Texture2D,
                    Texture2D = new SharpDX.Direct3D11.Texture2DVpiv { MipSlice = 0, ArraySlice = 0 }
                };
                SharpDX.Direct3D11.VideoProcessorInputView inView;
                videoDev.CreateVideoProcessorInputView(tex, videoEnum, inDesc, out inView);
                try
                {
                    var outDesc = new SharpDX.Direct3D11.VideoProcessorOutputViewDescription
                    {
                        Dimension = SharpDX.Direct3D11.VpovDimension.Texture2D,
                        Texture2D = new SharpDX.Direct3D11.Texture2DVpov { MipSlice = 0 }
                    };
                    SharpDX.Direct3D11.VideoProcessorOutputView outView;
                    videoDev.CreateVideoProcessorOutputView(midTex, videoEnum, outDesc, out outView);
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
                        videoCtx.VideoProcessorBlt(videoProc, outView, 0, 1, new[] { stream });
                    }
                    finally { outView.Dispose(); }
                }
                finally { inView.Dispose(); }
            }

            var ctx = dxgiDev.ImmediateContext;
            ctx.CopyResource(midTex, scaledStage);
            var box = ctx.MapSubresource(scaledStage, 0, SharpDX.Direct3D11.MapMode.Read, SharpDX.Direct3D11.MapFlags.None);
            rowPitch = box.RowPitch;
            data = box.DataPointer;
            return true;
        }
        finally
        {
            if (res != null) { try { res.Dispose(); } catch { } }
            try { dxgiDup.ReleaseFrame(); } catch { }
        }
    }

    // 2026-11-21：GDI 小区域指纹（128x72 中心）—— GDI 不受 DXGI 桌面复制失效影响，
    // 用来判断"桌面到底有没有在变"，从而区分"静止桌面"和"采集卡死"。
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
    static DateTime lastProbeAt = DateTime.MinValue;
    static long lastProbeHash = 0;
    static long ProbeScreenHash()
    {
        try
        {
            int sw = GetSystemMetrics(0), sh = GetSystemMetrics(1);
            if (sw <= 0 || sh <= 0) return 0;
            const int w = 128, h = 72;
            using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppRgb))
            using (var g = Graphics.FromImage(bmp))
            {
                g.CopyFromScreen(Math.Max(0, (sw - w) / 2), Math.Max(0, (sh - h) / 2), 0, 0,
                                 new Size(w, h), CopyPixelOperation.SourceCopy);
                ulong hash = 1469598103934665603UL;
                for (int y = 0; y < h; y += 8)
                    for (int x = 0; x < w; x += 8)
                    {
                        Color c = bmp.GetPixel(x, y);
                        uint v = (uint)(c.R | (c.G << 8) | (c.B << 16));
                        hash = (hash ^ v) * 1099511628211UL;
                    }
                return (long)(hash & 0x7FFFFFFFFFFFFFFF);
            }
        }
        catch { return 0; }
    }

    static void RunPipelineDxgi(Rectangle screen, int outW, int outH)
    {
        Bitmap dst = new Bitmap(outW, outH, PixelFormat.Format32bppRgb);   // 和 DXGI 帧同格式，省掉缩放时的格式转换
        Graphics gdst = Graphics.FromImage(dst);
        gdst.InterpolationMode = InterpolationMode.Bilinear;
        gdst.PixelOffsetMode = PixelOffsetMode.HighSpeed;
        gdst.CompositingQuality = CompositingQuality.HighSpeed;

        // 需要降档时才启用 GPU 缩放；同尺寸直接编码，不需要缩放
        bool needScale = (outW != dxgiW || outH != dxgiH);
        bool gpuScale = needScale && VideoInit(outW, outH);
        Log("pipeline(dxgi) " + dxgiW + "x" + dxgiH + " -> " + outW + "x" + outH
            + " interval=" + intervalMs + "ms quality=" + quality + " mode=" + ctlMode
            + " scale=" + (!needScale ? "none" : (gpuScale ? "gpu" : "gdi+")));

        byte[] lastPayload = null;
        int frames = 0;
        DateTime fpsStamp = DateTime.Now;
        long grabMsSum = 0, encMsSum = 0;
        int grabN = 0, encN = 0;
        DateTime lastFrame = DateTime.Now;
        DateTime lastFreshAt = DateTime.Now;   // 2026-11-20：无新帧看门狗
        DateTime lastNoFrameLog = DateTime.Now; // 2026-11-22：无帧心跳的日志节流
        DateTime lastNoPayloadLog = DateTime.Now; // 2026-11-22：从未出帧时的日志节流

        try
        {
            while (true)
            {
                // 2026-11-22 深夜（UU 会话实测）：**桌面尺寸会中途变**（UU/GameViewer 把桌面切到
                // 3840x2160 虚拟屏时）。以前只认 mode/window/width 文件变化，分辨率一变就再也
                // 不重建，表现为日志停在旧尺寸、fps=0.0、画面不更新。这里每轮比一次。
                try
                {
                    Rectangle curS = GetSourceRect();
                    if (curS.Width != screen.Width || curS.Height != screen.Height)
                    {
                        Log("screen size changed " + screen.Width + "x" + screen.Height + " -> " + curS.Width + "x" + curS.Height + "；重建管线");
                        dxgiOk = false; dxgiTried = false; DxgiRelease();
                        break;
                    }
                }
                catch { }
                if (ReadControl()) break;                 // 模式/窗口/显示器变了 → 外层重启
                // 2026-11-26【别饿死编码器】观众归零时要真正把桌面复制放掉，不能只 sleep：
                // 这个 while 是长循环，外面 RunPipeline 入口的观众闸根本轮不到执行，
                // dup 会一直挂着（实测 nvenc 因此 30 秒拿不到帧被 watchdog 杀掉）。
                if (ReadViewers() == 0)
                {
                    Log("no viewers: 释放 DXGI 桌面复制（让原生编码器独占）");
                    dxgiOk = false;
                    dxgiTried = false;
                    DxgiRelease();
                    break;
                }
                if (!dxgiOk) break;                       // 运行中失效 → 退回 GDI

                int rowPitch; IntPtr data;
                bool fresh;
                DateTime grabT0 = DateTime.Now;
                try
                {
                    // 需要缩放且 GPU 缩放可用 → 抓帧+缩放一步完成；否则抓原图，后面再处理
                    fresh = gpuScale ? DxgiGrabScaled(out rowPitch, out data) : DxgiGrab(out rowPitch, out data);
                }
                catch (Exception ex)
                {
                    string em = ex.Message;
                    bool lost = em.IndexOf("887A0026", StringComparison.OrdinalIgnoreCase) >= 0;
                    if (lost)
                    {
                        // 2026-11-22 深夜（UU 虚拟屏实测）：分辨率/显示模式被切走时 DXGI 会丢访问。
                        // 旧行为是"一丢就退 GDI"，于是 4K 虚拟屏下长期用 30ms/帧的 GDI 顶着。
                        // 现在先重建 DXGI（最多 5 次），连续失败才退 GDI，并冷却 10 秒后允许再试。
                        dxgiLostCount++;
                        Log("dxgi ACCESS_LOST（第 " + dxgiLostCount + " 次）：重建 DXGI，不直接退 GDI");
                        dxgiOk = false; dxgiTried = false; DxgiRelease();
                        if (dxgiLostCount <= 5) { Thread.Sleep(150); break; }
                        Log("dxgi 连续 ACCESS_LOST " + dxgiLostCount + " 次：本次退回 GDI，10 秒后再试 DXGI");
                        dxgiCooldownUntil = DateTime.Now.AddSeconds(10);
                        break;
                    }
                    Log("dxgi grab error: " + em + " -> 退回 GDI");
                    dxgiOk = false;
                    break;
                }
                grabMsSum += (long)(DateTime.Now - grabT0).TotalMilliseconds; grabN++;
        // 2026-11-21【无新帧看门狗·准确判据】：不能只看"有没有新帧" —— 静止桌面本来就没新帧，
        // 而卡死时同样没新帧。唯一可靠的区分是：桌面**到底有没有在变**。
        // 所以每 3 秒用 GDI 抓一小块（128x72 中心区域）算廉价指纹：
        //   · 指纹变了 → 桌面在变、DXGI 却不给帧 → 真卡死 → 退回 GDI 管线（外层重来）
        //   · 指纹没变 → 静止桌面 → 什么都不做（绝不误伤）
        if (!fresh && (DateTime.Now - lastFreshAt).TotalSeconds > 3)
        {
            if ((DateTime.Now - lastProbeAt).TotalSeconds >= 3)
            {
                lastProbeAt = DateTime.Now;
                long ph = ProbeScreenHash();
                if (ph != 0)
                {
                    if (lastProbeHash != 0 && ph != lastProbeHash)
                    {
                        Log("dxgi stale but screen is changing (GDI probe changed) -> 退回 GDI");
                        dxgiOk = false;
                        break;
                    }
                    lastProbeHash = ph;
                }
            }
        }
        if (fresh) { lastFreshAt = DateTime.Now; lastProbeHash = 0; dxgiLostCount = 0; }
        // 2026-11-22：无新帧心跳（每 60 秒最多一条）。以前"没有 fps 行"既可能是静止桌面，
        // 也可能是 DXGI 卡死，日志分不出来；现在静止/卡死都能一眼看到。
        if (!fresh && (DateTime.Now - lastNoFrameLog).TotalSeconds >= 60)
        {
            lastNoFrameLog = DateTime.Now;
            Log("dxgi no-frame " + (int)(DateTime.Now - lastFreshAt).TotalSeconds + "s (静止桌面或未变化)");
        }

                if (fresh)
                {
                    try
                    {
                        DateTime encT0 = DateTime.Now;
                        if (gpuScale)
                        {
                            // data 已经是 outW×outH
                            using (Bitmap scaled = new Bitmap(outW, outH, rowPitch, PixelFormat.Format32bppRgb, data))
                            {
                                lastPayload = EncodeForMode(scaled);
                            }
                        }
                        else
                        {
                            using (Bitmap full = new Bitmap(dxgiW, dxgiH, rowPitch, PixelFormat.Format32bppRgb, data))
                            {
                                if (outW == dxgiW && outH == dxgiH)
                                {
                                    lastPayload = EncodeForMode(full);
                                }
                                else
                                {
                                    gdst.DrawImage(full, 0, 0, outW, outH);
                                    lastPayload = EncodeForMode(dst);
                                }
                            }
                        }
                        encMsSum += (long)(DateTime.Now - encT0).TotalMilliseconds; encN++;
                    }
                    finally
                    {
                        try { dxgiDev.ImmediateContext.UnmapSubresource(gpuScale ? scaledStage : dxgiStage, 0); } catch { }
                    }
                    lastFrame = DateTime.Now;
                }

                if (lastPayload == null)
                {
                    if ((DateTime.Now - lastNoPayloadLog).TotalSeconds >= 10)
                    {
                        lastNoPayloadLog = DateTime.Now;
                        Log("no frame yet (" + (int)(DateTime.Now - lastFreshAt).TotalSeconds + "s，等新帧)");
                    }
                    Thread.Sleep(Math.Max(1, intervalMs));
                    continue;
                }

                // 发布：raw 走 pipe 的 I420；mjpeg 每次重打时间戳（复用同一份画面时不重编码）
                if (ctlMode == "raw")
                {
                    if (pipe != null && pipe.HasClient) pipe.Publish(1, lastPayload);
                }
                else
                {
                    byte[] stamped = StampJpeg(lastPayload);
                    if (pipe != null && pipe.HasClient) pipe.Publish(0, stamped);
                    else { try { File.WriteAllBytes(outFile, stamped); } catch { } }
                }

                if (fresh) frames++;
                if ((DateTime.Now - fpsStamp).TotalSeconds >= 30)
                {
                    double secs = (DateTime.Now - fpsStamp).TotalSeconds;
                    Log("fps(dxgi)=" + (frames / secs).ToString("0.0")
                        + " grab=" + (grabN > 0 ? (grabMsSum / grabN).ToString("0.0") : "-") + "ms"
                        + " encode=" + (encN > 0 ? (encMsSum / encN).ToString("0.0") : "-") + "ms"
                        + " interval=" + intervalMs + "ms");
                    frames = 0; fpsStamp = DateTime.Now;
                    grabMsSum = 0; encMsSum = 0; grabN = 0; encN = 0;
                }

                // 按 interval 节流，保证和 GDI 路径的帧节奏一致
                double elapsed = (DateTime.Now - lastFrame).TotalMilliseconds;
                int cap = ReadIntervalCap();
                int wait = (cap > 0 ? cap : intervalMs) - (int)elapsed;
                if (wait > 0) Thread.Sleep(wait);
            }
        }
        finally
        {
            try { gdst.Dispose(); } catch { }
            try { dst.Dispose(); } catch { }
            Log("pipeline(dxgi) 退出");
        }
    }

    // ---- one pipeline run at a fixed screen size -----------------------------
    static void RunPipeline(Rectangle screen, int outW, int outH)
    {
        // 2026-11-26【DXGI 单消费者 —— 别把编码器饿死】
        // 原生编码器（nvenc / mf-dual）要用同一个显示输出做桌面复制；capture 原来在
        // viewers=0 时仍然进 DxgiInit，dup 一直挂着，实测会把编码器饿死
        // （日志：[h264-wdog] 编码器 ... 没有出帧 → 强制重启；停掉 capture 后页面立刻出画面）。
        // 现在没人看 JPEG 就释放并挂起，连 DXGI 都不初始化；观众来了再重建。
        if (ctlWindow == 0 && ReadViewers() == 0)
        {
            if (dxgiOk || dxgiDup != null)
            {
                Log("no viewers: 释放 DXGI 桌面复制（让原生编码器独占）");
                DxgiRelease();
                dxgiOk = false;
                dxgiTried = false;
            }
            Thread.Sleep(300);
            return;
        }
        // 2026-11-09：整屏模式优先走 DXGI（实测 11.5ms/帧 vs GDI 32ms）；其余一律走原路径
        if (ctlWindow == 0 && DateTime.Now >= dxgiCooldownUntil && DxgiInit())
        {
            RunPipelineDxgi(screen, outW, outH);
            return;
        }
        // 2026-11-22 深夜（用户批准）：GDI 兜底时的成本主要是"整屏 BitBlt"（4K 约 30ms/帧），
        // 输出再大只会多花 JPEG 时间。所以 GDI 路径下把输出宽度封顶 1920（源 ≥3200 时才动），
        // 保证兜底期间帧率不崩；DXGI 恢复后自动回到正常宽度。
        if (screen.Width >= 3200 && outW > 1920)
        {
            int newH = Math.Max(2, (int)Math.Round((double)outH * 1920 / outW));
            Log("GDI 兜底：源 " + screen.Width + "x" + screen.Height + " 太大，输出封顶 1920x" + newH);
            outW = 1920; outH = newH;
        }
        Bitmap[] src = new Bitmap[2];
        Graphics[] gsrc = new Graphics[2];
        for (int i = 0; i < 2; i++)
        {
            src[i] = new Bitmap(screen.Width, screen.Height, PixelFormat.Format32bppPArgb);
            gsrc[i] = Graphics.FromImage(src[i]);
        }

        Bitmap dst = new Bitmap(outW, outH, PixelFormat.Format32bppPArgb);
        Graphics gdst = Graphics.FromImage(dst);
        // 改动（2026-10-30）：HighQualityBilinear -> Bilinear。2560x1600 实机实测：
        // HQB 做降档缩放单步约 34ms（1920 档 encode 合计 49ms，帧率被锁死 15.5fps），
        // 且 GDI+ 缩放期间压着 GDI 通道，还把 copy 阶段从 28ms 拖到 54ms（GDI 锁等待）。
        // Bilinear 只要几 ms，出图过 q62 JPEG 压缩后观感差别可忽略；
        // 2560 满档不缩放、不受此影响（改前改后都是 24.7fps）。
        gdst.InterpolationMode = InterpolationMode.Bilinear;
        gdst.PixelOffsetMode = PixelOffsetMode.HighSpeed;
        gdst.CompositingQuality = CompositingQuality.HighSpeed;

        ConcurrentQueue<int> freeIdx = new ConcurrentQueue<int>();
        ConcurrentQueue<int> filledIdx = new ConcurrentQueue<int>();
        freeIdx.Enqueue(0);
        freeIdx.Enqueue(1);
        SemaphoreSlim freeSem = new SemaphoreSlim(2, 2);
        SemaphoreSlim filledSem = new SemaphoreSlim(0, 2);
        ManualResetEventSlim stop = new ManualResetEventSlim(false);

        int frames = 0;
        DateTime fpsStamp = DateTime.Now;
        int fails = 0;
        long copyMsSum = 0, encMsSum = 0, periodSum = 0, gapSum = 0, waitSum = 0;
        int copyN = 0, encN = 0;

        Thread encoder = new Thread(() =>
        {
            while (true)
            {
                filledSem.Wait();
                if (stop.IsSet) break;

                int idx;
                if (!filledIdx.TryDequeue(out idx)) { continue; }

                try
                {
                    DateTime encT0 = DateTime.Now;
                    gdst.DrawImage(src[idx], 0, 0, dst.Width, dst.Height);

                    if (ctlMode == "raw")
                    {
                        // WebRTC path: hand raw I420 to the pipe, libwebrtc does the encoding
                        byte[] i420 = ToI420(dst);
                        byte[] payload = new byte[4 + i420.Length];
                        payload[0] = (byte)(dst.Width & 0xFF);
                        payload[1] = (byte)(dst.Width >> 8);
                        payload[2] = (byte)(dst.Height & 0xFF);
                        payload[3] = (byte)(dst.Height >> 8);
                        Buffer.BlockCopy(i420, 0, payload, 4, i420.Length);
                        if (pipe != null && pipe.HasClient) pipe.Publish(1, payload);
                    }
                    else
                    {
                        using (MemoryStream ms = new MemoryStream(256 * 1024))
                        {
                            dst.Save(ms, jpeg, enc);
                            byte[] raw = ms.ToArray();
                            byte[] jpegBytes = StampJpeg(raw);
                            if (pipe != null && pipe.HasClient)
                            {
                                pipe.Publish(0, jpegBytes);   // RAM only, no disk
                            }
                            else
                            {
                                for (int i = 0; i < 4; i++)
                                {
                                    try { File.WriteAllBytes(outFile, jpegBytes); break; }
                                    catch { Thread.Sleep(15); }
                                }
                            }
                        }
                    }
                    frames++;
                    fails = 0;
                    encMsSum += (long)(DateTime.Now - encT0).TotalMilliseconds; encN++;

                    if ((DateTime.Now - fpsStamp).TotalSeconds >= 30)
                    {
                        double secs = (DateTime.Now - fpsStamp).TotalSeconds;
                        Log("fps=" + (frames / secs).ToString("0.0")
                            + " copy=" + (copyN > 0 ? (copyMsSum / copyN).ToString("0.0") : "-") + "ms"
                            + " encode=" + (encN > 0 ? (encMsSum / encN).ToString("0.0") : "-") + "ms"
                            + " period=" + (copyN > 0 ? (periodSum / copyN).ToString("0.0") : "-") + "ms"
                            + " gap=" + (copyN > 0 ? (gapSum / copyN).ToString("0.0") : "-") + "ms"
                            + " semwait=" + (copyN > 0 ? (waitSum / copyN).ToString("0.0") : "-") + "ms");
                        frames = 0; fpsStamp = DateTime.Now;
                        copyMsSum = 0; encMsSum = 0; periodSum = 0; gapSum = 0; waitSum = 0; copyN = 0; encN = 0;
                    }
                }
                catch (Exception ex)
                {
                    fails++;
                    if (fails <= 3) Log("encode error: " + ex.Message);
                    Thread.Sleep(200);
                }

                freeIdx.Enqueue(idx);
                freeSem.Release();
            }
        });
        encoder.IsBackground = true;
        encoder.Start();

        Log("pipeline " + screen.Width + "x" + screen.Height + " -> " + outW + "x" + outH
            + " interval=" + intervalMs + "ms quality=" + quality);

        DateTime lastCopy = DateTime.Now;
        DateTime lastCopyEnd = DateTime.Now;
        IntPtr screenDc = GetDC(IntPtr.Zero);

        while (!stop.IsSet)
        {
            if (ReadControl()) break;                 // monitor/window/mode changed -> restart
            Rectangle now = GetSourceRect();
            if (now.Width != screen.Width || now.Height != screen.Height) break;   // source resized

            if (ReadViewers() == 0)
            {
                Thread.Sleep(300);
                continue;
            }

            DateTime waitT0 = DateTime.Now;
            freeSem.Wait();
            waitSum += (long)(DateTime.Now - waitT0).TotalMilliseconds;
            gapSum += (long)(DateTime.Now - lastCopyEnd).TotalMilliseconds;
            int idx;
            if (!freeIdx.TryDequeue(out idx)) { freeSem.Release(); continue; }

            try
            {
                DateTime copyT0 = DateTime.Now;
                IntPtr bmpDc = gsrc[idx].GetHdc();
                bool blitted = false;
                bool printed = false;
                try
                {
                    // 指定窗口 + 它被别的窗口盖住时，从屏幕 BitBlt 只会截到盖住它的那个窗口，
                    // 所以改用 PrintWindow 渲染窗口自身内容（无论前后台都能截全）。
                    if (ctlWindow != 0 && (DateTime.Now - occlCheck).TotalMilliseconds > 400)
                    {
                        occlCheck = DateTime.Now;
                        occlForWindow = ctlWindow;
                        occlNow = WindowOccluded(new IntPtr(ctlWindow), now);
                        if ((DateTime.Now - occlDbg).TotalSeconds > 5)
                        {
                            occlDbg = DateTime.Now;
                            Log("occl probe 0x" + ctlWindow.ToString("X") + " fg=0x"
                                + GetForegroundWindow().ToString("X") + " occluded=" + occlNow
                                + " rect=" + now.Left + "," + now.Top + " " + now.Width + "x" + now.Height);
                        }
                    }
                    if (ctlWindow != 0 && ctlWindow == occlForWindow && occlNow)
                    {
                        printed = PrintWindowInto(new IntPtr(ctlWindow), bmpDc);
                        if (printed && NearlyBlack(src[idx]))
                        {
                            // 返回成功但是黑屏（硬件加速/分层窗口常见）→ 当作失败
                            printed = false;
                        }
                        // 抓不到窗口自身内容（返回失败或全黑）→ 回退 BitBlt，并请求把窗口提到前面
                        if (!printed) RequestRaise(ctlWindow);
                        if ((DateTime.Now - occlLog).TotalSeconds > 3)
                        {
                            occlLog = DateTime.Now;
                            Log("window 0x" + ctlWindow.ToString("X") + " occluded -> PrintWindow"
                                + (printed ? " ok " : " unusable ") + now.Width + "x" + now.Height);
                        }
                    }
                    else if (ctlWindow != 0 && ctlWindow == occlForWindow && !occlNow)
                    {
                        ClearRaise();
                        if ((DateTime.Now - occlLog).TotalSeconds > 10)
                        {
                            occlLog = DateTime.Now;
                            Log("window 0x" + ctlWindow.ToString("X") + " visible -> BitBlt crop " + now.Width + "x" + now.Height);
                        }
                    }
                    if (!printed)
                        blitted = BitBlt(bmpDc, 0, 0, now.Width, now.Height,
                                         screenDc, now.Left, now.Top, SRCCOPY);
                }
                finally { gsrc[idx].ReleaseHdc(bmpDc); }
                if (!blitted && !printed)
                    gsrc[idx].CopyFromScreen(now.Left, now.Top, 0, 0, new Size(now.Width, now.Height),
                                             CopyPixelOperation.SourceCopy);
                DateTime now2 = DateTime.Now;
                copyMsSum += (long)(now2 - copyT0).TotalMilliseconds;
                periodSum += (long)(now2 - lastCopy).TotalMilliseconds;
                copyN++;
                filledIdx.Enqueue(idx);
                filledSem.Release();
            }
            catch (Exception ex)
            {
                freeIdx.Enqueue(idx);
                freeSem.Release();
                fails++;
                if (fails <= 3) Log("capture error: " + ex.Message);
                Thread.Sleep(500);
                continue;
            }

            lastCopyEnd = DateTime.Now;
            // intervalMs is a minimum frame period, so a fast machine doesn't spin hot
            double elapsed = (DateTime.Now - lastCopy).TotalMilliseconds;
            if (intervalMs > 0 && elapsed < intervalMs)
                Thread.Sleep((int)(intervalMs - elapsed));
            lastCopy = DateTime.Now;
        }

        ReleaseDC(IntPtr.Zero, screenDc);
        stop.Set();
        filledSem.Release();
        encoder.Join(1500);

        gdst.Dispose();
        dst.Dispose();
        for (int i = 0; i < 2; i++) { gsrc[i].Dispose(); src[i].Dispose(); }
        freeSem.Dispose();
        filledSem.Dispose();
        stop.Dispose();
    }

    // 2026-11-22 深夜（诊断用）：capture.exe -probe
    // 只读枚举 DXGI 适配器/输出 + 主屏，打印"将会选哪个输出"，然后退出 —— 不动服务、不动 UU。
    // 客户现场排查虚拟显示器（GameViewer/MuMu）冲突时，一条命令就能看清拓扑。
    static void DxgiProbe()
    {
        var sb = new System.Text.StringBuilder();
        Action<string> W = delegate (string s) { Console.WriteLine(s); sb.AppendLine(s); };
        try
        {
            Rectangle pb = Rectangle.Empty;
            try { pb = Screen.PrimaryScreen.Bounds; } catch { }
            W("primary=" + pb.Width + "x" + pb.Height + " (DPI aware process)");
            bool nodxgi = File.Exists(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "capture.nodxgi"));
            W("capture.nodxgi=" + (nodxgi ? "yes（强制 GDI）" : "no"));
            int bestA = -1, bestO = -1, bestScore = int.MaxValue;
            int bestW = 0, bestH = 0;
            string bestA2 = "", bestO2 = "";
            using (var factory = new SharpDX.DXGI.Factory1())
            {
                for (int ai = 0; ; ai++)
                {
                    SharpDX.DXGI.Adapter a = null;
                    try { a = factory.GetAdapter(ai); } catch { break; }
                    using (a)
                    {
                        var ad = a.Description;
                        long vram = 0;
                        string an = "";
                        try { an = ad.Description; vram = ad.DedicatedVideoMemory / (1024 * 1024); } catch { }
                        for (int oi = 0; ; oi++)
                        {
                            SharpDX.DXGI.Output o = null;
                            try { o = a.GetOutput(oi); } catch { break; }
                            using (o)
                            {
                                var od = o.Description;
                                int w = od.DesktopBounds.Right - od.DesktopBounds.Left;
                                int h = od.DesktopBounds.Bottom - od.DesktopBounds.Top;
                                bool match = (pb.Width > 0 && w == pb.Width && h == pb.Height);
                                W("adapter[" + ai + "] " + an + " vram=" + vram + "MB  output[" + oi + "] "
                                    + od.DeviceName + " " + w + "x" + h + (match ? "   <== 与主屏一致" : ""));
                                if (w <= 0 || h <= 0) continue;
                                int score;
                                if (match) score = 0;
                                else if (pb.Width > 0)
                                {
                                    double ar = (double)w / (double)h, pr = (double)pb.Width / (double)pb.Height;
                                    score = Math.Abs(ar - pr) < 0.02 ? (10 + Math.Abs(w - pb.Width)) : 100000;
                                }
                                else score = 10;
                                if (score < bestScore) { bestScore = score; bestA = ai; bestO = oi; bestW = w; bestH = h; bestA2 = an; bestO2 = od.DeviceName; }
                            }
                        }
                    }
                }
            }
            if (nodxgi) W("结论：capture.nodxgi 存在 -> 实际会走 GDI（不用 DXGI）");
            else if (bestA < 0 || bestScore >= 10000) W("结论：没有与主屏匹配的输出 -> 实际会走 GDI（画面正确、帧率低）。最近 " + bestW + "x" + bestH + " score=" + bestScore);
            else W("结论：实际会选 adapter[" + bestA + "] " + bestA2 + " output[" + bestO + "] " + bestO2 + " " + bestW + "x" + bestH);
        }
        catch (Exception ex) { W("probe error: " + ex.Message); }
        try { File.WriteAllText(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "capture-probe.log"), sb.ToString()); } catch { }
    }
    static int Main(string[] args)
    {
            AppDomain.CurrentDomain.UnhandledException += (s, e) =>
            {
                try
                {
                    File.AppendAllText(AppDomain.CurrentDomain.BaseDirectory + "capture-error.log",
                        DateTime.Now.ToString("HH:mm:ss.fff") + " " + (e.ExceptionObject == null ? "null" : e.ExceptionObject.ToString()) + Environment.NewLine);
                }
                catch { }
            };
        outFile = args.Length > 0 ? args[0] : "screen-latest.jpg";
        targetWidth = args.Length > 1 ? int.Parse(args[1]) : 1920;
        intervalMs = args.Length > 2 ? int.Parse(args[2]) : 40;
        logFile = args.Length > 3 ? args[3] : "screen-capture.log";
        quality = args.Length > 4 ? long.Parse(args[4]) : 65;
        viewersFile = args.Length > 5 ? args[5] : null;
        intervalFile = args.Length > 7 ? args[7] : null;
        modeFile = args.Length > 8 ? args[8] : null;
        string pipeName = args.Length > 6 ? args[6] : null;
        tmpFile = outFile + "." + System.Diagnostics.Process.GetCurrentProcess().Id + ".tmp";
        // 遮挡且抓不到内容时，往这个文件写"请把窗口提到前面"的请求（screen-server 每 2 秒读一次）
        raiseFile = System.IO.Path.Combine(
            System.IO.Path.GetDirectoryName(System.IO.Path.GetFullPath(outFile)), "raise-window.txt");

        EnableDpiAwareness();
        timeBeginPeriod(1);
        if (args.Length >= 1 && string.Equals(args[0], "-probe", StringComparison.OrdinalIgnoreCase))
        {
            DxgiProbe();
            return 0;
        }

        jpeg = FindJpeg();
        enc = new EncoderParameters(1);
        enc.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);

        if (!string.IsNullOrEmpty(pipeName)) pipe = new FramePipe(pipeName);

        Log("capture start targetWidth=" + targetWidth + " interval=" + intervalMs + "ms quality=" + quality
            + " out=" + outFile + " viewers=" + (viewersFile ?? "(none)"));

        while (true)
        {
            ReadControl();
            // 2026-11-26【合盖采屏】每轮看一眼主屏有没有换人：
            //   合盖 → lid-switch.ps1 把虚拟屏设为主屏 → 这里发现变化 → 复位 DXGI → 重新选输出；
            //   开盖 → 主屏换回内屏 → 同样重建（否则会一直抓已经断开的虚拟屏）。
            string curPrimary = lastPrimaryName;
            Rectangle curPrimaryBounds = lastPrimaryBounds;
            try
            {
                curPrimary = Screen.PrimaryScreen.DeviceName;
                curPrimaryBounds = Screen.PrimaryScreen.Bounds;
            }
            catch { }
            if (lastPrimaryName != null &&
                (curPrimary != lastPrimaryName || curPrimaryBounds != lastPrimaryBounds))
            {
                Log("display changed: primary " + lastPrimaryName + " " + lastPrimaryBounds.Width + "x" + lastPrimaryBounds.Height
                    + " -> " + curPrimary + " " + curPrimaryBounds.Width + "x" + curPrimaryBounds.Height
                    + "；重置 DXGI（下一轮重新选输出）");
                dxgiOk = false;
                dxgiTried = false;
                dxgiLostCount = 0;
                DxgiRelease();
            }
            lastPrimaryName = curPrimary;
            lastPrimaryBounds = curPrimaryBounds;
            Rectangle screen = GetSourceRect();
            int wantW = ctlWidth > 0 ? ctlWidth : targetWidth;
            int outW = Math.Max(2, Math.Min(wantW, screen.Width));
            int outH = Math.Max(2, (int)Math.Round(screen.Height * (double)outW / screen.Width));
            RunPipeline(screen, outW, outH);
            Thread.Sleep(300);
        }
    }
}
