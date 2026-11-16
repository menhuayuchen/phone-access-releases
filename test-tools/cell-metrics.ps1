# cell-metrics.ps1 -- objective one-cell measurement for light-screen vs UU remote
# ASCII only on purpose (safe for PS 5.1 and PS 7, no BOM needed for ASCII).
# All numbers are measured outside the app: never trust an in-app HUD.
#
# example:
#   pwsh cell-metrics.ps1 -App uu -Pkg com.netease.uuremote -Uid 10462 -PsName '^GameViewer' `
#       -Layer 'b7b2bfc SurfaceView[...](BLAST)#344218' -Sec 15 -Rounds 3 -Tag c3-uu
#   pwsh cell-metrics.ps1 -App lightscreen -Pkg com.lightscreen.app -Uid 10472 `
#       -PsName '^(node|rtc-h264|capture|audio|supervise|ffmpeg)$' -PsPath PhoneAccess `
#       -Gfx com.lightscreen.app -Sec 15 -Rounds 3 -Tag c3-ls
param(
  [string]$App = 'uu',
  [string]$Pkg = '',
  [string]$Uid = '',
  [string]$PsName = '',
  [string]$PsPath = '',
  [string]$Layer = '',
  [string]$Gfx = '',
  [double]$Sec = 15,
  [int]$Rounds = 3,
  [double]$FpsSec = 3,
  [string]$Tag = 'cell',
  [string]$Note = ''
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }
$runs = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.p1-avsync\netlab\runs'))
if (-not (Test-Path $runs)) { New-Item -ItemType Directory -Force -Path $runs | Out-Null }
$jsonl = Join-Path $runs 'cells.jsonl'

