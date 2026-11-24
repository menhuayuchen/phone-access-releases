<#
.SYNOPSIS
    四路径一致性矩阵：用**同一把尺子**（协议 v2 的 cliHealth）记录每条路径的实测值。

.DESCRIPTION
    为什么这么做：四条路径（WebView 页面 / App 内 WebView / 原生 MediaCodec / RTC·MJPEG 兜底）
    以前各说各的好 —— 页面看 HUD、原生看 logcat、RTC 看侧车，**口径完全不同**。
    协议 v2 让页面和原生都把 arrive/dec/present/decFps/dispFps 报到 `/h264-client-health`，
    服务端 `/h264-status.cliHealth` 回显 —— 这就是唯一的公共口径。

    用法（同一条路径看 N 分钟，边看边采样）：
        powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\path-matrix.ps1 -Label native -Minutes 3
        powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\path-matrix.ps1 -Label web    -Minutes 3
    出报告（把已有的所有 path-matrix-*.csv 合成一张表，取每组中位数）：
        powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\path-matrix.ps1 -Report

    判据（同设备同场景）：
      · dispFps ≥ 该路径历史最好值的 95%
      · presentMs ≤ 2ms（原生）/ ≤ 10ms（页面）
      · mode 必须与你以为的一致（native / web）—— 标签写错比数字错更坑

.NOTES
    UTF-8 with BOM，PowerShell 5.1。只读接口，不改配置、不动流。
#>
param(
    [string]$Label = 'native',
    [int]$Minutes = 3,
    [string]$Out = '',
    [switch]$Report,
    [string]$Base = 'http://127.0.0.1:8660',
    [string]$Key = ''
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here

if ($Key -eq '') {
    $u = Join-Path $env:LOCALAPPDATA 'PhoneAccess\screen-url.txt'
    if (Test-Path $u) {
        $m = [regex]::Match((Get-Content $u -Raw -Encoding UTF8), 'k=([0-9a-fA-F]+)')
        if ($m.Success) { $Key = $m.Groups[1].Value }
    }
}
if ($Key -eq '') { throw '没有 k（密钥）：请用 -Key 显式传' }

$rows = @()
Get-ChildItem $here -Filter 'path-matrix-*.csv' -ErrorAction SilentlyContinue | ForEach-Object {
    $rows += @(Get-Content $_.FullName -Encoding UTF8 | Where-Object { $_ -and -not $_.StartsWith('#') } | Select-Object -Skip 1 |
        ForEach-Object {
            $c = $_.Split(',')
            if ($c.Count -ge 10) {
                [pscustomobject]@{
                    label = $c[0]; t = $c[1]; mode = $c[2]; stream = $c[3]
                    decMs = [double]$c[4]; presentMs = [double]$c[5]
                    decFps = [double]$c[6]; dispFps = [double]$c[7]
                    size = $c[8]; kbps = [int]$c[9]
                }
            }
        })
}

if ($Report) {
    if ($rows.Count -eq 0) { Write-Host '还没有 path-matrix-*.csv：先用 -Label 跑一圈'; exit 0 }
    Write-Host '四路径一致性矩阵（中位数；同设备同场景才有可比性）'
    Write-Host ('-' * 96)
    '{0,-8} {1,-8} {2,-6} {3,8} {4,9} {5,8} {6,8} {7,12} {8,10}' -f '路径', 'mode', '流', 'decMs', 'presentMs', 'decFps', 'dispFps', '尺寸', 'kbps'
    foreach ($g in ($rows | Group-Object label)) {
        $med = {
            param($arr)
            $s = @($arr | Sort-Object)
            if ($s.Count -eq 0) { return 0 }
            $s[[int][math]::Floor($s.Count / 2)]
        }
        $last = $g.Group | Select-Object -Last 1
        '{0,-8} {1,-8} {2,-6} {3,8} {4,9} {5,8} {6,8} {7,12} {8,10}' -f `
            $g.Name, $last.mode, $last.stream, (& $med ($g.Group.decMs)), (& $med ($g.Group.presentMs)),
            (& $med ($g.Group.decFps)), (& $med ($g.Group.dispFps)), $last.size, (& $med ($g.Group.kbps))
    }
    exit 0
}

if ($Out -eq '') { $Out = Join-Path $here ('path-matrix-' + $Label + '-' + (Get-Date -Format 'MMdd-HHmmss') + '.csv') }
"# 四路径矩阵 · label=$Label  $((Get-Date).ToString('yyyy-MM-dd HH:mm:ss'))  时长 $Minutes 分钟" | Out-File $Out -Encoding UTF8
'label,时间,mode,流,decMs,presentMs,decFps,dispFps,尺寸,kbps' | Out-File $Out -Append -Encoding UTF8

$endAt = (Get-Date).AddMinutes($Minutes)
while ((Get-Date) -lt $endAt) {
    try {
        $s = Invoke-RestMethod ($Base + '/h264-status?k=' + $Key) -TimeoutSec 5
        $h = $s.cliHealth
        if ($h) {
            $line = '{0},{1},{2},{3},{4},{5},{6},{7},{8},{9}' -f `
                $Label, (Get-Date -Format 'HH:mm:ss'), $h.mode, $h.stream,
                [math]::Round([double]$h.decMs, 1), [math]::Round([double]$h.presentMs, 1),
                [math]::Round([double]$h.decFps, 1), [math]::Round([double]$h.dispFps, 1),
                ($s.width.ToString() + 'x' + $s.height.ToString()), [int]$s.abrKbps
            $line | Out-File $Out -Append -Encoding UTF8
            Write-Host $line
        } else {
            Write-Host ('[!] 服务端没有 cliHealth（这一路还没按协议 v2 上报？mode=' + $s.codec + '）')
        }
    } catch { Write-Host ('[!] 采样失败：' + $_.Exception.Message) }
    Start-Sleep -Seconds 5
}
''
"CSV: $Out"
"出报告：powershell -NoProfile -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`" -Report"
