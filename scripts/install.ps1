# PhantomX Pool Installer (Windows)
# Run PowerShell as Administrator:
#   Set-ExecutionPolicy -Scope Process Bypass
#   .\scripts\install.ps1

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
$InstallDir = if ($env:INSTALL_DIR) { $env:INSTALL_DIR } else { 'C:\phantomx-pool' }
$ServiceName = 'phantomx-pool'

function Write-Step($n,$t){ Write-Host "[${n}/13] $t" -ForegroundColor Cyan }
Write-Host '== PhantomX Pool Installer (Windows) ==' -ForegroundColor Green

# 1) Windows version
Write-Step 1 'Checking Windows version'
$os = Get-CimInstance Win32_OperatingSystem
Write-Host "OS: $($os.Caption) $($os.Version)"

# 2) Check Node.js
Write-Step 2 'Checking Node.js/npm'
$node = Get-Command node -ErrorAction SilentlyContinue
$npm = Get-Command npm -ErrorAction SilentlyContinue
if (-not $node -or -not $npm) {
  Write-Host 'ERROR: Node.js (>=18) and npm are required. Install from https://nodejs.org/ and run the installer again.' -ForegroundColor Red
  exit 1
}
$nv = (& node -v)
Write-Host "Node: $nv npm: $(& npm -v)"
if ([int]($nv -replace '^v(\d+).*','$1') -lt 18) { Write-Host 'ERROR: Node.js >= 18 is required.' -ForegroundColor Red; exit 1 }

# 3) Check build tools (cmake)
Write-Step 3 'Checking compiler/CMake (for the algorithm helper)'
$cmake = Get-Command cmake -ErrorAction SilentlyContinue
if (-not $cmake) { Write-Host 'Warning: cmake not found. The PHR-256-YP hashing helper cannot be built automatically. Install Visual Studio Build Tools + CMake, then run npm run build:algo.' -ForegroundColor Yellow }

# 4) Copy files
Write-Step 4 "Copying files to $InstallDir"
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
# robocopy for reliable copy
$rcArgs = @($Root, $InstallDir, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/XD', 'node_modules', 'build', '.git')
& robocopy @rcArgs | Out-Null
if ($LASTEXITCODE -ge 8) { throw "Copy failed (robocopy code $LASTEXITCODE)" }

# 5) npm install
Write-Step 5 'npm install'
Push-Location $InstallDir
try { & npm install --omit=dev } catch { Write-Host "Warning: npm install failed: $($_.Exception.Message)" -ForegroundColor Yellow }
try { & npm --prefix web install; & npm --prefix web run build } catch { throw "Failed to install/build the web application on port 3000: $($_.Exception.Message)" }

# 6) Build algorithm helper
Write-Step 6 'Build algorithm helper (PHR-256-YP)'
if ($cmake) {
  try {
    Push-Location (Join-Path $InstallDir 'algorithm\phr-256-yp')
    & cmake -S . -B build
    & cmake --build build --config Release
    Pop-Location
  } catch {
    Write-Host "Warning: helper build failed: $($_.Exception.Message)" -ForegroundColor Yellow
  }
} else {
  Write-Host 'Skipping helper build (cmake not found).' -ForegroundColor Yellow
}

# 7) Data & config
Write-Step 7 'Preparing data directories and configuration'
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir 'data\database'), (Join-Path $InstallDir 'data\logs') | Out-Null
if (-not (Test-Path (Join-Path $InstallDir '.env'))) { Copy-Item (Join-Path $InstallDir '.env.example') (Join-Path $InstallDir '.env') -ErrorAction SilentlyContinue }

# 8) PATH / pool command wrapper
Write-Step 8 'Preparing the pool command'
$bin = Join-Path $InstallDir 'bin'
$machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
if ($machinePath -notlike "*${bin}*") {
  [Environment]::SetEnvironmentVariable('Path', $machinePath + ';' + $bin, 'Machine')
  $env:Path += ";$bin"
  Write-Host "Added to PATH: $bin"
}

# 9) Windows Service (WinSW if available or sc/nssm guidance)
Write-Step 9 'Preparing the Windows Service'
$svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
$winsw = Join-Path $InstallDir 'service\winsw.exe'
$winswXml = Join-Path $InstallDir 'service\phantomx-pool.xml'
if (Test-Path $winsw) {
  try {
    if ($svc) { & $winsw stop; & $winsw uninstall }
    & $winsw install
  } catch { Write-Host "Warning: WinSW service installation failed: $($_.Exception.Message)" -ForegroundColor Yellow }
} else {
  Write-Host "WinSW (winsw.exe) not found in service/. The Windows Service has not been installed automatically." -ForegroundColor Yellow
  Write-Host "Option: download WinSW, place it as service\winsw.exe, adjust service\phantomx-pool.xml, then run: service\winsw.exe install" -ForegroundColor Yellow
  Write-Host "Or run manually: pool start" -ForegroundColor Yellow
}

# 10) Firewall hint (do not auto-open broadly)
Write-Step 10 'Firewall note'
Write-Host 'If needed, explicitly open the Stratum/Dashboard ports in Windows Firewall. Do not expose the node RPC to the internet.'

# 11) Start
Write-Step 11 'Starting the service/process'
if (Test-Path $winsw) {
  try { & $winsw start } catch { Write-Host "Warning: failed to start service: $($_.Exception.Message)" -ForegroundColor Yellow }
} else {
  Write-Host 'Starting the pool in the background (without Windows Service)...'
  try { & node (Join-Path $InstallDir 'bin\pool.js') start } catch { Write-Host "Warning: failed to start: $($_.Exception.Message)" -ForegroundColor Yellow }
}

# 12) Health checks
Write-Step 12 'Health checks'
Start-Sleep -Seconds 2
try { & node (Join-Path $InstallDir 'bin\pool.js') status } catch { Write-Host "Status: $($_.Exception.Message)" }

# 13) Done
Write-Step 13 'Done'
Write-Host "Installation complete at $InstallDir" -ForegroundColor Green
Write-Host 'Next steps:' -ForegroundColor Green
Write-Host "  1. Edit $InstallDir\.env and set POOL_ADMIN_USER / POOL_ADMIN_PASSWORD (admin login only)"
Write-Host "  2. Open the Admin Panel and configure the coin node RPC in Coin Management (primary + backup)"
Write-Host '  3. Set mining.pool_script_hex per coin in Coin Management according to the PhantomX chain'
Write-Host '  4. pool restart ; pool status'
Write-Host '  5. Open the dashboard on the configured port'
Write-Host 'NOTE: Validate RPC/template/submitblock against a real PhantomX node before production.' -ForegroundColor Yellow
Pop-Location
