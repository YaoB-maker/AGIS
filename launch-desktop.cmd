@echo off
setlocal
set "AGIS_DESKTOP=%~dp0dist-desktop\AGIS-0.1.0-win-x64-portable.exe"
if not exist "%AGIS_DESKTOP%" (
  echo AGIS desktop package was not found. Run npm run desktop:build first.
  pause
  exit /b 1
)
start "AGIS" "%AGIS_DESKTOP%" "--agis-workspace=%~dp0."
