@echo off
setlocal
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
  echo Creating project-local Python environment...
  py -3 -m venv .venv
  if errorlevel 1 goto setup_failed
)

echo Installing / checking CAN log decoder dependencies...
".venv\Scripts\python.exe" -m pip install -r bridge-requirements.txt
if errorlevel 1 goto setup_failed

echo Installing optional Windows CANoe COM support...
".venv\Scripts\python.exe" -m pip install pywin32
if errorlevel 1 echo Warning: pywin32 setup failed; offline log decoding can still work, CANoe COM control may be unavailable.

echo Opening the dashboard bridge at http://127.0.0.1:8765
".venv\Scripts\python.exe" -m bridge.app
goto done

:setup_failed
echo Dependency setup failed. Check Python 3 and internet access, then run StartBridge.cmd again.
pause
exit /b 1

:done
endlocal
