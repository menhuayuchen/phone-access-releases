# cell-pro.ps1 -- one-cell full measurement for light-screen vs UU remote (2026-11-17 round)
# ASCII only (safe for PS 5.1 / PS 7).
#
# All measurements are OUTSIDE the app (never trust an in-app HUD):
#   PC   : WLAN sent/recv -> Mbps
#          app process CPU via Win32_PerfFormattedData (works for processes whose
#          .CPU is 0, e.g. UU's GameViewer), system CPU via \Processor(_Total)
#          nvidia-smi gpu / encoder / power / vram / temp
#   Phone: CPU% from /proc/<pid>/stat jiffies (all package pids), PSS via dumpsys meminfo <pid>,
#          battery temp/level/current_now/voltage_now -> mA and mW, wlan0 rx/tx bytes
#   Frames: SurfaceFlinger per-layer "frame=" counter over the round -> composited fps
#           + SurfaceFlinger --latency window -> P50/P95/max interval, jank%
#   Decoder: dumpsys media.metrics (Android 16 text format)
#
# usage:
#   cell-pro.ps1 -App uu -Pkg com.netease.uuremote -LayerKey '<substring>' -ExactLayer '<full layer>' `
#       -ProcMatch '^(GameViewer|GameViewerServer)$' -Sec 15 -Rounds 2 -Tag uu-scroll -Shot
param(
  [string]$App = 'uu',
  [string]$Pkg = '',
  [string]$Uid = '',
  [string]$LayerKey = '',
  [string]$ExactLayer = '',
  [string]$ProcMatch = '',
  [string]$ProcPath = '',
  [int]$Sec = 15,
  [int]$Rounds = 2,
  [double]$LatSec = 1.1,
  [int]$Samples = 4,
  [string]$Tag = 'cell',
  [string]$Note = '',
  [switch]$Shot,
  [string]$DiagLog = '',
  [string]$RunDir = ''
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }
if (-not $RunDir) { $RunDir = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.p1-avsync\netlab\runs')) }
if (-not (Test-Path $RunDir)) { New-Item -ItemType Directory -Force -Path $RunDir | Out-Null }
$jsonl = Join-Path $RunDir 'cells-pro.jsonl'

function Get-Wlan { $s = Get-NetAdapterStatistics -Name 'WLAN'; return @([double]$s.SentBytes, [double]$s.ReceivedBytes) }
function Get-Gpu {
  $g = & nvidia-smi --query-gpu=utilization.gpu,utilization.encoder,power.draw,memory.used,temperature.gpu --format=csv,noheader,nounits
  if (-not $g) { return @($null, $null, $null, $null, $null) }
  $p = ($g -join '') -split ',\s*'
  return @([double]$p[0], [double]$p[1], [double]$p[2], [double]$p[3], [double]$p[4])
}
function Get-AppProcPids {
  $out = @()
  Get-Process | ForEach-Object {
    $x = $_
    if ($ProcMatch -and ($x.ProcessName -notmatch $ProcMatch)) { return }
    $path = ''
    try { $path = $x.Path } catch {}
    if ($ProcPath) { if (-not $path -or ($path -notmatch $ProcPath)) { return } }
    $out += [int]$x.Id
  }
  return $out
}
function Get-AppWsMB($pids) {
  $sum = 0.0
  foreach ($p in $pids) { $pr = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($pr) { $sum += $pr.WorkingSet64 / 1MB } }
  return [math]::Round($sum, 0)
}
function Get-PerfCpu($pids) {
  $map = @{}
  foreach ($r in (Get-CimInstance Win32_PerfFormattedData_PerfProc_Process)) {
    $id = [int]$r.IDProcess
    if ($pids -contains $id) { $map[$id] = [double]$r.PercentProcessorTime }
  }
  $sum = 0.0
  foreach ($p in $pids) { if ($map.ContainsKey($p)) { $sum += $map[$p] / 100.0 } }
  return $sum
}
function Get-SysCpu {
  $c = (Get-Counter '\Processor(_Total)\% Processor Time' -ErrorAction SilentlyContinue).CounterSamples[0].CookedValue
  if ($null -eq $c) { return $null }
  return [double]$c
}
function Get-PkgPids {
  $out = & $adb shell "ps -A -o PID,NAME"
  $pids = @()
  foreach ($ln in $out) {
    $t = $ln.Trim()
    if (-not $t) { continue }
    if ($t -match '^\s*(\d+)\s+(\S.*)$') {
      $procId = $Matches[1]; $name = $Matches[2].Trim()
      if ($Pkg -and ($name -eq $Pkg -or $name.StartsWith($Pkg + ':'))) { $pids += [int]$procId }
    }
  }
  return $pids
}
function Get-Jiffies($pids) {
  $sum = 0.0
  foreach ($p in $pids) {
    $s = (& $adb shell "cat /proc/$p/stat") -join ' '
    if (-not $s) { continue }
    $f = $s.Trim() -split '\s+'
    if ($f.Count -gt 14) { $sum += [double]$f[13] + [double]$f[14] }
  }
  return $sum
}
function Get-PssMB($pids) {
  $sum = 0.0
  foreach ($p in $pids) {
    $m = (& $adb shell "dumpsys meminfo $p" | Select-String 'TOTAL PSS') -join ' '
    $mm = [regex]::Match($m, 'TOTAL PSS:\s*(\d+)')
    if ($mm.Success) { $sum += [double]$mm.Groups[1].Value / 1024 }
  }
  return [math]::Round($sum, 0)
}
function Get-PhoneNet {
  $net = (& $adb shell "cat /proc/net/dev | grep wlan0") -join ' '
  if ($net -match 'wlan0:(.+)$') {
    $f = ($Matches[1].Trim() -split '\s+')
    if ($f.Count -ge 9) { return @([double]$f[0], [double]$f[8]) }
  }
  return @($null, $null)
}
function Get-SfFrame {
  if (-not $LayerKey) { return -1 }
  $key = if ($ExactLayer) { $ExactLayer } else { $LayerKey }
  $v = (& $adb shell "dumpsys SurfaceFlinger | grep -A1 -F '$key' | grep -o 'frame=[0-9]*' | head -1") -join ''
  $m = [regex]::Match($v, 'frame=(\d+)')
  if ($m.Success) { return [int]$m.Groups[1].Value }
  return -1
}
function Get-LatencyStats {
  if (-not $ExactLayer) { return $null }
  & $adb shell "dumpsys SurfaceFlinger --latency-clear '$ExactLayer'" | Out-Null
  Start-Sleep -Milliseconds ([int]($LatSec * 1000))
  $out = & $adb shell "dumpsys SurfaceFlinger --latency '$ExactLayer'"
  $rows = @(); $refresh = $null; $i = 0
  foreach ($ln in $out) {
    $i++
    if ($i -eq 1 -and $ln -match '^\s*(\d+)\s*$') { $refresh = [math]::Round([double]$Matches[1] / 1e6, 2); continue }
    if ($ln -match '^\s*\d+\s+\d+\s+\d+\s*$') { $rows += $ln.Trim() }
  }
  if ($rows.Count -lt 4) { return [pscustomobject]@{ frames = $rows.Count; refreshMs = $refresh } }
  $ts = @(); foreach ($r in $rows) { $ts += [double](($r -split '\s+')[0]) }
  $iv = @(); for ($k = 1; $k -lt $ts.Count; $k++) { $iv += ($ts[$k] - $ts[$k - 1]) / 1e6 }
  $sorted = @($iv | Sort-Object)
  $p50 = $sorted[[Math]::Floor($sorted.Count * 0.5)]
  $p95 = $sorted[[Math]::Floor($sorted.Count * 0.95)]
  $jank = @($iv | Where-Object { $_ -gt 1.5 * $p50 }).Count
  return [pscustomobject]@{
    frames = $rows.Count; refreshMs = $refresh
    p50Ms = [math]::Round($p50, 2); p95Ms = [math]::Round($p95, 2)
    maxMs = [math]::Round($sorted[$sorted.Count - 1], 2); jankPct = [math]::Round(100 * $jank / $iv.Count, 1)
  }
}
function Get-PhoneMeta {
  $o = @{ tempC = $null; level = $null; curMa = $null; voltV = $null }
  $bat = (& $adb shell "dumpsys battery") -join ' '
  $t = [regex]::Match($bat, 'temperature:\s*(\d+)'); if ($t.Success) { $o.tempC = [double]$t.Groups[1].Value / 10 }
  $l = [regex]::Match($bat, 'level:\s*(\d+)'); if ($l.Success) { $o.level = [int]$l.Groups[1].Value }
  $c = (& $adb shell "cat /sys/class/power_supply/battery/current_now") -join ' '
  $cm = [regex]::Match($c, '(-?\d+)'); if ($cm.Success) { $o.curMa = [math]::Round([math]::Abs([double]$cm.Groups[1].Value) / 1000, 1) }
  $v = (& $adb shell "cat /sys/class/power_supply/battery/voltage_now") -join ' '
  $vm = [regex]::Match($v, '(\d+)'); if ($vm.Success) { $o.voltV = [double]$vm.Groups[1].Value / 1e6 }
  return $o
}
function Get-Decoder {
  $out = & $adb shell "dumpsys media.metrics"
  $best = $null
  foreach ($ln in $out) {
    $s = $ln.ToString()
    if ($s -notmatch 'codec:') { continue }
    if ($Uid -and ($s -notmatch ('app_uid:' + [regex]::Escape($Uid)))) { continue }
    $mw = [regex]::Match($s, 'width:(\d+)'); $mh = [regex]::Match($s, 'height:(\d+)')
    $mc = [regex]::Match($s, 'codec:([^\s]+)'); $mt = [regex]::Match($s, '^(\S+\s+\S+)')
    if (-not ($mw.Success -and $mh.Success)) { continue }
    $best = [pscustomobject]@{ codec = $mc.Groups[1].Value; w = [int]$mw.Groups[1].Value; h = [int]$mh.Groups[1].Value; at = $mt.Groups[1].Value }
  }
  return $best
}
function Get-Diag {
  if (-not $DiagLog -or -not (Test-Path $DiagLog)) { return $null }
  $lines = Get-Content -LiteralPath $DiagLog -Tail 300 -Encoding utf8
  $diag = $null
  foreach ($ln in $lines) { if ($ln -match '\[wc264-diag\].*fps=') { $diag = $ln } }
  if (-not $diag) { return $null }
  $o = @{}
  foreach ($k in 'fps', 'mbps', 'disp', 'rtt', 'gap', 'stalls', 'lost', 'pli') {
    $m = [regex]::Match($diag, ('(?:^|\s)' + $k + '=([0-9.]+)'))
    if ($m.Success) { $o[$k] = [string]$m.Groups[1].Value }
  }
  $m = [regex]::Match($diag, 'stream=(\d+x\d+)'); if ($m.Success) { $o['stream'] = $m.Groups[1].Value }
  return $o
}

if ($Uid -eq '' -and $Pkg) {
  $u = (& $adb shell "pm list packages -U" | Select-String -Pattern ('package:' + [regex]::Escape($Pkg) + ' '))
  if ($u) { $mm = [regex]::Match($u.ToString(), 'uid:(\d+)'); if ($mm.Success) { $Uid = $mm.Groups[1].Value } }
}

Write-Host ("# cell-pro tag=$Tag app=$App pkg=$Pkg uid=$Uid sec=$Sec rounds=$Rounds layerKey=$LayerKey")
$rows = New-Object System.Collections.ArrayList
for ($i = 1; $i -le $Rounds; $i++) {
  $pids = Get-PkgPids
  $j0 = Get-Jiffies $pids
  $n0 = Get-PhoneNet
  $w0 = Get-Wlan
  $appPids = Get-AppProcPids
  $f0 = Get-SfFrame
  $t0 = Get-Date
  $cpuS = @(); $sysS = @()
  $chunk = [math]::Max(1.0, [math]::Round($Sec / $Samples, 1))
  for ($k = 0; $k -lt $Samples; $k++) {
    Start-Sleep -Milliseconds ([int]($chunk * 1000))
    $cpuS += (Get-PerfCpu $appPids)
    $sysS += (Get-SysCpu)
  }
  $f1 = Get-SfFrame
  $dt = ((Get-Date) - $t0).TotalSeconds
  $pids2 = Get-PkgPids
  $j1 = Get-Jiffies $pids2
  $n1 = Get-PhoneNet
  $w1 = Get-Wlan
  $g = Get-Gpu
  $meta = Get-PhoneMeta
  $pss = Get-PssMB $pids2
  $lat = Get-LatencyStats
  $dec = Get-Decoder
  $diag = Get-Diag
  $cores = ($cpuS | Measure-Object -Average).Average
  $sysCpu = ($sysS | Measure-Object -Average).Average
  $phCpu = ($j1 - $j0) / $dt
  $row = [pscustomobject]@{
    round = $i
    sec = [math]::Round($dt, 1)
    sentMbps = [math]::Round((($w1[0] - $w0[0]) / $dt) * 8 / 1048576, 2)
    recvMbps = [math]::Round((($w1[1] - $w0[1]) / $dt) * 8 / 1048576, 2)
    phRxMbps = if ($n1[0] -ne $null -and $n0[0] -ne $null) { [math]::Round((($n1[0] - $n0[0]) / $dt) * 8 / 1048576, 2) } else { $null }
    pcCores = [math]::Round($cores, 2)
    pcProcs = $appPids.Count
    pcWsMB = Get-AppWsMB $appPids
    sysCpuPct = if ($sysCpu) { [math]::Round($sysCpu, 1) } else { $null }
    gpuUtil = $g[0]; nvenc = $g[1]; watts = $g[2]; vramMB = $g[3]; gpuTemp = $g[4]
    phCpuPct = [math]::Round($phCpu, 1)
    phProcs = $pids2.Count
    pssMB = $pss
    tempC = $meta.tempC
    curMa = $meta.curMa
    curMw = if ($meta.curMa -ne $null -and $meta.voltV -ne $null) { [math]::Round($meta.curMa * $meta.voltV, 0) } else { $null }
    batLevel = $meta.level
    compositeFps = if ($f1 -ge 0 -and $f0 -ge 0) { [math]::Round(($f1 - $f0) / $dt, 1) } else { $null }
    frames = if ($f1 -ge 0 -and $f0 -ge 0) { $f1 - $f0 } else { $null }
    refreshMs = if ($lat) { $lat.refreshMs } else { $null }
    p50Ms = if ($lat) { $lat.p50Ms } else { $null }
    p95Ms = if ($lat) { $lat.p95Ms } else { $null }
    maxMs = if ($lat) { $lat.maxMs } else { $null }
    jankPct = if ($lat) { $lat.jankPct } else { $null }
    codec = if ($dec) { $dec.codec } else { $null }
    decRes = if ($dec) { "$($dec.w)x$($dec.h)" } else { $null }
    diagram = $diag
  }
  [void]$rows.Add($row)
  Write-Host ("[{0}] sent={1}Mbps phRx={2} pcCPU={3}core sys={4}% nvenc={5}% gpu={6}% {7}W | phCPU={8}%(x{9}) pss={10}MB {11}C {12}mA {13}mW bat={14}% | comp={15}fps p95={16}ms jank={17}% | dec={18} {19}" -f `
      $row.round, $row.sentMbps, $row.phRxMbps, $row.pcCores, $row.sysCpuPct, $row.nvenc, $row.gpuUtil, $row.watts, `
      $row.phCpuPct, $row.phProcs, $row.pssMB, $row.tempC, $row.curMa, $row.curMw, $row.batLevel, `
      $row.compositeFps, $row.p95Ms, $row.jankPct, $row.decRes, $row.codec)
  if ($diag) {
    $d = @(); foreach ($k in 'fps', 'mbps', 'disp', 'rtt', 'gap', 'stalls', 'lost', 'pli') { if ($diag.ContainsKey($k)) { $d += ("$k=" + $diag[$k]) } }
    Write-Host ("     diag: " + ($d -join ' ') + " stream=" + $diag['stream'])
  }
  if ($Shot) {
    $png = Join-Path $RunDir ("shot-$Tag-r$i.png")
    & $adb shell screencap -p /sdcard/sp.png | Out-Null
    & $adb pull /sdcard/sp.png $png 2>&1 | Out-Null
    Write-Host ("     shot -> " + $png)
  }
}
function Get-Med($arr) {
  $a = @($arr | Where-Object { $_ -ne $null } | Sort-Object)
  if ($a.Count -eq 0) { return $null }
  return $a[[Math]::Floor($a.Count / 2)]
}
$med = [pscustomobject]@{
  sentMbps = Get-Med ($rows | ForEach-Object { $_.sentMbps })
  phRxMbps = Get-Med ($rows | ForEach-Object { $_.phRxMbps })
  pcCores = Get-Med ($rows | ForEach-Object { $_.pcCores })
  pcWsMB = Get-Med ($rows | ForEach-Object { $_.pcWsMB })
  sysCpuPct = Get-Med ($rows | ForEach-Object { $_.sysCpuPct })
  nvenc = Get-Med ($rows | ForEach-Object { $_.nvenc })
  gpuUtil = Get-Med ($rows | ForEach-Object { $_.gpuUtil })
  watts = Get-Med ($rows | ForEach-Object { $_.watts })
  phCpuPct = Get-Med ($rows | ForEach-Object { $_.phCpuPct })
  pssMB = Get-Med ($rows | ForEach-Object { $_.pssMB })
  tempC = Get-Med ($rows | ForEach-Object { $_.tempC })
  curMw = Get-Med ($rows | ForEach-Object { $_.curMw })
  compositeFps = Get-Med ($rows | ForEach-Object { $_.compositeFps })
  p95Ms = Get-Med ($rows | ForEach-Object { $_.p95Ms })
  jankPct = Get-Med ($rows | ForEach-Object { $_.jankPct })
}
$rec = [pscustomobject]@{
  tag = $Tag; app = $App; pkg = $Pkg; uid = $Uid; at = (Get-Date).ToString('s'); note = $Note
  sec = $Sec; rounds = $Rounds; layerKey = $LayerKey; med = $med; data = $rows
}
($rec | ConvertTo-Json -Depth 8 -Compress) | Add-Content -LiteralPath $jsonl -Encoding utf8
Write-Host ("# MEDIAN sent={0}Mbps pcCPU={1}core sys={2}% nvenc={3}% {4}W pcMem={5}MB phCPU={6}% pss={7}MB {8}C {9}mW comp={10}fps p95={11} jank={12}%" -f `
    $med.sentMbps, $med.pcCores, $med.sysCpuPct, $med.nvenc, $med.watts, $med.pcWsMB, $med.phCpuPct, $med.pssMB, $med.tempC, $med.curMw, $med.compositeFps, $med.p95Ms, $med.jankPct)
Write-Host ("# saved -> " + $jsonl)
