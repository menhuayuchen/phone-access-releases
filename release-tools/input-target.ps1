# Right-click / wheel / double-click target for tablet-side verification.
# ASCII only. Run: powershell -STA -NoProfile -ExecutionPolicy Bypass -File ls-tap-target.ps1 -Seconds 45
# Writes target coords to %TEMP%\ls-tap-coords.txt and events to %TEMP%\ls-tap-events.log
param([int]$Seconds = 45)

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DpiAware { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }
"@
[void][DpiAware]::SetProcessDPIAware()

$coordFile = Join-Path $env:TEMP 'ls-tap-coords.txt'
$eventFile = Join-Path $env:TEMP 'ls-tap-events.log'
Remove-Item $coordFile, $eventFile -ErrorAction SilentlyContinue

$form = New-Object System.Windows.Forms.Form
$form.Text = 'LS tap target'
$form.StartPosition = 'Manual'
$form.Location = New-Object System.Drawing.Point(260, 300)
$form.Size = New-Object System.Drawing.Size(700, 360)
$form.TopMost = $true
$form.BackColor = [System.Drawing.Color]::FromArgb(26, 26, 30)

$label = New-Object System.Windows.Forms.Label
$label.Text = 'click on me'
$label.ForeColor = [System.Drawing.Color]::LightGreen
$label.Font = New-Object System.Drawing.Font('Consolas', 18)
$label.AutoSize = $true
$label.Location = New-Object System.Drawing.Point(24, 16)
$form.Controls.Add($label)

$panel = New-Object System.Windows.Forms.Panel
$panel.Location = New-Object System.Drawing.Point(60, 70)
$panel.Size = New-Object System.Drawing.Size(560, 220)
$panel.BackColor = [System.Drawing.Color]::FromArgb(45, 45, 55)
$form.Controls.Add($panel)

$script:left = 0
$script:right = 0
$script:dbl = 0
$script:wheel = 0
function Note([string]$s) {
    Add-Content -Path $eventFile -Value ((Get-Date -Format 'HH:mm:ss.fff') + ' ' + $s)
}
$panel.Add_MouseDown({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { $script:left++; Note ('left-down #' + $script:left) }
    elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) { Note 'right-down' }
    elseif ($e.Button -eq [System.Windows.Forms.MouseButtons]::Middle) { Note 'middle-down' }
    $label.Text = 'L=' + $script:left + '  R=' + ($script:right) + '  D=' + $script:dbl + '  W=' + $script:wheel
})
$panel.Add_MouseUp({
    param($s, $e)
    if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Right) { $script:right++; Note ('right-up #' + $script:right) }
    $label.Text = 'L=' + $script:left + '  R=' + ($script:right) + '  D=' + $script:dbl + '  W=' + $script:wheel
})
$panel.Add_DoubleClick({
    $script:dbl++
    Note ('doubleclick #' + $script:dbl)
    $label.Text = 'L=' + $script:left + '  R=' + ($script:right) + '  D=' + $script:dbl + '  W=' + $script:wheel
})
$panel.Add_MouseWheel({
    param($s, $e)
    $script:wheel += $e.Delta
    Note ('wheel ' + $e.Delta)
    $label.Text = 'L=' + $script:left + '  R=' + ($script:right) + '  D=' + $script:dbl + '  W=' + $script:wheel
})

$form.Show()
[System.Windows.Forms.Application]::DoEvents()
$c = $panel.PointToScreen((New-Object System.Drawing.Point([int]($panel.Width / 2), [int]($panel.Height / 2))))
Set-Content -Path $coordFile -Value ($c.X.ToString() + ',' + $c.Y.ToString())
Set-Content -Path $eventFile -Value ('target=' + $c.X + ',' + $c.Y)

$deadline = (Get-Date).AddSeconds($Seconds)
while ((Get-Date) -lt $deadline) {
    [System.Windows.Forms.Application]::DoEvents()
    Start-Sleep -Milliseconds 15
}
$form.Close()
Note ('summary left=' + $script:left + ' right=' + $script:right + ' dbl=' + $script:dbl + ' wheel=' + $script:wheel)
Write-Output ('left=' + $script:left + ' right=' + $script:right + ' double=' + $script:dbl + ' wheel=' + $script:wheel)
