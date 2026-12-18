@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0build_windows.ps1"
if errorlevel 1 (
  echo.
  echo Windows build failed. See the error above.
  pause
  exit /b 1
)
echo.
echo Build complete: dist\VehicleDarkCurrentAnalysis.exe
pause
endlocal
