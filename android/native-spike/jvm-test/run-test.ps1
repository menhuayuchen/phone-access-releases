<#
.SYNOPSIS
    原生解码原型：纯 JVM 协议自测（不需要 Android 设备）。

.DESCRIPTION
    把 android/native-spike 里的 FrameSource / WsFrameSource 在电脑上编译运行，直连服务端 /ws-h264，
    验证「WebSocket 握手 + init JSON + hvcC base64 + 二进制帧头 + 关键帧标记」是否与 Java 实现对齐。
    这一步过了，剩下要验证的就只有 MediaCodec 上屏（需要真机）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File run-test.ps1 -Ws "ws://127.0.0.1:8671/ws-h264?k=<密钥>&s=probe"

.NOTES
    UTF-8 with BOM，PowerShell 5.1。不要写 JS 风格 // 注释。
#>
param(
    [string]$Ws = '',
    [int]$WaitMs = 9000,
    [string]$Src = '',
    [string]$Toolchain = 'D:\android-toolchain'
)

$ErrorActionPreference = 'Stop'
if (-not $Src) { $Src = Split-Path -Parent $PSScriptRoot }
if (-not $Ws) { throw '请传 -Ws "ws://host:port/ws-h264?k=<密钥>&s=probe"' }

$Jdk = (Get-ChildItem (Join-Path $Toolchain 'jdk') -Directory | Select-Object -First 1).FullName
$Javac = Join-Path $Jdk 'bin\javac.exe'
$Java = Join-Path $Jdk 'bin\java.exe'
$Out = Join-Path $env:TEMP 'spike-jvm'
Remove-Item -Recurse -Force $Out -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Out | Out-Null

Write-Host '[1/3] 编译（纯 JVM，不需要 android.jar）'
Push-Location $Src
& $Javac -encoding UTF-8 -nowarn -d $Out FrameSource.java WsFrameSource.java (Join-Path $Src 'jvm-test\WsTest.java')
$rc = $LASTEXITCODE
Pop-Location
if ($rc -ne 0) { throw 'javac 失败' }

Write-Host ('[2/3] 连接 ' + $Ws)
& $Java -cp $Out com.lightscreen.spike.WsTest $Ws $WaitMs
Write-Host '[3/3] 完成：上面最后一行 PASS 表示协议层对齐（没收到帧就是 FAIL）'
