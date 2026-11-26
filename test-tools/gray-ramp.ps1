Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

$levels = @(0, 64, 128, 192, 224, 240, 250, 255)
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'
$f.StartPosition = 'Manual'
$f.Location = New-Object System.Drawing.Point(0, 0)
$f.Size = New-Object System.Drawing.Size(2560, 1600)
$f.TopMost = $true
$f.ShowInTaskbar = $false
$f.Text = 'pa-gray-ramp'
$bmp = New-Object System.Drawing.Bitmap 2560, 1600
$g = [System.Drawing.Graphics]::FromImage($bmp)
$bandH = 200
for ($i = 0; $i -lt $levels.Count; $i++) {
  $v = $levels[$i]
  $brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb($v, $v, $v))
  $g.FillRectangle($brush, 0, ($i * $bandH), 2560, $bandH)
  $brush.Dispose()
}
$g.Dispose()
$f.BackgroundImage = $bmp
$f.BackgroundImageLayout = 'None'
[System.Windows.Forms.Application]::Run($f)
