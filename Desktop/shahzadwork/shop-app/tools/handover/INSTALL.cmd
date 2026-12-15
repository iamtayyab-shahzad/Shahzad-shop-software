@echo off
title Install Shop Manager
if not exist "%~dp0files\install.ps1" (
  echo Open the folder first, then run INSTALL from inside it.
  echo If this is a ZIP file: right-click it and choose "Extract All".
  pause
  exit /b 1
)
"%SystemRoot%\System32\reg.exe" query "HKLM\SYSTEM\CurrentControlSet\Control\CI\Policy" /v VerifiedAndReputablePolicyState 2>nul | "%SystemRoot%\System32\find.exe" "0x1" >nul
if not errorlevel 1 (
  echo NOTE: "Smart App Control" is ON in this Windows. It may block this program.
  echo See "If Windows blocks the program" in the setup steps.
  echo.
)
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0files\install.ps1"
echo.
pause