function Get-PcBytes {
  $s = Get-NetAdapterStatistics -Name 'WLAN'
  return @([double]$s.SentBytes, [double]$s.ReceivedBytes)
}
function Get-Gpu {
  $g = & nvidia-smi --query-gpu=utilization.gpu,utilization.encoder,power.draw --format=csv,noheader,nounits
  if (-not $g) { return @($null, $null, $null) }
  $p = ($g -join '') -split ',\s*'
  return @([double]$p[0], [double]$p[1], [double]$p[2])
}
function Get-ProcCpu {
  $n = $PsName
  $p = $PsPath
  $sum = 0.0
  $cnt = 0
  Get-Process | ForEach-Object {
    $x = $_
    $path = ''
    try { $path = $x.Path } catch {}
    if ($path) {
      if ((-not $n) -or ($x.ProcessName -match $n)) {
        if ((-not $p) -or ($path -match $p)) {
          $v = 0.0
          try { $v = [double]$x.CPU } catch {}
          $sum += $v
          $cnt++
        }
      }
    }
  }
  return @($sum, $cnt)
}
function Get-PhoneCpu {
  $out = & $adb shell "top -b -n 1 -o %CPU,ARGS"
  $sum = 0.0
  $cnt = 0
  foreach ($ln in $out) {
    if ($ln -match '^\s*([\d.]+)\s+(\S.*)$') {
      $c = [double]$Matches[1]
      $a = $Matches[2].Trim()
      if ($a -eq $Pkg -or $a.StartsWith($Pkg + ':')) { $sum += $c; $cnt++ }
    }
  }
  return @($sum, $cnt)
}
function Get-PhoneSnap {
  $o = @{ cpuPct = $null; procs = 0; pssMB = $null; tempC = $null; level = $null; rx = $null; tx = $null }
  $c = Get-PhoneCpu
  $o.cpuPct = [math]::Round($c[0], 1)
  $o.procs = $c[1]
  if ($Pkg) {
    $mem = (& $adb shell "dumpsys meminfo $Pkg | grep 'TOTAL PSS'") -join ' '
    $m = [regex]::Match($mem, 'TOTAL PSS:\s*(\d+)')
    if ($m.Success) { $o.pssMB = [math]::Round([double]$m.Groups[1].Value / 1024, 0) }
  }
  $bat = (& $adb shell "dumpsys battery") -join ' '
  $t = [regex]::Match($bat, 'temperature:\s*(\d+)')
  if ($t.Success) { $o.tempC = [double]$t.Groups[1].Value / 10 }
  $l = [regex]::Match($bat, 'level:\s*(\d+)')
  if ($l.Success) { $o.level = [int]$l.Groups[1].Value }
  $net = (& $adb shell "cat /proc/net/dev | grep wlan0") -join ' '
  if ($net -match 'wlan0:(.+)$') {
    $f = ($Matches[1].Trim() -split '\s+')
    if ($f.Count -ge 9) { $o.rx = [double]$f[0]; $o.tx = [double]$f[8] }
  }
  return $o
}
function Get-DecSnap {
  if (-not $Uid) { return @() }
  $out = & $adb shell "dumpsys media.metrics"
  $list = New-Object System.Collections.ArrayList
  $needle = ', 0, ' + $Uid + ')'
  foreach ($ln in $out) {
    if ($ln -notmatch '^\s*\d+: \{codec,') { continue }
    if (-not $ln.Contains($needle)) { continue }
    $mw = [regex]::Match($ln, 'mediacodec\.width=(\d+)')
    $mh = [regex]::Match($ln, 'mediacodec\.height=(\d+)')
    if (-not ($mw.Success -and $mh.Success)) { continue }
    $ml = [regex]::Match($ln, 'mediacodec\.lifetimeMs=(\d+)')
    $life = if ($ml.Success) { [double]$ml.Groups[1].Value } else { 0 }
    [void]$list.Add([pscustomobject]@{ w = [int]$mw.Groups[1].Value; h = [int]$mh.Groups[1].Value; life = $life })
  }
  $sorted = $list | Sort-Object -Property life -Descending
  $seen = @{}
  $res = New-Object System.Collections.ArrayList
  foreach ($x in $sorted) {
    $k = "$($x.w)x$($x.h)"
    if ($seen.ContainsKey($k)) { continue }
    $seen[$k] = 1
    [void]$res.Add($x)
    if ($res.Count -ge 4) { break }
  }
  return $res
}
function Get-SfFps {
  if (-not $Layer) { return $null }
  & $adb shell "dumpsys SurfaceFlinger --latency-clear '$Layer'" | Out-Null
  Start-Sleep -Milliseconds ([int]($FpsSec * 1000))
  $out = & $adb shell "dumpsys SurfaceFlinger --latency '$Layer'"
  $rows = @($out | Where-Object { $_ -match '^\s*\d+\s+\d+\s+\d+\s*$' })
  if ($rows.Count -lt 2) { return $null }
  $a = [double](($rows[0].Trim() -split '\s+')[0])
  $b = [double](($rows[$rows.Count - 1].Trim() -split '\s+')[0])
  $span = ($b - $a) / 1e9
  if ($span -le 0) { return $null }
  return [math]::Round($rows.Count / $span, 1)
}
function Get-GfxFps {
  if (-not $Gfx) { return $null }
  $a = (& $adb shell "dumpsys gfxinfo $Gfx | grep 'Total frames rendered'") -join ' '
  $m1 = [regex]::Match($a, 'Total frames rendered:\s*(\d+)')
  Start-Sleep -Milliseconds ([int]($FpsSec * 1000))
  $b = (& $adb shell "dumpsys gfxinfo $Gfx | grep 'Total frames rendered'") -join ' '
  $m2 = [regex]::Match($b, 'Total frames rendered:\s*(\d+)')
  if (-not ($m1.Success -and $m2.Success)) { return $null }
  $d = [double]$m2.Groups[1].Value - [double]$m1.Groups[1].Value
  return [math]::Round($d / $FpsSec, 1)
}

