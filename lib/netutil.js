'use strict';

const os = require('os');

function getLanIPv4() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const ifname of Object.keys(nets)) {
    for (const net of nets[ifname] || []) {
      if (net && net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return Array.from(new Set(out));
}

function getPublicHost(cfg) {
  return String((cfg && cfg.pool && cfg.pool.public_host) || '').trim();
}

function getDashboardAccessUrls(cfg) {
  if (!cfg || !cfg.dashboard) return [];
  const port = cfg.dashboard.port || 3000;
  const host = String(cfg.dashboard.host || '0.0.0.0');
  const urls = [];
  const publicHost = getPublicHost(cfg);
  if (publicHost) urls.push(`http://${publicHost}:${port}`);
  if (host && host !== '0.0.0.0' && host !== '::' && host !== '') {
    urls.push(`http://${host}:${port}`);
  } else {
    urls.push(`http://127.0.0.1:${port}`);
    for (const ip of getLanIPv4()) urls.push(`http://${ip}:${port}`);
  }
  return Array.from(new Set(urls));
}

function getStratumEndpointHint(cfg) {
  if (!cfg || !cfg.stratum) return 'stratum+tcp://pool.phantomx.biz.id:3333';
  const port = cfg.stratum.port || 3333;
  const publicHost = getPublicHost(cfg);
  if (publicHost) return `stratum+tcp://${publicHost}:${port}`;
  const host = String(cfg.stratum.host || '0.0.0.0');
  if (host && host !== '0.0.0.0' && host !== '::' && host !== '') {
    return `stratum+tcp://${host}:${port}`;
  }
  const ip = getLanIPv4()[0] || 'pool.phantomx.biz.id';
  return `stratum+tcp://${ip}:${port}`;
}

module.exports = { getLanIPv4, getDashboardAccessUrls, getStratumEndpointHint };
