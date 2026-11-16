# latency-probe.ps1 -- end-to-end latency via a decodable millisecond bar (ASCII only)
#
# Requires: kiosk showing test-tools/latency-bar.html on the PC.
# Method:
#   phone screenshot -> decode "milliseconds shown on screen" from the bar length
#   latency = (PC time when the capture was issued + capture offset) - (shown time)
# Accuracy is limited by the screencap instant (default offset 0.15s, see -CaptureOffsetSec).
param(
  [int]$N = 5,
  [double]$CaptureOffsetSec = 0.15,
  [string]$Tag = 'latency',
  [string]$Note = ''
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }
$runs = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\.p1-avsync\netlab\runs'))
if (-not (Test-Path $runs)) { New-Item -ItemType Directory -Force -Path $runs | Out-Null }
Add-Type -AssemblyName System.Drawing

function Get-BitmapBytes($bmp) {
  $rect = New-Object System.Drawing.Rectangle 0, 0, $bmp.Width, $bmp.Height
  $d = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $buf = New-Object byte[] ($d.Stride * $d.Height)
  [System.Runtime.InteropServices.Marshal]::Copy($d.Scan0, $buf, 0, $buf.Length)
  $bmp.UnlockBits($d)
  return @{ buf = $buf; stride = $d.Stride; w = $bmp.Width; h = $bmp.Height }
}
function Is-Bright($p, $i) {
  return ($p.buf[$i] -gt 190 -and $p.buf[$i + 1] -gt 190 -and $p.buf[$i + 2] -gt 190)
}
function Find-ContentRect($p) {
  # first row containing a bright run >= 50% of width = top border of the mirrored page
  $minRun = [int]($p.w * 0.5)
  $top = -1; $x0 = -1; $x1 = -1
  for ($y = 0; $y -lt $p.h; $y += 2) {
    $row = $y * $p.stride
    $run = 0; $start = -1; $bestRun = 0; $bestStart = -1; $bestEnd = -1
    for ($x = 0; $x -lt $p.w; $x += 2) {
      if (Is-Bright $p ($row + $x * 3)) {
        if ($run -eq 0) { $start = $x }
        $run++
      } else {
        if ($run -gt $bestRun) { $bestRun = $run; $bestStart = $start; $bestEnd = $x - 2 }
        $run = 0
      }
    }
    if ($run -gt $bestRun) { $bestRun = $run; $bestStart = $start; $bestEnd = $p.w - 2 }
    if (($bestRun * 2) -ge $minRun) { $top = $y; $x0 = $bestStart; $x1 = $bestEnd; break }
  }
  if ($top -lt 0) { return $null }
  # bottom border
  $bottom = $top
  for ($y = $p.h - 1; $y -ge $top; $y -= 2) {
    $row = $y * $p.stride
    $cnt = 0
    for ($x = $x0; $x -le $x1; $x += 2) { if (Is-Bright $p ($row + $x * 3)) { $cnt++ } }
    if ($cnt * 2 -ge $minRun) { $bottom = $y; break }
  }
  return @{ top = $top; bottom = $bottom; left = $x0; right = $x1 }
}
function Find-BarRatio($p, $rect) {
  $midY = [int](($rect.top + $rect.bottom) / 2)
  $row = $midY * $p.stride
  $full = $rect.right - $rect.left
  if ($full -le 0) { return $null }
  # skip the page border itself (a few px) on both sides
  $margin = [int]($full * 0.02)
  $from = $rect.left + $margin
  $to = $rect.right - $margin
  $last = -1
  for ($x = $from; $x -le $to; $x += 1) {
    if (Is-Bright $p ($row + $x * 3)) { $last = $x }
  }
  if ($last -lt 0) { return 0.0 }
  $r = ($last - $rect.left) / $full
  if ($r -gt 0.985) { $r = 0.985 }
  return [math]::Round($r, 5)
}

Write-Host ("# latency tag=$Tag n=$N captureOffset={0}s" -f $CaptureOffsetSec)
$res = @()
for ($i = 1; $i -le $N; $i++) {
  $t0 = [DateTime]::UtcNow
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  & $adb shell "screencap -p /sdcard/lb.png" | Out-Null
  $sw.Stop()
  $tAfter = [DateTime]::UtcNow
  $local = Join-Path $runs ("lb-" + $Tag + "-" + $i + ".png")
  & $adb pull /sdcard/lb.png $local 2>&1 | Out-Null
  $bmp = [System.Drawing.Bitmap]::FromFile($local)
  $p = Get-BitmapBytes $bmp
  $rect = Find-ContentRect $p
  $ratio = $null
  if ($rect) { $ratio = Find-BarRatio $p $rect }
  $bmp.Dispose()
  if ($ratio -eq $null) { Write-Host ("  [{0}] decode failed (w={1} h={2})" -f $i, $p.w, $p.h); continue }
  $msShown = [int]([math]::Round($ratio * 1000))
  $tCap = $t0.AddSeconds($CaptureOffsetSec)
  $secBase = $tCap.Date.AddHours($tCap.Hour).AddMinutes($tCap.Minute).AddSeconds($tCap.Second)
  $shown = $secBase.AddMilliseconds($msShown)
  if ($shown -gt $tCap) { $shown = $shown.AddSeconds(-1) }
  $lat = [math]::Round(($tCap - $shown).TotalMilliseconds, 0)
  $res += $lat
  Write-Host ("  [{0}] shownMs={1,4}  barEnd={2}  rect={3}-{4}  capture@+{5}ms  captureDur={6}ms  => latency {7} ms" -f `
      $i, $msShown, $ratio, $rect.left, $rect.right, ($CaptureOffsetSec * 1000), $sw.ElapsedMilliseconds, $lat)
}
if ($res.Count -gt 0) {
  $sorted = @($res | Sort-Object)
  $median = $sorted[[Math]::Floor($sorted.Count / 2)]
  Write-Host ("# latency median={0}ms  min={1}  max={2}  samples={3}" -f $median, $sorted[0], $sorted[$sorted.Count - 1], ($res -join ','))
  $rec = [pscustomobject]@{ tag = $Tag; app = $Tag; at = (Get-Date).ToString('s'); note = $Note; captureOffsetMs = $CaptureOffsetSec * 1000; samples = $res; medianMs = $median }
  ($rec | ConvertTo-Json -Compress) | Add-Content -LiteralPath (Join-Path $runs 'latency.jsonl') -Encoding utf8
} else { Write-Host '# no samples decoded' }
