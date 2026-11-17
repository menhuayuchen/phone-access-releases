# switch-app.ps1 -- bring exactly one product to the foreground on the tablet
#   -App ls  : light-screen (com.lightscreen.app) - the WebView production app
#   -App uu  : UU remote (com.netease.uuremote) - walks the UI into the remote desktop
# ASCII only. Prints what it did; exits non-zero when the target is not actually foreground.
param(
  [Parameter(Mandatory = $true)][ValidateSet('ls', 'uu')][string]$App,
  [int]$WaitSec = 10
)
$ErrorActionPreference = 'SilentlyContinue'
$adb = if ($env:PA_ADB) { $env:PA_ADB } else { 'D:\android-toolchain\sdk\platform-tools\adb.exe' }

function Get-TopActivity {
  $o = (& $adb shell "dumpsys activity activities | grep -E 'topResumedActivity'") -join ' '
  $m = [regex]::Match($o, '(topResumedActivity=\S+\s+\S+\s+u0\s+)([^/\s]+)/(\S+)')
  if ($m.Success) { return ($m.Groups[2].Value + '/' + $m.Groups[3].Value) }
  return $o.Trim()
}
function Tap-Text($text) {
  & $adb shell uiautomator dump /sdcard/ui.xml | Out-Null
  $xml = (& $adb shell cat /sdcard/ui.xml) -join ''
  $nodes = [regex]::Matches($xml, '<node [^>]*text="([^"]*)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"')
  foreach ($n in $nodes) {
    if ($n.Groups[1].Value -eq $text) {
      $cx = [int](([int]$n.Groups[2].Value + [int]$n.Groups[4].Value) / 2)
      $cy = [int](([int]$n.Groups[3].Value + [int]$n.Groups[5].Value) / 2)
      & $adb shell input tap $cx $cy
      Write-Host ("# tapped '{0}' at {1},{2}" -f $text, $cx, $cy)
      return $true
    }
  }
  return $false
}

& $adb shell svc power stayon true | Out-Null
& $adb shell input keyevent KEYCODE_WAKEUP | Out-Null

if ($App -eq 'ls') {
  & $adb shell am force-stop com.netease.uuremote | Out-Null
  Start-Sleep -Milliseconds 800
  & $adb shell am start -n com.lightscreen.app/.MainActivity | Out-Null
  Start-Sleep -Seconds $WaitSec
  $top = Get-TopActivity
  Write-Host ("# foreground: " + $top)
  if ($top -notlike 'com.lightscreen.app*') { Write-Host '# ERROR: lightscreen not foreground'; exit 1 }
  exit 0
}

if ($App -eq 'uu') {
  & $adb shell am force-stop com.lightscreen.app | Out-Null
  Start-Sleep -Milliseconds 800
  for ($k = 0; $k -lt 4; $k++) {
    $top = Get-TopActivity
    if ($top -like 'com.netease.uuremote/com.remote.app.ui.activity.ScreenActivity*') { break }
    if ($top -notlike 'com.netease.uuremote*') {
      & $adb shell monkey -p com.netease.uuremote -c android.intent.category.LAUNCHER 1 | Out-Null
      Start-Sleep -Seconds 5
    }
    # device list -> open the first online card
    & $adb shell uiautomator dump /sdcard/ui.xml | Out-Null
    $xml = (& $adb shell cat /sdcard/ui.xml) -join ''
    if ($xml -match '进入桌面') {
      if (-not (Tap-Text '进入桌面')) { Write-Host '# ERROR: cannot tap 进入桌面'; exit 1 }
      Start-Sleep -Seconds 8
    } elseif ($xml -match '可控设备' -or $xml -match '在线设备') {
      $m = [regex]::Match($xml, '<node [^>]*text="(LAPTOP-[^"]+|DESKTOP-[^"]+)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"')
      if ($m.Success) {
        $cx = [int](([int]$m.Groups[2].Value + [int]$m.Groups[4].Value) / 2)
        $cy = [int](([int]$m.Groups[3].Value + [int]$m.Groups[5].Value) / 2)
        & $adb shell input tap $cx ($cy + 60) | Out-Null
        Write-Host ("# tapped device card at {0},{1}" -f $cx, ($cy + 60))
        Start-Sleep -Seconds 4
      } else { Write-Host '# WARN: no device card found' }
    } else {
      Start-Sleep -Seconds 3
    }
  }
  $top = Get-TopActivity
  Write-Host ("# foreground: " + $top)
  if ($top -notlike 'com.netease.uuremote/com.remote.app.ui.activity.ScreenActivity*') {
    Write-Host '# ERROR: UU ScreenActivity not foreground'; exit 1
  }
  exit 0
}
