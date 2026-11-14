<#
.SYNOPSIS
    不打 Gradle，手工构建轻屏 Android 壳 APK（技术验证版）。

.DESCRIPTION
    为什么不走 Gradle：Gradle 官方源在国内只有 ~13KB/s（130MB 要 3 小时），
    而我们的工程是**零第三方依赖**（不引 AndroidX / 不引 Kotlin），
    完全可以直接用 SDK 自带工具链打包：

        aapt2 compile  资源 -> compiled.zip
        aapt2 link     生成含资源的未签名 APK + R.java
        javac         编译 Java（classpath 只有 android.jar）
        d8            转 dex
        zip           把 classes.dex 塞进 APK
        zipalign      对齐
        apksigner     用本地调试密钥签名

    好处：全程离线可重复、耗时 ~20 秒、不依赖 maven 仓库。
    代价：没有 AGP 的便利（增量、变体、自动注入 uses-sdk 等），都得手动传参。

.NOTES
    UTF-8 with BOM，PowerShell 5.1。不要写 JS 风格 // 注释。
#>
param(
    [string]$Root = 'D:\android-toolchain',
    [string]$OutName = 'lightscreen-spike.apk',
    # 2026-11-13 用户要求：**版本号不要更新那么快** —— 平时构建就用同一组号，
    # 只有正式发版时才显式传新的 -VersionCode / -VersionName。
    [int]$VersionCode = 200,
    [string]$VersionName = '2.0',
    # 用户要求：**软件包放一起** —— 构建完顺手拷一份到仓库的 dist\android\（和桌面安装包同一个 dist）
    [string]$CopyTo = 'D:\download\办共\phone-access-product\dist\android',
    # 2026-11-13：发布签名密钥（默认用 seller-keys 里那把发布密钥；留空则退回 debug）
    [string]$Keystore = '',
    [string]$KsAlias = '',
    [string]$KsPass = ''
)

$ErrorActionPreference = 'Stop'
$Jdk  = (Get-ChildItem (Join-Path $Root 'jdk') -Directory | Select-Object -First 1).FullName
# d8.bat / apksigner.bat / keytool 这些包装脚本要靠 JAVA_HOME 或 PATH 找到 java
$env:JAVA_HOME = $Jdk
$env:PATH = (Join-Path $Jdk 'bin') + ';' + $env:PATH
$Sdk  = Join-Path $Root 'sdk'
$BT   = Join-Path $Sdk 'build-tools\35.0.0'
$Jar  = Join-Path $Sdk 'platforms\android-34\android.jar'
$Proj = Join-Path $Root 'lightscreen-app'
$Src  = Join-Path $Proj 'app\src\main'
$Out  = Join-Path $Proj 'build-out'
$Dist = Join-Path $Proj 'dist'

foreach ($p in @($Jdk, $BT, $Jar, $Src)) {
    if (-not (Test-Path -LiteralPath $p)) { throw ('缺少必要路径：' + $p) }
}

$javac   = Join-Path $Jdk 'bin\javac.exe'
$keytool = Join-Path $Jdk 'bin\keytool.exe'
$aapt2   = Join-Path $BT 'aapt2.exe'
$d8      = Join-Path $BT 'd8.bat'
$zipalign= Join-Path $BT 'zipalign.exe'
$apksigner = Join-Path $BT 'apksigner.bat'

Remove-Item -Recurse -Force $Out -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $Out, (Join-Path $Out 'gen'), (Join-Path $Out 'classes'), (Join-Path $Out 'dex') | Out-Null
New-Item -ItemType Directory -Force -Path $Dist | Out-Null

# ---- 1) 编译资源 ----
Write-Host '[1/7] aapt2 compile 资源'
& $aapt2 compile --dir (Join-Path $Src 'res') -o (Join-Path $Out 'compiled.zip')
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile 失败' }

