# input-latency-probe.ps1 -- measure tap -> PC screen response (ASCII only)
#
# Requires: kiosk showing test-tools/input-latency.html (full-screen solid colour,
#           flips black<->white on pointerdown / mousedown / touchstart).
# Method: poll one pixel at the PC screen centre; when the colour flips, record the time.
#         The number includes the adb tap command overhead (same for both apps).
param(
  [int]$N = 5,
  [int]$TimeoutMs = 3000,
  [string]$TapX = '1177',
  [string]$TapY = '540',
  [string]$Tag = 'input',
  [string]$Note = ''
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }
$runs = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.p1-avsync\netlab\runs'))
if (-not (Test-Path $runs)) { New-Item -ItemType Directory -Force -Path $runs | Out-Null }
Add-Type -AssemblyName System.Drawing
if (-not ('DpiAware2' -as [type])) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DpiAware2 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
}
[DpiAware2]::SetProcessDPIAware() | Out-Null

$bmp = New-Object System.Drawing.Bitmap 1, 1
$g = [System.Drawing.Graphics]::FromImage($bmp)
function Read-CenterPixel {
  $g.CopyFromScreen(1280, 800, 0, 0, (New-Object System.Drawing.Size 1, 1))
  $c = $bmp.GetPixel(0, 0)
  return ($c.R + $c.G + $c.B) / 3
}

Write-Host ("# input-latency tag=$Tag n=$N tap=($TapX,$TapY)")
$res = @()
for ($i = 1; $i -le $N; $i++) {
  $before = Read-CenterPixel
  # make sure we start from a stable colour
  Start-Sleep -Milliseconds 250
  $before = Read-CenterPixel
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $t0 = [DateTime]::UtcNow
  & $adb shell "input tap $TapX $TapY" | Out-Null
  $adbMs = $sw.ElapsedMilliseconds
  $flipped = $false
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    $now = Read-CenterPixel
    if ([math]::Abs($now - $before) -gt 60) { $flipped = $true; break }
    Start-Sleep -Milliseconds 5
  }
  $sw.Stop()
  if ($flipped) {
    $lat = $sw.ElapsedMilliseconds
    $res += $lat
    Write-Host ("  [{0}] flip detected after {1} ms  (adb cmd {2} ms)" -f $i, $lat, $adbMs)
  } else {
    Write-Host ("  [{0}] NO flip within {1} ms (adb cmd {2} ms)" -f $i, $TimeoutMs, $adbMs)
  }
  # wait for the colour to settle before the next sample (the next tap flips it back)
  Start-Sleep -Milliseconds 600
}
$g.Dispose(); $bmp.Dispose()
if ($res.Count -gt 0) {
  $sorted = @($res | Sort-Object)
  $median = $sorted[[Math]::Floor($sorted.Count / 2)]
  Write-Host ("# input latency median={0}ms min={1} max={2} samples={3}" -f $median, $sorted[0], $sorted[$sorted.Count - 1], ($res -join ','))
  $rec = [pscustomobject]@{ tag = $Tag; at = (Get-Date).ToString('s'); note = $Note; samples = $res; medianMs = $median }
  ($rec | ConvertTo-Json -Compress) | Add-Content -LiteralPath (Join-Path $runs 'input-latency.jsonl') -Encoding utf8
} else { Write-Host '# no flips detected' }
