<#
.SYNOPSIS
  升级演练：升级前记录基线，升级后逐项校验（**发版前跑一次**）

.DESCRIPTION
  客户是"覆盖安装"升级的，所以发版前必须证明这五件事：
    1) 已安装状态下**不再弹同意框**（老客户更新不该被条款拦一次）
    2) 原地升级，不会装成两份（安装位置不能变）
    3) 客户改过的配置 / 许可证 / screen.key / 设备档位记忆**不被覆盖**
    4) 装完服务能起来（8660 在监听、/health ok）
    5) 「设置-应用」里的卸载项这次才真正写进去（含 InstallLocation）

  用法（两步）：
    powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\upgrade-drill.ps1 -Stage before
    ... 然后双击新的安装包，走完安装 ...
    powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\upgrade-drill.ps1 -Stage after

  注意：本脚本只读，不改任何东西（除了在 %TEMP% 写一份基线 JSON）。

.NOTES
  UTF-8 with BOM，PS 5.1。不要用 JS 风格注释。
#>
[CmdletBinding()]
param(
  [ValidateSet('before', 'after')][string]$Stage = 'before',
  [string]$ProdDir = '',
  [string]$Key = ''
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }

if (-not $ProdDir) { $ProdDir = Join-Path $env:LOCALAPPDATA 'PhoneAccess' }
$snapPath = Join-Path $env:TEMP 'pa-upgrade-drill.json'
$regKey = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\LightScreen'
$stateFiles = @('product.config.json', 'licence.json', 'screen.key', 'device-profiles.json')
# 网页 DSH 相关：本机覆盖文件（enableDsh/enableWebConsole 以它为准）+ 控制台端口
$localCfgPath = Join-Path $ProdDir 'product.config.local.json'
$dshPorts = @(8642, 8650)

