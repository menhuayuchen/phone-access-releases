# 编译 Media Foundation 后端 mf-dual.exe（核显 / 混合显卡那条路）
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\build-mf-dual.ps1 [-Out app\bin\mf-dual.exe]
# 注意：和 build-nvenc.ps1 同一套依赖（SharpDX 四个 dll 就在 app\bin 里），但这台机器没有 pwsh，用 powershell 跑。
param([string]$Out = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot          # phone-access-product
$app = Join-Path $root 'app'
$bin = Join-Path $app 'bin'
$src = Join-Path $app 'mf-dual.cs'
if (-not $Out) { $Out = Join-Path $bin 'mf-dual.exe' }
$csc = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $csc)) { throw "找不到 csc.exe：$csc" }
if (-not (Test-Path -LiteralPath $src)) { throw "找不到源码：$src" }
foreach ($d in @('SharpDX.dll', 'SharpDX.DXGI.dll', 'SharpDX.Direct3D11.dll', 'SharpDX.Mathematics.dll')) {
  if (-not (Test-Path -LiteralPath (Join-Path $bin $d))) { throw "缺少依赖：$d" }
}
$args = @('/nologo', '/target:exe', '/platform:x64', '/unsafe', '/optimize+',
  ('/out:' + $Out),
  ('/r:' + (Join-Path $bin 'SharpDX.dll')),
  ('/r:' + (Join-Path $bin 'SharpDX.DXGI.dll')),
  ('/r:' + (Join-Path $bin 'SharpDX.Direct3D11.dll')),
  ('/r:' + (Join-Path $bin 'SharpDX.Mathematics.dll')),
  $src)
Push-Location $bin
try {
  & $csc @args
  if ($LASTEXITCODE -ne 0) { throw "csc 失败，exit=$LASTEXITCODE" }
} finally { Pop-Location }
$fi = Get-Item -LiteralPath $Out
'{0}  编译成功  {1} B  {2}' -f $fi.Name, $fi.Length, $fi.LastWriteTime
