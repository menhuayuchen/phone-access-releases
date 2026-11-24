# build-release.ps1 — 一条命令产出「发布版」安装包（去掉 dsh / DeepSeek / 本机私人信息）
#
# 做什么：
#   1) 把 app\ 复制到 .release\app（staging），绝不动 app\ 源目录
#   2) 跑三段字符串清理（scrub / scrub2 / scrub3）：标识符、文件名、配置键、注释、日志文案
#   3) 修 BOM（.ps1 必须 UTF-8 BOM；staging 里被 edit 工具动过的文件会丢 BOM）
#   4) 清掉 staging 里不该存在的私密/开发文件
#   5) 调 pack.ps1（-Zip）出目录 + zip
#   6) 后处理 dist：run-autostart.vbs 用 ASCII 版覆盖、删掉 pnpm 生成的 .bin 垫片
#   7) 全文扫描断言：dsh / DeepSeek / 本机用户名 / 本机路径 / tailnet IP 一个都不许剩
#   8) 调 sfx\build-sfx.ps1 出单文件安装包（并自验证解包一致）
#
# 用法（在 phone-access-product 根目录）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\build-release.ps1
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\build-release.ps1 -Version 1.0.17
#
# 说明：三段 scrub 用的是精确字面量替换，命中不到的条目会打印出来；正常情况下应该是 0 条。
param(
  [string]$Version = '1.0.16',
  [string]$OutFile = ''
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$app  = Join-Path $root 'app'
$rel  = Join-Path $root '.release'
$stg  = Join-Path $rel 'app'
$dist = Join-Path $rel 'dist'
if (-not $OutFile) { $OutFile = Join-Path $dist ('PhoneAccess-Setup-v' + $Version + '-release.exe') }
$ps = 'powershell.exe'

function Head([string]$t) { Write-Host ''; Write-Host ('==== ' + $t) -ForegroundColor Cyan }

Head '1/8 复制 app\ 到 staging'
& $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'scrub.ps1') -Src $app -Dst $stg | Out-Host

Head '2/8 逐条清理（scrub2）'
& $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'scrub2.ps1') -Dst $stg | Out-Host

Head '3/8 收尾清理（scrub3）'
& $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'scrub3.ps1') -Dst $stg | Out-Host

Head '3b/8 双轨标记：改写成发布版'
& $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $here 'mark-release.ps1') -Dst $stg | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'mark-release 失败' }

Head '4/8 修 BOM + 语法检查'
$bad = 0
foreach ($f in Get-ChildItem -LiteralPath $stg -Filter *.ps1) {
  $b = [System.IO.File]::ReadAllBytes($f.FullName)
  if (-not ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)) {
    $t = [System.IO.File]::ReadAllText($f.FullName)
    [System.IO.File]::WriteAllText($f.FullName, $t, (New-Object System.Text.UTF8Encoding($true)))
    Write-Host ('  [fix] 补 BOM: ' + $f.Name)
  }
  $errs = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$errs)
  if ($errs -and $errs.Count -gt 0) { $bad++; Write-Host ('  [X] 语法错误 ' + $f.Name + ': ' + $errs[0].Message) -ForegroundColor Red }
}
if ($bad -gt 0) { throw ('有 ' + $bad + ' 个 .ps1 语法错误，停止') }
Write-Host '  [OK] 所有 .ps1 解析通过'

