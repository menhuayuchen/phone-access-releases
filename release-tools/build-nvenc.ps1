# 编译原生编码器 nvenc.exe（DXGI 抓帧 → GPU 缩放 → NVENC → 服务端 WS 协议）
# 用法：pwsh -File release-tools\build-nvenc.ps1 [-Out app\bin\nvenc.exe]
param([string]$Out = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot          # phone-access-product
$app = Join-Path $root 'app'
$bin = Join-Path $app 'bin'
$src = Join-Path $app 'nvenc-dual.cs'
if (-not $Out) { $Out = Join-Path $bin 'nvenc.exe' }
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
