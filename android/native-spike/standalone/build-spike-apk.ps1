<#
.SYNOPSIS
    构建「原生解码验证」独立 APK（不并入发布版轻屏 APK）。

.DESCRIPTION
    手工构建，零第三方依赖（与主 App 的 build-apk.ps1 同一套思路）：
        aapt2 compile/link -> javac -> d8 -> zip 塞 dex -> zipalign -> apksigner（**debug 签名**）

    产物默认写到本目录 dist\lightscreen-native-spike.apk，**不碰** Downloads 里的产品包，
    也不碰发布密钥（用调试证书，纯验证用，绝不外发）。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File build-spike-apk.ps1 -VersionName 0.2-spike

.NOTES
    UTF-8 with BOM，PowerShell 5.1。不要写 JS 风格 // 注释。
#>
param(
    [string]$Toolchain = 'D:\android-toolchain',
    [string]$OutDir = '',
    [int]$VersionCode = 1,
    [string]$VersionName = '0.1-spike'
)

$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
if (-not $OutDir) { $OutDir = Join-Path $here 'dist' }

$Jdk = (Get-ChildItem (Join-Path $Toolchain 'jdk') -Directory | Select-Object -First 1).FullName
$env:JAVA_HOME = $Jdk
$env:PATH = (Join-Path $Jdk 'bin') + ';' + $env:PATH
$Sdk = Join-Path $Toolchain 'sdk'
$BT = Join-Path $Sdk 'build-tools\35.0.0'
$Jar = Join-Path $Sdk 'platforms\android-34\android.jar'
$javac = Join-Path $Jdk 'bin\javac.exe'
$jarTool = Join-Path $Jdk 'bin\jar.exe'
$aapt2 = Join-Path $BT 'aapt2.exe'
$d8 = Join-Path $BT 'd8.bat'
$zipalign = Join-Path $BT 'zipalign.exe'
$apksigner = Join-Path $BT 'apksigner.bat'

foreach ($p in @($Jdk, $BT, $Jar, (Join-Path $here 'AndroidManifest.xml'), (Join-Path $here 'res'))) {
    if (-not (Test-Path -LiteralPath $p)) { throw ('缺少必要路径：' + $p) }
}

$work = Join-Path $env:TEMP 'spike-apk'
Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $work, (Join-Path $work 'gen'), (Join-Path $work 'classes'), (Join-Path $work 'dex'), $OutDir | Out-Null

# 2026-11-17：源工程所在路径含中文（办共），aapt2 是原生 exe，会按 ANSI 打开目录 → 报
# "failed to open directory ... 系统找不到指定的文件"。所以先把源文件**复制到纯 ASCII 临时目录**再构建。
$stage = Join-Path $work 'src'
$stageRes = Join-Path $stage 'res'
New-Item -ItemType Directory -Force -Path $stage, (Join-Path $stageRes 'values') | Out-Null
Copy-Item -LiteralPath (Join-Path $here 'AndroidManifest.xml') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $here 'SpikeActivity.java') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $here 'res\values\strings.xml') -Destination (Join-Path $stageRes 'values') -Force
Copy-Item -LiteralPath (Join-Path $here '..\FrameSource.java') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $here '..\WsFrameSource.java') -Destination $stage -Force
Copy-Item -LiteralPath (Join-Path $here '..\NativeDecodeSpike.java') -Destination $stage -Force

Write-Host '[1/7] aapt2 compile'
& $aapt2 compile --dir $stageRes -o (Join-Path $work 'res.zip')
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile 失败' }

Write-Host '[2/7] aapt2 link'
& $aapt2 link -o (Join-Path $work 'base.apk') `
    -I $Jar `
    --manifest (Join-Path $stage 'AndroidManifest.xml') `
    -R (Join-Path $work 'res.zip') `
    --java (Join-Path $work 'gen') `
    --min-sdk-version 24 --target-sdk-version 34 `
    --version-code $VersionCode --version-name $VersionName `
    --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link 失败' }

Write-Host '[3/7] javac'
$srcs = @(
    (Join-Path $stage 'FrameSource.java'),
    (Join-Path $stage 'WsFrameSource.java'),
    (Join-Path $stage 'NativeDecodeSpike.java'),
    (Join-Path $stage 'SpikeActivity.java')
)
$srcs += (Get-ChildItem (Join-Path $work 'gen') -Recurse -Filter *.java | ForEach-Object { $_.FullName })
& $javac -source 8 -target 8 -encoding UTF-8 -nowarn -bootclasspath $Jar -classpath $Jar -d (Join-Path $work 'classes') $srcs
if ($LASTEXITCODE -ne 0) { throw 'javac 失败' }

Write-Host '[4/7] jar + d8'
$classesJar = Join-Path $work 'classes.jar'
Push-Location (Join-Path $work 'classes')
& $jarTool cf $classesJar .
$rcJar = $LASTEXITCODE
Pop-Location
if ($rcJar -ne 0) { throw 'jar 失败' }
& $d8 --min-api 24 --lib $Jar --output (Join-Path $work 'dex') $classesJar
if ($LASTEXITCODE -ne 0) { throw 'd8 失败' }

Write-Host '[5/7] 把 classes.dex 塞进 APK'
$unsigned = Join-Path $work 'unsigned.apk'
Copy-Item (Join-Path $work 'base.apk') $unsigned -Force
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$dexPath = Join-Path $work 'dex\classes.dex'
$zip = [System.IO.Compression.ZipFile]::Open($unsigned, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    $entry = $zip.GetEntry('classes.dex')
    if ($entry) { $entry.Delete() }
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $dexPath, 'classes.dex', [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
} finally { $zip.Dispose() }

Write-Host '[6/7] zipalign'
$aligned = Join-Path $work 'aligned.apk'
& $zipalign -f 4 $unsigned $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign 失败' }

Write-Host '[7/7] 签名（debug 证书，验证用）'
$ks = Join-Path $Toolchain 'debug.keystore'
if (-not (Test-Path -LiteralPath $ks)) { throw ('找不到调试证书：' + $ks) }
$final = Join-Path $OutDir 'lightscreen-native-spike.apk'
& $apksigner sign --ks $ks --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android --out $final $aligned
if ($LASTEXITCODE -ne 0) { throw 'apksigner 失败' }

$h = (Get-FileHash -LiteralPath $final -Algorithm SHA256).Hash
Write-Host ''
Write-Host ('[OK] ' + $final)
Write-Host ('     大小 ' + [math]::Round((Get-Item $final).Length / 1KB, 1) + ' KB   SHA256=' + $h.Substring(0, 16) + '…')
Write-Host ''
Write-Host '安装（平板开 USB 调试 / 无线调试后）：'
Write-Host ('  ' + (Join-Path $Sdk 'platform-tools\adb.exe') + ' install -r "' + $final + '"')
Write-Host '运行：'
Write-Host ('  ' + (Join-Path $Sdk 'platform-tools\adb.exe') + ' shell am start -n com.lightscreen.spike/.SpikeActivity')
Write-Host '看探针输出（关键：2560x1600 是否为 1）：'
Write-Host ('  ' + (Join-Path $Sdk 'platform-tools\adb.exe') + ' logcat -s NativeDecodeSpike')
