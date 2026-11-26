Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing

function New-Patch($x, $y, $w, $h, $color, $title) {
  $f = New-Object System.Windows.Forms.Form
  $f.FormBorderStyle = 'None'
  $f.StartPosition = 'Manual'
  $f.Location = New-Object System.Drawing.Point($x, $y)
  $f.Size = New-Object System.Drawing.Size($w, $h)
  $f.BackColor = $color
  $f.TopMost = $true
  $f.ShowInTaskbar = $false
  $f.Text = $title
  $f
}

# 白已经有一个窗口了；这里补灰(128) 和 红(255,0,0)，用来判断传输函数
$g = New-Patch 1300 260 320 320 ([System.Drawing.Color]::FromArgb(128,128,128)) 'pa-gray-probe'
$r = New-Patch 1300 660 320 320 ([System.Drawing.Color]::FromArgb(255,0,0)) 'pa-red-probe'
$g.Show()
$r.Show()
[System.Windows.Forms.Application]::Run()
