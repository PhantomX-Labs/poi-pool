# Windows Installation Guide — PhantomX Pool

## Prerequisites
- Windows 10/11 or Windows Server.
- PowerShell (Administrator).
- Node.js >= 18 and npm: https://nodejs.org/
- (Recommended) Visual Studio Build Tools (C++), CMake, and Git to build the `phr_hash` algorithm helper and native dependencies.
- A synchronized PhantomX node with RPC enabled (localhost; do not expose it publicly).

## Installation steps
1. Open PowerShell as **Administrator** in the `phantomx-pool` project folder.
2. Run:
   ```powershell
   Set-ExecutionPolicy -Scope Process Bypass
   .\scripts\install.ps1
   ```
3. The installer will:
   - Check the Windows version, Node.js/npm, and CMake.
   - Copy files to `C:\phantomx-pool` (default; change it via `$env:INSTALL_DIR`).
   - Run `npm install --omit=dev`, `npm --prefix web install`, and `npm --prefix web run build`.
   - Build the PHR-256-YP algorithm helper (if CMake is available).
   - Create the `data/` folder and copy `.env.example` to `.env` if it does not exist.
   - Add `bin` to PATH and attempt to install/start the Windows Service (WinSW) if `service\winsw.exe` is available.
   - Run a status check.

## Configuration
Edit `C:\phantomx-pool\.env` and set only the admin login:
- `POOL_ADMIN_USER`
- `POOL_ADMIN_PASSWORD`

Open the Admin Panel (`http://pool.phantomx.biz.id:3000/admin`, or
`http://<SERVER_IP>:3000/admin` on the local network) and configure each coin
under **Coin Management**:
- **Node / RPC Connection**: primary RPC URL, username, password, timeout, and an optional backup node with automatic failover.
- **Pool Script Hex**: scriptPubKey hex for shared/prop pool payouts (not needed for solo-only mining; must match the PhantomX chain format).
- Stratum display address, difficulty, fee, and reward parameters.

`config/pool.yaml` keeps non-coin runtime settings such as `stratum.port` (default 3333) and `dashboard.port` (unified web/admin port, default **3000**).

Then:
```powershell
pool restart
pool status
pool logs
```

## Windows Service (WinSW)
- Example file: `service\phantomx-pool.xml`.
- Download WinSW, save it as `service\winsw.exe`, adjust the paths in the XML if needed, then:
  ```powershell
  cd C:\phantomx-pool\service
  .\winsw.exe install
  .\winsw.exe start
  ```
- If the service is not used, `pool start` runs the pool in the background.

## Checks
- `pool status` displays the process, RPC, algorithm helper, stratum, and statistics.
- Dashboard: `http://pool.phantomx.biz.id:<dashboard.port>`.
- Stratum: `stratum+tcp://pool.phantomx.biz.id:<stratum.port>`.

## Notes
- Do not expose the node RPC port to the internet.
- Make sure the `phr_hash` helper is built successfully (`algorithm\phr-256-yp\build\Release\phr_hash.exe`); without it, share verification cannot run.
- Validate read-only PoI RPC availability against a real PhantomX node before production (named parameters, `getpoiinfo`, `getfinalityinfo`, `getcertificate`, `verifier_list`, `aggregator_list`, and checkpoint status). The PoI pool does not use `getblocktemplate` or `submitblock`.
