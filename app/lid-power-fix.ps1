# lid-power-fix.ps1 —— 让笔记本「合盖不睡眠」（自用，需管理员）
#
# 背景（2026-11-26 实测，Legion R7000P ADR10）：
#   · 注册表里 LIDACTION（合盖动作）AC/DC 都已经是 0（不采取任何操作）；
#   · 但 `powercfg /query` 认为这个设置"不存在"（联想 OEM 把它从方案里摘了）→ Windows 回退默认=睡眠；
#   · 事件日志 Kernel-Power 42 的"睡眠原因: Button or Lid"坐实是合盖触发。
#   · 合盖后 30~40 秒又被 USB/电源键唤醒，形成"睡→醒→睡"循环（还会打断远程画面）。
#
# 两种修法（互不冲突，可先试 A，不行再 B）：
#   A（推荐先试）：把 LIDACTION 取消隐藏 + 写回 0。合盖后系统不睡，但屏幕通常仍会关；
#      屏幕关着时 DXGI 桌面复制会失败 → 需要虚拟屏（UU/MuMu）承接桌面才能采到。
#   B（更彻底，自用）：禁用 ACPI 盖子设备。系统收不到合盖事件 → 不睡、也不关屏；
#      配合轻屏的"息屏"（背光 0）把屏幕弄黑，DXGI 仍可采（实测背光 0 时抓帧 OK）→ 不需要虚拟屏。
#
# 用法（管理员 PowerShell）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-power-fix.ps1            # 方式 A
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-power-fix.ps1 -DisableLid  # 方式 B
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-power-fix.ps1 -EnableLid   # 撤销 B
#   powershell -NoProfile -ExecutionPolicy Bypass -File lid-power-fix.ps1 -Status      # 只读检查
#
# 编码：UTF-8 with BOM（PS 5.1）。
param(
    [switch]$DisableLid,
    [switch]$EnableLid,
    [switch]$Status
)

$ErrorActionPreference = 'Continue'
try { [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false) } catch { }

$LID_GUID = '5ca83367-6e45-459f-a27b-476b1d01c936'
$LID_DEVICE = 'ACPI\PNP0C0D\2&DABA3FF&1'
$result = [ordered]@{ ok = $false; action = ''; lidAction = ''; lidDevice = ''; notes = (New-Object System.Collections.ArrayList) }

$isAdmin = $false
try { $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch { }

function Say([string]$m) { Write-Host $m; [void]$result.notes.Add($m) }

function Get-LidActionValue {
    $out = (& powercfg.exe /query SCHEME_CURRENT SUB_BUTTONS $LID_GUID 2>&1) -join "`n"
    if ($out -match '当前交流电源设置索引:\s*0x([0-9a-fA-F]+)') {
        $ac = [Convert]::ToInt32($Matches[1], 16)
        $dc = $null
        if ($out -match '当前直流电源设置索引:\s*0x([0-9a-fA-F]+)') { $dc = [Convert]::ToInt32($Matches[1], 16) }
        return [pscustomobject]@{ exists = $true; ac = $ac; dc = $dc }
    }
    return [pscustomobject]@{ exists = $false; ac = $null; dc = $null }
}

function Get-LidDeviceState {
    try {
        $d = Get-PnpDevice -InstanceId $LID_DEVICE -ErrorAction Stop
        return [string]$d.Status
    } catch { return 'unknown' }
}

if ($Status) {
    $v = Get-LidActionValue
    $dev = Get-LidDeviceState
    Say ('LIDACTION exists=' + $v.exists + ' ac=' + $v.ac + ' dc=' + $v.dc)
    Say ('ACPI 盖子设备状态=' + $dev)
    Say ('管理员=' + $isAdmin)
    [pscustomobject]$result | ConvertTo-Json -Compress
    return
}

if (-not $isAdmin) {
    Say '需要管理员权限：请用「以管理员身份运行」的 PowerShell 重跑。'
    $result.action = 'need-admin'
    [pscustomobject]$result | ConvertTo-Json -Compress
    return
}

if ($EnableLid) {
    try {
        Enable-PnpDevice -InstanceId $LID_DEVICE -Confirm:$false -ErrorAction Stop
        Say '已重新启用 ACPI 盖子设备（合盖动作恢复由系统处理）。'
        $result.ok = $true; $result.action = 'enable-lid'
        $result.lidDevice = Get-LidDeviceState
    } catch {
        Say ('启用失败：' + $_.Exception.Message)
        $result.action = 'enable-lid-failed'
    }
    [pscustomobject]$result | ConvertTo-Json -Compress
    return
}

if ($DisableLid) {
    try {
        Disable-PnpDevice -InstanceId $LID_DEVICE -Confirm:$false -ErrorAction Stop
        Start-Sleep -Milliseconds 500
        Say '已禁用 ACPI 盖子设备：合盖不再触发睡眠/关屏。'
        Say '  配合轻屏「息屏」（背光 0）使用：屏幕不发光，但 DXGI 仍可采 → 不需要虚拟屏。'
        Say '  撤销：-EnableLid'
        $result.ok = $true; $result.action = 'disable-lid'
        $result.lidDevice = Get-LidDeviceState
    } catch {
        Say ('禁用失败：' + $_.Exception.Message)
        $result.action = 'disable-lid-failed'
    }
    [pscustomobject]$result | ConvertTo-Json -Compress
    return
}

# 默认：方式 A —— 取消隐藏 + 写回 0 + 验证
Say '=== 方式 A：把 LIDACTION 写回电源方案 ==='
$before = Get-LidActionValue
Say ('改前：exists=' + $before.exists + ' ac=' + $before.ac + ' dc=' + $before.dc)

(& powercfg.exe -attributes SUB_BUTTONS $LID_GUID -ATTRIB_HIDE 2>&1) | ForEach-Object { if ($_ ) { Say ('  attributes: ' + $_) } }
Start-Sleep -Milliseconds 200
(& powercfg.exe /setacvalueindex SCHEME_CURRENT SUB_BUTTONS $LID_GUID 0 2>&1) | Out-Null
(& powercfg.exe /setdcvalueindex SCHEME_CURRENT SUB_BUTTONS $LID_GUID 0 2>&1) | Out-Null
(& powercfg.exe /setactive SCHEME_CURRENT 2>&1) | Out-Null
Start-Sleep -Milliseconds 300

$after = Get-LidActionValue
Say ('改后：exists=' + $after.exists + ' ac=' + $after.ac + ' dc=' + $after.dc)
$result.lidAction = ('exists=' + $after.exists + ' ac=' + $after.ac + ' dc=' + $after.dc)

if ($after.exists -and $after.ac -eq 0 -and ($null -eq $after.dc -or $after.dc -eq 0)) {
    Say '方式 A 成功：合盖动作 = 不采取任何操作。'
    Say '  注意：合盖后屏幕通常仍会关闭；屏幕关着时 DXGI 采不到，需要虚拟屏（UU/MuMu）承接桌面。'
    $result.ok = $true; $result.action = 'set-lidaction'
} else {
    Say '方式 A 失败（联想可能把设置彻底摘掉了）：请改用 -DisableLid（方式 B），'
    Say '  或者在联想电脑管家/Vantage 里关掉「智能待机 / 合盖待机」，再回来重试。'
    $result.action = 'set-lidaction-failed'
}

$result.lidDevice = Get-LidDeviceState
[pscustomobject]$result | ConvertTo-Json -Compress
