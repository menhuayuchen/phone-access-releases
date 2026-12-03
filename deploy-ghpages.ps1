# 把 site/ 发布到 GitHub Pages（gh-pages 分支）
#
# 站点地址：https://menhuayuchen.github.io/phone-access-releases/
#   首页        -> site/index.html
#   产品页      -> site/light-screen/index.html   -> /light-screen/
#   关于/授权   -> site/about/index.html          -> /about/
#   视频        -> gh-pages 上的 videos/（本脚本不改它，只保留）
#
# 为什么用临时 worktree：gh-pages 分支里还有 videos/（几十 MB，只存在于该分支），
# 直接在 master 上改再强推会把这些视频冲掉。
#
# 用法：
#   powershell -ExecutionPolicy Bypass -File site\deploy-ghpages.ps1            # 预览（只准备，不推）
#   powershell -ExecutionPolicy Bypass -File site\deploy-ghpages.ps1 -Push      # 真正推送
param(
  [switch]$Push,
  [string]$Branch = 'gh-pages',
  [string]$Remote = ''
)

$ErrorActionPreference = 'Stop'
# 2026-11-13：本机远端叫 pub（不是 origin），自动挑一个能用的；否则 push 永远失败却报成功
if (-not $Remote) { $r1 = ''; try { $r1 = (& git remote get-url pub 2>$null) } catch { }; if ($r1) { $Remote = 'pub' } else { $Remote = 'origin' } }
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$siteDir = Join-Path $root 'site'
if (-not (Test-Path (Join-Path $siteDir 'index.html'))) { throw "找不到 $siteDir\index.html" }

# 临时 worktree（放在系统临时目录，避免污染仓库）
$tmp = Join-Path $env:TEMP ('pa-pages-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
Write-Host "[i] 准备 gh-pages 工作区：$tmp" -ForegroundColor Cyan
Push-Location $root
try {
  # 远端已有该分支就检出，没有就新建孤儿分支
  # 2026-11-28：PS 5.1 在 Stop 模式下会把 git 的原生 stderr（"From https://…"）当成终止错误，
  # 于是 fetch 永远"失败"、整个部署直接中断。临时切 Continue（和 build-release 里 go tool nm 同一个坑）。
  $prevEap = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { git fetch $Remote $Branch 2>$null | Out-Null } catch { }
  $ErrorActionPreference = $prevEap
  $hasRemote = $LASTEXITCODE -eq 0
  if ($hasRemote) {
    git worktree add --force $tmp "$Remote/$Branch" | Out-Null
  } else {
    git worktree add --force --detach $tmp | Out-Null
    Push-Location $tmp
    git checkout --orphan $Branch | Out-Null
    Pop-Location
  }
  Write-Host "[i] 工作区就绪（保留 videos/ 等 gh-pages 上已有的内容）" -ForegroundColor Cyan

  # 只覆盖站点文件，不动 videos/
  Copy-Item (Join-Path $siteDir 'index.html') $tmp -Force
  Copy-Item (Join-Path $siteDir 'theme.css') $tmp -Force
  Copy-Item (Join-Path $siteDir 'og.png') $tmp -Force
  Copy-Item (Join-Path $siteDir 'assets') $tmp -Recurse -Force
  foreach ($sub in @('light-screen', 'about', 'versions', 'android')) {
    $dst = Join-Path $tmp $sub
    New-Item -ItemType Directory -Path $dst -Force | Out-Null
    Copy-Item (Join-Path $siteDir "$sub\*") $dst -Recurse -Force
  }
  # 根目录也放一份协议，方便直接访问 /LICENSE.txt
  $lic = Join-Path $root 'LICENSE'
  if (Test-Path $lic) { Copy-Item $lic (Join-Path $tmp 'LICENSE.txt') -Force }

  Push-Location $tmp
  git add -A
  $status = git status --porcelain
  if (-not $status) {
    Write-Host "[i] 站点内容没有变化，无需提交" -ForegroundColor Yellow
  } else {
    $msg = "site: 轻器/轻屏 站点改版 ($(Get-Date -Format 'yyyy-MM-dd HH:mm'))"
    git -c user.name='qingqi-site' -c user.email='qingqi@local' commit -q -m $msg
    Write-Host "[✓] 已提交：$msg" -ForegroundColor Green
    if ($Push) {
      $prevEap2 = $ErrorActionPreference
      $ErrorActionPreference = 'Continue'
      try { git push $Remote "HEAD:$Branch" } catch { }
      $pushCode = $LASTEXITCODE
      $ErrorActionPreference = $prevEap2
      if ($pushCode -ne 0) { throw ('git push 失败：' + $Remote + '/' + $Branch + '（检查远端名与凭据）') }
      Write-Host "[✓] 已推送到 $Remote/$Branch（GitHub Pages 会在 1-2 分钟内更新）" -ForegroundColor Green
      Write-Host "    站点：https://menhuayuchen.github.io/phone-access-releases/" -ForegroundColor Cyan
    } else {
      Write-Host "[i] 预览模式：没有推送。确认没问题后加 -Push 再跑一次。" -ForegroundColor Yellow
    }
  }
  Pop-Location
} finally {
  Push-Location $root
  try { & git worktree remove --force $tmp 2>$null | Out-Null } catch { }
  try { & git worktree prune 2>$null | Out-Null } catch { }
  if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }
  Pop-Location
}
