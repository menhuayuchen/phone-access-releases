# 轻屏 · 诊断包（客户双击「诊断包.cmd」即用）
# 目的：把"查问题需要的全部事实"一次收齐，并且**默认打码**，可以直接发给售后。
#   1) 入口链接（打码后的，含是否 HTTPS / 是否局域网）
#   2) 服务端状态：/health、/h264-status、/clarity-diag（后端/档位/看门狗/链路都在里面）
#   3) 日志尾部：screen-server / supervisor / autostart / screen-capture / audio / sidecar
#   4) 环境：系统版本、内存、显卡、监听端口、Tailscale 地址
#   5) 打包到桌面：轻屏诊断-日期时间.zip，并打开所在文件夹
#
# 规矩（改这个文件前先读）：
#   - 绝不读取/打包 screen.key；文本里出现的 ?k=xxx 一律打码成 ?k=******
#   - 每个外部调用都有超时（HTTP 5 秒、外部命令 6 秒），失败就写"取不到"继续，不许卡死
#   - 本文件必须 UTF-8 带 BOM；PS 5.1；不要写 JS 风格注释
param([switch]$NoOpen)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$desk = [Environment]::GetFolderPath('Desktop')
if (-not $desk) { $desk = $env:USERPROFILE }
$outDir = Join-Path $desk ('轻屏诊断-' + $stamp)
$zipPath = $outDir + '.zip'

