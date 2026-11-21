# 轻屏控制 · 防火墙放行动作（由计划任务以「最高权限」调用）
#
# 为什么需要它：画面服务（screen-server）由计划任务以 Limited 权限启动，
# 从那个进程里 `Start-Process -Verb RunAs` 拿不到可用桌面 —— 真机实测弹不出、规则也没变
# （2026-11-21）。所以改成：安装时注册一个 RunLevel=Highest 的计划任务（无触发器），
# 运行期服务只 `schtasks /run` 触发它 → 用户永远不用点 UAC。
#
# 输入：同目录的 firewall-pending.json（{"action":"on"|"off"}，由服务端 /offline/on|off 写入）
# 输出：同目录 firewall-apply.log（每次一行，便于排障）
#
# 注意：本文件故意只用 ASCII —— .ps1 没有 BOM 时中文会被 PowerShell 当成 ANSI 读成乱码。

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$pending = Join-Path $here 'firewall-pending.json'
$log = Join-Path $here 'firewall-apply.log'
$fw = Join-Path $here 'offline-firewall.ps1'

function Write-Log([string]$m) {
    try { Add-Content -LiteralPath $log -Value ((Get-Date).ToString('yyyy-MM-dd HH:mm:ss') + '  ' + $m) -Encoding UTF8 } catch { }
}

Write-Log '=== invoked ==='
if (-not (Test-Path -LiteralPath $pending)) { Write-Log 'no pending file, nothing to do'; exit 0 }

$action = 'on'
try {
    $j = Get-Content -LiteralPath $pending -Raw -ErrorAction Stop | ConvertFrom-Json
    if ($j -and $j.action -eq 'off') { $action = 'off' }
} catch { Write-Log ('pending parse failed: ' + [string]$_.Exception.Message) }

# 先删标记，避免同一动作重复执行（崩了也不会死循环）
try { Remove-Item -LiteralPath $pending -Force -ErrorAction SilentlyContinue } catch { }

if (-not (Test-Path -LiteralPath $fw)) { Write-Log ('missing offline-firewall.ps1: ' + $fw); exit 0 }

Write-Log ('running offline-firewall.ps1 -Action ' + $action)
try {
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $fw -Action $action *>> $log
    Write-Log ('done -Action ' + $action + ' (exit=' + [string]$LASTEXITCODE + ')')
} catch {
    Write-Log ('FAILED -Action ' + $action + ': ' + [string]$_.Exception.Message)
}
exit 0
