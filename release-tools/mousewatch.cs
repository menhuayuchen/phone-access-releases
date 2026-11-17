// mousewatch.cs —— 用 WH_MOUSE_LL 钩子数鼠标事件，验证"收到 1 个 click 注入几次按下/抬起"。
// 编译（x64）：
//   csc /nologo /target:exe /platform:x64 /out:mousewatch.exe mousewatch.cs
// 用法：mousewatch.exe <毫秒>
// 输出：期间收到的 DOWN/UP 次数与时间戳（ms，相对启动）。
using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;

class MouseWatch
{
    const int WH_MOUSE_LL = 14;
    const int WM_LBUTTONDOWN = 0x0201, WM_LBUTTONUP = 0x0202;
    const int WM_RBUTTONDOWN = 0x0204, WM_RBUTTONUP = 0x0205;

    delegate IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr SetWindowsHookEx(int idHook, HookProc lpfn, IntPtr hMod, uint threadId);
    [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
    [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);
    [DllImport("kernel32.dll", CharSet = CharSet.Auto)] static extern IntPtr GetModuleHandle(string name);

    static readonly StringBuilder Log = new StringBuilder();
    static readonly Stopwatch Sw = Stopwatch.StartNew();
    static int downs, ups;

    static IntPtr Proc(int nCode, IntPtr wParam, IntPtr lParam)
    {
        if (nCode >= 0)
        {
            int msg = wParam.ToInt32();
            if (msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP || msg == WM_RBUTTONDOWN || msg == WM_RBUTTONUP)
            {
                bool left = msg == WM_LBUTTONDOWN || msg == WM_LBUTTONUP;
                bool down = msg == WM_LBUTTONDOWN || msg == WM_RBUTTONDOWN;
                if (left) { if (down) downs++; else ups++; }
                lock (Log) Log.AppendLine((left ? "L" : "R") + (down ? "-DOWN" : "-UP") + " @" + Sw.ElapsedMilliseconds + "ms");
            }
        }
        return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
    }

    static void Main(string[] args)
    {
        int ms = args.Length > 0 ? int.Parse(args[0]) : 5000;
        HookProc proc = Proc;   // 必须保持引用，否则被 GC 回收 → 钩子失效
        IntPtr hook = SetWindowsHookEx(WH_MOUSE_LL, proc, GetModuleHandle(null), 0);
        if (hook == IntPtr.Zero)
        {
            Console.Error.WriteLine("SetWindowsHookEx failed err=" + Marshal.GetLastWin32Error() + "（可能需要管理员/交互式会话）");
            return;
        }
        Console.Error.WriteLine("watching " + ms + "ms ...");
        var sw = Stopwatch.StartNew();
        while (sw.ElapsedMilliseconds < ms)
        {
            System.Threading.Thread.Sleep(10);
            System.Windows.Forms.Application.DoEvents();
        }
        UnhookWindowsHookEx(hook);
        lock (Log)
        {
            Console.WriteLine("RESULT downs=" + downs + " ups=" + ups);
            Console.Write(Log.ToString());
        }
    }
}