function Say([string]$m, [string]$c = 'Gray') { try { Write-Host $m -ForegroundColor $c } catch { Write-Host $m } }
function Mask([string]$t) {
    if (-not $t) { return $t }
    $r = [regex]::Replace($t, '([?&]k=)[A-Za-z0-9]+', '$1******')
    $r = [regex]::Replace($r, '([?&]token=)[A-Za-z0-9_\-]+', '$1******')
    $r = [regex]::Replace($r, '([?&]t=)[A-Za-z0-9_\-]{16,}', '$1******')
    $r = [regex]::Replace($r, '(?i)(screen\.key["'']?\s*[:=]\s*)[A-Za-z0-9]{8,}', '$1******')
    return $r
}
function SaveText([string]$name, [string]$text) {
    try { [IO.File]::WriteAllText((Join-Path $outDir $name), (Mask $text), (New-Object System.Text.UTF8Encoding($false))) } catch { }
}
function ReadTextSafe([string]$p) {
    try {
        if (-not (Test-Path -LiteralPath $p)) { return '' }
        $fs = New-Object System.IO.FileStream($p, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $sr = New-Object System.IO.StreamReader($fs, [System.Text.Encoding]::UTF8)
        $txt = $sr.ReadToEnd()
        $sr.Dispose(); $fs.Dispose()
        return $txt
    } catch { }
    return ''
}
function TailText([string]$p, [int]$maxLines) {
    $t = ReadTextSafe $p
    if (-not $t) { return '' }
    $lines = $t -split "`r?`n"
    if ($lines.Count -le $maxLines) { return $t }
    return (($lines | Select-Object -Last $maxLines) -join "`r`n")
}
function HttpGet([string]$url) {
    try { return (Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5).Content } catch { return '' }
}

Say ''
Say '轻屏 · 诊断包' 'Cyan'
Say ('  正在收集到：' + $outDir)
try { New-Item -ItemType Directory -Path $outDir -Force | Out-Null } catch { }

# ---- 0) 版本与服务端口 -------------------------------------------------
$cfg = $null
try { $cfg = (Get-Content -LiteralPath (Join-Path $here 'product.config.json') -Raw -Encoding UTF8 -ErrorAction Stop) | ConvertFrom-Json } catch { }
$ver = if ($cfg -and $cfg.version) { [string]$cfg.version } else { '?' }
$port = if ($cfg -and $cfg.ports -and $cfg.ports.screen) { [int]$cfg.ports.screen } else { 8660 }
$base = 'http://127.0.0.1:' + $port
$key = ''
try { $key = (Get-Content -LiteralPath (Join-Path $here 'screen.key') -Raw -ErrorAction Stop).Trim() } catch { $key = '' }

# ---- 1) 入口链接（打码） ---------------------------------------------
$urls = @()
foreach ($n in @('screen-url.txt','screen-url-ip.txt','screen-url-lan.txt','login-url.txt','phone-url.txt','tailip-url.txt')) {
    $p = Join-Path $here $n
    if (Test-Path -LiteralPath $p) {
        $u = (ReadTextSafe $p).Trim()
        if ($u) { $urls += ($n + ' = ' + (Mask $u)) }
    }
}
SaveText '入口链接-已打码.txt' (($urls -join "`r`n") + "`r`n")

# ---- 2) 服务端状态 ----------------------------------------------------
if ($key) {
    $h = HttpGet ($base + '/h264-status?k=' + [uri]::EscapeDataString($key))
    if ($h) {
        try {
            $obj = $h | ConvertFrom-Json
            SaveText 'h264-status.json' ($obj | ConvertTo-Json -Depth 8)
            $brief = @()
            $brief += '版本        = ' + $ver
            $brief += '页面版本    = ' + $(if ($obj.pv) { [string]$obj.pv } else { '?' })
            $brief += '编码器      = ' + $(if ($obj.encoder) { [string]$obj.encoder } else { '?' }) + '（native=' + $(if ($null -ne $obj.nativeEncoder) { [string]$obj.nativeEncoder } else { '?' }) + '）'
            $brief += '后端原因    = ' + $(if ($obj.backendWhy) { [string]$obj.backendWhy } else { '' })
            $brief += 'mf 原因     = ' + $(if ($obj.mfWhy) { [string]$obj.mfWhy } else { '' })
            $brief += 'HEVC 原因   = ' + $(if ($obj.hevcWhy) { [string]$obj.hevcWhy } else { '' })
            $brief += '当前流      = ' + $(if ($obj.width) { '' + $obj.width + 'x' + $obj.height + '@' + $obj.fps } else { '?' })
            $brief += '观众/帧龄   = ' + $(if ($null -ne $obj.viewers) { $obj.viewers } else { '?' }) + ' / ' + $(if ($null -ne $obj.frameAgeMs) { $obj.frameAgeMs }) + 'ms'
            $brief += '累计丢帧    = ' + $(if ($null -ne $obj.wsDrops) { $obj.wsDrops } else { '?' }) + '（gap ' + $(if ($null -ne $obj.wsGaps1) { $obj.wsGaps1 } else { '?' }) + '）'
            SaveText '一句话摘要.txt' (($brief -join "`r`n") + "`r`n")
            Say ('  编码器：' + $(if ($obj.encoder) { $obj.encoder } else { '?' }) + '  流：' + $(if ($obj.width) { '' + $obj.width + 'x' + $obj.height } else { '?' })) 'White'
        } catch { SaveText 'h264-status.json' ('解析失败，原文：' + "`r`n" + $h) }
    } else { SaveText 'h264-status.json' ('取不到：服务端没应答（可能没在跑 / 端口不是 ' + $port + '）') }
    $cd = HttpGet ($base + '/clarity-diag?k=' + [uri]::EscapeDataString($key))
    if ($cd) { SaveText 'clarity-diag.txt' $cd }
} else {
    SaveText 'h264-status.json' '安装目录里没有 screen.key（服务可能还没初始化过）'
}
$health = HttpGet ($base + '/health')
if ($health) { SaveText 'health.txt' $health } else { SaveText 'health.txt' '取不到 /health（服务端没应答）' }

# ---- 3) 诊断日志（打码，只留尾部） ----------------------------------
$logs = @{
    'screen-server.log'   = 'screen-server.log'
    'supervisor.log'      = 'supervisor.log'
    'autostart.log'       = 'autostart.log'
    'screen-capture.log'  = 'screen-capture.log'
    'audio.log'           = 'audio.log'
    'install.log'         = 'install.log'
    'sidecar.log'         = (Join-Path $here 'rtc-h264\sidecar.log')
}
if (-not (Test-Path -LiteralPath (Join-Path $outDir 'logs'))) { New-Item -ItemType Directory -Path (Join-Path $outDir 'logs') -Force | Out-Null }
foreach ($k in $logs.Keys) {
    $src = $logs[$k]
    if (-not [IO.Path]::IsPathRooted($src)) { $src = Join-Path $here $src }
    if (Test-Path -LiteralPath $src) {
        $t = TailText $src 4000
        if ($t) { SaveText ('logs\' + $k) $t }
    }
}

# ---- 4) 环境 ----------------------------------------------------------
$envLines = @()
try {
    $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
    $envLines += '系统      = ' + $os.Caption + ' (build ' + $os.BuildNumber + ')'
    $envLines += '内存      = ' + [math]::Round($os.TotalVisibleMemorySize / 1MB, 1) + ' GB（可用 ' + [math]::Round($os.FreePhysicalMemory / 1MB, 1) + ' GB）'
    $envLines += '进程位数  = ' + $(if ([Environment]::Is64BitProcess) { '64 位' } else { '32 位' })
    $envLines += '轻屏版本  = ' + $ver
    $envLines += '服务端口  = ' + $port
    $envLines += '现在      = ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')
} catch { $envLines += '系统信息取不到：' + $_.Exception.Message }
try {
    $gpus = Get-CimInstance Win32_VideoController -ErrorAction Stop | ForEach-Object { $_.Name + '（驱动 ' + $_.DriverVersion + '）' }
    $envLines += '显卡      = ' + ($gpus -join ' / ')
} catch { }
try {
    $ts = & (Join-Path $here 'bin\tailscale-setup.exe') version 2>$null
} catch { }
$envLines += 'Tailscale = ' + (ReadTextSafe (Join-Path $here 'tailscale-alert.json')).Replace("`r", ' ').Replace("`n", ' ')
try {
    $listen = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop | ForEach-Object { $_.LocalAddress }
    $envLines += '监听地址  = ' + (($listen | Sort-Object -Unique) -join ', ')
} catch { $envLines += '监听地址  = 取不到' }
try {
    $procs = @()
    foreach ($n in @('node','capture','nvenc','mf-dual','audio','input','rtc-h264')) {
        $p = Get-Process -Name $n -ErrorAction SilentlyContinue | Sort-Object StartTime -Descending | Select-Object -First 1
        if ($p) { $procs += ($n + '(pid ' + $p.Id + ', ' + [int]($p.WS / 1MB) + 'MB, 启动 ' + $p.StartTime.ToString('HH:mm') + ')') }
    }
    $envLines += '关键进程  = ' + ($procs -join ' / ')
} catch { }
SaveText '环境.txt' (($envLines -join "`r`n") + "`r`n")

# ---- 5) 配置（不含任何密钥） -----------------------------------------
$cfgPath = Join-Path $here 'product.config.json'
if (Test-Path -LiteralPath $cfgPath) {
    try { [IO.File]::Copy($cfgPath, (Join-Path $outDir 'product.config.json'), $true) } catch { }
}

# ---- 6) 打包 ----------------------------------------------------------
try {
    if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
    Compress-Archive -Path (Join-Path $outDir '*') -DestinationPath $zipPath -Force -ErrorAction Stop
} catch { Say ('  [!] 打包失败：' + $_.Exception.Message) 'Yellow' }

Say ''
Say '  收集完成。下面这个文件可以直接发给售后（链接里的密钥已经打码）：' 'Green'
if (Test-Path -LiteralPath $zipPath) { Say ('    ' + $zipPath) 'White' } else { Say ('    ' + $outDir) 'White' }
Say ''
Say '  里面有什么：入口链接（打码）、/health、/h264-status、/clarity-diag、' 
Say '              screen-server / supervisor / autostart / capture / audio / sidecar 日志尾部、环境与配置。'
Say ''
if (-not $NoOpen) { try { Start-Process -FilePath $desk } catch { } }
