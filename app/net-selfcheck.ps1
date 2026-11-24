# 轻屏 · 网络自检（只读：不修改任何系统设置、不动防火墙、不重启服务）
#
# 为什么需要：客户报"手机连不上/一直超时"时，页面本身就是缓存副本，拿不到电脑端信息。
# 这个脚本在**电脑上**一次性把需要的证据收集完整，存成桌面 txt 发给卖家即可。
# 用法：双击 或 powershell -NoProfile -ExecutionPolicy Bypass -File net-selfcheck.ps1
#
# 注意：本文件必须 UTF-8 with BOM（PS 5.1 读无 BOM 的中文脚本会按 ANSI 解析报错）。

param([switch]$NoPause)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch { }
try { $Host.UI.RawUI.WindowTitle = '轻屏 · 网络自检（只读）' } catch { }

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$lines = New-Object System.Collections.Generic.List[string]

function L([string]$s) {
    $lines.Add($s)
    Write-Host $s
}
function Sec([string]$t) {
    L ''
    L ('===== ' + $t + ' =====')
}

L ('轻屏网络自检  ' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'))
L ('安装目录      ' + $here)

# ---------- 1) Tailscale ----------
Sec '1. Tailscale'
$tsCandidates = @(
    (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'),
    (Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe')
) | Where-Object { $_ -and (Test-Path -LiteralPath $_) }
$ts = $tsCandidates | Select-Object -First 1
if (-not $ts) {
    L '未找到 tailscale.exe（Tailscale 可能没装）'
} else {
    L ('exe: ' + $ts)
    try { L ('服务: ' + (Get-Service -Name Tailscale -ErrorAction Stop).Status) } catch { L '服务: 查不到（未安装/被禁用）' }
    L '--- tailscale status（前 25 行；重点看自己是否 Running、手机是否 direct）---'
    try { (& $ts status 2>&1 | Select-Object -First 25) | ForEach-Object { L ('  ' + $_) } } catch { L '  执行失败' }
    L '--- tailscale serve status（443 → 127.0.0.1:8660 映射）---'
    try { (& $ts serve status 2>&1 | Select-Object -First 12) | ForEach-Object { L ('  ' + $_) } } catch { L '  执行失败' }
    L '--- IPv6 / IPv4 出口实测（api6 只有 IPv6 能通）---'
    try { L ('  IPv6: ' + (Invoke-RestMethod 'https://api6.ipify.org' -TimeoutSec 6)) } catch { L '  IPv6: 失败（本机没有 IPv6 出口，或被防火墙/代理拦）' }
    try { L ('  IPv4: ' + (Invoke-RestMethod 'https://api.ipify.org' -TimeoutSec 6)) } catch { L '  IPv4: 失败' }
}

# ---------- 2) 画面服务 ----------
Sec '2. 画面服务（8660）'
$listen = @(Get-NetTCPConnection -State Listen -LocalPort 8660 -ErrorAction SilentlyContinue)
if ($listen.Count -gt 0) {
    L ('监听地址: ' + (($listen | ForEach-Object { $_.LocalAddress }) -join ', '))
} else {
    L '没有监听（服务没起来）→ 双击安装目录里的 restart.ps1'
}
try {
    $hb = Invoke-WebRequest 'http://127.0.0.1:8660/health' -UseBasicParsing -TimeoutSec 4
    L ('本机 /health: HTTP ' + $hb.StatusCode + ' ' + ([string]$hb.Content).Substring(0, [Math]::Min(160, ([string]$hb.Content).Length)))
} catch {
    L ('本机 /health: 失败（' + $_.Exception.Message + '）')
}

# ---------- 3) 网络位置 + 防火墙 ----------
Sec '3. 网络位置（Public 会收紧入站）+ Tailscale 防火墙规则'
try {
    Get-NetConnectionProfile | ForEach-Object {
        L ('接口 ' + $_.InterfaceAlias + '  →  ' + $_.NetworkCategory + '（IPv4=' + $_.IPv4Connectivity + ' IPv6=' + $_.IPv6Connectivity + '）')
    }
} catch { L 'Get-NetConnectionProfile 失败' }
try {
    $rules = @(Get-NetFirewallRule -DisplayName 'Tailscale*' -ErrorAction SilentlyContinue)
    if ($rules.Count -eq 0) { L '没找到 Tailscale 防火墙规则（Tailscale 可能没装好）' }
    foreach ($r in $rules) {
        $app = $null; $pf = $null
        try { $app = $r | Get-NetFirewallApplicationFilter } catch { }
        try { $pf = $r | Get-NetFirewallPortFilter } catch { }
        $proto = ''; $ports = ''
        if ($pf) { $proto = [string]$pf.Protocol; $ports = ($pf.LocalPort -join ',') }
        $prog = ''
        if ($app) { $prog = [string]$app.Program }
        L ('  ' + $r.DisplayName + ' | ' + $r.Direction + ' ' + $r.Action + ' | 启用=' + $r.Enabled + ' | 位置=' + $r.Profile + ' | ' + $proto + '/' + $ports + ' | 程序=' + $prog)
    }
    L '判读：打洞靠「Tailscale-Process」(程序=tailscaled.exe、UDP、位置=Any)。'
    L '      若它缺失或被禁用，才需要在**公用网络**上放行；不要直接把 Tailscale-In（程序=Any/端口=Any）加到 Public。'
} catch { L '读取防火墙规则失败（需要管理员时请用管理员运行）' }

# ---------- 4) 日志尾巴 ----------
Sec '4. 日志（最后 15 行）'
foreach ($n in @('supervisor.log', 'screen-server.log')) {
    $p = Join-Path $here $n
    if (Test-Path -LiteralPath $p) {
        L ('--- ' + $n + ' ---')
        try { Get-Content -LiteralPath $p -Tail 15 -Encoding UTF8 | ForEach-Object { L ('  ' + $_) } } catch { L '  读取失败' }
    } else {
        L ('--- ' + $n + ' 不存在 ---')
    }
}

# ---------- 5) 保存 ----------
$desk = [Environment]::GetFolderPath('Desktop')
$dst = Join-Path $desk ('轻屏网络自检-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.txt')
try {
    $lines | Out-File -LiteralPath $dst -Encoding UTF8
    Write-Host ''
    Write-Host ('报告已保存：' + $dst) -ForegroundColor Green
    Write-Host '把这个 txt 直接发给卖家（不用截图、不用解释）。' -ForegroundColor Green
} catch {
    Write-Host ('保存报告失败：' + $_.Exception.Message) -ForegroundColor Yellow
}
if (-not $NoPause) { try { $null = Read-Host '按回车关闭' } catch { } }
