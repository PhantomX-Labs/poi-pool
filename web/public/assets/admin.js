(function () {
  'use strict';

  const state = {
    session: null,
    csrf: sessionStorage.getItem('csrfToken') || '',
    coins: [],
    fees: null,
    settings: null,
    users: [],
    logs: [],
    dashboard: null,
    monitoring: null,
  };

  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const esc = (v) => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtDate = (ts) => ts ? new Date(Number(ts)).toLocaleString() : '-';
  const fmtNum = (n) => (n == null || isNaN(n)) ? '-' : (Math.round(Number(n) * 100) / 100).toLocaleString();
  const bytes = (n) => {
    if (n == null || isNaN(n)) return '-';
    const u = ['B','KB','MB','GB','TB']; let i=0, x=Number(n);
    while (x >= 1024 && i < u.length-1) { x/=1024; i++; }
    return x.toFixed(i?1:0)+' '+u[i];
  };

  function toast(msg, type = 'ok') {
    const wrap = $('#toasts');
    const el = document.createElement('div');
    el.className = 'toast ' + (type === 'error' ? 'err' : type);
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => { el.remove(); }, 4200);
  }

  function showModal(html) {
    $('#modal').innerHTML = html;
    $('#modal-backdrop').classList.add('show');
  }
  function hideModal() {
    $('#modal-backdrop').classList.remove('show');
    $('#modal').innerHTML = '';
  }
  $('#modal-backdrop').addEventListener('click', (e) => { if (e.target.id === 'modal-backdrop') hideModal(); });

  // Mobile navigation drawer (phones/tablets): opens from the right.
  const adminSidebar = $('#admin-sidebar');
  const adminBackdrop = $('#admin-nav-backdrop');
  const adminMenuBtn = $('#admin-menu-btn');
  function setAdminNav(open) {
    if (!adminSidebar) return;
    adminSidebar.classList.toggle('open', open);
    if (adminBackdrop) adminBackdrop.classList.toggle('show', open);
    document.body.classList.toggle('admin-nav-open', open);
    if (adminMenuBtn) adminMenuBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  if (adminMenuBtn) adminMenuBtn.addEventListener('click', () => setAdminNav(!adminSidebar.classList.contains('open')));
  if (adminBackdrop) adminBackdrop.addEventListener('click', () => setAdminNav(false));
  const adminNavClose = $('#admin-nav-close');
  if (adminNavClose) adminNavClose.addEventListener('click', () => setAdminNav(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setAdminNav(false); });

  async function api(path, opts = {}) {
    const method = (opts.method || 'GET').toUpperCase();
    const headers = Object.assign({ 'Accept': 'application/json' }, opts.headers || {});
    if (opts.body && !(opts.body instanceof FormData)) headers['Content-Type'] = 'application/json';
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) headers['X-CSRF-Token'] = state.csrf || sessionStorage.getItem('csrfToken') || '';
    const res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      cache: 'no-store',
      body: opts.body && !(opts.body instanceof FormData) && typeof opts.body !== 'string' ? JSON.stringify(opts.body) : opts.body,
    });
    let data = null;
    try { data = await res.json(); } catch (_) { data = { ok: false, error: 'Invalid server response' }; }
    if (res.status === 401) {
      sessionStorage.removeItem('csrfToken');
      location.href = '/admin/login';
      throw new Error('Unauthorized');
    }
    if (!res.ok || data.ok === false) {
      const err = data.error || (data.errors ? data.errors.join(', ') : ('Request failed (' + res.status + ')'));
      throw new Error(err);
    }
    return data;
  }

  function role() { return (state.session && state.session.user && state.session.user.role) || 'viewer'; }
  function canWrite() { const r = role(); return r === 'admin' || r === 'administrator' || r === 'superadmin'; }
  function canManageUsers() { const r = role(); return r === 'admin' || r === 'administrator' || r === 'superadmin'; }
  function writeDisabledAttr() { return canWrite() ? '' : 'disabled'; }

  function statusBadge(s) {
    const v = String(s || '').toLowerCase();
    if (['online','ok','accepted','enabled','running','ready'].includes(v)) return '<span class="badge ok">Online</span>';
    if (['warning','warn','degraded','starting','stale','pending','not ready','wait'].includes(v)) return '<span class="badge warn">Warning</span>';
    if (['offline','error','bad','down','disabled','rejected','failed'].includes(v)) return '<span class="badge bad">Offline/Error</span>';
    return `<span class="badge info">${esc(s||'-')}</span>`;
  }

  function pageMeta(id) {
    const map = {
      dashboard: ['Dashboard', 'Pool control center overview'],
      coins: ['Coin Management', 'Add, edit, enable/disable, and configure supported coins'],
      fees: ['Fee Management', 'Manage global and per-coin pool fees'],
      'pool-config': ['Pool Configuration', 'Mining and pool runtime configuration'],
      'system-config': ['System Configuration', 'Website and system-wide settings'],
      miners: ['Miner Statistics', 'Connected miner addresses and performance'],
      workers: ['Worker Statistics', 'Active workers and share statistics'],
      payments: ['Payment Management', 'Payment records and payout status'],
      monitoring: ['System Monitoring', 'Server, backend, database, and service health'],
      logs: ['Logs', 'System, mining, stratum, API, errors, admin, config, and auth logs'],
      users: ['Admin Users', 'Administrator account and role management'],
      security: ['Security Settings', 'Authentication, session, and access controls'],
    };
    return map[id] || ['Admin', ''];
  }

  async function ensureSession() {
    const s = await api('/api/admin/session');
    state.session = s;
    state.csrf = s.csrfToken || state.csrf || '';
    sessionStorage.setItem('csrfToken', state.csrf);
    $('#admin-user-label').textContent = `${s.user.username} (${s.user.role})`;
    $('#session-badge').textContent = `Role: ${s.user.role}`;
    // hide users/security management actions visually for viewers? keep pages but restrict actions
    return s;
  }

  function navTo(page) {
    $$('#side-nav button[data-page]').forEach(b => b.classList.toggle('active', b.dataset.page === page));
    $$('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + page));
    const [t, s] = pageMeta(page);
    $('#page-title').textContent = t;
    $('#page-subtitle').textContent = s;
    location.hash = page;
    window.scrollTo({ top: 0, behavior: 'auto' });
    renderPage(page).catch(err => toast(err.message, 'error'));
  }

  async function renderPage(page) {
    switch (page) {
      case 'dashboard': return renderDashboard();
      case 'coins': return renderCoins();
      case 'fees': return renderFees();
      case 'pool-config': return renderPoolConfig();
      case 'system-config': return renderSystemConfig();
      case 'miners': return renderMiners();
      case 'workers': return renderWorkers();
      case 'payments': return renderPayments();
      case 'monitoring': return renderMonitoring();
      case 'logs': return renderLogs();
      case 'users': return renderUsers();
      case 'security': return renderSecurity();
    }
  }

  function card(label, value, sub = '', cls = '') {
    return `<div class="stat-card card"><div class="label">${esc(label)}</div><div class="value ${cls}" style="font-size:24px">${esc(value)}</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}</div>`;
  }

  async function renderDashboard() {
    const el = $('#page-dashboard');
    el.innerHTML = '<div class="card muted">Loading dashboard...</div>';
    const d = await api('/api/admin/dashboard');
    state.dashboard = d;
    const s = d.stats || {}, st = d.status || {}, mon = d.monitoring || {};
    const ramPct = mon.ram && mon.ram.usagePercent ? mon.ram.usagePercent.toFixed(1) + '%' : '-';
    const recent = (d.recentLogs || []).slice(0, 8).map(l => `<tr><td>${esc(fmtDate(l.ts))}</td><td>${esc(l.username||'-')}</td><td>${esc(l.category||'-')}</td><td>${esc(l.action||'-')}</td></tr>`).join('') || '<tr><td colspan="4" class="muted">No recent activity</td></tr>';
    el.innerHTML = `
      <div class="grid grid-4 mb-2">
        ${card('Total Coins', s.totalCoins ?? 0, `${s.enabledCoins ?? 0} enabled`)}
        ${card('Total Miners', s.totalMiners ?? 0, 'Active (5m window)')}
        ${card('Total Workers', s.totalWorkers ?? 0, 'Active (5m window)')}
        ${card('Pool Hashrate', fmtNum(s.totalPoolHashrate ?? 0) + ' H/s', 'Current estimate')}
        ${card('Pool Fee', (s.totalPoolFee ?? 0) + '%', 'Effective global fee')}
        ${card('Accepted Shares', s.accepted ?? 0, '24h / runtime stats')}
        ${card('Rejected / Stale', `${s.rejected ?? 0} / ${s.stale ?? 0}`, 'Share quality')}
        ${card('Blocks Found', s.blocksFound ?? 0, 'Recorded blocks')}
      </div>
      <div class="grid grid-2 mb-2">
        <div class="card">
          <div class="card-header"><h3 class="card-title">System Status</h3><span class="small muted">Last activity: ${esc(fmtDate(d.lastActivity))}</span></div>
          <div class="grid grid-2">
            <div class="flex between center"><span>Server</span>${statusBadge(st.server)}</div>
            <div class="flex between center"><span>Backend</span>${statusBadge(st.backend)}</div>
            <div class="flex between center"><span>Pool / Stratum</span>${statusBadge(st.pool)}</div>
            <div class="flex between center"><span>Algorithm Helper</span>${statusBadge(st.algorithm)}</div>
            <div class="flex between center"><span>Database</span>${statusBadge(st.database)}</div>
            <div class="flex between center"><span>RPC Node</span>${statusBadge(st.rpc)}</div>
            <div class="flex between center"><span>Dashboard/API</span>${statusBadge(st.dashboard || st.backend)}</div>
            <div class="flex between center"><span>RAM Usage</span><span class="badge info">${esc(ramPct)}</span></div>
          </div>
        </div>
        <div class="card">
          <div class="card-header"><h3 class="card-title">Quick Monitoring</h3></div>
          <table style="min-width:0"><tbody>
            <tr><th>CPU Load (1/5/15)</th><td>${esc((mon.cpu && mon.cpu.loadavg || []).map(x=>Number(x).toFixed(2)).join(' / ') || '-')}</td></tr>
            <tr><th>CPU Cores</th><td>${esc(mon.cpu && mon.cpu.cores || '-')}</td></tr>
            <tr><th>Memory</th><td>${esc(bytes(mon.ram && mon.ram.used))} / ${esc(bytes(mon.ram && mon.ram.total))}</td></tr>
            <tr><th>Process Uptime</th><td>${esc(Math.floor((mon.uptime && mon.uptime.process)||0))}s</td></tr>
            <tr><th>Host</th><td>${esc(mon.hostname || '-')} (${esc(mon.platform || '-')})</td></tr>
            <tr><th>Node.js</th><td>${esc(mon.node || '-')}</td></tr>
          </tbody></table>
        </div>
      </div>
      <div class="card">
        <div class="card-header"><h3 class="card-title">Recent Admin/Config Activity</h3></div>
        <div class="table-wrap"><table><thead><tr><th>Time</th><th>User</th><th>Category</th><th>Action</th></tr></thead><tbody>${recent}</tbody></table></div>
      </div>
      <div class="card mt-2"><div class="card-header"><h3 class="card-title">Runtime Snapshot</h3></div><pre>${esc(JSON.stringify(d.snapshot || {}, null, 2))}</pre></div>
    `;
  }

  function coinFormHTML(coin = {}) {
    const c = coin || {};
    const dc = c.daemon_config || {};
    const v = Object.assign({publicMinerList:true,publicWalletAddress:true,publicWorkerName:true,publicPaymentHistory:false,publicBlockInformation:true}, c.public_visibility || {});
    const j = (val) => esc(typeof val === 'string' ? val : JSON.stringify(val || {}, null, 2));
    const hasSaved = (val) => !!val;
    const mode = dc.failover_mode || 'auto';
    return `
      <form id="coin-form">
        <div class="form-grid">
          <div class="form-group"><label>Name</label><input name="name" value="${esc(c.name||'')}" required /></div>
          <div class="form-group"><label>Symbol</label><input name="symbol" value="${esc(c.symbol||'')}" required /></div>
          <div class="form-group"><label>Logo URL/Path</label><input name="logo" value="${esc(c.logo||'')}" /></div>
          <div class="form-group"><label>Algorithm</label><input name="algorithm" value="${esc(c.algorithm||'phr-256-yp')}" /><div class="small muted">Algorithm required by PhantomX. CLI flag is <code>phr256yp</code>.</div></div>
          <div class="form-group"><label>Pool Address (stratum endpoint display)</label><input name="pool_address" value="${esc(c.pool_address||'stratum+tcp://pool.phantomx.biz.id:3333')}" placeholder="stratum+tcp://HOST:PORT" /></div>
          <div class="form-group"><label>Pool Port</label><input name="pool_port" type="number" value="${esc(c.pool_port||0)}" /></div>
          <div class="form-group"><label>Stratum Host Bind</label><input name="stratum_host" value="${esc(c.stratum_host||'0.0.0.0')}" /></div>
          <div class="form-group"><label>Minimum Payout</label><input name="min_payout" type="number" step="any" value="${esc(c.min_payout ?? 0)}" /></div>
          <div class="form-group"><label>Fee (%)</label><input name="fee_percent" type="number" step="any" min="0" max="100" value="${esc(c.fee_percent ?? 0)}" /></div>
          <div class="form-group"><label>Pool Script Hex (coinbase payout script)</label><input name="pool_script_hex" value="${esc(c.pool_script_hex||'')}" /></div>
          <div class="form-group"><label>Explorer URL (optional, tx/block links)</label><input name="explorer_url" value="${esc(c.explorer_url||'')}" placeholder="https://explorer.example/tx/{txid}" /></div>
          <div class="form-group"><label>Network Statistics API (optional)</label><input name="network_stats_api" value="${esc(c.network_stats_api||'')}" placeholder="https://..." /></div>
        </div>
        <div class="card mt-2" style="padding:12px; box-shadow:none">
          <div class="card-title mb-1">Node / RPC Connection</div>
          <div class="small muted mb-1">The coin daemon used by the pool. Add a backup node and choose automatic failover so mining can continue when the primary server has a problem. These settings are stored in the Admin Panel and override the fallback values from <span class="code">config/pool.yaml</span> / <span class="code">.env</span>.</div>
          <div class="form-grid">
            <div class="form-group"><label>Primary RPC URL</label><input name="rpc_url" value="${esc(dc.rpc_url||'')}" placeholder="http://127.0.0.1:9998" /></div>
            <div class="form-group"><label>Primary RPC Username</label><input name="rpc_user" value="${esc(dc.rpc_user||'')}" autocomplete="off" /></div>
            <div class="form-group"><label>Primary RPC Password</label><input name="rpc_password" type="password" value="" autocomplete="new-password" placeholder="${hasSaved(dc.rpc_password) ? 'Stored — leave blank to keep' : 'RPC password'}" /></div>
            <div class="form-group"><label>Primary Timeout (ms)</label><input name="rpc_timeout" type="number" min="1" value="${esc(dc.rpc_timeout||30000)}" /></div>
            <div class="form-group"><label>Backup RPC URL</label><input name="backup_rpc_url" value="${esc(dc.backup_rpc_url||'')}" placeholder="http://backup-host:9998" /></div>
            <div class="form-group"><label>Backup RPC Username</label><input name="backup_rpc_user" value="${esc(dc.backup_rpc_user||'')}" autocomplete="off" /></div>
            <div class="form-group"><label>Backup RPC Password</label><input name="backup_rpc_password" type="password" value="" autocomplete="new-password" placeholder="${hasSaved(dc.backup_rpc_password) ? 'Stored — leave blank to keep' : 'Backup RPC password'}" /></div>
            <div class="form-group"><label>Backup Timeout (ms)</label><input name="backup_rpc_timeout" type="number" min="1" value="${esc(dc.backup_rpc_timeout||30000)}" /></div>
            <div class="form-group"><label>Failover Mode</label><select name="failover_mode">
              <option value="auto" ${mode==='auto'?'selected':''}>Automatic (primary, then backup)</option>
              <option value="primary" ${mode==='primary'?'selected':''}>Primary only</option>
              <option value="backup" ${mode==='backup'?'selected':''}>Backup only</option>
            </select></div>
          </div>
          <div class="flex gap-2 wrap mt-2">
            <button class="btn sm" type="button" id="test-rpc-primary">Test Primary</button>
            <button class="btn sm" type="button" id="test-rpc-backup">Test Backup</button>
            <span id="rpc-test-result" class="small muted"></span>
          </div>
          <div class="flex gap-2 wrap mt-1">
            <label class="checkbox-row"><input type="checkbox" name="clear_rpc_password" /> Clear saved primary password</label>
            <label class="checkbox-row"><input type="checkbox" name="clear_backup_rpc_password" /> Clear saved backup password</label>
          </div>
          <div class="small muted mt-1">Passwords are never displayed. Leave a password blank to keep the stored value; testing uses the stored password when the field is blank.</div>
        </div>
        <div class="form-grid">
          <div class="form-group"><label>Coin Configuration (JSON)</label><textarea name="coin_config" rows="5">${j(c.coin_config)}</textarea></div>
          <div class="form-group"><label>Wallet Configuration (JSON)</label><textarea name="wallet_config" rows="5">${j(c.wallet_config)}</textarea></div>
          <div class="form-group"><label>Stratum Configuration (JSON)</label><textarea name="stratum_config" rows="5">${j(c.stratum_config)}</textarea></div>
        </div>
        <div class="card mt-2" style="padding:12px; box-shadow:none">
          <div class="card-title mb-1">Public Visibility</div>
          <div class="flex gap-2 wrap">
            <label class="checkbox-row"><input type="checkbox" name="vis_publicMinerList" ${v.publicMinerList!==false?'checked':''}/> Public miner list</label>
            <label class="checkbox-row"><input type="checkbox" name="vis_publicWalletAddress" ${v.publicWalletAddress!==false?'checked':''}/> Public wallet addresses</label>
            <label class="checkbox-row"><input type="checkbox" name="vis_publicWorkerName" ${v.publicWorkerName!==false?'checked':''}/> Public worker names</label>
            <label class="checkbox-row"><input type="checkbox" name="vis_publicPaymentHistory" ${v.publicPaymentHistory?'checked':''}/> Public payment history</label>
            <label class="checkbox-row"><input type="checkbox" name="vis_publicBlockInformation" ${v.publicBlockInformation!==false?'checked':''}/> Public block information</label>
          </div>
          <div class="small muted mt-1">Controls which data is exposed on public coin pages and the overview wallet lookup API. Sensitive credentials are never exposed.</div>
        </div>
        <div class="flex gap-2 wrap mb-2 mt-2">
          <label class="checkbox-row"><input type="checkbox" name="enabled" ${c.enabled!==false ? 'checked':''}/> Enabled (coin dashboard visible; active mining requires activation)</label>
          <label class="checkbox-row"><input type="checkbox" name="fee_enabled" ${c.fee_enabled!==false ? 'checked':''}/> Fee Enabled</label>
        </div>
        <div class="alert info small">Saving the coin applies the RPC/stratum settings to the running pool automatically. Use <strong>Activate</strong> in the coin list to switch the mining engine to a different enabled coin. The backup node is used automatically when the primary node fails and failover mode is set to automatic.</div>
        <div class="form-actions">
          <button class="btn primary" type="submit">Save Coin</button>
          <button class="btn" type="button" id="cancel-modal">Cancel</button>
        </div>
      </form>`;
  }

  function parseCoinForm(form, originalCoin = null) {
    const fd = new FormData(form);
    const parseJson = (name) => {
      const val = (fd.get(name) || '').toString().trim();
      if (!val) return {};
      try { return JSON.parse(val); } catch (e) { throw new Error(name + ' must be valid JSON'); }
    };
    const originalDc = Object.assign({}, (originalCoin && originalCoin.daemon_config) || {});
    const dc = Object.assign({}, originalDc);
    dc.rpc_url = (fd.get('rpc_url') || '').toString().trim();
    dc.rpc_user = (fd.get('rpc_user') || '').toString().trim();
    dc.rpc_timeout = Number(fd.get('rpc_timeout') || 0) || 30000;
    dc.backup_rpc_url = (fd.get('backup_rpc_url') || '').toString().trim();
    dc.backup_rpc_user = (fd.get('backup_rpc_user') || '').toString().trim();
    dc.backup_rpc_timeout = Number(fd.get('backup_rpc_timeout') || 0) || 30000;
    dc.failover_mode = (fd.get('failover_mode') || 'auto').toString();
    const password = (fd.get('rpc_password') || '').toString();
    if (password) dc.rpc_password = password;
    if (form.querySelector('[name="clear_rpc_password"]')?.checked) dc.rpc_password = '';
    const backupPassword = (fd.get('backup_rpc_password') || '').toString();
    if (backupPassword) dc.backup_rpc_password = backupPassword;
    if (form.querySelector('[name="clear_backup_rpc_password"]')?.checked) dc.backup_rpc_password = '';

    return {
      name: (fd.get('name')||'').toString().trim(),
      symbol: (fd.get('symbol')||'').toString().trim().toUpperCase(),
      logo: (fd.get('logo')||'').toString().trim(),
      algorithm: (fd.get('algorithm')||'').toString().trim(),
      pool_address: (fd.get('pool_address')||'').toString().trim(),
      pool_port: Number(fd.get('pool_port')||0),
      stratum_host: (fd.get('stratum_host')||'').toString().trim(),
      min_payout: Number(fd.get('min_payout')||0),
      fee_percent: Number(fd.get('fee_percent')||0),
      pool_script_hex: (fd.get('pool_script_hex')||'').toString().trim(),
      explorer_url: (fd.get('explorer_url')||'').toString().trim(),
      network_stats_api: (fd.get('network_stats_api')||'').toString().trim(),
      coin_config: parseJson('coin_config'),
      wallet_config: parseJson('wallet_config'),
      daemon_config: dc,
      stratum_config: parseJson('stratum_config'),
      public_visibility: {
        publicMinerList: !!form.querySelector('[name="vis_publicMinerList"]')?.checked,
        publicWalletAddress: !!form.querySelector('[name="vis_publicWalletAddress"]')?.checked,
        publicWorkerName: !!form.querySelector('[name="vis_publicWorkerName"]')?.checked,
        publicPaymentHistory: !!form.querySelector('[name="vis_publicPaymentHistory"]')?.checked,
        publicBlockInformation: !!form.querySelector('[name="vis_publicBlockInformation"]')?.checked,
      },
      enabled: form.querySelector('[name="enabled"]').checked,
      fee_enabled: form.querySelector('[name="fee_enabled"]').checked,
    };
  }

  async function renderCoins() {
    const el = $('#page-coins');
    el.innerHTML = '<div class="card muted">Loading coins...</div>';
    const data = await api('/api/admin/coins');
    state.coins = data.coins || [];
    const active = state.coins.find(c => c.active) || null;
    const nodeInfo = (c) => {
      const dc = c.daemon_config || {};
      const mode = c.failover_mode || dc.failover_mode || 'auto';
      const primary = dc.rpc_url ? `<span class="code">${esc(dc.rpc_url)}</span>` : '<span class="badge warn">Not configured</span>';
      const backup = dc.backup_rpc_url ? `<span class="code">${esc(dc.backup_rpc_url)}</span>` : '<span class="muted">none</span>';
      return `<div class="small">Primary: ${primary}</div><div class="small">Backup: ${backup}</div><div class="small muted">Failover: ${esc(mode)}</div>`;
    };
    const rows = state.coins.map(c => `<tr>
      <td><div style="font-weight:700">${esc(c.name)}</div><div class="small muted">${esc(c.symbol)}</div></td>
      <td>${esc(c.algorithm||'-')}</td>
      <td>${nodeInfo(c)}</td>
      <td>${c.enabled ? '<span class="badge ok">Enabled</span>' : '<span class="badge bad">Disabled</span>'} ${c.active ? '<span class="badge info">Active</span>' : ''}</td>
      <td>${esc(c.fee_percent ?? 0)}% ${c.fee_enabled===false?'<span class="badge warn">fee off</span>':''}</td>
      <td>${esc(c.min_payout ?? '-')}</td>
      <td class="small muted">${esc(fmtDate(c.updated_at||c.created_at))}</td>
      <td>
        <div class="flex gap-1 wrap">
          <button class="btn sm" data-edit-coin="${c.id}" ${writeDisabledAttr()}>Edit</button>
          ${!c.active && c.enabled ? `<button class="btn sm primary" data-activate-coin="${c.id}" ${writeDisabledAttr()}>Activate</button>` : ''}
          <button class="btn sm warn" data-toggle-coin="${c.id}" ${writeDisabledAttr()}>${c.enabled?'Disable':'Enable'}</button>
          <button class="btn sm danger" data-del-coin="${c.id}" ${writeDisabledAttr()}>Delete</button>
        </div>
      </td>
    </tr>`).join('') || '<tr><td colspan="8" class="muted">No coins configured.</td></tr>';
    el.innerHTML = `
      <div class="card">
        <div class="card-header"><h3 class="card-title">Supported Coins</h3><div class="flex gap-1"><button class="btn primary" id="add-coin-btn" ${writeDisabledAttr()}>Add New Coin</button></div></div>
        ${active ? `<div class="alert info small">Active mining coin: <strong>${esc(active.name)} (${esc(active.symbol)})</strong>. RPC endpoints and backup failover are managed per coin below.</div>` : '<div class="alert warn small">No active coin. Enable a coin and click <strong>Activate</strong> to start serving it.</div>'}
        ${!canWrite()?'<div class="alert warn small">Read-only role: configuration changes are disabled.</div>':''}
        <div class="table-wrap"><table><thead><tr><th>Coin</th><th>Algorithm</th><th>Node / RPC</th><th>Status</th><th>Fee</th><th>Min Payout</th><th>Updated</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div>
      </div>`;

    $('#add-coin-btn')?.addEventListener('click', () => openCoinModal());
    $$('[data-edit-coin]').forEach(b => b.addEventListener('click', () => openCoinModal(state.coins.find(x => String(x.id) === String(b.dataset.editCoin)))));
    $$('[data-activate-coin]').forEach(b => b.addEventListener('click', async () => {
      const coin = state.coins.find(x => String(x.id) === String(b.dataset.activateCoin)); if (!coin) return;
      try {
        await api(`/api/admin/coins/${coin.id}/activate`, {method:'POST'});
        toast(`Active coin switched to ${coin.symbol}`);
        renderCoins();
      } catch(e){ toast(e.message,'error'); }
    }));
    $$('[data-toggle-coin]').forEach(b => b.addEventListener('click', async () => {
      const coin = state.coins.find(x => String(x.id) === String(b.dataset.toggleCoin)); if (!coin) return;
      try { await api(`/api/admin/coins/${coin.id}`, {method:'PATCH', body:{enabled: !coin.enabled}}); toast(`Coin ${!coin.enabled?'enabled':'disabled'}`); renderCoins(); }
      catch(e){ toast(e.message,'error'); }
    }));
    $$('[data-del-coin]').forEach(b => b.addEventListener('click', () => {
      const coin = state.coins.find(x => String(x.id) === String(b.dataset.delCoin)); if (!coin) return;
      showModal(`<h3 class="card-title mb-1">Delete Coin</h3><p class="muted">Delete <strong>${esc(coin.name)} (${esc(coin.symbol)})</strong>? This removes it from dynamic configuration.</p><div class="form-actions"><button class="btn danger" id="confirm-del">Delete</button><button class="btn" id="cancel-modal">Cancel</button></div>`);
      $('#cancel-modal').onclick = hideModal;
      $('#confirm-del').onclick = async () => { try { await api(`/api/admin/coins/${coin.id}`, {method:'DELETE'}); hideModal(); toast('Coin deleted'); renderCoins(); } catch(e){ toast(e.message,'error'); } };
    }));
  }

  function openCoinModal(coin = null) {
    if (!canWrite()) return toast('Read-only role cannot modify coins', 'warn');
    showModal(`<div class="card-header"><h3 class="card-title">${coin ? 'Edit Coin' : 'Add New Coin'}</h3></div>${coinFormHTML(coin||{})}`);
    $('#cancel-modal').onclick = hideModal;

    async function runRpcTest(target) {
      const out = $('#rpc-test-result');
      if (out) out.innerHTML = '<span class="badge warn">Testing...</span>';
      try {
        const body = parseCoinForm($('#coin-form'), coin);
        const url = coin ? `/api/admin/coins/${coin.id}/test-rpc` : '/api/admin/rpc/test';
        const res = await api(url, {method:'POST', body:{target, daemon_config: body.daemon_config}});
        const detail = [
          res.latency_ms != null ? res.latency_ms + ' ms' : '',
          res.chain ? 'chain ' + res.chain : '',
          res.blocks != null ? 'height ' + res.blocks : '',
        ].filter(Boolean).join(' · ');
        if (out) out.innerHTML = `<span class="badge ok">Connected</span> <span class="small">${esc(res.endpoint || '')} ${esc(detail)}</span>`;
        toast(`${target} node connected`, 'ok');
      } catch (err) {
        if (out) out.innerHTML = `<span class="badge bad">Failed</span> <span class="small">${esc(err.message)}</span>`;
        toast(err.message, 'error');
      }
    }
    $('#test-rpc-primary')?.addEventListener('click', () => runRpcTest('primary'));
    $('#test-rpc-backup')?.addEventListener('click', () => runRpcTest('backup'));

    $('#coin-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const body = parseCoinForm(e.target, coin);
        if (coin) await api(`/api/admin/coins/${coin.id}`, {method:'PUT', body});
        else await api('/api/admin/coins', {method:'POST', body});
        hideModal(); toast(coin ? 'Coin updated' : 'Coin added'); renderCoins();
      } catch (err) { toast(err.message, 'error'); }
    };
  }

  async function renderFees() {
    const el = $('#page-fees');
    el.innerHTML = '<div class="card muted">Loading fees...</div>';
    const data = await api('/api/admin/fees');
    state.fees = data;
    const g = data.global || {};
    const coinRows = (data.coins || []).map(c => `<tr>
      <td>${esc(c.name)} <span class="muted">(${esc(c.symbol)})</span></td>
      <td><input type="number" step="any" min="0" max="100" value="${esc(c.fee_percent ?? 0)}" data-coin-fee="${c.id}" ${writeDisabledAttr()} /></td>
      <td><label class="checkbox-row"><input type="checkbox" data-coin-fee-enabled="${c.id}" ${c.fee_enabled!==false?'checked':''} ${writeDisabledAttr()} /> Enabled</label></td>
      <td><span class="badge info">${esc(c.effective_fee ?? 0)}%</span></td>
    </tr>`).join('') || '<tr><td colspan="4" class="muted">No coins.</td></tr>';
    const hist = (data.history || []).map(h => `<tr><td>${esc(fmtDate(h.ts))}</td><td>${esc(h.scope)}</td><td>${esc(h.coin_symbol || '-')}</td><td>${esc(h.old_fee)}</td><td>${esc(h.new_fee)}</td><td>${esc(h.changed_by||'-')}</td><td>${Number(h.active)?'<span class="badge ok">Active</span>':'<span class="badge warn">Inactive</span>'}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No fee history.</td></tr>';
    el.innerHTML = `
      <div class="grid grid-2 mb-2">
        <div class="card">
          <div class="card-header"><h3 class="card-title">Global Pool Fee</h3></div>
          <form id="fees-form">
            <div class="form-grid">
              <div class="form-group"><label>Global Fee (%)</label><input name="global_fee" type="number" min="0" max="100" step="any" value="${esc(g.configured_fee ?? g.fee ?? 0)}" ${writeDisabledAttr()} /></div>
              <div class="form-group"><label>Effective Global Fee</label><input value="${esc(g.fee ?? 0)}%" disabled /></div>
            </div>
            <label class="checkbox-row mb-2"><input type="checkbox" name="fee_enabled" ${g.fee_enabled!==false?'checked':''} ${writeDisabledAttr()} /> Enable global fee system</label>
            <div class="card mt-2" style="padding:12px"><div class="card-title mb-1">Individual Coin Fees</div>
              <div class="table-wrap"><table><thead><tr><th>Coin</th><th>Fee (%)</th><th>Fee Enabled</th><th>Effective</th></tr></thead><tbody>${coinRows}</tbody></table></div>
            </div>
            <div class="form-actions mt-2"><button class="btn primary" type="submit" ${writeDisabledAttr()}>Save Fee Changes</button></div>
            <div class="small muted mt-1">Fee changes are stored in dynamic configuration and recorded in fee history/audit logs. Backend accounting reads effective fee settings where integrated; components not yet using the runtime fee provider may require controlled reload/restart.</div>
          </form>
        </div>
        <div class="card">
          <div class="card-header"><h3 class="card-title">Current Fee Summary</h3></div>
          <table style="min-width:0"><tbody>
            <tr><th>Global Fee</th><td>${esc(g.fee ?? 0)}% (${g.fee_enabled!==false?'enabled':'disabled'})</td></tr>
            ${(data.coins||[]).map(c=>`<tr><th>${esc(c.symbol)} Fee</th><td>${esc(c.effective_fee ?? c.fee_percent ?? 0)}%</td></tr>`).join('')}
          </tbody></table>
        </div>
      </div>
      <div class="card"><div class="card-header"><h3 class="card-title">Fee Change History</h3></div><div class="table-wrap"><table><thead><tr><th>Time</th><th>Scope</th><th>Coin</th><th>Old</th><th>New</th><th>Changed By</th><th>Status</th></tr></thead><tbody>${hist}</tbody></table></div></div>`;

    $('#fees-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const fd = new FormData(e.target);
        const coin_fees = (data.coins||[]).map(c => ({
          id: c.id,
          fee_percent: Number(($(`[data-coin-fee="${c.id}"]`)||{}).value || 0),
          fee_enabled: ($(`[data-coin-fee-enabled="${c.id}"]`)||{}).checked,
        }));
        await api('/api/admin/fees', {method:'POST', body:{global_fee: Number(fd.get('global_fee')||0), fee_enabled: e.target.querySelector('[name="fee_enabled"]').checked, coin_fees}});
        toast('Fee settings saved');
        renderFees();
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function renderPoolConfig() {
    const el = $('#page-pool-config');
    el.innerHTML = '<div class="card muted">Loading pool configuration...</div>';
    const [d, coinsData] = await Promise.all([api('/api/admin/settings'), api('/api/admin/coins')]);
    const s = d.settings || {};
    const mining = s.mining_config || {};
    const pool = s.pool_config || {};
    state.coins = coinsData.coins || [];
    const active = state.coins.find(c => c.active) || null;
    const activeDc = (active && active.daemon_config) || {};
    el.innerHTML = `
      <div class="card"><div class="card-header"><h3 class="card-title">Pool & Mining Configuration</h3></div>
        <form id="pool-config-form">
          <div class="grid grid-2">
            <div class="card" style="box-shadow:none"><div class="card-title mb-1">Mining Configuration</div>
              <div class="form-grid">
                <div class="form-group"><label>Min Difficulty</label><input name="min_difficulty" type="number" step="any" value="${esc(mining.min_difficulty ?? '')}" ${writeDisabledAttr()}></div>
                <div class="form-group"><label>Max Difficulty</label><input name="max_difficulty" type="number" step="any" value="${esc(mining.max_difficulty ?? '')}" ${writeDisabledAttr()}></div>
                <div class="form-group"><label>Default Difficulty</label><input name="default_difficulty" type="number" step="any" value="${esc(mining.default_difficulty ?? '')}" ${writeDisabledAttr()}></div>
                <div class="form-group"><label>Target Share Time (s)</label><input name="target_share_time" type="number" step="any" value="${esc(pool.target_share_time ?? '')}" ${writeDisabledAttr()}></div>
                <div class="form-group"><label>Retarget Time (s)</label><input name="retarget_time" type="number" step="any" value="${esc(pool.retarget_time ?? '')}" ${writeDisabledAttr()}></div>
                <div class="form-group"><label>Max Connections</label><input name="max_connections" type="number" step="any" value="${esc(pool.max_connections ?? '')}" ${writeDisabledAttr()}></div>
              </div>
              <label class="checkbox-row"><input type="checkbox" name="vardiff" ${pool.vardiff!==false?'checked':''} ${writeDisabledAttr()}/> Enable VarDiff</label>
            </div>
            <div class="card" style="box-shadow:none"><div class="card-title mb-1">Coin Node / RPC</div>
              <p class="muted small">Node connections, credentials, and backup failover are configured per coin in Coin Management. The running pool applies them without a restart.</p>
              <table style="min-width:0"><tbody>
                <tr><th>Active coin</th><td>${active ? `<strong>${esc(active.name)} (${esc(active.symbol)})</strong>` : '<span class="badge warn">None</span>'}</td></tr>
                <tr><th>Primary RPC</th><td>${activeDc.rpc_url ? `<span class="code">${esc(activeDc.rpc_url)}</span>` : '<span class="muted">Not configured</span>'}</td></tr>
                <tr><th>Backup RPC</th><td>${activeDc.backup_rpc_url ? `<span class="code">${esc(activeDc.backup_rpc_url)}</span>` : '<span class="muted">None</span>'}</td></tr>
                <tr><th>Failover mode</th><td>${esc(active ? (active.failover_mode || activeDc.failover_mode || 'auto') : '-')}</td></tr>
              </tbody></table>
              <button class="btn mt-1" type="button" id="go-coin-management">Open Coin Management</button>
            </div>
          </div>
          <div class="form-actions mt-2"><button class="btn primary" type="submit" ${writeDisabledAttr()}>Save Pool Configuration</button></div>
        </form>
      </div>
      <div class="card mt-2"><div class="card-header"><h3 class="card-title">Effective YAML Base Config (secrets masked)</h3></div><pre>${esc(JSON.stringify(d.yamlConfig || {}, null, 2))}</pre></div>`;

    $('#go-coin-management')?.addEventListener('click', () => navTo('coins'));

    $('#pool-config-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const fd = new FormData(e.target);
        const patch = {
          mining_config: {
            min_difficulty: fd.get('min_difficulty') === '' ? mining.min_difficulty : Number(fd.get('min_difficulty')),
            max_difficulty: fd.get('max_difficulty') === '' ? mining.max_difficulty : Number(fd.get('max_difficulty')),
            default_difficulty: fd.get('default_difficulty') === '' ? mining.default_difficulty : Number(fd.get('default_difficulty')),
          },
          pool_config: {
            target_share_time: fd.get('target_share_time') === '' ? pool.target_share_time : Number(fd.get('target_share_time')),
            retarget_time: fd.get('retarget_time') === '' ? pool.retarget_time : Number(fd.get('retarget_time')),
            max_connections: fd.get('max_connections') === '' ? pool.max_connections : Number(fd.get('max_connections')),
            vardiff: e.target.querySelector('[name="vardiff"]').checked,
          }
        };
        await api('/api/admin/settings', {method:'POST', body:{settings: patch}});
        toast('Pool configuration saved');
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function renderSystemConfig() {
    const el = $('#page-system-config');
    el.innerHTML = '<div class="card muted">Loading system configuration...</div>';
    const d = await api('/api/admin/settings');
    const s = d.settings || {};
    const apiCfg = s.api_config || {};
    const notif = s.notification_settings || {};
    const confirmationTarget = Number(s.payout_confirmation_target ?? 6);
    const confirmationOptions = [
      {value: 2, label: '2 confirmations · 0.1 coin fee'},
      {value: 4, label: '4 confirmations · 0.01 coin fee'},
      {value: 6, label: '6 confirmations · 0.001 coin fee'},
    ].map(o => `<option value="${o.value}" ${confirmationTarget === o.value ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
    el.innerHTML = `
      <div class="card"><div class="card-header"><h3 class="card-title">System Configuration</h3></div>
        <form id="system-config-form">
          <div class="form-grid">
            <div class="form-group"><label>Website Name</label><input name="website_name" value="${esc(s.website_name||'')}" ${writeDisabledAttr()}></div>
            <div class="form-group"><label>Website Logo (URL/path)</label><input name="website_logo" value="${esc(s.website_logo||'')}" ${writeDisabledAttr()}></div>
            <div class="form-group" style="grid-column:1/-1"><label>Website Description</label><textarea name="website_description" rows="3" ${writeDisabledAttr()}>${esc(s.website_description||'')}</textarea></div>
            <div class="form-group"><label>Default Currency</label><input name="default_currency" value="${esc(s.default_currency||'USD')}" ${writeDisabledAttr()}></div>
            <div class="form-group"><label>Minimum Payout</label><input name="minimum_payout" type="number" step="any" value="${esc(s.minimum_payout ?? 0)}" ${writeDisabledAttr()}></div>
            <div class="form-group"><label>Global Pool Fee (%)</label><input name="global_pool_fee" type="number" step="any" value="${esc(s.global_pool_fee ?? 0)}" ${writeDisabledAttr()}></div>
            <div class="form-group"><label>Session Timeout (minutes)</label><input name="session_timeout_minutes" type="number" min="5" max="1440" value="${esc(s.session_timeout_minutes ?? 60)}" ${writeDisabledAttr()}></div>
            <div class="form-group" style="grid-column:1/-1">
              <label>Payout Confirmation Target</label>
              <select name="payout_confirmation_target" ${writeDisabledAttr()}>${confirmationOptions}</select>
              <div class="small muted mt-1">Fee per batched sendmany transaction, not reward maturity. Rewards still mature at 100 confirmations.</div>
            </div>
          </div>
          <div class="grid grid-3 mt-2">
            <div class="card" style="box-shadow:none"><div class="card-title mb-1">Website State</div>
              <label class="checkbox-row"><input type="checkbox" name="maintenance_mode" ${s.maintenance_mode?'checked':''} ${writeDisabledAttr()}/> Maintenance Mode</label>
              <label class="checkbox-row mt-1"><input type="checkbox" name="fee_enabled" ${s.fee_enabled!==false?'checked':''} ${writeDisabledAttr()}/> Fee System Enabled</label>
            </div>
            <div class="card" style="box-shadow:none"><div class="card-title mb-1">API Configuration</div>
              <label class="checkbox-row"><input type="checkbox" name="api_public_status" ${apiCfg.public_status!==false?'checked':''} ${writeDisabledAttr()}/> Public status API enabled</label>
              <div class="small muted mt-1">Sensitive API secrets are not shown in plaintext.</div>
            </div>
            <div class="card" style="box-shadow:none"><div class="card-title mb-1">Notification Settings</div>
              <label class="checkbox-row"><input type="checkbox" name="notifications_enabled" ${notif.enabled?'checked':''} ${writeDisabledAttr()}/> Enable notifications</label>
              <div class="small muted mt-1">Stored in dynamic configuration store.</div>
            </div>
          </div>
          <div class="form-actions mt-2"><button class="btn primary" type="submit" ${writeDisabledAttr()}>Save Changes</button></div>
          <div class="small muted">Validation is applied server-side. Changes are saved to dynamic configuration storage and audited. Sensitive credentials (DB/RPC/API secrets) are never shown in plaintext.</div>
        </form>
      </div>`;
    $('#system-config-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const fd = new FormData(e.target);
        const settings = {
          website_name: (fd.get('website_name')||'').toString().trim(),
          website_logo: (fd.get('website_logo')||'').toString().trim(),
          website_description: (fd.get('website_description')||'').toString().trim(),
          default_currency: (fd.get('default_currency')||'USD').toString().trim(),
          minimum_payout: Number(fd.get('minimum_payout')||0),
          global_pool_fee: Number(fd.get('global_pool_fee')||0),
          session_timeout_minutes: Number(fd.get('session_timeout_minutes')||60),
          payout_confirmation_target: Number(fd.get('payout_confirmation_target')||6),
          maintenance_mode: e.target.querySelector('[name="maintenance_mode"]').checked,
          fee_enabled: e.target.querySelector('[name="fee_enabled"]').checked,
          api_config: {...apiCfg, public_status: e.target.querySelector('[name="api_public_status"]').checked},
          notification_settings: {...notif, enabled: e.target.querySelector('[name="notifications_enabled"]').checked},
        };
        await api('/api/admin/settings', {method:'POST', body:{settings}});
        toast('System configuration saved');
      } catch (err) { toast(err.message, 'error'); }
    });
  }

  async function renderMiners() {
    const el = $('#page-miners'); el.innerHTML = '<div class="card muted">Loading miners...</div>';
    const d = await api('/api/admin/miners');
    const rows = (d.miners||[]).map(m => `<tr><td class="code">${esc(m.address)}</td><td>${esc(m.reward_type||'-')}</td><td>${esc(m.valid_shares||0)}</td><td>${esc(m.invalid_shares||0)}</td><td>${esc(m.stale_shares||0)}</td><td>${esc(m.pending_balance||0)}</td><td>${esc(m.confirmed_balance||0)}</td><td>${esc(m.paid||0)}</td><td>${esc(fmtDate(m.last_seen))}</td></tr>`).join('') || '<tr><td colspan="9" class="muted">No miners found.</td></tr>';
    el.innerHTML = `<div class="card"><div class="card-header"><h3 class="card-title">Miner Statistics</h3></div><div class="table-wrap"><table><thead><tr><th>Address</th><th>Reward</th><th>Valid</th><th>Invalid</th><th>Stale</th><th>Pending</th><th>Confirmed</th><th>Paid</th><th>Last Seen</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }
  async function renderWorkers() {
    const el = $('#page-workers'); el.innerHTML = '<div class="card muted">Loading workers...</div>';
    const d = await api('/api/admin/workers');
    const rows = (d.workers||[]).map(w => `<tr><td class="code">${esc(w.address)}</td><td>${esc(w.worker||'-')}</td><td>${esc(w.valid_shares||0)}</td><td>${esc(w.invalid_shares||0)}</td><td>${esc(w.stale_shares||0)}</td><td>${esc(w.difficulty||0)}</td><td>${esc(fmtDate(w.last_seen))}</td></tr>`).join('') || '<tr><td colspan="7" class="muted">No workers found.</td></tr>';
    el.innerHTML = `<div class="card"><div class="card-header"><h3 class="card-title">Worker Statistics</h3></div><div class="table-wrap"><table><thead><tr><th>Address</th><th>Worker</th><th>Valid</th><th>Invalid</th><th>Stale</th><th>Difficulty</th><th>Last Seen</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }
  async function renderPayments() {
    const el = $('#page-payments'); el.innerHTML = '<div class="card muted">Loading payments...</div>';
    const d = await api('/api/admin/payments');
    const rows = (d.payments||[]).map(p => `<tr><td>${esc(fmtDate(p.ts))}</td><td class="code">${esc(p.address)}</td><td>${esc(p.amount)}</td><td class="code">${esc(p.txid||'-')}</td><td>${statusBadge(p.status||'pending')}</td></tr>`).join('') || '<tr><td colspan="5" class="muted">No payment records. Payout transaction processing depends on wallet/RPC integration and chain-specific rules.</td></tr>';
    el.innerHTML = `<div class="card"><div class="card-header"><h3 class="card-title">Payment Management</h3></div><div class="alert warn small">Payment records are shown from the pool database. Automatic on-chain payout execution requires chain-specific wallet/RPC integration and confirmation handling; this panel manages and displays available records.</div><div class="table-wrap"><table><thead><tr><th>Time</th><th>Address</th><th>Amount</th><th>TxID</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
  }

  async function renderMonitoring() {
    const el = $('#page-monitoring'); el.innerHTML = '<div class="card muted">Loading monitoring...</div>';
    const d = await api('/api/admin/monitoring');
    const m = d.monitoring || {}; const st = d.status || {}; const snap = d.snapshot || {};
    el.innerHTML = `
      <div class="grid grid-4 mb-2">
        ${card('CPU Load (1m)', (m.cpu&&m.cpu.loadavg?Number(m.cpu.loadavg[0]).toFixed(2):'-'), `${m.cpu&&m.cpu.cores||'-'} cores`)}
        ${card('RAM Used', bytes(m.ram&&m.ram.used), `${m.ram?m.ram.usagePercent.toFixed(1)+'%':''}`)}
        ${card('System Uptime', Math.floor((m.uptime&&m.uptime.system)||0)+'s', 'Host uptime')}
        ${card('Process Uptime', Math.floor((m.uptime&&m.uptime.process)||0)+'s', 'Pool process')}
      </div>
      <div class="grid grid-2 mb-2">
        <div class="card"><div class="card-header"><h3 class="card-title">Service Status</h3></div>
          <table style="min-width:0"><tbody>
            ${Object.entries(st).map(([k,v])=>`<tr><th>${esc(k)}</th><td>${statusBadge(v)}</td></tr>`).join('')}
          </tbody></table>
        </div>
        <div class="card"><div class="card-header"><h3 class="card-title">Resource Details</h3></div>
          <table style="min-width:0"><tbody>
            <tr><th>Hostname</th><td>${esc(m.hostname||'-')}</td></tr>
            <tr><th>Platform</th><td>${esc(m.platform||'-')} ${esc(m.arch||'')}</td></tr>
            <tr><th>Node.js</th><td>${esc(m.node||'-')}</td></tr>
            <tr><th>Total RAM</th><td>${esc(bytes(m.ram&&m.ram.total))}</td></tr>
            <tr><th>Free RAM</th><td>${esc(bytes(m.ram&&m.ram.free))}</td></tr>
            <tr><th>Process RSS</th><td>${esc(bytes(m.ram&&m.ram.process&&m.ram.process.rss))}</td></tr>
            <tr><th>Heap Used</th><td>${esc(bytes(m.ram&&m.ram.process&&m.ram.process.heapUsed))}</td></tr>
            <tr><th>Disk</th><td>${esc((m.disk&&m.disk.note)||'N/A')}</td></tr>
          </tbody></table>
        </div>
      </div>
      <div class="card"><div class="card-header"><h3 class="card-title">Pool Snapshot</h3></div><pre>${esc(JSON.stringify(snap, null, 2))}</pre></div>`;
  }

  function downloadText(filename, text) {
    const blob = new Blob([text], {type:'text/plain;charset=utf-8'});
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click(); setTimeout(()=>URL.revokeObjectURL(a.href), 1000);
  }

  async function renderLogs() {
    const el = $('#page-logs');
    el.innerHTML = `
      <div class="card mb-2"><div class="card-header"><h3 class="card-title">Log Viewer</h3></div>
        <div class="toolbar">
          <select id="log-type"><option value="app">Application/System Logs</option><option value="audit">Admin Activity Logs</option><option value="auth">Authentication Logs</option><option value="config">Configuration Changes</option></select>
          <select id="log-category"><option value="">All categories</option><option value="system">System</option><option value="mining">Mining</option><option value="stratum">Stratum</option><option value="api">API</option><option value="error">Error</option><option value="auth">Auth</option><option value="admin">Admin</option><option value="configuration">Configuration</option></select>
          <select id="log-level"><option value="">All levels</option><option value="debug">Debug</option><option value="info">Info</option><option value="warn">Warn</option><option value="error">Error</option></select>
          <input id="log-q" class="grow" placeholder="Search logs..." />
          <button class="btn" id="log-refresh">Filter</button>
          <button class="btn" id="log-download">Download</button>
          <button class="btn danger" id="log-clear" ${writeDisabledAttr()}>Clear</button>
        </div>
        <div class="small muted mb-1">Real-time-style viewer (refresh/filter). Admin-only access. Includes system, mining/stratum, API, error, admin activity, configuration, and authentication logs.</div>
        <div class="table-wrap"><table id="logs-table"><thead><tr><th>Time</th><th>Level/Result</th><th>Category</th><th>User/IP</th><th>Message / Action</th></tr></thead><tbody id="logs-body"><tr><td colspan="5" class="muted">Loading...</td></tr></tbody></table></div>
      </div>`;

    async function loadLogs() {
      const params = new URLSearchParams();
      params.set('type', $('#log-type').value);
      if ($('#log-category').value) params.set('category', $('#log-category').value);
      if ($('#log-level').value) params.set('level', $('#log-level').value);
      if ($('#log-q').value.trim()) params.set('q', $('#log-q').value.trim());
      params.set('limit', '300');
      const d = await api('/api/admin/logs?' + params.toString());
      state.logs = d.items || [];
      const rows = state.logs.map(l => {
        const lr = (l.level || (l.success === 1 ? 'success' : l.success === 0 ? 'failed' : '-'));
        const cat = l.category || l.action || '-';
        const who = [l.username, l.ip].filter(Boolean).join(' / ') || '-';
        const msg = l.message || l.action || l.reason || '';
        const details = l.details ? (typeof l.details === 'string' ? l.details : JSON.stringify(l.details)) : (l.meta ? JSON.stringify(l.meta) : '');
        const lvlClass = ['error','failed'].includes(String(lr).toLowerCase()) ? 'bad' : ['warn','warning'].includes(String(lr).toLowerCase()) ? 'warn' : ['success','info','ok'].includes(String(lr).toLowerCase()) ? 'ok' : 'info';
        return `<tr><td>${esc(fmtDate(l.ts))}</td><td><span class="badge ${lvlClass}">${esc(lr)}</span></td><td>${esc(cat)}</td><td class="small">${esc(who)}</td><td><div>${esc(msg)}</div>${details && details!=='{}'?`<div class="small muted code">${esc(details)}</div>`:''}</td></tr>`;
      }).join('') || '<tr><td colspan="5" class="muted">No logs found.</td></tr>';
      $('#logs-body').innerHTML = rows;
    }

    $('#log-refresh').onclick = () => loadLogs().catch(e=>toast(e.message,'error'));
    $('#log-download').onclick = () => {
      const text = state.logs.map(l => `[${fmtDate(l.ts)}] ${l.level||l.success||''} ${l.category||''} ${l.username||''} ${l.action||l.message||l.reason||''} ${JSON.stringify(l.details||l.meta||{})}`).join('\n');
      downloadText(`logs-${$('#log-type').value}-${Date.now()}.txt`, text || 'No logs');
    };
    $('#log-clear').onclick = () => {
      showModal(`<h3 class="card-title mb-1">Clear Logs</h3><p class="muted">Clear logs for selected type/category? This cannot be undone.</p><div class="form-actions"><button class="btn danger" id="confirm-clear-logs">Clear</button><button class="btn" id="cancel-modal">Cancel</button></div>`);
      $('#cancel-modal').onclick = hideModal;
      $('#confirm-clear-logs').onclick = async () => {
        try { await api('/api/admin/logs/clear', {method:'POST', body:{type: $('#log-type').value, category: $('#log-category').value || null}}); hideModal(); toast('Logs cleared'); loadLogs(); }
        catch(e){ toast(e.message,'error'); }
      };
    };
    ['log-type','log-category','log-level'].forEach(id => { const n=$('#'+id); if(n) n.onchange = () => loadLogs().catch(e=>toast(e.message,'error')); });
    await loadLogs();
  }

  async function renderUsers() {
    const el = $('#page-users');
    if (!(role()==='superadmin' || role()==='admin' || role()==='administrator')) {
      el.innerHTML = '<div class="card">You do not have permission to manage admin users.</div>'; return;
    }
    el.innerHTML = '<div class="card muted">Loading users...</div>';
    const d = await api('/api/admin/users');
    state.users = d.users || [];
    const rows = state.users.map(u => `<tr><td>${esc(u.username)}</td><td><span class="badge info">${esc(u.role)}</span></td><td>${esc(fmtDate(u.last_login))}</td><td>${esc(fmtDate(u.updated_at||u.created_at))}</td><td><div class="flex gap-1 wrap"><button class="btn sm" data-edit-user="${u.id}" ${writeDisabledAttr()}>Edit</button><button class="btn sm danger" data-del-user="${u.id}" ${writeDisabledAttr()}>Delete</button></div></td></tr>`).join('') || '<tr><td colspan="5" class="muted">No users.</td></tr>';
    el.innerHTML = `<div class="card"><div class="card-header"><h3 class="card-title">Admin Users</h3><button class="btn primary" id="add-user-btn" ${writeDisabledAttr()}>Create Admin</button></div>
      <div class="alert info small">Roles: <strong>Super Admin</strong>, <strong>Administrator</strong>, <strong>Viewer</strong>. Access is enforced server-side with role-based authorization and audited actions.</div>
      <div class="table-wrap"><table><thead><tr><th>Username</th><th>Role</th><th>Last Login</th><th>Updated</th><th>Actions</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;

    $('#add-user-btn')?.addEventListener('click', () => openUserModal());
    $$('[data-edit-user]').forEach(b => b.addEventListener('click', () => openUserModal(state.users.find(x=>String(x.id)===String(b.dataset.editUser)))));
    $$('[data-del-user]').forEach(b => b.addEventListener('click', () => {
      const u = state.users.find(x=>String(x.id)===String(b.dataset.delUser)); if(!u) return;
      showModal(`<h3 class="card-title mb-1">Delete User</h3><p class="muted">Delete admin user <strong>${esc(u.username)}</strong>?</p><div class="form-actions"><button class="btn danger" id="confirm-del-user">Delete</button><button class="btn" id="cancel-modal">Cancel</button></div>`);
      $('#cancel-modal').onclick = hideModal;
      $('#confirm-del-user').onclick = async () => { try { await api(`/api/admin/users/${u.id}`, {method:'DELETE'}); hideModal(); toast('User deleted'); renderUsers(); } catch(e){ toast(e.message,'error'); } };
    }));
  }

  function openUserModal(user = null) {
    if (!canWrite()) return toast('Read-only role cannot modify users', 'warn');
    showModal(`<div class="card-header"><h3 class="card-title">${user?'Edit Admin User':'Create Admin User'}</h3></div>
      <form id="user-form">
        <div class="form-grid">
          <div class="form-group"><label>Username</label><input name="username" value="${esc(user?user.username:'')}" required /></div>
          <div class="form-group"><label>Role</label><select name="role"><option value="viewer" ${user&&user.role==='viewer'?'selected':''}>Viewer</option><option value="admin" ${user&&(user.role==='admin'||user.role==='administrator')?'selected':''}>Administrator</option><option value="superadmin" ${user&&user.role==='superadmin'?'selected':''}>Super Admin</option></select></div>
          <div class="form-group" style="grid-column:1/-1"><label>${user?'New Password (leave blank to keep current)':'Password'}</label><input name="password" type="password" ${user?'':'required'} minlength="8" /></div>
        </div>
        <div class="form-actions"><button class="btn primary" type="submit">Save</button><button class="btn" type="button" id="cancel-modal">Cancel</button></div>
      </form>`);
    $('#cancel-modal').onclick = hideModal;
    $('#user-form').onsubmit = async (e) => {
      e.preventDefault();
      try {
        const fd = new FormData(e.target);
        const body = {username: (fd.get('username')||'').toString().trim(), role: (fd.get('role')||'viewer').toString()};
        const pw = (fd.get('password')||'').toString();
        if (pw) body.password = pw;
        if (user) await api(`/api/admin/users/${user.id}`, {method:'PATCH', body}); else await api('/api/admin/users', {method:'POST', body});
        hideModal(); toast(user?'User updated':'User created'); renderUsers();
      } catch (err) { toast(err.message, 'error'); }
    };
  }

  async function renderSecurity() {
    const el = $('#page-security');
    const d = await api('/api/admin/settings');
    const s = d.settings || {};
    el.innerHTML = `
      <div class="grid grid-2">
        <div class="card"><div class="card-header"><h3 class="card-title">Security Settings</h3></div>
          <form id="security-form">
            <div class="form-group"><label>Admin Session Timeout (minutes)</label><input name="session_timeout_minutes" type="number" min="5" max="1440" value="${esc(s.session_timeout_minutes ?? 60)}" ${writeDisabledAttr()}></div>
            <div class="alert ok small">Enabled protections: secure password hashing (scrypt), HttpOnly session cookies, CSRF tokens for mutating admin API requests, role-based access control, login rate limiting, server-side authorization, and audit/auth logging.</div>
            <div class="alert warn small">Sensitive credentials (RPC/database/API/private keys) are not exposed in plaintext by admin APIs. Keep RPC and node services private and use strong secrets.</div>
            <div class="form-actions"><button class="btn primary" type="submit" ${writeDisabledAttr()}>Save Security Settings</button></div>
          </form>
        </div>
        <div class="card"><div class="card-header"><h3 class="card-title">Current Session</h3></div>
          <table style="min-width:0"><tbody>
            <tr><th>User</th><td>${esc(state.session.user.username)}</td></tr>
            <tr><th>Role</th><td>${esc(state.session.user.role)}</td></tr>
            <tr><th>Session Expires</th><td>${esc(fmtDate(state.session.expiresAt))}</td></tr>
            <tr><th>CSRF Protection</th><td><span class="badge ok">Enabled</span></td></tr>
            <tr><th>Password Storage</th><td><span class="badge ok">scrypt hash</span></td></tr>
            <tr><th>Rate Limiting</th><td><span class="badge ok">Enabled on login</span></td></tr>
          </tbody></table>
          <div class="mt-2"><button class="btn danger" id="logout-btn-2">Logout</button></div>
        </div>
      </div>`;
    $('#security-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try { await api('/api/admin/settings', {method:'POST', body:{settings:{session_timeout_minutes:Number(new FormData(e.target).get('session_timeout_minutes')||60)}}}); toast('Security settings saved'); }
      catch(err){ toast(err.message,'error'); }
    });
    $('#logout-btn-2').onclick = () => $('#logout-btn').click();
  }

  async function init() {
    try {
      await ensureSession();
    } catch (e) {
      location.href = '/admin/login';
      return;
    }

    $$('#side-nav button[data-page]').forEach(btn => btn.addEventListener('click', () => {
      navTo(btn.dataset.page);
      setAdminNav(false);
    }));
    $('#logout-btn').addEventListener('click', async () => {
      try { await api('/api/admin/logout', {method:'POST'}); } catch (_) {}
      sessionStorage.removeItem('csrfToken');
      location.href = '/admin/login';
    });
    $('#refresh-btn').addEventListener('click', () => {
      const page = (location.hash || '#dashboard').replace('#','') || 'dashboard';
      renderPage(page).catch(e=>toast(e.message,'error'));
      toast('Refreshed');
    });

    const initial = (location.hash || '#dashboard').replace('#','') || 'dashboard';
    navTo(['dashboard','coins','fees','pool-config','system-config','miners','workers','payments','monitoring','logs','users','security'].includes(initial)?initial:'dashboard');

    // light auto-refresh for dashboard
    setInterval(() => {
      const page = (location.hash || '#dashboard').replace('#','');
      if (page === 'dashboard') renderDashboard().catch(()=>{});
      if (page === 'monitoring') renderMonitoring().catch(()=>{});
    }, 15000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
