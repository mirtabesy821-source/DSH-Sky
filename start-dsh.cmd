@echo off
setlocal
cd /d "%~dp0"
if not exist "node_modules\electron\dist\electron.exe" (
  echo Electron is missing. Follow docs\deepseek-harness.md first.
  pause
  exit /b 1
)
set "ELECTRON_RUN_AS_NODE="
set "DSH_SKY_DATA=%LOCALAPPDATA%\DSH-Sky"
if not exist "%DSH_SKY_DATA%\" if exist "%LOCALAPPDATA%\Opensky-DSH\" set "DSH_SKY_DATA=%LOCALAPPDATA%\Opensky-DSH"
start "" "%~dp0node_modules\electron\dist\electron.exe" "." "--user-data-dir=%DSH_SKY_DATA%"
