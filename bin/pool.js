#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const http = require('http');

const root = path.resolve(__dirname, '..');
const configPath = process.env.POOL_CONFIG || path.join(root, 'config', 'pool.yaml');
const pidFile = path.join(root, 'data', 'pool.pid');

function ensureData() { fs.mkdirSync(path.join(root, 'data'), {recursive: true}); fs.mkdirSync(path.join(root, 'data', 'logs'), {recursive: true}); }

function readPid() {
  try { return parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10) || null; } catch (_) { return null; }
}
function isRunning(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (_) { return false; }
}

function loadCfg() {
  // lazy require deps (yaml) after install
  const {loadConfig} = require('../lib/config');
  return loadConfig(configPath);
}

function fetchStatus(cfg) {
  return new Promise((resolve) => {
    if (!cfg || !cfg.dashboard) return resolve(null);
    const req = http.get({hostname: cfg.dashboard.host === '0.0.0.0' ? '127.0.0.1' : cfg.dashboard.host, port: cfg.dashboard.port, path: '/api/status', timeout: 1500}, (res) => {
      let d=''; res.on('data', c=>d+=c); res.on('end', ()=>{ try{resolve(JSON.parse(d));}catch(_){resolve(null);} });
    });
    req.on('error', ()=>resolve(null));
    req.on('timeout', ()=>{ req.destroy(); resolve(null); });
  });
}

async function cmdStart(args) {
  const foreground = args.includes('--foreground') || args.includes('-f');
  ensureData();
  let pid = readPid();
  if (pid && !isRunning(pid)) {
    try { fs.unlinkSync(pidFile); } catch (_) {}
    pid = null;
  }
  if (pid && pid !== process.pid && isRunning(pid)) {
    console.log('Pool is already running (PID ' + pid + ')');
    return;
  }
  if (foreground) {
    // Unified process: Next.js web + Admin Panel + backend APIs + Stratum.
    const {start} = require('../web/server.js');
    const cfg = loadCfg();
    const security = cfg.security_services || {};
    if (security.enabled && security.require_policy_authority) {
      const securityServices = require('../lib/security-services');
      try {
        cfg._signed_anti_sybil_policy = await securityServices.fetchSignedPolicy(cfg);
      } catch (e) {
        throw new Error(`security_services policy fail-closed: ${e && e.message ? e.message : String(e)}`);
      }
    }
    fs.writeFileSync(pidFile, String(process.pid));
    await start({config: cfg, dev: args.includes('--dev')});
    return; // keep running
  }
  const out = fs.openSync(path.join(root, 'data', 'logs', 'pool.out.log'), 'a');
  const err = fs.openSync(path.join(root, 'data', 'logs', 'pool.out.log'), 'a');
  const child = spawn(process.execPath, [__filename, 'start', '--foreground'], {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, err],
    env: {...process.env, POOL_CONFIG: configPath},
    windowsHide: true,
  });
  fs.writeFileSync(pidFile, String(child.pid));
  child.unref();
  console.log('Pool started (PID ' + child.pid + '). Use `pool status` or `pool logs`.');
  try {
    const cfg = loadCfg();
    const netutil = require('../lib/netutil');
    const urls = netutil.getDashboardAccessUrls(cfg);
    if (urls.length) console.log('Dashboard URL:', urls.join(', '));
    const publicHost = (cfg.pool && cfg.pool.public_host) || 'pool.phantomx.biz.id';
    console.log('Note: public endpoints are http://' + publicHost + ':' + (cfg.dashboard && cfg.dashboard.port || 3000) + ' and ' + netutil.getStratumEndpointHint(cfg) + ' (not 127.0.0.1). Point DNS/proxy to this server and allow the dashboard/stratum ports.');
  } catch (_) {}
}

async function cmdStop() {
  const pid = readPid();
  if (!pid || !isRunning(pid)) { console.log('Pool is not running.'); try{fs.unlinkSync(pidFile);}catch(_){}; return; }
  try { process.kill(pid, 'SIGTERM'); } catch (e) { console.log('Failed to stop:', e.message); return; }
  const start = Date.now();
  while (Date.now() - start < 10000) {
    if (!isRunning(pid)) break;
    await new Promise(r=>setTimeout(r, 300));
  }
  if (isRunning(pid) && process.platform !== 'win32') { try { process.kill(pid, 'SIGKILL'); } catch(_){} }
  try { fs.unlinkSync(pidFile); } catch(_){}
  console.log('Pool stopped.');
}

