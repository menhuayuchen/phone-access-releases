# 轻屏 · 定时开关机引擎（由 screen-server 调用，不直接给客户用）
# 2026-11-07 重写：修掉 -StatusOnly 失效、once 忽略日期、过去日期被偷偷+1天、只设交流唤醒、不检查休眠支持、结果无处可看
# 输入：-JsonPath power-schedule.json   { "enabled":true, "rules":[ {"id","mode","repeat","date","offTime","wakeTime"} ] }
# 参数：-StatusOnly 只读（不建任务、不改电源设置）；-OutPath 把结果写到文件（服务端读它展示失败原因）
# 输出：一行 JSON：{ok, statusOnly, enabled, rules, applied, removed, skipped, warnings, errors, wakeTimer:{ac,dc}, hibernate, tasks:[{name,state,next,wake}], error, at}
# 说明：
#   · 休眠(S4)+唤醒定时器 = 能定时"开机"；完全关机(S5)后软件叫不醒，只能 BIOS RTC / 唤醒局域网。
#   · 任务以**当前用户**身份注册，无需管理员；唤醒任务勾 WakeToRun。
#   · 文件必须 UTF-8 with BOM（PowerShell 5.1）。
param(
    [Parameter(Mandatory = $true)][string]$JsonPath,
    [switch]$StatusOnly,
    [string]$OutPath = ''
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }
$PREFIX = '轻屏-电源-'
$errors = New-Object System.Collections.ArrayList
$warnings = New-Object System.Collections.ArrayList

# 2026-11-07：是否以管理员身份运行。唤醒任务用 SYSTEM 身份注册时才需要提权
# （实测：普通用户身份注册的唤醒任务，固件不兑现 RTC 闹钟）。
$script:IsElevated = $false
try {
    $script:IsElevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
} catch { }

function Add-Err([string]$m) { [void]$errors.Add($m) }
function Add-Warn([string]$m) { [void]$warnings.Add($m) }

function Read-Doc {
    if (-not (Test-Path -LiteralPath $JsonPath)) { return [pscustomobject]@{ enabled = $false; rules = @() } }
    try { return Get-Content -LiteralPath $JsonPath -Raw -Encoding UTF8 | ConvertFrom-Json }
    catch { Add-Err '配置文件读不出来（JSON 坏了）'; return [pscustomobject]@{ enabled = $false; rules = @() } }
}

function Parse-HHmm {
    param([string]$t)
    if (-not $t) { return $null }
    $d = [datetime]::MinValue
    foreach ($fmt in @('HH:mm', 'H:mm')) {
        if ([datetime]::TryParseExact(([string]$t).Trim(), $fmt, [Globalization.CultureInfo]::InvariantCulture, 'None', [ref]$d)) { return $d }
    }
    return $null
}

function Parse-DateStr([string]$s) {
    $d = [datetime]::MinValue
    if ([datetime]::TryParseExact(([string]$s).Trim(), 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture, 'None', [ref]$d)) { return $d.Date }
    return $null
}

function Test-Hibernate {
    try {
        $a = ((& powercfg.exe /a 2>&1) -join "`n")
        $idx = $a.IndexOf('Hibernate')
        if ($idx -lt 0) { $idx = $a.IndexOf('休眠') }
        if ($idx -lt 0) { return $false }
        # 取"支持"段落（第一个 Hibernate/休眠 出现之前的部分里如果提到不支持，就不算）
        $head = $a.Substring(0, [Math]::Max(0, $idx))
        if ($head -match '(?i)not available|not supported|不支持') { return $false }
        return $true
    } catch { }
    return $false
}

function Get-WakeTimerState {
    $ac = 'unknown'; $dc = 'unknown'
    try {
        $q = ((& powercfg.exe /query SCHEME_CURRENT SUB_SLEEP RTCWAKE 2>&1) -join "`n")
        $hexes = [regex]::Matches($q, '0x([0-9a-fA-F]+)')
        if ($hexes.Count -ge 1) { $ac = if ([Convert]::ToInt32($hexes[0].Groups[1].Value, 16) -eq 1) { 'on' } else { 'off' } }
        if ($hexes.Count -ge 2) { $dc = if ([Convert]::ToInt32($hexes[1].Groups[1].Value, 16) -eq 1) { 'on' } else { 'off' } }
    } catch { }
    return [pscustomobject]@{ ac = $ac; dc = $dc }
}

