'use strict';

// LibreSpeed-compatible measurement endpoints with pool-side verification.
//
// Bytes are counted by the pool, download completion is proven against random
// payload hashes, and RTT/jitter are measured by a pool-issued ping echo. The
// wallet cannot supply measured values. Loopback/private sources are rejected
// by default so a local benchmark cannot be presented as a public connection.
// Verified pool-observed throughput is authoritative for PoI Power. The probe
// never changes PoI authorization, shares, contribution units, or rewards.

const crypto = require('crypto');
const net = require('net');
const {WORKER_PROTOCOL_CURRENT, WORKER_PROTOCOL_MIN} = require('./config');

const WORKER_JSON_MAX_BYTES = 32768;
const CHUNK_BYTES = 1024 * 1024;
const MAX_CHUNKS = 16;
const SESSION_TTL_MS = 120000;
const MAX_UPLOAD_BYTES = 64 * 1024 * 1024;
const MIN_MEASURED_BYTES = 128 * 1024;
const MIN_DURATION_MS = 50;
const MAX_DURATION_MS = 60000;
const MAX_PING_SAMPLES = 16;
const MAX_PING_RTT_MS = 10000;

function sendJson(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    ...extraHeaders,
  });
  res.end(body);
}

function sendEmpty(res, extraHeaders = {}) {
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': 2,
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    ...extraHeaders,
  });
  res.end('ok');
}

function corsHeaders(q) {
  if (!q || !q.has('cors')) return {};
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'Content-Length, Content-Type',
  };
}

function clampInt(value, fallback, min, max) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

