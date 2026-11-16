# analyze-detail.ps1 -- compare two screenshots: high-frequency detail and motion visibility (ASCII only, inline math for speed)
param(
  [string]$A = '',
  [string]$B = '',
  [string]$Tag = 'detail'
)
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Drawing

function Load-Bytes($path) {
  $bmp = [System.Drawing.Bitmap]::FromFile($path)
  $rect = New-Object System.Drawing.Rectangle 0, 0, $bmp.Width, $bmp.Height
  $d = $bmp.LockBits($rect, [System.Drawing.Imaging.ImageLockMode]::ReadOnly, [System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
  $buf = New-Object byte[] ($d.Stride * $d.Height)
  [System.Runtime.InteropServices.Marshal]::Copy($d.Scan0, $buf, 0, $buf.Length)
  $bmp.UnlockBits($d)
  $r = @{ buf = $buf; stride = $d.Stride; w = $bmp.Width; h = $bmp.Height }
  $bmp.Dispose()
  return $r
}

$pa = Load-Bytes $A
$hasB = $false
$pb = $null
if ($B -and (Test-Path $B)) { $pb = Load-Bytes $B; $hasB = $true }

# --- find content rect: first row with a long bright run (page border) ---
$rect = $null
for ($y = 0; $y -lt $pa.h; $y += 2) {
  $run = 0; $best = 0; $bs = -1; $be = -1; $start = -1
  $row = $y * $pa.stride
  for ($x = 0; $x -lt $pa.w; $x += 2) {
    $i = $row + $x * 3
    $b = ($pa.buf[$i] + $pa.buf[$i + 1] + $pa.buf[$i + 2]) / 3.0
    if ($b -gt 190) { if ($run -eq 0) { $start = $x }; $run++ }
    else { if ($run -gt $best) { $best = $run; $bs = $start; $be = $x - 2 }; $run = 0 }
  }
  if ($run -gt $best) { $best = $run; $bs = $start; $be = $pa.w - 2 }
  if (($best * 2) -ge [int]($pa.w * 0.5)) { $rect = @{ top = $y; left = $bs; right = $be }; break }
}
if (-not $rect) { Write-Host ("# " + $Tag + ": content rect not found"); exit 1 }

$cw = $rect.right - $rect.left
$ch = $pa.h - $rect.top
Write-Host ("# " + $Tag + "  shot " + $pa.w + "x" + $pa.h + "  content x[" + $rect.left + ".." + $rect.right + "] top=" + $rect.top)

function Stats($y0, $y1) {
  $grad = 0.0; $diff = 0.0; $n = 0
  for ($y = $y0; $y -le $y1; $y += 32) {
    $row = $y * $pa.stride
    for ($x = $rect.left + 20; $x -le $rect.right - 20; $x += 8) {
      $i = $row + $x * 3
      $j = $i + 3
      $g1 = 0.299 * $pa.buf[$i] + 0.587 * $pa.buf[$i + 1] + 0.114 * $pa.buf[$i + 2]
      $g2 = 0.299 * $pa.buf[$j] + 0.587 * $pa.buf[$j + 1] + 0.114 * $pa.buf[$j + 2]
      $grad += [math]::Abs($g1 - $g2)
      if ($hasB) {
        $k = $y * $pb.stride + $x * 3
        $gb = 0.299 * $pb.buf[$k] + 0.587 * $pb.buf[$k + 1] + 0.114 * $pb.buf[$k + 2]
        $diff += [math]::Abs($g1 - $gb)
      }
      $n++
    }
  }
  if ($n -eq 0) { return @{ grad = 0; diff = 0; n = 0 } }
  return @{ grad = [math]::Round($grad / $n, 1); diff = [math]::Round($diff / $n, 1); n = $n }
}

$bands = @(
  @{ name = 'stripe-1px-moving'; y0 = 0.10; y1 = 0.35 },
  @{ name = 'checker-2px-static'; y0 = 0.40; y1 = 0.65 },
  @{ name = 'liveness-block';    y0 = 0.70; y1 = 0.85 }
)
foreach ($b in $bands) {
  $y0 = [int]($rect.top + $ch * $b.y0)
  $y1 = [int]($rect.top + $ch * $b.y1)
  $s = Stats $y0 $y1
  Write-Host ("  " + $b.name.PadRight(20) + " hgrad=" + $s.grad + "  diff2frames=" + $s.diff + "  samples=" + $s.n)
}
