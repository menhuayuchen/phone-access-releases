param([switch]$Quiet)

$ErrorActionPreference = 'Continue'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

# 改动（P0-2/P0-3/P0-4，参数化）：原来这三行写死 node/python/tailscale 的绝对路径、写死画面端口 8660、
# 第 104 行写死抓屏宽度 2560。换台机器就整条链失效（而且只在日志里留一行，客户看不到）。
# 现在统一走 product.config.json + 自动发现：自带运行时目录 → PATH → 常见安装位置，找不到才报中文错误。
. (Join-Path $here 'product-config.ps1')
$cfg = Get-ProductConfig -AppDir $here
foreach ($warn in @($cfg.Warnings)) { if ($warn) { Write-Host "[!] 配置提示：$warn" } }
# 改动（PWA/HTTPS）：加载 HTTPS 支持模块。它负责探测"这个 tailnet 能不能签证书"
# 并把 https://<机器名>/ 指到画面服务——手机要"安装成 App"必须走这条 HTTPS 入口。
try { . (Join-Path $here 'https-setup.ps1') } catch { }

$nodeInfo = Resolve-ProductRuntime -AppDir $here -Name 'node' -Config $cfg
$node = $nodeInfo.Path
if (-not $node) {
  Write-Host '[x] 找不到 node.exe，画面服务起不来。三种解决办法，选一个：'
  Write-Host '    1) 把 node.exe 放进本目录的 runtime\ 里（产品自带运行时，客户机推荐这个）'
  Write-Host '    2) 在 product.config.json 的 runtime.nodePath 填 node.exe 的完整路径'
  Write-Host '    3) 把 node 装进系统 PATH 后重新运行'
  Write-Host ('    已尝试过：' + ($nodeInfo.Tried -join '；'))
  if (-not $Quiet) { Read-Host '按回车退出' }
  exit 1
}
$pyInfo = Resolve-ProductRuntime -AppDir $here -Name 'python' -Config $cfg
$py = $pyInfo.Path
$tsResolved = Resolve-ProductRuntime -AppDir $here -Name 'tailscale' -Config $cfg -WellKnownDirs (Get-TailscaleWellKnownDirs)
$ts = $tsResolved.Path
$screenPort = [int]$cfg.ports.screen
$frameFile = Join-Path $here 'screen-latest.jpg'
$keyFile = Join-Path $here 'screen.key'

function Test-Listen([string]$hostIp, [int]$p) {
  [bool](Get-NetTCPConnection -State Listen -LocalPort $p -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -eq $hostIp })
}

function Start-Detached([string]$commandLine) {
  # WMIClass.Create with a StartupInfo that hides the window: no console pops up,
  # and (unlike Start-Process) the child is not in the task scheduler's job tree.
  $startup = ([WMIClass]'Win32_ProcessStartup').CreateInstance()
  $startup.ShowWindow = 0
  $r = ([WMIClass]'Win32_Process').Create($commandLine, $here, $startup)
  if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create failed with $($r.ReturnValue)" }
  $r.ProcessId
}

function Get-LanIp {
  $candidates = @()
  $candidates += Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.InterfaceAlias -match 'WLAN|Wi-Fi' -and $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' }
  $candidates += Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object {
      $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and
      $_.InterfaceAlias -notmatch 'VMware|Loopback|vEthernet|Bluetooth|Tailscale'
    }
  ($candidates | Select-Object -First 1).IPAddress
}

# key (stable across restarts so existing QR/pages keep working)
if (-not (Test-Path $keyFile)) {
  $key = -join (1..32 | ForEach-Object { '0123456789abcdef'[(Get-Random -Maximum 16)] })
  Set-Content -Path $keyFile -Value $key -Encoding ascii -NoNewline
}
$key = (Get-Content $keyFile -Raw).Trim()

