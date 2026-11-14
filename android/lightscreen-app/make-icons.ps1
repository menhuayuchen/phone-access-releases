<#
.SYNOPSIS
    按轻屏官网的品牌标志生成 Android 图标。

.DESCRIPTION
    图形**完全照抄官网**（menhuayuchen.github.io/phone-access-releases/light-screen/）：

        .brand__m  viewBox 0 0 20 20
          rect  0.5  0.5  8x8   currentColor          # 左上（象牙）
          rect 11.5  0.5  8x8   currentColor 30%      # 右上
          rect  0.5 11.5  8x8   currentColor 30%      # 左下
          rect 11.5 11.5  8x8   #0BD8B6               # 右下（青绿）

        favicon 64x64：底色 #05070A，四块 19x19，位置 11/34

    注意：官网实际用的是 **#0BD8B6**（偏青绿），不是旧 mock 里的 #008573。
    底色 #05070A、象牙 #EEEEEC，均取自线上 favicon。

.NOTES
    UTF-8 with BOM，PowerShell 5.1。不要写 JS 风格 // 注释。
#>
param(
    [string]$ResRoot = 'D:\android-toolchain\lightscreen-app\app\src\main\res'
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$Bg = [System.Drawing.Color]::FromArgb(255, 0x05, 0x07, 0x0A)
$Ivory = [System.Drawing.Color]::FromArgb(255, 0xEE, 0xEE, 0xEC)
$Teal = [System.Drawing.Color]::FromArgb(255, 0x0B, 0xD8, 0xB6)

function New-RoundedPath([single]$x, [single]$y, [single]$w, [single]$h, [single]$r) {
    $p = New-Object System.Drawing.Drawing2D.GraphicsPath
    $d = $r * 2
    $p.AddArc($x, $y, $d, $d, 180, 90)
    $p.AddArc($x + $w - $d, $y, $d, $d, 270, 90)
    $p.AddArc($x + $w - $d, $y + $h - $d, $d, $d, 0, 90)
    $p.AddArc($x, $y + $h - $d, $d, $d, 90, 90)
    $p.CloseFigure()
    return $p
}

<#
  按 favicon 的 64 网格比例画四个方块。
  $inset   方块区域占画布的比例（自适应前景用 0.62 以落在安全区）
  $bgRound 画圆角深色底（传统图标）/ true
#>
function New-Icon([int]$size, [bool]$glyphOnly, [double]$inset, [bool]$bgRound, [string]$outFile) {
    $bmp = New-Object System.Drawing.Bitmap($size, $size)
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)

    if (-not $glyphOnly) {
        if ($bgRound) {
            $pad = [single]($size * 0.015)
            $rp = New-RoundedPath $pad $pad ($size - 2 * $pad) ($size - 2 * $pad) ([single]($size * 0.22))
            $brushBg = New-Object System.Drawing.SolidBrush($Bg)
            $g.FillPath($brushBg, $rp)
            $brushBg.Dispose()
            $rp.Dispose()
        } else {
            $g.Clear($Bg)
        }
    }

    $area = [single]($size * $inset)
    $ox = [single](($size - $area) / 2)
    $oy = [single](($size - $area) / 2)
    # favicon 是 64 网格（内容占 11..53），所以按 64 归一化，留出天然边距
    $unit = [single]($area / 64.0)
    $blk = [single](19 * $unit)
    $p1 = [single](11 * $unit)
    $p2 = [single](34 * $unit)

    $bIvory = New-Object System.Drawing.SolidBrush($Ivory)
    $bDim = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(77, 0xEE, 0xEE, 0xEC))
    $bTeal = New-Object System.Drawing.SolidBrush($Teal)

    $g.FillRectangle($bIvory, [single]($ox + $p1), [single]($oy + $p1), $blk, $blk)
    $g.FillRectangle($bDim, [single]($ox + $p2), [single]($oy + $p1), $blk, $blk)
    $g.FillRectangle($bDim, [single]($ox + $p1), [single]($oy + $p2), $blk, $blk)
    $g.FillRectangle($bTeal, [single]($ox + $p2), [single]($oy + $p2), $blk, $blk)

    $bIvory.Dispose(); $bDim.Dispose(); $bTeal.Dispose()

    $dir = Split-Path -Parent $outFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    $g.Dispose()
    $bmp.Save($outFile, [System.Drawing.Imaging.ImageFormat]::Png)
    $bmp.Dispose()
}

$sizes = @{ 'mipmap-mdpi' = 48; 'mipmap-hdpi' = 72; 'mipmap-xhdpi' = 96; 'mipmap-xxhdpi' = 144; 'mipmap-xxxhdpi' = 192 }
foreach ($k in $sizes.Keys) { New-Icon $sizes[$k] $false 0.80 $true (Join-Path $ResRoot ($k + '\ic_launcher.png')) }
Write-Host '  [icon] 传统图标 5 档'

New-Icon 432 $true 0.62 $false (Join-Path $ResRoot 'drawable-nodpi\ic_launcher_fg.png')
Write-Host '  [icon] 自适应前景 432px'

$anydpi = Join-Path $ResRoot 'mipmap-anydpi-v26'
if (-not (Test-Path -LiteralPath $anydpi)) { New-Item -ItemType Directory -Force -Path $anydpi | Out-Null }
$adaptive = @'
<?xml version="1.0" encoding="utf-8"?>
<!-- 2026-11-12：自适应图标。图形与配色照抄官网品牌标志：
     底色 #05070A，2x2 四块（左上象牙实心 / 右上与左下 30% / 右下青绿 #0BD8B6）。 -->
<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/ic_launcher_background" />
    <foreground android:drawable="@drawable/ic_launcher_fg" />
</adaptive-icon>
'@
[System.IO.File]::WriteAllText((Join-Path $anydpi 'ic_launcher.xml'), $adaptive, (New-Object System.Text.UTF8Encoding($false)))

$colors = @'
<?xml version="1.0" encoding="utf-8"?>
<resources>
    <!-- 取值来源：轻屏官网 favicon 与 .brand__m -->
    <color name="ic_launcher_background">#05070A</color>
    <color name="brand_teal">#0BD8B6</color>
    <color name="brand_ivory">#EEEEEC</color>
</resources>
'@
[System.IO.File]::WriteAllText((Join-Path $ResRoot 'values\colors.xml'), $colors, (New-Object System.Text.UTF8Encoding($false)))
Write-Host '[OK] 图标已按官网重做'
