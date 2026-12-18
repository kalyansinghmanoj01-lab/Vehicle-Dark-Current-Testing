$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
$Venv = Join-Path $Root ".build-venv"
$Python = Join-Path $Venv "Scripts\python.exe"

if (-not (Test-Path $Python)) {
  python -m venv $Venv
  if ($LASTEXITCODE -ne 0) { throw "Could not create the build environment. Install Python 3 and try again." }
}

function Invoke-BuildPython([string[]]$Arguments) {
  & $Python @Arguments
  if ($LASTEXITCODE -ne 0) { throw "Build command failed: python $($Arguments -join ' ')" }
}

Invoke-BuildPython @("-m", "pip", "install", "--upgrade", "pip")
Invoke-BuildPython @("-m", "pip", "install", "-r", (Join-Path $Root "requirements.txt"))
Invoke-BuildPython @("-m", "pip", "install", "pywin32")

$PyInstallerArgs = @(
  "-m", "PyInstaller", "--clean", "--noconfirm", "--onefile", "--windowed",
  "--name", "VehicleDarkCurrentAnalysis",
  "--paths", $Root,
  "--collect-all", "webview",
  "--hidden-import", "webview.platforms.edgechromium",
  "--hidden-import", "win32com.client",
  "--hidden-import", "pythoncom",
  "--add-data", "$(Join-Path $Root 'index.html');app",
  "--add-data", "$(Join-Path $Root 'v2.js');app",
  "--add-data", "$(Join-Path $Root 'v2.css');app",
  "--add-data", "$(Join-Path $Root 'pptx.js');app",
  "--add-data", "$(Join-Path $Root 'demo_vehicle.dbc');app",
  "--add-data", "$(Join-Path $Root 'demo_trace.csv');app",
  "--add-data", "$(Join-Path $Root 'bridge');bridge",
  (Join-Path $Root "desktop\desktop.py")
)
Invoke-BuildPython -Arguments $PyInstallerArgs

$Exe = Join-Path $Root "dist\VehicleDarkCurrentAnalysis.exe"
if (-not (Test-Path $Exe)) { throw "PyInstaller completed without producing $Exe" }
Write-Host "Windows desktop application created: $Exe" -ForegroundColor Green