# 改动（P0-1/P0-2）：tailnet 地址改成自动发现（tailscale ip -4 优先，失败再从 status --json 补），
# 不再依赖写死的 tailscale.exe 路径；取不到就抛错，不再回退到局域网地址。
# 2026-10-31 安全收紧：**所有访问都必须走 Tailscale**，同一 Wi-Fi 也不例外
# （Tailscale 自己会在同一局域网里走直连，速度不受影响）。局域网不带 Tailscale 的连接一律不监听。
$tsState = Get-TailscaleInfo -TailscaleExe $ts
$tsIp = $tsState.Ip
# 离线模式（没有互联网/没有 Tailscale）：允许只靠局域网/电脑热点启动。
# 开关在 product.config.json → screen.offline，由页面「离线模式」里的开关写入。
$offlineMode = [bool]($cfg.screen -and $cfg.screen.offline)
# 2026-11-08：开机时 Tailscale 常常还没就绪（实测这次要 90 秒）。原来这里直接 exit 1，
# 导致这段时间 8660 完全不监听，用户以为"服务没自启"，只能手动去点。
# 现在先只绑 127.0.0.1 启动：tailscale serve 的转发目标就是 127.0.0.1，Tailscale 一就绪手机 HTTPS 立刻可用；
# 守护进程探测到 tailnet 地址后会自动重启本脚本补上 tailnet 监听。
# 安全姿态不变：仍然不提供绕过 Tailscale 的局域网入口（8660 只绑回环 + tailnet）。
if (-not $tsIp) {
  if ($offlineMode) {
    Write-Host "[!] Tailscale 没有连上（$($tsState.Note)）：按离线模式继续，只用局域网/热点访问。" -ForegroundColor Yellow
  } else {
    Write-Host "[!] Tailscale 还没就绪（$($tsState.Note)）：先只监听 127.0.0.1；守护进程会在拿到 tailnet 地址后自动重启绑定。" -ForegroundColor Yellow
  }
}
# 改动（PWA/HTTPS）：额外绑 127.0.0.1。
# 原因：手机要"安装成 App"必须走 HTTPS（service worker 只在安全上下文可用），
# 而 HTTPS 由 tailscale serve 提供，它默认转发到 127.0.0.1:<port>。
# 原来这里只绑 tailnet 地址和局域网地址，serve 转发过来会连接被拒。
# 绑 127.0.0.1 只对本机可见，不扩大暴露面（局域网和公网仍然进不来）。
$hosts = @('127.0.0.1', $tsIp) | Where-Object { $_ } | Select-Object -Unique
# 离线模式：把本机局域网 IPv4（Wi-Fi/以太网/电脑热点 192.168.137.x）也加进 8660 的监听列表
# 2026-11-07 18:2x：screen.lan 改走另一条路 —— 服务端自己开 **8662 的 HTTPS**，
# 8660 永远只给「回环 + Tailscale」。这样开局域网不用停用「拒绝局域网 8660」的防火墙规则，
# tailnet 入口的姿态完全不变。所以这里只给 offline 模式加 8660 的局域网地址。
$lanOnly = (-not $offlineMode) -and [bool]($cfg.screen -and $cfg.screen.lan)
if ($offlineMode) {
  $lanIps = @()
  try {
    $lanIps = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
      Where-Object { $_.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' -and $_.IPAddress -notmatch '^100\.' } |
      Select-Object -ExpandProperty IPAddress -Unique)
  } catch { }
  if ($lanIps.Count -gt 0) {
    $hosts = @($hosts + $lanIps) | Where-Object { $_ } | Select-Object -Unique
    Write-Host ('[i] 离线模式：额外监听 ' + ($lanIps -join ', '))
  }
}
elseif ($lanOnly) {
  Write-Host '[i] 局域网直连已开启：只额外监听 https://<局域网IP>:8662（8660 仍只给 Tailscale）'
}
$viewersFile = Join-Path $here 'viewers.count'

# 改动（P0-4）：启动前先查端口冲突。以前绑定失败只在 screen-server.log 里留一行，
# 客户看到的现象是"手机打不开、画面没有"，没有任何可操作的提示。现在直接说清谁占了、改哪个配置项。
$portConflict = Test-ProductPortConflict -Port $screenPort -OwnPattern 'screen-server\.mjs'
if ($portConflict) {
  Write-Host ('[x] ' + (Format-PortConflictMessage -Conflict $portConflict -ConfigKey 'ports.screen'))
  if (-not $Quiet) { Read-Host '按回车退出' }
  exit 1
}

