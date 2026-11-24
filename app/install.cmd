@echo off
setlocal
rem ============================================================
rem Phone Access install - customer double-click entry.
rem
rem ASCII ONLY on purpose. cmd.exe inherits the console code page
rem and re-reads this file line by line, so a non-ASCII byte here
rem can be split into commands (it breaks even a "rem" comment).
rem Never add a code-page switch here either: cmd.exe reads this file
rem line by line, so switching the page garbles everything below it.
rem Chinese text belongs in the FILE NAME, never in this file.
rem
rem Exit codes: 0 = installed, 2 = dry run finished, 3 = install
rem failed (the ps1 already paused and saved a report), 4 = the
rem user said No to the UAC prompt (nothing was changed),
rem 9 = install.ps1 is not next to this file (nothing was run).
rem ============================================================
title Phone Access Installer
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS%" set "PS=powershell.exe"

rem 2026-11-20: check install.ps1 BEFORE calling PowerShell.
rem Why: if this .cmd was double-clicked from inside a ZIP/archive window,
rem or only part of the folder was copied, the ps1 is simply not there.
rem PowerShell then prints "The argument ... does not exist", returns
rem -196608 and the customer sees one line of English (real report
rem 2026-11-20). Now we stop first, write one line to a log, and show a
rem Chinese hint. The hint is base64 so this file can stay pure ASCII.
rem NOTE: the release build scans shipped text for seller/identity markers and
rem stops the build on a hit. If you change the base64 hint, regenerate it and
rem do one dry release build before shipping.
if not exist "%~dp0install.ps1" goto :noloader

"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
set "RC=%ERRORLEVEL%"
if "%RC%"=="0" goto :done
if "%RC%"=="2" goto :done
if "%RC%"=="3" goto :done
if "%RC%"=="4" goto :done
rem The ps1 never got to show anything (missing file / blocked by policy).
echo.
echo [Installer stopped unexpectedly - exit code %RC%]
echo.
echo   If there is NO Chinese step text above this line, Windows never ran the
echo   install script at all. That is almost always antivirus or group policy
echo   blocking PowerShell scripts. Fix: turn off real-time protection for this
echo   folder (or add an exclusion), then run this file again as administrator.
echo.
echo   If Chinese steps DID appear and the last one says "install failed"
echo   (the word is printed by install.ps1), the exact error and line number
echo   are right below it - that is the part the seller needs.
echo.
echo Please take a photo of this window and send it to the seller.
>> "%TEMP%\lightscreen-install.log" echo [%DATE% %TIME%] install.cmd: unexpected exit %RC%, dir=%~dp0
pause
:done
rem endlocal would reset ERRORLEVEL to 0, so expand RC first and exit explicitly.
endlocal & exit /b %RC%

:noloader
echo.
echo [x] install.ps1 is missing next to this file.
echo     Do not run this .cmd from inside a ZIP / archive window.
echo     Extract the whole package to a folder first, then run it again.
echo.
>> "%TEMP%\lightscreen-install.log" echo [%DATE% %TIME%] install.cmd: install.ps1 missing, dir=%~dp0
"%PS%" -NoLogo -NoProfile -ExecutionPolicy Bypass -EncodedCommand dAByAHkAIAB7ACAAJABIAG8AcwB0AC4AVQBJAC4AUgBhAHcAVQBJAC4AVwBpAG4AZABvAHcAVABpAHQAbABlACAAPQAgACcAe49PXCAAtwAgAIlbxYgnACAAfQAgAGMAYQB0AGMAaAAgAHsAIAB9AAoAVwByAGkAdABlAC0ASABvAHMAdAAgACcAJwAKAFcAcgBpAHQAZQAtAEgAbwBzAHQAIAAnACAAIABbAKFsfmIwUolbxYgagSxnIABpAG4AcwB0AGEAbABsAC4AcABzADEAXQAnACAALQBGAG8AcgBlAGcAcgBvAHUAbgBkAEMAbwBsAG8AcgAgAFkAZQBsAGwAbwB3AAoAVwByAGkAdABlAC0ASABvAHMAdAAgACcAJwAKAFcAcgBpAHQAZQAtAEgAbwBzAHQAIAAnACAAIADZjypOIABjAG0AZAAgAOpTL2ZlUeNTDP8fd2Nrcl47bYR2IABpAG4AcwB0AGEAbABsAC4AcABzADEAIADFX3uYjFSDWyhXDFQATipOh2X2TjlZzJECMCcACgBXAHIAaQB0AGUALQBIAG8AcwB0ACAAJwAgACAA+lGwc9mPKk47dWKXDP8akDheL2Ya/yhXi1MpfwVTLwCJW8WIBVOEdpd641PMkfR2pWPMU/tRhk6DWwz/FmIFgOpTDVk2UoZOAE7okAZSh2X2TgIwJwAKAFcAcgBpAHQAZQAtAEgAbwBzAHQAIAAnACcACgBXAHIAaQB0AGUALQBIAG8AcwB0ACAAJwAgACAAY2tueFpQ1Wwa/4piiVvFiAVTdGUqTuOJi1MwUodl9k45WQz/jVHbj+OJi1P6UWVnhHaHZfZOOVnMU/tRDDCJW8WIe49PXC4AYwBtAGQADTACMCcAIAAtAEYAbwByAGUAZwByAG8AdQBuAGQAQwBvAGwAbwByACAARwByAGUAZQBuAAoAVwByAGkAdABlAC0ASABvAHMAdAAgACcAJwAKAFcAcgBpAHQAZQAtAEgAbwBzAHQAIAAnACAAIAAJY/tOD2EulXNR7ZUI/zEAMgAwACAA0nkOVOqBqFJzUe2VCf8CMCcACgB0AHIAeQAgAHsACgAgACAAJABkAGUAYQBkAGwAaQBuAGUAIAA9ACAAKABHAGUAdAAtAEQAYQB0AGUAKQAuAEEAZABkAFMAZQBjAG8AbgBkAHMAKAAxADIAMAApAAoAIAAgAHcAaABpAGwAZQAgACgAKABHAGUAdAAtAEQAYQB0AGUAKQAgAC0AbAB0ACAAJABkAGUAYQBkAGwAaQBuAGUAKQAgAHsACgAgACAAIAAgAGkAZgAgACgAWwBDAG8AbgBzAG8AbABlAF0AOgA6AEsAZQB5AEEAdgBhAGkAbABhAGIAbABlACkAIAB7ACAAJABuAHUAbABsACAAPQAgAFsAQwBvAG4AcwBvAGwAZQBdADoAOgBSAGUAYQBkAEsAZQB5ACgAJAB0AHIAdQBlACkAOwAgAGIAcgBlAGEAawAgAH0ACgAgACAAIAAgAFMAdABhAHIAdAAtAFMAbABlAGUAcAAgAC0ATQBpAGwAbABpAHMAZQBjAG8AbgBkAHMAIAAyADAAMAAKACAAIAB9AAoAfQAgAGMAYQB0AGMAaAAgAHsAIAB9AA==
exit /b 9
