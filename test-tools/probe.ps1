# probe.ps1 -- rigorous frame-rate / stability / load probe (ASCII only)
#
# Measures, outside the app (never trust a HUD):
#   A) bitrate + load sampling over -Duration seconds (stability: mean/sd/min/max)
#   B) presented frame rate + frame-interval jitter from SurfaceFlinger (P50/P95/max, jank)
#   C) decoder session stats from media.metrics (real stream resolution + average decode fps)
#   D) display refresh period reported by SurfaceFlinger
#
# usage:
#   Set-ExecutionPolicy -Scope Process Bypass -Force
#   .\probe.ps1 -App uu -Pkg com.netease.uuremote -Uid 10462 -PsName '^GameViewer' `
#       -Layer '<sf layer>' -Duration 60 -SampleSec 3 -FpsSec 3 -Tag uu-scroll
param(
  [string]$App = 'uu',
  [string]$Pkg = '',
  [string]$Uid = '',
  [string]$PsName = '',
  [string]$PsPath = '',
  [string]$Layer = '',
  [int]$Duration = 60,
  [int]$SampleSec = 3,
  [double]$FpsSec = 3,
  [string]$Tag = 'probe',
  [string]$Note = ''
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }
$runs = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.p1-avsync\netlab\runs'))
if (-not (Test-Path $runs)) { New-Item -ItemType Directory -Force -Path $runs | Out-Null }
$jsonl = Join-Path $runs 'probes.jsonl'

