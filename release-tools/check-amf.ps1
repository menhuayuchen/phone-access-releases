# check-amf.ps1 —— BIOS 开启核显后的一键检测（2026-11-20）
#
# 用途：用户进 BIOS 把图形模式改成 Hybrid / iGPU enabled 之后，跑这一条就知道：
#   1) AMD 核显是否被 Windows 枚举出来（Status=OK 才叫真的连上）
#   2) AMF 运行时是否可用、能否创建 HEVC/AVC 编码器组件（决定能不能开始写 amf-dual）
#   3) 【关键】我们现有的 NVENC 生产链路有没有被这次 BIOS 改动搞坏
#      —— Hybrid 模式下如果改由核显驱动显示输出，DXGI 复制拿到的帧会在核显上，
#         NVENC 零拷贝就失效（跨 GPU 拷贝），表现为重连/黑屏/CPU 飙升。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\check-amf.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\check-amf.ps1 -Key <key>
#
# 输出：同时写一份 report 到 %TEMP%\amf-check-<时间>.txt（用户把内容贴回即可）

param(
    [string]$Key = '43ed48b48f6f3d8665faddf9d33555b4',
    [string]$Base = 'http://127.0.0.1:8660'
)

$ErrorActionPreference = 'Continue'
$lines = New-Object System.Collections.Generic.List[string]
function Say([string]$s) { $lines.Add($s); Write-Output $s }

Say '==== 1. 处理器 ===='
try { (Get-CimInstance Win32_Processor | Select-Object -First 1).Name | ForEach-Object { Say "CPU: $_" } } catch { Say "CPU: 读取失败" }

Say ''
Say '==== 2. 显示适配器（含隐藏/禁用）===='
try {
    Get-PnpDevice -Class Display -ErrorAction SilentlyContinue |
        Sort-Object Status, FriendlyName |
        ForEach-Object { Say ("  Status={0,-12} {1}" -f $_.Status, $_.FriendlyName) }
} catch { Say '  读取失败' }

$radeon = Get-PnpDevice -Class Display -ErrorAction SilentlyContinue | Where-Object { $_.FriendlyName -match 'Radeon|AMD' }
$radeonOk = ($radeon | Where-Object { $_.Status -eq 'OK' }) -ne $null
Say ''
if ($radeonOk) { Say '  => AMD 核显已枚举（Status=OK），可以继续验证 AMF' }
elseif ($radeon) { Say '  => 找到 AMD 设备但状态不是 OK（BIOS 可能还没生效 / 驱动没装）' }
else { Say '  => 没有 AMD 显示设备（BIOS 设置可能未生效）' }

Say ''
Say '==== 3. AMF 运行时 ===='
$amfDll = Join-Path $env:WINDIR 'System32\amfrt64.dll'
if (Test-Path $amfDll) {
    $v = (Get-Item $amfDll).VersionInfo
    Say ("  amfrt64.dll 存在  文件版本={0}  产品={1}" -f $v.FileVersion, $v.ProductVersion)
} else { Say '  amfrt64.dll 不存在 —— AMF 不可用（需要 AMD 驱动）' }

Say ''
Say '==== 4. 探针（enc-probe.exe amf）===='
$probe = Join-Path $PSScriptRoot '..\app\bin\enc-probe.exe'
if (Test-Path $probe) {
    $out = & $probe amf 2>&1
    $out | ForEach-Object { Say ("  " + $_) }
    Say ("  退出码: " + $LASTEXITCODE + "（0=能创建编码器，3=只有运行时没设备）")
} else { Say '  找不到 app\bin\enc-probe.exe（先编译：csc /out:app\bin\enc-probe.exe app\enc-probe.cs）' }

Say ''
Say '==== 5. 生产链路健康（NVENC 有没有被 BIOS 改动破坏）===='
try {
    $h = Invoke-RestMethod "$Base/health?k=$Key" -TimeoutSec 8
    Say ("  health: " + $h)
} catch { Say ('  health 读取失败: ' + $_.Exception.Message) }
try {
    $s = Invoke-RestMethod "$Base/h264-status?k=$Key" -TimeoutSec 8
    Say ("  h264-status: {0}x{1}@{2} viewers={3} wsDrops={4}" -f $s.width, $s.height, $s.fps, $s.viewers, $s.wsDrops)
    if ([int]$s.fps -lt 30) { Say '  ⚠ 帧率偏低，可能是 BIOS 改动影响了采集/编码（见下方 NVENC 检查）' }
} catch { Say ('  h264-status 读取失败: ' + $_.Exception.Message) }

Say ''
Say '==== 6. 组件进程与 CPU（判断零拷贝还在不在）===='
foreach ($n in @('nvenc', 'capture', 'node')) {
    $p = Get-Process $n -ErrorAction SilentlyContinue
    if ($p) {
        $p | Select-Object -First 1 | ForEach-Object {
            Say ("  {0,-8} PID={1,-6} CPU累计={2,8:N1}s 内存={3}MB" -f $n, $_.Id, $_.CPU, [math]::Round($_.WorkingSet64 / 1MB))
        }
    } else { Say ("  {0,-8} 未运行" -f $n) }
}

Say ''
Say '==== 判定标准 ===='
Say '  · 第 2 节 AMD 核显 Status=OK 且第 4 节出现 CreateComponent(HEVC) rc=0 → 可以开始写 amf-dual.cs'
Say '  · 第 4 节仍 rc=1 → 610M 这颗核显不具备可用编码单元，只能测初始化，需要外部 AMD 机器'
Say '  · 第 5 节 fps 明显下降 / viewers 掉 / 第 6 节 nvenc 不在跑 → 先回滚 BIOS，别在坏状态上开发'

$report = Join-Path $env:TEMP ('amf-check-' + (Get-Date -Format 'yyyyMMdd-HHmmss') + '.txt')
try {
    $enc = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($report, ($lines -join "`r`n"), $enc)
    Write-Output ''
    Write-Output ('报告已写入: ' + $report)
} catch { Write-Output '报告写入失败（不影响上面的输出）' }
