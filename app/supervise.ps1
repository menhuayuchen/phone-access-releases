$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$log = Join-Path $here 'supervisor.log'
$beat = Join-Path $here 'supervisor.heartbeat'
$diag = Join-Path $here 'diagnostics'

# 改动（P0-4，参数化）：端口不再写死 8642/8650/8660，改读 product.config.json（文件缺失就用内置默认值继续跑）。
# 8642 属 DSH 可选模块：enableDsh=false（方案甲）时守护完全不碰 DSH 和它的三扇门，只守画面子系统。
# 为什么必须这样：以前守护把 DSH 当必活组件，方案甲下它会每十几秒去重启一个永远不该启动的 DSH，
# 日志被 restart 记录刷满，真正该管的画面故障反而被淹没。
. (Join-Path $here 'product-config.ps1')
$cfg = Get-ProductConfig -AppDir $here
$port = [int]$cfg.ports.dsh
$proxyPort = [int]$cfg.ports.door
$screenPort = [int]$cfg.ports.screen
$enableDsh = [bool]$cfg.enableDsh

# 改动（2026-11-04）：配置原来只在进程启动时读一次 —— 改 enableDsh 必须重启 supervisor 才生效，
# 而 supervisor 由安装器以提权方式拉起时，普通权限进程根本杀不掉它（实测 Access denied），
# 用户只能重启机器。下面这个函数按 product.config.json 的修改时间做增量重读：
# 方案甲/乙切换当场生效；端口变更只告警（换端口必须重启守护，否则会把正在跑的门留在半开状态）。
$script:cfgStamp = if (Test-Path (Join-Path $here 'product.config.json')) { (Get-Item (Join-Path $here 'product.config.json')).LastWriteTimeUtc.Ticks } else { -1 }
function Read-ConfigSnapshot {
  $cfgFile = Join-Path $here 'product.config.json'
  $stamp = if (Test-Path $cfgFile) { (Get-Item $cfgFile).LastWriteTimeUtc.Ticks } else { -1 }
  if ($stamp -eq $script:cfgStamp) { return $null }
  $script:cfgStamp = $stamp
  try { $c = Get-ProductConfig -AppDir $here } catch { Log ('[warn] 配置重读失败，继续用旧值: ' + $_.Exception.Message); return $null }
  if (-not $c) { return $null }
  return [pscustomobject]@{
    EnableDsh  = [bool]$c.enableDsh
    DshPort    = [int]$c.ports.dsh
    DoorPort   = [int]$c.ports.door
    ScreenPort = [int]$c.ports.screen
  }
}

# 改动（P0-1）：$screenIp 原来写死一个固定的 tailnet 地址。换一台机器/换一个 tailnet 后，守护拿它去 curl /health
# 必然失败，而且是**静默**失败：退回去看 screen-latest.jpg 的时间戳，可管道模式根本不写这个文件
# （capture.cs 只在没有管道客户端时才写文件），于是"画面卡死"和"注入器卡死"这两类最重要的自愈全部失效。
# 现在改成自动发现：tailscale ip -4 → 取不到才退回 127.0.0.1（不写进配置文件让客户填）。
$tsResolved = Resolve-ProductRuntime -AppDir $here -Name 'tailscale' -Config $cfg -WellKnownDirs (Get-TailscaleWellKnownDirs)
$tsInfo = Get-TailscaleInfo -TailscaleExe $tsResolved.Path
$screenIp = $tsInfo.Ip
if (-not $screenIp) { $screenIp = '127.0.0.1' }
$serviceLog = Join-Path $here 'web-lan.log'
$restart = Join-Path $here 'start-phone-access.ps1'
$syncScript  = Join-Path $here 'sync-profile-plugins.ps1'
$syncStamp   = Join-Path $here 'plugin-sync.stamp'
$syncPending = Join-Path $here 'plugin-sync.pending'
$syncBackup  = Join-Path $here 'plugin-sync-backup'
$webProfile  = Join-Path $env:USERPROFILE '.dsh\profiles\web'
$memLimitMB = 4500
$logLimitMB = 25
# 桌面端自更新维护窗口：更新时应用会先退出、再由 NSIS 安装器替换 exe/app.asar，
# 这段时间 8642 本来就是断的。守护若在十几秒内就把 DSH 拉起来，安装器会因为
# “程序仍在运行 / 文件被占用”直接放弃（2026-10-27 的 0.2.1-rc.3 更新就是这么失败的）。
# 三种来源：手工 maintenance.flag（内容可写秒数，默认 180）、安装器进程在跑、刚下完包。
$maintenanceFlag = Join-Path $here 'maintenance.flag'
# 2026-11-20 修：这里原来写死本机品牌目录名，发布版 scrub 会把它改成不存在的路径（'@phoneaccess-updater'），
# 于是"刚下完更新包"这条维护窗口永远不成立 → DSH 更新时守护照常重启控制台，把更新打断。
# 改成在 %LOCALAPPDATA% 下自动发现 *updater 目录：与品牌名无关，scrub 洗不洗都找得到。
$updaterRoot = $null
try {
  $cand = Get-ChildItem $env:LOCALAPPDATA -Directory -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -match 'updater$' } |
          Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($cand) { $updaterRoot = $cand.FullName }
} catch { }
$updaterPending = if ($updaterRoot) { Join-Path $updaterRoot 'pending' } else { Join-Path $env:LOCALAPPDATA '@deepseek-aidsh-desktop-updater\pending' }
$maintenanceSec  = 180
$notListeningGrace = 8   # 连续几轮探测不到 8642 才重启（每轮 8 秒 → 约 64 秒）
# 2026-11-18（用户："我在更新 dsh 的时候别阻止我"）：
# 原来这里只有 2 轮（16 秒）。桌面版 GUI 更新/重启时，8642 断几十秒是正常的，
# 16 秒根本不够 —— 守护会抢先拉起一个命令行版 CLI 占住 8642，
# 于是 GUI 更新完启动时鉴权失败（Web authentication failed），用户以为"打不开"。
# 配合下面的"GUI 在跑就不接管"双保险，64 秒只在真挂时才动手。

