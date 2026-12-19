@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Electron is missing. Follow docs\deepseek-harness.md first.
  pause
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE="
start "" "%~dp0node_modules\electron\dist\electron.exe" "." "--user-data-dir=%LOCALAPPDATA%\Opensky-DSH"