# system sound: WASAPI loopback -> \\.\pipe\dsh-audio (WebRTC audio track)
# 2026-11-21 夜【音频完全没声音·真根因】—— 两层，缺一不可：
#  ① 原来的环境变量导出写在 `if ($running -eq 0)` 里，只有"这一轮要拉起 audio.exe"时才导出；
#     audio.exe 常被看门狗先拉起（或上次没退出）→ $running≠0 → 一行都不导出。
#  ② **更致命**：Start-Detached 用的是 WMI `Win32_Process.Create`，它**不继承 PowerShell 的 $env:**
#     （子进程拿到的是 WMI 提供者的环境）。实测：`$env:X=v` 之后用 WMI 起
#     `cmd /c echo %X%`，输出的是字面量 `%X%`；同样的命令用 Start-Process 起才拿得到 v。
#     → 所以 `$env:SCREEN_AUDIO_PIPE = ...` 对 screen-server **一点用都没有**（实测日志照样打印
#       pa-audio），必须在命令行里用 `set` 显式注入。这条也解释了 2026-11-21 白天那次"修好了"
#       为什么时好时坏：名字对不对全看服务端文件自己的默认值，跟这里导出什么无关。
# 规矩：管道名在本文件定义一次，audio/capture 用**位置参数**传、screen-server 用 `set` 传，
# 三处同源。capture 的帧管道同样从来没传对过（生产端连 pa-screen-frames、抓屏端听
# dsh-screen-frames），症状是 MJPEG/JPEG 那一路静默失效、/frame.jpg 退回读旧文件。
$audioPipe = 'dsh-audio'
$capturePipe = 'dsh-screen-frames'
# ⚠ 两个消费端收的**格式不一样**（踩过）：audio.exe 收**裸名字**（audio.mjs 自己拼 \\.\pipe\ 前缀），
# screen-server.mjs 的 SCREEN_PIPE 收**完整路径**（它的默认值就是 '\\\\.\\pipe\\pa-screen-frames'）。
# 给成裸名字，node 会当 Unix socket 路径 → 静默连不上（source 一直是 file）。
$capturePipePath = '\\.\pipe\' + $capturePipe
$audioExe = Join-Path $here 'audio.exe'
if (Test-Path $audioExe) {
  $running = @(Get-Process audio -ErrorAction SilentlyContinue).Count
  if ($running -eq 0) {
    Start-Detached "cmd.exe /c `"`"$audioExe`" $audioPipe `"$(Join-Path $here 'audio.log')`" > nul 2>&1`"" | Out-Null
    Write-Host '[i] starting audio loopback capture'
  }
}

# 远程输入注入器。workspace 里的文件带低完整性标签，低 IL 进程会被 UIPI 拦住，
# SetCursorPos/SendInput 会失败（错误 1300），所以把 input.exe 部署到 workspace 之外再启动。
#
# 改动（第二轮 P0-2 / I1）：两种模式必须分开，提权模式下**不许**再往用户可写目录部署/启动。
#   提权模式：计划任务 DSH Input Injector 用 RunLevel=Highest 执行
#             %ProgramFiles%\PhoneAccessInput\input.exe（普通用户写不了那个目录 → 替换 exe 提权没了）
#   非提权模式：仍然部署到 %LOCALAPPDATA%\DshInput、用当前用户权限启动
#             （同一完整性级别，不跨越权限边界，不构成提权）
#   判定"是不是提权模式"以**计划任务指向哪里**为准，不看标记文件：
#   标记文件以前放在用户可写目录里，能被伪造或误判；任务 Action 是管理员注册的，普通用户改不动。
$inputSrc = Join-Path $here 'input.exe'
$inputDir = Join-Path $env:LOCALAPPDATA 'DshInput'
$inputExe = Join-Path $inputDir 'input.exe'
$pfRoot = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
$elevDir = Join-Path $pfRoot 'PhoneAccessInput'
$elevExe = Join-Path $elevDir 'input.exe'
$taskName = 'DSH Input Injector'
$elevAction = ''
try {
  $t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($t) { $elevAction = [string](@($t.Actions)[0].Execute) }
} catch { }
$useElevated = [bool]($elevAction -and ($elevAction -like ($elevDir + '\*')))