if (-not (Test-Path $diag)) { New-Item -ItemType Directory -Path $diag -Force | Out-Null }

function Log([string]$message) {
  ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) |
    Out-File -FilePath $log -Append -Encoding utf8
}

function Test-Endpoint {
  try {
    $null = Invoke-WebRequest -Uri "http://127.0.0.1:$port/" -UseBasicParsing -TimeoutSec 6 -ErrorAction Stop
    return $true
  } catch {
    if ($null -ne $_.Exception.Response) { return $true }  # 401/403 still means alive
    return $false
  }
}

function Get-Owner([int]$localPort) {
  (Get-NetTCPConnection -State Listen -LocalPort $localPort -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -eq '127.0.0.1' } |
    Select-Object -First 1).OwningProcess
}

# 2026-11-22【红线：不许托管别人的进程】
# 8642 上跑的可能是**外部程序**（某些桌面版应用会自己监听这个端口）。实测本机：
#   127.0.0.1:8642 = 外部桌面程序（不是我们安装目录里的）
#   本机 tailnet 地址:8642 / 127.0.0.1:8650 = 我们自己的 tunnel-proxy（门）
# 原来守护把「8642 的监听者」一律当成自己的控制台：内存超限或探活失败就 Restart-Service，
# 而那个函数会 Stop-Process 杀掉 8642 的 owner —— 等于替用户把别人的控制台杀了。
# 规则：只有**安装目录内**的进程归我们管；目录外的一律只当"已在监听"，不探内存、不探健康、不重启。
function Get-OwnerPath([int]$procId) {
  try { return [string](Get-Process -Id $procId -ErrorAction Stop).Path } catch { return '' }
}
function Test-OwnProcess([int]$procId) {
  $p = Get-OwnerPath $procId
  if (-not $p) { return $false }
  $root = $here.TrimEnd('\') + '\'
  return $p.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
}

# Extra doors: the tailnet-IP door is a separate proxy process and needs its own check;
# the tailnet name door is the 127.0.0.1:8650 listener above.
# 2026-10-31 安全收紧：LAN 门已移除，不再检查 lan-url.txt（旧文件残留也不管）。
function Test-UrlDoor([string]$urlFile) {
  if (-not (Test-Path $urlFile)) { return $true }
  $u = (Get-Content $urlFile -Raw).Trim()
  $m = [regex]::Match($u, '//([^:/]+):(\d+)/')
  if (-not $m.Success) { return $true }
  $hostIp = $m.Groups[1].Value
  $p = [int]$m.Groups[2].Value
  return [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue |
      Where-Object { $_.LocalAddress -eq $hostIp })
}

function Test-TailDoor {
  return (Test-UrlDoor (Join-Path $here 'tailip-url.txt'))
}

function Save-Diagnostics([string]$reason) {
  try {
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $target = Join-Path $diag "restart-$stamp.txt"
    $lines = @("reason: $reason", "time: $(Get-Date -Format o)")
    $owner = Get-Owner $port
    if ($owner) {
      $proc = Get-Process -Id $owner -ErrorAction SilentlyContinue
      if ($proc) {
        $lines += "pid: $($proc.Id) name: $($proc.ProcessName) cpu: $([math]::Round($proc.CPU, 1))s ws: $([math]::Round($proc.WorkingSet64 / 1MB))MB threads: $($proc.Threads.Count) responding: $($proc.Responding)"
      }
    }
    $lines += '--- service log tail ---'
    $lines += (Get-Content $serviceLog -ErrorAction SilentlyContinue | Select-Object -Last 40)
    Set-Content -Path $target -Value $lines -Encoding UTF8
    Log "diagnostics saved: $target"
  } catch {
    Log "diagnostics failed: $($_.Exception.Message)"
  }
}

# 更新/安装期间一律不许重启：返回非空字符串表示当前处于维护窗口（内容写进日志）。
# 手工方式（推荐）：更新前跑 `maintenance.ps1 -Minutes 3`，3 分钟内守护只探活不动手。
function Get-MaintenanceWindow {
  if (Test-Path $maintenanceFlag) {
    $seconds = $maintenanceSec
    $raw = Get-Content $maintenanceFlag -Raw -ErrorAction SilentlyContinue
    if ($raw -and $raw.Trim() -match '^\d+$') { $seconds = [int]$raw.Trim() }
    $age = ((Get-Date) - (Get-Item $maintenanceFlag).LastWriteTime).TotalSeconds
    if ($age -lt $seconds) { return ('maintenance.flag {0}s/{1}s' -f [math]::Round($age), $seconds) }
  }
  $installer = Get-Process -ErrorAction SilentlyContinue |
    Where-Object {
      # 2026-11-20 修：原正则带品牌名，scrub 会把它改成带引号的拼接字面量（永远匹配不到），
      # 于是更新时守护认不出安装器、立刻把控制台拉回去 → 更新被打断。
      # 改成两条与品牌无关的判据：①进程路径在更新器目录下；②进程名以 -win-x64 结尾。
      try {
        if ($updaterRoot -and $_.Path -and $_.Path.StartsWith($updaterRoot, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
      } catch { }
      return ($_.ProcessName -match '-win-x64$' -or $_.ProcessName -eq 'installer')
    }
  if ($installer) { return ('installer running pid={0}' -f $installer[0].Id) }
  $info = Join-Path $updaterPending 'update-info.json'
  if (Test-Path $info) {
    $age = ((Get-Date) - (Get-Item $info).LastWriteTime).TotalSeconds
    if ($age -lt $maintenanceSec) { return ('update downloaded {0}s ago' -f [math]::Round($age)) }
  }
  return $null
}

function Restart-Service([string]$reason) {
  Save-Diagnostics $reason
  $owner = Get-Owner $port
  if ($owner) {
    # 2026-11-22【红线】只杀安装目录内的进程。外部程序（DSH 桌面版等）只记录，不动。
    if (Test-OwnProcess $owner) {
      $p = Get-Process -Id $owner -ErrorAction SilentlyContinue
      if ($p) {
        Log "killing dsh web pid=$owner ($($p.ProcessName), ws=$([math]::Round($p.WorkingSet64/1MB))MB): $reason"
        Stop-Process -Id $owner -Force -ErrorAction SilentlyContinue
      }
    } else {
      Log ("skip killing external process on port {0} (pid={1}, path={2}): {3}" -f $port, $owner, (Get-OwnerPath $owner), $reason)
    }
  }
  Start-Sleep -Seconds 2
  if ((Test-Path $serviceLog) -and ((Get-Item $serviceLog).Length -gt ($logLimitMB * 1MB))) {
    Move-Item $serviceLog "$serviceLog.old" -Force -ErrorAction SilentlyContinue
    Log 'service log rotated'
  }
  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $restart -Quiet 2>&1 |
    Out-File -FilePath $log -Append -Encoding utf8
  Start-Sleep -Seconds 15
}

# singleton guard: an OS-exclusive handle on supervisor.lock; a second copy exits
try {
  $script:lockHandle = [IO.File]::Open((Join-Path $here 'supervisor.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
  Log 'another supervisor already holds supervisor.lock; exiting'
  exit 0
}

Log '=== supervisor start ==='
# 改动（P0-1）：把自动发现的结果写进日志。不写的话，"守护的眼睛没接上"这件事本身还是静默的。
if ($tsInfo.Ip) {
  Log ("tailnet ip discovered: {0}; screen health probe -> http://{1}:{2}/health" -f $screenIp, $screenIp, $screenPort)
} else {
  Log ("[warn] tailnet ip 没取到（{0}）；/health 探测退回 http://127.0.0.1:{1} —— 如果画面服务没有绑定 127.0.0.1，帧新鲜度判断会失效（会在下面反复告警）" -f $tsInfo.Note, $screenPort)
}
if ($enableDsh) {
  Log ("enableDsh=true: 同时守护 DSH({0})、门({1}) 与画面({2})" -f $port, $proxyPort, $screenPort)
} else {
  Log ("enableDsh=false（方案甲）: 只守护画面子系统({0})，不检查也不拉起 DSH 与它的门" -f $screenPort)
}
$fails = 0
$inputHungRounds = 0
$notListeningRounds = 0
$probeFailRounds = 0
$screenProbeFails = 0
# 2026-11-09：音频「进程在但管道僵死」的连续计数（见下面 helperDown 那段）
$audioStaleRounds = 0
$maintenanceLogged = $false
$lastBeat = Get-Date
# 2026-11-07：tailnet 地址重新发现的限速时间戳（见循环开头那段）
$lastTailnetRebind = $null
# 2026-11-07：本轮探测到的 tailnet 地址（空=还没起来）
$tailnetNow = ''
$tailnetWaitLogged = $false

while ($true) {
  try {
    Set-Content -Path $beat -Value (Get-Date -Format o) -Encoding ascii -ErrorAction SilentlyContinue
    if ((Test-Path $log) -and ((Get-Item $log).Length -gt 5MB)) {
      Move-Item $log "$log.old" -Force -ErrorAction SilentlyContinue
      Log 'supervisor log rotated'
    }

    # 改动（2026-11-07）：开机自启时 Tailscale 往往还没起来（实测开机 18 秒就跑 autostart，
    # tailnet ip 取不到 → 画面服务只绑了 127.0.0.1 → 手机连不上，用户以为"服务没自启"）。
    # 这里在守护循环里周期性重新发现 tailnet ip：一旦出现了（或换了地址），重启一次服务，
    # 让 screen-server / 门按新地址重新绑定。限速 3 分钟一次，避免 Tailscale 抖动时反复重启。
    try {
      $tsNow = Get-TailscaleInfo -TailscaleExe $tsResolved.Path
      $ipNow = $tsNow.Ip
      $tailnetNow = $ipNow
      if ($ipNow -and ($ipNow -ne $screenIp)) {
        if (-not $lastTailnetRebind -or (((Get-Date) - $lastTailnetRebind).TotalSeconds -ge 180)) {
          Log ("tailnet ip 变化/出现: {0} -> {1}；重启服务让它重新绑定（开机自启时 Tailscale 常常还没就绪）" -f $screenIp, $ipNow)
          $screenIp = $ipNow
          $lastTailnetRebind = Get-Date
          & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $restart -Quiet 2>&1 |
            Out-File -FilePath $log -Append -Encoding utf8
          Start-Sleep -Seconds 8
          continue
        }
      }
    } catch { }

    # 改动（2026-11-04）：配置热重读（见文件头 Read-ConfigSnapshot）。
    # 只改 $enableDsh 这一个开关：端口不在这里换，避免把正在跑的门换成半开状态。
    $snap = Read-ConfigSnapshot
    if ($snap) {
      if (($snap.DshPort -ne $port) -or ($snap.DoorPort -ne $proxyPort) -or ($snap.ScreenPort -ne $screenPort)) {
        Log ("[warn] 配置里的端口变了: dsh {0}->{1} / door {2}->{3} / screen {4}->{5}；本守护仍用旧端口，换端口需要重启守护" -f $port, $snap.DshPort, $proxyPort, $snap.DoorPort, $screenPort, $snap.ScreenPort)
      }
      if ($snap.EnableDsh -ne $enableDsh) {
        $enableDsh = $snap.EnableDsh
        if ($enableDsh) {
          Log 'config changed: enableDsh -> true（方案乙），从本轮起守护 DSH(8642) 与它的门(8650)'
        } else {
          Log 'config changed: enableDsh -> false（方案甲），从本轮起不再守护 DSH 与它的门（残留进程由 start-phone-access 停掉）'
        }
        $notListeningRounds = 0
        $fails = 0
      }
    }

    # 许可证状态刷新：客户把 licence.json 放进安装目录后，不用重启服务就会生效
    # （machine.id 有缓存，这一句很便宜；失败不吞掉守护逻辑）
    try {
      $licState = Join-Path $here 'licence-state.ps1'
      if (Test-Path -LiteralPath $licState) { & $licState -AppDir $here -Quiet | Out-Null }
    } catch { Log ('licence-state failed: ' + $_.Exception.Message) }

    # 维护窗口优先于一切重启动作：更新安装期间 8642 断属于正常现象，
    # 这一轮只写 heartbeat、不碰任何进程。
    # 改动（P0-4）：维护窗口是为 DSH 桌面端自更新准备的，方案甲（enableDsh=false）下没有 DSH，直接跳过。
    $maint = if ($enableDsh) { Get-MaintenanceWindow } else { $null }
    if ($maint) {
      if (-not $maintenanceLogged) {
        Log "update in progress ($maint); suppressing restarts"
        $maintenanceLogged = $true
      }
      $notListeningRounds = 0
      $fails = 0
      Start-Sleep -Seconds 5
      continue
    }
    if ($maintenanceLogged) {
      Log 'update window ended; restart checks resumed'
      $maintenanceLogged = $false
    }

    # 插件自动对齐：每 10 分钟和桌面 profile 比一次。脚本自己只写文件、不重启，
    # 重启统一由本循环做，避免两个进程抢着重启把 web-lan.log 清空、token 弄丢。
    # 改动（P0-4）：插件对齐是 DSH 的事，方案甲（enableDsh=false）下跳过。
    try {
      if ($enableDsh -and (Test-Path $syncScript)) {
        $due = (-not (Test-Path $syncStamp)) -or (((Get-Date) - (Get-Item $syncStamp).LastWriteTime).TotalMinutes -ge 10)
        if ($due) {
          & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $syncScript -Quiet 2>&1 |
            Out-File -FilePath $log -Append -Encoding utf8
          Set-Content -Path $syncStamp -Value (Get-Date -Format o) -Encoding ascii -ErrorAction SilentlyContinue
        }
      }
    } catch { Log "plugin sync failed: $($_.Exception.Message)" }

    if ($enableDsh -and (Test-Path $syncPending)) {
      $why = (Get-Content $syncPending -Raw -ErrorAction SilentlyContinue).Trim()
      Log "plugin config changed ($why); restarting dsh web"
      Restart-Service 'plugin-sync'
      Start-Sleep -Seconds 20
      if (-not (Get-Owner $port)) {
        Log 'plugin sync broke startup; rolling back web/package.json'
        try {
          Copy-Item (Join-Path $syncBackup 'package.json') (Join-Path $webProfile 'package.json') -Force -ErrorAction Stop
          $bkPatch = Join-Path $syncBackup 'cordis.patch.yml'
          if (Test-Path $bkPatch) { Copy-Item $bkPatch (Join-Path $webProfile 'cordis.patch.yml') -Force }
          Restart-Service 'plugin-sync-rollback'
        } catch { Log "rollback failed: $($_.Exception.Message)" }
      }
      Remove-Item $syncPending -Force -ErrorAction SilentlyContinue
      continue
    }

    # 改动（P0-4）：DSH 与它的门只在 enableDsh=true 时参与判活；方案甲下这两行取到 0，
    # 下面的两个 if 也因此整段跳过（否则守护会每十几秒重启一个不该存在的 DSH）。
    $dshPid = if ($enableDsh) { Get-Owner $port } else { 0 }
    $proxyPid = if ($enableDsh) { Get-Owner $proxyPort } else { 0 }

    if ($enableDsh -and -not $dshPid) {
      # 2026-11-18 回滚说明：这里曾经加过一段"看到桌面版 GUI 在跑就不接管 8642"的保护，
      # 起因是误判（当时以为 GUI 抢 8642 导致 Web authentication failed）。
      # 真实根因是 product.config.local.json 把 enableDsh 覆盖成 true、且 DSH 重装后 dsh.cmd 路径变了。
      # 而 DSH 桌面版重装后用的是**随机端口**（实测 51064），跟轻屏的 8642 根本不冲突 ——
      # 那段保护不仅没用，还会让"轻屏自己起的 DSH web 挂了也不重启"。已删除。
      # 端口断开先别急着拉起来：应用退出/更新时端口本来就是断的。
      # 连续 $notListeningGrace 轮都不通，才认定真的挂了。
      $notListeningRounds++
      if ($notListeningRounds -lt $notListeningGrace) {
        Log "dsh web is not listening (round $notListeningRounds/$notListeningGrace); waiting"
        Start-Sleep -Seconds 8
        continue
      }
      Log 'dsh web is not listening; restarting'
      Restart-Service 'not-listening'
      $fails = 0
      $notListeningRounds = 0
      continue
    }
    $notListeningRounds = 0

    if ($enableDsh -and (-not $proxyPid -or -not (Test-TailDoor))) {
      # 2026-11-07：tailnet 还没起来时，tailnet-IP 那道门必然连不上，重启纯属白折腾，
      # 还会把刚起来的画面服务连着重启好几次（实测开机那 1 分钟内连着重启 3 次）。
      # 这种情况直接跳过，等 Tailscale 拿到地址后由循环开头的重发现逻辑重启一次。
      if (-not $tailnetNow) {
        if (-not $tailnetWaitLogged) { Log 'tailnet 还没就绪：暂不重启门（等 Tailscale 起来后会自动绑定一次）'; $tailnetWaitLogged = $true }
        Start-Sleep -Seconds 8
        continue
      }
      $tailnetWaitLogged = $false
      Log "a proxy door is not listening (tailnet=$([bool]$proxyPid) tailip=$([bool](Test-TailDoor))); restarting proxies"
      & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $restart -Quiet 2>&1 |
        Out-File -FilePath $log -Append -Encoding utf8
      Start-Sleep -Seconds 10
      continue
    }

    # screen viewer: capture helper + viewer server (separate from DSH, cheap to restart)
    $capProc = Get-Process capture -ErrorAction SilentlyContinue
    $captureOk = [bool]$capProc
    $screenOk = [bool](Get-NetTCPConnection -State Listen -LocalPort $screenPort -ErrorAction SilentlyContinue)
    # 2026-11-05：光看端口 listening 不够。node 的事件循环卡死时端口照样在监听、
    # 但所有 HTTP 请求都超时（实测卡死 6 分钟没被发现，用户只能手动重启）。
    # 必须让 /health 在 3 秒内答出内容才算活着；连续 2 轮不通才重启，避免误杀。
    if ($screenOk) {
      $healthText0 = ''
      try { $healthText0 = (& curl.exe -s --max-time 3 "http://${screenIp}:${screenPort}/health") -join '' } catch { }
      if (-not $healthText0.Trim()) {
        $screenProbeFails++
        if ($screenProbeFails -ge 2) {
          $screenOk = $false
          $screenProbeFails = 0
          Log ("/health 连续 2 轮无响应（端口还在监听）：按服务卡死处理")
        }
      } else {
        $screenProbeFails = 0
      }
    } else {
      $screenProbeFails = 0
    }
    $capFat = $capProc -and ($capProc.WorkingSet64 -gt 300MB)
    # 声音采集 / 输入注入器是独立进程，任何一个掉线都重新走一次 start-screen.ps1 补齐
    $helperDown = -not (Get-Process audio -ErrorAction SilentlyContinue) -or -not (Get-Process input -ErrorAction SilentlyContinue)

    # 2026-11-09：进程在 != 音频正常。实测 audio.exe 跑久了它的命名管道服务端会僵死：
    # 进程还在、rms 还在写、chunks 还在涨，但不再接受新客户端连接，screen-server 一直
    # "audio: disconnected (ETIMEDOUT)"，用户表现是"莫名其妙没声音，怎么操作都不会好"。
    # 已发生三次，每次只能手动重启 audio.exe。以前 $helperDown 只看进程是否存在，抓不到这个。
    # 判据：有观众 + 已经有音频数据 + audioAge 超过 3 秒，连续 2 轮才动手（避免抖一下误杀）。
    $audioHung = $false
    if (-not $helperDown -and $healthText0) {
      $mView = [regex]::Match($healthText0, 'viewers=(\d+)')
      $mChunks = [regex]::Match($healthText0, '"audioChunks"\s*:\s*(\d+)')
      $mAge = [regex]::Match($healthText0, '"audioAge"\s*:\s*(-?[\d.]+)')
      $hasAudioData = $mChunks.Success -and ([int]$mChunks.Groups[1].Value -gt 0)
      $viewerNow = $mView.Success -and ([int]$mView.Groups[1].Value -gt 0)
      # 2026-11-27【审计 F15】/health 的 audio={"pipe","running","clients","chunks","age"}：
      # 分辨"用户没开声音（clients=0，不该动）"与"有人要听但一条块都没有（管道名错/consumer 不读，该重启）"。
      $audioClients = -1
      $audioRunning = $false
      $mAudio = [regex]::Match($healthText0, 'audio=\s*\{([^}]*)\}')
      if ($mAudio.Success) {
        $ab = $mAudio.Groups[1].Value
        $mc2 = [regex]::Match($ab, '"clients"\s*:\s*(\d+)')
        if ($mc2.Success) { $audioClients = [int]$mc2.Groups[1].Value }
        $mr2 = [regex]::Match($ab, '"running"\s*:\s*(true|false)')
        if ($mr2.Success) { $audioRunning = ($mr2.Groups[1].Value -eq 'true') }
      }
      if ($audioClients -gt 0 -and $audioRunning -and (-not $hasAudioData)) {
        # 有客户端在听、进程在跑、但一条块都没有 → 管道名不一致 / consumer 不读（2026-11-27 实际形态）
        $audioStaleRounds++
        Log ("audio 完全没有块：clients={0} chunks=0（连续 {1} 轮），管道名或 consumer 可能不对" -f $audioClients, $audioStaleRounds)
        if ($audioStaleRounds -ge 2) {
          $audioHung = $true
          Log "audio 连续 2 轮「有客户端但零块」：按管道僵死处理，重启 screen viewer（会重建 audio 管道）"
        }
      } elseif ($viewerNow -and $hasAudioData -and $mAge.Success) {
        $ageNow = [double]$mAge.Groups[1].Value
        if ($ageNow -gt 3.0) {
          $audioStaleRounds++
          Log ("audio 陈旧：audioAge={0}s（连续 {1} 轮），audio.exe 进程在但可能管道僵死" -f $ageNow, $audioStaleRounds)
          if ($audioStaleRounds -ge 2) {
            $audioHung = $true
            Log "audio 连续 2 轮陈旧：按「管道僵死」处理，重启 screen viewer（会重建 audio 管道）"
          }
        } else {
          if ($audioStaleRounds -gt 0) { Log 'audio 已恢复新鲜，重置陈旧计数' }
          $audioStaleRounds = 0
        }
      } else {
        # 没人看、或用户没开声音（audioChunks=0）时不做判断，避免误杀
        $audioStaleRounds = 0
      }
    }

    # 注入器若以管理员权限运行（计划任务 DSH Input Injector 指向 %ProgramFiles%\PhoneAccessInput），
    # 普通权限的 supervisor 既 Stop-Process 不掉它、也读不到它的细节：只能靠 /health 的
    # input.connected 判断它是否活着。进程在、但管道连不上超过 2 轮 → 重启计划任务。
    # 改动（第二轮 P0-2 / I1）：判定条件从"用户可写目录里的标记文件"改成"任务真的指向
    # Program Files 里的那份 exe"——标记文件标准用户就能造/能删，不能当安全判断依据。
    $inputElevAction = ''
    try {
      $tInj = Get-ScheduledTask -TaskName 'DSH Input Injector' -ErrorAction SilentlyContinue
      if ($tInj) { $inputElevAction = [string](@($tInj.Actions)[0].Execute) }
    } catch { }
    $pfRootSup = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
    $elevExeSup = Join-Path (Join-Path $pfRootSup 'PhoneAccessInput') 'input.exe'
    $inputElevated = [bool]($inputElevAction -and ($inputElevAction -eq $elevExeSup))
    $inputHung = $false
    if ((Get-Process input -ErrorAction SilentlyContinue) -and $inputElevated) {
      $h = ''
      try { $h = (& curl.exe -s --max-time 3 "http://${screenIp}:$screenPort/health") -join '' } catch { }
      if ($h -match '"connected":false') {
        $inputHungRounds++
        if ($inputHungRounds -ge 2) { $inputHung = $true; $inputHungRounds = 0 }
      }
      else { $inputHungRounds = 0 }
    }

    # capture parks itself when nobody watches, so only judge frame freshness while a
    # viewer is actually connected (a parked capture would otherwise look dead)
    $viewers = 0
    try { $viewers = [int]((Get-Content (Join-Path $here 'viewers.count') -Raw).Trim()) } catch { $viewers = 0 }
    # pipe mode never writes screen-latest.jpg, so ask the viewer server for the newest
    # frame's age instead of stat()ing a file that is intentionally stale
    $frameStale = $false
    if ($viewers -gt 0) {
      $healthText = ''
      try { $healthText = (& curl.exe -s --max-time 3 "http://${screenIp}:$screenPort/health") -join '' } catch { }
      # 改动（P0-1）：探测彻底打不通要留痕。不写这段的话，/health 失败 → 退回看 screen-latest.jpg →
      # 管道模式下那个文件永远不更新 → 一帧过期就重启抓屏，现场看起来像"守护在乱杀进程"。
      if (-not $healthText.Trim()) {
        $probeFailRounds++
        if ($probeFailRounds -eq 1 -or ($probeFailRounds % 30) -eq 0) {
          Log ("[warn] /health 探测不通（第 {0} 轮）: http://{1}:{2}/health；帧新鲜度判断退回 screen-latest.jpg（管道模式下该文件不更新，可能误判）" -f $probeFailRounds, $screenIp, $screenPort)
        }
      } else {
        $probeFailRounds = 0
      }
      if ($healthText -match 'age=([0-9.]+)') {
        $frameStale = ([double]$Matches[1] -gt 10)
      } else {
        $framePath = Join-Path $here 'screen-latest.jpg'
        if (Test-Path $framePath) {
          $frameStale = (((Get-Date) - (Get-Item $framePath).LastWriteTime).TotalSeconds -gt 10)
        } else { $frameStale = $true }
      }
    }

    if ($inputHung) {
      Log 'input injector alive but pipe not connected (elevated mode); restarting scheduled task'
      # 改动（第二轮 P0-2）：原来两条都是 -ErrorAction SilentlyContinue，一旦普通权限没有
      # Stop 权限，这条自愈会永久静默失败，现场只看到"注入器连着但点不动"。失败必须留痕。
      try { Stop-ScheduledTask -TaskName 'DSH Input Injector' -ErrorAction Stop }
      catch { Log ('[warn] Stop-ScheduledTask failed: ' + $_.Exception.Message + ' (普通权限可能没有 Stop 权限)') }
      Start-Sleep -Seconds 1
      try { Start-ScheduledTask -TaskName 'DSH Input Injector' -ErrorAction Stop }
      catch { Log ('[warn] Start-ScheduledTask failed: ' + $_.Exception.Message) }
      Start-Sleep -Seconds 4
    }

    if (-not $captureOk -or -not $screenOk -or $capFat -or $frameStale -or $helperDown -or $audioHung) {
      if ($capFat -and $capProc) {
        Log ("capture.exe memory high ({0}MB); restarting it" -f [math]::Round($capProc.WorkingSet64 / 1MB))
        Stop-Process -Id $capProc.Id -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
      }
      if ($frameStale -and $capProc) {
        Log "capture stalled (>10s without a frame while $viewers viewer(s) connected); restarting it"
        Stop-Process -Id $capProc.Id -Force -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 1
      }
      Log "screen viewer down (capture=$captureOk server=$screenOk fat=$capFat stale=$frameStale helpers=$(-not $helperDown)); restarting it"
      $capLog = Join-Path $here 'screen-capture.log'
      if ((Test-Path $capLog) -and ((Get-Item $capLog).Length -gt 2MB)) {
        Move-Item $capLog "$capLog.old" -Force -ErrorAction SilentlyContinue
      }
      $screenScript = Join-Path $here 'start-screen.ps1'
      if (Test-Path $screenScript) {
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $screenScript -Quiet 2>&1 |
          Out-File -FilePath $log -Append -Encoding utf8
      }
      Start-Sleep -Seconds 5
    }

    # 改动（P0-4）：下面是 DSH 自身的存活/内存/HTTP 探活，只在 enableDsh=true 时有意义（方案甲整段跳过）。
    if ($enableDsh -and $dshPid -and -not (Test-OwnProcess $dshPid)) {
      # 2026-11-22【红线】：8642 是**外部程序**在服务（本机实测 = 某个桌面版应用）。
      # 只维护门（tunnel-proxy），绝不探它的内存/健康、也绝不重启它 —— 它归那个应用自己管。
      if (-not $script:externalConsoleLogged) {
        Log ("port {0} is served by an external program (pid={1}, path={2})；只维护门，不探活/不重启它" -f $port, $dshPid, (Get-OwnerPath $dshPid))
        $script:externalConsoleLogged = $true
      }
    } elseif ($enableDsh) {
    $script:externalConsoleLogged = $false
    $proc = Get-Process -Id $dshPid -ErrorAction SilentlyContinue
    if (-not $proc) { $fails = 0; Start-Sleep -Seconds 5; continue }

    if ($proc.WorkingSet64 -gt ($memLimitMB * 1MB)) {
      Log "memory over limit ($([math]::Round($proc.WorkingSet64/1MB))MB > ${memLimitMB}MB); restarting"
      Restart-Service 'memory-limit'
      $fails = 0
      continue
    }

    if (Test-Endpoint) {
      $fails = 0
    } else {
      $fails++
      Log "health check failed ($fails/3)"
      if ($fails -ge 3) {
        Restart-Service 'unresponsive'
        $fails = 0
        continue
      }
    }

    if (((Get-Date) - $lastBeat).TotalMinutes -ge 30) {
      $up = (Get-Date) - $proc.StartTime
      Log ("heartbeat: pid={0} uptime={1:hh\:mm\:ss} ws={2}MB threads={3}" -f $dshPid, $up, [math]::Round($proc.WorkingSet64/1MB), $proc.Threads.Count)
      $lastBeat = Get-Date
    }
    }
  } catch {
    Log "supervisor loop error: $($_.Exception.Message)"
  }

  # 2026-11-05：8 秒 → 3 秒。用户反馈"重启后要等很久才能看"：
  # 画面服务被杀之后，守护全靠这一轮循环发现，8 秒轮询 + 启动脚本 ≈ 10–20 秒空窗；
  # 缩到 3 秒后实测空窗 ~5–6 秒。每轮的检查都是本机进程/端口查询，开销可以忽略。
  Start-Sleep -Seconds 3
}