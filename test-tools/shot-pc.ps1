# shot-pc.ps1 -- capture the PC screen in PHYSICAL pixels (DPI aware) for image-quality reference
# usage: pwsh shot-pc.ps1 -Out 'D:\...\ref.png'
param([string]$Out = '', [switch]$PrintInfo)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
if (-not ('DpiAware3' -as [type])) {
  Add-Type @"
using System;
using System.Runtime.InteropServices;
public class DpiAware3 {
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
}
[DpiAware3]::SetProcessDPIAware() | Out-Null

# virtual screen bounds in physical px
$vs = [System.Windows.Forms.SystemInformation]::VirtualScreen
if ($PrintInfo) { Write-Host ("# screen {0}x{1} at {2},{3}" -f $vs.Width, $vs.Height, $vs.X, $vs.Y) }
if (-not $Out) {
  $Out = Join-Path ([System.IO.Path]::GetTempPath()) ('pcshot-' + (Get-Random) + '.png')
}
$bmp = New-Object System.Drawing.Bitmap $vs.Width, $vs.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($vs.X, $vs.Y, 0, 0, (New-Object System.Drawing.Size $vs.Width, $vs.Height))
$g.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host ($Out + " " + $vs.Width + "x" + $vs.Height)