function Normalize-Rules($raw) {
    $out = @()
    $seen = @{}
    $i = 0
    foreach ($r in @($raw)) {
        $i++
        if (-not $r) { continue }
        $id = [string]$r.id
        if (-not $id) { $id = 'r' + $i }
        $id = ($id -replace '[^A-Za-z0-9_-]', '')
        if (-not $id) { $id = 'r' + $i }
        if ($seen.ContainsKey($id)) { Add-Err ('第 ' + $i + ' 条规则 id 重复（' + $id + '），已跳过'); continue }
        $seen[$id] = 1

        $mode = [string]$r.mode
        if ($mode -ne 'shutdown' -and $mode -ne 'hibernate') { Add-Err ('第 ' + $i + ' 条：方式只能是「休眠」或「关机」'); continue }
        $repeat = [string]$r.repeat
        # 2026-11-09：加 weekend（周末），原来只认 daily/weekdays/once，周末规则会被降级成每天
        if ($repeat -ne 'daily' -and $repeat -ne 'weekdays' -and $repeat -ne 'weekend' -and $repeat -ne 'once') { $repeat = 'daily' }

        $off = Parse-HHmm ([string]$r.offTime)
        if (-not $off) { Add-Err ('第 ' + $i + ' 条：关机/休眠时间格式不对（应为 HH:mm）'); continue }
        $wake = $null
        if ([string]$r.wakeTime) {
            $wake = Parse-HHmm ([string]$r.wakeTime)
            if (-not $wake) { Add-Err ('第 ' + $i + ' 条：唤醒时间格式不对（应为 HH:mm）'); continue }
        }

        $offDate = $null
        $wakeDate = $null
        if ($repeat -eq 'once') {
            # 2026-11-13：休眠/唤醒各自有日期；旧规则只有 date 时按 date 回退，
            # 唤醒时间不晚于休眠时间则自动顺延到次日（兼容跨夜旧规则）。
            $offDateStr = [string]$r.offDate
            if (-not $offDateStr) { $offDateStr = [string]$r.date }
            $offDate = Parse-DateStr $offDateStr
            if (-not $offDate) { Add-Err ('第 ' + $i + ' 条：选「仅一次」时必须选休眠日期'); continue }
            $offAt = $offDate.AddHours($off.Hour).AddMinutes($off.Minute)
            if ($offAt -le (Get-Date)) {
                # 2026-11-18：过期的「仅一次」规则只是"忘了删的历史残留"（要么已经跑过、要么失效了），
                # 跳过是对的，但**不能记成 error** —— 一记 error，整次应用就 ok=False，
                # power-engine.log 每次状态刷新都刷一行 ok=False errors=2，页面看着像一直在失败。
                # 只有"启用中"的这种残留才提醒一句；停用的（用户主动停的）连提示都不给。
                $isOn = ($null -eq $r.enabled) -or ($r.enabled -ne $false)
                if ($isOn) { Add-Warn ('第 ' + $i + ' 条：仅一次的休眠时间已经过去了（' + $offAt.ToString('yyyy-MM-dd HH:mm') + '），已跳过；不再需要的话可以在页面上删掉这条规则') }
                continue
            }
            if ($wake) {
                $wakeDateStr = [string]$r.wakeDate
                if ($wakeDateStr) {
                    $wakeDate = Parse-DateStr $wakeDateStr
                    if (-not $wakeDate) { Add-Err ('第 ' + $i + ' 条：唤醒日期格式不对'); continue }
                } else {
                    $wakeDate = $offDate
                    if ($wake -le $off) { $wakeDate = $offDate.AddDays(1) }
                }
                $wakeAt = $wakeDate.AddHours($wake.Hour).AddMinutes($wake.Minute)
                if ($wakeAt -le $offAt) { Add-Err ('第 ' + $i + ' 条：唤醒必须晚于休眠（跨夜请把唤醒日期选到次日）'); continue }
            }
        } else {
            if ($wake -and $wake.Hour -eq $off.Hour -and $wake.Minute -eq $off.Minute) {
                Add-Err ('第 ' + $i + ' 条：唤醒时间和关机时间一样，没有意义'); continue
            }
        }

        # 2026-11-09：enabled 必须带出来，主循环才会跳过停用的规则（并把它的遗留任务删掉）
        $ruleOn = $true
        if ($null -ne $r.enabled) { $ruleOn = ($r.enabled -ne $false) }
        $out += [pscustomobject]@{
            id = $id; mode = $mode; repeat = $repeat; enabled = $ruleOn
            offDate = if ($offDate) { $offDate.ToString('yyyy-MM-dd') } else { '' }
            wakeDate = if ($wakeDate) { $wakeDate.ToString('yyyy-MM-dd') } else { '' }
            date = if ($offDate) { $offDate.ToString('yyyy-MM-dd') } else { '' }
            offTime = $off.ToString('HH:mm'); wakeTime = if ($wake) { $wake.ToString('HH:mm') } else { '' }
        }
    }
    return , $out
}

