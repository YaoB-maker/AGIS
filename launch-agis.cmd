@echo off
setlocal
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch-agis.ps1" %*
set "AGIS_EXIT_CODE=%ERRORLEVEL%"
if not "%AGIS_EXIT_CODE%"=="0" (
  echo.
  echo AGIS launch failed. Review the message above.
  pause
)
exit /b %AGIS_EXIT_CODE%
