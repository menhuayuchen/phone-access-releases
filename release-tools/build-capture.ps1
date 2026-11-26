<#
.SYNOPSIS
    编译采集进程 capture.exe（DXGI 桌面复制 + GPU 缩放 + JPEG）。

.DESCRIPTION
    为什么要有这个脚本（2026-11-27 发版审计发现）：
      capture.cs 改动后一直是"手敲 csc"，没有任何构建脚本 —— 结果 app\capture.exe 停在
      2026-11-22 的旧件（34304 B），而 11-26 改的合盖采屏 / DXGI 让位只编进了生产目录
      （34816 B）。pack.ps1 虽然从生产目录取二进制（ProdDir），所以出包不会错；但仓库里那份
      是旧的 —— 谁从仓库打包、或者回滚时取件，就会拿到不含修复的旧 exe。这类"源码与产物不一致"
      只能靠脚本 + 断言来防，不能靠记忆。

    参数要点（写死在脚本里，别再手敲）：
      /target:exe        —— capture.exe 只被服务端 spawn(windowsHide:true) 启动，
                            允许控制台子系统（弹窗问题只在 input.exe 上，那边必须 winexe）
      /platform:x64      —— 必须 x64（DXGI/D3D11 互操作）
      /unsafe            —— 用到指针（DXGI 映射纹理）
      SharpDX 4 个 DLL   —— 必须与 exe 同目录；打包清单 pack.ps1 已含
      System.Drawing / System.Windows.Forms —— GDI 回退路径 + Screen/Bounds

.NOTES
    UTF-8 with BOM，PowerShell 5.1。本文件不能写 JS 风格双斜杠注释。
    默认只编到仓库（app\capture.exe）；加 -Deploy 才会复制到生产目录（会先停 capture.exe，
    服务端 600ms 内会自己重拉，所以用重试覆盖"文件被占用"）。
#>
param(
    [string]$Src = (Join-Path $PSScriptRoot '..\app\capture.cs'),
    [string]$Out = (Join-Path $PSScriptRoot '..\app\capture.exe'),
    [string]$RefDir = (Join-Path $PSScriptRoot '..\app\bin'),
    [string]$ProdDir = (Join-Path $env:LOCALAPPDATA 'PhoneAccess'),
    [switch]$Deploy
)

$ErrorActionPreference = 'Stop'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw ('找不到 csc.exe：' + $csc) }
if (-not (Test-Path -LiteralPath $Src)) { throw ('找不到源文件：' + $Src) }

$refs = @('SharpDX.dll', 'SharpDX.DXGI.dll', 'SharpDX.Direct3D11.dll', 'SharpDX.Mathematics.dll')
$cscArgs = @('/nologo', '/target:exe', '/platform:x64', '/unsafe', '/optimize+', ('/out:' + $Out))
foreach ($r in $refs) {
    $rp = Join-Path $RefDir $r
    if (-not (Test-Path -LiteralPath $rp)) { throw ('找不到引用程序集：' + $rp) }
    $cscArgs += ('/r:' + $rp)
}
$cscArgs += '/r:System.Drawing.dll'
$cscArgs += '/r:System.Windows.Forms.dll'
$cscArgs += $Src

Write-Host ('[i] 编译 ' + $Src)
& $csc @cscArgs
if ($LASTEXITCODE -ne 0) { throw ('csc 编译失败，exit=' + $LASTEXITCODE) }
if (-not (Test-Path -LiteralPath $Out)) { throw ('编译没有产出：' + $Out) }

$kb = [math]::Round((Get-Item -LiteralPath $Out).Length / 1KB, 1)
if ($kb -lt 25) { throw ('产物只有 ' + $kb + ' KB，明显不对（正常约 34 KB）') }

# 断言：产物里必须有"当前源码特有"的字符串（.NET 字符串以 UTF-16 存储）。
# 这一步防的是"编译了但编的是旧源码 / 编到别处去了"，比看时间戳可靠。
$bytes = [IO.File]::ReadAllBytes($Out)
$u = [Text.Encoding]::Unicode.GetString($bytes)
$markers = @('display changed: primary ', 'no viewers: ')
$missing = @()
foreach ($m in $markers) { if (-not $u.Contains($m)) { $missing += $m } }

$peOff = [BitConverter]::ToInt32($bytes, 0x3C)
$subsystem = [BitConverter]::ToUInt16($bytes, $peOff + 0x5C)

$hash = (Get-FileHash -LiteralPath $Out -Algorithm SHA256).Hash
Write-Host ('[OK] ' + $Out + '  ' + $kb + ' KB  Subsystem=' + $subsystem + '（3=Console，允许）')
Write-Host ('     SHA256 ' + $hash.Substring(0, 16) + '...')
if ($missing.Count -gt 0) {
    Write-Host ('[!] 产物里找不到标记字符串：' + ($missing -join ' / ') + ' —— 可能编的不是当前源码，部署前请人工确认')
} else {
    Write-Host '[OK] 标记字符串齐全（确认是当前源码编译出来的）'
}

if (-not $Deploy) {
    Write-Host ''
    Write-Host '下一步（只编到仓库时）：'
    Write-Host '    要让生产生效：加 -Deploy 重跑（会先停 capture.exe，再覆盖，最后校验哈希）'
    Write-Host '    打包前确认仓库与生产一致：Get-FileHash app\capture.exe 与生产目录对比'
    return
}

# ---- 部署到生产目录（AGENTS 第 4 节：先杀进程再复制，否则文件被占用）----
$dst = Join-Path $ProdDir 'capture.exe'
if (-not (Test-Path -LiteralPath $ProdDir)) { throw ('生产目录不存在：' + $ProdDir) }
$bak = $dst + '.bak-before-' + (Get-Date -Format 'yyyyMMdd-HHmmss')
if (Test-Path -LiteralPath $dst) { Copy-Item -LiteralPath $dst -Destination $bak -Force; Write-Host ('[i] 已备份旧件：' + (Split-Path $bak -Leaf)) }

$copied = $false
for ($i = 0; $i -lt 10; $i++) {
    Get-Process -Name 'capture' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 400
    try {
        Copy-Item -LiteralPath $Out -Destination $dst -Force
        $copied = $true
        break
    } catch {
        Start-Sleep -Milliseconds 600
    }
}
if (-not $copied) { throw ('复制到生产失败（文件一直被占用）：' + $dst) }

foreach ($r in $refs) {
    $s = Join-Path $RefDir $r
    $dd = Join-Path (Join-Path $ProdDir 'bin') $r
    $dird = Split-Path $dd -Parent
    if (-not (Test-Path -LiteralPath $dird)) { New-Item -ItemType Directory -Force -Path $dird | Out-Null }
    Copy-Item -LiteralPath $s -Destination $dd -Force
}

$h1 = (Get-FileHash -LiteralPath $Out -Algorithm SHA256).Hash
$h2 = (Get-FileHash -LiteralPath $dst -Algorithm SHA256).Hash
if ($h1 -ne $h2) { throw '部署后哈希不一致，请检查是否被服务端重拉覆盖' }

Start-Sleep -Seconds 3
$proc = Get-Process -Name 'capture' -ErrorAction SilentlyContinue
if ($proc) { Write-Host ('[OK] 生产已更新并已由服务端重新拉起（pid=' + ($proc | Select-Object -First 1).Id + '）') }
else { Write-Host '[!] 生产已更新，但 3 秒内没看到 capture.exe 进程，检查 start-screen.ps1 是否在跑' }
