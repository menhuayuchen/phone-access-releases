// screen-capture.exe —— 全屏 GDI 采集，BGRA 原始帧写 stdout。
//
// 为什么需要它（2026-11-20）：
//   有些机器（虚拟机 / 云主机 / 旧驱动 / 远程会话）拿不到 DXGI 桌面复制，
//   ffmpeg 的 ddagrab 是纯 DXGI → 清晰模式直接不可用，用户只剩 ~12fps 的 MJPEG。
//   但 GDI 的 BitBlt/StretchBlt 在这些机器上照样能抓屏（capture.exe 就是这么退的），
//   这里用 GDI 抓、按 BGRA 原样吐给 ffmpeg（-f rawvideo -pix_fmt bgra），
//   编码交给 h264_mf —— 整条链路完全不碰 DXGI。
//
// 性能要点（实测）：先用 StretchBlt 直接缩到目标尺寸的 DIB 段，再整块 Marshal.Copy。
//   走 Image.FromHbitmap + DrawImage 那套要多两次全屏拷贝，2560x1600 只有 9fps；
//   现在一次 StretchBlt + 一次拷贝。
//
// 协议（与 win-capture.exe 一致）：
//   stderr 首帧前输出一次 "SIZE <w> <h>\n"
//   stdout 连续输出 w*h*4 字节的 BGRA 帧
//
// 用法：screen-capture.exe [fps] [maxWidth]
// 退出码：0 正常；3 拿不到屏幕；4 参数错误
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;

static class Program
{
    [DllImport("user32.dll")] static extern IntPtr GetDC(IntPtr hWnd);
    [DllImport("user32.dll")] static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
    [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("gdi32.dll")] static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")] static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr obj);
    [DllImport("gdi32.dll")] static extern bool StretchBlt(IntPtr dst, int dx, int dy, int dw, int dh, IntPtr src, int sx, int sy, int sw, int sh, int rop);
    [DllImport("gdi32.dll")] static extern int SetStretchBltMode(IntPtr hdc, int mode);
    [DllImport("gdi32.dll")] static extern bool SetBrushOrgEx(IntPtr hdc, int x, int y, IntPtr prev);
    [DllImport("gdi32.dll")]
    static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFO bmi, uint usage, out IntPtr bits, IntPtr hSection, uint offset);

    [StructLayout(LayoutKind.Sequential)]
    struct BITMAPINFOHEADER
    {
        public uint biSize; public int biWidth; public int biHeight;
        public ushort biPlanes; public ushort biBitCount; public uint biCompression;
        public uint biSizeImage; public int biXPelsPerMeter; public int biYPelsPerMeter;
        public uint biClrUsed; public uint biClrImportant;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct BITMAPINFO { public BITMAPINFOHEADER h; public uint c1; public uint c2; public uint c3; }

    const int SM_CXSCREEN = 0, SM_CYSCREEN = 1;
    const int SRCCOPY = 0x00CC0020;
    const int HALFTONE = 4;
    const int COLORONCOLOR = 3;

    static int Main(string[] args)
    {
        // 必须 DPI 感知：否则 GetSystemMetrics 拿到的是缩放后的逻辑尺寸，抓出来的画面会被拉伸
        try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch { }
        try { SetProcessDPIAware(); } catch { }

        int wantFps = 15, wantW = 0;
        if (args.Length > 0 && !int.TryParse(args[0], out wantFps)) return 4;
        if (args.Length > 1 && !int.TryParse(args[1], out wantW)) return 4;
        if (wantFps < 1) wantFps = 1;
        if (wantFps > 60) wantFps = 60;

        int srcW = GetSystemMetrics(SM_CXSCREEN);
        int srcH = GetSystemMetrics(SM_CYSCREEN);
        if (srcW < 64 || srcH < 64) { Console.Error.WriteLine("no screen"); return 3; }

        int outW = srcW, outH = srcH;
        if (wantW >= 320 && wantW < srcW)
        {
            outW = wantW & ~1;
            outH = (int)Math.Round((double)srcH * outW / srcW) & ~1;
        }

        IntPtr screenDc = GetDC(IntPtr.Zero);
        if (screenDc == IntPtr.Zero) { Console.Error.WriteLine("GetDC failed"); return 3; }
        IntPtr memDc = CreateCompatibleDC(screenDc);

        var bi = new BITMAPINFO();
        bi.h.biSize = (uint)Marshal.SizeOf(typeof(BITMAPINFOHEADER));
        bi.h.biWidth = outW;
        bi.h.biHeight = -outH;              // 负数 = 自上而下，正好是 BGRA 行序
        bi.h.biPlanes = 1;
        bi.h.biBitCount = 32;
        bi.h.biCompression = 0;             // BI_RGB
        IntPtr bits;
        IntPtr dib = CreateDIBSection(screenDc, ref bi, 0, out bits, IntPtr.Zero, 0);
        if (dib == IntPtr.Zero) { Console.Error.WriteLine("CreateDIBSection failed"); return 3; }
        IntPtr old = SelectObject(memDc, dib);

        Stream outS = Console.OpenStandardOutput();
        Stream errS = Console.OpenStandardError();
        byte[] sizeLine = System.Text.Encoding.ASCII.GetBytes("SIZE " + outW + " " + outH + "\n");
        errS.Write(sizeLine, 0, sizeLine.Length);
        errS.Flush();

        var frameBytes = new byte[outW * outH * 4];
        var sw = Stopwatch.StartNew();
        int intervalMs = Math.Max(1, 1000 / wantFps);
        bool halfSetup = false;

        while (true)
        {
            long t0 = sw.ElapsedMilliseconds;
            if (!halfSetup)
            {
                // COLORONCOLOR 最快（HALFTONE 平滑但实测只有 12.8fps）；视频宁可快一点
                SetStretchBltMode(memDc, COLORONCOLOR);
                SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
                halfSetup = true;
            }
            SetBrushOrgEx(memDc, 0, 0, IntPtr.Zero);
            if (!StretchBlt(memDc, 0, 0, outW, outH, screenDc, 0, 0, srcW, srcH, SRCCOPY))
            {
                Console.Error.WriteLine("StretchBlt failed");
                break;
            }
            Marshal.Copy(bits, frameBytes, 0, frameBytes.Length);
            try { outS.Write(frameBytes, 0, frameBytes.Length); outS.Flush(); }
            catch { break; }                    // 上层关了管道 → 正常退出

            long cost = sw.ElapsedMilliseconds - t0;
            int sleep = intervalMs - (int)cost;
            if (sleep > 0) Thread.Sleep(sleep);
        }

        SelectObject(memDc, old);
        DeleteObject(dib);
        DeleteDC(memDc);
        ReleaseDC(IntPtr.Zero, screenDc);
        return 0;
    }
}