if (Test-Path $inputSrc) {
  if ($useElevated) {
    if (-not (Test-Path $elevExe)) {
      Write-Host "[!] 高权限注入器文件不在（$elevExe），这次退回普通权限启动；重跑一次安装可修好" -ForegroundColor Yellow
      $useElevated = $false
    }
    elseif ((Get-Item $elevExe).LastWriteTime -lt (Get-Item $inputSrc).LastWriteTime) {
      Write-Host '[!] 高权限注入器比安装目录里的旧（升级后没重跑安装？），请在「轻屏」里点一次「重启」并重跑安装' -ForegroundColor Yellow
    }
  }
  if (-not $useElevated) {
    New-Item -ItemType Directory -Force -Path $inputDir | Out-Null
    if (-not (Test-Path $inputExe) -or ((Get-Item $inputSrc).LastWriteTime -gt (Get-Item $inputExe).LastWriteTime)) {
      Copy-Item $inputSrc $inputExe -Force
    }
  }
  $running = @(Get-Process input -ErrorAction SilentlyContinue).Count
  if ($running -eq 0) {
    # 如果装过 install-elevated-input.ps1（任务指向 Program Files），注入器必须以管理员权限启动：
    # 只有 High 完整性进程才能绕过 UIPI，往"前台是管理员窗口"的情况下继续注入。
    if ($useElevated) {
      Start-ScheduledTask -TaskName $taskName
      Start-Sleep -Seconds 2
      if (Get-Process input -ErrorAction SilentlyContinue) {
        Write-Host "[i] starting remote input injector (elevated task: $taskName)"
      } else {
        Write-Host "[!] 高权限注入器没被计划任务拉起来（$taskName），这一次会没有远程鼠标键盘" -ForegroundColor Yellow
      }
    } else {
      Start-Detached "cmd.exe /c `"`"$inputExe`" dsh-input `"$(Join-Path $here 'input.log')`" > nul 2>&1`"" | Out-Null
      Write-Host '[i] starting remote input injector (deployed copy)'
    }
  }
}


