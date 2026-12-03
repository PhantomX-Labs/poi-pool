'use strict';

const http = require('http');
const https = require('https');
const {URL} = require('url');
const coinRpc = require('./coin_rpc');

function endpointList(network) {
  if (!network) return [];
  if (Array.isArray(network.endpoints) && network.endpoints.length) {
    return network.endpoints.map((ep) => ({
      label: ep.label || 'node',
      url: ep.url || ep.rpc_url || '',
      user: ep.user != null ? ep.user : (ep.rpc_user || ''),
      password: ep.password != null ? ep.password : (ep.rpc_password || ''),
      timeout: Number(ep.timeout) > 0 ? Number(ep.timeout) : Number(network.timeout) || 30000,
    })).filter((ep) => !!ep.url);
  }
  if (network.rpc_url) {
    return [{
      label: 'primary',
      url: network.rpc_url,
      user: network.rpc_user || '',
      password: network.rpc_password || '',
      timeout: Number(network.timeout) > 0 ? Number(network.timeout) : 30000,
    }];
  }
  return [];
}

function requestOnce(endpoint, method, params, cb) {
  let url;
  try {
    url = new URL(coinRpc.normalizeUrl(endpoint.url));
  } catch (_) {
    return cb(new Error('invalid RPC URL'));
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return cb(new Error('RPC URL must use http or https'));
  }

  let normalizedParams = params;
  if (Array.isArray(normalizedParams)) {
    if (normalizedParams.length === 0) normalizedParams = {};
    else if (normalizedParams.length === 1 && normalizedParams[0] && typeof normalizedParams[0] === 'object' && !Array.isArray(normalizedParams[0])) normalizedParams = normalizedParams[0];
    else normalizedParams = {};
  }
  if (normalizedParams == null) normalizedParams = {};
  const body = JSON.stringify({
    jsonrpc: '1.0',
    id: String(Date.now()),
    method,
    params: normalizedParams,
    ...(endpoint.password ? {token: endpoint.password} : {}),
  });
  const opts = {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: url.pathname || '/',
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body)},
    timeout: Number(endpoint.timeout) > 0 ? Number(endpoint.timeout) : 30000,
  };
  if (endpoint.user || endpoint.password) opts.auth = `${endpoint.user || ''}:${endpoint.password || ''}`;

  let settled = false;
  const done = (err, result) => {
    if (settled) return;
    settled = true;
    cb(err, result);
  };

  const transport = url.protocol === 'https:' ? https : http;
  const req = transport.request(opts, (res) => {
    let data = '';
    res.setEncoding('utf8');
    res.on('data', (chunk) => data += chunk);
    res.on('end', () => {
      let parsed;
      try { parsed = JSON.parse(data || '{}'); } catch (_) {
        return done(new Error(`invalid JSON response (HTTP ${res.statusCode})`));
      }
      if (parsed.error) return done(new Error(parsed.error.message || JSON.stringify(parsed.error)));
      if (res.statusCode >= 400) return done(new Error(`HTTP ${res.statusCode}`));
      done(null, parsed.result);
    });
  });
  req.on('timeout', () => req.destroy(new Error('timeout')));
  req.on('error', (e) => done(new Error(e.message)));
  req.write(body);
  req.end();
}

// Tries each configured endpoint in order. Auto failover lists the backup
// endpoint after the primary one, so a failed node is skipped transparently.
function callRpc(cfg, method, params, cb) {
  const endpoints = endpointList(cfg && cfg.network);
  if (!endpoints.length) {
    return cb(new Error(`RPC ${method}: no node is configured. Open Admin > Coin Management and set the coin RPC connection.`));
  }

  const failures = [];
  let index = 0;
  const next = () => {
    const endpoint = endpoints[index++];
    requestOnce(endpoint, method, params, (err, result) => {
      if (err) {
        const where = `${endpoint.label || 'node'} ${coinRpc.safeUrl(endpoint.url) || '(invalid URL)'}`;
        failures.push(`${where}: ${err.message}`);
        if (index < endpoints.length) return next();
        return cb(new Error(`RPC ${method}: all endpoints failed (${failures.join('; ')})`));
      }
      if (cfg) cfg._lastRpcEndpoint = {label: endpoint.label || 'node', url: coinRpc.safeUrl(endpoint.url)};
      cb(null, result);
    });
  };
  next();
}

function callRpcAsync(cfg, method, params) {
  return new Promise((resolve, reject) => callRpc(cfg, method, params, (err, res) => err ? reject(err) : resolve(res)));
}

function callEndpoint(endpoint, method, params) {
  return new Promise((resolve, reject) => requestOnce(endpoint, method, params, (err, res) => err ? reject(err) : resolve(res)));
}

function unwrapHash(value) {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return null;
  return value.best_block_hash || value.bestblockhash || value.blockhash || value.hash || null;
}

// Used by the Admin Panel "Test" buttons. Reads a lightweight node status and
// never returns the RPC credentials.
async function testConnection(endpoint) {
  const started = Date.now();
  if (!endpoint || !endpoint.url) return {ok: false, latency_ms: 0, error: 'No endpoint configured'};
  try {
    let info = null;
    try {
      // PhantomX Core accepts named parameters only; positional arrays are
      // ignored, which made Admin Panel tests report ok=true with empty data.
      info = await callEndpoint(endpoint, 'getblockchaininfo', {});
    } catch (_) {
      const tip = await callEndpoint(endpoint, 'getbestblockhash', {});
      info = {bestblockhash: unwrapHash(tip)};
    }
    return {
      ok: true,
      latency_ms: Date.now() - started,
      chain: info && info.chain != null ? info.chain : null,
      blocks: info && info.blocks != null ? info.blocks : null,
      bestblockhash: info && info.bestblockhash != null ? info.bestblockhash : null,
    };
  } catch (e) {
    return {ok: false, latency_ms: Date.now() - started, error: e && e.message ? e.message : String(e)};
  }
}

module.exports = {callRpc, callRpcAsync, callEndpoint, testConnection};
