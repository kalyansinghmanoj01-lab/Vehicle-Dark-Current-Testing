VEHICLE DARK CURRENT ANALYSIS · WINDOWS DESKTOP · V2.5

This folder includes the Windows desktop source and one-click build helper. A prebuilt EXE is not included because this build workspace runs macOS; PyInstaller must produce the Windows binary on Windows.

Build the Windows 10/11 EXE:
1. Install Python 3 from python.org and ensure python.exe is available on PATH.
2. Keep this folder intact and connected to the internet for the first build.
3. Double-click BuildWindows.cmd.
4. The app is created at dist\VehicleDarkCurrentAnalysis.exe.
5. Run the EXE. Microsoft Edge WebView2 Runtime is required.

GitHub Actions build:
1. Create a GitHub repository using the contents of this folder as the repository root (the .github folder must be at the top level).
2. Push to the main branch, or choose Actions → Build Windows desktop app → Run workflow.
3. Download the VehicleDarkCurrentAnalysis-Windows artifact from the completed workflow run and extract the EXE.

The desktop EXE starts its local bridge automatically. CANoe 19 SP4, Vector XL drivers, VN1630/VN1640 and Fluke IR-USB live features require their Windows drivers and hardware. Offline BLF/ASC/MF4 decode does not require live CAN hardware.
