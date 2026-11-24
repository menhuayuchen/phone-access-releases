using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Drawing;
using System.Drawing.Imaging;

// Remote input injector.
//   input.exe <pipeName> <logFile>
// Commands arrive as one JSON-ish line per event, e.g.:
//   {"t":"move","x":640,"y":400}
//   {"t":"down","b":0}   {"t":"up","b":0}   {"t":"click","b":0,"n":1}
//   {"t":"wheel","d":3}
//   {"t":"key","vk":65,"down":1}
//   {"t":"text","s":"hello"}
// Screen coordinates are in virtual-desktop (physical) pixels.
static class Program
{
    const int INPUT_MOUSE = 0;
    const int INPUT_KEYBOARD = 1;

    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT
    {
        public int dx, dy;
        public uint mouseData, dwFlags, time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT
    {
        public ushort wVk, wScan;
        public uint dwFlags, time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct HARDWAREINPUT
    {
        public uint uMsg;
        public ushort wParamL, wParamH;
    }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUT
    {
        [FieldOffset(0)] public int type;
        [FieldOffset(8)] public MOUSEINPUT mi;
        [FieldOffset(8)] public KEYBDINPUT ki;
        [FieldOffset(8)] public HARDWAREINPUT hi;
    }

    const uint MOUSEEVENTF_MOVE = 0x0001;
    const uint MOUSEEVENTF_ABSOLUTE = 0x8000;
    const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
    const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    const uint MOUSEEVENTF_LEFTUP = 0x0004;
    const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
    const uint MOUSEEVENTF_WHEEL = 0x0800;
    const uint MOUSEEVENTF_HWHEEL = 0x01000;
    const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    const uint KEYEVENTF_KEYUP = 0x0002;
    const uint KEYEVENTF_SCANCODE = 0x0008;
    const uint KEYEVENTF_UNICODE = 0x0004;

    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [DllImport("user32.dll")] static extern int GetSystemMetrics(int nIndex);
    // 2026-11-24【游戏里键盘没反应的根因】：我们原来只填 wVk、不填 wScan 也不带 KEYEVENTF_SCANCODE。
    // 普通窗口能收到 WM_KEYDOWN，但**游戏（DirectInput/Raw Input）大多只认扫描码**，
    // VK-only 的合成键会被直接忽略 → "游戏里键盘没效果"。
    // 现在统一按扫描码注入；扩展键（方向键/Home/End/PgUp/PgDn/右 Ctrl·Alt/NumLock/Win）补 EXTENDEDKEY。
    [DllImport("user32.dll")] static extern uint MapVirtualKey(uint uCode, uint uMapType);

    static string logFile;
    static readonly object logLock = new object();

    // 完整性级别：Low 时 UIPI 会拦掉 SendInput/SetCursorPos（err 183/5），必须从 Medium 上下文启动
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool OpenProcessToken(IntPtr h, uint access, out IntPtr tok);
    [DllImport("advapi32.dll", SetLastError = true)] static extern bool GetTokenInformation(IntPtr tok, int cls, IntPtr buf, int len, out int ret);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr p);

    static string IntegrityLevel()
    {
        IntPtr tok = IntPtr.Zero;
        try
        {
            if (!OpenProcessToken(GetCurrentProcess(), 0x0008, out tok)) return "?";
            int len = 0;
            GetTokenInformation(tok, 25 /*TokenIntegrityLevel*/, IntPtr.Zero, 0, out len);
            IntPtr buf = Marshal.AllocHGlobal(len);
            try
            {
                if (!GetTokenInformation(tok, 25, buf, len, out len)) return "?";
                IntPtr sid = Marshal.ReadIntPtr(buf);   // TOKEN_MANDATORY_LABEL.Label.Sid
                int cnt = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                int rid = Marshal.ReadInt32(GetSidSubAuthority(sid, cnt - 1));
                if (rid >= 0x4000) return "system";
                if (rid >= 0x3000) return "high";
                if (rid >= 0x2000) return "medium";
                if (rid >= 0x1000) return "low";
                return "untrusted";
            }
            finally { Marshal.FreeHGlobal(buf); }
        }
        catch { return "?"; }
        finally { if (tok != IntPtr.Zero) CloseHandle(tok); }
    }
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr sid, int idx);
    [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);

    static void Log(string msg)
    {
        lock (logLock)
        {
            try { File.AppendAllText(logFile, "[" + DateTime.Now.ToString("HH:mm:ss") + "] " + msg + "\r\n"); }
            catch { }
        }
    }

    // virtual desktop size, needed to convert absolute pixel coords
    static int DeskW() { return GetSystemMetrics(78); }   // SM_CXVIRTUALSCREEN
    static int DeskH() { return GetSystemMetrics(79); }   // SM_CYVIRTUALSCREEN
    static int DeskX() { return GetSystemMetrics(76); }
    static int DeskY() { return GetSystemMetrics(77); }

    [DllImport("user32.dll", SetLastError = true)] static extern bool SetCursorPos(int x, int y);

    // 绝对定位改用 SetCursorPos：SendInput 的 ABSOLUTE|VIRTUALDESK 在部分多显示器/DPI 组合下会被
    // 系统静默忽略（返回 0），SetCursorPos 稳定可靠，拖拽时的按键状态也照样保持。
    //
    // 注意：前台如果是**高完整性（管理员）窗口**，UIPI 会把注入整段丢掉——SetCursorPos 返回
    // FALSE、SendInput 返回 183，光标纹丝不动，用户看到的就是"点一下好、点一下没反应"。
    // 我们**不**去最小化/关闭那个窗口（UIPI 同样会拦掉，做了也是白做），只把前台切回桌面：
    // SwitchToThisWindow(GetShellWindow()) 不触碰那个高权限窗口，实测不会被拦。
    // 如果 injector 本身以管理员权限运行（见 install-elevated-input.ps1），UIPI 根本不会挡注入。
    static int blockedCount;
    static DateTime lastRecoverAt = DateTime.MinValue;
    static DateTime lastBlockedAt = DateTime.MinValue;   // 最近一次被 UIPI 挡掉的时间（给 /health 报 blkage）

    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern bool AttachThreadInput(uint attach, uint to, bool on);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