# ---- 4.5) 配置内容断言（2026-11-23）----------------------------------------
# 为什么加：product.config.json 的说明文字里全是中文，一天之内三次用了英文双引号包中文，
# JSON 直接解析失败；每次都靠手工 node -e require 才发现，打包脚本自己没查。
# 这条闸门的唯一目的：任何 .json 在进包之前必须能被解析。
Head '4.5/8 配置内容断言（JSON 可解析）'
$jsonBad = 0
$jsonFiles = @(Get-ChildItem -LiteralPath $stg -Filter *.json -Recurse -ErrorAction SilentlyContinue)
foreach ($jf in $jsonFiles) {
  $raw = [System.IO.File]::ReadAllText($jf.FullName)
  try { $null = ConvertFrom-Json -InputObject $raw -ErrorAction Stop }
  catch {
    $jsonBad++
    $em = [string]$_.Exception.Message
    if ($em.Length -gt 120) { $em = $em.Substring(0, 120) }
    Write-Host ('  [X] JSON 解析失败 ' + $jf.Name + ': ' + $em) -ForegroundColor Red
  }
}
if ($jsonBad -gt 0) {
  $msg = '有 ' + $jsonBad + ' 个 JSON 文件解析失败，停止打包（常见原因：说明文字里用了英文双引号包中文，请改用「」）'
  throw $msg
}
Write-Host ('  [OK] ' + $jsonFiles.Count + ' 个 .json 全部解析通过')

Head '5/8 清掉 staging 里的私密/开发文件'
$drop = @(
  'node-path.txt','machine.id','licence.json','licence.state.json','trial.json','product.config.local.json',
  'screen-url.txt','screen-url-ip.txt','screen-url-lan.txt','tailip-url.txt','login-url.txt','phone-url.txt','lan-url.txt',
  'supervisor.heartbeat','supervisor.lock','viewers.count','maintenance.flag','plugin-sync.stamp','plugin-sync.pending',
  'capture.mode','capture.interval','screen-latest.jpg','ultra-usage.json','PARAMETERIZATION.md','check-health.ps1',
  'rotate-key.ps1','maintenance.ps1','harden-firewall.ps1','sync-profile.ps1','sync-profile.cmd','sync-profile-plugins.ps1',
  'plugin-sync-exclude.txt','win-scan.ps1','pack.ps1.bak','product-config.ps1.bak','start-phone-access.ps1.bak',
  # 2026-11-22：开发探针 / 旧二进制备份 / 测试结果，不该进发布包
  'upgrade-rc3.result.txt','bin\enc-probe.exe','bin\enc-probe2.exe','bin\mf-enc-test.exe','bin\mf-probe.exe',
  'bin\nvpreset-spike.exe','bin\xadapter-probe.exe'
)
$n = 0
foreach ($f in $drop) { $p = Join-Path $stg $f; if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force; $n++ } }
# 2026-11-22：bin 下的 *.bak-*（旧二进制备份）也一律不清进包
foreach ($f in Get-ChildItem -LiteralPath (Join-Path $stg 'bin') -File -Filter '*.bak*' -ErrorAction SilentlyContinue) {
  Remove-Item -LiteralPath $f.FullName -Force; $n++
}
foreach ($f in Get-ChildItem -LiteralPath $stg -Filter *.log) { Remove-Item -LiteralPath $f.FullName -Force; $n++ }
foreach ($f in Get-ChildItem -LiteralPath $stg -Filter *.cs) { Remove-Item -LiteralPath $f.FullName -Force; $n++ }
foreach ($f in Get-ChildItem -LiteralPath $stg -Filter 'qr-cache-*.png') { Remove-Item -LiteralPath $f.FullName -Force; $n++ }
Write-Host ('  [OK] 清掉 ' + $n + ' 个文件')

# run-autostart.vbs：用 release-tools 里的 ASCII 干净版覆盖（源码里的那份带本机路径注释，只给自用/dev 用）
$cleanVbs = Join-Path $here 'run-autostart.clean.vbs'
if (Test-Path -LiteralPath $cleanVbs) {
  Copy-Item -LiteralPath $cleanVbs -Destination (Join-Path $stg 'run-autostart.vbs') -Force
  Write-Host '  [OK] run-autostart.vbs 已换成 ASCII 干净版'
}

Head '6/8 pack.ps1（目录 + zip）'
& $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $stg 'pack.ps1') -AppDir $stg -OutDir $dist -Zip -Version $Version | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'pack.ps1 失败' }

