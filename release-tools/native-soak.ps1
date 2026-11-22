<#
.SYNOPSIS
    原生播放器长稳压测（交接文档第 3 项）：每 10 秒采样一次手机端 stat 行 + 服务端 /h264-status，落 CSV。

.DESCRIPTION
    为什么要这个脚本：原生播放器的"偶发卡一下/忽然掉到 2fps"只能靠**连续采样**看出来，
    单次 adb logcat 看到的永远是某一秒的切片（历史上因此误判过两次）。
    本脚本把客户端 `stat` 行和服务端状态按同一时间轴对齐，结束后给一段可断言的摘要：
      · 上屏帧率最低值 / 掉到 <5fps 的次数
      · 帧到达空档最大值（arrgap；≈gapmax = 上游卡）
      · 呈现空档最大值（gapmax；远大于 arrgap = 解码/上屏自己慢）
      · codec 重建 / 冻结次数（应当为 0）
      · 期间是否换过档（sz 变化）

.PARAMETER Minutes
    压测时长（分钟），默认 10。

.PARAMETER Out
    CSV 输出路径，默认 %TEMP%\ls-native-soak.csv。

.PARAMETER Device
    adb 设备序列号（留空 = 唯一那台）。

.PARAMETER Key
    URL 里的 k=（留空 = 从 %LOCALAPPDATA%\PhoneAccess\screen-url.txt 读）。

.NOTES
    UTF-8 with BOM，PowerShell 5.1。不要写 JS 风格 // 注释。
#>
param(
    [int]$Minutes = 10,
    [string]$Out = '',
    [string]$Device = '',
    [string]$Key = '',
    [string]$Base = 'http://127.0.0.1:8660'
)

$ErrorActionPreference = 'Stop'
$adb = 'D:\android-toolchain\sdk\platform-tools\adb.exe'
if (-not (Test-Path $adb)) { throw "找不到 adb：$adb" }
if ($Out -eq '') { $Out = Join-Path $env:TEMP 'ls-native-soak.csv' }
if ($Key -eq '') {
    $u = Join-Path $env:LOCALAPPDATA 'PhoneAccess\screen-url.txt'
    if (Test-Path $u) {
        $txt = Get-Content $u -Raw -Encoding UTF8
        $m = [regex]::Match($txt, 'k=([0-9a-fA-F]+)')
        if ($m.Success) { $Key = $m.Groups[1].Value }
    }
}
if ($Key -eq '') { throw '没有 k（密钥）：请用 -Key 显式传' }

$adbArgs = @()
if ($Device -ne '') { $adbArgs = @('-s', $Device) }

"# 原生播放器长稳压测  $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))  时长 $Minutes 分钟"
"# CSV: $Out"
"时间,上屏fps,解码fps,丢帧fps,呈现空档ms,到达空档ms,backlog,重建,冻结,流尺寸,服务端帧率,ABRkbps,wsDrops,观众"
"" | Out-File -FilePath $Out -Encoding UTF8

$rows = New-Object System.Collections.ArrayList
$endAt = (Get-Date).AddMinutes($Minutes)
$lastSz = ''
$sizeChanges = 0
$zeroPresent = 0

while ((Get-Date) -lt $endAt) {
    $line = ''
    try {
        $logs = & $adb @adbArgs logcat -d -s NativePlayer 2>$null
        $stats = @($logs | Where-Object { $_ -match 'stat present=' })
        if ($stats.Count -gt 0) { $line = $stats[$stats.Count - 1] }
    } catch { }

    $present = 0.0; $decode = 0.0; $drop = 0.0; $gapmax = 0; $arrgap = 0; $backlog = 0; $rebuild = 0; $freeze = 0; $sz = ''
    if ($line -ne '') {
        try {
            $present = [double]([regex]::Match($line, 'present=([\d.]+)').Groups[1].Value)
            $decode  = [double]([regex]::Match($line, 'decode=([\d.]+)').Groups[1].Value)
            $drop    = [double]([regex]::Match($line, 'drop=([\d.]+)').Groups[1].Value)
            $gapmax  = [int]([regex]::Match($line, 'gapmax=(\d+)').Groups[1].Value)
            $arrgap  = [int]([regex]::Match($line, 'arrgap=(\d+)').Groups[1].Value)
            $backlog = [int]([regex]::Match($line, 'backlog=(\d+)').Groups[1].Value)
            $rebuild = [int]([regex]::Match($line, 'rebuild=(\d+)').Groups[1].Value)
            $freeze  = [int]([regex]::Match($line, 'freeze=(\d+)').Groups[1].Value)
            $sz      = [regex]::Match($line, 'sz=(\S+)').Groups[1].Value
        } catch { }
    }

    $fps = 0; $abr = 0; $wsDrops = 0; $viewers = 0
    try {
        $s = Invoke-RestMethod ($Base + '/h264-status?k=' + $Key) -TimeoutSec 5
        $fps = [int]$s.fps; $abr = [int]$s.abrKbps; $wsDrops = [int]$s.wsDrops; $viewers = [int]$s.viewers
    } catch { }

    if ($sz -ne '' -and $lastSz -ne '' -and $sz -ne $lastSz) { $sizeChanges++ }
    if ($sz -ne '') { $lastSz = $sz }
    if ($present -lt 5) { $zeroPresent++ }

    $ts = (Get-Date).ToString('HH:mm:ss')
    $row = "$ts,$present,$decode,$drop,$gapmax,$arrgap,$backlog,$rebuild,$freeze,$sz,$fps,$abr,$wsDrops,$viewers"
    $row | Out-File -FilePath $Out -Append -Encoding UTF8
    [void]$rows.Add([pscustomobject]@{
        t = $ts; present = $present; decode = $decode; drop = $drop; gapmax = $gapmax; arrgap = $arrgap
        backlog = $backlog; rebuild = $rebuild; freeze = $freeze; sz = $sz; srvFps = $fps; abr = $abr
    })
    Write-Host $row
    Start-Sleep -Seconds 10
}

""
"==== 摘要 ===="
$p = @($rows | Where-Object { $_.present -gt 0 })
if ($p.Count -gt 0) {
    $mn = ($p | Measure-Object -Property present -Minimum).Minimum
    $avg = [math]::Round((($p | Measure-Object -Property present -Average).Average), 1)
    "上屏帧率：最低 $mn fps / 平均 $avg fps（$($p.Count) 个有效样本）"
}
"上屏 <5fps 的采样数：$zeroPresent（应当接近 0）"
if ($rows.Count -gt 0) {
    "呈现空档最大：$((($rows | Measure-Object -Property gapmax -Maximum).Maximum))ms   到达空档最大：$((($rows | Measure-Object -Property arrgap -Maximum).Maximum))ms"
    "backlog 最大：$((($rows | Measure-Object -Property backlog -Maximum).Maximum))   重建次数：$((($rows | Measure-Object -Property rebuild -Maximum).Maximum))   冻结次数：$((($rows | Measure-Object -Property freeze -Maximum).Maximum))"
}
"换档次数：$sizeChanges   最终尺寸：$lastSz"
