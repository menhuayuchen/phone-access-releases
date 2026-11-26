Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$f = New-Object System.Windows.Forms.Form
$f.FormBorderStyle = 'None'
$f.StartPosition = 'Manual'
$f.Location = New-Object System.Drawing.Point(120, 260)
$f.Size = New-Object System.Drawing.Size(1100, 760)
$f.BackColor = [System.Drawing.Color]::White
$f.TopMost = $true
$f.ShowInTaskbar = $false
$f.Text = 'pa-white-probe'
[System.Windows.Forms.Application]::Run($f)
