# PhantomX Mining Pool — Web (Next.js)

Unified web application for **PhantomX Mining Pool**. A single process (`server.js`) serves:

- Public Next.js pages (`/`, `/coin`, `/statistics`, `/wallet`, `/workers`, `/blocks`, `/getting-started`)
- The full Admin Panel (`/admin/login`, `/admin/`)
- All `/api/*` backend endpoints (status, coins, fees, users, session/CSRF, logs, monitoring, SSE)
- The pool/Stratum runtime and the same database connection as the mining pool application

**Only one HTTP port is used: 3000.** There is no `/api` proxy to another server and no separate dashboard application.

## Running

From the repository root:

```bash
npm install       # installs root and web dependencies (postinstall)
npm run build     # builds Next.js
npm start         # runs web + Admin Panel + backend + Stratum together
```

For development:

```bash
npm run dev
```

Or from the `web/` directory:

```bash
npm install
npm run build
npm start          # production, port 3000
npm run dev        # development, port 3000
```

Access:

- Public: `http://pool.phantomx.biz.id:3000` (Admin: `/admin/login`)
- `http://localhost:3000`
- Admin: `http://localhost:3000/admin/login`
- LAN: `http://<LAN_SERVER_IP>:3000`

## Configuration

- The port is read from `dashboard.port` in `config/pool.yaml` (default `3000`), or from the `PORT` / `WEB_PORT` environment variable.
- The bind host is read from `dashboard.host` (default `0.0.0.0`), or from the `HOST` environment variable.
- The database still uses `database.path` in `config/pool.yaml` (default `./data/database/pool.db`).
- The optional `POOL_WEB_URL` variable is only useful for SSR when the host/internal address differs; the default is `http://127.0.0.1:3000`.
- `POOL_CONFIG` can point to an alternative configuration file.
- `POOL_ADMIN_USER` / `POOL_ADMIN_PASSWORD` are the admin login values in `.env`. They are only used when the initial admin account needs to be created (or when `POOL_ADMIN_FORCE_SYNC=true` resets the password).
- Coin node RPC connections (primary + backup, credentials, timeout, failover mode) and the active mining coin are managed in the Admin Panel under **Coin Management**. No RPC credentials belong in `.env` or `config/pool.yaml`.

The old dashboard port is no longer used; the only web port is 3000.

## Data and behavior

- Admin Panel data (admin users, coins, settings, audit/auth logs, fee history) is read directly from the same database as before.
- Authentication uses the same HttpOnly cookie + CSRF token + role-based access control.
- The SSE endpoint (`/api/pool/:symbol/events`) still runs on origin port 3000.
- Legacy per-coin pages were removed; only the unified dashboard and Admin Panel remain on port 3000.
- Metrics that are not available are displayed as N/A; there is no dummy data.
