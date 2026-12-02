'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createSecurityAudit, stableStringify } = require('../lib/security-audit');

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `phx-audit-${tag}-`));
}

function mkCfg(dir, overrides = {}) {
  return {
    security_services: {
      enabled: true,
      audit_sink_url: 'https://audit.example',
      require_audit_sink: false,
      audit_spool_path: path.join(dir, 'spool.jsonl'),
      audit_state_path: path.join(dir, 'state.json'),
      audit_flush_interval_ms: 10,
      audit_max_retry_ms: 20,
      audit_compact_after: 2,
      audit_spool_max_events: 100,
      ...overrides,
    },
  };
}

async function waitFor(predicate, timeoutMs = 2000) {
  const start = Date.now();
  for (;;) {
    if (predicate()) return;
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

(async () => {
  // stableStringify sorts object keys recursively so producer hash matches serde_json.
  assert.strictEqual(stableStringify({b: 1, a: {d: 2, c: 3}}), '{"a":{"c":3,"d":2},"b":1}');

  // Basic enqueue + delivery + checkpoint.
  {
    const dir = tmpDir('basic');
    const delivered = [];
    const audit = createSecurityAudit(mkCfg(dir), {
      deliver: async (event) => { delivered.push(event.seq); return {accepted: true, seq: event.seq}; },
    });
    audit.start();
    const e1 = audit.record({event_type: 'T', actor: 'a', action: 'x', result: 'OK', object: {k: 'v'}});
    const e2 = audit.record({event_type: 'T', actor: 'a', action: 'y', result: 'OK', object: {k: 'v2'}});
    assert.strictEqual(e1.seq, 1);
    assert.strictEqual(e2.seq, 2);
    await waitFor(() => delivered.length === 2);
    await audit.flush();
    const st = audit.status();
    assert.strictEqual(st.delivered_seq, 2);
    assert.strictEqual(st.pending, 0);
    audit.stop();
    fs.rmSync(dir, {recursive: true, force: true});
  }

  // Restart recovers undelivered events from spool and preserves chain.
  {
    const dir = tmpDir('restart');
    const delivered = [];
    const cfg = mkCfg(dir);
    let fail = true;
    const a1 = createSecurityAudit(cfg, {
      deliver: async () => { if (fail) throw new Error('sink down'); },
    });
    a1.start();
    a1.record({event_type: 'T', actor: 'a', action: 'x', result: 'OK', object: {n: 1}});
    a1.record({event_type: 'T', actor: 'a', action: 'y', result: 'OK', object: {n: 2}});
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(a1.status().pending, 2);
    a1.stop();

    fail = false;
    const a2 = createSecurityAudit(cfg, {
      deliver: async (event) => { delivered.push({seq: event.seq, prev: event.prev_hash}); return {accepted: true}; },
    });
    a2.start();
    await waitFor(() => delivered.length === 2);
    assert.deepStrictEqual(delivered.map((d) => d.seq), [1, 2]);
    assert.strictEqual(delivered[0].prev, '0'.repeat(64));
    assert.notStrictEqual(delivered[1].prev, '0'.repeat(64));
    a2.stop();
    fs.rmSync(dir, {recursive: true, force: true});
  }

  // recordRequired fails closed when sink unavailable.
  {
    const dir = tmpDir('required');
    const cfg = mkCfg(dir, {require_audit_sink: true});
    const audit = createSecurityAudit(cfg, {
      deliver: async () => { throw new Error('unreachable'); },
    });
    audit.start();
    await assert.rejects(
      () => audit.recordRequired({event_type: 'T', actor: 'a', action: 'x', result: 'REJECTED', object: {}}),
      /audit delivery is required but unavailable/
    );
    // Event is spooled for retry even though caller was rejected.
    assert.strictEqual(audit.status().pending, 1);
    audit.stop();
    fs.rmSync(dir, {recursive: true, force: true});
  }

  // Corrupt spool fails closed on load.
  {
    const dir = tmpDir('corrupt');
    const cfg = mkCfg(dir);
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(cfg.security_services.audit_state_path, JSON.stringify({
      base_seq: 0, base_hash: '0'.repeat(64), delivered_seq: 0, delivered_hash: '0'.repeat(64),
    }));
    fs.writeFileSync(cfg.security_services.audit_spool_path, '{not-json}\n');
    const audit = createSecurityAudit(cfg, {deliver: async () => ({accepted: true})});
    assert.throws(() => audit.start(), /corrupt/);
    fs.rmSync(dir, {recursive: true, force: true});
  }

  // Spool compacts after checkpoint advances.
  {
    const dir = tmpDir('compact');
    const delivered = [];
    const cfg = mkCfg(dir, {audit_compact_after: 1});
    const audit = createSecurityAudit(cfg, {
      deliver: async (e) => { delivered.push(e.seq); return {accepted: true}; },
    });
    audit.start();
    for (let i = 0; i < 4; i += 1) audit.record({event_type: 'T', actor: 'a', action: 'x', result: 'OK', object: {i}});
    await waitFor(() => delivered.length === 4);
    await audit.flush();
    const lines = fs.readFileSync(cfg.security_services.audit_spool_path, 'utf8').trim().split('\n').filter(Boolean);
    assert(lines.length <= 2, `expected compacted spool, got ${lines.length} lines`);
    audit.stop();
    fs.rmSync(dir, {recursive: true, force: true});
  }

  // Disabled audit is a no-op.
  {
    const audit = createSecurityAudit({security_services: {enabled: false}}, {deliver: async () => { throw new Error('no'); }});
    assert.strictEqual(audit.record({event_type: 'T'}), null);
    assert.deepStrictEqual(audit.status(), {enabled: false, required: false, pending: 0});
  }

  console.log('security-audit tests passed');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