function New-OffTrigger($rule) {
    $off = Parse-HHmm $rule.offTime
    if ($rule.repeat -eq 'once') {
        $d = Parse-DateStr $rule.offDate
        if (-not $d) { $d = Parse-DateStr $rule.date }
        return New-ScheduledTaskTrigger -Once -At $d.AddHours($off.Hour).AddMinutes($off.Minute)
    }
    $at = Get-Date -Hour $off.Hour -Minute $off.Minute -Second 0
    if ($at -le (Get-Date)) { $at = $at.AddDays(1) }
    if ($rule.repeat -eq 'weekdays') { return New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At $at }
    if ($rule.repeat -eq 'weekend') { return New-ScheduledTaskTrigger -Weekly -DaysOfWeek Saturday, Sunday -At $at }
    return New-ScheduledTaskTrigger -Daily -At $at
}

function New-WakeTrigger($rule) {
    $w = Parse-HHmm $rule.wakeTime
    if (-not $w) { return $null }
    # 2026-11-07 实测教训：唤醒定时器会被"意外唤醒"提前消耗掉 ——
    #   20:05:02 休眠，20:06:04 就被网卡/键鼠叫醒（这些设备都开着"允许唤醒"），
    #   到 20:07 真正该唤醒时反而没有定时器了，机器一直睡着，得手动按键才回来。
    # 对策：同一个唤醒任务给 3 个触发点（目标时间、+3 分钟、+6 分钟）。
    # 只要有一次没被兑现，睡回去之后下一个触发点会重新注册唤醒定时器，多一层兜底。
    $offsets = @(0, 3, 6)
    $list = @()
    if ($rule.repeat -eq 'once') {
        # 2026-11-13：唤醒用**自己的** wakeDate（可以比休眠晚一天）；旧规则回退 date 并按时序推断。
        $d = Parse-DateStr $rule.wakeDate
        if (-not $d) {
            $d = Parse-DateStr $rule.offDate
            if (-not $d) { $d = Parse-DateStr $rule.date }
            $off = Parse-HHmm $rule.offTime
            if ($d -and $off -and ($w -le $off)) { $d = $d.AddDays(1) }
        }
        $baseDt = $d.AddHours($w.Hour).AddMinutes($w.Minute)
        foreach ($offMin in $offsets) {
            $list += New-ScheduledTaskTrigger -Once -At $baseDt.AddMinutes($offMin)
        }
        return $list
    }
    $at = Get-Date -Hour $w.Hour -Minute $w.Minute -Second 0
    if ($at -le (Get-Date)) { $at = $at.AddDays(1) }
    foreach ($off in $offsets) {
        $t = $at.AddMinutes($off)
        if ($rule.repeat -eq 'weekdays') {
            $list += New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At $t
        } elseif ($rule.repeat -eq 'weekend') {
            $list += New-ScheduledTaskTrigger -Weekly -DaysOfWeek Saturday, Sunday -At $t
        } else {
            $list += New-ScheduledTaskTrigger -Daily -At $t
        }
    }
    return $list
}