// Current workers send protocol_version 2 and no token. Legacy v1 token fields
// are ignored here; version 2 requests that contain one are rejected.
function validateWorkerRequest(body) {
  const raw = body && (body.protocol_version != null ? body.protocol_version : body.protocolVersion);
  const version = raw == null ? 1 : Number(raw);
  if (!Number.isInteger(version) || version < WORKER_PROTOCOL_MIN || version > WORKER_PROTOCOL_CURRENT) {
    return `unsupported protocol_version: ${String(raw)}`;
  }
  if (version >= 2 && body && (body.auth_token != null || body.authToken != null)) {
    return 'auth_token/authToken is not accepted with protocol_version 2';
  }
  return null;
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (e) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function countUploadBody(req, session) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const markStart = () => {
      if (session && !session.uploadStartedAt) session.uploadStartedAt = Date.now();
    };
    const finish = (err) => {
      if (done) return;
      done = true;
      if (err) return reject(err);
      markStart();
      if (session) {
        session.uploadBytes += size;
        session.uploadLastAt = Date.now();
      }
      resolve(size);
    };
    req.on('data', (chunk) => {
      markStart();
      size += chunk.length;
      if (session) session.uploadLastAt = Date.now();
      if (size > MAX_UPLOAD_BYTES) {
        finish(new Error('Upload payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => finish());
    req.on('error', (e) => finish(e));
  });
}

function round3(v) {
  return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : 0;
}

function durationMs(startedAt, endedAt) {
  if (!startedAt || !endedAt || endedAt <= startedAt) return 0;
  const ms = endedAt - startedAt;
  return ms >= MIN_DURATION_MS && ms <= MAX_DURATION_MS ? ms : 0;
}

function normalizeIp(value) {
  const ip = String(value || '').trim();
  return ip.toLowerCase().startsWith('::ffff:') ? ip.slice(7) : ip;
}

function ipv4IsLocal(ip) {
  const p = ip.split('.').map((x) => Number(x));
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && b >= 18 && b <= 19) return true;
  if (a === 198 && b === 51 && p[2] === 100) return true;
  if (a === 203 && b === 0 && p[2] === 113) return true;
  return a >= 224;
}

function ipv6IsLocal(ip) {
  const s = ip.toLowerCase();
  if (s === '::' || s === '::1') return true;
  if (/^f[cd]/.test(s)) return true;
  if (/^fe[89ab]/.test(s)) return true;
  if (s.startsWith('2001:db8:')) return true;
  return false;
}

function isLocalAddress(value) {
  const ip = normalizeIp(value);
  const kind = net.isIP(ip);
  if (kind === 4) return ipv4IsLocal(ip);
  if (kind === 6) return ipv6IsLocal(ip);
  return true;
}

function clientAddress(req) {
  return normalizeIp(req && req.socket && req.socket.remoteAddress);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function expectedDownloadProof(hashes) {
  return sha256Hex(Array.isArray(hashes) ? hashes.join('') : '');
}

function createSpeedtestHandler({
  db, allowPrivateClients = false, attestMeasurement = null, withdrawMeasurement = null,
} = {}) {
  const sessions = new Map();

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, s] of sessions) if (s.createdAt < cutoff) sessions.delete(id);
  }, 30000);
  if (cleanup.unref) cleanup.unref();

  function config(q) {
    return {
      ok: true,
      protocol: 'librespeed-compatible',
      chunk_bytes: CHUNK_BYTES,
      max_chunks: MAX_CHUNKS,
      session_ttl_ms: SESSION_TTL_MS,
      value_source: 'pool_observed',
      private_clients_allowed: !!allowPrivateClients,
      endpoints: {
        config: 'GET /api/speedtest/config',
        session: 'POST /api/speedtest/session (worker_id required; no auth token)',
        download: 'GET /api/speedtest/garbage?session=<id>&ckSize=1',
        upload: 'POST /api/speedtest/empty?session=<id>',
        ping: 'GET/POST /api/speedtest/ping?session=<id>',
        finish: 'POST /api/speedtest/finish',
      },
      cors: !!(q && q.has('cors')),
    };
  }

  function authenticate(body) {
    if (!db || !db.authenticatePoiWorker) throw new Error('Worker authentication unavailable');
    const workerId = body && (body.worker_id || body.workerId);
    // Tokenless: worker_id alone identifies an active registered worker. Any
    // legacy auth_token supplied by an old wallet is deliberately ignored.
    return db.authenticatePoiWorker(workerId);
  }

  function sessionFor(req, sid) {
    const s = sessions.get(String(sid || ''));
    if (!s) return null;
    if (!s.clientAddress || s.clientAddress !== clientAddress(req)) return null;
    if (Date.now() - s.createdAt > SESSION_TTL_MS) {
      sessions.delete(s.id);
      return null;
    }
    return s;
  }

  async function handle(req, res, parsed) {
    const p = parsed.pathname || '/';
    const method = req.method || 'GET';
    if (!p.startsWith('/api/speedtest/')) return false;
    const q = parsed.searchParams || new URLSearchParams();
    const headers = corsHeaders(q);

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': headers['Access-Control-Allow-Origin'] || '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
        'Access-Control-Expose-Headers': 'Content-Length, Content-Type',
        'Cache-Control': 'no-store',
      });
      res.end();
      return true;
    }

    if (p === '/api/speedtest/config' && method === 'GET') {
      sendJson(res, 200, config(q), headers);
      return true;
    }

    if (p === '/api/speedtest/session' && method === 'POST') {
      const address = clientAddress(req);
      if (!allowPrivateClients && isLocalAddress(address)) {
        sendJson(res, 403, {
          ok: false,
          error: 'Measurement source is not a public network address. Local loopback probes are not recorded as real network measurements.',
        }, headers);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, WORKER_JSON_MAX_BYTES);
        const protocolError = validateWorkerRequest(body);
        if (protocolError) throw new Error(protocolError);
      } catch (e) {
        sendJson(res, 400, {ok: false, error: e.message}, headers);
        return true;
      }
      let worker;
      try {
        worker = authenticate(body);
      } catch (e) {
        sendJson(res, 401, {ok: false, error: e.message}, headers);
        return true;
      }
      const id = crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex');
      const s = {
        id,
        createdAt: Date.now(),
        workerId: worker.worker_id,
        clientAddress: address,
        downloadBytes: 0,
        uploadBytes: 0,
        downloadStartedAt: 0,
        downloadLastAt: 0,
        uploadStartedAt: 0,
        uploadLastAt: 0,
        downloadProofHashes: [],
        pingPending: null,
        rttSamples: [],
      };
      sessions.set(id, s);
      sendJson(res, 200, {
        ok: true,
        session_id: id,
        worker_id: worker.worker_id,
        chunk_bytes: CHUNK_BYTES,
        max_chunks: MAX_CHUNKS,
        value_source: 'pool_observed',
        download_url: `/api/speedtest/garbage?session=${encodeURIComponent(id)}&ckSize=1&cors=1`,
        upload_url: `/api/speedtest/empty?session=${encodeURIComponent(id)}&cors=1`,
        ping_url: `/api/speedtest/ping?session=${encodeURIComponent(id)}&cors=1`,
      }, headers);
      return true;
    }

    if (p === '/api/speedtest/garbage' && method === 'GET') {
      const s = sessionFor(req, q.get('session'));
      if (!s) {
        sendJson(res, 404, {ok: false, error: 'Measurement session not found or expired'}, headers);
        return true;
      }
      const chunks = clampInt(q.get('ckSize'), 4, 1, MAX_CHUNKS);
      const unit = crypto.randomBytes(CHUNK_BYTES);
      const payload = chunks === 1 ? unit : Buffer.concat(Array.from({length: chunks}, () => unit));
      if (!s.downloadStartedAt) s.downloadStartedAt = Date.now();
      s.downloadProofHashes.push(sha256Hex(payload));
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
        'Content-Disposition': 'attachment; filename=random.dat',
        'Content-Description': 'File Transfer',
        'Content-Transfer-Encoding': 'binary',
        'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0, s-maxage=0',
        'Pragma': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
        ...headers,
      });
      res.end(payload);
      s.downloadBytes += payload.length;
      s.downloadLastAt = Date.now();
      return true;
    }

    if (p === '/api/speedtest/empty' && method === 'GET') {
      sendEmpty(res, headers);
      return true;
    }

    if (p === '/api/speedtest/empty' && method === 'POST') {
      const s = sessionFor(req, q.get('session'));
      if (!s) {
        sendJson(res, 404, {ok: false, error: 'Measurement session not found or expired'}, headers);
        return true;
      }
      try {
        await countUploadBody(req, s);
      } catch (e) {
        if (!res.headersSent) sendJson(res, 400, {ok: false, error: e.message}, headers);
        return true;
      }
      sendEmpty(res, headers);
      return true;
    }

    if (p === '/api/speedtest/ping' && method === 'GET') {
      const s = sessionFor(req, q.get('session'));
      if (!s) {
        sendJson(res, 404, {ok: false, error: 'Measurement session not found or expired'}, headers);
        return true;
      }
      const token = crypto.randomBytes(16).toString('hex');
      s.pingPending = {token, issuedAt: Date.now()};
      sendJson(res, 200, {ok: true, ping_token: token}, headers);
      return true;
    }

    if (p === '/api/speedtest/ping' && method === 'POST') {
      const s = sessionFor(req, q.get('session'));
      if (!s) {
        sendJson(res, 404, {ok: false, error: 'Measurement session not found or expired'}, headers);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, WORKER_JSON_MAX_BYTES);
        const protocolError = validateWorkerRequest(body);
        if (protocolError) throw new Error(protocolError);
      } catch (e) {
        sendJson(res, 400, {ok: false, error: e.message}, headers);
        return true;
      }
      const token = String((body && (body.ping_token || body.pingToken)) || '');
      if (!s.pingPending || token !== s.pingPending.token) {
        sendJson(res, 400, {ok: false, error: 'Ping echo token does not match the issued challenge'}, headers);
        return true;
      }
      const rtt = Date.now() - s.pingPending.issuedAt;
      s.pingPending = null;
      if (!Number.isFinite(rtt) || rtt < 0 || rtt > MAX_PING_RTT_MS) {
        sendJson(res, 400, {ok: false, error: 'Ping echo exceeded the valid interval'}, headers);
        return true;
      }
      if (s.rttSamples.length < MAX_PING_SAMPLES) s.rttSamples.push(round3(rtt));
      sendJson(res, 200, {ok: true, measured_rtt_ms: round3(rtt), samples: s.rttSamples.length}, headers);
      return true;
    }

    if (p === '/api/speedtest/finish' && method === 'POST') {
      let body;
      try {
        body = await readJsonBody(req, WORKER_JSON_MAX_BYTES);
        const protocolError = validateWorkerRequest(body);
        if (protocolError) throw new Error(protocolError);
      } catch (e) {
        sendJson(res, 400, {ok: false, error: e.message}, headers);
        return true;
      }
      const sid = String(body.session_id || body.sessionId || q.get('session') || '');
      const s = sessionFor(req, sid);
      if (!s) {
        sendJson(res, 404, {ok: false, error: 'Measurement session not found or expired'}, headers);
        return true;
      }
      let worker;
      try {
        worker = authenticate(body);
      } catch (e) {
        sendJson(res, 401, {ok: false, error: e.message}, headers);
        return true;
      }
      if (worker.worker_id !== s.workerId) {
        sendJson(res, 403, {ok: false, error: 'Measurement session belongs to another worker'}, headers);
        return true;
      }
      sessions.delete(sid);

      const dlMs = durationMs(s.downloadStartedAt, s.downloadLastAt);
      const ulMs = durationMs(s.uploadStartedAt, s.uploadLastAt);
      const enoughData = s.downloadBytes >= MIN_MEASURED_BYTES && s.uploadBytes >= MIN_MEASURED_BYTES;
      const proof = String((body && (body.download_proof || body.downloadProof)) || '').trim().toLowerCase();
      const proofValid = /^[0-9a-f]{64}$/.test(proof) && proof === expectedDownloadProof(s.downloadProofHashes);
      if (!dlMs || !ulMs || !enoughData || !proofValid) {
        const error = !proofValid
          ? 'Download proof did not match pool-observed payload bytes'
          : 'Measurement did not transfer enough data in a valid interval';
        const out = {
          ok: false,
          error,
          measured_download_bytes: s.downloadBytes,
          measured_upload_bytes: s.uploadBytes,
          download_duration_ms: dlMs,
          upload_duration_ms: ulMs,
          value_source: 'pool_observed',
        };
        if (db && db.recordPoiMeasurement) {
          try {
            db.recordPoiMeasurement({
              workerId: worker.worker_id,
              status: 'failed',
              reason: error,
            });
          } catch (_) {}
        }
        sendJson(res, 400, out, headers);
        return true;
      }

      const measuredDownloadMbps = round3((s.downloadBytes * 8) / dlMs / 1000);
      const measuredUploadMbps = round3((s.uploadBytes * 8) / ulMs / 1000);
      const samples = s.rttSamples;
      const rttMs = samples.length ? round3(samples.reduce((a, b) => a + b, 0) / samples.length) : -1;
      const jitterMs = samples.length > 1
        ? round3(Math.max(...samples) - Math.min(...samples))
        : -1;
      let record = null;
      if (db && db.recordPoiMeasurement) {
        try {
          record = db.recordPoiMeasurement({
            workerId: worker.worker_id,
            status: 'measured',
            downloadMbps: measuredDownloadMbps,
            uploadMbps: measuredUploadMbps,
            rttMs,
            jitterMs,
            downloadBytes: s.downloadBytes,
            uploadBytes: s.uploadBytes,
            durationMs: Math.max(dlMs, ulMs),
            evidenceHash: body.evidence_hash_hex || body.evidenceHashHex || '',
          });
        } catch (e) {
          sendJson(res, 400, {ok: false, error: e.message}, headers);
          return true;
        }
      }
      // Only pool-counted bytes and pool-measured intervals feed the Core
      // attestation. Client-supplied Mbps are never accepted or forwarded.
      const downloadBytesPerSec = Math.round(s.downloadBytes * 1000 / dlMs);
      const uploadBytesPerSec = Math.round(s.uploadBytes * 1000 / ulMs);
      const sampleAtMs = Date.now();
      let attestationStatus = 'not_available';
      let attestationReason = 'No Core attestation callback is configured for this pool.';
      if (typeof attestMeasurement === 'function') {
        try {
          const attestation = await attestMeasurement({
            workerId: worker.worker_id,
            downloadBytesPerSec,
            uploadBytesPerSec,
            sampleAtMs,
          });
          if (attestation && attestation.ok === true) {
            attestationStatus = 'accepted';
            attestationReason = attestation.reason || 'Core accepted the pool-verified throughput attestation.';
          } else {
            attestationStatus = 'failed';
            attestationReason = attestation && attestation.reason
              ? String(attestation.reason)
              : 'Core rejected the pool-verified throughput attestation.';
          }
        } catch (e) {
          attestationStatus = 'failed';
          attestationReason = `Core attestation failed: ${e && e.message ? e.message : String(e)}`;
        }
      }
      const attestationOk = attestationStatus !== 'failed';
      sendJson(res, 200, {
        ok: attestationOk,
        error: attestationOk ? undefined : attestationReason,
        session_id: sid,
        worker_id: worker.worker_id,
        value_source: 'pool_observed',
        download_proof_verified: true,
        measured_download_mbps: measuredDownloadMbps,
        measured_upload_mbps: measuredUploadMbps,
        measured_download_bytes: s.downloadBytes,
        measured_upload_bytes: s.uploadBytes,
        measured_download_bytes_per_sec: downloadBytesPerSec,
        measured_upload_bytes_per_sec: uploadBytesPerSec,
        download_duration_ms: dlMs,
        upload_duration_ms: ulMs,
        measured_rtt_ms: rttMs >= 0 ? rttMs : null,
        measured_jitter_ms: jitterMs >= 0 ? jitterMs : null,
        rtt_source: 'pool_ping_echo',
        ping_samples: samples.length,
        declaration_status: record ? record.declaration_status : 'not_available',
        declaration_warning: record ? record.declaration_warning : '',
        attestation_status: attestationStatus,
        attestation_reason: attestationReason,
        sample_at_ms: sampleAtMs,
        note: 'Verified pool-observed throughput is authoritative for PoI Power; authorization and rewards are unchanged.',
      }, headers);
      return true;
    }

    sendJson(res, 404, {ok: false, error: 'Speedtest endpoint not found'}, headers);
    return true;
  }

  return {
    handle, sessions, config: () => config(), cleanup: () => clearInterval(cleanup),
    attestMeasurement, withdrawMeasurement,
  };
}

module.exports = {
  createSpeedtestHandler,
  CHUNK_BYTES,
  MAX_CHUNKS,
  isLocalAddress,
  normalizeIp,
  expectedDownloadProof,
};