# 1) capture loop (compiled helper: Defender blocks the equivalent PowerShell script)
# 改动（P0-3）：抓屏宽度不再写死 2560，改成按主显示器物理分辨率推导（DPI 感知后读，150% 缩放下
# 也不会读成 1707）；product.config.json 的 screen.captureWidth/Height 可显式覆盖，推导失败才退回 2560×1600。
$geo = Get-CaptureGeometry -Config $cfg
Write-Host "[i] capture geometry $($geo.Width)x$($geo.Height) (来源: $($geo.Source))"
# 2026-11-22 深夜（用户反馈：抓 UU 虚拟屏时我们的画面比 UU 糊）：
# capture 产出的 JPEG 是 App/RTC 链路的中间帧，quality=70 会在 4K->2560 缩放后再压一次；
# 这里改成默认 88（大屏/虚拟屏更接近肉眼无损），并允许 product.config.json 的
# screen.captureQuality 覆盖（0/缺省=按源尺寸自动：>=2560 用 88，否则 82）。
try { $capQ = [int]($cfg.screen.captureQuality) } catch { $capQ = 0 }
if (-not $capQ -or $capQ -lt 40 -or $capQ -gt 100) { $capQ = if ($geo.Width -ge 2560) { 88 } else { 82 } }
$cap = @(Get-Process capture -ErrorAction SilentlyContinue)
if ($cap.Count -eq 0) {
  Write-Host '[i] starting screen capture loop'
  $capExe = Join-Path $here 'capture.exe'
  if (-not (Test-Path $capExe)) {
    # Defender can quarantine the exe; restore the backup instead of failing
    $bak = "$capExe.bak"
    if (Test-Path $bak) { Copy-Item $bak $capExe -Force; Write-Host '[!] capture.exe restored from backup' }
    else { throw "capture.exe missing - compile capture.cs with csc" }
  }
$capCmd = "`"$capExe`" `"$frameFile`" $($geo.Width) 33 `"$(Join-Path $here 'screen-capture.log')`" $capQ `"$viewersFile`" $capturePipe `"$(Join-Path $here 'capture.interval')`" `"$(Join-Path $here 'capture.mode')`""
  # 改动（P0-3）：抓屏宽度参数 2560 → $geo.Width。上面那行 $capCmd 是历史遗留死代码（定义了但没用），
  # 为免以后有人 grep 到 2560 又抄错，一并换成同一个变量，不删（删代码属于重构，不在本次范围）。
  # 2026-11-21 夜：管道名同理，两处都改成 $capturePipe（定义在文件上半部分、并与 SCREEN_PIPE 同源导出）。
  Start-Detached "cmd.exe /c `"`"$capExe`" `"$frameFile`" $($geo.Width) 33 `"$(Join-Path $here 'screen-capture.log')`" $capQ `"$viewersFile`" $capturePipe `"$(Join-Path $here 'capture.interval')`" `"$(Join-Path $here 'capture.mode')`" > nul 2>&1`"" | Out-Null
  Start-Sleep -Seconds 3
} else {
  Write-Host "[i] capture already running (pid $($cap[0].Id))"
}

# 2026-11-29：媒体优先级（进程级）—— 服务端 node 和编码器一样会被 Win11 降速。
# 为什么是进程级、不是 MMCSS：MMCSS 是给"短周期媒体线程"（编码循环）用的；node 是单线程
# 事件循环，要的只是①不被丢进效率模式（EcoQoS）②不被普通优先级压住。
# 依据：48 路满载实测，先顶不住的是它的发送队列（wsDrops +110），不是编码器（enc 才 1.2ms）。
# 失败一律静默、只打印一行：客户机可能是受限语言模式，拿不到就按原样跑。
function Set-MediaProcessPriority([int]$ProcId) {
  if (-not $script:prioDone) { $script:prioDone = @{} }
  if ($script:prioDone.ContainsKey($ProcId)) { return 'skip' }
  if (-not ('Pa.MediaPrio' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
namespace Pa {
  public static class MediaPrio {
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetPriorityClass(IntPtr h, uint cls);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessInformation(IntPtr h, int cls, ref STATE st, int size);
    [StructLayout(LayoutKind.Sequential)] public struct STATE { public uint Version; public uint ControlMask; public uint StateMask; }
    public static string Apply(int pid) {
      IntPtr h = OpenProcess(0x0200 | 0x1000, false, pid);
      if (h == IntPtr.Zero) return "open-failed/" + Marshal.GetLastWin32Error();
      try {
        bool prio = SetPriorityClass(h, 0x00008000);
        STATE st; st.Version = 1; st.ControlMask = 0x1; st.StateMask = 0;
        bool pwr = SetProcessInformation(h, 4, ref st, Marshal.SizeOf(typeof(STATE)));
        return (prio ? "AboveNormal" : "prio-failed/" + Marshal.GetLastWin32Error()) + " power=" + (pwr ? "off" : "unknown");
      } finally { CloseHandle(h); }
    }
  }
}
'@
  }
  $res = try { [Pa.MediaPrio]::Apply($ProcId) } catch { 'err: ' + $_.Exception.Message }
  $script:prioDone[$ProcId] = $true
  return $res
}

# 2) viewer server, bound to the private addresses only
$missing = @($hosts | Where-Object { -not (Test-Listen $_ $screenPort) })
$extra = @(Get-NetTCPConnection -State Listen -LocalPort $screenPort -ErrorAction SilentlyContinue |
  Where-Object { $_.LocalAddress -notin $hosts })
if ($missing.Count -gt 0 -or $extra.Count -gt 0) {
  # the WLAN address changes with DHCP, so a stale binding has to be replaced wholesale
  Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -match 'node' -and $_.CommandLine -match 'screen-server\.mjs' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 400
  Write-Host "[i] starting screen server on $($hosts -join ', '):$screenPort"
  # 改动（P0-3）：多传第 6 个位置参数 "宽x高"，告诉服务端这次实际抓的是多大，不再由服务端假定 2560。
  # 第 6 个参数是可选新增项：老调用方式（只传 5 个）仍然按 2560×1600 工作，行为不变。
  $arg = "`"$here\screen-server.mjs`" `"$($hosts -join ',')`" $screenPort `"$frameFile`" `"$keyFile`" `"$(Join-Path $here 'viewers.count')`" `"$($geo.Width)x$($geo.Height)`""

  # 【2026-11-21 夜】管道名必须用 `set` 注入：Start-Detached 走 WMI Create，不继承 $env:（见文件上半部分）。
  # 两端读同一组名字（screen-server.mjs 读 SCREEN_AUDIO_PIPE / SCREEN_PIPE，读不到才退回自己的默认值）。
  # 注意引号：整条命令行**不能**再套一层外围引号（套了 cmd 就不是把第一个参数当命令，实测起不来/没输出）。
  Start-Detached "cmd.exe /c set SCREEN_AUDIO_PIPE=$audioPipe&& set SCREEN_PIPE=$capturePipePath&& `"$node`" $arg > `"$(Join-Path $here 'screen-server.log')`" 2>&1" | Out-Null
  # 2026-11-05：2 秒 → 0.8 秒。node 绑定端口通常 200–400ms；守护下一轮会复核，
  # 这段等待只是为了让后面的网址/二维码打印时服务已经起来，不用蹲满 2 秒。
  Start-Sleep -Milliseconds 800
  # 2026-11-29：服务端起来了就提优先级（幂等；守护每次重启都会再走到这里）。
  # 只影响调度，不影响任何编码参数/画面参数 —— 拿不到就跳过，不许拖慢启动。
  try {
    $srvId = 0
    for ($pi = 0; $pi -lt 8; $pi++) {
      $cand = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match 'node' -and $_.CommandLine -and $_.CommandLine -match 'screen-server\.mjs' } |
        Select-Object -First 1
      if ($cand) { $srvId = [int]$cand.ProcessId; break }
      Start-Sleep -Milliseconds 250
    }
    if ($srvId) { Write-Host ('[prio] screen-server pid={0} -> {1}' -f $srvId, (Set-MediaProcessPriority $srvId)) }
    else { Write-Host '[prio] 没找到 screen-server 进程，跳过（不影响启动）' }
  } catch { Write-Host ('[prio] 跳过：' + $_.Exception.Message) }
} else {
  Write-Host "[i] screen server already listening"
}

