<#
.SYNOPSIS
    编译输入注入器 input.exe —— **必须 /target:winexe（GUI 子系统）**。

.DESCRIPTION
    为什么不能用 /target:exe（控制台子系统）：
    服务端用 spawn(..., windowsHide:true) 起进程是看不见窗口的，但 input.exe 还有别的启动路径 ——
    **计划任务（PhoneAccess Input，LogonType=Interactive）**、用户双击、Start-Process 等，
    这些路径没有 windowsHide，控制台子系统会**直接弹出一个黑窗口**。
    2026-11-21 用户实测：屏幕正中出现一个标题为 `C:\Program Files\PhoneAccessInput\input.exe` 的黑窗。

    编成 winexe 后进程**永远不会分配控制台**，无论谁启动都不弹窗；
    注入器自己不写 stdout（只写日志文件），所以改成 GUI 子系统没有副作用。

.NOTES
    UTF-8 with BOM，PowerShell 5.1。本文件不能写 JS 风格 // 注释。
#>
param(
    [string]$Src = (Join-Path $PSScriptRoot '..\app\input.cs'),
    [string]$Out = (Join-Path $PSScriptRoot '..\app\input.exe')
)

$ErrorActionPreference = 'Stop'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw ('找不到 csc.exe：' + $csc) }
if (-not (Test-Path -LiteralPath $Src)) { throw ('找不到源文件：' + $Src) }

& $csc /nologo /target:winexe /platform:x64 /optimize+ /out:$Out $Src
if ($LASTEXITCODE -ne 0) { throw 'csc 编译失败' }

# 断言：子系统必须是 2(GUI)。3 = Console，会弹黑窗。
$b = [IO.File]::ReadAllBytes($Out)
$peOff = [BitConverter]::ToInt32($b, 0x3C)
$subsystem = [BitConverter]::ToUInt16($b, $peOff + 0x5C)
if ($subsystem -ne 2) {
    throw ('编译产物的 PE 子系统是 ' + $subsystem + '（不是 2=GUI）→ 会弹控制台窗口，请检查 csc 参数')
}

$kb = [math]::Round((Get-Item -LiteralPath $Out).Length / 1KB, 1)
Write-Host ('[OK] ' + $Out + '   Subsystem=2 (GUI，永不弹窗)   ' + $kb + ' KB')
Write-Host '下一步（部署到高完整性目录并重启计划任务）：'
Write-Host '  powershell -NoProfile -ExecutionPolicy Bypass -File app\install-elevated-input.ps1'