# ---- 2) 链接资源，生成未签名 APK + R.java ----
# 注意：手工构建没有 AGP 注入 uses-sdk，必须在这里显式给 min/target/version
Write-Host '[2/7] aapt2 link'
& $aapt2 link -o (Join-Path $Out 'base.apk') `
    -I $Jar `
    --manifest (Join-Path $Src 'AndroidManifest.xml') `
    -R (Join-Path $Out 'compiled.zip') `
    --java (Join-Path $Out 'gen') `
    --min-sdk-version 24 --target-sdk-version 34 `
    --version-code $VersionCode --version-name $VersionName `
    --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link 失败' }

# ---- 3) 编译 Java ----
Write-Host '[3/7] javac'
$javaFiles = @()
$javaFiles += (Get-ChildItem (Join-Path $Src 'java') -Recurse -Filter *.java | ForEach-Object { $_.FullName })
$javaFiles += (Get-ChildItem (Join-Path $Out 'gen') -Recurse -Filter *.java | ForEach-Object { $_.FullName })
& $javac -source 8 -target 8 -encoding UTF-8 -nowarn `
    -bootclasspath $Jar -classpath $Jar `
    -d (Join-Path $Out 'classes') $javaFiles
if ($LASTEXITCODE -ne 0) { throw 'javac 失败' }

# ---- 4) 转 dex ----
# 注意：直接喂一堆 .class 路径时 R8 8.2.2 会内部 NPE（Cannot invoke String.length() because null）。
# 先打成 jar 再喂给 d8，是更标准也更稳的输入形式。
Write-Host '[4/7] 打包 classes.jar + d8'
$jarTool = Join-Path $Jdk 'bin\jar.exe'
$classesJar = Join-Path $Out 'classes.jar'
Push-Location (Join-Path $Out 'classes')
& $jarTool cf $classesJar .
$jarExit = $LASTEXITCODE
Pop-Location
if ($jarExit -ne 0) { throw 'jar 打包失败' }
& $d8 --min-api 24 --lib $Jar --output (Join-Path $Out 'dex') $classesJar
if ($LASTEXITCODE -ne 0) { throw 'd8 失败' }

# ---- 5) 把 classes.dex 塞进 APK ----
Write-Host '[5/7] 打包 dex 进 APK'
$work = Join-Path $Out 'unsigned.apk'
Copy-Item (Join-Path $Out 'base.apk') $work -Force
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$dexPath = Join-Path $Out 'dex\classes.dex'
$zip = [System.IO.Compression.ZipFile]::Open($work, [System.IO.Compression.ZipArchiveMode]::Update)
try {
    $entry = $zip.GetEntry('classes.dex')
    if ($entry) { $entry.Delete() }
    [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $dexPath, 'classes.dex', [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null
} finally { $zip.Dispose() }

# ---- 6) 对齐 ----
Write-Host '[6/7] zipalign'
$aligned = Join-Path $Out 'aligned.apk'
& $zipalign -f 4 $work $aligned
if ($LASTEXITCODE -ne 0) { throw 'zipalign 失败' }

# ---- 7) 签名 ----
# 2026-11-13 首发改用**发布密钥**（seller-keys\lightscreen-release.jks），不再用 debug 证书：
#   · 口令从同级文件 lightscreen-release.pass 读（单行）；找不到就退回 debug keystore 并明确告警。
#   · **这一把钥匙是产品身份**：以后所有对外版本都必须用它签，换了钥匙老用户只能卸载重装。
Write-Host '[7/7] 签名'
$ks = $Keystore
$ksPass = ''
if (-not $ks) { $ks = 'D:\download\办共\phone-access-product\seller-keys\lightscreen-release.jks' }
if (Test-Path -LiteralPath $ks) {
    $passFile = [System.IO.Path]::ChangeExtension($ks, '.pass')
    if (Test-Path -LiteralPath $passFile) { $ksPass = (Get-Content -LiteralPath $passFile -Raw).Trim() }
    if (-not $ksPass -and $KsPass) { $ksPass = $KsPass }
    if (-not $ksPass) { throw ('发布密钥存在但读不到口令：' + $passFile) }
    $alias = $KsAlias; if (-not $alias) { $alias = 'lightscreen' }
    Write-Host ('    使用发布密钥：' + $ks + '  alias=' + $alias)
} else {
    $ks = Join-Path $Root 'debug.keystore'
    $ksPass = 'android'; $alias = 'androiddebugkey'
    if (-not (Test-Path -LiteralPath $ks)) {
        & $keytool -genkeypair -v -keystore $ks -storepass android -keypass android `
            -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 `
            -dname 'CN=Android Debug,O=Android,C=US' | Out-Null
    }
    Write-Host '    ⚠ 没找到发布密钥，退回 debug 证书（只适合内部测试）' -ForegroundColor Yellow
}
$final = Join-Path $Dist $OutName
& $apksigner sign --ks $ks --ks-key-alias $alias --ks-pass ('pass:' + $ksPass) --key-pass ('pass:' + $ksPass) --out $final $aligned
if ($LASTEXITCODE -ne 0) { throw 'apksigner 签名失败' }

# ---- 8) 自动投递到手机下载目录（产品的 UPLOAD_DIR）并**校验哈希** ----
# 2026-11-12 教训：手工复制时路径写错（用了 $repo\..\android-toolchain，实际不存在），
# Copy-Item 静默失败，下载目录里留着旧包 → 用户下了旧包，以为"没改"。
# 现在这一步在脚本里做，并且哈希不一致就直接报错，不允许悄悄成功。
$dlDir = Join-Path $env:USERPROFILE 'Downloads\PhoneAccess'
if (Test-Path -LiteralPath (Split-Path -Parent $dlDir)) {
    if (-not (Test-Path -LiteralPath $dlDir)) { New-Item -ItemType Directory -Force -Path $dlDir | Out-Null }
    $dlFile = Join-Path $dlDir 'light-screen-spike.apk'
    Copy-Item -LiteralPath $final -Destination $dlFile -Force
    $hSrc = (Get-FileHash -LiteralPath $final -Algorithm SHA256).Hash
    $hDst = (Get-FileHash -LiteralPath $dlFile -Algorithm SHA256).Hash
    if ($hSrc -ne $hDst) { throw ('投递到下载目录失败：哈希不一致 ' + $hSrc + ' vs ' + $hDst) }
    Write-Host ('[投递] ' + $dlFile + '   SHA256=' + $hSrc.Substring(0, 16) + '…  （已校验）')
} else {
    Write-Host '[投递] 跳过：没有 Downloads 目录'
}

Write-Host ''
# ---- 9) 2026-11-13 用户要求：**软件包放一起** —— 同时拷一份到仓库 dist\android\ ----
if ($CopyTo -and (Test-Path -LiteralPath (Split-Path -Parent $CopyTo))) {
    if (-not (Test-Path -LiteralPath $CopyTo)) { New-Item -ItemType Directory -Force -Path $CopyTo | Out-Null }
    $repoApk = Join-Path $CopyTo ('LightScreen-Android-v' + $VersionName + '.apk')
    Copy-Item -LiteralPath $final -Destination $repoApk -Force
    $h1 = (Get-FileHash -LiteralPath $final -Algorithm SHA256).Hash
    $h2 = (Get-FileHash -LiteralPath $repoApk -Algorithm SHA256).Hash
    if ($h1 -ne $h2) { throw '拷到 dist\android 失败：哈希不一致' }
    Write-Host ('[归档] ' + $repoApk + '   SHA256=' + $h1.Substring(0, 16) + '…（已校验）')
}
Write-Host ('[OK] ' + $final + '   ' + [math]::Round((Get-Item $final).Length / 1KB, 1) + ' KB')
Write-Host '签名校验：'
& $apksigner verify --print-certs $final | Select-Object -First 4
Write-Host ''
Write-Host '安装（手机开 USB 调试或无线调试后）：'
Write-Host ('  ' + (Join-Path $Sdk 'platform-tools\adb.exe') + ' install -r "' + $final + '"')