Head '7/8 后处理 dist + 断言'
# 2026-11-24【事故闸门】：input.exe 改完必须走 install-elevated-input.ps1（提权目录），
# 否则"改了用户目录那份、游戏实际用的是 Program Files 那份"→ 修了等于没修（真发生过）。
try {
  $pfRoot2 = if ($env:ProgramW6432) { $env:ProgramW6432 } else { $env:ProgramFiles }
  $elevExe = Join-Path $pfRoot2 'PhoneAccessInput\input.exe'
  $stgExe = Join-Path $stg 'input.exe'
  if ((Test-Path $elevExe) -and (Test-Path $stgExe)) {
    $h1 = (Get-FileHash $elevExe -Algorithm SHA256).Hash
    $h2 = (Get-FileHash $stgExe -Algorithm SHA256).Hash
    if ($h1 -ne $h2) {
      throw ('提权注入器与包内不一致：' + $elevExe + ' ≠ 包内 input.exe。' + "`n" +
        '请以管理员运行 install-elevated-input.ps1（否则游戏里键盘/鼠标注入用的是旧二进制，修了等于没修）。')
    }
    Write-Host '  [OK] 提权注入器与包内 input.exe 一致'
  }
} catch [System.Management.Automation.RuntimeException] { throw } catch { Write-Host ('  [WARN] 提权注入器校验跳过：' + $_.Exception.Message) }
$pkg = Join-Path $dist ('PhoneAccess-Basic-' + $Version)
if (-not (Test-Path -LiteralPath $pkg)) { throw ('找不到产物目录: ' + $pkg) }
Copy-Item (Join-Path $stg 'run-autostart.vbs') (Join-Path $pkg 'run-autostart.vbs') -Force
foreach ($b in (Get-ChildItem (Join-Path $pkg 'node_modules') -Recurse -Directory -Filter '.bin' -ErrorAction SilentlyContinue)) {
  Remove-Item -LiteralPath $b.FullName -Recurse -Force
}
$exts = @('.ps1','.cmd','.mjs','.json','.md','.vbs','.txt','.cjs')
$pat  = '(?i)dsh|deepseek|ccj|D:\\download|laptop-0fimmv7j|100\.108\.92|43ed48b4'
$falsePos = 'expectedSha|buildSharpLibvips|isValidShape|integrity: sha512'
$hits = @()
foreach ($f in Get-ChildItem -LiteralPath $pkg -Recurse -File) {
  if ($exts -notcontains $f.Extension.ToLower()) { continue }
  $lines = (Get-Content -LiteralPath $f.FullName -Raw -Encoding UTF8) -split "`r?`n"
  for ($i = 0; $i -lt $lines.Count; $i++) {
    if ($lines[$i] -match $pat -and $lines[$i] -notmatch $falsePos) {
      $hits += ('{0}:{1}: {2}' -f $f.FullName.Replace($pkg,''), ($i+1), $lines[$i].Trim())
    }
  }
}
if ($hits.Count -gt 0) {
  Write-Host '  [X] 仍有可能泄露的字样：' -ForegroundColor Red
  $hits | Select-Object -First 20 | ForEach-Object { Write-Host ('    ' + $_) }
  throw '清理不彻底，停止出包'
}
Write-Host '  [OK] dsh / DeepSeek / 本机信息：0 处'
  # 2026-11-20【发布红线】：网页控制台（自用功能）**绝不能**进发布版。
  # 用户决策：DSH/控制台是自用专属；以后可能单独做 agent 类远控产品，届时另立产品线。
  # 这里直接读打包产物里的配置断言，防止"某次打包忘了关"把控制台带出去。
  $relCfgPath = Join-Path $pkg 'product.config.json'
  if (Test-Path -LiteralPath $relCfgPath) {
    $relCfg = Get-Content -LiteralPath $relCfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($relCfg.enableWebConsole -eq $true) {
      throw '发布版红线：product.config.json 里 enableWebConsole=true —— 网页控制台属自用功能，不许进发布版'
    }
    if ($relCfg.runtime -and $relCfg.runtime.webConsolePath) {
      throw '发布版红线：runtime.webConsolePath 非空 —— 发布版不应携带控制台路径'
    }
    Write-Host '  [OK] 网页控制台已关闭（enableWebConsole=false，无 webConsolePath）'
  } else {
    Write-WarnLine '断言跳过：打包产物里没有 product.config.json'
  }