function Get-Sent {
  $s = Get-NetAdapterStatistics -Name 'WLAN'
  return [double]$s.SentBytes
}
function Get-PhoneRx {
  $net = (& $adb shell "cat /proc/net/dev | grep wlan0") -join ' '
  if ($net -match 'wlan0:(.+)$') {
    $f = ($Matches[1].Trim() -split '\s+')
    if ($f.Count -ge 1) { return [double]$f[0] }
  }
  return $null
}
function Get-Gpu {
  $g = & nvidia-smi --query-gpu=utilization.gpu,utilization.encoder,power.draw --format=csv,noheader,nounits
  if (-not $g) { return @($null, $null, $null) }
  $p = ($g -join '') -split ',\s*'
  return @([double]$p[0], [double]$p[1], [double]$p[2])
}
function Get-ProcCpu {
  $sum = 0.0; $cnt = 0
  Get-Process | ForEach-Object {
    $x = $_; $path = ''
    try { $path = $x.Path } catch {}
    if ($path) {
      if ((-not $PsName) -or ($x.ProcessName -match $PsName)) {
        if ((-not $PsPath) -or ($path -match $PsPath)) {
          $v = 0.0; try { $v = [double]$x.CPU } catch {}
          $sum += $v; $cnt++
        }
      }
    }
  }
  return @($sum, $cnt)
}
function Get-PhoneCpu {
  $out = & $adb shell "top -b -n 1 -o %CPU,ARGS"
  $sum = 0.0; $cnt = 0
  foreach ($ln in $out) {
    if ($ln -match '^\s*([\d.]+)\s+(\S.*)$') {
      $c = [double]$Matches[1]; $a = $Matches[2].Trim()
      if ($a -eq $Pkg -or $a.StartsWith($Pkg + ':')) { $sum += $c; $cnt++ }
    }
  }
  return @($sum, $cnt)
}
function Get-PhoneLoad {
  $o = @{ cpuPct = $null; procs = 0; pssMB = $null; tempC = $null; level = $null }
  $c = Get-PhoneCpu
  $o.cpuPct = [math]::Round($c[0], 1); $o.procs = $c[1]
  if ($Pkg) {
    $mem = (& $adb shell "dumpsys meminfo $Pkg | grep 'TOTAL PSS'") -join ' '
    $m = [regex]::Match($mem, 'TOTAL PSS:\s*(\d+)')
    if ($m.Success) { $o.pssMB = [math]::Round([double]$m.Groups[1].Value / 1024, 0) }
  }
  $bat = (& $adb shell "dumpsys battery") -join ' '
  $t = [regex]::Match($bat, 'temperature:\s*(\d+)'); if ($t.Success) { $o.tempC = [double]$t.Groups[1].Value / 10 }
  $l = [regex]::Match($bat, 'level:\s*(\d+)'); if ($l.Success) { $o.level = [int]$l.Groups[1].Value }
  return $o
}
function Get-DecStats {
  if (-not $Uid) { return $null }
  $out = & $adb shell "dumpsys media.metrics"
  $needle = ', 0, ' + $Uid + ')'
  $best = $null
  foreach ($ln in $out) {
    if ($ln -notmatch '^\s*\d+: \{codec,') { continue }
    if (-not $ln.Contains($needle)) { continue }
    $mw = [regex]::Match($ln, 'mediacodec\.width=(\d+)')
    $mh = [regex]::Match($ln, 'mediacodec\.height=(\d+)')
    $ml = [regex]::Match($ln, 'mediacodec\.lifetimeMs=(\d+)')
    $mf = [regex]::Match($ln, 'mediacodec\.vencode\.frames=(\d+)')
    $mi = [regex]::Match($ln, 'mediacodec\.video\.input\.frames=(\d+)')
    if (-not ($mw.Success -and $mh.Success -and $ml.Success)) { continue }
    $life = [double]$ml.Groups[1].Value
    if ($best -eq $null -or $life -gt $best.life) {
      $best = [pscustomobject]@{
        w = [int]$mw.Groups[1].Value; h = [int]$mh.Groups[1].Value; life = $life
        vf = if ($mf.Success) { [int]$mf.Groups[1].Value } else { 0 }
        inf = if ($mi.Success) { [int]$mi.Groups[1].Value } else { 0 }
      }
    }
  }
  if ($best) {
    $decFps = $null; $inFps = $null
    if ($best.life -gt 0) {
      if ($best.vf -gt 0) { $decFps = [math]::Round($best.vf / ($best.life / 1000), 1) }
      if ($best.inf -gt 0) { $inFps = [math]::Round($best.inf / ($best.life / 1000), 1) }
    }
    $best | Add-Member -NotePropertyName decFps -NotePropertyValue $decFps
    $best | Add-Member -NotePropertyName inFps -NotePropertyValue $inFps
  }
  return $best
}
function Get-FrameStats {
  if (-not $Layer) { return $null }
  & $adb shell "dumpsys SurfaceFlinger --latency-clear '$Layer'" | Out-Null
  Start-Sleep -Milliseconds ([int]($FpsSec * 1000))
  $out = & $adb shell "dumpsys SurfaceFlinger --latency '$Layer'"
  $refresh = $null
  $rows = @()
  $i = 0
  foreach ($ln in $out) {
    $i++
    if ($i -eq 1 -and $ln -match '^\s*(\d+)\s*$') { $refresh = [math]::Round([double]$Matches[1] / 1e6, 2); continue }
    if ($ln -match '^\s*\d+\s+\d+\s+\d+\s*$') { $rows += $ln.Trim() }
  }
  if ($rows.Count -lt 2) { return [pscustomobject]@{ frames = $rows.Count; fps = $null; refreshMs = $refresh } }
  $ts = @()
  foreach ($r in $rows) { $ts += [double](($r -split '\s+')[0]) }
  $intervals = @()
  for ($k = 1; $k -lt $ts.Count; $k++) { $intervals += ($ts[$k] - $ts[$k - 1]) / 1e6 }
  $span = ($ts[$ts.Count - 1] - $ts[0]) / 1e9
  $sorted = @($intervals | Sort-Object)
  $p50 = $sorted[[Math]::Floor($sorted.Count * 0.5)]
  $p95 = $sorted[[Math]::Floor($sorted.Count * 0.95)]
  $mean = ($intervals | Measure-Object -Average).Average
  $jank = @($intervals | Where-Object { $_ -gt 1.5 * $p50 }).Count
  return [pscustomobject]@{
    frames = $rows.Count
    spanSec = [math]::Round($span, 2)
    fps = [math]::Round($rows.Count / $span, 1)
    refreshMs = $refresh
    meanMs = [math]::Round($mean, 2)
    p50Ms = [math]::Round($p50, 2)
    p95Ms = [math]::Round($p95, 2)
    maxMs = [math]::Round(($sorted[$sorted.Count - 1]), 2)
    jankPct = [math]::Round(100 * $jank / $intervals.Count, 1)
  }
}

