'use strict';

// Durable producer-side audit delivery for the PhantomX security audit sink.
//
// The audit sink enforces a strict seq/prev_hash/event_hash chain and does not
// keep a producer-side outbox. This module owns that outbox:
//
//   * every event is appended to a local JSONL spool and fsynced before the
//     caller is told it was recorded (fail-closed enqueue);
//   * events are delivered in chain order and only marked delivered after the
//     sink acknowledges them;
//   * delivery retries with exponential backoff, and the spool survives
//     restarts;
//   * the spool is compacted after the delivery checkpoint advances so it does
//     not grow without bound.
//
// At-least-once delivery is safe because the audit sink acknowledges an exact
// retry of its last accepted event idempotently and still rejects conflicting
// reuse of a sequence number.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const GENESIS_HASH = '0'.repeat(64);

function truthy(value) {
  return value === true || value === 'true' || Number(value) === 1;
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

// Recursively serialize with sorted object keys and no whitespace. The audit
// sink hashes the serde_json rendering of `object`; serde_json's default map is
// key-sorted, so sorting here keeps the producer and sink in agreement.
function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

function canonicalEventMaterial(event, objectJson) {
  return `seq=${event.seq}|ts=${event.ts}|type=${event.event_type}|actor=${event.actor}|` +
    `action=${event.action}|result=${event.result}|object=${objectJson}|prev=${event.prev_hash}`;
}

function eventHash(event) {
  return sha256Hex(Buffer.from(canonicalEventMaterial(event, stableStringify(event.object || {})), 'utf8'));
}

function isLowerHex64(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function fsyncDirectory(dir) {
  // Directory fsync makes a rename durable on POSIX. Best-effort on platforms
  // that do not permit opening a directory for reading.
  let fd = null;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (_) {
    // Ignore: the file itself was already fsynced.
  } finally {
    if (fd != null) {
      try { fs.closeSync(fd); } catch (_) {}
    }
  }
}

function defaultState() {
  return {
    base_seq: 0,
    base_hash: GENESIS_HASH,
    delivered_seq: 0,
    delivered_hash: GENESIS_HASH,
  };
}

function validateState(state) {
  if (!state || typeof state !== 'object') throw new Error('audit state is not an object');
  for (const key of ['base_seq', 'delivered_seq']) {
    if (!Number.isSafeInteger(state[key]) || state[key] < 0) {
      throw new Error(`audit state ${key} is invalid`);
    }
  }
  for (const key of ['base_hash', 'delivered_hash']) {
    if (!isLowerHex64(state[key])) throw new Error(`audit state ${key} is invalid`);
  }
  if (state.base_seq > state.delivered_seq) {
    throw new Error('audit state base sequence is ahead of the delivery checkpoint');
  }
  return state;
}

function createSecurityAudit(cfg, opts = {}) {
  const security = (cfg && cfg.security_services) || {};
  const enabled = truthy(security.enabled) && Boolean(String(security.audit_sink_url || '').trim());
  const required = truthy(security.require_audit_sink);
  const spoolPath = String(opts.spoolPath || security.audit_spool_path || './data/security/audit-spool.jsonl');
  const statePath = String(opts.statePath || security.audit_state_path || './data/security/audit-spool-state.json');
  const maxEvents = Math.max(1, Number(opts.maxEvents || security.audit_spool_max_events || 100000));
  const compactAfter = Math.max(1, Math.min(maxEvents, Number(opts.compactAfter || security.audit_compact_after || 1000)));
  const flushIntervalMs = Math.max(100, Number(opts.flushIntervalMs || security.audit_flush_interval_ms || 1000));
  const maxRetryMs = Math.max(flushIntervalMs, Number(opts.maxRetryMs || security.audit_max_retry_ms || 60000));
  const logger = opts.logger || null;
  // Injectable delivery for tests. Defaults to the real security-services
  // client, loaded lazily so a disabled audit path never touches it.
  const deliver = typeof opts.deliver === 'function'
    ? opts.deliver
    : async (event) => {
      const securityServices = require('./security-services');
      return securityServices.appendAudit(cfg, event);
    };

  let state = null;
  let events = [];
  let lastError = null;
  let flushing = false;
  let timer = null;
  let retryMs = flushIntervalMs;
  let closed = false;

  function ensureDir(filePath) {
    const dir = path.dirname(path.resolve(filePath));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  function readState() {
    let text;
    try {
      text = fs.readFileSync(statePath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw new Error(`audit spool state is unreadable: ${err.message}`);
    }
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch (err) {
      throw new Error(`audit spool state is corrupt: ${err.message}`);
    }
    return validateState(parsed);
  }

  function writeState(next) {
    validateState(next);
    const dir = ensureDir(statePath);
    const tmp = `${statePath}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(next));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, statePath);
    fsyncDirectory(dir);
  }

  function readSpool() {
    let text;
    try {
      text = fs.readFileSync(spoolPath, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return [];
      throw new Error(`audit spool is unreadable: ${err.message}`);
    }
    const out = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch (err) {
        throw new Error(`audit spool line ${i + 1} is corrupt: ${err.message}`);
      }
      out.push(event);
    }
    return out;
  }

  function appendSpool(event) {
    const dir = ensureDir(spoolPath);
    const fd = fs.openSync(spoolPath, 'a', 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(event)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fsyncDirectory(dir);
  }

  function rewriteSpool(keep) {
    const dir = ensureDir(spoolPath);
    const tmp = `${spoolPath}.tmp`;
    const body = keep.map((event) => JSON.stringify(event)).join('\n');
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, body ? `${body}\n` : '');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, spoolPath);
    fsyncDirectory(dir);
  }

  function load() {
    if (state) return;
    let loaded = readState();
    if (!loaded) {
      // No checkpoint yet. A non-empty spool without a checkpoint means we
      // cannot prove what the sink already accepted, so refuse to guess.
      const existing = readSpool();
      if (existing.length) {
        throw new Error('audit spool exists without a delivery checkpoint; refusing to replay unprovable history');
      }
      loaded = defaultState();
      writeState(loaded);
    }
    const raw = readSpool();
    let tipSeq = loaded.base_seq;
    let tipHash = loaded.base_hash;
    const kept = [];
    let deliveredHashAtCheckpoint = loaded.delivered_seq === loaded.base_seq ? loaded.base_hash : null;
    for (let i = 0; i < raw.length; i += 1) {
      const event = raw[i];
      if (!event || !Number.isSafeInteger(event.seq) || event.seq <= loaded.base_seq) continue;
      if (event.seq !== tipSeq + 1) {
        throw new Error(`audit spool sequence gap: expected ${tipSeq + 1}, got ${event.seq}`);
      }
      if (event.prev_hash !== tipHash) {
        throw new Error(`audit spool prev_hash mismatch at seq ${event.seq}`);
      }
      if (!isLowerHex64(event.event_hash) || eventHash(event) !== event.event_hash) {
        throw new Error(`audit spool event_hash mismatch at seq ${event.seq}`);
      }
      tipSeq = event.seq;
      tipHash = event.event_hash;
      kept.push(event);
      if (event.seq === loaded.delivered_seq) deliveredHashAtCheckpoint = event.event_hash;
    }
    if (loaded.delivered_seq > tipSeq) {
      throw new Error(`audit spool ends at seq ${tipSeq} but delivery checkpoint is ${loaded.delivered_seq}`);
    }
    if (loaded.delivered_seq > loaded.base_seq && deliveredHashAtCheckpoint !== loaded.delivered_hash) {
      throw new Error('audit spool does not contain the checkpointed delivered event');
    }
    state = loaded;
    events = kept;
  }

  function pendingEvents() {
    load();
    const start = Math.max(0, state.delivered_seq - state.base_seq);
    return events.slice(start);
  }

  function schedule(delay) {
    if (closed || timer || !enabled) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, Math.max(0, Number(delay) || 0));
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function flush() {
    if (!enabled) return { ok: true, delivered: 0, pending: 0 };
    if (flushing) return { ok: true, delivered: 0, pending: pendingEvents().length };
    flushing = true;
    let delivered = 0;
    try {
      for (;;) {
        const pending = pendingEvents();
        if (!pending.length) {
          retryMs = flushIntervalMs;
          lastError = null;
          return { ok: true, delivered, pending: 0 };
        }
        const event = pending[0];
        try {
          await deliver(event);
        } catch (err) {
          lastError = err && err.message ? err.message : String(err);
          schedule(retryMs);
          retryMs = Math.min(maxRetryMs, retryMs * 2);
          if (logger && typeof logger.warn === 'function') {
            logger.warn(`audit delivery failed at seq ${event.seq}: ${lastError}`);
          }
          return { ok: false, delivered, pending: pending.length, error: lastError };
        }
        state.delivered_seq = event.seq;
        state.delivered_hash = event.event_hash;
        writeState(state);
        delivered += 1;
        retryMs = flushIntervalMs;
        lastError = null;
        compact();
      }
    } finally {
      flushing = false;
    }
  }

  function compact() {
    const advance = state.delivered_seq - state.base_seq;
    if (advance < compactAfter) return;
    // Persist the new base before removing bytes from the spool. A crash after
    // the state write leaves stale lines that load() ignores (seq <= base).
    const nextBase = state.delivered_seq;
    const nextHash = state.delivered_hash;
    const next = { ...state, base_seq: nextBase, base_hash: nextHash };
    writeState(next);
    const keep = events.filter((event) => event.seq > nextBase);
    rewriteSpool(keep);
    state = next;
    events = keep;
  }

  function record(input = {}) {
    if (!enabled) return null;
    load();
    if (events.length >= maxEvents) {
      throw new Error(`audit spool is full (${events.length} pending events); refusing to record unaudited action`);
    }
    const seq = (events.length ? events[events.length - 1].seq : state.base_seq) + 1;
    const prevHash = events.length ? events[events.length - 1].event_hash : state.base_hash;
    const event = {
      seq,
      ts: Math.floor(Date.now() / 1000),
      event_type: String(input.event_type || 'POOL_SECURITY'),
      actor: String(input.actor || 'poi-pool'),
      action: String(input.action || 'unknown'),
      result: String(input.result || 'UNKNOWN'),
      object: input.object && typeof input.object === 'object' ? input.object : {},
      prev_hash: prevHash,
      event_hash: '',
    };
    event.event_hash = eventHash(event);
    appendSpool(event);
    events.push(event);
    schedule(0);
    return event;
  }

  // Record and, when the audit sink is mandatory, require the sink to accept
  // the event before the caller may proceed. The event stays spooled if the
  // sink is unreachable, so it is retried even though the action is rejected.
  async function recordRequired(input) {
    const event = record(input);
    if (!event || !required) return event;
    const result = await flush();
    if (!result.ok) {
      const err = new Error(`audit delivery is required but unavailable: ${result.error || 'sink unavailable'}`);
      err.code = 'audit_delivery_unavailable';
      throw err;
    }
    return event;
  }

  function status() {
    if (!enabled) return { enabled: false, required, pending: 0 };
    try {
      load();
      return {
        enabled: true,
        required,
        last_seq: events.length ? events[events.length - 1].seq : state.base_seq,
        delivered_seq: state.delivered_seq,
        pending: pendingEvents().length,
        last_error: lastError,
      };
    } catch (err) {
      return { enabled: true, required, pending: null, last_error: err.message };
    }
  }

  function start() {
    if (!enabled) return;
    load();
    schedule(0);
  }

  function stop() {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return { enabled, required, record, recordRequired, flush, status, start, stop, pendingEvents };
}

module.exports = {
  createSecurityAudit,
  eventHash,
  stableStringify,
  GENESIS_HASH,
};
