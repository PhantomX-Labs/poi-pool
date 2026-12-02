'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');
const config = require('../lib/config');

const ENV_KEYS = [
  'PHX_CORE_IDENTITY_SEED_HEX',
  'PHX_SESSION_SHARED_SECRET',
  'PHX_VERIFIER_PUBKEY',
  'PHX_VERIFIER_SECRET_HEX',
  'PHX_AGGREGATOR_PUBKEY',
  'PHX_AGGREGATOR_SECRET_HEX',
  'PHX_SPEEDTEST_ALLOW_PRIVATE',
  'PHX_SECURITY_SERVICES_REQUIRE_MTLS',
  'PHX_SECURITY_SERVICES_CA_FILE',
  'PHX_SECURITY_SERVICES_CLIENT_CERT_FILE',
  'PHX_SECURITY_SERVICES_CLIENT_KEY_FILE',
];

function publicConfig(overrides = {}) {
  const base = {
    dashboard: {host: '0.0.0.0', port: 3000},
    stratum: {host: '0.0.0.0', port: 3333},
    speedtest: {allow_private_clients: false},
    verification: {
      session_shared_secret: 'operator-managed-session-secret',
      verifier_pubkey: 'a'.repeat(64),
      verifier_secret_hex: 'b'.repeat(128),
      aggregator_pubkey: 'c'.repeat(64),
      aggregator_secret_hex: 'd'.repeat(128),
      core_identity_seed_hex: 'e'.repeat(64),
    },
  };
  return {
    ...base,
    ...overrides,
    dashboard: {...base.dashboard, ...(overrides.dashboard || {})},
    stratum: {...base.stratum, ...(overrides.stratum || {})},
    speedtest: {...base.speedtest, ...(overrides.speedtest || {})},
    verification: {
      ...base.verification,
      ...(overrides.verification || {}),
    },
    security_services: {
      ...(base.security_services || {}),
      ...(overrides.security_services || {}),
    },
  };
}

function withConfig(values, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'phx-public-config-'));
  const configDir = path.join(root, 'config');
  fs.mkdirSync(configDir);
  const configPath = path.join(configDir, 'pool.yaml');
  fs.writeFileSync(configPath, yaml.dump(values), 'utf8');
  try {
    return fn(configPath);
  } finally {
    fs.rmSync(root, {recursive: true, force: true});
  }
}

const savedEnv = {};
for (const key of ENV_KEYS) {
  savedEnv[key] = process.env[key];
  delete process.env[key];
}

try {
  withConfig(publicConfig(), (configPath) => {
    const cfg = config.loadConfig(configPath);
    assert.strictEqual(cfg.public_deployment.public, true);
    assert.strictEqual(cfg.public_deployment.identity_mode, 'signed');
    assert.strictEqual(config.coreIdentityMode(cfg), 'signed');
    console.log('PASS public bind accepts valid operator identity and keys');
  });

  withConfig(publicConfig({verification: {core_identity_seed_hex: ''}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /signed Core identity|32-byte Ed25519 Core identity seed/);
    console.log('PASS public bind rejects unsigned local identity');
  });

  withConfig(publicConfig({verification: {core_identity_seed_hex: 'not-a-seed'}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /32-byte Ed25519 Core identity seed/);
    console.log('PASS public bind rejects malformed identity seed');
  });

  withConfig(publicConfig({speedtest: {allow_private_clients: true}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /allow_private_clients/);
    console.log('PASS public bind rejects private speed-test clients');
  });

  withConfig(publicConfig({
    dashboard: {host: '127.0.0.1'},
    stratum: {host: '127.0.0.1'},
    speedtest: {allow_private_clients: true},
    verification: {core_identity_seed_hex: ''},
  }), (configPath) => {
    const cfg = config.loadConfig(configPath);
    assert.strictEqual(cfg.public_deployment.public, false);
    assert.strictEqual(config.coreIdentityMode(cfg), 'unsigned_local_harness');
    console.log('PASS loopback harness keeps local-only exceptions');
  });

  withConfig(publicConfig({verification: {session_shared_secret: config.defaults.verification.session_shared_secret}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /local development default/);
    console.log('PASS public bind rejects the local development session secret');
  });

  withConfig(publicConfig({verification: {verifier_secret_hex: ''}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /verification\.verifier_secret_hex/);
    console.log('PASS public bind requires certificate signing keys');
  });

  const mtlsSecurityServices = {
    enabled: true,
    require_policy_authority: true,
    policy_authority_url: 'https://security.example:8788',
    policy_trusted_pubkey_hex: 'f'.repeat(64),
    require_mtls: true,
    ca_file: '/etc/phantomx/security-ca.pem',
    client_cert_file: '/etc/phantomx/pool-client.pem',
    client_key_file: '/etc/phantomx/pool-client.key',
  };
  withConfig(publicConfig({security_services: mtlsSecurityServices}), (configPath) => {
    assert.strictEqual(config.loadConfig(configPath).public_deployment.public, true);
    console.log('PASS public security services require configured mTLS');
  });
  withConfig(publicConfig({security_services: {...mtlsSecurityServices, require_mtls: false}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /requires security_services\.require_mtls/);
    console.log('PASS public security services reject disabled mTLS');
  });
  withConfig(publicConfig({security_services: {...mtlsSecurityServices, policy_authority_url: 'http://security.example:8788'}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /must use https/);
    console.log('PASS mTLS config rejects plaintext service URLs');
  });
  withConfig(publicConfig({security_services: {...mtlsSecurityServices, client_key_file: ''}}), (configPath) => {
    assert.throws(() => config.loadConfig(configPath), /mTLS requires security_services\.client_key_file/);
    console.log('PASS mTLS config requires client credentials');
  });

  process.env.PHX_CORE_IDENTITY_SEED_HEX = 'f'.repeat(64);
  withConfig(publicConfig({verification: {core_identity_seed_hex: ''}}), (configPath) => {
    const cfg = config.loadConfig(configPath);
    assert.strictEqual(config.coreIdentitySeedHex(cfg), 'f'.repeat(64));
    assert.strictEqual(config.coreIdentityMode(cfg), 'signed');
    console.log('PASS public identity seed can come from the environment');
  });
} finally {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
}

console.log('== Public configuration guard tests passed ==');
