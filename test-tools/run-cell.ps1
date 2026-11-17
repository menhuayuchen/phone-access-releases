# run-cell.ps1 -- one full measurement cell: (optional) kiosk page + metrics + optional image quality
# ASCII only.
# usage:
#   run-cell.ps1 -App ls -Page 'quality-test.html?motion=scroll' -Tag ls-scroll -Sec 15 -Rounds 2 -Shot
#   run-cell.ps1 -App uu -Quality -Tag uu-quality -Page 'quality-lite.html'
param(
  [Parameter(Mandatory = $true)][ValidateSet('ls', 'uu')][string]$App,
  [string]$Page = '',
  [string]$Tag = 'cell',
  [int]$Sec = 15,
  [int]$Rounds = 2,
  [int]$Settle = 12,
  [string]$Note = '',
  [switch]$Shot,
  [switch]$Quality,
  [switch]$NoKiosk
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }
$here = $PSScriptRoot
$runs = [System.IO.Path]::GetFullPath((Join-Path $here '..\.p1-avsync\netlab\runs'))
$log = Join-Path $env:LOCALAPPDATA 'PhoneAccess\screen-server.log'
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass -Force | Out-Null

if ($Page -and -not $NoKiosk) {
  & (Join-Path $here 'kiosk.ps1') -Url ("http://127.0.0.1:8099/" + $Page) | Out-Null
  Write-Host ("# kiosk -> " + $Page)
  Start-Sleep -Seconds $Settle
}

if ($App -eq 'ls') {
  $layer = ((& $adb shell "dumpsys SurfaceFlinger | grep -o 'com.lightscreen.app/com.lightscreen.app.MainActivity#[0-9]*' | head -1") -join '').Trim()
  Write-Host ("# layer: " + $layer)
  & (Join-Path $here 'cell-pro.ps1') -App lightscreen -Pkg com.lightscreen.app `
    -LayerKey 'com.lightscreen.app/com.lightscreen.app.MainActivity#' -ExactLayer $layer `
    -ProcMatch '^(node|nvenc|capture|audio|ffmpeg|supervise)$' -ProcPath 'PhoneAccess' `
    -Sec $Sec -Rounds $Rounds -Tag $Tag -Note $Note -DiagLog $log -Shot:$Shot
} else {
  $layer = ((& $adb shell "dumpsys SurfaceFlinger | grep -o '[0-9a-f]* SurfaceView\[com.netease.uuremote/com.remote.app.ui.activity.ScreenActivity\](BLAST)#[0-9]*' | head -1") -join '').Trim()
  Write-Host ("# layer: " + $layer)
  & (Join-Path $here 'cell-pro.ps1') -App uu -Pkg com.netease.uuremote `
    -LayerKey 'SurfaceView[com.netease.uuremote/com.remote.app.ui.activity.ScreenActivity](BLAST)#' -ExactLayer $layer `
    -ProcMatch '^(GameViewer|GameViewerServer|GameViewerHealthd|GameViewerService)$' `
    -Sec $Sec -Rounds $Rounds -Tag $Tag -Note $Note -Shot:$Shot
}

if ($Quality) {
  $ref = Join-Path $runs ("ref-$Tag.png")
  $test = Join-Path $runs ("test-$Tag.png")
  & (Join-Path $here 'shot-pc.ps1') -Out $ref | Out-Null
  & $adb shell screencap -p /sdcard/qual.png | Out-Null
  & $adb pull /sdcard/qual.png $test 2>&1 | Out-Null
  $json = Join-Path $runs ("quality-$Tag.json")
  $out = python (Join-Path $here 'quality-metrics.py') --ref $ref --test $test --auto --json $json --dump (Join-Path $runs ("dbg-" + $Tag))
  Write-Host ("# quality: " + ($out -join ' '))
}
