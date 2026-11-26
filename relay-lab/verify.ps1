# 轻屏 · 自建 TURN 验证台 · 三层验证（Windows 侧）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File verify.ps1 <主机> [凭据端口=8790]
# 只读：不发任何写请求、不改本机配置；只证明"凭据接口 / TCP / UDP"三层通不通。
param(
  [Parameter(Mandatory = $true)][string]$HostName,
  [int]$AuthPort = 8790
)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$fail = 0
# 目标是自己时整体按"自测"处理：侧车自带 TURN 也在 UDP 3478，UDP PASS 不代表公网通
$selfTest = ($HostName -in @('127.0.0.1', 'localhost', '::1', '0.0.0.0'))

function Line($text) { Write-Host $text }
function Ok($name, $text)   { Write-Host ("  [PASS] " + $name + "  " + $text) -ForegroundColor Green }
function Bad($name, $text)  { Write-Host ("  [FAIL] " + $name + "  " + $text) -ForegroundColor Red; $script:fail++ }
function Info($text)        { Write-Host ("        " + $text) -ForegroundColor DarkGray }

Line ("轻屏自建中继 · 三层验证  目标 " + $HostName)
Line ("────────────────────────────────────────────────────────────")

# ── 第 1 层：凭据接口 ────────────────────────────────────────────
$auth = $null
try {
  $u = 'http://' + $HostName + ':' + $AuthPort + '/turn?uid=verify&ttl=600'
  $auth = Invoke-RestMethod -Uri $u -TimeoutSec 8 -UseBasicParsing
  if ($auth -and $auth.username -and $auth.credential) {
    Ok '凭据接口' ('拿到临时账号 ' + $auth.username + '，有效期 ' + $auth.ttl + 's')
    Info ('urls: ' + (($auth.urls) -join '  '))
  } else {
    Bad '凭据接口' '返回里没有 username/credential'
  }
} catch {
  Bad '凭据接口' ('调不通 ' + $u + ' —— ' + $_.Exception.Message)
  Info '先确认 auth-server.mjs 在跑：TURN_SECRET=xxx node auth-server.mjs 8790'
}

# ── 第 2 层：TCP 3478 ───────────────────────────────────────────
try {
  $tcp = New-Object System.Net.Sockets.TcpClient
  $iar = $tcp.BeginConnect($HostName, 3478, $null, $null)
  $reached = $iar.AsyncWaitHandle.WaitOne(4000)
  if ($reached -and $tcp.Connected) {
    Ok 'TCP 3478' '连上了（TCP 回落通道可用：公司网封 UDP 时靠它）'
  } else {
    Bad 'TCP 3478' '4 秒内连不上（安全组 / ufw / coturn 三者之一）'
  }
  try { $tcp.Close() } catch { }
} catch {
  Bad 'TCP 3478' ('异常：' + $_.Exception.Message)
}

# ── 第 3 层：UDP STUN（真正决定画面能不能来）────────────────────
$node = Join-Path $env:LOCALAPPDATA 'PhoneAccess\runtime\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }
$stun = Join-Path $here 'stun-check.mjs'
if (Test-Path $stun) {
  & $node $stun $HostName 3478 3
  $rc = $LASTEXITCODE
  if ($rc -eq 0) { Ok 'UDP 3478' 'STUN 有回包' }
  elseif ($rc -eq 3) { Write-Host '  [SKIP] UDP 3478  本机回环 → 回包可能来自侧车自带 TURN，不作数' -ForegroundColor DarkYellow }
  else { Bad 'UDP 3478' 'STUN 无回包（见上面的错误）' }
} else {
  Bad 'UDP 3478' ('找不到 ' + $stun)
}

Line ("────────────────────────────────────────────────────────────")
if ($selfTest) {
  Write-Host '  自测模式（目标是本机）：不产生结论，只验证脚本本身能跑。' -ForegroundColor DarkYellow
  Write-Host '  请换成试用机的公网 IP 再跑一次：verify.ps1 <公网IP> 8790' -ForegroundColor DarkYellow
  exit 2
}
if ($fail -eq 0) {
  Write-Host '  结论：三层全通，服务器这一侧没问题。' -ForegroundColor Green
  Write-Host '  接下来只有真机能作数：手机 4G 打开产品页加 ?rtc264=relay，看 HUD 首帧和延迟。' -ForegroundColor Green
  exit 0
} else {
  Write-Host ("  结论：" + $fail + " 层不通，先修这一层，别急着接页面。") -ForegroundColor Yellow
  exit 1
}
