$ErrorActionPreference = 'Continue'
$InstallDir = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { 'C:\phantomx-pool' }
Set-Location $InstallDir
if (Get-Command git -ErrorAction SilentlyContinue) { try { git pull --ff-only } catch {} }
& npm install --omit=dev
& npm --prefix web install
& npm --prefix web run build
if (Get-Command cmake -ErrorAction SilentlyContinue) {
  try { Push-Location (Join-Path $InstallDir 'algorithm\phr-256-yp'); & cmake -S . -B build; & cmake --build build --config Release; Pop-Location } catch { Write-Host "Algorithm helper build failed: $($_.Exception.Message)" -ForegroundColor Yellow }
}
try { & node (Join-Path $InstallDir 'bin\pool.js') restart } catch { Write-Host 'Manual restart required.' -ForegroundColor Yellow }
& node (Join-Path $InstallDir 'bin\pool.js') status