# ---------------- 主流程 ----------------
$doc = Read-Doc
# 2026-11-16：唤醒后"保持系统运行"多少分钟（默认 30，最小 30）。
# 低于 30 分钟用户多半还没连上来系统就睡回去了，反而更糟，所以下游钳到 [30, 720]。
$script:WakeHoldMin = 30
try {
    $hv = 0
    if ($null -ne $doc.wakeHoldMin) { $hv = [int]$doc.wakeHoldMin }
    if ($hv -ge 30) { $script:WakeHoldMin = [Math]::Min($hv, 720) }
} catch { }
$rules = Normalize-Rules $doc.rules

# 2026-11-16：生成「保持唤醒」脚本（幂等，每次应用都重写一份）。
# 为什么不内联进任务动作：那条命令行要带 C# 类型定义，内联会变成三层引号嵌套
# （任务XML → powershell -Command → C# 字符串），极难维护且实测很容易坏。
$holdScript = Join-Path $PSScriptRoot 'power-hold.ps1'
try {
    $holdBody = @'
param([int]$Seconds = 1800)
# 保持"系统运行"指定秒数，但**不**要求屏幕（没有 ES_DISPLAY_REQUIRED）：
# 电脑会被唤醒并保持在线，屏幕仍然是黑的，等人连上或物理操作才亮。
# 2026-11-16 两处实测修正：
#   ① P/Invoke 用 int 而不是 uint —— 0x80000001 在 PowerShell 里解析成有符号 int
#      (-2147483647)，传 uint 参数必抛 "Cannot convert value ... to UInt32"，
#      [uint32] 强转也无效（转换发生在字面量解析之后）。int 位模式与 DWORD 相同。
#   ② 任务动作必须带 -ExecutionPolicy Bypass：任务以 SYSTEM 身份跑，它的执行策略
#      是 Restricted，不带这个参数脚本直接被拒（任务上次结果=1）。
Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public class PwHold { [DllImport("kernel32.dll")] public static extern int SetThreadExecutionState(int f); }'
[PwHold]::SetThreadExecutionState(0x80000001) | Out-Null
try { Start-Sleep -Seconds $Seconds }
finally { [PwHold]::SetThreadExecutionState(0x80000000) | Out-Null }
'@
    Set-Content -LiteralPath $holdScript -Value $holdBody -Encoding UTF8 -Force
} catch { Add-Warn ('生成保持唤醒脚本失败：' + $_.Exception.Message) }
$script:WakeHoldArg = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "' + $holdScript + '" -Seconds ' + ([int]$script:WakeHoldMin * 60)

$hibernateOk = Test-Hibernate
$wakeState = Get-WakeTimerState
$applied = @(); $removed = @(); $skipped = @()

# 2026-11-07：自用版「唤醒后不要求登录」（A 方案）。配置读产品根目录的 product.config.json，
# 由本脚本（提权时）调 unlock-on-wake.ps1 落地；发布版由 mark-release.ps1 把开关强制成 false。
$unlockInfo = $null
$cfgPath = Join-Path (Split-Path -Parent $JsonPath) 'product.config.json'
$unlockWanted = $false
try {
    if (Test-Path -LiteralPath $cfgPath) {
        $cfgRaw = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($cfgRaw.security -and ($cfgRaw.security.unlockOnWake -eq $true)) { $unlockWanted = $true }
    }
} catch { Add-Warn ('读 product.config.json 的 security 段失败：' + $_.Exception.Message) }

if (-not $StatusOnly) {
    try {
        $uwScript = Join-Path (Split-Path -Parent $JsonPath) 'unlock-on-wake.ps1'
        if (Test-Path -LiteralPath $uwScript) {
            $uwAction = if ($unlockWanted) { 'on' } else { 'off' }
            $uwOut = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $uwScript -Action $uwAction -Quiet 2>&1) -join "`n"
            $lastJson = ($uwOut -split "`n" | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
            if ($lastJson) { $unlockInfo = ($lastJson | ConvertFrom-Json) }
            if ($unlockWanted -and $unlockInfo -and (-not $unlockInfo.ok)) { Add-Warn '「唤醒后不要求登录」没设置成功（可能需要管理员权限，或被组策略锁定）' }
        }
    } catch { Add-Warn ('应用「唤醒后不要求登录」失败：' + $_.Exception.Message) }
}