function Get-Sha([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Get-PortListening([int]$Port) {
  try { return [bool](Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue) }
  catch { return $false }
}

function Get-HealthOk([int]$Port) {
  # /health 要密钥（和 smoke.mjs 一样）；不带密钥会 401，被误判成"服务没就绪"
  $u = 'http://127.0.0.1:' + $Port + '/health'
  if ($script:HealthKey) { $u = $u + '?k=' + [uri]::EscapeDataString($script:HealthKey) }
  try {
    # 注意：/health 返回的是**纯文本**（"ok viewers=2 ..."），不是 JSON ——
    # 用 Invoke-RestMethod 会解析失败、被误判成"服务没就绪"（这点踩过一次）。
    $r = Invoke-WebRequest -Uri $u -TimeoutSec 5 -UseBasicParsing
    return ([string]$r.Content).TrimStart().StartsWith('ok')
  } catch { return $false }
}

# 健康检查密钥：优先 -Key，否则读安装目录的 screen.key
$script:HealthKey = $Key
if (-not $script:HealthKey) {
  $kf = Join-Path $ProdDir 'screen.key'
  if (Test-Path -LiteralPath $kf) { try { $script:HealthKey = (Get-Content -LiteralPath $kf -Raw).Trim() } catch { } }
}

# `${@}` 本次演练的语义边界（2026-11-21 实测踩到）：
#   客户资产分两类，**不能都用哈希比**：
#     · 凭据类（licence.json / screen.key）：没人会改它 → 哈希必须完全一致
#     · 活状态（device-profiles.json）：服务运行时一直在写（设备连上/换档都会更新）
#       → 哈希变了是正常的；真正要防的是"被旧包里的旧副本覆盖"，
#         判据 = ①设备条目不许变少 ②文件 mtime 应在安装之后（说明是服务在写）
$liveFiles = @('device-profiles.json')
$beforeDir = Join-Path $env:TEMP 'pa-upgrade-drill-files'

# ---- 采集 ---- //
$cfgPath = Join-Path $ProdDir 'product.config.json'
$cfg = $null
if (Test-Path -LiteralPath $cfgPath) {
  try { $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch { }
}

$screenPort = 8660
if ($cfg -and $cfg.ports -and $cfg.ports.screen) { $screenPort = [int]$cfg.ports.screen }

$now = [ordered]@{
  at          = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
  prodDir     = $ProdDir
  version     = $(if ($cfg) { [string]$cfg.version } else { '' })
  fileCount   = (Get-ChildItem -LiteralPath $ProdDir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object).Count
  hashes      = [ordered]@{}
  userConfig  = [ordered]@{}
  screenPort  = $screenPort
  listening   = (Get-PortListening $screenPort)
  healthOk    = (Get-HealthOk $screenPort)
  localCfgHash = (Get-Sha $localCfgPath)
  effEnableDsh = ''
  effEnableWebConsole = ''
  dshListen   = [ordered]@{}
  dshProcs    = 0
  uninstKey   = (Test-Path -LiteralPath $regKey)
  uninstLoc   = ''
  uninstCmd   = ''
  displayName = ''
}

foreach ($f in $stateFiles) { $now.hashes[$f] = (Get-Sha (Join-Path $ProdDir $f)) }
# 活状态文件额外记：设备条目数 + mtime
$now.liveInfo = [ordered]@{}
foreach ($f in $liveFiles) {
  $fp = Join-Path $ProdDir $f
  $cnt = -1
  if (Test-Path -LiteralPath $fp) {
    try {
      $o = Get-Content -LiteralPath $fp -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($o -and $o.clients) { $cnt = @($o.clients.PSObject.Properties.Name).Count } else { $cnt = 0 }
    } catch { }
  }
  $mt = ''
  if (Test-Path -LiteralPath $fp) { $mt = (Get-Item -LiteralPath $fp).LastWriteTime.ToString('yyyy-MM-dd HH:mm:ss') }
  $now.liveInfo[$f] = [ordered]@{ clients = $cnt; mtime = $mt }
}

# 网页 DSH 的"生效值"：主配置 < 本机覆盖（覆盖优先），和运行时口径一致
$effDsh = $false
$effWeb = $false
if ($cfg) {
  if ($cfg.enableDsh) { $effDsh = [bool]$cfg.enableDsh }
  if ($null -ne $cfg.enableWebConsole) { $effWeb = [bool]$cfg.enableWebConsole }
}
if (Test-Path -LiteralPath $localCfgPath) {
  try {
    $lc = Get-Content -LiteralPath $localCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($null -ne $lc.enableDsh) { $effDsh = [bool]$lc.enableDsh }
    if ($null -ne $lc.enableWebConsole) { $effWeb = [bool]$lc.enableWebConsole }
  } catch { }
}
$now.effEnableDsh = [string]$effDsh
$now.effEnableWebConsole = [string]$effWeb
foreach ($p in $dshPorts) { $now.dshListen[[string]$p] = (Get-PortListening $p) }
try { $now.dshProcs = (Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match 'dsh|DeepSeek Harness' } | Measure-Object).Count } catch { }

# 客户可能会改的、升级**必须保留**的设置（install.ps1 只允许改 版本号/更新源/套餐）
if ($cfg) {
  if ($cfg.ports) { $now.userConfig['ports.screen'] = [string]$cfg.ports.screen }
  if ($cfg.screen -and $cfg.screen.h264) {
    $now.userConfig['screen.h264.codec'] = [string]$cfg.screen.h264.codec
    $now.userConfig['screen.h264.fps'] = [string]$cfg.screen.h264.fps
    $now.userConfig['screen.h264.kbps'] = [string]$cfg.screen.h264.kbps
  }
  $now.userConfig['enableDsh'] = [string]$cfg.enableDsh
  if ($null -ne $cfg.enableWebConsole) { $now.userConfig['enableWebConsole'] = [string]$cfg.enableWebConsole }
  if ($now.userConfig.Count -eq 0) { $now.userConfig['(no-keys)'] = '1' }
}

if (Test-Path -LiteralPath $regKey) {
  try {
    $p = Get-ItemProperty -LiteralPath $regKey -ErrorAction SilentlyContinue
    if ($p) {
      $now.uninstLoc = [string]$p.InstallLocation
      $now.uninstCmd = [string]$p.UninstallString
      $now.displayName = [string]$p.DisplayName
    }
  } catch { }
}

# ---- before：只记录 ---- //
if ($Stage -eq 'before') {
  Write-Host ''
  Write-Host '=== 升级演练 · 基线快照 ===' -ForegroundColor Cyan
  Write-Host ('  安装目录  ' + $ProdDir)
  Write-Host ('  版本      ' + $now.version + '    文件数 ' + $now.fileCount)
  Write-Host ('  服务      ' + $screenPort + ' 监听=' + $now.listening + '  health=' + $now.healthOk)
  foreach ($f in $stateFiles) {
    $h = $now.hashes[$f]
    Write-Host ('  ' + $f.PadRight(22) + $(if ($h) { $h.Substring(0, 16) } else { '(无)' }))
  }
  foreach ($k in $now.userConfig.Keys) { Write-Host ('  配置 ' + $k.PadRight(24) + $now.userConfig[$k]) }
  Write-Host ('  「设置-应用」卸载项: ' + $(if ($now.uninstKey) { '已存在' } else { '不存在（这次安装应该写进去）' }))
  Write-Host ('  网页 DSH     生效 enableDsh=' + $now.effEnableDsh + ' enableWebConsole=' + $now.effEnableWebConsole + '；本机覆盖哈希 ' + $(if ($now.localCfgHash) { $now.localCfgHash.Substring(0, 12) } else { '(无)' }))
  foreach ($p in $dshPorts) { Write-Host ('  网页 DSH     端口 ' + $p + ' 监听=' + $now.dshListen[[string]$p]) }
  Write-Host ('  网页 DSH     进程数 ' + $now.dshProcs)
  # 把状态文件复制一份留存：after 阶段判断"活状态是不是被旧副本覆盖"需要内容，不只有哈希
  try {
    if (-not (Test-Path -LiteralPath $beforeDir)) { $null = New-Item -ItemType Directory -Path $beforeDir -Force }
    foreach ($f in $stateFiles) {
      $fp = Join-Path $ProdDir $f
      if (Test-Path -LiteralPath $fp) { Copy-Item -LiteralPath $fp -Destination (Join-Path $beforeDir $f) -Force }
    }
  } catch { }
  ($now | ConvertTo-Json -Depth 6) | Set-Content -LiteralPath $snapPath -Encoding UTF8

  Write-Host ''
  Write-Host ('基线已存：' + $snapPath) -ForegroundColor Green
  Write-Host '下一步：双击新的安装包，走完安装；然后跑 -Stage after' -ForegroundColor Yellow
  exit 0
}

# ---- after：逐项比对 ---- //
$fail = 0
$warn = 0
function Pass([string]$m) { Write-Host ('  [PASS] ' + $m) -ForegroundColor Green }
function Fail([string]$m) { Write-Host ('  [FAIL] ' + $m) -ForegroundColor Red; $script:fail++ }
function Warn([string]$m) { Write-Host ('  [WARN] ' + $m) -ForegroundColor Yellow; $script:warn++ }

Write-Host ''
Write-Host '=== 升级演练 · 升级后校验 ===' -ForegroundColor Cyan

if (-not (Test-Path -LiteralPath $snapPath)) {
  Write-Host ('[x] 找不到基线：' + $snapPath + ' —— 先跑 -Stage before') -ForegroundColor Red
  exit 2
}
$old = Get-Content -LiteralPath $snapPath -Raw -Encoding UTF8 | ConvertFrom-Json

# 1) 目录没变（没装成两份）
if ($old.prodDir -eq $now.prodDir) { Pass ('安装目录未变：' + $now.prodDir + '（原地升级，没装成两份）') }
else { Fail ('安装目录变了：' + $old.prodDir + ' -> ' + $now.prodDir) }

# 2) 客户资产不被覆盖
$installAt = [datetime]::MinValue
try {
  $ip = Join-Path $ProdDir 'install.ps1'
  if (Test-Path -LiteralPath $ip) { $installAt = (Get-Item -LiteralPath $ip).LastWriteTime }
} catch { }

foreach ($f in $stateFiles) {
  $a = [string]$old.hashes.$f
  $b = [string]$now.hashes[$f]
  if (-not $a -and -not $b) { Pass ($f + '：升级前就没有，升级后也没有（正常）'); continue }
  if ($a -eq $b) { Pass ($f + '：哈希未变（客户资产已保留）'); continue }

  if ($f -eq 'product.config.json') {
    Warn ($f + '：哈希变了（预期 —— install.ps1 会更新 版本号/更新源/套餐；下面逐键核对客户设置）')
    continue
  }

  if ($liveFiles -contains $f) {
    # 活状态：哈希变了要先证明"是服务在写"，而不是"被旧副本盖掉"
    $oldCnt = -1
    $oldCopy = Join-Path $beforeDir $f
    if (Test-Path -LiteralPath $oldCopy) {
      try {
        $oc = Get-Content -LiteralPath $oldCopy -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($oc -and $oc.clients) { $oldCnt = @($oc.clients.PSObject.Properties.Name).Count }
      } catch { }
    }
    $newCnt = -1
    if ($now.liveInfo -and $now.liveInfo[$f]) { $newCnt = [int]$now.liveInfo[$f].clients }
    $mt = ''
    if ($now.liveInfo -and $now.liveInfo[$f]) { $mt = [string]$now.liveInfo[$f].mtime }
    $mtAfter = $false
    if ($mt -and $installAt -ne [datetime]::MinValue) {
      try { $mtAfter = ([datetime]::Parse($mt) -ge $installAt) } catch { }
    }
    if ($oldCnt -ge 0 -and $newCnt -ge 0 -and $newCnt -lt $oldCnt) {
      Fail ($f + '：设备条目变少了（' + $oldCnt + ' -> ' + $newCnt + '）→ 像是被旧副本覆盖')
    } elseif ($mtAfter) {
      Pass ($f + '：哈希变了但设备条目 ' + $(if ($oldCnt -ge 0) { $oldCnt + ' -> ' } else { '' }) + $newCnt + ' 一条没少，且 mtime ' + $mt + ' 晚于安装 → 是服务运行时在写（正常）')
    } else {
      Warn ($f + '：哈希变了、条目 ' + $newCnt + '、mtime ' + $mt + ' 不晚于安装 → 不确定，人工看一下（包里本就不含这个文件时属正常）')
    }
    continue
  }

  Fail ($f + '：哈希变了！客户资产被覆盖了（' + $a.Substring(0, 12) + ' -> ' + $b.Substring(0, 12) + '）')
}

# 3) 客户设置逐键保留
foreach ($k in $old.userConfig.Keys) {
  $ov = [string]$old.userConfig.$k
  $nv = [string]$now.userConfig[$k]
  if ($ov -eq $nv) { Pass ('客户设置保留：' + $k + ' = ' + $nv) }
  else { Fail ('客户设置被改：' + $k + '  ' + $ov + ' -> ' + $nv) }
}

# 4) 服务能起来
if ($now.listening) { Pass ('服务在监听：' + $now.screenPort) } else { Fail ('服务没在监听 ' + $now.screenPort) }
if ($now.healthOk) { Pass '/health ok=true' } else { Fail '/health 不是 ok（服务起来了但没就绪）' }

# 5) 这次新加的「设置-应用」卸载项
if ($now.uninstKey) {
  Pass ('「设置-应用」卸载项已写入：' + $now.displayName)
  if ($now.uninstLoc -eq $now.prodDir) { Pass ('InstallLocation 正确：' + $now.uninstLoc + '（以后升级靠它认路）') }
  else { Fail ('InstallLocation 不对：' + $now.uninstLoc + '（应为 ' + $now.prodDir + '）') }
  if ($now.uninstCmd -like '*uninstall.cmd*') { Pass ('UninstallString 指向 uninstall.cmd') }
  else { Warn ('UninstallString 可疑：' + $now.uninstCmd) }
} else {
  Fail '「设置-应用」卸载项没写进去（弹窗承诺了可从那卸载，客户会扑空）'
}

# 5.5) 网页 DSH 不能被动（用户明确要求：不要影响到我的网页版 dsh）
if ($old.localCfgHash -eq $now.localCfgHash) { Pass '本机覆盖 product.config.local.json 哈希未变（网页 DSH 的开关没被改）' }
else { Fail ('本机覆盖 product.config.local.json 被改了！' + $old.localCfgHash.Substring(0, 12) + ' -> ' + $now.localCfgHash.Substring(0, 12) + '（网页 DSH 可能会没）') }
if ($old.effEnableDsh -eq $now.effEnableDsh) { Pass ('生效 enableDsh 未变：' + $now.effEnableDsh) } else { Fail ('生效 enableDsh 变了：' + $old.effEnableDsh + ' -> ' + $now.effEnableDsh) }
if ($old.effEnableWebConsole -eq $now.effEnableWebConsole) { Pass ('生效 enableWebConsole 未变：' + $now.effEnableWebConsole) } else { Fail ('生效 enableWebConsole 变了：' + $old.effEnableWebConsole + ' -> ' + $now.effEnableWebConsole) }
foreach ($p in $dshPorts) {
  $was = [bool]$old.dshListen.[string]$p
  $is = [bool]$now.dshListen[[string]$p]
  if ($was -eq $is) { Pass ('网页 DSH 端口 ' + $p + ' 状态未变（监听=' + $is + '）') }
  elseif ($was -and -not $is) { Fail ('网页 DSH 端口 ' + $p + ' 升级后不再监听（被影响了！）') }
  else { Pass ('网页 DSH 端口 ' + $p + ' 由关变开（监听=' + $is + '）') }
}

if ($old.version -eq $now.version) { Pass ('版本号未变：' + $now.version + '（符合"版本号跟着发版走"）') }
else { Warn ('版本号变了：' + $old.version + ' -> ' + $now.version + '（确认这是发版动作）') }

# 7) 文件没变少（新包该带的新文件在）
if ($now.fileCount -ge $old.fileCount) { Pass ('文件数 ' + $old.fileCount + ' -> ' + $now.fileCount + '（没有文件丢失）') }
else { Warn ('文件数减少：' + $old.fileCount + ' -> ' + $now.fileCount + '（新包可能去掉了某些文件，确认是有意的）') }

Write-Host ''
if ($fail -gt 0) {
  Write-Host ''
  Write-Host '回滚/恢复提示：' -ForegroundColor Yellow
  Write-Host '  · 产品回滚：双击 dist 里上一个版本的安装包（.pre-drill.exe / -release.exe）'
  Write-Host '  · 网页 DSH 没起来：本机覆盖文件 %LOCALAPPDATA%\PhoneAccess\product.config.local.json 里有 enableDsh=true，'
  Write-Host '    确认它还在；然后重启一次机器，或等守护下一轮（宽限约 64 秒）自动拉起。'

  Write-Host ('结论：失败 ' + $fail + ' 项，警告 ' + $warn + ' 项 —— 不能发版') -ForegroundColor Red
  exit 1
}
Write-Host ('结论：通过（警告 ' + $warn + ' 项）') -ForegroundColor Green
Write-Host ''
Write-Host '别忘了人工确认两件事（脚本看不到）：' -ForegroundColor Yellow
Write-Host '  1) 安装时**没有**再弹「安装前请先阅读并同意」（已装状态应直接进安装）'
Write-Host '  2) 安装过程中没有报错、没有要求重装/修复'
exit 0
