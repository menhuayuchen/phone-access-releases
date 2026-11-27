@echo off
rem LightScreen diagnostic bundle: collects links (masked) + status + logs to Desktop.
rem ASCII ONLY. Do NOT forward %* to the ps1.
setlocal
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0collect-diag.ps1"
if /i not "%~1"=="--no-pause" pause
endlocal