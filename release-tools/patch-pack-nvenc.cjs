// 用 node 打 pack.ps1 补丁（PowerShell 传中文锚点会被编码搞坏；node 直接按 UTF-8 处理最稳）。
// 目标：把原生编码器 nvenc.exe + SharpDX 四个 DLL 打进包。
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const file = path.join(root, 'app', 'pack.ps1');
let buf = fs.readFileSync(file);
const hasBom = buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF;
let text = buf.toString('utf8');
if (hasBom) text = text.replace(/^\uFEFF/, '');

if (text.includes('nvenc.exe')) {
  console.log('pack.ps1 里已经有 nvenc 规则，跳过（确认是否已打补丁）');
  process.exit(0);
}

const anchor = '# 可选组件：单窗口采集（实验，2026-11-05）。app\\bin\\win-capture.exe 存在就带上；';
if (!text.includes(anchor)) {
  console.error('锚点没找到，未修改');
  process.exit(2);
}

const block = [
  '# 可选组件：原生编码器（2026-11-17）。app\\bin\\nvenc.exe 是自研零拷贝 DXGI+NVENC 编码器，',
  '# 依赖同目录的 SharpDX 四个 DLL。缺了它服务端会整体退回 ffmpeg 路径（CPU 高、切档要重启）。',
  '$nvencExe = Join-Path $AppDir \'bin\\nvenc.exe\'',
  'if (Test-Path -LiteralPath $nvencExe) {',
  '    $binDstNv = Join-Path $stage \'bin\'',
  '    if (-not (Test-Path -LiteralPath $binDstNv)) { $null = New-Item -ItemType Directory -Path $binDstNv -Force }',
  '    Copy-Item -LiteralPath $nvencExe -Destination (Join-Path $binDstNv \'nvenc.exe\') -Force',
  '    $sharpDx = @(\'SharpDX.dll\', \'SharpDX.Direct3D11.dll\', \'SharpDX.DXGI.dll\', \'SharpDX.Mathematics.dll\')',
  '    $copiedDll = 0',
  '    foreach ($dll in $sharpDx) {',
  '        $srcDll = Join-Path $AppDir (\'bin\\\' + $dll)',
  '        if (Test-Path -LiteralPath $srcDll) {',
  '            Copy-Item -LiteralPath $srcDll -Destination (Join-Path $binDstNv $dll) -Force',
  '            $copiedDll = $copiedDll + 1',
  '        }',
  '    }',
  '    if ($copiedDll -ne 4) {',
  '        Write-WarnLine (\'原生编码器依赖不全：只带上了 \' + $copiedDll + \'/4 个 SharpDX DLL，客户机上 nvenc.exe 会起不来（自动回退 ffmpeg）\')',
  '    }',
  '    Write-OkLine (\'原生编码器已带上（bin\\nvenc.exe \' + (Format-Mb (Get-Item -LiteralPath $nvencExe).Length) + \'，SharpDX \' + $copiedDll + \'/4）\')',
  '} else {',
  '    Write-WarnLine \'没有原生编码器（未找到 app\\bin\\nvenc.exe）：客户机全部走 ffmpeg 编码路径\'',
  '}',
  '',
  anchor
].join('\r\n');

text = text.replace(anchor, block);
const out = (hasBom ? '\uFEFF' : '') + text;
fs.writeFileSync(file, out, 'utf8');
console.log('pack.ps1 已插入原生编码器打包规则（BOM=' + (hasBom ? '保留' : '原本没有') + '）');