async function cmdStatus() {
  const pid = readPid();
  const running = isRunning(pid);
  console.log('Process:', running ? ('RUNNING (PID ' + pid + ')') : 'STOPPED');
  try {
    const cfg = loadCfg();
    const st = await fetchStatus(cfg);
    if (st) {
      console.log('Dashboard:', 'OK', `${cfg.dashboard.host}:${cfg.dashboard.port}`);
      try {
        const netutil = require('../lib/netutil');
        const urls = netutil.getDashboardAccessUrls(cfg);
        if (urls.length) console.log('Dashboard URL:', urls.join(', '));
      } catch (_) {}
      console.log('RPC:', st.rpc && st.rpc.ok ? ('OK' + (st.rpc.endpoint ? ' ' + st.rpc.endpoint : '')) : ('ERR - ' + (st.rpc && st.rpc.lastError || 'n/a')));
      console.log('Algorithm helper:', st.algorithmReady ? 'READY' : 'NOT READY');
      console.log('Stratum:', st.stratum && st.stratum.ok ? `OK ${st.stratum.host}:${st.stratum.port}` : 'NOT LISTENING');
      console.log('Height:', st.network && st.network.height != null ? st.network.height : 'n/a');
      console.log('Miners:', st.pool && st.pool.miners != null ? st.pool.miners : 0, 'Workers:', st.pool && st.pool.workers != null ? st.pool.workers : 0);
      console.log('Shares accepted/rejected/stale:', `${st.pool&&st.pool.accepted||0}/${st.pool&&st.pool.rejected||0}/${st.pool&&st.pool.stale||0}`);
      console.log('Blocks found:', st.pool && st.pool.blocksFound != null ? st.pool.blocksFound : 0);
    } else {
      console.log('Dashboard/API: unreachable (it may not be ready yet or the dashboard is disabled).');
    }
  } catch (e) {
    console.log('Detailed status unavailable:', e.message);
  }
}

function cmdLogs(args) {
  const logFile = path.join(root, 'data', 'logs', 'pool.log');
  const outFile = path.join(root, 'data', 'logs', 'pool.out.log');
  const file = fs.existsSync(logFile) ? logFile : outFile;
  if (!fs.existsSync(file)) { console.log('No logs yet.'); return; }
  if (args.includes('-f') || args.includes('--follow')) {
    const {spawnSync} = require('child_process');
    if (process.platform === 'win32') {
      // simple tail loop
      let pos = Math.max(0, fs.statSync(file).size - 4000);
      console.log('--- tail -f (Ctrl+C to exit) ---');
      const timer = setInterval(()=>{
        try {
          const st = fs.statSync(file);
          if (st.size < pos) pos = 0;
          if (st.size > pos) {
            const fd = fs.openSync(file,'r');
            const buf = Buffer.alloc(st.size - pos);
            fs.readSync(fd, buf, 0, buf.length, pos);
            fs.closeSync(fd);
            process.stdout.write(buf.toString('utf8'));
            pos = st.size;
          }
        } catch(_){}
      }, 500);
      process.on('SIGINT', ()=>{ clearInterval(timer); process.exit(0); });
      return;
    } else {
      const p = spawn('tail', ['-n','100','-f', file], {stdio:'inherit'});
      p.on('exit', code=>process.exit(code||0));
      return;
    }
  }
  const n = 100;
  const data = fs.readFileSync(file, 'utf8');
  const lines = data.split(/\r?\n/);
  console.log(lines.slice(-n).join('\n'));
}

function cmdConfig() {
  const editor = process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'nano');
  const {spawnSync} = require('child_process');
  spawnSync(editor, [configPath], {stdio: 'inherit', shell: process.platform === 'win32'});
}

async function cmdUpdate() {
  console.log('Update: pull the latest source in the install directory, rebuild the algorithm helper if needed, then run `pool restart`.');
  console.log('Linux:   git pull && npm install --omit=dev && npm --prefix web install && npm --prefix web run build && npm run build:algo && sudo systemctl restart phantomx-pool');
  console.log('Windows: git pull; npm install --omit=dev; npm --prefix web install; npm --prefix web run build; npm run build:algo; Restart-Service phantomx-pool (if installed)');
}

async function cmdUninstall() {
  console.log('Use scripts/uninstall.sh (Linux) or scripts/uninstall.ps1 (Windows) for a safe uninstall.');
}

async function cmdInstallHint() {
  console.log('Use the installer:');
  console.log('  Windows: .\\scripts\\install.ps1');
  console.log('  Linux:   sudo ./scripts/install.sh');
}

async function main() {
  const [,, cmd, ...rest] = process.argv;
  switch (cmd) {
    case 'start': return cmdStart(rest);
    case 'stop': return cmdStop();
    case 'restart': await cmdStop(); return cmdStart(rest);
    case 'status': return cmdStatus();
    case 'logs': return cmdLogs(rest);
    case 'config': return cmdConfig();
    case 'update': return cmdUpdate();
    case 'uninstall': return cmdUninstall();
    case 'install': return cmdInstallHint();
    case 'help': case undefined: case '-h': case '--help':
      console.log(`PhantomX Pool CLI
Usage: pool <command>
  start [--foreground]   Start web/admin (port 3000) + backend + stratum
  stop                   Stop the pool
  restart                Restart the pool
  status                 Pool and component status
  logs [-f]              Show logs
  config                 Edit config/pool.yaml
  update                 Update instructions
  uninstall              Uninstall instructions`);
      return;
    default:
      console.error('Unknown command:', cmd);
      process.exit(1);
  }
}

main().catch(e => { console.error(e.message || e); process.exit(1); });