# 双轨断言：发布包里必须是 release 渠道，否则实验接口会被挂出去
$pkgCfg = Join-Path $pkg 'product.config.json'
if (-not (Test-Path -LiteralPath $pkgCfg)) { throw '发布包里没有 product.config.json' }
$pkgTxt = Get-Content -LiteralPath $pkgCfg -Raw -Encoding UTF8
if ($pkgTxt -notmatch '"profile"\s*:\s*"release"') { throw '发布包的 product.config.json 里 profile 不是 release，停止' }
Write-Host '  [OK] profile=release（实验接口不会挂载）'

# 2026-11-14：二进制能力断言（HEVC 曾因用错 ffmpeg 而整条路不可用；侧车误用调试版会大 5MB）
#   ① 发布包的 ffmpeg 必须带 h264_nvenc + hevc_nvenc + ddagrab
#   ② 侧车应是发布构建（去符号）；带符号只告警不阻断
$pkgFfmpeg = Join-Path $pkg 'bin\ffmpeg.exe'
if (-not (Test-Path -LiteralPath $pkgFfmpeg)) { throw '发布包里没有 bin\ffmpeg.exe' }
$encOut = ((& $pkgFfmpeg -hide_banner -encoders 2>&1) -join "`n")
foreach ($need in @('h264_nvenc', 'hevc_nvenc')) {
  if ($encOut -notmatch [regex]::Escape($need)) { throw ('ffmpeg 缺少编码器 ' + $need + '（HEVC/主路会不可用）') }
}
$fltOut = ((& $pkgFfmpeg -hide_banner -filters 2>&1) -join "`n")
if ($fltOut -notmatch 'ddagrab') { throw 'ffmpeg 缺少 ddagrab 抓屏滤镜' }
Write-Host '  [OK] ffmpeg 能力：h264_nvenc + hevc_nvenc + ddagrab'
$pkgSide = Join-Path $pkg 'rtc-h264\rtc-h264.exe'
if (-not (Test-Path -LiteralPath $pkgSide)) { throw '发布包里没有侧车 rtc-h264.exe' }
$goExe = Join-Path $root 'tools\go\bin\go.exe'
if (Test-Path -LiteralPath $goExe) {
  # go tool nm 对"无符号"的二进制会把 "no symbols" 写到 stderr；PS5.1 在 Stop 模式下
  # 会把原生 stderr 当成终止性错误 —— 必须临时切成 Continue，否则整个打包流程会被中断。
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $nmOut = ((& $goExe tool nm $pkgSide 2>&1 | Out-String)) } catch { $nmOut = '' }
  $ErrorActionPreference = $prevEap
  if ($nmOut -match 'no symbols') { Write-Host '  [OK] 侧车为发布构建（已去符号）' }
  else { Write-Host '  [!] 侧车仍带符号表（包会大 ~5MB；建议 -ldflags "-s -w"）' -ForegroundColor Yellow }
} else { Write-Host '  [i] 跳过侧车符号检查：tools\go 不存在' }
Head '8/8 出单文件安装包'
& $ps -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'sfx\build-sfx.ps1') -DistRoot $dist -OutFile $OutFile | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'build-sfx 失败' }

Write-Host ''
Write-Host ('发布版安装包：' + $OutFile) -ForegroundColor Green
$h = (Get-FileHash $OutFile -Algorithm SHA256).Hash
Write-Host ('  ' + [math]::Round((Get-Item $OutFile).Length / 1MB, 1) + ' MB  SHA256 ' + $h)