Write-Host ("# tag=$Tag app=$App pkg=$Pkg sec=$Sec rounds=$Rounds layer=$Layer gfx=$Gfx note=$Note")
$rows = New-Object System.Collections.ArrayList
for ($i = 1; $i -le $Rounds; $i++) {
  $aB = Get-PcBytes
  $aP = Get-ProcCpu
  $aPh = Get-PhoneSnap
  $aD = Get-DecSnap
  $t0 = Get-Date
  Start-Sleep -Seconds ([int]$Sec)
  $bB = Get-PcBytes
  $bP = Get-ProcCpu
  $bPh = Get-PhoneSnap
  $dt = ((Get-Date) - $t0).TotalSeconds
  $g = Get-Gpu
  $fps = if ($Layer) { Get-SfFps } elseif ($Gfx) { Get-GfxFps } else { $null }
  $dec = Get-DecSnap
  if (-not $dec -or $dec.Count -eq 0) { $dec = $aD }
  $decStr = if ($dec -and $dec.Count -gt 0) { ($dec | ForEach-Object { "$($_.w)x$($_.h)" }) -join ' ' } else { '' }
  $row = [pscustomobject]@{
    round      = $i
    sec        = [math]::Round($dt, 1)
    sentMbps   = [math]::Round((($bB[0] - $aB[0]) / $dt) * 8 / 1048576, 2)
    recvMbps   = [math]::Round((($bB[1] - $aB[1]) / $dt) * 8 / 1048576, 2)
    pcCores    = [math]::Round(($bP[0] - $aP[0]) / $dt, 2)
    pcProcs    = $bP[1]
    nvenc      = $g[1]
    gpuUtil    = $g[0]
    watts      = $g[2]
    phoneCpu   = $bPh.cpuPct
    phoneProcs = $bPh.procs
    pssMB      = $bPh.pssMB
    tempC      = $bPh.tempC
    batLevel   = $bPh.level
    phRxMbps   = [math]::Round((($bPh.rx - $aPh.rx) / $dt) * 8 / 1048576, 2)
    phTxMbps   = [math]::Round((($bPh.tx - $aPh.tx) / $dt) * 8 / 1048576, 2)
    fps        = $fps
    decoded    = $decStr
  }
  [void]$rows.Add($row)
  Write-Host ("[{0}] sent={1}Mbps phRx={2} pcCPU={3}core nvenc={4}% gpu={5}% {6}W phCPU={7}%(x{8}) pss={9}MB {10}C bat={11}% fps={12} dec={13}" -f `
      $row.round, $row.sentMbps, $row.phRxMbps, $row.pcCores, $row.nvenc, $row.gpuUtil, $row.watts, `
      $row.phoneCpu, $row.phoneProcs, $row.pssMB, $row.tempC, $row.batLevel, $row.fps, $row.decoded)
}
function Get-Med($arr) {
  $a = @($arr | Where-Object { $_ -ne $null } | Sort-Object)
  if ($a.Count -eq 0) { return $null }
  return $a[[Math]::Floor($a.Count / 2)]
}
$med = [pscustomobject]@{
  sentMbps = Get-Med ($rows | ForEach-Object { $_.sentMbps })
  pcCores  = Get-Med ($rows | ForEach-Object { $_.pcCores })
  nvenc    = Get-Med ($rows | ForEach-Object { $_.nvenc })
  phoneCpu = Get-Med ($rows | ForEach-Object { $_.phoneCpu })
  pssMB    = Get-Med ($rows | ForEach-Object { $_.pssMB })
  fps      = Get-Med ($rows | ForEach-Object { $_.fps })
}
$sum = [pscustomobject]@{
  tag  = $Tag
  app  = $App
  pkg  = $Pkg
  at   = (Get-Date).ToString('s')
  note = $Note
  sec  = $Sec
  med  = $med
  rounds = $rows
}
($sum | ConvertTo-Json -Depth 6 -Compress) | Add-Content -LiteralPath $jsonl -Encoding utf8
Write-Host ("# MEDIAN sent={0} pcCPU={1} nvenc={2} phCPU={3} pss={4} fps={5}" -f `
    $med.sentMbps, $med.pcCores, $med.nvenc, $med.phoneCpu, $med.pssMB, $med.fps)
Write-Host ("# saved -> " + $jsonl)
