# lid-switch.ps1 —— 合盖/关屏时把桌面切到虚拟显示器，开盖恢复（为"合盖采屏"用）。
#
# 为什么需要它（2026-11-26 定案）：
#   笔记本合盖后内屏断电，DXGI 桌面复制在"屏关着"时会 access denied、甚至挂住，
#   轻屏就采不到画面（实测记录见 screen-server.mjs 的 wakeDisplay/真息屏两段注释）。
#   唯一稳定的办法是让桌面留在一个"仍然活跃"的输出上 —— UU/GameViewer 就是装了
#   虚拟显示器（GameViewer Virtual Display Adapter 3840x2160@144）来承接桌面。
#   本脚本不装任何驱动，只做两件事：
#     ① 找出机器上已经存在的虚拟屏（MuMu / GameViewer / Parsec / Idd* / 假负载 / SudoVDA）
#     ② 合盖（或内屏消失）时把它设为主屏，桌面迁过去；开盖恢复原主屏
#   采集端 capture.exe 看到主屏变化会重建 DXGI（见 capture.cs 2026-11-26 那一段）。
#
# 关键设计（为什么这样才稳）：
#   · 触发不只看合盖事件，还看"原主屏是否还在"：不同机器合盖后内屏有时仍报 attached
#     （只是 display off），这时合盖事件是唯一信号；有的机器直接 detach，拓扑信号更早。
#     两个信号任一命中都切，切完幂等，重复触发不发第二次切换。
#   · 没找到虚拟屏 = 什么都不做（fail-open）：不能因为"切不过去"把用户桌面弄黑。
#   · 切换失败只记日志 + 30 秒冷却，不狂刷 ChangeDisplaySettingsEx（那会让人看着闪）。
#   · 状态落盘（lid-switch.state.json）：脚本重启也知道"现在是不是 engaged、原主屏是谁"。
#
# 用法（手动 / screen-server / 计划任务都可以拉起）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-switch.ps1 -Action list
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-switch.ps1 -Action engage     # 手动切（测试）
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-switch.ps1 -Action restore    # 手动恢复
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-switch.ps1 -Action status
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-switch.ps1 -Action watch      # 常驻
#       -VirtMatch 'MuMu|GameViewer|Virtual|Idd|Parsec|SudoVDA'   虚拟屏描述匹配（正则）
#       -VirtDevice '\\.\DISPLAY5'                                直接指定虚拟屏（优先于匹配）
#       -PollMs 1500                                              轮询间隔
#       -Quiet                                                    少打印
#
# 输出：list/engage/restore/status 最后一行是一行 JSON；watch 常驻直到被杀。
# 编码：UTF-8 with BOM（PS 5.1）。
param(
    [ValidateSet('list', 'engage', 'restore', 'status', 'watch', 'install', 'uninstall')]
    [string]$Action = 'list',
    [string]$VirtMatch = 'MuMu|GameViewer|Virtual|Idd|Parsec|SudoVDA|Dummy',
    [string]$VirtDevice = '',
    [int]$PollMs = 1500,
    [switch]$Quiet
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$stateFile = Join-Path $here 'lid-switch.state.json'
$logFile = Join-Path $here 'lid-switch.log'

function Say([string]$m) {
    if (-not $Quiet) { Write-Host $m }
    try {
        $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $m
        [System.IO.File]::AppendAllText($logFile, $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

# ---------------------------------------------------------------- 原生：枚举显示器 + 设主屏
if (-not ('LidSwitcher' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Threading;

public static class LidSwitcher
{
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DISPLAY_DEVICE
    {
        public int cb;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string DeviceName;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceString;
        public int StateFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceID;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string DeviceKey;
    }

    // DEVMODE：dmPosition 与 dmDisplayOrientation/dmDisplayFixedOutput 共用 16 字节，
    // 这里按各自展开写（4 个 int = 16 字节），与 user32 的布局一致。
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct DEVMODE
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmDeviceName;
        public short dmSpecVersion;
        public short dmDriverVersion;
        public short dmSize;
        public short dmDriverExtra;
        public int dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public int dmDisplayOrientation;
        public int dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string dmFormName;
        public short dmLogPixels;
        public int dmBitsPerPel;
        public int dmPelsWidth;
        public int dmPelsHeight;
        public int dmDisplayFlags;
        public int dmDisplayFrequency;
        public int dmICMMethod;
        public int dmICMIntent;
        public int dmMediaType;
        public int dmDitherType;
        public int dmReserved1;
        public int dmReserved2;
        public int dmPanningWidth;
        public int dmPanningHeight;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool EnumDisplayDevices(string lpDevice, uint iDevNum, ref DISPLAY_DEVICE lpDisplayDevice, uint dwFlags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern bool EnumDisplaySettings(string deviceName, int modeNum, ref DEVMODE devMode);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    public static extern int ChangeDisplaySettingsEx(string deviceName, ref DEVMODE devMode, IntPtr hwnd, uint flags, IntPtr lParam);

    public const int ENUM_CURRENT_SETTINGS = -1;
    public const uint DISPLAY_DEVICE_ATTACHED_TO_DESKTOP = 1;
    public const uint DISPLAY_DEVICE_PRIMARY_DEVICE = 4;
    public const uint DISPLAY_DEVICE_MIRRORING_DRIVER = 8;
    public const int DM_POSITION = 0x00000020;
    public const int DM_PELSWIDTH = 0x00080000;
    public const int DM_PELSHEIGHT = 0x00100000;
    public const int DM_BITSPERPEL = 0x00040000;
    public const int DM_DISPLAYFREQUENCY = 0x00400000;
    public const uint CDS_UPDATEREGISTRY = 0x00000001;
    public const uint CDS_SET_PRIMARY = 0x00000010;
    public const uint CDS_NORESET = 0x10000000;
    public const int DISP_CHANGE_SUCCESSFUL = 0;

    public class DisplayInfo
    {
        public string name;
        public string desc;
        public int w;
        public int h;
        public int x;
        public int y;
        public int hz;
        public bool attached;
        public bool primary;
        public bool mirror;
        public override string ToString()
        {
            return name + " | " + desc + " | " + w + "x" + h + "@" + hz + " at " + x + "," + y
                + (attached ? "" : " (not attached)") + (primary ? " [PRIMARY]" : "") + (mirror ? " [MIRROR]" : "");
        }
    }

    public static DisplayInfo[] List()
    {
        var outp = new System.Collections.Generic.List<DisplayInfo>();
        for (uint i = 0; i < 16; i++)
        {
            var dd = new DISPLAY_DEVICE();
            dd.cb = Marshal.SizeOf(typeof(DISPLAY_DEVICE));
            if (!EnumDisplayDevices(null, i, ref dd, 0)) break;
            var info = new DisplayInfo();
            info.name = dd.DeviceName;
            info.desc = dd.DeviceString;
            info.attached = (dd.StateFlags & DISPLAY_DEVICE_ATTACHED_TO_DESKTOP) != 0;
            info.primary = (dd.StateFlags & DISPLAY_DEVICE_PRIMARY_DEVICE) != 0;
            info.mirror = (dd.StateFlags & DISPLAY_DEVICE_MIRRORING_DRIVER) != 0;
            var dm = new DEVMODE();
            dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
            if (EnumDisplaySettings(dd.DeviceName, ENUM_CURRENT_SETTINGS, ref dm))
            {
                info.w = dm.dmPelsWidth;
                info.h = dm.dmPelsHeight;
                info.x = dm.dmPositionX;
                info.y = dm.dmPositionY;
                info.hz = dm.dmDisplayFrequency;
            }
            outp.Add(info);
        }
        return outp.ToArray();
    }

    static int Apply(string dev, int x, int y, int w, int h, int hz, bool setPrimary)
    {
        var dm = new DEVMODE();
        dm.dmSize = (short)Marshal.SizeOf(typeof(DEVMODE));
        dm.dmFields = DM_POSITION | DM_PELSWIDTH | DM_PELSHEIGHT;
        dm.dmPositionX = x;
        dm.dmPositionY = y;
        dm.dmPelsWidth = w;
        dm.dmPelsHeight = h;
        if (hz > 1) { dm.dmFields |= DM_DISPLAYFREQUENCY; dm.dmDisplayFrequency = hz; }
        uint flags = CDS_UPDATEREGISTRY;
        if (setPrimary) flags |= CDS_SET_PRIMARY;
        return ChangeDisplaySettingsEx(dev, ref dm, IntPtr.Zero, flags, IntPtr.Zero);
    }

    // 把 dev 设成主屏（桌面原点 0,0），其余显示器随后由调用方重排。
    public static int SetPrimary(string dev, int x, int y, int w, int h, int hz)
    {
        return Apply(dev, x, y, w, h, hz, true);
    }

    // 把 dev 移到 (x,y)，分辨率/刷新率保持不变。
    public static int MoveTo(string dev, int x, int y, int w, int h, int hz)
    {
        return Apply(dev, x, y, w, h, hz, false);
    }

    // ------------------------------------------------------------ 合盖 / 显示开关事件
    // message-only window + RegisterPowerSettingNotification。状态放 static volatile，
    // PowerShell 主循环轮询 —— 比在 C# 里回调 PS 简单，也不会因为回调异常拖死消息泵。
    public static volatile int LidClosed = -1;       // -1 未知 / 0 打开 / 1 合上
    public static volatile int DisplayOn = -1;       // -1 未知 / 0 关 / 1 开 / 2 变暗
    public static volatile int Events = 0;           // 收到的电源设置事件数（诊断用）
    static IntPtr s_hwnd = IntPtr.Zero;
    static bool s_started = false;

    delegate IntPtr WndProcDelegate(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    static WndProcDelegate s_proc = WndProcImpl;

    [StructLayout(LayoutKind.Sequential)]
    public struct WNDCLASSEX
    {
        public uint cbSize;
        public uint style;
        public IntPtr lpfnWndProc;
        public int cbClsExtra;
        public int cbWndExtra;
        public IntPtr hInstance;
        public IntPtr hIcon;
        public IntPtr hCursor;
        public IntPtr hbrBackground;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpszMenuName;
        [MarshalAs(UnmanagedType.LPWStr)] public string lpszClassName;
        public IntPtr hIconSm;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
    }

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern ushort RegisterClassEx(ref WNDCLASSEX lpwcx);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(uint dwExStyle, string lpClassName, string lpWindowName, uint dwStyle,
        int x, int y, int nWidth, int nHeight, IntPtr hWndParent, IntPtr hMenu, IntPtr hInstance, IntPtr lpParam);
    [DllImport("user32.dll")]
    static extern IntPtr DefWindowProc(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern int GetMessage(out MSG lpMsg, IntPtr hWnd, uint wMsgFilterMin, uint wMsgFilterMax);
    [DllImport("user32.dll")]
    static extern bool TranslateMessage(ref MSG lpMsg);
    [DllImport("user32.dll")]
    static extern IntPtr DispatchMessage(ref MSG lpMsg);
    [DllImport("user32.dll", SetLastError = true)]
    static extern IntPtr RegisterPowerSettingNotification(IntPtr hRecipient, ref Guid powerSettingGuid, uint flags);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr GetModuleHandle(string lpModuleName);

    static readonly Guid GUID_LID_SWITCH = new Guid("ba3e0f4d-b817-4094-a2d1-d56379e6a0f3");
    static readonly Guid GUID_CONSOLE_DISPLAY = new Guid("6fe69556-704a-47a0-8f24-c28d936fda47");
    const uint WM_POWERBROADCAST = 0x0218;
    const uint PBT_POWERSETTINGCHANGE = 0x8013;
    static readonly IntPtr HWND_MESSAGE = new IntPtr(-3);

    public static bool StartWatch()
    {
        if (s_started) return true;
        try
        {
            var wc = new WNDCLASSEX();
            wc.cbSize = (uint)Marshal.SizeOf(typeof(WNDCLASSEX));
            wc.lpfnWndProc = Marshal.GetFunctionPointerForDelegate(s_proc);
            wc.hInstance = GetModuleHandle(null);
            wc.lpszClassName = "LightScreenLidSwitchWnd";
            ushort atom = RegisterClassEx(ref wc);
            if (atom == 0 && Marshal.GetLastWin32Error() != 1410) { return false; }   // 1410 = class already exists
            s_hwnd = CreateWindowEx(0, "LightScreenLidSwitchWnd", "", 0, 0, 0, 0, 0, HWND_MESSAGE, IntPtr.Zero, wc.hInstance, IntPtr.Zero);
            if (s_hwnd == IntPtr.Zero) return false;
            var g1 = GUID_LID_SWITCH;
            var g2 = GUID_CONSOLE_DISPLAY;
            RegisterPowerSettingNotification(s_hwnd, ref g1, 0);
            RegisterPowerSettingNotification(s_hwnd, ref g2, 0);
            var t = new Thread(Pump);
            t.IsBackground = true;
            t.Start();
            s_started = true;
            return true;
        }
        catch { return false; }
    }

    static void Pump()
    {
        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0)
        {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }

    static IntPtr WndProcImpl(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam)
    {
        if (msg == WM_POWERBROADCAST && wParam.ToInt64() == (long)PBT_POWERSETTINGCHANGE && lParam != IntPtr.Zero)
        {
            try
            {
                Guid g = (Guid)Marshal.PtrToStructure(lParam, typeof(Guid));
                int data = Marshal.ReadInt32(lParam, 20);   // POWERBROADCAST_SETTING: GUID(16) + DataLength(4) + Data
                Events++;
                if (g == GUID_LID_SWITCH) LidClosed = (data != 0) ? 1 : 0;
                else if (g == GUID_CONSOLE_DISPLAY) DisplayOn = data;
            }
            catch { }
        }
        return DefWindowProc(hWnd, msg, wParam, lParam);
    }
}
'@ -ErrorAction Stop
}

# ---------------------------------------------------------------- 状态文件
function Read-State {
    if (-not (Test-Path -LiteralPath $stateFile)) { return $null }
    try { return Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
}
function Write-State($obj) {
    try {
        [System.IO.File]::WriteAllText($stateFile, ($obj | ConvertTo-Json -Compress),
            (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}

function Get-Displays {
    return @([LidSwitcher]::List())
}

# 原主屏（内屏）识别：优先用状态文件里记的名字；没有就取"当前主屏且不是虚拟屏"的那个。
function Find-OrigPrimary($displays) {
    $d = @($displays)
    $st = Read-State
    if ($st -and $st.origPrimary) {
        $hit = $d | Where-Object { $_.name -eq $st.origPrimary -and $_.attached }
        if ($hit) { return $hit }
    }
    $p = $d | Where-Object { $_.attached -and $_.primary -and -not ($_.desc -match $VirtMatch) }
    if ($p) { return $p }
    return $null
}

function Find-Virtual($displays) {
    $d = @($displays)
    if ($VirtDevice) {
        $hit = $d | Where-Object { $_.name -eq $VirtDevice -and $_.attached }
        if ($hit) { return $hit }
        return $null
    }
    # 2026-11-26：**虚拟屏自己就是主屏**也算找到了。UU/GameViewer 合盖时会自动把桌面切到
    # 它的虚拟屏（实测主屏 DISPLAY1 -> DISPLAY15 GameViewer 2354x1080@144），这时按旧逻辑
    # "排除 primary" 会报"未找到虚拟屏"。镜像输出（mirror）仍然排除。
    return ($d | Where-Object { $_.attached -and -not $_.mirror -and ($_.desc -match $VirtMatch) } | Select-Object -First 1)
}

function Format-Displays($displays) {
    $i = 0
    foreach ($x in @($displays)) {
        Say ('  [' + $i + '] ' + $x.ToString())
        $i++
    }
}

# 切到虚拟屏主屏：先设虚拟屏 (0,0) 主屏，再把原主屏挪到虚拟屏右侧，避免两个屏坐标重叠。
function Invoke-Engage {
    $displays = Get-Displays
    $virt = Find-Virtual $displays
    if (-not $virt) {
        Say 'engage 跳过：没有找到已启用的虚拟屏（先用 UU/MuMu 的虚拟屏或插假负载，再跑 -Action list 看名字）'
        return [pscustomobject]@{ ok = $false; reason = 'no-virtual-display' }
    }
    $curPrimary = $displays | Where-Object { $_.attached -and $_.primary } | Select-Object -First 1
    if ($curPrimary -and $curPrimary.name -eq $virt.name) {
        Say ('engage 幂等：主屏已经是 ' + $virt.name)
        # 2026-11-26：还是要把 engaged 落盘 —— 否则 watch 重启后会以为"没切过"，
        # 开盖时不会走恢复分支（UU 的驱动自己会切回去，但我们不能靠别人）。
        $st0 = Read-State
        if (-not $st0 -or -not $st0.engaged -or $st0.target -ne $virt.name) {
            Write-State ([pscustomobject]@{
                engaged = $true
                origPrimary = $(if ($st0 -and $st0.origPrimary) { $st0.origPrimary } else { '' })
                target = $virt.name
                at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
            })
        }
        return [pscustomobject]@{ ok = $true; reason = 'already' }
    }
    $orig = Find-OrigPrimary $displays
    if (-not $orig) { $orig = $curPrimary }
    $code = [LidSwitcher]::SetPrimary($virt.name, 0, 0, $virt.w, $virt.h, $virt.hz)
    if ($code -ne [LidSwitcher]::DISP_CHANGE_SUCCESSFUL) {
        Say ('engage 失败：SetPrimary ' + $virt.name + ' 返回 ' + $code)
        return [pscustomobject]@{ ok = $false; reason = ('SetPrimary rc=' + $code) }
    }
    Say ('engage 成功：主屏 -> ' + $virt.name + ' (' + $virt.w + 'x' + $virt.h + ')')
    if ($orig -and $orig.name -ne $virt.name) {
        $code2 = [LidSwitcher]::MoveTo($orig.name, $virt.w, 0, $orig.w, $orig.h, $orig.hz)
        Say ('  原主屏 ' + $orig.name + ' 挪到 ' + $virt.w + ',0 （rc=' + $code2 + '）')
    }
    Write-State ([pscustomobject]@{ engaged = $true; origPrimary = $(if ($orig) { $orig.name } else { '' }); target = $virt.name; at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') })
    return [pscustomobject]@{ ok = $true; reason = 'engaged'; target = $virt.name }
}

function Invoke-Restore {
    $st = Read-State
    if (-not $st -or -not $st.engaged) {
        Say 'restore 跳过：状态里不是 engaged'
        return [pscustomobject]@{ ok = $true; reason = 'not-engaged' }
    }
    $displays = Get-Displays
    $orig = $null
    if ($st.origPrimary) { $orig = $displays | Where-Object { $_.name -eq $st.origPrimary -and $_.attached } | Select-Object -First 1 }
    if (-not $orig) {
        $orig = $displays | Where-Object { $_.attached -and -not $_.primary -and -not ($_.desc -match $VirtMatch) } | Select-Object -First 1
    }
    if (-not $orig) {
        Say 'restore 跳过：原主屏不在（可能刚开盖还没枚举到），下一轮再试'
        return [pscustomobject]@{ ok = $false; reason = 'orig-not-found' }
    }
    $code = [LidSwitcher]::SetPrimary($orig.name, 0, 0, $orig.w, $orig.h, $orig.hz)
    if ($code -ne [LidSwitcher]::DISP_CHANGE_SUCCESSFUL) {
        Say ('restore 失败：SetPrimary ' + $orig.name + ' 返回 ' + $code)
        return [pscustomobject]@{ ok = $false; reason = ('SetPrimary rc=' + $code) }
    }
    Say ('restore 成功：主屏 -> ' + $orig.name + ' (' + $orig.w + 'x' + $orig.h + ')')
    if ($st.target) {
        $virt = $displays | Where-Object { $_.name -eq $st.target -and $_.attached } | Select-Object -First 1
        if ($virt) {
            $code2 = [LidSwitcher]::MoveTo($virt.name, $orig.w, 0, $virt.w, $virt.h, $virt.hz)
            Say ('  虚拟屏 ' + $virt.name + ' 挪到 ' + $orig.w + ',0 （rc=' + $code2 + '）')
        }
    }
    Write-State ([pscustomobject]@{ engaged = $false; origPrimary = $orig.name; target = ''; at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') })
    return [pscustomobject]@{ ok = $true; reason = 'restored' }
}

# ---------------------------------------------------------------- 主入口
switch ($Action) {
    'list' {
        $d = Get-Displays
        Say ('显示器 ' + @($d).Count + ' 个（主屏 = ' + (($d | Where-Object { $_.primary } | Select-Object -First 1).name) + '）：')
        Format-Displays $d
        $virt = Find-Virtual $d
        Say ('虚拟屏：' + $(if ($virt) { $virt.ToString() } else { '未找到（匹配 ' + $VirtMatch + '）' }))
        $d | ForEach-Object { $_.ToString() } | ConvertTo-Json -Compress
    }
    'engage' {
        $r = Invoke-Engage
        $r | ConvertTo-Json -Compress
    }
    'restore' {
        $r = Invoke-Restore
        $r | ConvertTo-Json -Compress
    }
    'status' {
        $st = Read-State
        $d = Get-Displays
        $p = $d | Where-Object { $_.attached -and $_.primary } | Select-Object -First 1
        $v = Find-Virtual $d
        Say ('主屏=' + $(if ($p) { $p.name } else { '?' }) + ' 虚拟屏=' + $(if ($v) { $v.name } else { '-' }) + ' 状态=' + $(if ($st -and $st.engaged) { 'engaged' } else { 'idle' }))
        [pscustomobject]@{
            engaged = [bool]($st -and $st.engaged)
            primary = $(if ($p) { $p.name } else { '' })
            virtual = $(if ($v) { $v.name } else { '' })
            origPrimary = $(if ($st) { $st.origPrimary } else { '' })
            lidClosed = [LidSwitcher]::LidClosed
            displayOn = [LidSwitcher]::DisplayOn
        } | ConvertTo-Json -Compress
    }
    'watch' {
        $ok = [LidSwitcher]::StartWatch()
        Say ('watch 启动：合盖事件注册=' + $ok + '，轮询 ' + $PollMs + 'ms，虚拟屏匹配=' + $VirtMatch)
        if (-not $ok) { Say '  警告：合盖事件没注册上（不影响拓扑兜底，但只能靠"内屏消失"触发）' }
        $lastLog = ''
        $failUntil = [datetime]::MinValue
        $lastEvt = [LidSwitcher]::Events
        $lastLidAt = [datetime]::MinValue
        while ($true) {
            try {
                # 2026-11-26【关键设计】方向只看"显示开关 + 拓扑"，不依赖合盖事件的 1/0 语义：
                #   · 合盖和"关屏超时/手动关屏"都会让 DisplayOn 变 0，但只有合盖会发 lid 事件；
                #     所以"合盖"的判据 = 收到过 lid 事件 且 显示已关闭。超时关屏没有 lid 事件，
                #     就不会把用户桌面偷偷切到虚拟屏（这是本机 VIDEOIDLE=1 分钟时最容易踩的坑）。
                #   · 方向：显示关 + 合盖 = 切虚拟屏；显示开 + 原主屏回来 = 恢复。
                $nowEvt = [LidSwitcher]::Events
                if ($nowEvt -ne $lastEvt) { $lastEvt = $nowEvt; $lastLidAt = [datetime]::Now }
                $lidRecent = ($lastLidAt -ne [datetime]::MinValue) -and (([datetime]::Now - $lastLidAt).TotalSeconds -lt 15)

                $d = Get-Displays
                $p = $d | Where-Object { $_.attached -and $_.primary } | Select-Object -First 1
                $virt = Find-Virtual $d
                $st = Read-State
                $engaged = [bool]($st -and $st.engaged)
                $orig = $null
                if ($st -and $st.origPrimary) { $orig = $d | Where-Object { $_.name -eq $st.origPrimary -and $_.attached } | Select-Object -First 1 }
                $disp = [LidSwitcher]::DisplayOn

                # 原主屏物理消失（detach）也是"该切"的信号，跟合盖事件互相兜底
                $origGone = $false
                if ($st -and $st.origPrimary) {
                    $origGone = -not ($d | Where-Object { $_.name -eq $st.origPrimary -and $_.attached })
                }
                $wantEngage = ($lidRecent -and ($disp -eq 0)) -or $origGone
                # 恢复只在"显示已开 + 原主屏回来"时做，避免合盖期间又被恢复回去
                $wantRestore = $engaged -and (-not $wantEngage) -and $orig -and (($disp -eq 1) -or ($disp -eq 2))

                $now = [datetime]::Now
                if ($wantEngage -and -not $engaged -and $now -gt $failUntil) {
                    if ($virt) {
                        $r = Invoke-Engage
                        if (-not $r.ok) { $failUntil = $now.AddSeconds(30) }
                    } else {
                        $msg = 'watch：想切虚拟屏但没找到（lid事件=' + $lidRecent + ' disp=' + $disp + ' primary=' + $(if ($p) { $p.name } else { '?' }) + '）'
                        if ($msg -ne $lastLog) { Say $msg; $lastLog = $msg }
                    }
                }
                elseif ($wantRestore -and $now -gt $failUntil) {
                    $r = Invoke-Restore
                    if (-not $r.ok -and $r.reason -ne 'orig-not-found') { $failUntil = $now.AddSeconds(30) }
                }
            } catch {
                Say ('watch 异常：' + $_.Exception.Message)
            }
            Start-Sleep -Milliseconds $PollMs
        }
    }
    'install' {
        # 注册"登录时常驻"的计划任务（当前用户身份：ChangeDisplaySettingsEx 只能改自己的桌面会话）。
        # 不需要管理员；电源事件/显示设置都是用户会话里的东西。
        $taskName = 'LightScreen LidSwitch'
        $argLine = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Action watch -Quiet'
        try {
            $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argLine
            $trg = New-ScheduledTaskTrigger -AtLogOn
            $set = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
                -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) `
                -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
            $prn = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
            Register-ScheduledTask -TaskName $taskName -Action $act -Trigger $trg -Settings $set -Principal $prn -Force -ErrorAction Stop | Out-Null
            Say ('install 成功：计划任务「' + $taskName + '」已注册（下次登录自动常驻；现在想立即生效就跑 -Action watch）')
            [pscustomobject]@{ ok = $true; task = $taskName } | ConvertTo-Json -Compress
        } catch {
            Say ('install 失败：' + $_.Exception.Message)
            Say '  替代办法（二选一）：'
            Say '    ① 以管理员身份打开 PowerShell，重跑同一条 -Action install 命令'
            Say '    ② 把这条命令放进启动文件夹的快捷方式（不需要管理员）：'
            Say ('       powershell.exe -NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Action watch -Quiet')
            [pscustomobject]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        }
    }
    'uninstall' {
        $taskName = 'LightScreen LidSwitch'
        try {
            $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
            if ($t) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop }
            Say 'uninstall：计划任务已删除（正在跑的 watch 进程不受影响，需要时手动结束）'
            [pscustomobject]@{ ok = $true } | ConvertTo-Json -Compress
        } catch {
            Say ('uninstall 失败：' + $_.Exception.Message)
            [pscustomobject]@{ ok = $false; error = $_.Exception.Message } | ConvertTo-Json -Compress
        }
    }
}