# 3) URLs + QR
# 改动（PWA/HTTPS）：先尝试把 HTTPS 入口配好，再生成网址。
# 这样客户只要在 Tailscale 后台把 HTTPS 打开，重启一次服务（或等守护跑一轮）
# 就会自动多出 https://<机器名>/ 这个"能装成 App"的入口，不用重装产品。
if (Get-Command Enable-HttpsServeForScreen -ErrorAction SilentlyContinue) {
  $httpsRes = $null
  try { $httpsRes = Enable-HttpsServeForScreen -TailscaleExe $ts -ScreenPort $screenPort -SkipProbe:$false }
  catch { $httpsRes = $null }
  if ($httpsRes -and $httpsRes.Ok) {
    Write-Host ('[i] 手机 App 入口：' + $httpsRes.Url + '（可在手机上"添加到主屏幕"）')
  } elseif ($httpsRes -and $httpsRes.Note) {
    Write-Host ('[!] 手机暂时不能"安装成 App"：' + $httpsRes.Note) -ForegroundColor Yellow
    Write-Host '    不影响使用——浏览器打开照样能看能操作，只是没有桌面图标。' -ForegroundColor Yellow
  }
}

# 改动（PWA/HTTPS）：优先给 HTTPS 地址。
# 原因：手机要"安装成 App"必须走安全上下文，而 tailscale serve 提供的
# https://<机器名>.ts.net/ 正好满足；私有 IP 上的 http 地址装不了。
# 检测方式：看 tailscale serve 的配置里，443 端口的 / 是否转发到本机画面端口。
# 找不到就退回原来的 IP 形式（不影响老书签，只是装不了 App）。
function Get-HttpsScreenUrl([string]$tailscaleExe, [int]$port, [string]$key) {
  if (-not $tailscaleExe) { return $null }
  try {
    $json = & $tailscaleExe serve status --json 2>$null | Out-String
    if (-not $json) { return $null }
    $cfg = $json | ConvertFrom-Json
    if (-not $cfg.Web) { return $null }
    $want = 'http://127.0.0.1:' + $port
    foreach ($name in $cfg.Web.PSObject.Properties.Name) {
      if ($name -notmatch ':443$') { continue }
      $hostName = ($name -replace ':443$', '')
      $handlers = $cfg.Web.$name.Handlers
      if (-not $handlers) { continue }
      $root = $handlers.'/'
      if ($root -and ([string]$root.Proxy).TrimEnd('/') -eq $want) {
        return ('https://' + $hostName + '/?k=' + $key)
      }
    }
  } catch { }
  return $null
}

