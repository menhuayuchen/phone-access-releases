# 2026-11-22：加参数，方便单独跑 Tailscale 巡检、以及测试时替换 exe 路径。
param(
    [switch]$CheckOnly,
    [string]$TailscaleExe = ''
)
$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'autostart.log'
function Log($message) {
  ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) |
    Out-File -FilePath $log -Append -Encoding utf8
}
# ---- 2026-11-22：Tailscale 巡检（每 2 分钟随自启任务跑一次）----
function Get-TsExePath {
    if ($TailscaleExe) { if (Test-Path -LiteralPath $TailscaleExe) { return $TailscaleExe } return '' }
    $cands = @(
        (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'),
        $(if (${env:ProgramFiles(x86)}) { Join-Path ${env:ProgramFiles(x86)} 'Tailscale\tailscale.exe' } else { '' }),
        (Join-Path $env:LOCALAPPDATA 'Tailscale\tailscale.exe')
    )
    foreach ($c in $cands) { if ($c -and (Test-Path -LiteralPath $c)) { return $c } }
    $g = Get-Command tailscale.exe -ErrorAction SilentlyContinue
    if ($g) { return $g.Source }
    return ''
}

function Invoke-TailscaleCheck {
    $stateFile = Join-Path $here 'tailscale-check.state'
    $alertFile = Join-Path $here 'tailscale-alert.json'
    $st = @{ fails = 0; okAt = ''; lastCode = ''; lastMsg = '' }
    try {
        if (Test-Path -LiteralPath $stateFile) {
            $j = Get-Content -LiteralPath $stateFile -Raw -ErrorAction Stop | ConvertFrom-Json
            if ($j) {
                if ($j.fails) { $st.fails = [int]$j.fails }
                if ($j.okAt) { $st.okAt = [string]$j.okAt }
                if ($j.lastCode) { $st.lastCode = [string]$j.lastCode }
            }
        }
    } catch { }

    $code = ''; $msg = ''; $fixed = ''
    $exe = Get-TsExePath
    if (-not $exe) {
        $code = 'not-installed'; $msg = '没找到 tailscale.exe'
    } else {
        $svc = Get-Service -Name 'Tailscale' -ErrorAction SilentlyContinue
        if (-not $svc) {
            $code = 'no-service'; $msg = 'Tailscale 服务不存在'
        } elseif ($svc.Status -ne 'Running') {
            $code = 'service-stopped'; $msg = ('服务状态=' + $svc.Status)
            try { Start-Service -Name 'Tailscale' -ErrorAction Stop; $fixed = '已尝试启动服务'; Start-Sleep -Milliseconds 900 } catch { $msg = $msg + '（启动失败，可能需要管理员）' }
        }
        if (-not $code) {
            $json = ''
            try { $json = (@(& $exe status --json 2>$null) -join "`n") } catch { }
            if (-not $json.Trim().StartsWith('{')) {
                $code = 'status-failed'; $msg = 'tailscale status 没返回 JSON'
            } else {
                try {
                    $j = $json | ConvertFrom-Json
                    $bs = [string]$j.BackendState
                    $online = $false
                    try { $online = [bool]$j.Self.Online } catch { }
                    if ($bs -ne 'Running') { $code = 'backend-' + $bs; $msg = ('BackendState=' + $bs) }
                    elseif (-not $online) { $code = 'offline'; $msg = '节点显示离线' }
                    try {
                        $ke = [string]$j.Self.KeyExpiry
                        if (-not $code -and $ke) {
                            $d = ([datetime]$ke - (Get-Date).ToUniversalTime()).TotalDays
                            if ($d -lt 7) { $code = 'key-expiring'; $msg = ('节点密钥还有 ' + [math]::Round($d, 1) + ' 天过期') }
                        }
                    } catch { }
                } catch { $code = 'parse-failed'; $msg = 'JSON 解析失败' }
            }
            if ($code -eq 'backend-Stopped') {
                try { & $exe up --timeout=10s 2>$null | Out-Null; $fixed = '已尝试 tailscale up'; Start-Sleep -Milliseconds 500 } catch { }
            }
        }
    }

    if ($code) {
        $st.fails++
        Log ('[tailscale] 异常(' + $st.fails + '): ' + $code + ' ' + $msg + $(if ($fixed) { '；' + $fixed } else { '' }))
        if ($st.fails -ge 2) {
            $alert = @{ at = (Get-Date).ToString('o'); code = $code; msg = $msg; fails = $st.fails } | ConvertTo-Json -Compress
            try { Set-Content -LiteralPath $alertFile -Value $alert -Encoding utf8 -ErrorAction SilentlyContinue } catch { }
        }
    } else {
        if ($st.fails -gt 0) { Log ('[tailscale] 恢复正常（之前连续 ' + $st.fails + ' 次异常）') }
        $st.fails = 0
        try { if (Test-Path -LiteralPath $alertFile) { Remove-Item -LiteralPath $alertFile -Force -ErrorAction SilentlyContinue } } catch { }
        $needOkLog = $true
        try { if ($st.okAt) { $needOkLog = (((Get-Date) - [datetime]$st.okAt).TotalMinutes -ge 30) } } catch { }
        if ($needOkLog) { Log '[tailscale] 正常'; $st.okAt = (Get-Date).ToString('o') }
    }
    $st.lastCode = $code; $st.lastMsg = $msg
    try { Set-Content -LiteralPath $stateFile -Value ($st | ConvertTo-Json -Compress) -Encoding utf8 -ErrorAction SilentlyContinue } catch { }
    try { if ((Get-Item -LiteralPath $log).Length -gt 4MB) { Move-Item -LiteralPath $log -Destination ($log + '.1') -Force } } catch { }
}

if ($CheckOnly) {
    Invoke-TailscaleCheck
    exit 0
}

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'autostart.log'

function Log($message) {
  ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) |
    Out-File -FilePath $log -Append -Encoding utf8
}

# 2026-11-08：历史遗留了两个自启任务（DSH Phone Access + PhoneAccess Autostart），
# 每个都每 2 分钟跑一次 → 互相错开时约每分钟重复启动一次。这里做去重：
# 上一次运行在 70 秒内就直接退出。
$stamp = Join-Path $here 'autostart.stamp'
try {
  if (Test-Path -LiteralPath $stamp) {
    $age = ((Get-Date) - (Get-Item -LiteralPath $stamp).LastWriteTime).TotalSeconds
    if ($age -lt 70) { exit 0 }
  }
  Set-Content -LiteralPath $stamp -Value (Get-Date -Format o) -Encoding ascii -ErrorAction SilentlyContinue
} catch { }

Log '--- autostart begin ---'

# 2026-10-31：自启仍然由计划任务「DSH Phone Access」负责（登录时触发 + 每 2 分钟兜底重试）。
# 但这里**不再等 2 分钟网络就绪**：产品已经改成只走 Tailscale，等 IPv4 只会让手机多等 1~2 分钟。
# 立即启动；如果这时 Tailscale 还没连上，start-screen/守护进程会在下一轮（8 秒）自动重试。
Log 'starting services now (no network wait)'

& (Join-Path $here 'start-phone-access.ps1') -Quiet 2>&1 | Out-File -FilePath $log -Append -Encoding utf8
Log '--- autostart done ---'

Invoke-TailscaleCheck