Write-Host ("# probe tag=$Tag app=$App duration=$Duration s sample=$SampleSec s")
$samples = @()
$t0 = Get-Date
$prevSent = Get-Sent
$prevRx = Get-PhoneRx
$prevCpu = Get-ProcCpu
while (((Get-Date) - $t0).TotalSeconds -lt $Duration) {
  Start-Sleep -Seconds $SampleSec
  $sent = Get-Sent
  $rx = Get-PhoneRx
  $cpu = Get-ProcCpu
  $dt = $SampleSec
  $g = Get-Gpu
  $rxMbps = $null
  if ($rx -ne $null -and $prevRx -ne $null) { $rxMbps = [math]::Round((($rx - $prevRx) / $dt) * 8 / 1048576, 2) }
  $samples += [pscustomobject]@{
    sentMbps = [math]::Round((($sent - $prevSent) / $dt) * 8 / 1048576, 2)
    phRxMbps = $rxMbps
    pcCores  = [math]::Round(($cpu[0] - $prevCpu[0]) / $dt, 2)
    nvenc    = $g[1]
    gpuUtil  = $g[0]
    watts    = $g[2]
  }
  $prevSent = $sent; $prevRx = $rx; $prevCpu = $cpu
}
$bits = @($samples | ForEach-Object { $_.sentMbps })
$stat = $bits | Measure-Object -Average -Minimum -Maximum
$mean = $stat.Average
$sd = 0
if ($bits.Count -gt 1) {
  $sq = 0.0
  foreach ($b in $bits) { $sq += ($b - $mean) * ($b - $mean) }
  $sd = [math]::Sqrt($sq / ($bits.Count - 1))
}
$coresAvg = ($samples | ForEach-Object { $_.pcCores } | Measure-Object -Average).Average
$nvencAvg = ($samples | ForEach-Object { $_.nvenc } | Measure-Object -Average).Average
$wattsAvg = ($samples | ForEach-Object { $_.watts } | Measure-Object -Average).Average
Write-Host ("A) bitrate mean={0} sd={1} min={2} max={3} Mbps ({4} samples x {5}s)" -f `
    [math]::Round($mean, 2), [math]::Round($sd, 2), [math]::Round($stat.Minimum, 2), [math]::Round($stat.Maximum, 2), $bits.Count, $SampleSec)
Write-Host ("   PC: cpu={0} cores  nvenc={1}%  power={2}W" -f [math]::Round($coresAvg, 2), [math]::Round($nvencAvg, 1), [math]::Round($wattsAvg, 1))
$load = Get-PhoneLoad
Write-Host ("   phone: cpu={0}%(x{1})  pss={2}MB  temp={3}C  battery={4}%" -f $load.cpuPct, $load.procs, $load.pssMB, $load.tempC, $load.level)

$fs = Get-FrameStats
if ($fs) {
  Write-Host ("B) presented frames: {0} frames / {1}s = {2} fps | refresh {3}ms | interval mean={4} P50={5} P95={6} max={7} ms | jank {8}%" -f `
      $fs.frames, $fs.spanSec, $fs.fps, $fs.refreshMs, $fs.meanMs, $fs.p50Ms, $fs.p95Ms, $fs.maxMs, $fs.jankPct)
} else { Write-Host 'B) presented frames: no layer, skipped' }

$dec = Get-DecStats
if ($dec) {
  Write-Host ("C) decoder session: {0}x{1}  life={2}s  frames={3}  => avg decode {4} fps (input {5} fps)" -f `
      $dec.w, $dec.h, [math]::Round($dec.life / 1000, 1), $dec.vf, $dec.decFps, $dec.inFps)
} else { Write-Host 'C) decoder session: no record' }

$rec = [pscustomobject]@{
  tag = $Tag; app = $App; at = (Get-Date).ToString('s'); note = $Note; duration = $Duration
  bitrate = [pscustomobject]@{ mean = [math]::Round($mean, 2); sd = [math]::Round($sd, 2); min = [math]::Round($stat.Minimum, 2); max = [math]::Round($stat.Maximum, 2); samples = $bits.Count }
  pc = [pscustomobject]@{ cores = [math]::Round($coresAvg, 2); nvenc = [math]::Round($nvencAvg, 1); watts = [math]::Round($wattsAvg, 1) }
  phone = $load
  frames = $fs
  decode = $dec
}
($rec | ConvertTo-Json -Depth 6 -Compress) | Add-Content -LiteralPath $jsonl -Encoding utf8
Write-Host ("# saved -> " + $jsonl)