# 2026-11-23【第二个用户·Tailscale 重装后手机页面全失败】：原设计里 `tailscale serve` 的映射
# **只在安装器里配一次**。客户重装 / 修复 Tailscale 之后映射就没了 —— 手机 Tailscale 是绿的、
# `node` 设备也在线，但 `https://node.xxx.ts.net` 这条路上的所有请求都 Failed to fetch，
# 页面还能显示只是因为 Service Worker 缓存了旧副本。极难自查。
# 现在改成：**每次起画面服务都确保一次**（幂等 —— 已有正确映射就跳过，几毫秒；没有才重建）。
if ($ts -and $screenPort -gt 0) {
  try {
    $serveNeeded = $true
    try {
      # 2026-11-23【事故修复·我造成的】：上一版这里直接 `& $ts serve status --json`，**没有超时**。
      # 客户机器上 Tailscale 命令一旦挂住（服务没起 / 网络异常 / 被安全软件拦），
      # **整个画面服务启动就被卡住** → 守护进程认为它挂了 → 重启 → 又卡 → 死循环；
      # 客户看到的现象就是「低频画面·服务端重启中」然后彻底进不去（已真实发生）。
      # 现在：所有 tailscale 调用一律带**硬超时**，失败就当"跳过自愈"，**绝不阻塞启动**。
      $sj = ''
      $sjJob = Start-Job -ScriptBlock { param($exe) & $exe serve status --json 2>$null } -ArgumentList $ts
      try {
        if (Wait-Job $sjJob -Timeout 4) { $sj = ((Receive-Job $sjJob) -join "`n") }
        else { Stop-Job $sjJob -ErrorAction SilentlyContinue }
      } catch { }
      Remove-Job $sjJob -Force -ErrorAction SilentlyContinue
      if ($sj) {
        $sc = $sj | ConvertFrom-Json
        if ($sc.Web) {
          $wantProxy = 'http://127.0.0.1:' + $screenPort
          foreach ($nm in $sc.Web.PSObject.Properties.Name) {
            if ($nm -notmatch ':443$') { continue }
            $hh = $sc.Web.$nm.Handlers
            if ($hh -and $hh.'/' -and (([string]$hh.'/'.Proxy).TrimEnd('/') -eq $wantProxy)) { $serveNeeded = $false; break }
          }
        }
      }
    } catch { }
    if ($serveNeeded) {
      Write-Host '[i] Tailscale 的 HTTPS 映射不在（多半重装过 Tailscale）→ 正在重建…' -ForegroundColor Yellow
      try {
        # 重建也带硬超时（10 秒），失败就放弃本次，下次启动再试 —— 绝不让它拖住服务。
        $bj = Start-Job -ScriptBlock { param($exe, $port) & $exe serve --bg --https=443 ('http://127.0.0.1:' + $port) 2>&1 } -ArgumentList $ts, $screenPort
        if (Wait-Job $bj -Timeout 10) { try { Receive-Job $bj | Out-Null } catch { } }
        else { Stop-Job $bj -ErrorAction SilentlyContinue }
        Remove-Job $bj -Force -ErrorAction SilentlyContinue
      } catch { }
      $chk = $null
      try { $chk = Get-HttpsScreenUrl -tailscaleExe $ts -port $screenPort -key $key } catch { }
      if ($chk) { Write-Host '[i] HTTPS 映射已恢复' -ForegroundColor Green }
      else { Write-Host ('[!] HTTPS 映射没恢复（可手动执行 tailscale serve --bg --https=443 http://127.0.0.1:' + $screenPort + '）') -ForegroundColor Yellow }
    }
  } catch { }
}

# 2026-11-27 S3 audit: when stdout is redirected (supervisor/autostart append it to
# supervisor.log / autostart.log), mask ?k= in printed URLs. Foreground console keeps
# the full URL so the operator can copy it. Full URLs are always written to
# screen-url.txt / screen-url-ip.txt / screen-url-lan.txt / the QR page.
$script:__maskKey = $true
try { $script:__maskKey = [bool][Console]::IsOutputRedirected } catch { $script:__maskKey = $true }
function Mask-KeyUrl([string]$u) {
    if (-not $u) { return $u }
    if (-not $script:__maskKey) { return $u }
    return [regex]::Replace($u, '(?<=[?&])k=[^&\s]+', 'k=******')
}
$httpsUrl = Get-HttpsScreenUrl -tailscaleExe $ts -port $screenPort -key $key
# 改动（用户要求）：两个地址都要保留并落盘，不能只留优先级高的那个。
#   screen-url.txt      = 主入口（HTTPS 可用时就是域名形式，能装 App）
#   screen-url-ip.txt   = 备用入口（永远是 http://<tailnet IP>:<port>/?k=…）
# 备用入口必须在：Tailscale 的域名解析偶尔会抽，那时只有数字 IP 能进。
$ipUrl    = if ($tsIp) { "http://${tsIp}:$screenPort/?k=$key" } else { $null }
$tailUrl  = if ($httpsUrl) { $httpsUrl } elseif ($ipUrl) { $ipUrl } else { $null }

