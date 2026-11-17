# kiosk.ps1 -- start/stop a dedicated full-screen Chrome kiosk for comparison tests
# ASCII only. Only kills Chrome processes whose command line contains the pa-kiosk dir.
# usage:
#   pwsh kiosk.ps1 -Url 'http://127.0.0.1:8099/quality-test.html?motion=scroll'
#   pwsh kiosk.ps1 -Stop
param(
  [string]$Url = '',
  [switch]$Stop,
  [string]$Chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
)
$ErrorActionPreference = 'SilentlyContinue'
$kioskRoot = Join-Path $env:TEMP 'pa-kiosk'
New-Item -ItemType Directory -Force -Path $kioskRoot | Out-Null

function Stop-Kiosk {
  $procs = Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
    Where-Object { $_.CommandLine -and $_.CommandLine.Contains('pa-kiosk') }
  foreach ($p in $procs) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 600
  return $procs.Count
}

if ($Stop -or -not $Url) {
  $n = Stop-Kiosk
  Write-Host ("# kiosk stopped ({0} chrome procs)" -f $n)
  return
}

Stop-Kiosk | Out-Null
$ud = Join-Path $kioskRoot ('ud-' + (Get-Random))
Start-Process $Chrome -ArgumentList @(
  '--kiosk', '--new-window', '--no-first-run', '--no-default-browser-check',
  '--disable-features=Translate', '--autoplay-policy=no-user-gesture-required',
  ("--user-data-dir=$ud"),
  $Url
)
Start-Sleep -Seconds 3
Write-Host ("# kiosk started: {0}" -f $Url)
