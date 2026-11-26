# 轻屏 · 画质上限复位（保守版）
# 用途：某台机器的 fps/kbps 被压成了不合理的低值（现场：12fps / 6000kbps），
#       把**配置里的**值抬回下限。只抬不降，绝不覆盖用户调高的值。
# 默认只预览（DryRun），加 -Apply 才真写；写之前一定先备份。
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\reset-quality.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\reset-quality.ps1 -Apply
param(
  [switch]$Apply,
  [int]$Fps = 30,
  [int]$Kbps = 10000,
  [int]$Width = 0
)

$ErrorActionPreference = 'Stop'
$p = Join-Path $env:LOCALAPPDATA 'PhoneAccess\product.config.json'
if (-not (Test-Path $p)) { Write-Host ("找不到配置：" + $p) -ForegroundColor Red; exit 2 }

$raw = [System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8)
$cfg = $raw | ConvertFrom-Json
$h = $cfg.screen.h264
if (-not $h) { Write-Host '配置里没有 screen.h264' -ForegroundColor Red; exit 2 }

$curFps  = [int]($h.fps   | ForEach-Object { if ($_ -eq $null) { 0 } else { $_ } })
$curKbps = [int]($h.kbps  | ForEach-Object { if ($_ -eq $null) { 0 } else { $_ } })
$curW    = [int]($h.width | ForEach-Object { if ($_ -eq $null) { 0 } else { $_ } })
$exFps = 0; $exKbps = 0
if ($h.experiment) {
  if ($h.experiment.fps)  { $exFps  = [int]$h.experiment.fps }
  if ($h.experiment.kbps) { $exKbps = [int]$h.experiment.kbps }
}

Write-Host '== 当前配置（%LOCALAPPDATA%\PhoneAccess\product.config.json）'
Write-Host ("   screen.h264.width  = " + $curW)
Write-Host ("   screen.h264.fps    = " + $curFps)
Write-Host ("   screen.h264.kbps   = " + $curKbps)
if ($h.experiment) { Write-Host ("   experiment.fps=" + $exFps + "  experiment.kbps=" + $exKbps) }

# 只抬不降：低于目标值才改
$newFps = $curFps;  if ($curFps  -gt 0 -and $curFps  -lt $Fps)  { $newFps  = $Fps }
$newK   = $curKbps; if ($curKbps -gt 0 -and $curKbps -lt $Kbps) { $newK   = $Kbps }
$newW   = $curW
if ($Width -gt 0 -and $curW -gt 0 -and $curW -lt $Width) { $newW = $Width }

$willFps = ($newFps -ne $curFps)
$willK   = ($newK -ne $curKbps)
$willW   = ($newW -ne $curW)
$willExF = ($exFps -gt 0 -and $exFps -lt $Fps)
$willExK = ($exKbps -gt 0 -and $exKbps -lt $Kbps)

Write-Host ''
if (-not ($willFps -or $willK -or $willW -or $willExF -or $willExK)) {
  Write-Host '== 结论：没有需要抬升的值（已经是下限以上）' -ForegroundColor Green
  exit 0
}
Write-Host '== 计划改动'
if ($willFps) { Write-Host ("   fps   " + $curFps + " -> " + $newFps) }
if ($willK)   { Write-Host ("   kbps  " + $curKbps + " -> " + $newK) }
if ($willW)   { Write-Host ("   width " + $curW + " -> " + $newW) }
if ($willExF) { Write-Host ("   experiment.fps  " + $exFps + " -> " + $Fps) }
if ($willExK) { Write-Host ("   experiment.kbps " + $exKbps + " -> " + $Kbps) }

if (-not $Apply) {
  Write-Host ''
  Write-Host '== 当前是预览模式，什么都没改。' -ForegroundColor Yellow
  Write-Host '   确认上面的改动没问题后，加 -Apply 再跑一次：'
  Write-Host '   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\reset-quality.ps1 -Apply'
  exit 0
}

# 备份（时间戳，绝不覆盖）
$bak = Join-Path (Split-Path $p) ('product.config.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.json')
Copy-Item $p $bak -Force
Write-Host ''
Write-Host ("== 已备份：" + $bak)

if ($willFps) { $h.fps = $newFps }
if ($willK)   { $h.kbps = $newK }
if ($willW)   { $h.width = $newW }
if ($willExF) { $h.experiment.fps = $Fps }
if ($willExK) { $h.experiment.kbps = $Kbps }

$out = $cfg | ConvertTo-Json -Depth 30
[System.IO.File]::WriteAllText($p, $out, (New-Object System.Text.UTF8Encoding($false)))

# 回读校验（写坏了立刻知道）
try {
  $chk = ([System.IO.File]::ReadAllText($p, [System.Text.Encoding]::UTF8) | ConvertFrom-Json)
  Write-Host ("== 已写入并回读通过：fps=" + $chk.screen.h264.fps + " kbps=" + $chk.screen.h264.kbps + " width=" + $chk.screen.h264.width) -ForegroundColor Green
} catch {
  Write-Host ('== 写入后解析失败：' + $_.Exception.Message + '，请用备份还原：' + $bak) -ForegroundColor Red
  exit 1
}

Write-Host ''
Write-Host '== 下一步：重启画面服务让它生效（不重启会继续用旧值）'
Write-Host '   设置 → 定位问题 → 重启服务；或直接重启电脑。'
Write-Host '   重启后看：http://127.0.0.1:8660/h264-status?k=<密钥> 里的 fps 是否回到新值。'