function Write-Qr([string]$url, [string]$urlFile, [string]$qrFile) {
  $previous = if (Test-Path $urlFile) { (Get-Content $urlFile -Raw).Trim() } else { '' }
  Set-Content -Path $urlFile -Value $url -Encoding UTF8
  if ($previous -eq $url -and (Test-Path $qrFile)) { return $qrFile }
  # 改动（P0-2）：python 从"写死路径"改成自动发现。找不到时二维码不生成但 URL 照写
  # （二维码只是方便扫码，不是链路依赖；以前找不到 python 会在这里抛一堆红字）。
  if (-not $py) {
    Write-Host '[!] 没找到 python，二维码不生成；网址已写进 txt，可以手动复制到手机'
    return $urlFile
  }
  $line = & $py (Join-Path $here 'make-qr.py') $url $qrFile | Select-Object -Last 1
  $path = [regex]::Match([string]$line, 'qr written: (.+) \(').Groups[1].Value
  if (-not $path) { $path = $qrFile }
  return $path
}

$qr = $null
if ($tailUrl) { $qr = Write-Qr $tailUrl (Join-Path $here 'screen-url.txt') (Join-Path $here 'screen-qr.png') }
# 备用 http 入口单独落盘 + 单独出二维码（域名走不通时靠它）
$qrIp = $null
if ($ipUrl) {
    $qrIp = Write-Qr $ipUrl (Join-Path $here 'screen-url-ip.txt') (Join-Path $here 'screen-qr-ip.png')
}

# 2026-11-07 18:2x：局域网直连（screen.lan）的地址落盘 + 打印。
# 只绑 8662 的 HTTPS；8660 仍然只给回环 + Tailscale。优先用 Wi-Fi 网卡的地址（别把 VMware 虚拟网卡报给用户）。
$lanUrl = $null
if ($lanOnly) {
  $lanForUrl = ''
  try { $lanForUrl = [string](Get-LanIp) } catch { $lanForUrl = '' }
  if (-not $lanForUrl) {
    try {
      $lanForUrl = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)' -and $_.IPAddress -notmatch '^100\.' -and $_.IPAddress -notmatch '^169\.254\.' } |
        Select-Object -First 1 -ExpandProperty IPAddress)
    } catch { }
  }
  if ($lanForUrl) {
    $lanUrl = 'https://' + $lanForUrl + ':' + ($screenPort + 2) + '/?k=' + $key
    Set-Content -LiteralPath (Join-Path $here 'screen-url-lan.txt') -Value $lanUrl -Encoding UTF8
    Write-Host ''
    Write-Host '局域网直连（手机连同一个 Wi-Fi 用这个；第一次提示"不安全"点「高级 → 继续前往」）:'
    Write-Host ('  ' + (Mask-KeyUrl $lanUrl))
    Write-Host ('  （只有 8662 这一路是对局域网开的；8660 仍然只给 Tailscale）')
  } else {
    Write-Host '[!] 没检测到局域网 IP（先连上 Wi-Fi 或开热点），局域网直连这次不可用'
  }
}

Write-Host ''
if ($httpsUrl) {
    Write-Host 'Screen viewer (tailnet, HTTPS —— 可在手机上"添加到主屏幕"):'
    Write-Host ('  ' + (Mask-KeyUrl $httpsUrl))
    Write-Host 'Screen viewer (tailnet, HTTP 备用 —— 域名解析不了时用这个):'
    Write-Host ('  ' + (Mask-KeyUrl $ipUrl))
} else {
    Write-Host 'Screen viewer (tailnet):'
    if ($tailUrl) { Write-Host ('  ' + (Mask-KeyUrl $tailUrl)) } else { Write-Host '  (Tailscale not connected)' }
}
if ($qr -and -not $Quiet) { Start-Process -FilePath $qr }
if (-not $Quiet) { Read-Host 'Press Enter to exit' }
