#!/usr/bin/env node
'use strict';
// Unified server entrypoint (equivalent to `pool start --foreground`).
// Starts the Next.js web app, Admin Panel UI, backend APIs and Stratum together.
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '..');
const configPath = process.env.POOL_CONFIG || path.join(root, 'config', 'pool.yaml');
const {loadConfig} = require('../lib/config');
const {start} = require('../web/server.js');

(async () => {
  const cfg = loadConfig(configPath);
  fs.mkdirSync(path.join(root, 'data'), {recursive: true});
  fs.writeFileSync(path.join(root, 'data', 'pool.pid'), String(process.pid));
  await start({config: cfg});
})().catch(e => { console.error(e); process.exit(1); });