    // 2026-11-21（游戏适配）：**相对鼠标 / 3D 视角**走这条路径 —— 只发相对位移，不碰 SetCursorPos。
    // 为什么必须分开：3D 游戏（尤其开了指针锁定/读 raw input 的）关心的是"这一帧移动了多少"，
    // 它们每帧会把光标锁回窗口中心，绝对定位（SetCursorPos）对它们完全无效。
    // 这条路径操作的是**真光标**：位移交给系统，游戏自己取 raw input；
    // 页面的"虚拟光标"（那个小圆点）在这种模式下不参与、也不应当参与。
    static void RelMove(int dx, int dy)
    {
        if (dx == 0 && dy == 0) return;
        // 单次夹一下：弱网重连时积压的旧事件可能一次甩出几千像素 → 视角瞬间飞掉
        if (dx > 2048) dx = 2048; else if (dx < -2048) dx = -2048;
        if (dy > 2048) dy = 2048; else if (dy < -2048) dy = -2048;
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].mi.dx = dx;
        inp[0].mi.dy = dy;
        inp[0].mi.dwFlags = MOUSEEVENTF_MOVE;      // 相对移动：**不加** ABSOLUTE/VIRTUALDESK
        if (SendInput(1, inp, Marshal.SizeOf(typeof(INPUT))) == 0)
            Log("sendinput relmove failed err=" + Marshal.GetLastWin32Error());
    }

    static void MoveTo(int x, int y)
    {
        if (SetCursorPos(x, y)) return;
        int err = Marshal.GetLastWin32Error();
        Log("setcursorpos failed x=" + x + " y=" + y + " err=" + err);
        int w = DeskW(), h = DeskH();
        if (w > 0 && h > 0)
        {
            var inp = new INPUT[1];
            inp[0].type = INPUT_MOUSE;
            inp[0].mi.dx = (int)Math.Round((x - DeskX()) * 65535.0 / (w - 1));
            inp[0].mi.dy = (int)Math.Round((y - DeskY()) * 65535.0 / (h - 1));
            inp[0].mi.dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
            if (SendInput(1, inp, Marshal.SizeOf(typeof(INPUT))) == 0) Log("sendinput move failed err=" + Marshal.GetLastWin32Error());
        }

        POINT p;
        if (GetCursorPos(out p) && Math.Abs(p.x - x) <= 2 && Math.Abs(p.y - y) <= 2) return;
        BlockedRecover(x, y);                    // 没落到目标点 → 前台管理员窗口挡着，抢回来再试
    }

    // 注入被 UIPI 挡住时的自愈。
    // 前台是高完整性（管理员）窗口时，SetCursorPos 返回 FALSE、SendInput 返回 183，注入整段被丢掉，
    // 用户看到的就是"点一下好、点一下没反应"。AttachThreadInput + SetForegroundWindow 在 Win10/11 上
    // 常被前台锁拒绝，实测 SwitchToThisWindow（老 API，不受前台锁约束）能把前台踢回桌面 Program Manager，
    // 之后注入立刻恢复。所以先试 SwitchToThisWindow，再重试落点。
    [DllImport("user32.dll")] static extern void SwitchToThisWindow(IntPtr h, bool altTab);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    const int SW_RESTORE = 9;
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);

    static string ForegroundTitle()
    {
        IntPtr fg = GetForegroundWindow();
        if (fg == IntPtr.Zero) return "(none)";
        var t = new StringBuilder(160);
        GetWindowText(fg, t, 160);
        if (t.Length > 0) return t.ToString();
        var c = new StringBuilder(160);
        GetClassName(fg, c, 160);
        return "[" + c + "]";
    }

    static void BlockedRecover(int x, int y)
    {
        blockedCount++;
        lastBlockedAt = DateTime.UtcNow;
        if ((DateTime.UtcNow - lastRecoverAt).TotalSeconds < 1) return;
        lastRecoverAt = DateTime.UtcNow;
        string who = ForegroundTitle();
        IntPtr shell = GetShellWindow();
        for (int i = 0; i < 4; i++)
        {
            if (shell != IntPtr.Zero) SwitchToThisWindow(shell, true);
            Thread.Sleep(130);                   // 前台切换是异步的，要多等一会
            if (SetCursorPos(x, y))
            {
                if (i > 0 || blockedCount < 5) Log("blocked by '" + who + "' #" + blockedCount + " -> took desktop back (" + (i + 1) + " try)");
                return;
            }
        }
        Log("blocked by '" + who + "' #" + blockedCount + " -> still blocked, close that elevated window");
    }

    static void RecoverForeground()
    {
        if ((DateTime.UtcNow - lastRecoverAt).TotalSeconds < 2) return;
        lastRecoverAt = DateTime.UtcNow;
        IntPtr shell = GetShellWindow();
        if (shell != IntPtr.Zero) SwitchToThisWindow(shell, true);
        Thread.Sleep(70);
    }

    static void Button(uint downFlag, uint upFlag, bool down)
    {
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].mi.dwFlags = down ? downFlag : upFlag;
        if (SendInput(1, inp, Marshal.SizeOf(typeof(INPUT))) != 0) return;
        Log("sendinput failed err=" + Marshal.GetLastWin32Error());
        RecoverForeground();                       // 前台被管理员窗口占着 → 踢回桌面再试
        SendInput(1, inp, Marshal.SizeOf(typeof(INPUT)));
    }

    static uint FlagFor(int b, bool down)
    {
        if (b == 1) return down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP;
        if (b == 2) return down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP;
        return down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP;
    }

    static void Wheel(int delta)
    {
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].mi.dwFlags = MOUSEEVENTF_WHEEL;
        inp[0].mi.mouseData = unchecked((uint)(delta * 120));
        if (SendInput(1, inp, Marshal.SizeOf(typeof(INPUT))) == 0) Log("sendinput failed err=" + Marshal.GetLastWin32Error());
    }

    static void HWheel(int delta)
    {
        var inp = new INPUT[1];
        inp[0].type = INPUT_MOUSE;
        inp[0].mi.dwFlags = MOUSEEVENTF_HWHEEL;
        inp[0].mi.mouseData = unchecked((uint)(delta * 120));
        if (SendInput(1, inp, Marshal.SizeOf(typeof(INPUT))) == 0) Log("sendinput failed err=" + Marshal.GetLastWin32Error());
    }

    static bool IsExtendedKey(int vk)
    {
        // 这些键在键盘上有两个物理位置/需要 0xE0 前缀，缺了 EXTENDEDKEY 游戏里会认成别的键
        switch (vk)
        {
            case 0x21: case 0x22: case 0x23: case 0x24:   // PgUp PgDn End Home
            case 0x25: case 0x26: case 0x27: case 0x28:   // ← ↑ → ↓
            case 0x2D: case 0x2E:                         // Insert Delete
            case 0x5B: case 0x5C:                         // Win
            case 0x6F:                                    // 小键盘 /
            case 0xA3: case 0xA5:                         // 右 Ctrl / 右 Alt
                return true;
            default: return false;
        }
    }
    static void Key(int vk, bool down)
    {
        uint sc = MapVirtualKey((uint)vk, 0);            // MAPVK_VK_TO_VSC
        var inp = new INPUT[1];
        inp[0].type = INPUT_KEYBOARD;
        if (sc != 0)
        {
            // 扫描码路径：游戏（Raw Input/DirectInput）只吃这个；wVk 必须留空
            inp[0].ki.wScan = (ushort)sc;
            uint flags = KEYEVENTF_SCANCODE | (down ? 0u : KEYEVENTF_KEYUP);
            if (IsExtendedKey(vk)) flags |= KEYEVENTF_EXTENDEDKEY;
            inp[0].ki.dwFlags = flags;
        }
        else
        {
            // 兜底：极少数没有扫描码的键（多媒体键等）仍然走 VK
            inp[0].ki.wVk = (ushort)vk;
            inp[0].ki.dwFlags = down ? 0u : KEYEVENTF_KEYUP;
        }
        if (SendInput(1, inp, Marshal.SizeOf(typeof(INPUT))) == 0) Log("sendinput failed err=" + Marshal.GetLastWin32Error());
    }

    static void Text(string s)
    {
        foreach (char ch in s)
        {
            var inp = new INPUT[2];
            inp[0].type = INPUT_KEYBOARD;
            inp[0].ki.wScan = ch;
            inp[0].ki.dwFlags = KEYEVENTF_UNICODE;
            inp[1].type = INPUT_KEYBOARD;
            inp[1].ki.wScan = ch;
            inp[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, inp, Marshal.SizeOf(typeof(INPUT)));
        }
    }

    // tiny JSON reader: we only need flat {key: value} objects
    static Dictionary<string, string> Parse(string line)
    {
        var d = new Dictionary<string, string>();
        int i = 0;
        while (i < line.Length)
        {
            int k = line.IndexOf('"', i);
            if (k < 0) break;
            int k2 = line.IndexOf('"', k + 1);
            if (k2 < 0) break;
            string key = line.Substring(k + 1, k2 - k - 1);
            int colon = line.IndexOf(':', k2);
            if (colon < 0) break;
            int v = colon + 1;
            while (v < line.Length && (line[v] == ' ' || line[v] == '\t')) v++;
            string val;
            if (v < line.Length && line[v] == '"')
            {
                int e = v + 1;
                var sb = new StringBuilder();
                while (e < line.Length && line[e] != '"')
                {
                    if (line[e] == '\\' && e + 1 < line.Length)
                    {
                        e++;
                        switch (line[e])
                        {
                            case 'n': sb.Append('\n'); break;
                            case 't': sb.Append('\t'); break;
                            case '"': sb.Append('"'); break;
                            case '\\': sb.Append('\\'); break;
                            case 'u':
                                if (e + 4 < line.Length)
                                {
                                    sb.Append((char)Convert.ToInt32(line.Substring(e + 1, 4), 16));
                                    e += 4;
                                }
                                break;
                            default: sb.Append(line[e]); break;
                        }
                    }
                    else sb.Append(line[e]);
                    e++;
                }
                val = sb.ToString();
                i = e + 1;
            }
            else
            {
                int e = v;
                while (e < line.Length && line[e] != ',' && line[e] != '}') e++;
                val = line.Substring(v, e - v).Trim();
                i = e;
            }
            if (!d.ContainsKey(key)) d[key] = val;
        }
        return d;
    }

    static int I(Dictionary<string, string> d, string k, int def)
    {
        string s;
        if (d.TryGetValue(k, out s))
        {
            int n;
            if (int.TryParse(s, out n)) return n;
        }
        return def;
    }

    // 2026-11-22 深夜（对照 Moonlight + 本机实测）：
    // 光标回传原来只有「服务器问一次、我们答一次」，命名管道逐条往返把吞吐压到 ~40Hz，
    // 页面上光标就只能以 40Hz 台阶移动。这里改成**主动推送**：连上后每 PA_CURSOR_PUSH_MS
    // （默认 4ms ≈ 250Hz）自己写一行坐标，吞吐不再受往返限制；请求-应答保留（用于要 fresh 位图）。
    // PA_CURSOR_PUSH_MS=0 可关闭，退回旧行为。
    static readonly object writeLock = new object();
    sealed class Reply
    {
        private readonly StreamWriter w;
        public Reply(StreamWriter sw) { w = sw; }
        public static int errCount;
        public static string lastErr = "";
        public void WriteLine(string s)
        {
            lock (writeLock)
            {
                try { w.WriteLine(s); w.Flush(); }
                catch (Exception ex)
                {
                    errCount++;
                    if (lastErr != ex.Message) { lastErr = ex.Message; Log("pipe write error: " + ex.Message); }
                }
            }
        }
        public void Flush() { lock (writeLock) { try { w.Flush(); } catch { } } }
    }
    static int CursorPushMs()
    {
        int v = 4;
        try
        {
            var e = Environment.GetEnvironmentVariable("PA_CURSOR_PUSH_MS");
            int t;
            if (!string.IsNullOrEmpty(e) && int.TryParse(e, out t)) v = t;
        }
        catch { }
        if (v < 0) v = 0;
        return v;
    }
    // wantImg=true：强制重发位图（服务器要 fresh 图时用）；false：只在形状变化时带图，
    // 而且不带 fg（前台窗口标题）—— 250Hz 的推送不该每帧去查前台窗口。
    static string CursorJson(bool wantImg)
    {
        POINT p; GetCursorPos(out p);
        int cw2 = 0, ch2 = 0, chx2 = 0, chy2 = 0;
        string cs = "arrow";
        int vis = 1;
        string img = "";
        CURSORINFO ci = new CURSORINFO();
        ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        if (GetCursorInfo(ref ci))
        {
            vis = (ci.flags & CURSOR_SHOWING) != 0 ? 1 : 0;
            cs = CursorShapeId(ci.hCursor);
            p.x = ci.ptScreenPos.x;
            p.y = ci.ptScreenPos.y;
            try { CursorMetrics(ci.hCursor, out cw2, out ch2, out chx2, out chy2); } catch { }
            try
            {
                if (wantImg) { pngCursor = IntPtr.Zero; pngB64 = ""; }
                if (ci.hCursor != pngCursor)
                {
                    string got = CursorPng(ci.hCursor, cw2 > 0 ? cw2 : 32, ch2 > 0 ? ch2 : 32);
                    if (got != "") { pngB64 = got; pngCursor = ci.hCursor; img = got; }
                }
            }
            catch { }
        }
        return "{\"cx\":" + p.x + ",\"cy\":" + p.y +
               ",\"cs\":\"" + cs + "\",\"vis\":" + vis +
               ",\"img\":\"" + img + "\"" +
               ",\"cw\":" + cw2 + ",\"ch\":" + ch2 + ",\"chx\":" + chx2 + ",\"chy\":" + chy2 +
               ",\"blocked\":" + blockedCount +
               ",\"blkage\":" + BlockAgeMs() +
               (wantImg ? (",\"fg\":\"" + Esc(ForegroundTitle()) + "\"") : "") + "}";
    }

    static void Handle(string line, Reply reply)
    {
        if (line.Length == 0) return;
        var d = Parse(line);
        string t;
        if (!d.TryGetValue("t", out t)) return;
        switch (t)
        {
            case "move": MoveTo(I(d, "x", 0), I(d, "y", 0)); break;
            case "mm": RelMove(I(d, "dx", 0), I(d, "dy", 0)); break;
            case "down": Button(FlagFor(I(d, "b", 0), true), FlagFor(I(d, "b", 0), false), true); break;
            case "up": Button(FlagFor(I(d, "b", 0), true), FlagFor(I(d, "b", 0), false), false); break;
            case "click":
            {
                int b = I(d, "b", 0);
                int n = I(d, "n", 1);
                for (int i = 0; i < n; i++)
                {
                    Button(FlagFor(b, true), FlagFor(b, false), true);
                    Button(FlagFor(b, true), FlagFor(b, false), false);
                }
                break;
            }
            case "wheel": Wheel(I(d, "d", 0)); break;
            case "hwheel": HWheel(I(d, "d", 0)); break;
            case "key": Key(I(d, "vk", 0), I(d, "down", 1) != 0); break;
            case "text": { string s; if (d.TryGetValue("s", out s)) Text(s); break; }
            case "cursor":
            {
                // 2026-11-22 深夜：改用 CursorJson（与主动推送共用同一份构造）。
                if (reply != null) reply.WriteLine(CursorJson(I(d, "want", 0) != 0));
                break;
            }
            case "hello": Log("client connected"); break;
            case "unblock":
            {
                bool ok = ForceUnblock();
                if (reply != null)
                {
                    try { reply.WriteLine("{\"unblock\":" + (ok ? 1 : 0) + ",\"fg\":\"" + Esc(ForegroundTitle()) + "\"}"); reply.Flush(); }
                    catch { }
                }
                break;
            }
            case "status":
            {
                if (reply != null)
                {
                    try { reply.WriteLine("{\"blocked\":" + blockedCount + ",\"blkage\":" + BlockAgeMs() + ",\"fg\":\"" + Esc(ForegroundTitle()) + "\"}"); reply.Flush(); }
                    catch { }
                }
                break;
            }
            case "focus":
            {
                // 把指定窗口提到最前面（切抓屏来源时用）。High 完整性进程可以做这件事，
                // 前台锁/提权窗口都拦不住；失败就静默返回 0。
                int hwnd = I(d, "hwnd", 0);
                bool ok = hwnd != 0 && RaiseWindow(new IntPtr(hwnd));
                if (reply != null)
                {
                    try { reply.WriteLine("{\"focus\":" + (ok ? 1 : 0) + ",\"fg\":\"" + Esc(ForegroundTitle()) + "\"}"); reply.Flush(); }
                    catch { }
                }
                break;
            }
        }
    }

    // 把窗口切到前台。前台锁（foreground lock）会拒绝 SetForegroundWindow，
    // 所以依次试：直接 SetForegroundWindow → SwitchToThisWindow → 模拟一次 Alt（解锁前台锁）
    // → AttachThreadInput 到当前前台线程再 SetForegroundWindow。
    static bool RaiseWindow(IntPtr h)
    {
        if (h == IntPtr.Zero) return false;
        try
        {
            if (!IsWindow(h)) return false;
            if (IsIconic(h)) ShowWindow(h, SW_RESTORE);
            if (GetForegroundWindow() == h) { Log("focus ok 0x" + h.ToString("X") + " (already)"); return true; }

            SetForegroundWindow(h);
            Thread.Sleep(60);
            if (GetForegroundWindow() == h) { Log("focus ok 0x" + h.ToString("X") + " (setfg)"); return true; }

            SwitchToThisWindow(h, true);
            Thread.Sleep(80);
            if (GetForegroundWindow() == h) { Log("focus ok 0x" + h.ToString("X") + " (switch)"); return true; }

            // Alt 键解锁前台锁（老技巧）：任何进程收到 Alt 后都临时获得前台切换权
            Key(0x12, true); Key(0x12, false);
            Thread.Sleep(40);
            SetForegroundWindow(h);
            Thread.Sleep(80);
            if (GetForegroundWindow() == h) { Log("focus ok 0x" + h.ToString("X") + " (alt)"); return true; }

            // 挂到当前前台线程上再切
            IntPtr fg = GetForegroundWindow();
            uint pid;
            uint fgThread = fg == IntPtr.Zero ? 0 : GetWindowThreadProcessId(fg, out pid);
            uint myThread = GetCurrentThreadId();
            if (fgThread != 0 && fgThread != myThread)
            {
                bool attached = AttachThreadInput(myThread, fgThread, true);
                SetForegroundWindow(h);
                AttachThreadInput(myThread, fgThread, false);
                Thread.Sleep(80);
                bool ok2 = GetForegroundWindow() == h;
                Log("focus 0x" + h.ToString("X") + (ok2 ? " ok (attach)" : " failed (attach=" + attached + ")"));
                return ok2;
            }

            Log("focus 0x" + h.ToString("X") + " failed (fg=0x" + fg.ToString("X") + ")");
            return false;
        }
        catch (Exception ex) { Log("focus error: " + ex.Message); return false; }
    }

    // 距最近一次被挡多少毫秒（-1 = 从来没被挡过）
    static long BlockAgeMs()
    {
        if (lastBlockedAt == DateTime.MinValue) return -1;
        return (long)(DateTime.UtcNow - lastBlockedAt).TotalMilliseconds;
    }
    static string Esc(string s)
    {
        if (s == null) return "";
        var sb = new StringBuilder(s.Length + 8);
        foreach (char c in s)
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            else if (c < ' ') sb.Append(' ');
            else sb.Append(c);
        }
        return sb.ToString();
    }

    // 用户在页面上点"抢回前台"时调用：无视速率限制，狠狠地试几轮
    static bool ForceUnblock()
    {
        lastRecoverAt = DateTime.MinValue;
        IntPtr shell = GetShellWindow();
        for (int i = 0; i < 6; i++)
        {
            if (shell != IntPtr.Zero) SwitchToThisWindow(shell, true);
            Thread.Sleep(120);
            if (CanInject())
            {
                Log("manual unblock ok (try " + (i + 1) + ", was blocked by '" + ForegroundTitle() + "')");
                return true;
            }
        }
        Log("manual unblock failed, still blocked by '" + ForegroundTitle() + "'");
        return false;
    }

    // 试探：把光标挪 1 像素再挪回来，能挪动就说明注入没被挡
    static bool CanInject()
    {
        POINT p;
        if (!GetCursorPos(out p)) return false;
        int x = p.x > 10 ? p.x - 1 : p.x + 1;
        if (!SetCursorPos(x, p.y)) return false;
        SetCursorPos(p.x, p.y);
        return true;
    }

    [StructLayout(LayoutKind.Sequential)] struct POINT { public int x, y; }
    [DllImport("user32.dll")] static extern bool GetCursorPos(out POINT p);

    // ---- 实验版 E1：光标形状识别 -------------------------------------------
    // 只认 Windows 的 14 种标准光标（LoadCursor 的共享句柄比较）。应用自定义光标
    // （Chrome 的文本光标、游戏、Electron 程序）一律回落 arrow —— 手机上看到箭头
    // 总比看到一个和电脑上不一样的假光标好。
    const int CURSOR_SHOWING = 0x0001;

    [StructLayout(LayoutKind.Sequential)]
    struct CURSORINFO
    {
        public int cbSize;
        public int flags;
        public IntPtr hCursor;
        public POINT ptScreenPos;
    }

    [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO pci);

    // 2026-11-07：回传系统光标的真实像素尺寸和热点
    [StructLayout(LayoutKind.Sequential)]
    struct ICONINFO { public bool fIcon; public int xHotspot; public int yHotspot; public IntPtr hbmMask; public IntPtr hbmColor; }
    [StructLayout(LayoutKind.Sequential)]
    struct BITMAP { public int bmType; public int bmWidth; public int bmHeight; public int bmWidthBytes; public short bmPlanes; public short bmBitsPixel; public IntPtr bmBits; }
    [DllImport("user32.dll")] static extern bool GetIconInfo(IntPtr hIcon, out ICONINFO piconinfo);
    [DllImport("gdi32.dll")] static extern int GetObject(IntPtr h, int c, out BITMAP b);
    [DllImport("gdi32.dll")] static extern bool DeleteObject(IntPtr h);
    // 2026-11-07：把系统光标位图抓成 PNG（只在形状变化/客户端请求时发，移动时不发，不增加延迟）
    [DllImport("user32.dll")] static extern bool DrawIconEx(IntPtr hdc, int x, int y, IntPtr hIcon, int cx, int cy, int istep, IntPtr hbrFlickerFree, int diFlags);
    static IntPtr pngCursor = IntPtr.Zero;
    static string pngB64 = "";
    // 2026-11-21（用户实测"真光标黑边不准、I 字在平板上变成白色"）：
    // 原来的做法是 DrawIconEx 往透明位图上画 —— 单色光标（I 字/十字）走 AND/XOR 掩码，
    // 落在透明底上会被画成白色、边框也丢。单看掩码位图同样不可靠（系统共享光标句柄的位图可能是空的，
    // 实测 IDC_IBEAM 读出来全透明）。**正解：双底色反解 alpha** ——
    //   同一个光标分别画在黑底和白底上，两图相减就得到 (255-alpha)，再按预乘公式反解出真彩。
    // 单色/彩色光标通吃，也不依赖 alpha 通道是否存在，画出来就是 Windows 上看到的像素。
    static string CursorPng(IntPtr hCursor, int w, int h)
    {
        try
        {
            int W = Math.Max(1, Math.Min(256, w));
            int H = Math.Max(1, Math.Min(256, h));
            using (var onBlack = new Bitmap(W, H, PixelFormat.Format32bppArgb))
            using (var onWhite = new Bitmap(W, H, PixelFormat.Format32bppArgb))
            {
                using (var gb = Graphics.FromImage(onBlack))
                {
                    gb.Clear(Color.Black);
                    IntPtr hd = gb.GetHdc();
                    try { DrawIconEx(hd, 0, 0, hCursor, W, H, 0, IntPtr.Zero, 3); }
                    finally { gb.ReleaseHdc(hd); }
                }
                using (var gw = Graphics.FromImage(onWhite))
                {
                    gw.Clear(Color.White);
                    IntPtr hd = gw.GetHdc();
                    try { DrawIconEx(hd, 0, 0, hCursor, W, H, 0, IntPtr.Zero, 3); }
                    finally { gw.ReleaseHdc(hd); }
                }
                using (var outB = new Bitmap(W, H, PixelFormat.Format32bppArgb))
                {
                    for (int y = 0; y < H; y++)
                    {
                        for (int x = 0; x < W; x++)
                        {
                            Color db = onBlack.GetPixel(x, y);
                            Color dw = onWhite.GetPixel(x, y);
                            int dd = Math.Max(Math.Abs(dw.R - db.R), Math.Max(Math.Abs(dw.G - db.G), Math.Abs(dw.B - db.B)));
                            int a = 255 - dd;
                            if (a <= 4) { outB.SetPixel(x, y, Color.Transparent); continue; }
                            int r = Math.Min(255, db.R * 255 / a);
                            int g2 = Math.Min(255, db.G * 255 / a);
                            int b2 = Math.Min(255, db.B * 255 / a);
                            outB.SetPixel(x, y, Color.FromArgb(a, r, g2, b2));
                        }
                    }
                    // 2026-11-21（用户实测：I 字在平板上是白的，系统上是黑的；前两次我用"背景反演"都把它画没了）：
                    // 改成**不依赖背景**的画法 —— 单色/白字光标一律重画成「黑色笔画 + 白色细描边」。
                    // 白色描边保证在黑背景上也看得见，黑色笔画保证在白背景上是黑的（和系统一致），
                    // 而且整个过程只改颜色、不删像素 → **不可能变成不可见**。
                    int _nb = 0, _nw = 0, _nOp = 0;
                    for (int y = 0; y < H; y++)
                    {
                        for (int x = 0; x < W; x++)
                        {
                            Color q = outB.GetPixel(x, y);
                            if (q.A < 16) continue;
                            _nOp++;
                            if (q.R < 60 && q.G < 60 && q.B < 60) _nb++;
                            else if (q.R > 200 && q.G > 200 && q.B > 200) _nw++;
                        }
                    }
                    if (_nb == 0 && _nw > 0 && _nOp > 0)
                    {
                        // 2026-11-21（用户第二次反馈"还是有很多倒钩"）：单色光标是 1bit 硬掩码，48px 位图再被页面缩放，
                        // 1px 硬描边在斜角/曲线上必然长台阶。改成 **4× 超采样 + 圆形软化描边 + 高质量缩回**：
                        //   · 笔画按块填黑（4×4），黑边仍是纯黑、粗细不变；
                        //   · 白描边用"到最近笔画中心的距离"算覆盖率（圆形核），斜角自然变淡，不再出现方块疙瘩；
                        //   · 最后 HighQualityBicubic 缩回原尺寸 → 边缘是抗锯齿的软边。
                        bool[,] op = new bool[W, H];
                        for (int y = 0; y < H; y++)
                            for (int x = 0; x < W; x++)
                                op[x, y] = outB.GetPixel(x, y).A >= 16;
                    
                        const int SS = 4;
                        int BW = W * SS, BH = H * SS;
                        double dMax = SS * 1.35;                 // 描边宽度 ≈1.35px（按最终尺寸算）
                        using (var big = new Bitmap(BW, BH, PixelFormat.Format32bppArgb))
                        {
                            using (var gb = Graphics.FromImage(big))
                            {
                                gb.Clear(Color.Transparent);
                                using (var brBlack = new SolidBrush(Color.FromArgb(255, 0, 0, 0)))
                                {
                                    for (int y = 0; y < H; y++)
                                        for (int x = 0; x < W; x++)
                                            if (op[x, y]) gb.FillRectangle(brBlack, x * SS, y * SS, SS, SS);
                                }
                            }
                            for (int by = 0; by < BH; by++)
                            {
                                for (int bx = 0; bx < BW; bx++)
                                {
                                    if (big.GetPixel(bx, by).A != 0) continue;
                                    int mx = bx / SS, my = by / SS;
                                    double best = 1e9;
                                    for (int dy = -1; dy <= 1; dy++)
                                    {
                                        for (int dx = -1; dx <= 1; dx++)
                                        {
                                            int nx = mx + dx, ny = my + dy;
                                            if (nx < 0 || ny < 0 || nx >= W || ny >= H || !op[nx, ny]) continue;
                                            double cx = nx * SS + SS / 2.0, cy = ny * SS + SS / 2.0;
                                            double ddx = bx + 0.5 - cx, ddy = by + 0.5 - cy;
                                            double d = Math.Sqrt(ddx * ddx + ddy * ddy);
                                            if (d < best) best = d;
                                        }
                                    }
                                    if (best > dMax) continue;
                                    int aa = (int)Math.Round(215.0 * (1.0 - best / dMax));
                                    if (aa < 8) continue;
                                    big.SetPixel(bx, by, Color.FromArgb(aa, 255, 255, 255));
                                }
                            }
                            using (var g2 = Graphics.FromImage(outB))
                            {
                                g2.Clear(Color.Transparent);
                                g2.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBicubic;
                                g2.PixelOffsetMode = System.Drawing.Drawing2D.PixelOffsetMode.HighQuality;
                                g2.DrawImage(big, new Rectangle(0, 0, W, H), 0, 0, BW, BH, System.Drawing.GraphicsUnit.Pixel);
                            }
                        }
                    }
                    using (var ms = new MemoryStream())
                    {
                        outB.Save(ms, ImageFormat.Png);
                        return Convert.ToBase64String(ms.ToArray());
                    }
                }
            }
        }
        catch { return ""; }
    }

    static IntPtr cmCursor = IntPtr.Zero;
    static int cmW = 0, cmH = 0, cmHx = 0, cmHy = 0;
    static void CursorMetrics(IntPtr h, out int w, out int ht, out int hx, out int hy)
    {
        w = 32; ht = 32; hx = 0; hy = 0;
        try
        {
            if (h != IntPtr.Zero && h != cmCursor)
            {
                ICONINFO ii;
                if (GetIconInfo(h, out ii))
                {
                    IntPtr bmp = ii.hbmColor != IntPtr.Zero ? ii.hbmColor : ii.hbmMask;
                    BITMAP bm;
                    if (bmp != IntPtr.Zero && GetObject(bmp, Marshal.SizeOf(typeof(BITMAP)), out bm) != 0)
                    {
                        cmW = Math.Abs(bm.bmWidth);
                        cmH = Math.Abs(bm.bmHeight) / (ii.hbmColor == IntPtr.Zero ? 2 : 1);
                        cmHx = ii.xHotspot; cmHy = ii.yHotspot; cmCursor = h;
                    }
                    if (ii.hbmColor != IntPtr.Zero) DeleteObject(ii.hbmColor);
                    if (ii.hbmMask != IntPtr.Zero) DeleteObject(ii.hbmMask);
                }
            }
            if (cmW > 0) w = cmW;
            if (cmH > 0) ht = cmH;
            hx = cmHx; hy = cmHy;
        }
        catch { }
    }
    [DllImport("user32.dll")] static extern IntPtr LoadCursor(IntPtr hInstance, IntPtr lpCursorName);

    // IDC_* 资源 id（winuser.h）。顺序必须和 IDC_NAMES 一一对应。
    static readonly int[] IDC_IDS = {
        32512, 32513, 32649, 32514, 32650, 32515,
        32642, 32643, 32644, 32645, 32646, 32648, 32651, 32516
    };
    static readonly string[] IDC_NAMES = {
        "arrow", "ibeam", "hand", "wait", "progress", "cross",
        "sizenwse", "sizenesw", "sizewe", "sizens", "sizeall", "no", "help", "uparrow"
    };
    static IntPtr[] idcHandles = null;

    static string CursorShapeId(IntPtr h)
    {
        if (h == IntPtr.Zero) return "arrow";
        try
        {
            if (idcHandles == null)
            {
                idcHandles = new IntPtr[IDC_IDS.Length];
                for (int i = 0; i < IDC_IDS.Length; i++)
                {
                    try { idcHandles[i] = LoadCursor(IntPtr.Zero, new IntPtr(IDC_IDS[i])); }
                    catch { idcHandles[i] = IntPtr.Zero; }
                }
            }
            for (int i = 0; i < idcHandles.Length; i++)
                if (idcHandles[i] != IntPtr.Zero && idcHandles[i] == h) return IDC_NAMES[i];
        }
        catch { }
        return "arrow";
    }

    // 进程必须声明 per-monitor-DPI 感知：否则在 150% 缩放的屏幕上，SetCursorPos/GetCursorPos 用的是
    // 被系统虚拟化过的"逻辑像素"，与 capture.exe 抓到的物理像素差一个缩放倍数（点哪偏哪）。
    [DllImport("user32.dll", SetLastError = true)] static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    static void EnableDpiAwareness()
    {
        // -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2
        try { if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return; } catch { }
        try { SetProcessDPIAware(); } catch { }
    }

    // 2026-11-22 深夜：光标专用管道（只写）。为什么单开一条：
    // .NET 用 PipeOptions.None 建的同步命名管道，**不能让一个线程阻塞读、另一个线程同时写**
    // （实测第一条写就报「管道已中断」）。单开一条只写管道既绕开这个限制，也让光标流不占命令通道。
    // 2026-11-22 深夜（实测）：推送里带 PNG 会踩到「动画光标」——进度圈每帧换句柄，
    // 每帧重新编码 PNG，吞吐被拖到 60Hz 且 CPU 15%。推送只发坐标/形状，图由命令通道按需取。
    static string CursorPosJson()
    {
        POINT p; GetCursorPos(out p);
        int vis = 1;
        string cs = "arrow";
        CURSORINFO ci = new CURSORINFO();
        ci.cbSize = Marshal.SizeOf(typeof(CURSORINFO));
        if (GetCursorInfo(ref ci))
        {
            vis = (ci.flags & CURSOR_SHOWING) != 0 ? 1 : 0;
            cs = CursorShapeId(ci.hCursor);
            p.x = ci.ptScreenPos.x;
            p.y = ci.ptScreenPos.y;
        }
        return "{\"cx\":" + p.x + ",\"cy\":" + p.y + ",\"cs\":\"" + cs + "\",\"vis\":" + vis + "}";
    }

    // 2026-11-22 深夜：默认系统定时器精度 15.6ms，Thread.Sleep(4) 实际睡 ~15ms（实测只有 64Hz）。
    // timeBeginPeriod(1) 把精度提到 1ms，推送才能真的跑到 ~250Hz。
    [DllImport("winmm.dll")] static extern uint timeBeginPeriod(uint ms);
    static void CursorServe(string pipeName)
    {
        try { timeBeginPeriod(1); } catch { }
        CursorServeInner(pipeName);
    }
    static void CursorServeInner(string pipeName)
    {
        int pushMs = CursorPushMs();
        if (pushMs <= 0) { Log("cursor push disabled (PA_CURSOR_PUSH_MS=0)"); return; }
        Log("cursor pipe start name=" + pipeName + " ms=" + pushMs);
        while (true)
        {
            NamedPipeServerStream s = null;
            try
            {
                var ps = new PipeSecurity();
                ps.AddAccessRule(new PipeAccessRule(
                    new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                    PipeAccessRights.FullControl, AccessControlType.Allow));
                s = new NamedPipeServerStream(pipeName, PipeDirection.Out, 1,
                    PipeTransmissionMode.Byte, PipeOptions.None, 0, 4096, ps);
                s.WaitForConnection();
                Log("cursor pipe client connected");
                var writer = new StreamWriter(s, new UTF8Encoding(false));
                writer.AutoFlush = true;
                bool first = true;
                while (s.IsConnected)
                {
                    try
                    {
                        string cj = CursorPosJson();
                        if (first) { Log("cursor first len=" + cj.Length); first = false; }
                        writer.WriteLine(cj);
                        writer.Flush();
                    }
                    catch (Exception we) { Log("cursor write error: " + we.Message); break; }
                    Thread.Sleep(pushMs);
                }
            }
            catch (Exception e) { Log("cursor pipe error: " + e.Message); }
            finally { try { if (s != null) s.Dispose(); } catch { } }
            Thread.Sleep(300);
        }
    }

    static void Serve(string pipeName)
    {
        while (true)
        {
            NamedPipeServerStream s = null;
            try
            {
                // 以管理员权限运行时（High 完整性），默认管道的 DACL 会把普通权限的服务端挡在外面，
                // 报 EPERM。这里显式给 Everyone 完全访问，让 Medium 的 screen-server.mjs 也能连。
                var ps = new PipeSecurity();
                ps.AddAccessRule(new PipeAccessRule(
                    new SecurityIdentifier(WellKnownSidType.WorldSid, null),
                    PipeAccessRights.FullControl, AccessControlType.Allow));
                s = new NamedPipeServerStream(pipeName, PipeDirection.InOut, 1,
                    PipeTransmissionMode.Byte, PipeOptions.None, 4096, 4096, ps);
                s.WaitForConnection();
                Log("pipe client connected");
                var reader = new StreamReader(s, Encoding.UTF8);
                var writer = new StreamWriter(s, new UTF8Encoding(false));
                writer.AutoFlush = true;
                var reply = new Reply(writer);
                // 2026-11-22 深夜（实测：同步管道不支持并发读写，第一条推送就「管道已中断」）：
                // 光标推送改到**独立的只写管道**（pipeName + "-cursor"），见 CursorServe()。
                string line;
                while ((line = reader.ReadLine()) != null)
                {
                    if (line.IndexOf("\"cursor\"") < 0) Log("line: " + line);   // 光标轮询太频繁，不记日志
                    try { Handle(line.Trim(), reply); } catch (Exception he) { Log("handle error: " + he.Message); }
                }
            }
            catch (Exception e) { Log("pipe error: " + e.Message); }
            finally { try { if (s != null) s.Dispose(); } catch { } }
            Thread.Sleep(200);
        }
    }

    static void Main(string[] args)
    {
        EnableDpiAwareness();
        string pipeName = args.Length > 0 ? args[0] : "pa-input";
        logFile = args.Length > 1 ? args[1] : Path.Combine(Path.GetTempPath(), "pa-input.log");
        Log("input service start pipe=" + pipeName + " integrity=" + IntegrityLevel());
        var ct = new Thread(delegate () { CursorServe(pipeName + "-cursor"); });
        ct.IsBackground = true;
        ct.Start();
        Serve(pipeName);
    }
}
