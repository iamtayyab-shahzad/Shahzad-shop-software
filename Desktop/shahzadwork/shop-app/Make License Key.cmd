@echo off
title Make License Key
cd /d "%~dp0"
node tools\license-generator\generate.js --ask
echo.
pause
