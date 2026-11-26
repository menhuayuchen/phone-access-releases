# cover-mode.ps1 —— 合盖常在线模式（合盖不睡、屏幕背光 0、可采屏）
#
# 解决什么（2026-11-26 实测，Legion R7000P ADR10）：
#   · 联想把 LIDACTION（合盖动作）从电源方案里摘了，注册表是 0 但 Windows 认为"设置不存在"
#     → 合盖回退默认=睡眠（事件日志：睡眠原因 "Button or Lid"，30~40 秒后被 USB 唤醒，反复睡醒）。
#   · 本脚本配合 `lid-power-fix.ps1 -DisableLid`（禁用 ACPI 盖子设备，一次性、需管理员）：
#     系统收不到合盖事件 → 不睡眠、不关屏；内屏保持 attached，DXGI 桌面复制照常可用。
#   · 但屏幕会在盖子里发光，所以本脚本把背光压到 0 并持续保持；同时阻止系统空闲关屏/睡眠。
#   · **不需要虚拟屏**：内屏背光 0 时显示通路还活着（实测背光 0 抓帧 OK），直接采内屏。
#
# 伤害与前提（务必看）：
#   · 合盖运行 = 键盘区热量会传到屏幕；轻屏编码负载很低，且背光 0 不发光；
#     但**合盖时别跑游戏/渲染**、别塞包里、保持通风。
#   · 本脚本不需要管理员（SetThreadExecutionState + WMI 背光都是普通用户权限）；
#     `-DisableLid` 那一步才需要管理员。
#   · 定时休眠/唤醒（轻屏的 power-apply）与本脚本互不影响：休眠期间采不到画面，唤醒后自动恢复。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File cover-mode.ps1 -Action enable    # 启动常驻（后台）
#   powershell -NoProfile -ExecutionPolicy Bypass -File cover-mode.ps1 -Action status    # 只读检查
#   powershell -NoProfile -ExecutionPolicy Bypass -File cover-mode.ps1 -Action disable   # 停止常驻、恢复背光
#   powershell -NoProfile -ExecutionPolicy Bypass -File cover-mode.ps1 -Action watch     # 前台常驻（调试）
#       -Brightness 0      要把背光压到多少（0=全黑；1~5 可留一点光方便看）
#       -PollMs 5000       复查背光/帧龄的间隔
#       -RestoreBrightness 0  disable 时恢复到的亮度（0=沿用启动前的值）
#
# 编码：UTF-8 with BOM（PS 5.1）。
param(
    [ValidateSet('enable', 'disable', 'status', 'watch')]
    [string]$Action = 'status',
    [int]$Brightness = 0,
    [int]$PollMs = 5000,
    [int]$RestoreBrightness = 0
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$stateFile = Join-Path $here 'cover-mode.state.json'
$logFile = Join-Path $here 'cover-mode.log'

function Say([string]$m) {
    try {
        $line = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + ' ' + $m
        [System.IO.File]::AppendAllText($logFile, $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
    } catch { }
}
function Out-Line([string]$m) { Write-Host $m }

function Read-State { if (Test-Path -LiteralPath $stateFile) { try { return Get-Content -LiteralPath $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { } } return $null }
function Write-State($o) { try { [System.IO.File]::WriteAllText($stateFile, ($o | ConvertTo-Json -Compress), (New-Object System.Text.UTF8Encoding($false))) } catch { } }

# ---------------------------------------------------------------- 原生：阻止空闲关屏/睡眠
if (-not ('CoverApi' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CoverApi
{
    [DllImport("kernel32.dll")]
    public static extern uint SetThreadExecutionState(uint esFlags);
    // ES_CONTINUOUS(0x80000000) | ES_SYSTEM_REQUIRED(0x00000001) | ES_DISPLAY_REQUIRED(0x00000002)
    public const uint ES_COVER = 0x80000003;
    public const uint ES_CLEAR = 0x80000000;
}
'@ -ErrorAction Stop
}

# ---------------------------------------------------------------- WMI 背光
function Get-Brightness {
    try {
        $b = Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorBrightness -OperationTimeoutSec 4 -ErrorAction Stop
        if ($b) { return [int]$b.CurrentBrightness }
    } catch { }
    return -1
}
function Set-Brightness([int]$v) {
    try {
        $m = Get-CimInstance -Namespace root\wmi -ClassName WmiMonitorBrightnessMethods -OperationTimeoutSec 4 -ErrorAction Stop
        if ($m) {
            Invoke-CimMethod -InputObject $m -MethodName WmiSetBrightness -Arguments @{ Timeout = 0; Brightness = [Math]::Max(0, [Math]::Min(100, $v)) } -OperationTimeoutSec 4 | Out-Null
            return $true
        }
    } catch { }
    return $false
}
function Get-FrameAge {
    try {
        $f = Join-Path $here 'screen-latest.jpg'
        if (Test-Path -LiteralPath $f) { return [Math]::Round(((Get-Date) - (Get-Item -LiteralPath $f).LastWriteTime).TotalSeconds, 1) }
    } catch { }
    return -1
}
function Get-WatchProc {
    try {
        return @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction Stop | Where-Object { $_.CommandLine -match 'cover-mode\.ps1' -and $_.CommandLine -match '-Action watch' })
    } catch { return @() }
}

# ---------------------------------------------------------------- 主入口
switch ($Action) {
    'status' {
        $st = Read-State
        $b = Get-Brightness
        $age = Get-FrameAge
        $w = Get-WatchProc
        $vc = Join-Path $here 'viewers.count'
        $jv = '?'
        try { $jv = (Get-Content -LiteralPath $vc -Raw).Trim() } catch { }
        Out-Line ('watch 在跑：' + $(if ($w.Count -gt 0) { '是（pid ' + (($w | ForEach-Object { $_.ProcessId }) -join ',') + '）' } else { '否' }))
        Out-Line ('当前亮度：' + $b + '（目标 ' + $Brightness + '）  JPEG 观众：' + $jv + '  最近帧龄：' + $age + 's')
        Out-Line ('状态文件：' + $(if ($st) { 'enabled=' + $st.enabled + ' since=' + $st.at } else { '无' }))
        [pscustomobject]@{
            watch = ($w.Count -gt 0)
            brightness = $b
            target = $Brightness
            jpegViewers = $jv
            frameAge = $age
            enabled = [bool]($st -and $st.enabled)
        } | ConvertTo-Json -Compress
    }
    'enable' {
        $w = Get-WatchProc
        if ($w.Count -gt 0) { Out-Line '已在运行，无需重复启动。'; break }
        $saved = Get-Brightness
        # 2026-11-26：读不到 WMI 亮度时 saved=-1（这台 HDR 屏偶尔读 0/失败），当 0 处理，
        # 停止时提示用户手动调，不要写一个负数进去
        if ($saved -lt 0) { $saved = 0 }
        Write-State ([pscustomobject]@{ enabled = $true; saved = $saved; target = $Brightness; at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') })
        $arg = '-NoProfile -ExecutionPolicy Bypass -File "' + $PSCommandPath + '" -Action watch -Brightness ' + $Brightness + ' -PollMs ' + $PollMs
        Start-Process -FilePath 'powershell.exe' -ArgumentList $arg -WindowStyle Hidden | Out-Null
        Out-Line ('合盖常在线模式已启动（backlight -> ' + $Brightness + '，每 ' + $PollMs + 'ms 保持）')
        Out-Line '  前提：已跑过 lid-power-fix.ps1 -DisableLid（禁用 ACPI 盖子设备），否则合盖仍会睡。'
        Out-Line '  停止：-Action disable'
        [pscustomobject]@{ ok = $true; saved = $saved; target = $Brightness } | ConvertTo-Json -Compress
    }
    'disable' {
        $w = Get-WatchProc
        foreach ($p in $w) { try { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue } catch { } }
        $st = Read-State
        $back = if ($RestoreBrightness -gt 0) { $RestoreBrightness } elseif ($st -and $st.saved -gt 0) { [int]$st.saved } else { 0 }
        if ($back -gt 0) { [void](Set-Brightness $back) }
        Write-State ([pscustomobject]@{ enabled = $false; saved = 0; target = $Brightness; at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss') })
        [void][CoverApi]::SetThreadExecutionState([CoverApi]::ES_CLEAR)
        Out-Line ('已停止常驻' + $(if ($back -gt 0) { '，背光恢复到 ' + $back } else { '（没恢复背光：原来的亮度未知或为 0，请手动调）' }))
        [pscustomobject]@{ ok = $true; restored = $back } | ConvertTo-Json -Compress
    }
    'watch' {
        $saved = Get-Brightness
        Say ('watch 启动：目标背光 ' + $Brightness + '，间隔 ' + $PollMs + 'ms，启动前亮度 ' + $saved)
        $adjusted = 0
        $lastNote = ''
        $tick = 0
        try {
            while ($true) {
                # 每次都重新声明"系统和显示都要保持"：有进程（浏览器/游戏/联想软件）改电源请求时也能顶住
                [void][CoverApi]::SetThreadExecutionState([CoverApi]::ES_COVER)
                $tick++
                $b = Get-Brightness
                if ($b -ge 0 -and $b -ne $Brightness) {
                    $ok = Set-Brightness $Brightness
                    $adjusted++
                    Say ('背光 ' + $b + ' -> ' + $Brightness + '（' + $(if ($ok) { '成功' } else { '失败' }) + '，累计 ' + $adjusted + ' 次）')
                }
                if ($b -lt 0 -and $tick -eq 1) { Say '这台机器读不到 WMI 背光（可能不支持），背光守护无效——请改用虚拟屏方案' }
                # 每 6 轮（约 30 秒）看一眼帧龄，只告警不自动修
                if ($tick % 6 -eq 0) {
                    $age = Get-FrameAge
                    $vc = Join-Path $here 'viewers.count'
                    $jv = 0
                    try { $jv = [int]((Get-Content -LiteralPath $vc -Raw).Trim()) } catch { }
                    $note = '帧龄 ' + $age + 's，JPEG 观众 ' + $jv
                    if ($jv -gt 0 -and $age -gt 8 -and $note -ne $lastNote) { Say ('注意：有人看但帧龄偏大（' + $note + '）—— 可能被系统关屏/采不到，看 screen-capture.log') }
                    $lastNote = $note
                }
                Start-Sleep -Milliseconds $PollMs
            }
        }
        finally {
            [void][CoverApi]::SetThreadExecutionState([CoverApi]::ES_CLEAR)
            Say 'watch 退出：已清除"保持显示/系统"请求'
        }
    }
}
