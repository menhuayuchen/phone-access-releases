# deploy.ps1 —— 部署前的硬闸门（2026-11-18 建立）
#
# 为什么需要它（用户要求"把这个保护程序改聪明一点"之后，我给自己上的锁）：
#   · 我在 page.mjs 的注释里写过反引号，直接截断 String.raw 模板 → **生产服务启动即崩**；
#   · 那次 check-page.mjs 其实报了错，但我只看了输出的最后一行（Select-Object -Last 1），漏了；
#   · 光靠"记得看完整输出"不可靠。这个脚本把检查变成**部署的前置条件**：
#     检查不过 → 文件根本不会进生产，连"手滑复制"的机会都没有。
#
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File release-tools\deploy.ps1 app/page.mjs
#   powershell ... -File release-tools\deploy.ps1 app/screen-server.mjs
#   powershell ... -File release-tools\deploy.ps1 app/page.mjs app/screen-server.mjs -Restart
#
# 退出码：0=已部署；1=检查失败（**没有**复制任何文件）；2=参数错误

param(
  [Parameter(ValueFromRemainingArguments = $true)][string[]]$Files,
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$root = Split-Path -Parent $here
$prod = Join-Path $env:LOCALAPPDATA 'PhoneAccess'
$node = Join-Path $prod 'runtime\node.exe'
if (-not (Test-Path $node)) { $node = 'node' }

# -Restart 会被 ValueFromRemainingArguments 当成文件名抓进来，这里剔掉
$Files = @($Files | Where-Object { $_ -and $_ -notmatch '^-' })
if (-not $Files -or $Files.Count -eq 0) {
  Write-Host '[x] 用法: deploy.ps1 <文件...> [-Restart]'
  exit 2
}

$failed = @()
$checked = @()

foreach ($rel in $Files) {
  $src = if ([IO.Path]::IsPathRooted($rel)) { $rel } else { Join-Path $root $rel }
  if (-not (Test-Path $src)) {
    Write-Host "[x] 找不到文件: $rel"
    $failed += "$rel（不存在）"
    continue
  }
  $name = [IO.Path]::GetFileName($src)
  $ext = [IO.Path]::GetExtension($src).ToLower()
  Write-Host ''
  Write-Host "── 检查 $name ──"

  if ($ext -eq '.mjs' -or $ext -eq '.js' -or $ext -eq '.cjs') {
    # page.mjs 必须先过"模板完整性"（反引号 / ${} 会截断整页），这是 2026-11-18 把服务搞挂的根因
    if ($name -eq 'page.mjs') {
      $out = & $node (Join-Path $here 'check-page.mjs') $src 2>&1 | Out-String
      Write-Host $out.TrimEnd()
      if ($LASTEXITCODE -ne 0 -or $out -match '\[FAIL\]') { $failed += "$name（模板/语法检查未通过）"; continue }
    } else {
      $out = & $node --check $src 2>&1 | Out-String
      if ($LASTEXITCODE -ne 0) { Write-Host $out.TrimEnd(); $failed += "$name（语法错误）"; continue }
      Write-Host '[OK] 语法通过'
    }
    # 页面内嵌 <script> 也要单独查（外层 --check 看不到模板里的脚本）
    if ($name -eq 'page.mjs') {
      $out2 = & $node (Join-Path $root 'app\check-page-js.mjs') $src 2>&1 | Out-String
      if ($LASTEXITCODE -ne 0) { Write-Host $out2.TrimEnd(); $failed += "$name（内嵌 script 语法错误）"; continue }
      Write-Host '[OK] 内嵌 <script> 语法通过'
    }
  } elseif ($ext -eq '.ps1') {
    # .ps1 两个硬要求：语法能解析 + UTF-8 with BOM（PS 5.1 读无 BOM 中文会乱码/报错）
    $parseErr = $null
    $null = [System.Management.Automation.PSParser]::Tokenize((Get-Content $src -Raw -Encoding UTF8), [ref]$parseErr)
    if ($parseErr -and $parseErr.Count -gt 0) {
      $parseErr | Select-Object -First 3 | ForEach-Object { Write-Host "  行 $($_.Token.StartLine): $($_.Message)" }
      $failed += "$name（PowerShell 语法错误）"; continue
    }
    Write-Host '[OK] PowerShell 语法通过'
    $b = [IO.File]::ReadAllBytes($src)
    if (-not ($b.Length -ge 3 -and $b[0] -eq 0xEF -and $b[1] -eq 0xBB -and $b[2] -eq 0xBF)) {
      Write-Host '  [修] 缺 UTF-8 BOM，已补上（PS 5.1 需要）'
      $txt = [IO.File]::ReadAllText($src, [Text.Encoding]::UTF8)
      [IO.File]::WriteAllText($src, $txt, (New-Object System.Text.UTF8Encoding($true)))
    }
    Write-Host '[OK] UTF-8 BOM 正常'
  } elseif ($ext -eq '.json') {
    try { $null = Get-Content $src -Raw -Encoding UTF8 | ConvertFrom-Json; Write-Host '[OK] JSON 可解析' }
    catch { $failed += "$name（JSON 解析失败: $($_.Exception.Message)）"; continue }
    $b = [IO.File]::ReadAllBytes($src)
    if ($b.Length -ge 3 -and $b[0] -eq 0xEF) { Write-Host '  [警告] JSON 带 BOM，Node 读它可能报错' }
  } else {
    Write-Host '  [跳过] 未知类型，只复制不做检查'
  }
  $checked += , @($src, $name)
}

if ($failed.Count -gt 0) {
  Write-Host ''
  Write-Host '══════════════════════════════════════════' -ForegroundColor Red
  Write-Host '  [拒绝部署] 以下文件没通过检查，生产**一个字节都没动**：' -ForegroundColor Red
  $failed | ForEach-Object { Write-Host "    · $_" -ForegroundColor Red }
  Write-Host '══════════════════════════════════════════' -ForegroundColor Red
  exit 1
}

# ── 2026-11-21【混版本防护】：部署到"发布版安装出来的生产目录"时，自动套用 scrub 的改名表 ──
# 事故还原（2026-11-21 凌晨）：为了修 GDI 兜底，我用本脚本把**仓库里的 screen-server.mjs**
# （未 scrub，用 dsh-audio）部署到了发布版生产目录（启动脚本用 pa-audio）→ 两端名字不一致
# → 服务端永远连不上音频管道（ENOENT）→ 手机完全没声音，而画面/输入一切正常（静默故障）。
# 现在：目标是发布版时，文本文件在复制前逐条套用 scrub.ps1 里的 AddPair 改名表；
# 这样开发版源码也能安全热更新到发布版目录，永远不需要手工同步名字。
# 判断依据不能用 product.config.json 的 profile —— 实测这台机器就是"配置 selfuse + 文件 release"
# （旧配置跨版本保留、文件被 1.0.27 覆盖），按 profile 判断会漏掉，正好造成事故。
# 改成看**目标目录里文件实际的命名**：启动脚本/服务端用了 pa-* 就说明这套文件是脱敏过的。
$targetScrubbed = $false
try {
  $ss = Join-Path $prod 'start-screen.ps1'
  if (Test-Path -LiteralPath $ss) {
    $sst = [IO.File]::ReadAllText($ss, [Text.Encoding]::UTF8)
    if ($sst -match 'pa-audio|pa-screen-frames') { $targetScrubbed = $true }
  }
  if (-not $targetScrubbed) {
    $cand = Join-Path $prod 'screen-server.mjs'
    if (Test-Path -LiteralPath $cand) {
      $cst = [IO.File]::ReadAllText($cand, [Text.Encoding]::UTF8)
      if ($cst -match "pipeName:\s*'pa-") { $targetScrubbed = $true }
    }
  }
} catch { }
$renamePairs = @()
if ($targetScrubbed) {
  $scrubFile = Join-Path $here 'scrub.ps1'
  if (Test-Path -LiteralPath $scrubFile) {
    $st = [IO.File]::ReadAllText($scrubFile, [Text.Encoding]::UTF8)
    foreach ($m in [regex]::Matches($st, "AddPair\s+'([^']+)'\s+'([^']+)'")) {
      $renamePairs += , @($m.Groups[1].Value, $m.Groups[2].Value)
    }
  }
  Write-Host ('  [目标=脱敏命名] 将套用 ' + $renamePairs.Count + ' 条 scrub 改名规则，保证两端名字一致')
}

# ── 全部通过才复制 ──
Write-Host ''
foreach ($pair in $checked) {
  $src = $pair[0]; $name = $pair[1]
  $dst = Join-Path $prod $name
  $textExt = @('.ps1', '.mjs', '.cmd', '.json', '.vbs', '.md', '.txt', '.cjs')
  if ($renamePairs.Count -gt 0 -and ($textExt -contains ([IO.Path]::GetExtension($name).ToLower()))) {
    # 文本文件：先套用改名表，再写目标（保留原 BOM 语义）
    $raw = [IO.File]::ReadAllBytes($src)
    $hasBom = ($raw.Length -ge 3 -and $raw[0] -eq 0xEF)
    $txt = [Text.Encoding]::UTF8.GetString($raw)
    if ($hasBom -and $txt.Length -gt 0 -and $txt[0] -eq [char]0xFEFF) { $txt = $txt.Substring(1) }
    $hits = 0
    foreach ($rp in $renamePairs) { if ($txt.Contains($rp[0])) { $hits += ([regex]::Matches($txt, [regex]::Escape($rp[0]))).Count; $txt = $txt.Replace($rp[0], $rp[1]) } }
    # 残余兜底：scrub2/scrub3 还会把剩下的 dsh- 前缀统一改成 web-（发布包实测是
    # 'web-screen-h264s2-'，而这条规则不在 scrub.ps1 的 AddPair 表里）。这些管道名只在
    # 本文件内自洽（生产端和消费端都在同一个文件），所以统一改不会造成两端不一致。
    if ($txt.Contains('dsh-')) {
      $hits += ([regex]::Matches($txt, 'dsh-')).Count
      $txt = $txt.Replace('dsh-', 'web-')
    }
    [IO.File]::WriteAllText($dst, $txt, (New-Object Text.UTF8Encoding($hasBom)))
    if ($hits -gt 0) { Write-Host ("  [已部署] $name（按发布版改名 $hits 处）") } else { Write-Host "  [已部署] $name" }
  } else {
    Copy-Item $src $dst -Force
    Write-Host "  [已部署] $name"
  }
}

if ($Restart) {
  Write-Host ''
  Write-Host '── 重启 screen-server ──'
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
    Where-Object { $_.CommandLine -match 'screen-server' } |
    ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force -ErrorAction Stop; Write-Host "  已停 pid=$($_.ProcessId)" } catch { } }
  $ok = $false
  for ($i = 0; $i -lt 15; $i++) {
    Start-Sleep -Seconds 2
    try {
      $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8660/health' -TimeoutSec 2 -UseBasicParsing
      if ($r.StatusCode -eq 200) { Write-Host '  服务已恢复'; $ok = $true; break }
    } catch { }
  }
  if (-not $ok) { Write-Host '  [!] 服务 30 秒内没起来，去看 screen-server.log'; exit 1 }
}

Write-Host ''
Write-Host '  ✅ 部署完成'
exit 0