if (-not $StatusOnly) {
    # 唤醒定时器：交流 + 直流都要开（以前只开交流，拔掉电源就叫不醒）
    try {
        & powercfg.exe /SETACVALUEINDEX SCHEME_CURRENT SUB_SLEEP RTCWAKE 1 2>$null | Out-Null
        & powercfg.exe /SETDCVALUEINDEX SCHEME_CURRENT SUB_SLEEP RTCWAKE 1 2>$null | Out-Null
        $wakeState = Get-WakeTimerState
        if ($wakeState.ac -ne 'on') { Add-Warn '交流电源的「唤醒定时器」没能开启（可能被组策略限制），定时唤醒可能不生效' }
        if ($wakeState.dc -ne 'on') { Add-Warn '电池模式下「唤醒定时器」没开，拔掉电源后可能叫不醒' }
    } catch { Add-Warn '设置唤醒定时器失败（可能需要管理员权限）' }
}

$want = @()
if (-not $StatusOnly) {
  # 启用且有规则才建任务；**删除多余任务必须始终执行**（否则暂停后到点照样休眠）
  if ($doc.enabled -and $rules.Count -gt 0) {
    foreach ($r in $rules) {
        # 2026-11-09：停用的规则不建任务、也不加进 $want —— 后面"删多余任务"那步会把它遗留的任务清掉
        if ($r.enabled -eq $false) { [void]$skipped.Add($r.id); continue }
        if ($r.mode -eq 'hibernate' -and -not $hibernateOk) {
            Add-Err ('规则 ' + $r.id + '：这台电脑不支持休眠（或休眠被关掉了），请把方式改成「关机」或先开启休眠')
            [void]$skipped.Add($r.id)
            continue
        }
        if ($StatusOnly) {
            $want += ($PREFIX + $r.id)
            if ($r.wakeTime) { $want += ($PREFIX + $r.id + '-唤醒') }
            continue
        }
        try {
            $offName = $PREFIX + $r.id
            $arg = if ($r.mode -eq 'shutdown') { '/s /t 60 /c "轻屏定时关机：60 秒后关机，取消请运行 shutdown /a"' } else { '/h' }
            # 2026-11-18 事故（用户原话："刚开机 6 分钟又被它睡了，我什么都没干"）：
            # 关机/休眠任务**绝对不能**带 -StartWhenAvailable。带上的话，计划点那一刻机器正睡/正关机，
            # 这一次会被跳过；而 Windows 会在**下次唤醒之后**把它当"错过的任务"补跑 ——
            # 表现就是"刚开机几分钟自动休眠"。今天的现场：13:11 进 S3，14:00 那条被跳过，
            # 17:14 唤醒，17:20:06 补跑 shutdown.exe /h（System 日志事件 187 的 ApiCallerName
            # 写着 …\System32\shutdown.exe，事件 42 睡眠原因写着 Application API）。
            # 关机/休眠"错过"的正确语义就是"这次不用睡了"，下个周期再来，所以这里不补跑。
            # 注意：下面的唤醒任务 $setW 仍保留 -StartWhenAvailable，那条链路别动（修过很多回）。
            $setOff = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2)
            Register-ScheduledTask -TaskName $offName -Action (New-ScheduledTaskAction -Execute 'shutdown.exe' -Argument $arg) `
                -Trigger (New-OffTrigger $r) -Settings $setOff -Force -ErrorAction Stop | Out-Null
            $want += $offName; $applied += $offName

            if ($r.wakeTime) {
                if ($r.mode -eq 'shutdown') {
                    Add-Warn ('规则 ' + $r.id + ' 是「关机」+ 唤醒时间：关机后软件叫不醒，这条唤醒不会生效')
                } else {
                    $trgW = New-WakeTrigger $r
                    if ($trgW) {
                        $setW = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
                        $wakeName = $PREFIX + $r.id + '-唤醒'
                        # 2026-11-07 实测（联想 83LT，4 次失败 + 1 次成功）：唤醒任务必须以 **SYSTEM / 最高权限**
                        # 注册，固件才会兑现 RTC 闹钟。用普通用户身份（Interactive/Limited）注册时，
                        # powercfg /waketimers 里也能看到闹钟，但到点机器不醒 —— 换 SYSTEM 后一次就好。
                        # 建 SYSTEM 任务需要管理员；没提权时退回当前用户，并明确给出警告。
                        $regArgs = @{
                            TaskName = $wakeName
                            # 2026-11-16：原来这里是 cmd.exe /c exit —— 只把机器"叫醒"一秒就结束，
                            # 系统立刻闲下来按空闲策略睡回去。实测表现就是"7:30 醒了又睡、醒了又睡"
                            # （3 个兜底触发点各醒一次，每次维持 1~2 分钟）。
                            # 现在改成保持系统运行 WakeHoldMin 分钟：
                            #   SetThreadExecutionState(ES_SYSTEM_REQUIRED|ES_CONTINUOUS)
                            # **不**加 ES_DISPLAY_REQUIRED —— 屏幕保持黑，等效于用户要的
                            # "准时唤醒、屏幕不亮，等人连上或物理碰一下才亮"。
                            Action = (New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $script:WakeHoldArg)
                            Trigger = $trgW
                            Settings = $setW
                            Force = $true
                            ErrorAction = 'Stop'
                        }
                        if ($script:IsElevated) {
                            $regArgs.Principal = (New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest)
                        } else {
                            Add-Warn ('规则 ' + $r.id + '：没有管理员权限，定时唤醒只能用普通用户身份注册，这类机器上很可能到点不醒（请允许一次管理员授权后重新应用）')
                        }
                        Register-ScheduledTask @regArgs | Out-Null
                        $want += $wakeName; $applied += $wakeName
                    }
                }
            }
        } catch {
            Add-Err ('规则 ' + $r.id + ' 建任务失败：' + [string]$_.Exception.Message)
            [void]$skipped.Add($r.id)
        }
    }

  }
    # 删除不再需要的任务（暂停时 $want 为空 → 全部删掉）
    try {
        foreach ($t in @(Get-ScheduledTask -TaskName ($PREFIX + '*') -ErrorAction SilentlyContinue)) {
            if (-not $t) { continue }
            if ($want -notcontains $t.TaskName) {
                Unregister-ScheduledTask -TaskName $t.TaskName -Confirm:$false -ErrorAction SilentlyContinue
                $removed += $t.TaskName
            }
        }
    } catch { }
}

$tasks = @()
try {
    foreach ($t in @(Get-ScheduledTask -TaskName ($PREFIX + '*') -ErrorAction SilentlyContinue)) {
        if (-not $t) { continue }
        try {
            $i = Get-ScheduledTaskInfo -TaskName $t.TaskName -ErrorAction Stop
            $tasks += [pscustomobject]@{ name = $t.TaskName; state = [string]$t.State; next = ([string]$i.NextRunTime); wake = [bool]$t.Settings.WakeToRun }
        } catch {
            $tasks += [pscustomobject]@{ name = $t.TaskName; state = [string]$t.State; next = ''; wake = $false }
        }
    }
} catch { }

$result = [pscustomobject]@{
    ok = ($errors.Count -eq 0)
    statusOnly = [bool]$StatusOnly
    enabled = [bool]$doc.enabled
    rules = $rules
    applied = $applied
    removed = $removed
    skipped = $skipped
    warnings = @($warnings)
    errors = @($errors)
    wakeTimer = $wakeState
    hibernate = $hibernateOk
    unlockOnWake = $unlockInfo
    tasks = $tasks
    error = if ($errors.Count -gt 0) { [string]$errors[0] } else { '' }
    at = (Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
}
$out = $result | ConvertTo-Json -Depth 6 -Compress
if ($OutPath) {
    try { [System.IO.File]::WriteAllText($OutPath, $out, (New-Object System.Text.UTF8Encoding($false))) } catch { }
}
# 2026-11-07：提权运行时（UAC 新进程）stdout 抓不到，这里自己补一份日志，
# 保证 power-engine.log 里始终能看到最近一次应用的结果与警告。
try {
    $logPath = Join-Path (Split-Path -Parent $JsonPath) 'power-engine.log'
    $line = '[' + (Get-Date).ToString('HH:mm:ss') + '] elevated=' + [bool]$script:IsElevated + ' ok=' + [bool]$result.ok + ' applied=' + (@($applied).Count) + ' removed=' + (@($removed).Count) + ' warnings=' + (@($warnings).Count) + ' errors=' + (@($errors).Count) + "`n  " + $out + "`n"
    Add-Content -LiteralPath $logPath -Value $line -Encoding utf8
} catch { }
$out
